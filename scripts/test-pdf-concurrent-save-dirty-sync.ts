import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { JSDOM } from 'jsdom'
import { documentBridge, SaveBarrierError } from '../src/lightweight-office/agent/document-bridge'
import {
  createPdfBridgeAdapter,
  type UsePdfBridgeAdapterOptions,
} from '../src/lightweight-office/editors/use-pdf-bridge-adapter'
import type { MuPdfWorkerClient } from '../src/lightweight-office/pdf/mupdf-client'
import type {
  PdfJournalState,
  PdfMutationResult,
  PdfPageInfo,
  PdfTextAnnotationRecord,
  PdfTextLayer,
} from '../src/lightweight-office/pdf/mupdf-protocol'
import type { SystemFontFace } from '../src/lightweight-office/utils/system-fonts'
import type { FileStatInfo } from '../src/types/file'

const FALLBACK_FACE: SystemFontFace = {
  fontId: 'builtin:Helvetica',
  familyName: 'Helvetica',
  displayName: 'Helvetica',
  faceName: 'Regular',
  faceIndex: 0,
  weight: 400,
  style: 'normal',
  stretch: 100,
  embedding: 'installable',
  subsetAllowed: true,
  outlineEmbeddingAllowed: true,
}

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

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createJournalBackedMockClient(options?: {
  failEndBatch?: boolean
  onBeforeStep2?: () => Promise<void>
}) {
  let annotations: PdfTextAnnotationRecord[] = []
  const undoStack: PdfTextAnnotationRecord[][] = []
  let journalPosition = 1
  let savedJournalPosition = 0
  const journalEpoch = 0
  let batchDepth = 0
  let markSavedCalls = 0
  let getJournalStateCalls = 0
  let saveCalledWhileBatchOpen = false
  let lastSavedPayloadText = ''

  const currentJournalState = (): PdfJournalState => ({
    canUndo: journalPosition > 0,
    canRedo: false,
    dirty: batchDepth > 0 ? true : journalPosition !== savedJournalPosition,
  })

  const makeMutationResult = (): PdfMutationResult => ({
    annotations: [...annotations],
    ...currentJournalState(),
  })

  const client = {
    isDegraded: false,
    hasUnsettledEdits: false,
    extractText: async () => annotations.map((a) => a.text).join('\n'),
    loadTextLayer: async (pageIndex: number): Promise<PdfTextLayer> => ({
      pageIndex,
      lines: [],
      paragraphs: [],
      images: [],
    }),
    invalidateTextLayer: () => {},
    save: async () => {
      if (batchDepth > 0) {
        saveCalledWhileBatchOpen = true
        throw new Error('batch-in-progress: save called while PDF batch is open')
      }
      lastSavedPayloadText = annotations.map((a) => a.text).join('|')
      const encoded = new TextEncoder().encode(`%PDF-1.4 ${lastSavedPayloadText}`)
      return {
        data: encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength),
        journalPosition,
        journalEpoch,
        ...currentJournalState(),
      }
    },
    markSaved: async (opts?: { journalPosition?: number; journalEpoch?: number }): Promise<PdfMutationResult> => {
      markSavedCalls += 1
      const targetPos = opts?.journalPosition ?? journalPosition
      const targetEpoch = opts?.journalEpoch ?? journalEpoch
      if (targetEpoch === journalEpoch && targetPos >= 0 && targetPos <= journalPosition) {
        savedJournalPosition = targetPos
      }
      return makeMutationResult()
    },
    getJournalState: async (): Promise<PdfJournalState> => {
      getJournalStateCalls += 1
      return currentJournalState()
    },
    beginBatch: async () => {
      batchDepth += 1
      return { active: true }
    },
    endBatch: async (): Promise<PdfMutationResult> => {
      batchDepth = Math.max(0, batchDepth - 1)
      if (options?.failEndBatch) {
        throw new Error('simulated endBatch failure')
      }
      return makeMutationResult()
    },
    undo: async (): Promise<PdfMutationResult> => {
      const prev = undoStack.pop()
      if (prev) {
        annotations = prev
      }
      journalPosition = Math.max(0, journalPosition - 1)
      return makeMutationResult()
    },
  } as unknown as MuPdfWorkerClient

  const upsertText = async (_c: MuPdfWorkerClient, record: PdfTextAnnotationRecord): Promise<PdfMutationResult> => {
    if (record.text === '__runtime_fail_step2__') {
      if (options?.onBeforeStep2) {
        await options.onBeforeStep2()
      }
      throw new Error('simulated runtime write failure on step 2')
    }
    undoStack.push([...annotations])
    annotations = [...annotations, record]
    journalPosition += 1
    return makeMutationResult()
  }

  return {
    client,
    upsertText,
    getAnnotations: () => annotations,
    getMarkSavedCalls: () => markSavedCalls,
    getJournalStateCalls: () => getJournalStateCalls,
    getBatchDepth: () => batchDepth,
    wasSaveCalledWhileBatchOpen: () => saveCalledWhileBatchOpen,
    getLastSavedPayloadText: () => lastSavedPayloadText,
    currentJournalState,
  }
}

