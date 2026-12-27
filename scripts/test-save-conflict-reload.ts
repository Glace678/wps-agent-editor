import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import {
  beginPendingConflictReload,
  cancelPendingConflictReload,
  checkSaveConflict,
  createPendingConflictReload,
  rejectPendingConflictReload,
  resolvePendingConflictReload,
  type PendingConflictReload,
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

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve()
  }
}

async function testPendingConflictReloadHelper(): Promise<void> {
  // 1. Direct createPendingConflictReload: idempotent resolve & reject
  const direct = createPendingConflictReload('/tmp/direct.docx')
  let directResolved = false
  void direct.promise.then(() => { directResolved = true })
  await flushMicrotasks()
  assert.equal(directResolved, false, 'pending reload promise must stay pending until settled')
  direct.resolve()
  direct.reject(new Error('late reject must be ignored'))
  await direct.promise
  assert.equal(directResolved, true)

  // 2. Resolve via slot clears ref, invokes onBeforeResolve first, and resolves promise
  const slot: { current: PendingConflictReload | null } = { current: null }
  const first = beginPendingConflictReload(slot, '/tmp/a.docx')
  assert.equal(slot.current, first)
  assert.equal(resolvePendingConflictReload(slot, '/tmp/other.docx'), false, 'mismatched filePath must not resolve')
  assert.equal(slot.current, first)

  const events: string[] = []
  const resolvedWaiter = first.promise.then(() => {
    events.push('promise-resolved')
  })
  const didResolve = resolvePendingConflictReload(slot, '/tmp/a.docx', () => {
    assert.equal(slot.current, null, 'slot must be cleared before onBeforeResolve runs')
    events.push('before-resolve')
  })
  assert.equal(didResolve, true)
  await resolvedWaiter
  assert.deepEqual(events, ['before-resolve', 'promise-resolved'])

  // 3. Reject via slot clears ref and propagates failure reason
  const failing = beginPendingConflictReload(slot, '/tmp/b.xlsx')
  assert.equal(rejectPendingConflictReload(slot, '/tmp/other.xlsx', new Error('ignored')), false)
  assert.equal(slot.current, failing)
  const diskErr = new Error('corrupted xlsx')
  assert.equal(rejectPendingConflictReload(slot, '/tmp/b.xlsx', diskErr), true)
  assert.equal(slot.current, null)
  await assert.rejects(failing.promise, (err: unknown) => err === diskErr)

  // 4. File-switch cancellation preserves matching filePath (same-file reloadToken) and cancels different filePath
  const active = beginPendingConflictReload(slot, '/tmp/c.pdf')
  assert.equal(
    cancelPendingConflictReload(slot, { preserveFilePath: '/tmp/c.pdf', reason: 'should not cancel same file' }),
    false,
    'same-file reloadToken effect must not cancel matching pending reload',
  )
  assert.equal(slot.current, active)
  assert.equal(
    cancelPendingConflictReload(slot, { preserveFilePath: '/tmp/d.pdf', reason: 'file switched' }),
    true,
    'switching to a different filePath must cancel unsettled pending reload',
  )
  assert.equal(slot.current, null)
  await assert.rejects(active.promise, /file switched/)

  // 5. Unmount cancellation rejects any unsettled handle
  const unmounting = beginPendingConflictReload(slot, '/tmp/e.docx')
  assert.equal(cancelPendingConflictReload(slot, { reason: 'editor unmounted' }), true)
  assert.equal(slot.current, null)
  await assert.rejects(unmounting.promise, /editor unmounted/)

  // 6. Starting a new reload supersedes any previous unsettled handle
  const stale = beginPendingConflictReload(slot, '/tmp/f.docx')
  const replacement = beginPendingConflictReload(slot, '/tmp/f.docx')
  assert.equal(slot.current, replacement)
  await assert.rejects(stale.promise, /superseded/)
  assert.equal(resolvePendingConflictReload(slot, '/tmp/f.docx'), true)
  await replacement.promise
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
  let alertCalls = 0
  const originalConfirm = dom.window.confirm
  const originalAlert = dom.window.alert
  const originalWarn = console.warn
  dom.window.confirm = () => {
    confirmCalls += 1
    return true
  }
  dom.window.alert = () => {
    alertCalls += 1
  }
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
    const pendingConflictReloadRef = { current: null as PendingConflictReload | null }
    const currentPendingReload = (): PendingConflictReload | null => pendingConflictReloadRef.current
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

    // Case 1a: Conflict reload must stay pending until ready() resolves it (clearing dirtyRef & calling onSaveSuccess)
    fs.writeFileSync(pdfPath, '%PDF-1.4 externally-changed-v2')
    let reloadResolved = false
    let reloadPromise!: Promise<void>
    await act(async () => {
      reloadPromise = registeredSave!()
      void reloadPromise.then(() => { reloadResolved = true })
      await flushMicrotasks()
    })
    assert.equal(confirmCalls, 1)
    assert.equal(reloadRequests, 1, 'conflict reload must trigger requestReload')
    assert.equal(reloadResolved, false, 'registeredSave() must stay pending until PdfViewer ready() resolves reload')
    assert.equal(dirtyRef.current, true, 'dirtyRef must remain true until conflict reload succeeds')
    assert.equal(saveSuccessCalls, 0, 'onSaveSuccess must not be called before conflict reload finishes')
    assert.equal(currentPendingReload()?.filePath, pdfPath, 'pendingConflictReloadRef must record filePath')

    await act(async () => {
      const resolved = resolvePendingConflictReload(pendingConflictReloadRef, pdfPath, () => {
        dirtyRef.current = false
        saveSuccessCalls += 1
      })
      assert.equal(resolved, true)
      await reloadPromise
    })
    assert.equal(reloadResolved, true)
    assert.equal(dirtyRef.current, false, 'dirtyRef must be cleared when ready() resolves conflict reload')
    assert.equal(saveSuccessCalls, 1, 'onSaveSuccess must be called when ready() resolves conflict reload')
    assert.equal(pendingConflictReloadRef.current, null)

    // Case 1b: Failed conflict reload must reject registeredSave(), preserve dirtyRef.current === true,
    // avoid duplicate window.alert, and release savingOwner so subsequent saves can proceed.
    dirtyRef.current = true
    alertCalls = 0
    let failedPromise!: Promise<void>
    await act(async () => {
      failedPromise = registeredSave!()
      failedPromise.catch(() => undefined)
      await flushMicrotasks()
    })
    assert.equal(reloadRequests, 2)
    assert.equal(currentPendingReload()?.filePath, pdfPath)
    assert.equal(dirtyRef.current, true)
    const reloadErr = new Error('corrupted external pdf')
    await act(async () => {
      const rejected = rejectPendingConflictReload(pendingConflictReloadRef, pdfPath, reloadErr)
      assert.equal(rejected, true)
      await assert.rejects(failedPromise, (err: unknown) => err === reloadErr)
    })
    assert.equal(dirtyRef.current, true, 'failed conflict reload must keep dirtyRef.current === true')
    assert.equal(saveSuccessCalls, 1, 'failed conflict reload must not invoke onSaveSuccess')
    assert.equal(pendingConflictReloadRef.current, null)
    assert.equal(alertCalls, 0, 'usePdfSave must not show duplicate window.alert when PdfViewer renders reload failure')

    // Case 2: Post-save stat throws -> baselineRef.current must be cleared to null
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
    assert.equal(markSavedCalls, 2)
    assert.equal(baselineRef.current, null, 'post-save missing stat must clear baselineRef to null')
    assert.equal(saveSuccessCalls, 3)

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

async function testSaveTabConflictReloadFlows(): Promise<void> {
  const editors = [
    { kind: 'word', filePath: '/tmp/doc.docx' },
    { kind: 'excel', filePath: '/tmp/sheet.xlsx' },
    { kind: 'pdf', filePath: '/tmp/report.pdf' },
  ] as const
  const flows = ['close', 'quit', 'navigate'] as const

  for (const editor of editors) {
    for (const flow of flows) {
      // --- Success flow: saveTab awaits conflict reload, dirty clears before resolve, flow completes ---
      {
        const pendingRef: { current: PendingConflictReload | null } = { current: null }
        let tabDirty = true
        let editorDirty = true
        let flowCompleted = false
        let reloadStarted = false

        const onSaveSuccess = () => {
          tabDirty = false
        }
        const registeredSave = async () => {
          const pending = beginPendingConflictReload(pendingRef, editor.filePath)
          reloadStarted = true
          await pending.promise
        }
        const saveTab = async () => {
          await registeredSave()
          if (!tabDirty && editorDirty) tabDirty = true
          if (tabDirty) throw new Error('The document did not report a completed save')
        }
        const runFlow = async () => {
          await saveTab()
          flowCompleted = true
        }

        const flowPromise = runFlow()
        await flushMicrotasks()
        assert.equal(reloadStarted, true, `${editor.kind}/${flow}: reload must start`)
        assert.equal(flowCompleted, false, `${editor.kind}/${flow}: saveTab must wait for reload before completing`)
        assert.equal(tabDirty, true, `${editor.kind}/${flow}: tab must remain dirty while reload is pending`)

        const resolved = resolvePendingConflictReload(pendingRef, editor.filePath, () => {
          editorDirty = false
          onSaveSuccess()
        })
        assert.equal(resolved, true)
        await flowPromise
        assert.equal(flowCompleted, true, `${editor.kind}/${flow}: flow must complete after conflict reload succeeds`)
        assert.equal(tabDirty, false, `${editor.kind}/${flow}: tab dirty state must be cleared`)
        assert.equal(editorDirty, false, `${editor.kind}/${flow}: editor dirty state must be cleared`)
      }

      // --- Failure flow: reload rejects, saveTab propagates error, dirty preserved, flow blocked ---
      {
        const pendingRef: { current: PendingConflictReload | null } = { current: null }
        let tabDirty = true
        let editorDirty = true
        let flowCompleted = false

        const registeredSave = async () => {
          const pending = beginPendingConflictReload(pendingRef, editor.filePath)
          await pending.promise
        }
        const saveTab = async () => {
          await registeredSave()
          if (!tabDirty && editorDirty) tabDirty = true
          if (tabDirty) throw new Error('The document did not report a completed save')
        }
        const runFlow = async () => {
          await saveTab()
          flowCompleted = true
        }

        const flowPromise = runFlow()
        flowPromise.catch(() => undefined)
        await flushMicrotasks()

        const loadError = new Error(`${editor.kind} ${flow} disk read failed`)
        const rejected = rejectPendingConflictReload(pendingRef, editor.filePath, loadError)
        assert.equal(rejected, true)
        await assert.rejects(flowPromise, (err: unknown) => err === loadError)
        assert.equal(flowCompleted, false, `${editor.kind}/${flow}: failed reload must block flow completion`)
        assert.equal(tabDirty, true, `${editor.kind}/${flow}: failed reload must keep tab dirty`)
        assert.equal(editorDirty, true, `${editor.kind}/${flow}: failed reload must keep editor dirty`)
      }
    }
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

  // WordEditor: reload branch awaits pending reload handle; onReady resolves after clearing dirty state;
  // load catch, onException, file-switch, and unmount reject it.
  const wordReloadBranch = /if \(decision === 'reload'\) \{[\s\S]*?\n        \}/.exec(wordSrc)?.[0]
  assert.ok(wordReloadBranch, 'WordEditor must have a conflict reload branch')
  assert.equal(wordReloadBranch.includes('onSaveSuccess('), false, 'WordEditor must not call onSaveSuccess before reload finishes')
  assert.ok(wordReloadBranch.includes('beginPendingConflictReload(pendingConflictReloadRef, filePath)'), 'WordEditor must create pending conflict reload handle')
  assert.ok(wordReloadBranch.includes('setReloadToken('), 'WordEditor must preserve setReloadToken reload flow')
  assert.ok(wordReloadBranch.includes('await pendingReload.promise'), 'WordEditor must await pending conflict reload promise')
  assert.match(
    wordSrc,
    /resolvePendingConflictReload\(pendingConflictReloadRef, filePath, \(\) => \{\s*dirtyStateRef\.current\.reset\(\)\s*onSaveSuccess\(\)\s*\}\)/,
    'WordEditor must clear dirty state and resolve pending conflict reload in onReady',
  )
  assert.match(
    wordSrc,
    /rejectPendingConflictReload\(pendingConflictReloadRef, filePath, err\)/,
    'WordEditor must reject pending conflict reload in load catch',
  )
  assert.match(
    wordSrc,
    /rejectPendingConflictReload\(\s*pendingConflictReloadRef,\s*filePath,\s*event\.error/,
    'WordEditor must reject pending conflict reload in onException',
  )
  assert.match(
    wordSrc,
    /cancelPendingConflictReload\(pendingConflictReloadRef,\s*\{\s*preserveFilePath: filePath/,
    'WordEditor must cancel stale pending reload on file switch while preserving same-file reload',
  )
  assert.match(
    wordSrc,
    /useEffect\(\(\) => \(\) => \{\s*cancelPendingConflictReload\(pendingConflictReloadRef,/,
    'WordEditor must cancel unsettled pending reload on unmount',
  )

  // ExcelEditor: reload branch awaits pending reload handle; handleWorkbookRef resolves after clearing dirty state;
  // load catch, file-switch, and unmount reject it.
  const excelReloadBranch = /if \(decision === 'reload'\) \{[\s\S]*?\n        \}/.exec(excelSrc)?.[0]
  assert.ok(excelReloadBranch, 'ExcelEditor must have a conflict reload branch')
  assert.equal(excelReloadBranch.includes('onSaveSuccess('), false, 'ExcelEditor must not call onSaveSuccess before reload finishes')
  assert.ok(excelReloadBranch.includes('beginPendingConflictReload(pendingConflictReloadRef, filePath)'), 'ExcelEditor must create pending conflict reload handle')
  assert.ok(excelReloadBranch.includes('cancelPendingDirtyCheck()'), 'ExcelEditor must cancel pending dirty check before reload')
  assert.ok(excelReloadBranch.includes('setReloadToken('), 'ExcelEditor must preserve setReloadToken reload flow')
  assert.ok(excelReloadBranch.includes('await pendingReload.promise'), 'ExcelEditor must await pending conflict reload promise')
  assert.match(
    excelSrc,
    /if \(pendingConflictReloadRef\.current\?\.filePath !== filePath\) \{\s*cancelPendingConflictReload\(pendingConflictReloadRef,[\s\S]*?\)\s*dirtyReportedRef\.current = false\s*\}/,
    'ExcelEditor load effect must cancel stale reload on file switch and preserve dirtyReportedRef during same-file reload',
  )
  assert.match(
    excelSrc,
    /resolvePendingConflictReload\(pendingConflictReloadRef, filePath, \(\) => \{\s*dirtyReportedRef\.current = false\s*onSaveSuccessRef\.current\(\)\s*\}\)/,
    'ExcelEditor must clear dirty state and resolve pending conflict reload when reloaded workbook mounts',
  )
  assert.match(
    excelSrc,
    /rejectPendingConflictReload\(pendingConflictReloadRef, filePath, err\)/,
    'ExcelEditor must reject pending conflict reload in load catch',
  )
  assert.match(
    excelSrc,
    /useEffect\(\(\) => \(\) => \{\s*cancelPendingConflictReload\(pendingConflictReloadRef,/,
    'ExcelEditor must cancel unsettled pending reload on unmount',
  )

  // PdfViewer & usePdfSave: reload branch awaits pending reload handle; ready() resolves after clearing dirtyRef;
  // failed(), file-switch reset(), and unmount reject it.
  const pdfReloadBranch = /if \(target\.action === 'reload'\) \{[\s\S]*?\n      \}/.exec(pdfSaveSrc)?.[0]
  assert.ok(pdfReloadBranch, 'usePdfSave must have a conflict reload branch')
  assert.equal(pdfReloadBranch.includes('dirtyRef.current = false'), false, 'usePdfSave must not clear dirtyRef before reload finishes')
  assert.equal(pdfReloadBranch.includes('onSaveSuccess('), false, 'usePdfSave must not call onSaveSuccess before reload finishes')
  assert.ok(pdfReloadBranch.includes('beginPendingConflictReload(pendingConflictReloadRef, filePath)'), 'usePdfSave must create pending conflict reload handle')
  assert.ok(pdfReloadBranch.includes('requestReload()'), 'usePdfSave must preserve requestReload flow')
  assert.ok(pdfReloadBranch.includes('await pendingReload.promise'), 'usePdfSave must await pending conflict reload promise')
  assert.match(
    pdfSaveSrc,
    /if \(!awaitingConflictReload && current\(\)/,
    'usePdfSave must suppress duplicate window.alert when conflict reload fails',
  )
  assert.match(
    pdfViewerSrc,
    /if \(pendingConflictReloadRef\.current\?\.filePath !== filePath\) \{\s*cancelPendingConflictReload\(pendingConflictReloadRef,[\s\S]*?\)\s*dirtyRef\.current = false\s*\}/,
    'PdfViewer reset() must cancel stale reload on file switch and preserve dirtyRef during same-file reload',
  )
  assert.match(
    pdfViewerSrc,
    /resolvePendingConflictReload\(pendingConflictReloadRef, filePath, \(\) => \{\s*dirtyRef\.current = false\s*onSaveSuccess\(\)\s*\}\)/,
    'PdfViewer ready() must clear dirtyRef, invoke onSaveSuccess, and resolve pending conflict reload',
  )
  assert.match(
    pdfViewerSrc,
    /failed: \(message, code\) => \{\s*rejectPendingConflictReload\(\s*pendingConflictReloadRef,\s*filePath,/,
    'PdfViewer failed() must reject pending conflict reload while keeping dirtyRef intact',
  )
  assert.match(
    pdfViewerSrc,
    /cancelPendingConflictReload\(pendingConflictReloadRef,\s*\{\s*reason: 'Conflict reload cancelled because editor unmounted'/,
    'PdfViewer must cancel unsettled pending reload on unmount',
  )
}

async function main(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-save-conflict-'))
  try {
    await testPendingConflictReloadHelper()
    await testCheckSaveConflictWithTempFiles(tempDir)
    await testResolvePdfSaveTargetWithTempFiles(tempDir)
    await testUsePdfSaveReloadAndBaselineClear(tempDir)
    await testSaveTabConflictReloadFlows()
    testEditorConflictReloadContracts()
    console.log('test-save-conflict-reload: all save conflict, awaited reload, missing-file, and deferred dirty-reset checks passed')
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
