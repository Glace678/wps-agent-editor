import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { AppError } from '../src/platform/app-error'
import {
  registerSaveConflictDialogHandler,
  resolveFileConflictChoice,
  type PendingConflictReloadSlot,
  type SaveConflictResolution,
} from '../src/lightweight-office/utils/save-conflict'
import { resolvePdfSaveTarget } from '../src/lightweight-office/pdf/pdf-save-target'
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

async function testResolveFileConflictChoiceDialogAndFallback(): Promise<void> {
  let confirmCalls = 0
  let dialogChoice: SaveConflictResolution = 'overwrite'
  const dialogRequests: Array<{ fileName: string; filePath: string }> = []
  const unregister = registerSaveConflictDialogHandler(async (req) => {
    dialogRequests.push(req)
    return dialogChoice
  })
  try {
    for (const expected of ['overwrite', 'save-as', 'reload', 'cancel'] as const) {
      dialogChoice = expected
      const result = await resolveFileConflictChoice({
        fileName: 'draft.docx',
        filePath: '/tmp/draft.docx',
        confirm: () => {
          confirmCalls += 1
          return true
        },
        conflictMessage: 'External change detected',
      })
      assert.equal(result, expected)
    }
    assert.equal(dialogRequests.length, 4)
    assert.equal(confirmCalls, 0, 'registered 3-way SaveConfirmDialog handler must never invoke legacy confirmDialog')
  } finally {
    unregister()
  }

  // Fallback when no dialog handler is registered
  const cancelWithoutConfirm = await resolveFileConflictChoice({
    fileName: 'draft.docx',
    filePath: '/tmp/draft.docx',
  })
  assert.equal(cancelWithoutConfirm, 'cancel')
}

async function testResolvePdfSaveTargetWithTempFiles(tempDir: string): Promise<void> {
  const pdfPath = path.join(tempDir, 'report.pdf')
  const copyPath = path.join(tempDir, 'report-copy.pdf')
  fs.writeFileSync(pdfPath, '%PDF-1.4 initial')

  let warnSignedCalls = 0
  let chooseCopyCalls = 0
  const baseOptions = {
    path: pdfPath,
    signed: false,
    current: () => true,
    warnSigned: () => {
      warnSignedCalls += 1
    },
    chooseCopy: async () => {
      chooseCopyCalls += 1
      return copyPath
    },
  }

  // Unsigned PDF -> write directly (external conflict check is deferred to backend expectedBaseline)
  const direct = await resolvePdfSaveTarget(baseOptions)
  assert.deepEqual(direct, { action: 'write', path: pdfPath })
  assert.equal(warnSignedCalls, 0)
  assert.equal(chooseCopyCalls, 0)

  // Even if file was modified externally, unsigned resolvePdfSaveTarget still proceeds to backend CAS write
  fs.writeFileSync(pdfPath, '%PDF-1.4 externally-modified-body')
  const afterExternalEdit = await resolvePdfSaveTarget(baseOptions)
  assert.deepEqual(afterExternalEdit, { action: 'write', path: pdfPath })
  assert.equal(warnSignedCalls, 0)
  assert.equal(chooseCopyCalls, 0)

  // Signed PDF -> warn and choose copy path
  const signedCopy = await resolvePdfSaveTarget({ ...baseOptions, signed: true })
  assert.deepEqual(signedCopy, { action: 'write', path: copyPath })
  assert.equal(warnSignedCalls, 1)
  assert.equal(chooseCopyCalls, 1)

  // Signed PDF with cancelled Save As dialog -> cancelled
  const signedCancelled = await resolvePdfSaveTarget({
    ...baseOptions,
    signed: true,
    chooseCopy: async () => null,
  })
  assert.deepEqual(signedCancelled, { action: 'cancelled' })
  assert.equal(warnSignedCalls, 2)
}

