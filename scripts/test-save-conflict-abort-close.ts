import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import {
  normalizeDocumentSaveOutcome,
  type DocumentSaveOutcome,
} from '../src/lightweight-office/utils/save-conflict'
import { handleBinaryDocSave } from '../src/lightweight-office/utils/binary-doc-save'
import type { FileStatInfo } from '../src/types/file'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function statTempFile(filePath: string): FileStatInfo {
  const extension = path.extname(filePath).replace(/^\./, '').toLowerCase()
  if (!fs.existsSync(filePath)) {
    return { exists: false, size: 0, modifiedAt: 0, createdAt: 0, extension }
  }
  const st = fs.statSync(filePath)
  return {
    exists: true,
    size: st.size,
    modifiedAt: Math.trunc(st.mtimeMs),
    createdAt: Math.trunc(st.birthtimeMs),
    extension,
  }
}

function writeExternalFile(filePath: string, content: string, bumpMs = 5_000): void {
  fs.writeFileSync(filePath, content, 'utf8')
  const st = fs.statSync(filePath)
  const nextSec = (st.mtimeMs + bumpMs) / 1000
  fs.utimesSync(filePath, nextSec, nextSec)
}

async function flushTicks(count = 8): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function createDomEnv() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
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
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      const id = nextRaf++
      queueMicrotask(() => cb(Date.now()))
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
    document: dom.window.document,
    cleanup() {
      for (const [key, desc] of originals) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else Reflect.deleteProperty(globalThis, key)
      }
      dom.window.close()
    },
  }
}

async function testOutcomeNormalizationAndShortcutSave(): Promise<void> {
  assert.equal(normalizeDocumentSaveOutcome('reloaded'), 'reloaded')
  assert.equal(normalizeDocumentSaveOutcome('saved'), 'saved')
  assert.equal(normalizeDocumentSaveOutcome(undefined), 'saved')

  let alertCount = 0
  let errorCount = 0
  await handleBinaryDocSave(async () => 'reloaded', {
    kind: 'word',
    t: (key) => String(key),
    alert: () => { alertCount += 1 },
    onError: () => { errorCount += 1 },
  })
  await handleBinaryDocSave(async () => 'saved', {
    kind: 'excel',
    t: (key) => String(key),
    alert: () => { alertCount += 1 },
    onError: () => { errorCount += 1 },
  })
  assert.equal(alertCount, 0, 'Ctrl+S conflict reload must not show an error alert')
  assert.equal(errorCount, 0, 'Ctrl+S conflict reload must not log an error')
}

