import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { checkSaveConflict } from '../src/lightweight-office/utils/save-conflict'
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

async function testCheckSaveConflictWithTempFiles(tempDir: string): Promise<void> {
  const docxPath = path.join(tempDir, 'draft.docx')
  fs.writeFileSync(docxPath, 'initial-word-content')
  const baseline = statTempFile(docxPath)
  assert.equal(baseline.exists, true)

  let confirmCalls = 0
  const unchanged = await checkSaveConflict({
    filePath: docxPath,
    baseline,
    stat: async (p) => statTempFile(p),
    confirm: () => {
      confirmCalls += 1
      return true
    },
    conflictMessage: 'External change detected',
  })
  assert.equal(unchanged, 'proceed')
  assert.equal(confirmCalls, 0)

  // Modify file externally -> prompt user
  fs.writeFileSync(docxPath, 'externally-modified-word-content-longer')
  const reloadDecision = await checkSaveConflict({
    filePath: docxPath,
    baseline,
    stat: async (p) => statTempFile(p),
    confirm: () => {
      confirmCalls += 1
      return true
    },
    conflictMessage: 'External change detected',
  })
  assert.equal(reloadDecision, 'reload')
  assert.equal(confirmCalls, 1)

  const saveAsOnDecline = await checkSaveConflict({
    filePath: docxPath,
    baseline,
    stat: async (p) => statTempFile(p),
    confirm: () => {
      confirmCalls += 1
      return false
    },
    conflictMessage: 'External change detected',
  })
  assert.equal(saveAsOnDecline, 'save-as')
  assert.equal(confirmCalls, 2)

  // Delete file externally -> route directly to save-as without calling confirm
  fs.unlinkSync(docxPath)
  confirmCalls = 0
  const deletedDecision = await checkSaveConflict({
    filePath: docxPath,
    baseline,
    stat: async (p) => statTempFile(p),
    confirm: () => {
      confirmCalls += 1
      return true
    },
    conflictMessage: 'External change detected',
  })
  assert.equal(deletedDecision, 'save-as', 'missing file must route to save-as')
  assert.equal(confirmCalls, 0, 'missing file must never prompt for reload')
}