async function testUsePdfSaveReloadAndBaselineClear(tempDir: string): Promise<void> {
  const dom = new JSDOM('<div id="host"></div>', { url: 'http://localhost/' })
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const previousGlobals = Object.entries(globals).map(([key, value]) => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    return [key, desc] as const
  })

  const { configureTauriBindings, desktopApi } = await import('../src/platform')
  const { usePdfSave } = await import('../src/lightweight-office/editors/use-pdf-save')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')

  const pdfPath = path.join(tempDir, 'editable.pdf')
  const copyPath = path.join(tempDir, 'editable-copy.pdf')
  fs.writeFileSync(pdfPath, '%PDF-1.4 v1')
  const initialStat = statTempFile(pdfPath)

  let statMode: 'real' | 'throw-after-write' | 'missing-after-write' = 'real'
  let writeCount = 0
  let selectSaveCalls = 0
  let confirmCalls = 0
  const originalConfirm = dom.window.confirm
  const originalAlert = dom.window.alert
  const originalWarn = console.warn
  dom.window.confirm = () => {
    confirmCalls += 1
    return true
  }
  dom.window.alert = () => {}
  console.warn = () => {}

  const grantPaths = new Map<string, string>([
    ['test-pdf-grant', pdfPath],
    ['test-save-grant', copyPath],
  ])

  configureTauriBindings({
    invoke: async <T,>(command: string, args?: unknown, options?: { headers?: Record<string, string> }): Promise<T> => {
      if (command === 'files_stat') {
        const payload = (args ?? {}) as Record<string, unknown>
        const target = String(payload.path)
        if (writeCount > 0 && statMode === 'throw-after-write') {
          throw new Error('simulated stat failure')
        }
        if (writeCount > 0 && statMode === 'missing-after-write') {
          return { exists: false, size: 0, modifiedAt: 0, createdAt: 0, extension: 'pdf' } as unknown as T
        }
        return statTempFile(target) as unknown as T
      }
      if (command === 'documents_save_binary') {
        const grantId = options?.headers?.['x-wae-grant-id'] ?? ''
        const target = grantPaths.get(grantId)
        assert.ok(target, `unexpected grantId for saveBinary: ${grantId}`)
        const forceOverwrite = options?.headers?.['x-wae-force-overwrite'] === 'true'
        const expectedModifiedAt = options?.headers?.['x-wae-expected-modified-at']
        const expectedSize = options?.headers?.['x-wae-expected-size']
        if (!forceOverwrite && expectedModifiedAt !== undefined && expectedSize !== undefined) {
          const currentStat = statTempFile(target)
          if (
            !currentStat.exists
            || currentStat.size !== Number(expectedSize)
            || currentStat.modifiedAt !== Number(expectedModifiedAt)
          ) {
            throw new AppError({
              code: 'file-conflict',
              message: 'File was modified externally since it was loaded',
            })
          }
        }
        writeCount += 1
        const bytes = args instanceof Uint8Array ? args : new Uint8Array(args as ArrayBuffer)
        fs.writeFileSync(target, Buffer.from(bytes))
        return undefined as unknown as T
      }
      if (command === 'files_select_save_file') {
        selectSaveCalls += 1
        return { path: copyPath, grantId: 'test-save-grant' } as unknown as T
      }
      if (command === 'files_open') {
        const payload = (args ?? {}) as Record<string, unknown>
        return { path: String(payload.path), grantId: 'test-open-grant', recent: [] } as unknown as T
      }
      if (command === 'app_dialog_alert') {
        const payload = (args ?? {}) as { message?: string }
        dom.window.alert(payload.message ?? '')
        return undefined as unknown as T
      }
      if (command === 'app_dialog_confirm') {
        const payload = (args ?? {}) as { message?: string }
        return Boolean(dom.window.confirm(payload.message ?? '')) as unknown as T
      }
      throw new Error(`Unexpected command: ${command}`)
    },
  })

  desktopApi.files.registerGrant({ path: pdfPath, grantId: 'test-pdf-grant' })
  const rootEl = dom.window.document.querySelector('#host')!
  const reactRoot = createRoot(rootEl)

  let nextConflictChoice: SaveConflictResolution = 'reload'
  let conflictDialogCalls = 0
  const unregisterDialog = registerSaveConflictDialogHandler(async () => {
    conflictDialogCalls += 1
    return nextConflictChoice
  })

  try {
    let registeredSave: (() => Promise<void>) | null = null
    let saveSuccessCalls = 0
    let reloadRequests = 0
    let markSavedCalls = 0
    let clientSaveCalls = 0
    const mockClient = {
      isDegraded: false,
      save: async () => {
        clientSaveCalls += 1
        return { data: new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]).buffer }
      },
      markSaved: async () => {
        markSavedCalls += 1
        return { canUndo: false, canRedo: false, dirty: false }
      },
    }
    const clientRef = { current: mockClient as never }
    const dirtyRef = { current: true }
    const baselineRef = { current: initialStat as FileStatInfo | null }
    const pendingConflictReloadRef: PendingConflictReloadSlot = { current: null }
    const editEpochRef = { current: 1 }
    const queuedEditsRef = { current: 0 }
    const mutationQueueRef = { current: Promise.resolve() }

    function Harness() {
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
          reloadRequests += 1
          pendingConflictReloadRef.current?.resolve()
        },
        onSaveSuccess: () => { saveSuccessCalls += 1 },
        onRegisterSave: (fn) => { registeredSave = fn },
      })
      return null
    }

    await act(async () => {
      reactRoot.render(createElement(Harness))
    })
    assert.ok(registeredSave, 'usePdfSave must register a save callback')

    // Case 1a: Conflict cancel -> aborts save without opening Save As or calling legacy confirmDialog
    fs.writeFileSync(pdfPath, '%PDF-1.4 externally-changed-v2')
    nextConflictChoice = 'cancel'
    await assert.rejects(async () => {
      await act(async () => {
        await registeredSave!()
      })
    })
    assert.equal(conflictDialogCalls, 1)
    assert.equal(confirmCalls, 0, 'PDF conflict must never call legacy confirmDialog')
    assert.equal(selectSaveCalls, 0, 'cancel must not trigger Save As')
    assert.equal(dirtyRef.current, true, 'cancel must keep dirtyRef=true')

    // Case 1b: Conflict reload -> triggers requestReload and does not clear dirtyRef before reload finishes
    nextConflictChoice = 'reload'
    await act(async () => {
      await registeredSave!()
    })
    assert.equal(conflictDialogCalls, 2)
    assert.equal(confirmCalls, 0)
    assert.equal(reloadRequests, 1, 'conflict reload must trigger requestReload')
    assert.equal(dirtyRef.current, true, 'dirtyRef must remain true until conflict reload succeeds')
    assert.equal(saveSuccessCalls, 0, 'onSaveSuccess must not be called before conflict reload finishes')

    // Case 1c: Conflict overwrite -> retries with forceOverwrite: true without re-exporting PDF bytes
    nextConflictChoice = 'overwrite'
    const savesBeforeOverwrite = clientSaveCalls
    await act(async () => {
      await registeredSave!()
    })
    assert.equal(conflictDialogCalls, 3)
    assert.equal(confirmCalls, 0)
    assert.equal(clientSaveCalls, savesBeforeOverwrite + 1, 'overwrite retry must reuse exported PDF bytes')
    assert.equal(writeCount, 1)
    assert.equal(dirtyRef.current, false)
    assert.equal(saveSuccessCalls, 1)

    // Case 2: Post-save stat throws -> baselineRef.current must be cleared to null
    pendingConflictReloadRef.current = null
    baselineRef.current = statTempFile(pdfPath)
    dirtyRef.current = true
    writeCount = 0
    statMode = 'throw-after-write'
    await act(async () => {
      await registeredSave!()
    })
    assert.equal(writeCount, 1)
    assert.equal(markSavedCalls, 2, 'same-target save must checkpoint journal via markSaved after disk write')
    assert.equal(baselineRef.current, null, 'post-save stat throw must clear baselineRef to null')
    assert.equal(dirtyRef.current, false)
    assert.equal(saveSuccessCalls, 2)

    // Case 3: Post-save stat reports exists: false -> baselineRef.current must be cleared to null
    baselineRef.current = statTempFile(pdfPath)
    dirtyRef.current = true
    writeCount = 0
    statMode = 'missing-after-write'
    await act(async () => {
      await registeredSave!()
    })
    assert.equal(writeCount, 1)
    assert.equal(markSavedCalls, 3)
    assert.equal(baselineRef.current, null, 'post-save missing stat must clear baselineRef to null')
    assert.equal(saveSuccessCalls, 3)

    // Case 4: File deleted before save -> backend returns file-conflict -> 3-way dialog chooses Save As without confirmDialog
    statMode = 'real'
    baselineRef.current = statTempFile(pdfPath)
    fs.unlinkSync(pdfPath)
    dirtyRef.current = true
    confirmCalls = 0
    selectSaveCalls = 0
    writeCount = 0
    nextConflictChoice = 'save-as'
    await act(async () => {
      await registeredSave!()
    })
    assert.equal(confirmCalls, 0, 'deleted PDF must not invoke legacy confirmDialog')
    assert.equal(selectSaveCalls, 1, 'deleted PDF Save As choice must open Save As dialog')
    assert.equal(fs.existsSync(copyPath), true, 'deleted PDF Save As must write to chosen copy path')
  } finally {
    unregisterDialog()
    await act(async () => {
      reactRoot.unmount()
    })
    desktopApi.files.forgetGrant(pdfPath)
    desktopApi.files.forgetGrant(copyPath)
    configureTauriBindings(undefined)
    dom.window.confirm = originalConfirm
    dom.window.alert = originalAlert
    console.warn = originalWarn
    for (const [key, desc] of previousGlobals) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
}

