import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setLanguage } from '../src/lib/i18n'
import { t } from '../src/lib/i18n/translate'
import { AppError } from '../src/platform/app-error'
import {
  formatBinarySaveError,
  handleBinaryDocSave,
  isSaveCancelledError,
} from '../src/lightweight-office/utils/binary-doc-save'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function main() {
  setLanguage('en')

  // 1. Rejected save on Word/Excel/Presentation alerts user with localized message + detail
  for (const kind of ['word', 'excel', 'slide'] as const) {
    const alerts: string[] = []
    const errors: Array<{ message: string; error: unknown }> = []
    const cause = new Error(`EACCES: read-only ${kind} file`)

    await handleBinaryDocSave(
      () => Promise.reject(cause),
      {
        kind,
        t,
        alert: (message) => alerts.push(message),
        onError: (message, error) => errors.push({ message, error }),
      },
    )

    assert.equal(errors.length, 1, `${kind}: should log to console.error`)
    assert.equal(errors[0].message, 'Document save failed')
    assert.equal(errors[0].error, cause)
    assert.equal(alerts.length, 1, `${kind}: should show visible alert`)
    assert.ok(
      alerts[0].includes(t('recentFiles.errorOperationFailed')),
      `${kind}: alert must include localized fallback message`,
    )
    assert.ok(
      alerts[0].includes(`EACCES: read-only ${kind} file`),
      `${kind}: alert must include error detail`,
    )
  }

  // 2. AppError with messageKey resolves localized detail
  {
    const alerts: string[] = []
    const cause = new AppError({
      code: 'permission-denied',
      messageKey: 'errors.permission-denied',
      message: 'raw permission error',
    })
    await handleBinaryDocSave(
      () => Promise.reject(cause),
      {
        kind: 'word',
        t,
        alert: (message) => alerts.push(message),
        onError: () => undefined,
      },
    )
    assert.equal(alerts.length, 1)
    assert.equal(
      alerts[0],
      `${t('recentFiles.errorOperationFailed')}\n${t('errors.permission-denied')}`,
    )
  }

  // 3. Explicit user cancellations skip alerting while still logging
  const cancelledErrors: unknown[] = [
    new Error(t('errors.cancelled')),
    new AppError({ code: 'cancelled', messageKey: 'errors.cancelled', message: 'Cancelled' }),
    Object.assign(new Error('Save cancelled'), { code: 'save-cancelled' }),
    Object.assign(new Error('Aborted'), { name: 'AbortError' }),
  ]
  for (const cause of cancelledErrors) {
    assert.equal(isSaveCancelledError(cause, t('errors.cancelled')), true)
    const alerts: string[] = []
    const errors: unknown[] = []
    await handleBinaryDocSave(
      () => Promise.reject(cause),
      {
        kind: 'excel',
        t,
        alert: (message) => alerts.push(message),
        onError: (_message, error) => errors.push(error),
      },
    )
    assert.equal(errors.length, 1)
    assert.equal(alerts.length, 0, 'cancelled save must not trigger alert')
  }

  // 4. PDF save skips duplicate alert because use-pdf-save already alerts before rethrowing
  {
    const alerts: string[] = []
    const errors: unknown[] = []
    await handleBinaryDocSave(
      () => Promise.reject(new Error('disk full')),
      {
        kind: 'pdf',
        t,
        alert: (message) => alerts.push(message),
        onError: (_message, error) => errors.push(error),
      },
    )
    assert.equal(errors.length, 1)
    assert.equal(alerts.length, 0, 'pdf save must not duplicate alert')
  }

  // 5. Resolved save and null saveRef do not alert or log errors
  {
    const alerts: string[] = []
    const errors: unknown[] = []
    await handleBinaryDocSave(
      () => Promise.resolve(),
      {
        kind: 'word',
        t,
        alert: (message) => alerts.push(message),
        onError: (_message, error) => errors.push(error),
      },
    )
    assert.equal(handleBinaryDocSave(null, { kind: 'word', t }), undefined)
    assert.equal(alerts.length, 0)
    assert.equal(errors.length, 0)
  }

  // 6. Empty error falls back cleanly without trailing newline
  assert.equal(
    formatBinarySaveError(new Error(''), 'Save failed'),
    'Save failed',
  )
  assert.equal(
    formatBinarySaveError(null, 'Save failed'),
    'Save failed',
  )

  // 7. Structural check: useBinaryDocShortcuts delegates save to handleBinaryDocSave
  const source = fs.readFileSync(
    path.join(root, 'src/lightweight-office/document-shortcuts.tsx'),
    'utf8',
  )
  assert.match(source, /save:\s*\(\)\s*=>\s*\{\s*void handleBinaryDocSave\(saveRef\.current,\s*\{\s*kind,\s*t\s*\}\)/)
  assert.match(source, /undo:\s*\(invocation\)\s*=>\s*\{[\s\S]*?return undoRef\?\.current\?\.\(\)\s*\?\?\s*false/)
  assert.match(source, /redo:\s*\(invocation\)\s*=>\s*\{[\s\S]*?return redoRef\?\.current\?\.\(\)\s*\?\?\s*false/)

  // 8. Structural check: LightweightDocumentEditor wires undo/redo callbacks to PresentationViewer
  const editorSource = fs.readFileSync(
    path.join(root, 'src/lightweight-office/LightweightDocumentEditor.tsx'),
    'utf8',
  )
  assert.match(
    editorSource,
    /<PresentationViewer[\s\S]*?onRegisterUndo=\{handleRegisterUndo\}[\s\S]*?onRegisterRedo=\{handleRegisterRedo\}/,
    'LightweightDocumentEditor must pass onRegisterUndo and onRegisterRedo to PresentationViewer',
  )

  // 9. Structural check: PresentationViewer registers undo/redo callbacks and yields to editable targets
  const viewerSource = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/PresentationViewer.tsx'),
    'utf8',
  )
  assert.match(
    viewerSource,
    /onRegisterUndo\(handleUndo\)/,
    'PresentationViewer must register undo callback',
  )
  assert.match(
    viewerSource,
    /onRegisterRedo\(handleRedo\)/,
    'PresentationViewer must register redo callback',
  )
  assert.match(
    viewerSource,
    /!file\.canUndo[\s\S]*?isEditableTarget\(active\)/,
    'PresentationViewer undo handler must check file.canUndo and yield on isEditableTarget',
  )
  assert.match(
    viewerSource,
    /!file\.canRedo[\s\S]*?isEditableTarget\(active\)/,
    'PresentationViewer redo handler must check file.canRedo and yield on isEditableTarget',
  )

  console.log('binary doc shortcuts save error handling and slide undo/redo wiring: ok')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