async function testResolvePdfSaveTargetWithTempFiles(tempDir: string): Promise<void> {
  const pdfPath = path.join(tempDir, 'report.pdf')
  const copyPath = path.join(tempDir, 'report-copy.pdf')
  fs.writeFileSync(pdfPath, '%PDF-1.4 initial')
  const baseline = statTempFile(pdfPath)
  assert.equal(baseline.exists, true)

  let confirmReloadCalls = 0
  let chooseCopyCalls = 0
  const baseOptions = {
    path: pdfPath,
    signed: false,
    baseline,
    current: () => true,
    stat: async (p: string) => statTempFile(p),
    warnSigned: () => {},
    confirmReload: () => {
      confirmReloadCalls += 1
      return true
    },
    chooseCopy: async () => {
      chooseCopyCalls += 1
      return copyPath
    },
  }

  // Unchanged file -> write directly
  const unchanged = await resolvePdfSaveTarget(baseOptions)
  assert.deepEqual(unchanged, { action: 'write', path: pdfPath })
  assert.equal(confirmReloadCalls, 0)
  assert.equal(chooseCopyCalls, 0)

  // Externally modified existing file -> prompt confirmReload
  fs.writeFileSync(pdfPath, '%PDF-1.4 externally-modified-body')
  const modifiedReload = await resolvePdfSaveTarget(baseOptions)
  assert.deepEqual(modifiedReload, { action: 'reload' })
  assert.equal(confirmReloadCalls, 1)
  assert.equal(chooseCopyCalls, 0)

  // Externally deleted file -> skip confirmReload and proceed directly to chooseCopy
  fs.unlinkSync(pdfPath)
  confirmReloadCalls = 0
  chooseCopyCalls = 0
  const deletedCopy = await resolvePdfSaveTarget(baseOptions)
  assert.deepEqual(deletedCopy, { action: 'write', path: copyPath })
  assert.equal(confirmReloadCalls, 0, 'missing PDF must not call confirmReload')
  assert.equal(chooseCopyCalls, 1, 'missing PDF must proceed to chooseCopy')

  // Externally deleted file with cancelled Save As dialog -> cancelled without confirmReload
  confirmReloadCalls = 0
  const deletedCancelled = await resolvePdfSaveTarget({
    ...baseOptions,
    chooseCopy: async () => null,
  })
  assert.deepEqual(deletedCancelled, { action: 'cancelled' })
  assert.equal(confirmReloadCalls, 0)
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
        writeCount += 1
        const grantId = options?.headers?.['x-wae-grant-id'] ?? ''
        const target = grantPaths.get(grantId)
        assert.ok(target, `unexpected grantId for saveBinary: ${grantId}`)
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

  try {
    let registeredSave: (() => Promise<void>) | null = null
    let saveSuccessCalls = 0
    let reloadRequests = 0
    let markSavedCalls = 0
    const mockClient = {
      isDegraded: false,
      save: async () => ({ data: new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]).buffer }),
      markSaved: async () => {
        markSavedCalls += 1
        return { canUndo: false, canRedo: false, dirty: false }
      },
    }
    const clientRef = { current: mockClient as never }
    const dirtyRef = { current: true }
    const baselineRef = { current: initialStat as FileStatInfo | null }
    const pendingConflictReloadRef = { current: null }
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
    assert.ok(registeredSave, 'usePdfSave must register a save callback')

    // Case 1: Conflict reload must NOT clear dirtyRef or call onSaveSuccess before reload finishes
    fs.writeFileSync(pdfPath, '%PDF-1.4 externally-changed-v2')
    await act(async () => {
      await registeredSave!()
    })
    assert.equal(confirmCalls, 1)
    assert.equal(reloadRequests, 1, 'conflict reload must trigger requestReload')
    assert.equal(dirtyRef.current, true, 'dirtyRef must remain true until conflict reload succeeds')
    assert.equal(saveSuccessCalls, 0, 'onSaveSuccess must not be called before conflict reload finishes')
    assert.equal(pendingConflictReloadRef.current, pdfPath, 'pendingConflictReloadRef must record filePath')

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
    assert.equal(markSavedCalls, 1, 'same-target save must checkpoint journal via markSaved after disk write')
    assert.equal(baselineRef.current, null, 'post-save stat throw must clear baselineRef to null')
    assert.equal(dirtyRef.current, false)
    assert.equal(saveSuccessCalls, 1)

    // Case 3: Post-save stat reports exists: false -> baselineRef.current must be cleared to null
    baselineRef.current = statTempFile(pdfPath)
    dirtyRef.current = true
    writeCount = 0
    statMode = 'missing-after-write'
    await act(async () => {
      await registeredSave!()
    })
    assert.equal(writeCount, 1)
    assert.equal(markSavedCalls, 2)
    assert.equal(baselineRef.current, null, 'post-save missing stat must clear baselineRef to null')
    assert.equal(saveSuccessCalls, 2)

    // Case 4: File deleted before save -> Save As without confirmReload
    statMode = 'real'
    baselineRef.current = statTempFile(pdfPath)
    fs.unlinkSync(pdfPath)
    dirtyRef.current = true
    confirmCalls = 0
    selectSaveCalls = 0
    writeCount = 0
    await act(async () => {
      await registeredSave!()
    })
    assert.equal(confirmCalls, 0, 'deleted PDF must not invoke confirmReload')
    assert.equal(selectSaveCalls, 1, 'deleted PDF must open Save As dialog')
    assert.equal(fs.existsSync(copyPath), true, 'deleted PDF Save As must write to chosen copy path')
  } finally {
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

  // WordEditor: reload branch must not call onSaveSuccess() before setReloadToken; onReady clears it
  const wordReloadBranch = /if \(decision === 'reload'\) \{[\s\S]*?\n      \}/.exec(wordSrc)?.[0]
  assert.ok(wordReloadBranch, 'WordEditor must have a conflict reload branch')
  assert.equal(wordReloadBranch.includes('onSaveSuccess('), false, 'WordEditor must not call onSaveSuccess before reload finishes')
  assert.ok(wordReloadBranch.includes('pendingConflictReloadRef.current = filePath'), 'WordEditor must mark pending conflict reload')
  assert.ok(wordReloadBranch.includes('setReloadToken('), 'WordEditor must preserve setReloadToken reload flow')
  assert.match(
    wordSrc,
    /if \(pendingConflictReloadRef\.current !== filePath\) \{\s*pendingConflictReloadRef\.current = null\s*dirtyStateRef\.current\.reset\(\)\s*\}/,
    'WordEditor load effect must preserve dirtyStateRef during pending conflict reload',
  )
  assert.match(
    wordSrc,
    /isReadyRef\.current = false\s*isInitializedRef\.current = false\s*if \(pendingConflictReloadRef\.current !== filePath\) \{\s*dirtyStateRef\.current\.reset\(\)\s*\}/,
    'WordEditor load effect cleanup must preserve dirtyStateRef during pending conflict reload',
  )
  assert.match(
    wordSrc,
    /if \(pendingConflictReloadRef\.current === filePath\) \{\s*pendingConflictReloadRef\.current = null\s*(?:dirtyStateRef\.current\.reset\(\)\s*)?onSaveSuccess\(\)\s*\}/,
    'WordEditor must clear dirty state only when reload finishes mounting in onReady',
  )

  // ExcelEditor: reload branch must not call onSaveSuccess() before setReloadToken; handleWorkbookRef clears it
  const excelReloadBranch = /if \(decision === 'reload'\) \{[\s\S]*?\n        \}/.exec(excelSrc)?.[0]
  assert.ok(excelReloadBranch, 'ExcelEditor must have a conflict reload branch')
  assert.equal(excelReloadBranch.includes('onSaveSuccess('), false, 'ExcelEditor must not call onSaveSuccess before reload finishes')
  assert.ok(excelReloadBranch.includes('pendingConflictReloadRef.current = filePath'), 'ExcelEditor must mark pending conflict reload')
  assert.ok(excelReloadBranch.includes('setReloadToken('), 'ExcelEditor must preserve setReloadToken reload flow')
  assert.match(
    excelSrc,
    /if \(pendingConflictReloadRef\.current !== filePath\) \{\s*pendingConflictReloadRef\.current = null\s*dirtyReportedRef\.current = false\s*\}/,
    'ExcelEditor load effect must preserve dirtyReportedRef during pending conflict reload',
  )
  assert.match(
    excelSrc,
    /if \(pendingConflictReloadRef\.current === filePath\) \{\s*pendingConflictReloadRef\.current = null\s*dirtyReportedRef\.current = false\s*onSaveSuccessRef\.current\(\)\s*\}/,
    'ExcelEditor must clear dirty state only when reloaded workbook mounts',
  )

  // PdfViewer & usePdfSave: reload branch must not clear dirtyRef or call onSaveSuccess(); ready() clears it
  const pdfReloadBranch = /if \(target\.action === 'reload'\) \{[\s\S]*?\n      \}/.exec(pdfSaveSrc)?.[0]
  assert.ok(pdfReloadBranch, 'usePdfSave must have a conflict reload branch')
  assert.equal(pdfReloadBranch.includes('dirtyRef.current = false'), false, 'usePdfSave must not clear dirtyRef before reload finishes')
  assert.equal(pdfReloadBranch.includes('onSaveSuccess('), false, 'usePdfSave must not call onSaveSuccess before reload finishes')
  assert.ok(pdfReloadBranch.includes('requestReload()'), 'usePdfSave must preserve requestReload flow')
  assert.match(
    pdfViewerSrc,
    /if \(pendingConflictReloadRef\.current !== filePath\) \{\s*pendingConflictReloadRef\.current = null\s*dirtyRef\.current = false\s*\}/,
    'PdfViewer reset() must preserve dirtyRef during pending conflict reload',
  )
  assert.match(
    pdfViewerSrc,
    /if \(pendingConflictReloadRef\.current === filePath\) \{\s*pendingConflictReloadRef\.current = null\s*dirtyRef\.current = false\s*onSaveSuccess\(\)\s*\}/,
    'PdfViewer ready() must clear dirtyRef and invoke onSaveSuccess after reload succeeds',
  )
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

    // Allow the async listen() promise to resolve
    await Promise.resolve()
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
    await Promise.resolve()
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
        return undefined as unknown as T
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
    const pendingConflictReloadRef = { current: null }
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
    nextDialogChoice = 'cancel'
    await act(async () => {
      await registeredSave!()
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
      await registeredSave!()
    })
    assert.equal(dialogCalls, 2)
    assert.equal(recordedBinaryHeaders.length, 2, 'reload must not retry saveBinary')
    assert.equal(reloadRequests, 1)
    assert.equal(pendingConflictReloadRef.current, pdfPath)

    // Case C: Backend returns FILE_CONFLICT, user confirms overwrite -> retries with x-wae-force-overwrite: true
    pendingConflictReloadRef.current = null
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

async function testUnifiedThreeOptionConflictAndSamePathBaselineGuard(tempDir: string): Promise<void> {
  const { registerSaveConflictDialogHandler, isFileConflictError } = await import('../src/lightweight-office/utils/save-conflict')
  const { PresentationFileSession } = await import('../src/lightweight-office/utils/presentation-file-session')
  const { AppError } = await import('../src/platform/app-error')

  const docPath = path.join(tempDir, 'regular-conflict.docx')
  const pdfPath = path.join(tempDir, 'regular-conflict.pdf')
  const pptxPath = path.join(tempDir, 'regular-conflict.pptx')
  fs.writeFileSync(docPath, 'initial-doc')
  fs.writeFileSync(pdfPath, '%PDF-1.4 initial')
  fs.writeFileSync(pptxPath, 'initial-pptx')

  const docBaseline = statTempFile(docPath)
  const pdfBaseline = statTempFile(pdfPath)
  const pptxBaseline = statTempFile(pptxPath)

  // External modifications on disk
  fs.writeFileSync(docPath, 'external-doc-bytes-v2')
  fs.writeFileSync(pdfPath, '%PDF-1.4 external-pdf-bytes-v2')
  fs.writeFileSync(pptxPath, 'external-pptx-bytes-v2')

  // NEW-BUG-2: With registered 3-option dialog handler, regular external modification
  // must route directly to the 3-option dialog (not binary confirm), and support
  // cancel / overwrite / reload / save-as cleanly.
  let nextChoice: 'overwrite' | 'save-as' | 'reload' | 'cancel' = 'cancel'
  let dialogRequests = 0
  const unregister = registerSaveConflictDialogHandler(async () => {
    dialogRequests += 1
    return nextChoice
  })

  try {
    let confirmCalls = 0
    for (const expected of ['cancel', 'overwrite', 'reload', 'save-as'] as const) {
      nextChoice = expected
      const decision = await checkSaveConflict({
        filePath: docPath,
        baseline: docBaseline,
        stat: async (p) => statTempFile(p),
        confirm: () => {
          confirmCalls += 1
          return false
        },
        conflictMessage: 'External change',
      })
      assert.equal(decision, expected, `checkSaveConflict must return ${expected} from 3-option handler`)
    }
    assert.equal(confirmCalls, 0, 'registered 3-option handler must bypass binary confirm')
    assert.equal(dialogRequests, 4)

    let chooseCopyCalls = 0
    nextChoice = 'cancel'
    const pdfCancel = await resolvePdfSaveTarget({
      path: pdfPath,
      signed: false,
      baseline: pdfBaseline,
      current: () => true,
      stat: async (p) => statTempFile(p),
      warnSigned: () => {},
      confirmReload: () => {
        confirmCalls += 1
        return true
      },
      chooseCopy: async () => {
        chooseCopyCalls += 1
        return path.join(tempDir, 'never.pdf')
      },
    })
    assert.deepEqual(pdfCancel, { action: 'cancelled' })
    assert.equal(chooseCopyCalls, 0, 'cancelling PDF conflict dialog must not open Save As picker')

    nextChoice = 'overwrite'
    const pdfOverwrite = await resolvePdfSaveTarget({
      path: pdfPath,
      signed: false,
      baseline: pdfBaseline,
      current: () => true,
      stat: async (p) => statTempFile(p),
      warnSigned: () => {},
      confirmReload: () => true,
      chooseCopy: async () => {
        chooseCopyCalls += 1
        return path.join(tempDir, 'never.pdf')
      },
    })
    assert.deepEqual(pdfOverwrite, { action: 'write', path: pdfPath, forceOverwrite: true })
    assert.equal(chooseCopyCalls, 0, 'overwrite choice must not open Save As picker')

    // NEW-BUG-3: PresentationFileSession conflict Save As selecting original path
    // must still forward expectedBaseline and never silently overwrite external bytes.
    const session = new PresentationFileSession(pptxPath)
    session.open()
    session.bytes = new Uint8Array([1, 2, 3, 4]).buffer
    session.setBaselineStat(pptxBaseline)

    // Cancel aborts without writing
    nextChoice = 'cancel'
    let writeCalls = 0
    const cancelledResult = await session.save(
      async (suggested) => suggested,
      async () => {
        writeCalls += 1
      },
      () => {},
      {
        stat: async (p) => statTempFile(p),
        confirm: () => false,
        conflictMessage: 'External change',
      },
    )
    assert.equal(cancelledResult, null)
    assert.equal(writeCalls, 0, 'PresentationFileSession cancel must abort save')

    // Save As choosing the original path must carry expectedBaseline and be blocked by baseline guard
    const dialogQueue: Array<'overwrite' | 'save-as' | 'reload' | 'cancel'> = ['save-as', 'save-as']
    unregister()
    const unregisterQueue = registerSaveConflictDialogHandler(async () => {
      return dialogQueue.shift() ?? 'cancel'
    })
    try {
      const recordedBaselines: Array<unknown> = []
      await assert.rejects(
        () => session.save(
          async (suggested) => suggested,
          async (targetPath, _buffer, writeOptions) => {
            recordedBaselines.push(writeOptions?.expectedBaseline ?? null)
            const latest = statTempFile(targetPath)
            if (
              !writeOptions?.forceOverwrite
              && writeOptions?.expectedBaseline
              && (latest.size !== writeOptions.expectedBaseline.size
                || latest.modifiedAt !== writeOptions.expectedBaseline.modifiedAtMs)
            ) {
              throw new AppError({
                code: 'file-conflict',
                message: 'File was modified externally',
              })
            }
            fs.writeFileSync(targetPath, 'SILENT-OVERWRITE')
          },
          () => {},
          {
            stat: async (p) => statTempFile(p),
            confirm: () => false,
            conflictMessage: 'External change',
            selectSaveAsTarget: async () => pptxPath,
          },
        ),
        (error) => isFileConflictError(error),
        'Conflict Save As selecting original path must be rejected by baseline guard',
      )
      assert.equal(recordedBaselines.length, 2, 'both pre-check and catch Save As writes to original path must carry expectedBaseline')
      assert.deepEqual(recordedBaselines[0], { modifiedAtMs: pptxBaseline.modifiedAt, size: pptxBaseline.size })
      assert.deepEqual(recordedBaselines[1], { modifiedAtMs: pptxBaseline.modifiedAt, size: pptxBaseline.size })
      assert.equal(fs.readFileSync(pptxPath, 'utf8'), 'external-pptx-bytes-v2', 'external disk bytes must remain intact')
    } finally {
      unregisterQueue()
    }
  } finally {
    unregister()
  }

  // Structural check: all 6 editors guard conflict Save As same-path with expectedBaseline,
  // handle cancel/overwrite from pre-check, and Code/Word/Excel release unused Save As grants.
  const editorPaths = [
    'src/lightweight-office/editors/TextEditor.tsx',
    'src/lightweight-office/editors/CodeEditor.tsx',
    'src/lightweight-office/editors/WordEditor.tsx',
    'src/lightweight-office/editors/ExcelEditor.tsx',
    'src/lightweight-office/editors/use-pdf-save.ts',
    'src/lightweight-office/utils/presentation-file-session.ts',
  ]
  for (const relPath of editorPaths) {
    const src = fs.readFileSync(path.join(root, relPath), 'utf8')
    assert.match(src, /saveAsExpectedBaseline/, `${relPath} must forward expectedBaseline on conflict Save As to original path`)
  }
  for (const relPath of [
    'src/lightweight-office/editors/CodeEditor.tsx',
    'src/lightweight-office/editors/WordEditor.tsx',
    'src/lightweight-office/editors/ExcelEditor.tsx',
  ]) {
    const src = fs.readFileSync(path.join(root, relPath), 'utf8')
    assert.match(src, /releaseDocumentGrant\(acquiredSaveAsPath\)/, `${relPath} must release unused temporary Save As grant`)
  }
}

async function testSaveConfirmDialogConflictEnterGuard(): Promise<void> {
  const dom = new JSDOM('<div id="dialog-host"></div>', { url: 'http://localhost/' })
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    KeyboardEvent: dom.window.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const previousGlobals = Object.entries(globals).map(([key, value]) => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    return [key, desc] as const
  })

  const { SaveConfirmDialog } = await import('../src/lightweight-office/components/SaveConfirmDialog')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const rootEl = dom.window.document.querySelector('#dialog-host')!
  const reactRoot = createRoot(rootEl)

  try {
    let overwriteCalls = 0
    let cancelCalls = 0
    await act(async () => {
      reactRoot.render(createElement(SaveConfirmDialog, {
        fileName: 'report.docx',
        filePath: '/tmp/report.docx',
        isOpen: true,
        onSave: () => { overwriteCalls += 1 },
        onDontSave: () => {},
        onCancel: () => { cancelCalls += 1 },
        customDialog: {
          title: 'File Changed Externally',
          message: 'Changed externally',
          primaryText: 'Overwrite',
          secondaryText: 'Save As',
          tertiaryText: 'Reload',
          disableLetterShortcuts: true,
          disableEnterShortcut: true,
          onTertiary: () => {},
        },
      }))
    })

    const dialog = rootEl.querySelector('[role="dialog"]') as HTMLElement
    assert.ok(dialog, 'conflict SaveConfirmDialog must render')
    const enterEvent = new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    await act(async () => {
      dialog.dispatchEvent(enterEvent)
    })
    assert.equal(enterEvent.defaultPrevented, true, 'Enter on conflict dialog container must be swallowed')
    assert.equal(overwriteCalls, 0, 'Enter on conflict dialog container must NOT trigger overwrite')

    const escEvent = new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    await act(async () => {
      dialog.dispatchEvent(escEvent)
    })
    assert.equal(cancelCalls, 1, 'Escape on conflict dialog must cancel')
  } finally {
    await act(async () => {
      reactRoot.unmount()
    })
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
    await testCheckSaveConflictWithTempFiles(tempDir)
    await testResolvePdfSaveTargetWithTempFiles(tempDir)
    await testUnifiedThreeOptionConflictAndSamePathBaselineGuard(tempDir)
    await testSaveConfirmDialogConflictEnterGuard()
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