function testEditorConflictReloadContracts(): void {
  const wordSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/WordEditor.tsx'),
    'utf8',
  )
  const excelSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/ExcelEditor.tsx'),
    'utf8',
  )
  const pdfViewerSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/PdfViewer.tsx'),
    'utf8',
  )
  const pdfSaveSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/use-pdf-save.ts'),
    'utf8',
  )

  // All 6 editors must NOT invoke legacy checkSaveConflict
  for (const relPath of [
    'src/lightweight-office/editors/TextEditor.tsx',
    'src/lightweight-office/editors/CodeEditor.tsx',
    'src/lightweight-office/editors/WordEditor.tsx',
    'src/lightweight-office/editors/ExcelEditor.tsx',
    'src/lightweight-office/editors/use-pdf-save.ts',
    'src/lightweight-office/utils/presentation-file-session.ts',
  ]) {
    const src = fs.readFileSync(path.join(root, relPath), 'utf8')
    assert.doesNotMatch(src, /\bcheckSaveConflict\b/, `${relPath} must not call legacy checkSaveConflict`)
    assert.match(src, /resolveFileConflictChoice\(/, `${relPath} must use unified resolveFileConflictChoice`)
  }

  // WordEditor: reload branch must not call onSaveSuccess() before setReloadToken; onReady clears it
  const wordReloadBranch = /else if \(choice === 'reload'\) \{[\s\S]*?\n        \}/.exec(wordSrc)?.[0]
  assert.ok(wordReloadBranch, 'WordEditor must have a conflict reload branch')
  assert.equal(wordReloadBranch.includes('onSaveSuccess('), false, 'WordEditor must not call onSaveSuccess before reload finishes')
  assert.ok(wordReloadBranch.includes('beginPendingConflictReload(pendingConflictReloadRef, filePath)'), 'WordEditor must mark pending conflict reload')
  assert.ok(wordReloadBranch.includes('setReloadToken('), 'WordEditor must preserve setReloadToken reload flow')

  // ExcelEditor: reload branch must not call onSaveSuccess() before setReloadToken; handleWorkbookRef clears it
  const excelReloadBranch = /else if \(choice === 'reload'\) \{[\s\S]*?\n            \}/.exec(excelSrc)?.[0]
  assert.ok(excelReloadBranch, 'ExcelEditor must have a conflict reload branch')
  assert.equal(excelReloadBranch.includes('onSaveSuccess('), false, 'ExcelEditor must not call onSaveSuccess before reload finishes')
  assert.ok(excelReloadBranch.includes('beginPendingConflictReload(pendingConflictReloadRef, filePath)'), 'ExcelEditor must mark pending conflict reload')
  assert.ok(excelReloadBranch.includes('setReloadToken('), 'ExcelEditor must preserve setReloadToken reload flow')

  // PdfViewer & usePdfSave: reload branch must not clear dirtyRef or call onSaveSuccess(); ready() clears it
  const pdfReloadBranch = /if \(outcome\.reloaded\) \{[\s\S]*?\n      \}/.exec(pdfSaveSrc)?.[0]
  assert.ok(pdfReloadBranch, 'usePdfSave must have a conflict reload branch')
  assert.equal(pdfReloadBranch.includes('dirtyRef.current = false'), false, 'usePdfSave must not clear dirtyRef before reload finishes')
  assert.equal(pdfReloadBranch.includes('onSaveSuccess('), false, 'usePdfSave must not call onSaveSuccess before reload finishes')
  assert.ok(pdfReloadBranch.includes('requestReload()'), 'usePdfSave must preserve requestReload flow')
  assert.ok(pdfViewerSrc.includes('resolvePendingConflictReload'), 'PdfViewer must resolve pending conflict reload when reload finishes')
}