async function testShellCloseQuitAndNavigationAbortOnConflictReload(tempDir: string): Promise<void> {
  const env = createDomEnv()
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { AppError, desktopApi } = await import('../src/platform')
  const { useEditorStore } = await import('../src/stores/editor.store')
  const { useFileSessionStore } = await import('../src/stores/file-session.store')
  const { runCloseGuard } = await import('../src/lib/close-guard')
  const { invalidatePreparedFileCache } = await import('../src/lightweight-office/utils/file-io')
  const { LightweightDocumentEditor } = await import('../src/lightweight-office/LightweightDocumentEditor')

  const docA = path.join(tempDir, 'alpha.txt')
  const docB = path.join(tempDir, 'beta.txt')
  fs.writeFileSync(docA, 'initial-alpha', 'utf8')
  fs.writeFileSync(docB, 'initial-beta', 'utf8')

  const origFiles = { ...desktopApi.files }
  const origDocs = { ...desktopApi.documents }
  const origAlert = env.window.alert
  const origConfirm = env.window.confirm
  let simulateCasConflict = false
  let pendingExternalContent: string | null = null
  let alertCalls = 0

  env.window.alert = () => { alertCalls += 1 }
  env.window.confirm = () => true

  desktopApi.files.stat = async (targetPath: string) => statTempFile(targetPath)
  desktopApi.files.open = async (targetPath: string) => ({ path: targetPath, recent: [] } as never)
  desktopApi.files.getRecent = async () => []
  desktopApi.files.getGrantId = () => 'test-grant'
  desktopApi.files.selectSaveFile = async () => null
  desktopApi.documents.readFile = async (targetPath: string) => new Uint8Array(fs.readFileSync(targetPath))
  desktopApi.documents.setOpenFiles = async () => ({ success: true })
  desktopApi.documents.saveText = async (targetPath: string, content: string, _encoding, options) => {
    if (simulateCasConflict && !options?.forceOverwrite) {
      if (pendingExternalContent !== null) {
        fs.writeFileSync(targetPath, pendingExternalContent, 'utf8')
        pendingExternalContent = null
      }
      throw new AppError({
        code: 'file-conflict',
        message: 'File changed externally',
      })
    }
    fs.writeFileSync(targetPath, content, 'utf8')
    return { success: true }
  }

  useFileSessionStore.setState({ hydrated: true, openFiles: [docA], activeFile: docA })
  useEditorStore.setState({ currentFile: docA, fileName: 'alpha.txt', isDirty: false, editorReady: false })

  const rootEl = env.document.querySelector('#root')!
  const reactRoot = createRoot(rootEl)

  const setTextareaValue = async (nextValue: string) => {
    const textarea = rootEl.querySelector('textarea') as HTMLTextAreaElement | null
    assert.ok(textarea, 'TextEditor textarea must be mounted')
    const nativeSetter = Object.getOwnPropertyDescriptor(
      env.window.HTMLTextAreaElement.prototype,
      'value',
    )?.set
    assert.ok(nativeSetter, 'HTMLTextAreaElement value setter must exist')
    await act(async () => {
      nativeSetter.call(textarea, nextValue)
      textarea.dispatchEvent(new env.window.Event('input', { bubbles: true }))
    })
    await act(async () => {
      await flushTicks(4)
    })
  }

  const getDialogs = (): Element[] => Array.from(env.document.querySelectorAll('[role="dialog"]'))

  const clickDialogButton = async (dialog: Element, footerIndex: number) => {
    const buttons = Array.from(dialog.querySelectorAll('footer button')) as HTMLButtonElement[]
    assert.ok(buttons[footerIndex], `expected footer button at index ${footerIndex}`)
    await act(async () => {
      buttons[footerIndex].click()
      await flushTicks(10)
    })
  }

  try {
    await act(async () => {
      reactRoot.render(createElement(LightweightDocumentEditor))
    })
    await act(async () => {
      await flushTicks(15)
    })

    const initialTextarea = rootEl.querySelector('textarea') as HTMLTextAreaElement | null
    assert.ok(initialTextarea, 'TextEditor must mount inside LightweightDocumentEditor')
    assert.equal(initialTextarea.value, 'initial-alpha')

    // --- Path 1a: Tab close -> Save -> Conflict -> Discard & Reload ---
    await setTextareaValue('local-edit-before-close')
    assert.equal(useEditorStore.getState().isDirty, true, 'tab must be dirty after edit')

    // Trigger TOCTOU CAS conflict via saveText so shell's 3-button conflict dialog opens
    pendingExternalContent = 'disk-v2-after-close-conflict'
    simulateCasConflict = true

    const closeBtn = rootEl.querySelector('[data-testid="shell-document-tab-bar"] [aria-label]') as HTMLButtonElement | null
    const tabCloseButtons = Array.from(
      rootEl.querySelectorAll('[data-testid="shell-document-tab-bar"] button'),
    ) as HTMLButtonElement[]
    const closeTabButton = tabCloseButtons.find((btn) => btn.getAttribute('aria-label')?.toLowerCase().includes('close') || btn.getAttribute('aria-label')?.includes('关闭')) ?? closeBtn
    assert.ok(closeTabButton, 'tab close button must exist')

    await act(async () => {
      closeTabButton.click()
      await flushTicks(6)
    })
    assert.equal(getDialogs().length, 1, 'SaveConfirmDialog must open when closing dirty tab')

    // Click primary "Save" in SaveConfirmDialog -> triggers conflict dialog
    await clickDialogButton(getDialogs()[0], 0)
    assert.equal(getDialogs().length, 2, 'conflict dialog must appear on top of save confirm dialog')

    // Click tertiary "Discard & Reload" in conflict dialog (footer button index 2)
    await clickDialogButton(getDialogs()[1], 2)

    assert.equal(getDialogs().length, 0, 'both save confirm and conflict dialogs must close after reload')
    assert.equal(useEditorStore.getState().currentFile, docA, 'tab must remain open after conflict reload')
    assert.equal(useEditorStore.getState().isDirty, false, 'dirty state must be cleared after conflict reload')
    assert.equal((rootEl.querySelector('textarea') as HTMLTextAreaElement).value, 'disk-v2-after-close-conflict')
    assert.equal(alertCalls, 0, 'conflict reload must not show error alerts')

    // --- Path 2a: Window/App close guard (runCloseGuard) -> Save -> Conflict -> Discard & Reload ---
    await setTextareaValue('local-edit-before-quit')
    assert.equal(useEditorStore.getState().isDirty, true)
    pendingExternalContent = 'disk-v3-after-quit-conflict'
    simulateCasConflict = true

    const abortController = new AbortController()
    let guardPromise!: Promise<boolean>
    await act(async () => {
      guardPromise = runCloseGuard(abortController.signal)
      await flushTicks(6)
    })
    assert.equal(getDialogs().length, 1, 'guard SaveConfirmDialog must open')

    await clickDialogButton(getDialogs()[0], 0)
    assert.equal(getDialogs().length, 2, 'conflict dialog must appear during close guard save')

    // Choose Discard & Reload
    await clickDialogButton(getDialogs()[1], 2)
    const quitAllowed = await guardPromise
    assert.equal(quitAllowed, false, 'close/quit guard MUST abort when user chooses conflict reload')
    assert.equal(getDialogs().length, 0, 'guard dialog must close after conflict reload')
    assert.equal(useEditorStore.getState().currentFile, docA, 'tab must remain open after aborted quit')
    assert.equal(useEditorStore.getState().isDirty, false, 'tab must be clean after reload')
    assert.equal((rootEl.querySelector('textarea') as HTMLTextAreaElement).value, 'disk-v3-after-quit-conflict')

    // --- Path 3a: Navigation guard -> Save -> Conflict -> Discard & Reload ---
    await setTextareaValue('local-edit-before-navigate')
    assert.equal(useEditorStore.getState().isDirty, true)
    pendingExternalContent = 'disk-v4-after-nav-conflict'
    simulateCasConflict = true

    await act(async () => {
      useEditorStore.getState().setCurrentFile(docB, 'beta.txt')
      await flushTicks(6)
    })
    assert.equal(getDialogs().length, 1, 'navigation SaveConfirmDialog must open')

    await clickDialogButton(getDialogs()[0], 0)
    assert.equal(getDialogs().length, 2, 'conflict dialog must appear during navigation save')

    // Choose Discard & Reload
    await clickDialogButton(getDialogs()[1], 2)
    assert.equal(getDialogs().length, 0, 'navigation dialog must close after conflict reload')
    assert.equal(useEditorStore.getState().currentFile, docA, 'navigation MUST be aborted on conflict reload')
    assert.equal(useEditorStore.getState().isDirty, false, 'tab must be clean after reload')
    assert.equal((rootEl.querySelector('textarea') as HTMLTextAreaElement).value, 'disk-v4-after-nav-conflict')

    // --- Control Case 1: Navigation guard -> Save -> Conflict -> Overwrite proceeds ---
    await setTextareaValue('local-overwrite-before-navigate')
    simulateCasConflict = true
    await act(async () => {
      useEditorStore.getState().setCurrentFile(docB, 'beta.txt')
      await flushTicks(6)
    })
    assert.equal(getDialogs().length, 1)
    await clickDialogButton(getDialogs()[0], 0)
    assert.equal(getDialogs().length, 2)
    // Choose primary "Overwrite" (footer button index 0)
    await clickDialogButton(getDialogs()[1], 0)
    assert.equal(getDialogs().length, 0)
    assert.equal(fs.readFileSync(docA, 'utf8'), 'local-overwrite-before-navigate')
    assert.equal(useEditorStore.getState().currentFile, docB, 'navigation must proceed after overwrite')

    // --- Control Case 2: Close guard -> Save -> Conflict -> Overwrite allows quit ---
    await act(async () => {
      await flushTicks(10)
    })
    await setTextareaValue('local-overwrite-before-quit')
    simulateCasConflict = true
    let quitAllowedOverwritePromise!: Promise<boolean>
    await act(async () => {
      quitAllowedOverwritePromise = runCloseGuard(new AbortController().signal)
      await flushTicks(6)
    })
    assert.equal(getDialogs().length, 1)
    await clickDialogButton(getDialogs()[0], 0)
    assert.equal(getDialogs().length, 2)
    await clickDialogButton(getDialogs()[1], 0)
    assert.equal(await quitAllowedOverwritePromise, true, 'close/quit guard must allow quit after overwrite')
    assert.equal(fs.readFileSync(docB, 'utf8'), 'local-overwrite-before-quit')

    // --- Control Case 3: Tab close -> Save -> Conflict -> Overwrite closes tab ---
    await setTextareaValue('local-overwrite-before-tab-close')
    simulateCasConflict = true
    const tabCloseBtnsAfter = Array.from(
      rootEl.querySelectorAll('[data-testid="shell-document-tab-bar"] button'),
    ) as HTMLButtonElement[]
    const closeActiveBtn = tabCloseBtnsAfter.filter((btn) => (
      btn.getAttribute('aria-label')?.toLowerCase().includes('close')
      || btn.getAttribute('aria-label')?.includes('关闭')
    )).at(-1)
    assert.ok(closeActiveBtn, 'active tab close button must exist')
    await act(async () => {
      closeActiveBtn.click()
      await flushTicks(6)
    })
    assert.equal(getDialogs().length, 1)
    await clickDialogButton(getDialogs()[0], 0)
    assert.equal(getDialogs().length, 2)
    await clickDialogButton(getDialogs()[1], 0)
    assert.equal(getDialogs().length, 0)
    assert.equal(fs.readFileSync(docB, 'utf8'), 'local-overwrite-before-tab-close')
    assert.equal(useEditorStore.getState().currentFile, docA, 'closed beta.txt tab must fall back to alpha.txt')
    assert.equal(alertCalls, 0)
  } finally {
    await act(async () => {
      reactRoot.unmount()
    })
    invalidatePreparedFileCache(docA)
    invalidatePreparedFileCache(docB)
    Object.assign(desktopApi.files, origFiles)
    Object.assign(desktopApi.documents, origDocs)
    env.window.alert = origAlert
    env.window.confirm = origConfirm
    useEditorStore.setState({ currentFile: null, fileName: null, isDirty: false, editorReady: false })
    useFileSessionStore.setState({ hydrated: false, openFiles: [], activeFile: null })
    env.cleanup()
  }
}

