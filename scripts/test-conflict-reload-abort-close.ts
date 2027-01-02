import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import type { FileStatInfo } from '../src/types/file'
import type { DocumentSaveHandler, DocumentSaveOutcome, PendingConflictReload } from '../src/lightweight-office/utils/save-conflict'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function statRealFile(filePath: string): FileStatInfo {
  const extension = path.extname(filePath).replace(/^\./, '').toLowerCase()
  if (!fs.existsSync(filePath)) {
    return { exists: false, size: 0, modifiedAt: 0, createdAt: 0, extension }
  }
  const info = fs.statSync(filePath)
  return {
    exists: true,
    size: info.size,
    modifiedAt: Math.trunc(info.mtimeMs),
    createdAt: Math.trunc(info.birthtimeMs),
    extension,
  }
}

function writeExternalFile(filePath: string, content: string | Uint8Array, bumpMs = 5_000): void {
  fs.writeFileSync(filePath, content)
  const info = fs.statSync(filePath)
  const nextSec = (info.mtimeMs + bumpMs) / 1000
  fs.utimesSync(filePath, nextSec, nextSec)
}

async function flushTicks(count = 6): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function createDomEnv() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  let nextRaf = 1
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      const id = nextRaf++
      queueMicrotask(() => cb(0))
      return id
    },
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  return {
    window: dom.window,
    cleanup() {
      for (const [key, desc] of originals) {
        if (desc) {
          Object.defineProperty(globalThis, key, desc)
        } else {
          Reflect.deleteProperty(globalThis, key)
        }
      }
      dom.window.close()
    },
  }
}