async function testUsePdfSaveJournalSyncCopyHandoffAndExport(tempDir: string): Promise<void> {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><html><body><div id="host2"></div></body></html>', {
    url: 'http://localhost/',
  })
  const globalsToRestore: Array<[string, unknown]> = [
    ['window', dom.window],
    ['document', dom.window.document],
    ['HTMLElement', dom.window.HTMLElement],
    ['Node', dom.window.Node],
    ['IS_REACT_ACT_ENVIRONMENT', true],
  ]
  const previousGlobals = globalsToRestore.map(([key, value]) => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    return [key, desc] as const
  })

  const { configureTauriBindings, desktopApi } = await import('../src/platform')
  const { getFileGrantId } = await import('../src/platform/grants')
  const { useEditorStore } = await import('../src/stores/editor.store')
  const { MuPdfClientError } = await import('../src/lightweight-office/pdf/mupdf-client')
  const { usePdfSave } = await import('../src/lightweight-office/editors/use-pdf-save')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')

  const pdfPath = path.join(tempDir, 'signed-source.pdf')
  const copyPath = path.join(tempDir, 'signed-copy.pdf')
  const exportPath = path.join(tempDir, 'exported-pages.pdf')
  fs.writeFileSync(pdfPath, '%PDF-1.4 source')
  const initialStat = statTempFile(pdfPath)

  const originalAlert = dom.window.alert
  const originalConfirm = dom.window.confirm
  const originalWarn = console.warn
  dom.window.alert = () => {}
  dom.window.confirm = () => false
  console.warn = () => {}

  const grantPaths = new Map<string, string>([
    ['grant-src', pdfPath],
    ['grant-copy', copyPath],
    ['grant-export', exportPath],
  ])

  let selectSaveTarget = copyPath
  let selectSaveGrantId = 'grant-copy'
  let onBeforeSaveBinaryWrite: (() => void) | null = null
  let onDuringSelectSaveFile: (() => Promise<void>) | null = null
  let binaryWriteCount = 0

  configureTauriBindings({
    invoke: async <T,>(command: string, args?: unknown, options?: { headers?: Record<string, string> }): Promise<T> => {
      if (command === 'files_stat') {
        const payload = (args ?? {}) as Record<string, unknown>
        return statTempFile(String(payload.path)) as unknown as T
      }
      if (command === 'documents_save_binary') {
        binaryWriteCount += 1
        onBeforeSaveBinaryWrite?.()
        const grantId = options?.headers?.['x-wae-grant-id'] ?? ''
        const target = grantPaths.get(grantId)
        assert.ok(target, `unexpected grantId: ${grantId}`)
        const bytes = args instanceof Uint8Array ? args : new Uint8Array(args as ArrayBuffer)
        fs.writeFileSync(target, Buffer.from(bytes))
        return undefined as unknown as T
      }
      if (command === 'files_select_save_file') {
        if (onDuringSelectSaveFile) await onDuringSelectSaveFile()
        return { path: selectSaveTarget, grantId: selectSaveGrantId } as unknown as T
      }
      if (command === 'files_open') {
        const payload = (args ?? {}) as Record<string, unknown>
        return { path: String(payload.path), grantId: 'grant-copy-open', recent: [] } as unknown as T
      }
      if (command === 'app_dialog_alert') {
        const payload = (args ?? {}) as { message?: string }
        dom.window.alert(payload.message ?? '')
        return undefined as unknown as T
      }
      if (command === 'app_dialog_confirm') {
        const payload = (args ?? {}) as { message?: string }
        return Boolean(dom.window.confirm(payload.message ?? '')) as unknown as T
      }
      throw new Error(`Unexpected command: ${command}`)
    },
  })

  desktopApi.files.registerGrant({ path: pdfPath, grantId: 'grant-src' })
  useEditorStore.setState({ currentFile: pdfPath, fileName: 'signed-source.pdf' })

  const events: string[] = []
  const originalSetCurrentFile = useEditorStore.getState().setCurrentFile
  useEditorStore.setState({
    setCurrentFile: (nextPath: string | null, nextName?: string | null) => {
      events.push(`setCurrentFile:${nextPath ?? ''}`)
      originalSetCurrentFile(nextPath, nextName)
    },
  })

  const rootEl = dom.window.document.querySelector('#host2')!
  const reactRoot = createRoot(rootEl)

  try {
    let registeredSave: (() => Promise<void>) | null = null
    let saveAsFn: (() => Promise<void>) | null = null
    let exportFn: ((opts: { format: 'pdf' | 'png'; pageIndices: number[] }) => Promise<void>) | null = null
    const markSavedPayloads: Array<{ journalPosition?: number; journalEpoch?: number } | undefined> = []
    let nextMarkedDirty = false
    let livePageCount = 3
    let extractPagesCalls = 0
    let hasSignaturesFlag = false

    const mockClient = {
      isDegraded: false,
      get pageCount() {
        return livePageCount
      },
      save: async () => ({
        data: new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]).buffer,
        journalPosition: 1,
        journalEpoch: 0,
      }),
      markSaved: async (opts?: { journalPosition?: number; journalEpoch?: number }) => {
        markSavedPayloads.push(opts)
        return { canUndo: true, canRedo: false, dirty: nextMarkedDirty }
      },
      extractPages: async () => {
        extractPagesCalls += 1
        return { data: new Uint8Array([37, 80, 68, 70]).buffer }
      },
    }
    const clientRef = { current: mockClient as never }
    const dirtyRef = { current: true }
    const baselineRef = { current: initialStat as FileStatInfo | null }
    const editEpochRef = { current: 1 }
    const queuedEditsRef = { current: 0 }
    const mutationQueueRef = { current: Promise.resolve() }

    function Harness({ signed }: { signed: boolean }) {
      const api = usePdfSave({
        filePath: pdfPath,
        language: 'en',
        hasSignatures: signed,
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
        getPageCount: () => livePageCount,
        onSaveSuccess: (savedPath?: string) => {
          events.push(`onSaveSuccess:${savedPath ?? ''}`)
        },
        onRegisterSave: (fn) => { registeredSave = fn },
      })
      saveAsFn = api.saveAsDocument
      exportFn = api.exportDocument
      return null
    }

    await act(async () => {
      reactRoot.render(createElement(Harness, { signed: hasSignaturesFlag }))
    })

    // 1. Concurrent edit during sameTarget save still calls markSaved({ journalPosition, journalEpoch })
    //    and keeps dirtyRef.current === true when marked.dirty === true.
    nextMarkedDirty = true
    onBeforeSaveBinaryWrite = () => {
      editEpochRef.current += 1
    }
    await act(async () => {
      await registeredSave!()
    })
    assert.deepEqual(markSavedPayloads, [{ journalPosition: 1, journalEpoch: 0 }])
    assert.equal(dirtyRef.current, true, 'dirtyRef must remain true when marked.dirty is true')
    assert.deepEqual(events, [], 'onSaveSuccess must not be called when marked.dirty is true')

    // 2. Concurrent edit during sameTarget saveAsDocument also calls markSaved({ journalPosition, journalEpoch }).
    selectSaveTarget = pdfPath
    selectSaveGrantId = 'grant-src'
    nextMarkedDirty = true
    await act(async () => {
      await saveAsFn!()
    })
    assert.equal(markSavedPayloads.length, 2)
    assert.deepEqual(markSavedPayloads[1], { journalPosition: 1, journalEpoch: 0 })
    assert.equal(dirtyRef.current, true)
    assert.deepEqual(events, [])

    // 3. Copy-save of a signed PDF calls onSaveSuccess(copyPath) BEFORE setCurrentFile(copyPath, ...).
    onBeforeSaveBinaryWrite = null
    selectSaveTarget = copyPath
    selectSaveGrantId = 'grant-copy'
    hasSignaturesFlag = true
    await act(async () => {
      reactRoot.render(createElement(Harness, { signed: true }))
    })
    dirtyRef.current = true
    events.length = 0
    await act(async () => {
      await registeredSave!()
    })
    assert.deepEqual(
      events,
      [`onSaveSuccess:${copyPath}`, `setCurrentFile:${copyPath}`],
      'copy-save must invoke onSaveSuccess(target.path) immediately before setCurrentFile(target.path)',
    )
    assert.equal(dirtyRef.current, false)

    // 4. Deleting the last page while exportDocument's selectSaveFile is open rejects with invalid-page
    //    before calling extractPages or writing any file, and releases targetPath's grant.
    useEditorStore.setState({ currentFile: pdfPath, fileName: 'signed-source.pdf' })
    selectSaveTarget = exportPath
    selectSaveGrantId = 'grant-export'
    binaryWriteCount = 0
    extractPagesCalls = 0
    livePageCount = 3
    onDuringSelectSaveFile = async () => {
      // Simulate a queued deletePages mutation running while the save dialog is open.
      mutationQueueRef.current = mutationQueueRef.current.then(async () => {
        livePageCount = 2
      })
    }
    await act(async () => {
      await assert.rejects(
        () => exportFn!({ format: 'pdf', pageIndices: [0, 2] }),
        (err: unknown) => err instanceof MuPdfClientError && err.code === 'invalid-page',
        'exportDocument must reject with invalid-page when a selected page was deleted during selectSaveFile',
      )
    })
    assert.equal(extractPagesCalls, 0, 'worker extractPages must not be called when live page validation fails')
    assert.equal(binaryWriteCount, 0, 'exportDocument must not write any file when validation fails')
    assert.equal(fs.existsSync(exportPath), false, 'export output file must not exist after rejected export')
    assert.equal(getFileGrantId(exportPath), undefined, 'targetPath grant must be released after rejected export')
  } finally {
    await act(async () => {
      reactRoot.unmount()
    })
    useEditorStore.setState({ setCurrentFile: originalSetCurrentFile })
    desktopApi.files.forgetGrant(pdfPath)
    desktopApi.files.forgetGrant(copyPath)
    desktopApi.files.forgetGrant(exportPath)
    configureTauriBindings(undefined)
    dom.window.alert = originalAlert
    dom.window.confirm = originalConfirm
    console.warn = originalWarn
    for (const [key, desc] of previousGlobals) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
}

