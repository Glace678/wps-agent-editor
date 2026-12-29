import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { setLanguage } from '../src/lib/i18n'
import { t } from '../src/lib/i18n/translate'
import { AppError } from '../src/platform/app-error'
import { alertDialog, configureDialogHandlers } from '../src/platform/dialogs'
import {
  formatBinarySaveError,
  handleBinaryDocSave,
  isSaveCancelledError,
  type BinaryDocKind,
} from '../src/lightweight-office/utils/binary-doc-save'
import type { ShortcutHandlerMap } from '../src/lib/office-shortcuts/types'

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

async function flushAsyncTasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

async function testUseBinaryDocShortcutsSaveAs(): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  const env: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    CustomEvent: dom.window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const savedGlobals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(env)) {
    savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const originalConsoleError = console.error
  const loggedErrors: unknown[][] = []
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args)
  }

  const alerts: string[] = []
  configureDialogHandlers({
    alert: (message) => {
      alerts.push(message)
    },
  })

  try {
    const { act, createElement, useRef } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const shortcutsModulePath = '../src/lightweight-office/document-shortcuts'
    const officeShortcutsModulePath = '../src/lib/office-shortcuts'
    const { registerActiveEditorCommands, useBinaryDocShortcuts } = await import(shortcutsModulePath)
    const { invokeOfficeAction } = await import(officeShortcutsModulePath)

    const host = dom.window.document.getElementById('root')!
    const rootNode = createRoot(host)

    function Harness({
      kind,
      editorHandlers,
      onSaveError,
    }: {
      kind: BinaryDocKind
      editorHandlers?: ShortcutHandlerMap | null
      onSaveError?: (error: unknown) => void
    }) {
      const saveRef = useRef<(() => Promise<void>) | null>(null)
      const editorHandlersRef = useRef<ShortcutHandlerMap | null>(editorHandlers ?? null)
      editorHandlersRef.current = editorHandlers ?? null
      useBinaryDocShortcuts(
        kind,
        saveRef,
        undefined,
        undefined,
        undefined,
        undefined,
        editorHandlersRef,
        undefined,
        onSaveError,
      )
      return null
    }

    const mount = async (props: {
      kind: BinaryDocKind
      editorHandlers?: ShortcutHandlerMap | null
      onSaveError?: (error: unknown) => void
    }) => {
      await act(async () => {
        rootNode.render(createElement(Harness, props))
      })
    }

    try {
      // 10. Word delegated saveAs rejecting with disk/permission error shows alertDialog
      {
        alerts.length = 0
        loggedErrors.length = 0
        const permissionErr = new AppError({
          code: 'permission-denied',
          messageKey: 'errors.permission-denied',
          message: 'EACCES: read-only target',
        })
        await mount({
          kind: 'word',
          editorHandlers: {
            saveAs: () => Promise.reject(permissionErr),
          },
        })
        assert.equal(invokeOfficeAction('saveAs', { source: 'menu' }), true)
        await flushAsyncTasks()
        assert.equal(alerts.length, 1, 'word saveAs disk/permission error must show alertDialog')
        assert.equal(
          alerts[0],
          `${t('recentFiles.errorOperationFailed')}\n${t('errors.permission-denied')}`,
        )
        assert.equal(loggedErrors.length, 1, 'word saveAs rejection must be logged once without double logging')
      }

      // 11. Word delegated saveAs rejecting with user cancellation does not show alertDialog
      {
        alerts.length = 0
        loggedErrors.length = 0
        await mount({
          kind: 'word',
          editorHandlers: {
            saveAs: () => Promise.reject(new Error(t('errors.cancelled'))),
          },
        })
        assert.equal(invokeOfficeAction('saveAs', { source: 'keyboard' }), true)
        await flushAsyncTasks()
        assert.equal(alerts.length, 0, 'cancelled word saveAs must not show alertDialog')
      }

      // 12. Word delegated saveAs returning false remains unhandled without alerting
      {
        alerts.length = 0
        await mount({
          kind: 'word',
          editorHandlers: {
            saveAs: () => false,
          },
        })
        assert.equal(invokeOfficeAction('saveAs', { source: 'keyboard' }), false)
        await flushAsyncTasks()
        assert.equal(alerts.length, 0)
      }

      // 13. Excel active-editor saveAs rejecting with disk error shows alertDialog
      {
        alerts.length = 0
        loggedErrors.length = 0
        const diskErr = new Error('ENOSPC: no space left on device')
        const unregister = registerActiveEditorCommands({
          saveAs: () => Promise.reject(diskErr),
        })
        try {
          await mount({ kind: 'excel' })
          assert.equal(invokeOfficeAction('saveAs', { source: 'menu' }), true)
          await flushAsyncTasks()
          assert.equal(alerts.length, 1, 'excel saveAs disk error must show alertDialog')
          assert.ok(alerts[0].includes(t('recentFiles.errorOperationFailed')))
          assert.ok(alerts[0].includes('ENOSPC: no space left on device'))
        } finally {
          unregister()
        }
      }

      // 14. Excel active-editor saveAs rejecting with user cancellation does not show alertDialog
      {
        alerts.length = 0
        const unregister = registerActiveEditorCommands({
          saveAs: () => Promise.reject(new Error(t('errors.cancelled'))),
        })
        try {
          await mount({ kind: 'excel' })
          assert.equal(invokeOfficeAction('saveAs', { source: 'keyboard' }), true)
          await flushAsyncTasks()
          assert.equal(alerts.length, 0, 'cancelled excel saveAs must not show alertDialog')
        } finally {
          unregister()
        }
      }

      // 15. PDF saveAs already alerts inside use-pdf-save and must not produce a duplicate dialog
      {
        alerts.length = 0
        const unregister = registerActiveEditorCommands({
          saveAs: async () => {
            const pdfErr = new Error('PDF write failed')
            await alertDialog(pdfErr.message)
            throw pdfErr
          },
        })
        try {
          await mount({ kind: 'pdf' })
          assert.equal(invokeOfficeAction('saveAs', { source: 'menu' }), true)
          await flushAsyncTasks()
          assert.deepEqual(alerts, ['PDF write failed'], 'pdf saveAs must not show duplicate alertDialog')
        } finally {
          unregister()
        }
      }

      // 16. Slide saveAs preserves PresentationViewer inline error handling (no default alertDialog)
      {
        alerts.length = 0
        const unregister = registerActiveEditorCommands({
          saveAs: () => Promise.reject(new Error('slide write failed')),
        })
        try {
          await mount({ kind: 'slide' })
          assert.equal(invokeOfficeAction('saveAs', { source: 'menu' }), true)
          await flushAsyncTasks()
          assert.equal(alerts.length, 0, 'slide saveAs must not trigger default alertDialog')
        } finally {
          unregister()
        }
      }

      // 17. Custom onSaveError overrides default alertDialog for Word and Excel
      {
        alerts.length = 0
        const customErrors: unknown[] = []
        const wordErr = new Error('custom word err')
        await mount({
          kind: 'word',
          editorHandlers: {
            saveAs: () => Promise.reject(wordErr),
          },
          onSaveError: (error) => customErrors.push(error),
        })
        assert.equal(invokeOfficeAction('saveAs', { source: 'menu' }), true)
        await flushAsyncTasks()
        assert.deepEqual(customErrors, [wordErr])
        assert.equal(alerts.length, 0, 'custom onSaveError must override default alertDialog')
      }
    } finally {
      await act(async () => {
        rootNode.unmount()
      })
    }
  } finally {
    configureDialogHandlers(undefined)
    console.error = originalConsoleError
    for (const [key, descriptor] of savedGlobals.entries()) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor)
      } else {
        delete (globalThis as Record<string, unknown>)[key]
      }
    }
    dom.window.close()
  }
}

  await testUseBinaryDocShortcutsSaveAs()

  console.log('binary doc shortcuts save error handling and slide undo/redo wiring: ok')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