async function waitFor<T>(predicate: () => T | null | undefined, label: string, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = predicate()
    if (value) {
      return value
    }
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

async function testShellConflictReloadAbortsCloseGuardAndNavigation(tmpDir: string): Promise<void> {
  const env = createDomEnv()
  const { setLanguage } = await import('../src/lib/i18n')
  const { t } = await import('../src/lib/i18n/translate')
  const { AppError, desktopApi } = await import('../src/platform')
  const { invalidatePreparedFileCache } = await import('../src/lightweight-office/utils/file-io')
  const { runCloseGuard } = await import('../src/lib/close-guard')
  const { useEditorStore } = await import('../src/stores/editor.store')
  const { useFileSessionStore } = await import('../src/stores/file-session.store')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { LightweightDocumentEditor } = await import('../src/lightweight-office/LightweightDocumentEditor')

  setLanguage('en')

  const origFiles = { ...desktopApi.files }
  const origDocs = { ...desktopApi.documents }
  let confirmResponse = true
  let nextSaveAsPath: string | null = null
  let nextSaveConflictDiskContent: string | null = null

  env.window.confirm = () => confirmResponse

  desktopApi.files.stat = async (p) => statRealFile(p)
  desktopApi.files.open = async (p) => ({ path: p, grantId: 'tmp', recent: [] })
  desktopApi.files.getRecent = async () => []
  desktopApi.files.selectSaveFile = async () => (
    nextSaveAsPath ? { path: nextSaveAsPath, name: path.basename(nextSaveAsPath), grantId: 'tmp' } : null
  )
  desktopApi.documents.readFile = async (p) => new Uint8Array(fs.readFileSync(p))
  desktopApi.documents.saveText = async (p, content, _encoding, options) => {
    if (nextSaveConflictDiskContent !== null && !options?.forceOverwrite) {
      const diskContent = nextSaveConflictDiskContent
      nextSaveConflictDiskContent = null
      fs.writeFileSync(p, diskContent, 'utf8')
      throw new AppError({
        code: 'file-conflict',
        message: 'File changed on disk',
      })
    }
    fs.writeFileSync(p, content, 'utf8')
    return { success: true }
  }

  const fileA = path.join(tmpDir, 'shell-a.txt')
  const fileB = path.join(tmpDir, 'shell-b.txt')
  const fileCopy = path.join(tmpDir, 'shell-a-copy.txt')
  fs.writeFileSync(fileA, 'initial-a', 'utf8')
  fs.writeFileSync(fileB, 'initial-b', 'utf8')

  const container = document.getElementById('root')!
  const rootNode = createRoot(container)

  const editActiveTextarea = async (nextValue: string) => {
    const textarea = await waitFor(
      () => container.querySelector('textarea') as HTMLTextAreaElement | null,
      'TextEditor textarea',
    )
    const nativeSetter = Object.getOwnPropertyDescriptor(
      env.window.HTMLTextAreaElement.prototype,
      'value',
    )?.set
    await act(async () => {
      nativeSetter?.call(textarea, nextValue)
      textarea.dispatchEvent(new env.window.Event('input', { bubbles: true }))
      await flushTicks(3)
    })
  }

  const clickButtonByText = async (text: string) => {
    const button = await waitFor(
      () => Array.from(container.querySelectorAll('button')).find(
        (el) => el.textContent?.trim() === text,
      ) as HTMLButtonElement | undefined,
      `button "${text}"`,
    )
    await act(async () => {
      button.click()
      await flushTicks(4)
    })
  }

  try {
    invalidatePreparedFileCache()
    useFileSessionStore.setState({
      hydrated: true,
      openFiles: [fileA, fileB],
      activeFile: fileA,
    })
    useEditorStore.setState({
      currentFile: fileA,
      fileName: path.basename(fileA),
      isDirty: false,
      editorReady: false,
    })

    await act(async () => {
      rootNode.render(createElement(LightweightDocumentEditor))
      await flushTicks(8)
    })

    const initialTextarea = await waitFor(
      () => container.querySelector('textarea') as HTMLTextAreaElement | null,
      'initial TextEditor textarea',
    )
    assert.equal(initialTextarea.value, 'initial-a')

    // -----------------------------------------------------------------------
    // Path 1: Close dirty tab -> Save -> Conflict Reload => tab stays open
    // -----------------------------------------------------------------------
    await editActiveTextarea('local-edit-close-reload')
    assert.equal(useEditorStore.getState().isDirty, true)

    // External modification triggers CAS conflict dialog (3 buttons: Overwrite / Save As / Discard & Reload)
    nextSaveConflictDiskContent = 'disk-version-after-close-reload'

    const closeButtonA = await waitFor(
      () => container.querySelector('[data-testid="shell-document-tab-bar"] button[aria-label*="shell-a.txt"]') as HTMLButtonElement | null
        ?? Array.from(container.querySelectorAll('[data-testid="shell-document-tab-bar"] button')).find(
          (btn) => btn.getAttribute('title') || btn.closest('[role="tab"]')?.textContent?.includes('shell-a.txt'),
        ) as HTMLButtonElement | undefined,
      'close button for shell-a.txt',
    )
    await act(async () => {
      closeButtonA.click()
      await flushTicks(3)
    })

    // SaveConfirmDialog opens -> click "Save (S)"
    await clickButtonByText('Save (S)')
    // Conflict dialog opens -> click "Discard & Reload"
    await clickButtonByText(t('appShell.externalChangeDiscardAndReload'))
    await act(async () => {
      await flushTicks(6)
    })

    assert.equal(useEditorStore.getState().currentFile, fileA, 'Tab A must stay active after conflict reload during tab close')
    assert.equal(useEditorStore.getState().isDirty, false, 'Tab A dirty flag must be cleared after conflict reload')
    assert.equal(container.querySelector('textarea')?.value, 'disk-version-after-close-reload', 'Tab A must display reloaded disk content')
    assert.equal(container.querySelector('[role="dialog"]'), null, 'Save and conflict dialogs must be dismissed after reload')
    assert.equal(container.querySelector('[role="alert"]'), null, 'Conflict reload must not surface an error alert')

    // -----------------------------------------------------------------------
    // Path 2: Window close / app quit guard -> Save -> Conflict Reload => guard returns false
    // -----------------------------------------------------------------------
    await editActiveTextarea('local-edit-guard-reload')
    assert.equal(useEditorStore.getState().isDirty, true)
    writeExternalFile(fileA, 'disk-version-after-guard-reload', 10_000)
    confirmResponse = true

    const abortController = new AbortController()
    let guardOutcome: boolean | null = null
    const guardPromise = runCloseGuard(abortController.signal).then((allowed) => {
      guardOutcome = allowed
      return allowed
    })

    await act(async () => {
      await flushTicks(4)
    })
    await clickButtonByText('Save (S)')
    await act(async () => {
      await guardPromise
      await flushTicks(4)
    })

    assert.equal(guardOutcome, false, 'Close guard must abort window close / app quit on conflict reload')
    assert.equal(useEditorStore.getState().currentFile, fileA, 'Window must stay on reloaded Tab A')
    assert.equal(useEditorStore.getState().isDirty, false, 'Tab A must be clean after guard conflict reload')
    assert.equal(container.querySelector('textarea')?.value, 'disk-version-after-guard-reload')
    assert.equal(container.querySelector('[role="dialog"]'), null, 'Guard dialog must be dismissed after conflict reload')

    // -----------------------------------------------------------------------
    // Path 3: Document navigation guard -> Save -> Conflict Reload => stays on current tab
    // -----------------------------------------------------------------------
    await editActiveTextarea('local-edit-nav-reload')
    assert.equal(useEditorStore.getState().isDirty, true)
    writeExternalFile(fileA, 'disk-version-after-nav-reload', 20_000)
    confirmResponse = true

    await act(async () => {
      useEditorStore.getState().setCurrentFile(fileB, path.basename(fileB))
      await flushTicks(4)
    })
    await clickButtonByText('Save (S)')
    await act(async () => {
      await flushTicks(6)
    })

    assert.equal(useEditorStore.getState().currentFile, fileA, 'Navigation must be aborted on conflict reload')
    assert.equal(useEditorStore.getState().isDirty, false, 'Tab A must be clean after navigation conflict reload')
    assert.equal(container.querySelector('textarea')?.value, 'disk-version-after-nav-reload')
    assert.equal(container.querySelector('[role="dialog"]'), null, 'Navigation prompt must be dismissed after conflict reload')

    // -----------------------------------------------------------------------
    // Control 1: Navigation guard -> Save -> Conflict Overwrite => navigates to fileB
    // -----------------------------------------------------------------------
    await editActiveTextarea('local-edit-nav-overwrite')
    nextSaveConflictDiskContent = 'disk-before-nav-overwrite'
    await act(async () => {
      useEditorStore.getState().setCurrentFile(fileB, path.basename(fileB))
      await flushTicks(4)
    })
    await clickButtonByText('Save (S)')
    await clickButtonByText(t('appShell.saveConflictOverwrite'))
    await act(async () => {
      await flushTicks(6)
    })

    assert.equal(useEditorStore.getState().currentFile, fileB, 'Navigation must proceed after conflict overwrite')
    assert.equal(fs.readFileSync(fileA, 'utf8'), 'local-edit-nav-overwrite', 'Overwrite must write local edits to disk')

    // -----------------------------------------------------------------------
    // Control 2: Close guard -> Save -> Conflict Overwrite => guard returns true
    // -----------------------------------------------------------------------
    await editActiveTextarea('local-edit-b-overwrite')
    nextSaveConflictDiskContent = 'disk-before-guard-overwrite'
    const guardController2 = new AbortController()
    let guardOutcome2: boolean | null = null
    const guardPromise2 = runCloseGuard(guardController2.signal).then((allowed) => {
      guardOutcome2 = allowed
      return allowed
    })
    await act(async () => {
      await flushTicks(4)
    })
    await clickButtonByText('Save (S)')
    await clickButtonByText(t('appShell.saveConflictOverwrite'))
    await act(async () => {
      await guardPromise2
      await flushTicks(4)
    })
    assert.equal(guardOutcome2, true, 'Close guard must proceed after conflict overwrite')
    assert.equal(fs.readFileSync(fileB, 'utf8'), 'local-edit-b-overwrite')

    // -----------------------------------------------------------------------
    // Control 3: Close dirty tab -> Save -> Conflict Save As => closes tab
    // -----------------------------------------------------------------------
    await editActiveTextarea('local-edit-b-save-as')
    writeExternalFile(fileB, 'external-b-untouched', 30_000)
    confirmResponse = false
    nextSaveAsPath = fileCopy
    const closeButtonB = await waitFor(
      () => Array.from(container.querySelectorAll('[data-testid="shell-document-tab-bar"] button')).find(
        (btn) => btn.closest('[role="tab"]')?.textContent?.includes('shell-b.txt') && btn.getAttribute('aria-label'),
      ) as HTMLButtonElement | undefined,
      'close button for shell-b.txt',
    )
    await act(async () => {
      closeButtonB.click()
      await flushTicks(3)
    })
    await clickButtonByText('Save (S)')
    await act(async () => {
      await flushTicks(6)
    })

    assert.equal(fs.readFileSync(fileCopy, 'utf8'), 'local-edit-b-save-as', 'Save As must write local edits to new file')
    assert.equal(fs.readFileSync(fileB, 'utf8'), 'external-b-untouched', 'Original externally changed file must stay untouched')
    assert.equal(useEditorStore.getState().currentFile, fileA, 'Closed tab must switch back to remaining Tab A after Save As')
  } finally {
    await act(async () => {
      rootNode.unmount()
    })
    Object.assign(desktopApi.files, origFiles)
    Object.assign(desktopApi.documents, origDocs)
    env.cleanup()
  }
}

async function testPdfAndPresentationSaveOutcomes(tmpDir: string): Promise<void> {
  const env = createDomEnv()
  const { AppError, configureTauriBindings, desktopApi } = await import('../src/platform')
  const {
    registerSaveConflictDialogHandler,
    resolvePendingConflictReload,
  } = await import('../src/lightweight-office/utils/save-conflict')
  const { usePdfSave } = await import('../src/lightweight-office/editors/use-pdf-save')
  const { PresentationFileSession } = await import('../src/lightweight-office/utils/presentation-file-session')
  const { usePresentationFileActions } = await import('../src/lightweight-office/editors/use-presentation-file-actions')
  const { handleBinaryDocSave } = await import('../src/lightweight-office/utils/binary-doc-save')
  const { t } = await import('../src/lib/i18n/translate')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')

  const pdfPath = path.join(tmpDir, 'outcome.pdf')
  const deckPath = path.join(tmpDir, 'outcome.pptx')
  fs.writeFileSync(pdfPath, '%PDF-1.4 v1')
  fs.writeFileSync(deckPath, Uint8Array.from([1, 2, 3, 4]))

  let nextDialogChoice: 'overwrite' | 'save-as' | 'reload' | 'cancel' = 'reload'
  let failBinaryWithConflict = false
  let confirmResponse = true
  env.window.confirm = () => confirmResponse
  env.window.alert = () => {}

  const unregisterDialog = registerSaveConflictDialogHandler(async () => nextDialogChoice)

  configureTauriBindings({
    invoke: async <T,>(command: string, args?: unknown, options?: { headers?: Record<string, string> }): Promise<T> => {
      if (command === 'files_stat') {
        const payload = (args ?? {}) as Record<string, unknown>
        return statRealFile(String(payload.path)) as unknown as T
      }
      if (command === 'documents_save_binary') {
        const headers = options?.headers ?? {}
        if (failBinaryWithConflict && headers['x-wae-force-overwrite'] !== 'true') {
          throw new AppError({ code: 'file-conflict', message: 'File changed on disk' })
        }
        const grantId = headers['x-wae-grant-id'] ?? ''
        const target = grantId === 'pdf-grant' ? pdfPath : deckPath
        const bytes = args instanceof Uint8Array ? args : new Uint8Array(args as ArrayBuffer)
        fs.writeFileSync(target, Buffer.from(bytes))
        return undefined as unknown as T
      }
      if (command === 'documents_prepare_presentation') {
        return new Uint8Array(fs.readFileSync(deckPath)) as unknown as T
      }
      if (command === 'app_dialog_confirm') {
        return confirmResponse as unknown as T
      }
      if (command === 'app_dialog_alert') {
        return undefined as unknown as T
      }
      throw new Error(`Unexpected command: ${command}`)
    },
  })

  const origPreparePresentation = desktopApi.documents.preparePresentation
  desktopApi.documents.preparePresentation = async (p) => ({
    data: new Uint8Array(fs.readFileSync(p)),
    encoding: 'binary',
    convertedFromLegacy: false,
    converter: null,
    normalizedWmfCount: 0,
  })

  desktopApi.files.registerGrant({ path: pdfPath, grantId: 'pdf-grant' })
  desktopApi.files.registerGrant({ path: deckPath, grantId: 'deck-grant' })

  const container = document.getElementById('root')!
  const rootNode = createRoot(container)

  try {
    // --- PDF: both pre-save conflict reload and CAS conflict reload return 'reloaded'; overwrite returns 'saved' ---
    let pdfSave: DocumentSaveHandler | null = null
    let pdfSaveSuccessCount = 0
    const clientRef = {
      current: {
        isDegraded: false,
        save: async () => ({ data: new Uint8Array([37, 80, 68, 70]).buffer }),
        markSaved: async () => ({ canUndo: false, canRedo: false, dirty: false }),
      } as never,
    }
    const dirtyRef = { current: true }
    const baselineRef = { current: statRealFile(pdfPath) as FileStatInfo | null }
    const pendingConflictReloadRef: { current: PendingConflictReload | null } = { current: null }
    const editEpochRef = { current: 1 }
    const queuedEditsRef = { current: 0 }
    const mutationQueueRef = { current: Promise.resolve() }

    function PdfHarness() {
      usePdfSave({
        filePath: pdfPath,
        language: 'en',
        hasSignatures: false,
        clientRef,
        dirtyRef,
        baselineRef,
        pendingConflictReloadRef,
        editEpochRef,
        queuedEditsRef,
        mutationQueueRef,
        hasUncommittedText: () => false,
        discardFreshAnnotations: () => {},
        blurActiveTextEditor: () => {},
        flushBodyDrafts: () => {},
        preserveViewForReload: () => {},
        requestReload: () => {
          queueMicrotask(() => {
            resolvePendingConflictReload(pendingConflictReloadRef, pdfPath, () => {
              dirtyRef.current = false
              pdfSaveSuccessCount += 1
            })
          })
        },
        onSaveSuccess: () => {
          pdfSaveSuccessCount += 1
        },
        onRegisterSave: (fn) => {
          pdfSave = fn
        },
      })
      return null
    }

    await act(async () => {
      rootNode.render(createElement(PdfHarness))
    })
    assert.ok(pdfSave, 'usePdfSave must register save handler')

    // Pre-save conflict reload
    writeExternalFile(pdfPath, '%PDF-1.4 externally-updated', 5_000)
    confirmResponse = true
    let pdfOutcome: DocumentSaveOutcome | void = undefined
    await act(async () => {
      pdfOutcome = await pdfSave!()
    })
    assert.equal(pdfOutcome, 'reloaded', 'PDF pre-save conflict reload must return "reloaded"')
    assert.equal(pdfSaveSuccessCount, 1)

    // CAS conflict reload
    baselineRef.current = statRealFile(pdfPath)
    dirtyRef.current = true
    failBinaryWithConflict = true
    nextDialogChoice = 'reload'
    await act(async () => {
      pdfOutcome = await pdfSave!()
    })
    assert.equal(pdfOutcome, 'reloaded', 'PDF CAS conflict reload must return "reloaded"')
    assert.equal(pdfSaveSuccessCount, 2)

    // CAS conflict overwrite
    baselineRef.current = statRealFile(pdfPath)
    dirtyRef.current = true
    failBinaryWithConflict = true
    nextDialogChoice = 'overwrite'
    await act(async () => {
      pdfOutcome = await pdfSave!()
    })
    assert.equal(pdfOutcome, 'saved', 'PDF CAS conflict overwrite must return "saved"')
    assert.equal(pdfSaveSuccessCount, 3)

    // --- Presentation: both pre-save and CAS conflict reload return 'reloaded'; overwrite returns 'saved' ---
    const session = new PresentationFileSession(deckPath)
    session.open()
    session.bytes = Uint8Array.from([10, 20, 30]).buffer
    session.baselineStat = statRealFile(deckPath)

    let presSave: DocumentSaveHandler | null = null
    let presSaveSuccessCount = 0

    function PresentationHarness() {
      usePresentationFileActions({
        file: session,
        adoptEditedSlide: () => {},
        contentChanged: () => {},
        onSaveSuccess: () => {
          presSaveSuccessCount += 1
        },
        onRegisterSave: (fn) => {
          presSave = fn
        },
      })
      return null
    }

    await act(async () => {
      rootNode.render(createElement(PresentationHarness))
    })
    assert.ok(presSave, 'usePresentationFileActions must register save handler')

    // Pre-save conflict reload
    writeExternalFile(deckPath, Uint8Array.from([9, 8, 7, 6, 5]), 10_000)
    confirmResponse = true
    let presOutcome: DocumentSaveOutcome | void = undefined
    await act(async () => {
      presOutcome = await presSave!()
    })
    assert.equal(presOutcome, 'reloaded', 'Presentation pre-save conflict reload must return "reloaded"')
    assert.equal(presSaveSuccessCount, 1)

    // CAS conflict reload
    session.bytes = Uint8Array.from([11, 22]).buffer
    session.baselineStat = statRealFile(deckPath)
    failBinaryWithConflict = true
    nextDialogChoice = 'reload'
    await act(async () => {
      presOutcome = await presSave!()
    })
    assert.equal(presOutcome, 'reloaded', 'Presentation CAS conflict reload must return "reloaded"')
    assert.equal(presSaveSuccessCount, 2)

    // CAS conflict overwrite
    session.bytes = Uint8Array.from([33, 44, 55]).buffer
    session.baselineStat = statRealFile(deckPath)
    failBinaryWithConflict = true
    nextDialogChoice = 'overwrite'
    await act(async () => {
      presOutcome = await presSave!()
    })
    assert.equal(presOutcome, 'saved', 'Presentation CAS conflict overwrite must return "saved"')
    assert.equal(presSaveSuccessCount, 3)

    // Normal Ctrl+S save returning 'reloaded' via handleBinaryDocSave must not alert or log errors
    const alerts: string[] = []
    const errors: unknown[] = []
    await handleBinaryDocSave(async () => 'reloaded', {
      kind: 'word',
      t,
      alert: (msg) => alerts.push(msg),
      onError: (_msg, err) => errors.push(err),
    })
    assert.equal(alerts.length, 0, 'Ctrl+S conflict reload must not show error alert')
    assert.equal(errors.length, 0, 'Ctrl+S conflict reload must not log an error')

    session.close()
  } finally {
    unregisterDialog()
    await act(async () => {
      rootNode.unmount()
    })
    desktopApi.documents.preparePresentation = origPreparePresentation
    desktopApi.files.forgetGrant(pdfPath)
    desktopApi.files.forgetGrant(deckPath)
    configureTauriBindings(undefined)
    env.cleanup()
  }
}

function testAllSixEditorsReturnReloadedContract(): void {
  const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8')

  const shellSrc = read('src/lightweight-office/LightweightDocumentEditor.tsx')
  assert.match(shellSrc, /return saveResult === 'reloaded' \? 'reloaded' : 'saved'/)
  assert.match(shellSrc, /const outcome = await saveTab\(savePromptTab\)[\s\S]*?setSavePromptTab\(null\)[\s\S]*?if \(outcome === 'reloaded'\) \{[\s\S]*?return[\s\S]*?\}[\s\S]*?performCloseTab\(savePromptTab\.id\)/)
  assert.match(shellSrc, /prompt\(outcome === 'reloaded' \? 'cancel' : 'save'\)/)
  assert.match(shellSrc, /clearNavigationPrompt\(\)[\s\S]*?if \(outcome === 'reloaded'\) \{[\s\S]*?return[\s\S]*?\}[\s\S]*?navigationPrompt\.open\(\)/)

  // WordEditor: both conflict reload branches return 'reloaded'
  const wordSrc = read('src/lightweight-office/editors/WordEditor.tsx')
  assert.equal(
    (wordSrc.match(/await pendingReload\.promise\s+return 'reloaded'/g) ?? []).length,
    2,
    'WordEditor must return "reloaded" in both pre-save and CAS conflict reload branches',
  )

  // ExcelEditor: both conflict reload branches return 'reloaded'
  const excelSrc = read('src/lightweight-office/editors/ExcelEditor.tsx')
  assert.equal(
    (excelSrc.match(/await pendingReload\.promise\s+return 'reloaded'/g) ?? []).length,
    2,
    'ExcelEditor must return "reloaded" in both pre-save and CAS conflict reload branches',
  )

  // CodeEditor: reloadCodeFromDisk returns 'reloaded' and both conflict reload branches return it
  const codeSrc = read('src/lightweight-office/editors/CodeEditor.tsx')
  assert.match(codeSrc, /onSaveSuccess\(\)\s+return 'reloaded'/)
  assert.equal(
    (codeSrc.match(/return await reloadCodeFromDisk\(\)/g) ?? []).length,
    2,
    'CodeEditor must return reloadCodeFromDisk() outcome in both conflict reload branches',
  )

  // TextEditor: reloadTabFromDisk returns 'reloaded' and registered save returns outcome
  const textSrc = read('src/lightweight-office/editors/TextEditor.tsx')
  assert.match(textSrc, /return 'reloaded'/)
  assert.match(textSrc, /const outcome = await saveDocument\(false\)[\s\S]*?return outcome/)

  // PDF: both reload branches return 'reloaded'
  const pdfSrc = read('src/lightweight-office/editors/use-pdf-save.ts')
  assert.equal(
    (pdfSrc.match(/return 'reloaded'/g) ?? []).length,
    2,
    'usePdfSave must return "reloaded" in both conflict reload branches',
  )

  // Presentation: usePresentationFileActions returns reloaded ? 'reloaded' : 'saved'
  const presSrc = read('src/lightweight-office/editors/use-presentation-file-actions.ts')
  assert.match(presSrc, /return reloaded \? 'reloaded' : 'saved'/)
}

async function main(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-conflict-reload-abort-'))
  try {
    await testShellConflictReloadAbortsCloseGuardAndNavigation(tmpDir)
    await testPdfAndPresentationSaveOutcomes(tmpDir)
    testAllSixEditorsReturnReloadedContract()
    console.log('PASS  Conflict reload aborts tab close, window/app close guard, and document navigation across all 6 editors')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