async function testSubscribeDocumentExternalChangeLifecycle(): Promise<void> {
  const { configureTauriBindings, subscribeDocumentExternalChange } = await import('../src/platform')

  type ListenerFn = (event: { event: string; id: number; payload: unknown }) => void
  const activeListeners = new Map<string, Set<ListenerFn>>()

  configureTauriBindings({
    invoke: async () => {
      throw new Error('Unexpected invoke in external-change listener test')
    },
    listen: async <T,>(
      eventName: string,
      handler: (event: { event: string; id: number; payload: T }) => void,
    ) => {
      let set = activeListeners.get(eventName)
      if (!set) {
        set = new Set()
        activeListeners.set(eventName, set)
      }
      const wrapped = handler as ListenerFn
      set.add(wrapped)
      return () => {
        set?.delete(wrapped)
      }
    },
  })

  try {
    const received: Array<{ path: string; sourceWindow: string; source: string; action?: string }> = []
    const unsubscribe = subscribeDocumentExternalChange((payload) => {
      received.push(payload)
    })

    // Allow the async listen() promise chain (transport + binding) to settle
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    const listeners = activeListeners.get('document:external-change')
    assert.ok(listeners && listeners.size === 1, 'must register exactly one document:external-change listener')

    const [listener] = Array.from(listeners)
    listener({
      event: 'document:external-change',
      id: 1,
      payload: { path: '/tmp/a.docx', sourceWindow: 'win-2', source: 'save', action: 'write' },
    })
    listener({ event: 'document:external-change', id: 2, payload: null })
    listener({ event: 'document:external-change', id: 3, payload: { path: '/tmp/b.docx' } })
    listener({
      event: 'document:external-change',
      id: 4,
      payload: { path: '/tmp/c.docx', sourceWindow: 'win-2', source: 'save', action: 42 },
    })

    assert.deepEqual(received, [
      { path: '/tmp/a.docx', sourceWindow: 'win-2', source: 'save', action: 'write' },
    ])

    unsubscribe()
    assert.equal(listeners.size, 0, 'unsubscribe must remove listener without leaking')

    // Unsubscribe before async listen resolves must still unlisten immediately when resolved
    const deferredResolvers: Array<(unlisten: () => void) => void> = []
    let deferredUnlistenCalls = 0
    configureTauriBindings({
      invoke: async () => {
        throw new Error('Unexpected invoke in deferred external-change listener test')
      },
      listen: <T,>(
        _eventName: string,
        _handler: (event: { event: string; id: number; payload: T }) => void,
      ) =>
        new Promise<() => void>((resolve) => {
          deferredResolvers.push(resolve)
        }),
    })

    const earlyUnsubscribe = subscribeDocumentExternalChange(() => {
      throw new Error('must not fire after early unsubscribe')
    })
    earlyUnsubscribe()
    assert.equal(deferredResolvers.length, 1, 'listen must have been invoked')
    deferredResolvers[0](() => {
      deferredUnlistenCalls += 1
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    assert.equal(deferredUnlistenCalls, 1, 'early unsubscribe must invoke unlisten when listen resolves')
  } finally {
    configureTauriBindings(undefined)
  }
}

async function testExternalChangeTabMatchingAndBannerModes(): Promise<void> {
  const {
    matchExternalChangeTab,
    recordExternalChangeNotice,
    clearExternalChangeNotice,
    getExternalChangeBannerMode,
  } = await import('../src/lightweight-office/utils/external-change')

  const tabs = [
    { id: 'tab-1', path: '/workspace/docs/report.docx', dirty: false },
    { id: 'tab-2', path: '/workspace/docs/notes.md', dirty: true },
  ]

  const matchedClean = matchExternalChangeTab(tabs, {
    path: '/workspace/docs//report.docx',
    sourceWindow: 'win-2',
    source: 'save',
  })
  assert.equal(matchedClean?.id, 'tab-1', 'must match tab using normalized path comparison')

  const unmatched = matchExternalChangeTab(tabs, {
    path: '/workspace/docs/other.docx',
    sourceWindow: 'win-2',
    source: 'save',
  })
  assert.equal(unmatched, null)

  let notices = recordExternalChangeNotice(new Map(), 'tab-1', {
    path: '/workspace/docs/report.docx',
    sourceWindow: 'win-2',
    source: 'save',
  })
  assert.equal(getExternalChangeBannerMode(tabs[0], notices), 'clean')

  notices = recordExternalChangeNotice(notices, 'tab-2', {
    path: '/workspace/docs/notes.md',
    sourceWindow: 'win-2',
    source: 'history-restore',
  })
  assert.equal(getExternalChangeBannerMode(tabs[1], notices), 'dirty')

  notices = clearExternalChangeNotice(notices, 'tab-1')
  assert.equal(getExternalChangeBannerMode(tabs[0], notices), null)
  assert.equal(getExternalChangeBannerMode(tabs[1], notices), 'dirty')
}

async function testAtomicCasSaveAndFileConflictOverwriteRetry(tempDir: string): Promise<void> {
  const dom = new JSDOM('<div id="host3"></div>', { url: 'http://localhost/' })
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const previousGlobals = Object.entries(globals).map(([key, value]) => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    return [key, desc] as const
  })

  const { AppError, configureTauriBindings, desktopApi } = await import('../src/platform')
  const { registerSaveConflictDialogHandler } = await import('../src/lightweight-office/utils/save-conflict')
  const { usePdfSave } = await import('../src/lightweight-office/editors/use-pdf-save')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')

  const pdfPath = path.join(tempDir, 'cas-target.pdf')
  const txtPath = path.join(tempDir, 'cas-target.txt')
  fs.writeFileSync(pdfPath, '%PDF-1.4 v1')
  fs.writeFileSync(txtPath, 'v1')
  const initialPdfStat = statTempFile(pdfPath)

  const recordedTextInvocations: Array<Record<string, unknown>> = []
  const recordedBinaryHeaders: Array<Record<string, string>> = []
  const failBinaryWithConflictUnlessForced = true

  configureTauriBindings({
    invoke: async <T,>(command: string, args?: unknown, options?: { headers?: Record<string, string> }): Promise<T> => {
      if (command === 'files_stat') {
        const payload = (args ?? {}) as Record<string, unknown>
        return statTempFile(String(payload.path)) as unknown as T
      }
      if (command === 'documents_save_text') {
        recordedTextInvocations.push((args ?? {}) as Record<string, unknown>)
        return { success: true } as unknown as T
      }
      if (command === 'documents_save_binary') {
        const headers = options?.headers ?? {}
        recordedBinaryHeaders.push({ ...headers })
        if (failBinaryWithConflictUnlessForced && headers['x-wae-force-overwrite'] !== 'true') {
          throw new AppError({
            code: 'file-conflict',
            message: 'File changed on disk',
            details: { modifiedAt: initialPdfStat.modifiedAt + 1000, size: initialPdfStat.size + 10, exists: true },
          })
        }
        const bytes = args instanceof Uint8Array ? args : new Uint8Array(args as ArrayBuffer)
        fs.writeFileSync(pdfPath, Buffer.from(bytes))
        return undefined as unknown as T
      }
      throw new Error(`Unexpected command: ${command}`)
    },
  })

  desktopApi.files.registerGrant({ path: pdfPath, grantId: 'cas-pdf-grant' })
  desktopApi.files.registerGrant({ path: txtPath, grantId: 'cas-txt-grant' })

  const rootEl = dom.window.document.querySelector('#host3')!
  const reactRoot = createRoot(rootEl)

  let nextDialogChoice: 'overwrite' | 'save-as' | 'reload' | 'cancel' = 'cancel'
  let dialogCalls = 0
  const unregisterDialog = registerSaveConflictDialogHandler(async () => {
    dialogCalls += 1
    return nextDialogChoice
  })

  try {
    // Verify saveText forwards expectedBaseline and forceOverwrite
    await desktopApi.documents.saveText(txtPath, 'hello', 'utf-8', {
      expectedBaseline: { modifiedAtMs: 100, size: 2 },
    })
    await desktopApi.documents.saveText(txtPath, 'hello2', 'utf-8', {
      expectedBaseline: { modifiedAtMs: 100, size: 2 },
      forceOverwrite: true,
    })
    assert.deepEqual(recordedTextInvocations[0]?.expectedBaseline, { modifiedAtMs: 100, size: 2 })
    assert.equal(recordedTextInvocations[0]?.forceOverwrite, undefined)
    assert.equal(recordedTextInvocations[1]?.forceOverwrite, true)

    let registeredSave: (() => Promise<void>) | null = null
    let saveSuccessCalls = 0
    let reloadRequests = 0
    const mockClient = {
      isDegraded: false,
      save: async () => ({ data: new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]).buffer }),
      markSaved: async () => ({ canUndo: false, canRedo: false, dirty: false }),
    }
    const clientRef = { current: mockClient as never }
    const dirtyRef = { current: true }
    const baselineRef = { current: initialPdfStat as FileStatInfo | null }
    const pendingConflictReloadRef: PendingConflictReloadSlot = { current: null }
    const editEpochRef = { current: 1 }
    const queuedEditsRef = { current: 0 }
    const mutationQueueRef = { current: Promise.resolve() }

    function Harness() {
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
        requestReload: () => { reloadRequests += 1 },
        onSaveSuccess: () => { saveSuccessCalls += 1 },
        onRegisterSave: (fn) => { registeredSave = fn },
      })
      return null
    }

    await act(async () => {
      reactRoot.render(createElement(Harness))
    })
    assert.ok(registeredSave, 'usePdfSave must register save handler')

    // Case A: Backend returns FILE_CONFLICT, user cancels -> must NOT retry with forceOverwrite
    const { MuPdfClientError } = await import('../src/lightweight-office/pdf/mupdf-client')
    nextDialogChoice = 'cancel'
    await act(async () => {
      await assert.rejects(
        () => registeredSave!(),
        (err: unknown) => err instanceof MuPdfClientError && err.code === 'save-cancelled',
        'cancel must reject with save-cancelled without retrying',
      )
    })
    assert.equal(dialogCalls, 1)
    assert.equal(recordedBinaryHeaders.length, 1, 'cancel must not retry saveBinary')
    assert.equal(recordedBinaryHeaders[0]['x-wae-expected-modified-at'], String(initialPdfStat.modifiedAt))
    assert.equal(recordedBinaryHeaders[0]['x-wae-expected-size'], String(initialPdfStat.size))
    assert.equal(recordedBinaryHeaders[0]['x-wae-force-overwrite'], undefined)
    assert.equal(dirtyRef.current, true)
    assert.equal(saveSuccessCalls, 0)

    // Case B: Backend returns FILE_CONFLICT, user chooses reload -> must NOT retry, triggers reload
    nextDialogChoice = 'reload'
    await act(async () => {
      const savePromise = registeredSave!()
      // Wait for requestReload to be called and resolve the pending conflict reload slot
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      assert.equal(pendingConflictReloadRef.current?.filePath, pdfPath)
      const slot = pendingConflictReloadRef.current
      pendingConflictReloadRef.current = null
      slot?.resolve()
      await savePromise
    })
    assert.equal(dialogCalls, 2)
    assert.equal(recordedBinaryHeaders.length, 2, 'reload must not retry saveBinary')
    assert.equal(reloadRequests, 1)

    // Case C: Backend returns FILE_CONFLICT, user confirms overwrite -> retries with x-wae-force-overwrite: true
    nextDialogChoice = 'overwrite'
    await act(async () => {
      await registeredSave!()
    })
    assert.equal(dialogCalls, 3)
    assert.equal(recordedBinaryHeaders.length, 4, 'overwrite must retry saveBinary once with forceOverwrite')
    assert.equal(recordedBinaryHeaders[2]['x-wae-force-overwrite'], undefined)
    assert.equal(recordedBinaryHeaders[3]['x-wae-force-overwrite'], 'true')
    assert.equal(dirtyRef.current, false)
    assert.equal(saveSuccessCalls, 1)
  } finally {
    unregisterDialog()
    await act(async () => {
      reactRoot.unmount()
    })
    desktopApi.files.forgetGrant(pdfPath)
    desktopApi.files.forgetGrant(txtPath)
    configureTauriBindings(undefined)
    for (const [key, desc] of previousGlobals) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc)
      } else {
        delete (globalThis as Record<string, unknown>)[key]
      }
    }
    dom.window.close()
  }
}

async function main(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-save-conflict-'))
  try {
    await testResolveFileConflictChoiceDialogAndFallback()
    await testResolvePdfSaveTargetWithTempFiles(tempDir)
    await testUsePdfSaveReloadAndBaselineClear(tempDir)
    await testUsePdfSaveJournalSyncCopyHandoffAndExport(tempDir)
    await testSubscribeDocumentExternalChangeLifecycle()
    await testExternalChangeTabMatchingAndBannerModes()
    await testAtomicCasSaveAndFileConflictOverwriteRetry(tempDir)
    testEditorConflictReloadContracts()
    console.log('test-save-conflict-reload: all save conflict, missing-file, CAS, and external-change checks passed')
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