async function runTests(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-pdf-concurrent-save-'))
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

  const originalAlert = dom.window.alert
  const originalConfirm = dom.window.confirm
  dom.window.alert = () => {}
  dom.window.confirm = () => true

  try {
    const { configureTauriBindings, desktopApi } = await import('../src/platform')
    const { usePdfSave } = await import('../src/lightweight-office/editors/use-pdf-save')
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')

    const pdfPath = path.join(tempDir, 'concurrent.pdf')
    fs.writeFileSync(pdfPath, '%PDF-1.4 initial')
    desktopApi.files.registerGrant({ path: pdfPath, grantId: 'test-concurrent-grant' })

    let pendingSaveWrite: Deferred<void> | null = null
    let saveWriteStarted: Deferred<void> | null = null

    configureTauriBindings({
      invoke: async <T,>(command: string, args?: unknown): Promise<T> => {
        if (command === 'files_stat') {
          const payload = (args ?? {}) as Record<string, unknown>
          return statTempFile(String(payload.path)) as unknown as T
        }
        if (command === 'documents_save_binary') {
          saveWriteStarted?.resolve()
          if (pendingSaveWrite) {
            await pendingSaveWrite.promise
          }
          const bytes = args instanceof Uint8Array ? args : new Uint8Array(args as ArrayBuffer)
          fs.writeFileSync(pdfPath, Buffer.from(bytes))
          return undefined as unknown as T
        }
        if (command === 'app_dialog_alert') {
          return undefined as unknown as T
        }
        throw new Error(`Unexpected command: ${command}`)
      },
    })

    const createScenarioHarness = async (opts?: {
      failEndBatch?: boolean
      onBeforeStep2?: () => Promise<void>
    }) => {
      documentBridge.clear()
      const mock = createJournalBackedMockClient(opts)
      const rootEl = dom.window.document.querySelector('#host')!
      const reactRoot = createRoot(rootEl)

      let registeredSave: (() => Promise<void>) | null = null
      let saveSuccessCalls = 0
      let dirtyCalls = 0
      let tabDirty = true

      const clientRef = { current: mock.client as MuPdfWorkerClient | null }
      const dirtyRef = { current: true }
      const baselineRef = { current: statTempFile(pdfPath) as FileStatInfo | null }
      const editEpochRef = { current: 1 }
      const queuedEditsRef = { current: 0 }
      const mutationQueueRef = { current: Promise.resolve() }
      const pages: PdfPageInfo[] = [{ index: 0, width: 612, height: 792 }]
      const pagesRef = { current: pages }
      const currentPageRef = { current: 1 }
      const annotationsRef = { current: [] as UsePdfBridgeAdapterOptions['annotationsRef']['current'] }
      const bodyEditedPagesRef = { current: new Set<number>() }
      const forcedRerenderRef = { current: new Set<number>() }
      const textLayersRef = { current: new Map<number, PdfTextLayer>() }

      const onDirty = () => {
        dirtyCalls += 1
        tabDirty = true
      }
      const onSaveSuccess = () => {
        saveSuccessCalls += 1
        tabDirty = false
      }
      const setDirty = (dirty: boolean) => {
        if (dirtyRef.current === dirty) return
        dirtyRef.current = dirty
        if (dirty) onDirty()
        else onSaveSuccess()
      }
      const applyMutationResult = (result: PdfMutationResult) => {
        annotationsRef.current = result.annotations.filter((a): a is PdfTextAnnotationRecord => a.type === 'text')
        setDirty(result.dirty)
      }
      const hasLocalEdits = () => dirtyRef.current || queuedEditsRef.current > 0

      function SaveHarness() {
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
          onSaveSuccess,
          onRegisterSave: (fn) => { registeredSave = fn },
        })
        return null
      }

      await act(async () => {
        reactRoot.render(createElement(SaveHarness))
      })
      assert.ok(registeredSave, 'usePdfSave must register save callback')

      const adapter = createPdfBridgeAdapter(() => ({
        filePath: pdfPath,
        pages,
        canAnnotate: true,
        clientRef,
        pagesRef,
        currentPageRef,
        annotationsRef,
        editEpochRef,
        queuedEditsRef,
        mutationQueueRef,
        bodyEditedPagesRef,
        forcedRerenderRef,
        textLayersRef,
        setTextLayerVersion: () => {},
        setRenderDispatchTick: () => {},
        applyMutationResult,
        setDirty,
        eligibleFontFaces: [FALLBACK_FACE],
        selectFontFace: () => FALLBACK_FACE,
        upsertText: mock.upsertText,
        withWorkerTextFonts: async (_o, _r, apply) => apply(undefined, undefined),
      }))
      documentBridge.setPdfAdapter(adapter, pdfPath)

      const cleanup = async () => {
        documentBridge.setPdfAdapter(null, pdfPath)
        documentBridge.clear()
        await act(async () => {
          reactRoot.unmount()
        })
      }

      return {
        mock,
        adapter,
        save: () => registeredSave!(),
        dirtyRef,
        queuedEditsRef,
        mutationQueueRef,
        hasLocalEdits,
        getSaveSuccessCalls: () => saveSuccessCalls,
        getDirtyCalls: () => dirtyCalls,
        getTabDirty: () => tabDirty,
        syncActiveDirty: () => {
          if (!tabDirty && hasLocalEdits()) {
            tabDirty = true
          }
        },
        cleanup,
      }
    }

    // Scenario 1: Suspend saveFileBuffer, concurrently call replaceText('__not_found__', 'x').
    // After resolving save and draining queue, dirtyRef.current must be false and onSaveSuccess called.
    {
      const h = await createScenarioHarness()
      try {
        pendingSaveWrite = createDeferred<void>()
        saveWriteStarted = createDeferred<void>()

        let replaceResult!: Awaited<ReturnType<NonNullable<typeof h.adapter.replaceText>>>
        await act(async () => {
          const savePromise = h.save()
          await saveWriteStarted!.promise

          assert.ok(h.adapter.replaceText)
          const replacePromise = h.adapter.replaceText('__not_found__', 'x')
          assert.equal(h.queuedEditsRef.current, 1, 'no-op replaceText increments queuedEditsRef while save is in flight')

          pendingSaveWrite!.resolve()
          ;[replaceResult] = await Promise.all([replacePromise, savePromise])
          await h.mutationQueueRef.current
        })

        assert.equal(replaceResult.success, false)
        assert.equal(replaceResult.changed, false)
        assert.equal(replaceResult.error, 'MATCH_NOT_FOUND')
        assert.equal(h.mock.getMarkSavedCalls(), 1)
        assert.equal(h.queuedEditsRef.current, 0)
        assert.equal(h.dirtyRef.current, false, 'dirtyRef must be false after no-op replaceText drains')
        assert.equal(h.getSaveSuccessCalls(), 1, 'onSaveSuccess must be called once')
        assert.equal(h.getTabDirty(), false, 'outer tab dirty state must be clean')
      } finally {
        pendingSaveWrite = null
        saveWriteStarted = null
        await h.cleanup()
      }
    }

    // Scenario 2: Suspend saveFileBuffer, concurrently call insertText (real annotation mutation).
    // After resolving save and draining queue, dirtyRef.current must remain true (real edit protected).
    {
      const h = await createScenarioHarness()
      try {
        pendingSaveWrite = createDeferred<void>()
        saveWriteStarted = createDeferred<void>()

        let insertResult!: Awaited<ReturnType<NonNullable<typeof h.adapter.insertText>>>
        await act(async () => {
          const savePromise = h.save()
          await saveWriteStarted!.promise

          assert.ok(h.adapter.insertText)
          const insertPromise = h.adapter.insertText('Concurrent annotation', 'end')
          assert.equal(h.queuedEditsRef.current, 1)

          pendingSaveWrite!.resolve()
          ;[insertResult] = await Promise.all([insertPromise, savePromise])
          await h.mutationQueueRef.current
        })

        assert.equal(insertResult.success, true)
        assert.equal(insertResult.changed, true)
        assert.equal(h.mock.getAnnotations().length, 1)
        assert.equal(h.queuedEditsRef.current, 0)
        assert.equal(h.dirtyRef.current, true, 'real concurrent mutation must keep dirtyRef=true')
        assert.equal(h.getTabDirty(), true, 'outer tab must remain dirty for unsaved concurrent edit')
        assert.equal(h.getSaveSuccessCalls(), 0, 'onSaveSuccess must not falsely clear tab when real edit queued')
      } finally {
        pendingSaveWrite = null
        saveWriteStarted = null
        await h.cleanup()
      }
    }

    // Scenario 3: Simulate saveTab ("Save and Close") while batch_edits concurrently fails and rolls back.
    // saveTab must complete cleanly without throwing 'The document did not report a completed save'.
    {
      const h = await createScenarioHarness()
      try {
        pendingSaveWrite = createDeferred<void>()
        saveWriteStarted = createDeferred<void>()

        const saveTab = async (): Promise<void> => {
          await h.save()
          h.syncActiveDirty()
          if (h.getTabDirty()) {
            throw new Error('The document did not report a completed save')
          }
        }

        let batchResult!: { success: boolean; changed?: boolean; rolledBack?: boolean }
        await act(async () => {
          const saveTabPromise = saveTab()
          await saveWriteStarted!.promise

          const batchPromise = documentBridge.execute({
            action: 'batchEdits',
            edits: [
              { tool: 'insert_text', args: { text: 'Temporary note', position: 'end' } },
              { tool: 'insert_text', args: { text: '__runtime_fail_step2__', position: 'end' } },
            ],
          }) as Promise<{ success: boolean; changed?: boolean; rolledBack?: boolean }>

          // Wait until batch_edits finishes virtual-snapshot pre-validation and enters the
          // PDF mutation queue behind the in-flight save before releasing saveFileBuffer.
          for (let tick = 0; tick < 50 && h.queuedEditsRef.current === 0; tick += 1) {
            await new Promise<void>((resolve) => setTimeout(resolve, 2))
          }
          assert.ok(h.queuedEditsRef.current > 0, 'batch_edits must be queued behind the in-flight save')

          pendingSaveWrite!.resolve()
          ;[batchResult] = await Promise.all([batchPromise, saveTabPromise])
          await h.mutationQueueRef.current
        })

        assert.equal(batchResult.success, false)
        assert.equal(batchResult.rolledBack, true)
        assert.equal(batchResult.changed, false)
        assert.equal(h.mock.getAnnotations().length, 0)
        assert.equal(h.queuedEditsRef.current, 0)
        assert.equal(h.dirtyRef.current, false, 'rolled-back batch_edits must leave dirtyRef=false')
        assert.equal(h.getTabDirty(), false, 'tab must be clean so save-and-close succeeds')
      } finally {
        pendingSaveWrite = null
        saveWriteStarted = null
        await h.cleanup()
      }
    }

    // Scenario 4: endBatch throws after markSaved returned dirty=false;
    // enqueueAgentMutation finally must still sync journalState.dirty=false.
    {
      const h = await createScenarioHarness({ failEndBatch: true })
      try {
        pendingSaveWrite = createDeferred<void>()
        saveWriteStarted = createDeferred<void>()

        let endBatchErr: unknown
        await act(async () => {
          const savePromise = h.save()
          await saveWriteStarted!.promise

          assert.ok(h.adapter.endBatch)
          const endBatchPromise = Promise.resolve(h.adapter.endBatch()).catch((err: unknown) => err)
          assert.equal(h.queuedEditsRef.current, 1)

          pendingSaveWrite!.resolve()
          ;[endBatchErr] = await Promise.all([endBatchPromise, savePromise])
          await h.mutationQueueRef.current
        })

        assert.ok(endBatchErr instanceof Error)
        assert.equal(h.queuedEditsRef.current, 0)
        assert.equal(h.dirtyRef.current, false, 'failed endBatch must still sync clean journal state')
        assert.equal(h.getSaveSuccessCalls(), 1)
        assert.equal(h.getTabDirty(), false)
      } finally {
        pendingSaveWrite = null
        saveWriteStarted = null
        await h.cleanup()
      }
    }

    // Scenario 5 (NEW-01): Batch 1 commits BATCH_1; Batch 2 writes HALF_BATCH_2 in step 1,
    // pauses before step 2 fails & rolls back, while user triggers Ctrl+S save mid-Batch 2.
    // Save must wait for Batch 2 rollback + endBatch, write ONLY BATCH_1 to disk, and leave
    // disk, memory, and dirty state 100% consistent.
    {
      const step2Reached = createDeferred<void>()
      const releaseStep2 = createDeferred<void>()
      const h = await createScenarioHarness({
        onBeforeStep2: async () => {
          step2Reached.resolve()
          await releaseStep2.promise
        },
      })
      try {
        // Batch 1 commits BATCH_1
        const batch1Res = await documentBridge.execute({
          action: 'batchEdits',
          edits: [
            { tool: 'insert_text', args: { text: 'BATCH_1', position: 'end' } },
          ],
        }) as { success: boolean; changed?: boolean }
        assert.equal(batch1Res.success, true)
        assert.deepEqual(h.mock.getAnnotations().map((a) => a.text), ['BATCH_1'])
        assert.equal(h.dirtyRef.current, true)

        // Batch 2 writes HALF_BATCH_2 and pauses before step 2 fails
        let batch2Res!: { success: boolean; changed?: boolean; rolledBack?: boolean }
        await act(async () => {
          const batch2Promise = documentBridge.execute({
            action: 'batchEdits',
            edits: [
              { tool: 'insert_text', args: { text: 'HALF_BATCH_2', position: 'end' } },
              { tool: 'insert_text', args: { text: '__runtime_fail_step2__', position: 'end' } },
            ],
          }) as Promise<{ success: boolean; changed?: boolean; rolledBack?: boolean }>

          await step2Reached.promise
          assert.deepEqual(
            h.mock.getAnnotations().map((a) => a.text),
            ['BATCH_1', 'HALF_BATCH_2'],
            'HALF_BATCH_2 must be present in memory while Batch 2 is mid-flight',
          )
          assert.equal(h.mock.getBatchDepth(), 1, 'PDF batch must be open when save is triggered')

          // Trigger Ctrl+S save while Batch 2 is open
          const savePromise = h.save()
          // Give save microtasks a chance to hit the barrier; it must NOT have called client.save() yet.
          await new Promise<void>((resolve) => setTimeout(resolve, 15))
          assert.equal(h.mock.wasSaveCalledWhileBatchOpen(), false, 'save must not call client.save() while Batch 2 is open')
          assert.equal(h.mock.getLastSavedPayloadText(), '', 'save must wait on barrier before exporting')

          // Release step 2 -> fails -> rolls back HALF_BATCH_2 -> endBatch -> releases barrier -> save runs
          releaseStep2.resolve()
          ;[batch2Res] = await Promise.all([batch2Promise, savePromise])
          await h.mutationQueueRef.current
        })

        assert.equal(batch2Res.success, false)
        assert.equal(batch2Res.rolledBack, true)
        assert.equal(h.mock.wasSaveCalledWhileBatchOpen(), false)
        assert.equal(h.mock.getBatchDepth(), 0)
        assert.deepEqual(h.mock.getAnnotations().map((a) => a.text), ['BATCH_1'], 'memory must contain only BATCH_1')
        assert.equal(h.mock.getLastSavedPayloadText(), 'BATCH_1', 'exported PDF must contain only BATCH_1, never HALF_BATCH_2')
        assert.equal(fs.readFileSync(pdfPath, 'utf8'), '%PDF-1.4 BATCH_1', 'disk file must contain only BATCH_1')
        assert.equal(h.dirtyRef.current, false, 'dirtyRef must be clean after atomic save of BATCH_1')
        assert.equal(h.getTabDirty(), false, 'tab dirty indicator must be clean')
        assert.equal(h.mock.currentJournalState().dirty, false, 'worker journal dirty must be false')
      } finally {
        await h.cleanup()
      }
    }

    // Scenario 6: Save barrier wait must support timeout and tab-switch cancellation so save never hangs.
    {
      const step2Reached = createDeferred<void>()
      const releaseStep2 = createDeferred<void>()
      const h = await createScenarioHarness({
        onBeforeStep2: async () => {
          step2Reached.resolve()
          await releaseStep2.promise
        },
      })
      try {
        const batchPromise = documentBridge.execute({
          action: 'batchEdits',
          edits: [
            { tool: 'insert_text', args: { text: 'STUCK_BATCH', position: 'end' } },
            { tool: 'insert_text', args: { text: '__runtime_fail_step2__', position: 'end' } },
          ],
        })
        await step2Reached.promise

        // Timeout rejects cleanly with SAVE_BARRIER_TIMEOUT
        await assert.rejects(
          () => documentBridge.acquireSaveBarrier({ filePath: pdfPath, timeoutMs: 25 }),
          (err: unknown) => err instanceof SaveBarrierError && err.code === 'SAVE_BARRIER_TIMEOUT',
          'acquireSaveBarrier must reject with SAVE_BARRIER_TIMEOUT when batch does not finish in time',
        )

        // Tab switch (document identity change) rejects waiting save immediately with SAVE_BARRIER_CANCELLED
        const waitForSwitch = documentBridge.acquireSaveBarrier({ filePath: pdfPath, timeoutMs: 5_000 })
        documentBridge.setPlainText('switched to another tab', path.join(tempDir, 'other.txt'), 'system')
        await assert.rejects(
          () => waitForSwitch,
          (err: unknown) => err instanceof SaveBarrierError && err.code === 'SAVE_BARRIER_CANCELLED',
          'acquireSaveBarrier must cancel immediately on tab switch',
        )

        releaseStep2.resolve()
        await batchPromise
      } finally {
        await h.cleanup()
      }
    }

    console.log('test-pdf-concurrent-save-dirty-sync: all scenarios passed')
  } finally {
    dom.window.alert = originalAlert
    dom.window.confirm = originalConfirm
    for (const [key, desc] of previousGlobals) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

runTests().catch((err) => {
  console.error(err)
  process.exit(1)
})