async function testPdfAndPresentationSaveOutcomes(tempDir: string): Promise<void> {
  const env = createDomEnv()
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { AppError, configureTauriBindings, desktopApi } = await import('../src/platform')
  const { registerSaveConflictDialogHandler } = await import('../src/lightweight-office/utils/save-conflict')
  const { usePdfSave } = await import('../src/lightweight-office/editors/use-pdf-save')
  const { PresentationFileSession } = await import('../src/lightweight-office/utils/presentation-file-session')
  const { usePresentationFileActions } = await import('../src/lightweight-office/editors/use-presentation-file-actions')

  const pdfPath = path.join(tempDir, 'sample.pdf')
  const pptxPath = path.join(tempDir, 'deck.pptx')
  fs.writeFileSync(pdfPath, '%PDF-1.4 v1')
  fs.writeFileSync(pptxPath, 'pptx-v1')
  const initialPdfStat = statTempFile(pdfPath)

  let nextDialogChoice: 'overwrite' | 'save-as' | 'reload' | 'cancel' = 'reload'
  let forceConflictOnBinary = false
  let confirmResult = true

  configureTauriBindings({
    invoke: async <T,>(command: string, args?: unknown, options?: { headers?: Record<string, string> }): Promise<T> => {
      if (command === 'files_stat') {
        const payload = (args ?? {}) as Record<string, unknown>
        return statTempFile(String(payload.path)) as unknown as T
      }
      if (command === 'documents_save_binary') {
        const headers = options?.headers ?? {}
        if (forceConflictOnBinary && headers['x-wae-force-overwrite'] !== 'true') {
          throw new AppError({ code: 'file-conflict', message: 'Conflict' })
        }
        return undefined as unknown as T
      }
      if (command === 'documents_prepare_presentation') {
        return { buffer: new Uint8Array([1, 2, 3]).buffer } as unknown as T
      }
      if (command === 'files_read_binary') {
        return new Uint8Array([1, 2, 3]) as unknown as T
      }
      if (command === 'app_dialog_confirm') {
        return confirmResult as unknown as T
      }
      if (command === 'app_dialog_alert') {
        return undefined as unknown as T
      }
      throw new Error(`Unexpected command: ${command}`)
    },
  })

  const unregisterDialog = registerSaveConflictDialogHandler(async () => nextDialogChoice)
  desktopApi.files.registerGrant({ path: pdfPath, grantId: 'pdf-grant' })
  desktopApi.files.registerGrant({ path: pptxPath, grantId: 'pptx-grant' })

  const rootEl = env.document.querySelector('#root')!
  const reactRoot = createRoot(rootEl)

  try {
    // 1. PDF: pre-write stat conflict reload AND CAS file-conflict reload both return 'reloaded'
    let registeredPdfSave: (() => Promise<DocumentSaveOutcome | void>) | null = null
    const mockClient = {
      isDegraded: false,
      save: async () => ({ data: new Uint8Array([37, 80, 68, 70]).buffer }),
      markSaved: async () => ({ canUndo: false, canRedo: false, dirty: false }),
    }
    const clientRef = { current: mockClient as never }
    const dirtyRef = { current: true }
    const baselineRef = { current: initialPdfStat as FileStatInfo | null }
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
        editEpochRef,
        queuedEditsRef,
        mutationQueueRef,
        hasUncommittedText: () => false,
        discardFreshAnnotations: () => {},
        blurActiveTextEditor: () => {},
        flushBodyDrafts: () => {},
        preserveViewForReload: () => {},
        requestReload: () => {},
        onSaveSuccess: () => {},
        onRegisterSave: (fn) => { registeredPdfSave = fn },
      })
      return null
    }

    await act(async () => {
      reactRoot.render(createElement(PdfHarness))
    })
    assert.ok(registeredPdfSave)

    // Pre-write stat conflict -> reload
    writeExternalFile(pdfPath, '%PDF-1.4 externally-changed')
    confirmResult = true
    let pdfOutcome: DocumentSaveOutcome | void = undefined
    await act(async () => {
      pdfOutcome = await registeredPdfSave!()
    })
    assert.equal(pdfOutcome, 'reloaded', 'PDF pre-write conflict reload must return "reloaded"')

    // CAS file-conflict -> reload
    baselineRef.current = statTempFile(pdfPath)
    dirtyRef.current = true
    forceConflictOnBinary = true
    nextDialogChoice = 'reload'
    await act(async () => {
      pdfOutcome = await registeredPdfSave!()
    })
    assert.equal(pdfOutcome, 'reloaded', 'PDF CAS conflict reload must return "reloaded"')

    // CAS file-conflict -> overwrite -> saved (normalized)
    dirtyRef.current = true
    nextDialogChoice = 'overwrite'
    await act(async () => {
      pdfOutcome = await registeredPdfSave!()
    })
    assert.equal(normalizeDocumentSaveOutcome(pdfOutcome), 'saved', 'PDF overwrite must normalize to "saved"')

    // 2. Presentation: pre-write stat conflict reload AND CAS file-conflict reload both return 'reloaded'
    const session = new PresentationFileSession(pptxPath)
    session.open()
    session.bytes = new Uint8Array([1, 2, 3]).buffer
    session.setBaselineStat(statTempFile(pptxPath))
    let registeredSlideSave: (() => Promise<DocumentSaveOutcome | void>) | null = null
    let slideSaveSuccessCalls = 0
    let slideContentChangedCalls = 0

    const origPreparePresentation = desktopApi.documents.preparePresentation
    desktopApi.documents.preparePresentation = async () => ({
      path: pptxPath,
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      converted: false,
      data: new Uint8Array([4, 5, 6]),
    } as never)

    function SlideHarness() {
      usePresentationFileActions({
        file: session,
        adoptEditedSlide: () => {},
        contentChanged: () => { slideContentChangedCalls += 1 },
        onSaveSuccess: () => { slideSaveSuccessCalls += 1 },
        onRegisterSave: (fn) => { registeredSlideSave = fn },
      })
      return null
    }

    await act(async () => {
      reactRoot.render(createElement(SlideHarness))
    })
    assert.ok(registeredSlideSave)

    // Pre-write stat conflict -> reload
    writeExternalFile(pptxPath, 'pptx-v2-external')
    confirmResult = true
    let slideOutcome: DocumentSaveOutcome | void = undefined
    await act(async () => {
      slideOutcome = await registeredSlideSave!()
    })
    assert.equal(slideOutcome, 'reloaded', 'Presentation pre-write conflict reload must return "reloaded"')
    assert.equal(slideSaveSuccessCalls, 1)
    assert.equal(slideContentChangedCalls, 1)

    // CAS file-conflict -> reload
    forceConflictOnBinary = true
    nextDialogChoice = 'reload'
    await act(async () => {
      slideOutcome = await registeredSlideSave!()
    })
    assert.equal(slideOutcome, 'reloaded', 'Presentation CAS conflict reload must return "reloaded"')
    assert.equal(slideSaveSuccessCalls, 2)

    // CAS file-conflict -> overwrite -> 'saved'
    nextDialogChoice = 'overwrite'
    await act(async () => {
      slideOutcome = await registeredSlideSave!()
    })
    assert.equal(slideOutcome, 'saved', 'Presentation overwrite must return "saved"')
    assert.equal(slideSaveSuccessCalls, 3)

    desktopApi.documents.preparePresentation = origPreparePresentation
  } finally {
    unregisterDialog()
    await act(async () => {
      reactRoot.unmount()
    })
    desktopApi.files.forgetGrant(pdfPath)
    desktopApi.files.forgetGrant(pptxPath)
    configureTauriBindings(undefined)
    env.cleanup()
  }
}

function testAllSixEditorsConflictReloadSourceContracts(): void {
  const shellSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/LightweightDocumentEditor.tsx'),
    'utf8',
  )
  assert.match(shellSrc, /const outcome = normalizeDocumentSaveOutcome\(await save\(\)\)/)
  assert.match(shellSrc, /if \(outcome === 'reloaded'\) \{\s*setSavePromptTab\(null\)\s*return\s*\}/)
  assert.match(shellSrc, /if \(outcome === 'reloaded'\) \{\s*prompt\('cancel'\)\s*return\s*\}/)
  assert.match(shellSrc, /clearNavigationPrompt\(\)\s*if \(outcome === 'reloaded'\) return\s*navigationPrompt\.open\(\)/)

  const checkReloadReturns = (relPath: string, minCount: number) => {
    const src = fs.readFileSync(path.join(root, relPath), 'utf8')
    const matches = src.match(/return\s+(?:'reloaded'|\(await reloadCodeFromDisk\(\)\)\s*\?\s*'reloaded'\s*:\s*undefined|reloaded\s*\?\s*'reloaded'\s*:\s*'saved')/g) ?? []
    assert.ok(
      matches.length >= minCount,
      `${relPath} must return 'reloaded' on at least ${minCount} conflict reload path(s), found ${matches.length}`,
    )
  }

  // All 6 editors covered:
  checkReloadReturns('src/lightweight-office/editors/TextEditor.tsx', 1) // shared reloadTabFromDisk used by both branches
  checkReloadReturns('src/lightweight-office/editors/CodeEditor.tsx', 2)
  checkReloadReturns('src/lightweight-office/editors/WordEditor.tsx', 2)
  checkReloadReturns('src/lightweight-office/editors/ExcelEditor.tsx', 2)
  checkReloadReturns('src/lightweight-office/editors/use-pdf-save.ts', 2)
  checkReloadReturns('src/lightweight-office/editors/use-presentation-file-actions.ts', 1) // shared onReloaded flag used by both branches in presentation-file-session.ts
}

async function main(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-conflict-abort-'))
  try {
    await testOutcomeNormalizationAndShortcutSave()
    await testShellCloseQuitAndNavigationAbortOnConflictReload(tempDir)
    await testPdfAndPresentationSaveOutcomes(tempDir)
    testAllSixEditorsConflictReloadSourceContracts()
    console.log('test-save-conflict-abort-close: all shell close/quit/navigation abort and 6-editor outcome checks passed')
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
