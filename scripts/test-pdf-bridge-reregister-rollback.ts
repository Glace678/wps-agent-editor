import assert from 'node:assert/strict'
import React from 'react'
import { documentBridge } from '../src/lightweight-office/agent/document-bridge'
import {
  createPdfBatchMutationGate,
  createPdfBridgeAdapter,
  usePdfBridgeAdapter,
  type UsePdfBridgeAdapterOptions,
} from '../src/lightweight-office/editors/use-pdf-bridge-adapter'
import type { MuPdfWorkerClient } from '../src/lightweight-office/pdf/mupdf-client'
import type {
  PdfMutationResult,
  PdfPageInfo,
  PdfTextAnnotationRecord,
  PdfTextLayer,
} from '../src/lightweight-office/pdf/mupdf-protocol'
import type { SystemFontFace } from '../src/lightweight-office/utils/system-fonts'

type Cleanup = void | (() => void)

interface EffectRecord {
  deps?: readonly unknown[]
  cleanup?: Cleanup
}

interface HookDispatcher {
  useRef: <T>(initialValue: T) => { current: T }
  useEffect: (create: () => Cleanup, deps?: readonly unknown[]) => void
}

interface ReactSecretInternals {
  ReactCurrentDispatcher: {
    current: unknown
  }
}

function depsChanged(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
  if (!prev || !next) return true
  if (prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true
  }
  return false
}

function createHookHarness() {
  const slots: unknown[] = []
  const effects = new Map<number, EffectRecord>()
  const reactInternals = (
    React as unknown as { __SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED: ReactSecretInternals }
  ).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED

  const render = (fn: () => void): void => {
    let cursor = 0
    const pendingEffects: Array<{ index: number; create: () => Cleanup; deps?: readonly unknown[] }> = []
    const dispatcher: HookDispatcher = {
      useRef<T>(initialValue: T) {
        const index = cursor++
        if (!(index in slots)) slots[index] = { current: initialValue }
        return slots[index] as { current: T }
      },
      useEffect(create, deps) {
        const index = cursor++
        const prev = effects.get(index)
        if (!prev || depsChanged(prev.deps, deps)) pendingEffects.push({ index, create, deps })
      },
    }
    const prevDispatcher = reactInternals.ReactCurrentDispatcher.current
    reactInternals.ReactCurrentDispatcher.current = dispatcher
    try { fn() } finally { reactInternals.ReactCurrentDispatcher.current = prevDispatcher }
    for (const pending of pendingEffects) {
      const prev = effects.get(pending.index)
      if (typeof prev?.cleanup === 'function') prev.cleanup()
      effects.set(pending.index, { deps: pending.deps, cleanup: pending.create() })
    }
  }
  return {
    render,
    unmount: () => {
      for (const record of effects.values()) {
        if (typeof record.cleanup === 'function') record.cleanup()
      }
      effects.clear()
      slots.length = 0
    },
  }
}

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

function makePages(count: number): PdfPageInfo[] {
  return Array.from({ length: count }, (_, index) => ({ index, width: 612, height: 792 }))
}

function createOptionsFixture(overrides: {
  filePath?: string
  pageCount?: number
  canAnnotate?: boolean
  client?: MuPdfWorkerClient | null
  upsertText?: UsePdfBridgeAdapterOptions['upsertText']
} = {}) {
  let annotations: PdfTextAnnotationRecord[] = []
  const undoStack: PdfTextAnnotationRecord[][] = []
  let clientUndoCalls = 0
  const makeMutationResult = (): PdfMutationResult => ({
    annotations: [...annotations], canUndo: undoStack.length > 0, canRedo: false, dirty: undoStack.length > 0,
  })
  const defaultClient = {
    extractText: async () => annotations.map((a) => a.text).join('\n'),
    loadTextLayer: async (pageIndex: number): Promise<PdfTextLayer> => ({ pageIndex, lines: [], paragraphs: [], images: [] }),
    invalidateTextLayer: () => {},
    undo: async () => {
      clientUndoCalls += 1
      const prev = undoStack.pop()
      if (prev) annotations = prev
      return makeMutationResult()
    },
  } as unknown as MuPdfWorkerClient
  const client = overrides.client !== undefined ? overrides.client : defaultClient
  const initialPages = makePages(overrides.pageCount ?? 1)
  const annotationsRef = { current: annotations as UsePdfBridgeAdapterOptions['annotationsRef']['current'] }
  const options: UsePdfBridgeAdapterOptions = {
    filePath: overrides.filePath ?? 'case-08.pdf',
    pages: initialPages,
    canAnnotate: overrides.canAnnotate ?? true,
    clientRef: { current: client },
    pagesRef: { current: initialPages },
    currentPageRef: { current: 1 },
    annotationsRef,
    editEpochRef: { current: 1 },
    queuedEditsRef: { current: 0 },
    mutationQueueRef: { current: Promise.resolve() },
    bodyEditedPagesRef: { current: new Set<number>() },
    forcedRerenderRef: { current: new Set<number>() },
    textLayersRef: { current: new Map<number, PdfTextLayer>() },
    setTextLayerVersion: () => {},
    setRenderDispatchTick: () => {},
    applyMutationResult: (res) => {
      annotations = res.annotations.filter((a): a is PdfTextAnnotationRecord => a.type === 'text')
      annotationsRef.current = annotations
    },
    eligibleFontFaces: [FALLBACK_FACE],
    selectFontFace: () => FALLBACK_FACE,
    upsertText: overrides.upsertText ?? (async (_c, record) => {
      undoStack.push([...annotations])
      annotations = [...annotations, record]
      return makeMutationResult()
    }),
    withWorkerTextFonts: async (_o, _r, apply) => apply(undefined, undefined),
  }
  return {
    options,
    getAnnotations: () => annotations,
    getClientUndoCalls: () => clientUndoCalls,
    pushUndoSnapshot: () => undoStack.push([...annotations]),
    appendAnnotation: (record: PdfTextAnnotationRecord) => {
      annotations = [...annotations, record]
      return makeMutationResult()
    },
  }
}

async function testCase08BatchEditsRollbackAcrossPageCountGrowth(): Promise<void> {
  documentBridge.clear()
  const harness = createHookHarness()
  const fixture = createOptionsFixture({ filePath: 'case-08.pdf', pageCount: 1, canAnnotate: true })
  let currentOptions: UsePdfBridgeAdapterOptions = fixture.options
  let upsertCalls = 0
  fixture.options.upsertText = async (_c, record) => {
    upsertCalls += 1
    if (upsertCalls === 2) {
      throw new Error('simulated runtime write failure on step 2')
    }
    fixture.pushUndoSnapshot()
    const result = fixture.appendAnnotation(record)
    const nextPages = makePages(2)
    fixture.options.pagesRef.current = nextPages
    currentOptions = { ...currentOptions, pages: nextPages }
    harness.render(() => usePdfBridgeAdapter(currentOptions))
    return result
  }
  harness.render(() => usePdfBridgeAdapter(currentOptions))
  const initialAdapter = documentBridge.getState().pdfAdapter
  assert.ok(initialAdapter)
  let undoStepsCalls = 0
  const originalUndoSteps = initialAdapter.undoSteps!.bind(initialAdapter)
  initialAdapter.undoSteps = async (count: number, mutatedBodyPages?: number[]) => {
    undoStepsCalls += 1
    return originalUndoSteps(count, mutatedBodyPages)
  }
  const batchResult = await documentBridge.execute({
    action: 'batchEdits',
    edits: [
      { tool: 'insert_text', args: { text: 'STEP1_NOTE', position: 'end' } },
      { tool: 'insert_text', args: { text: 'STEP2_FAILS_AT_RUNTIME', position: 'end' } },
    ],
  }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedCount?: number; failedIndex?: number }
  assert.equal(documentBridge.getState().pdfAdapter, initialAdapter)
  assert.equal(batchResult.success, false)
  assert.equal(batchResult.failedIndex, 1)
  assert.equal(batchResult.rolledBack, true)
  assert.equal(batchResult.changed, false)
  assert.equal(batchResult.appliedCount, 0)
  assert.equal(undoStepsCalls, 1)
  assert.equal(fixture.getClientUndoCalls(), 1)
  assert.equal(fixture.getAnnotations().length, 0)
  harness.unmount()
  assert.equal(documentBridge.getState().pdfAdapter, null)
  documentBridge.clear()
}

async function testUsePdfBridgeAdapterLifecycleEdgeCases(): Promise<void> {
  documentBridge.clear()
  const harness = createHookHarness()
  const fixture = createOptionsFixture({ filePath: 'doc-a.pdf', pageCount: 1, canAnnotate: false })
  let currentOptions: UsePdfBridgeAdapterOptions = fixture.options
  harness.render(() => usePdfBridgeAdapter(currentOptions))
  const adapterA = documentBridge.getState().pdfAdapter
  assert.ok(adapterA)
  assert.equal(adapterA.canEdit?.(), false)

  currentOptions = { ...currentOptions, canAnnotate: true }
  harness.render(() => usePdfBridgeAdapter(currentOptions))
  assert.equal(documentBridge.getState().pdfAdapter, adapterA)
  assert.equal(adapterA.canEdit?.(), true)

  currentOptions = { ...currentOptions, filePath: 'doc-b.pdf' }
  harness.render(() => usePdfBridgeAdapter(currentOptions))
  const adapterB = documentBridge.getState().pdfAdapter
  assert.ok(adapterB && adapterB !== adapterA)
  assert.equal(documentBridge.getState().filePath, 'doc-b.pdf')

  currentOptions = { ...currentOptions, pages: [] }
  harness.render(() => usePdfBridgeAdapter(currentOptions))
  assert.equal(documentBridge.getState().pdfAdapter, null)
  harness.unmount()
  documentBridge.clear()
}

async function testInsertTextRollbackOnClientSwitch(): Promise<void> {
  for (const mode of ['succeed', 'throw', 'missing'] as const) {
    let undoCalls = 0
    const oldClient = (mode === 'missing' ? {} : {
      undo: async () => {
        undoCalls += 1
        if (mode === 'throw') throw new Error('worker disposed')
        return { annotations: [], canUndo: false, canRedo: false, dirty: false }
      },
    }) as unknown as MuPdfWorkerClient
    const newClient = {} as unknown as MuPdfWorkerClient
    const fixture = createOptionsFixture({ client: oldClient })
    fixture.options.upsertText = async () => {
      fixture.options.clientRef.current = newClient
      return { annotations: [], canUndo: true, canRedo: false, dirty: true }
    }
    const cachedExtractRef = {
      current: { client: oldClient, epoch: 1, text: 'cached pdf text', lastAccessedAt: Date.now() } as { client: MuPdfWorkerClient; epoch: number; text: string; lastAccessedAt: number } | null,
    }
    const adapter = createPdfBridgeAdapter(() => fixture.options, cachedExtractRef)
    const result = await adapter.insertText!('Inserted note', 'end')
    if (mode !== 'missing') assert.equal(undoCalls, 1)
    assert.equal(cachedExtractRef.current, null)
    assert.deepEqual(result, {
      success: false,
      changed: mode !== 'succeed',
      rolledBack: mode === 'succeed',
      error: 'PDF changed during edit',
    })
  }
}

async function testBatchMutationGateReleasedOnErrorsAndUnmount(): Promise<void> {
  // Case A: beginBatch throws -> gate must be released immediately so user edits are not blocked.
  {
    const batchGate = createPdfBatchMutationGate()
    const failingBeginClient = {
      beginBatch: async () => {
        throw new Error('simulated beginBatch failure')
      },
      endBatch: async () => ({ annotations: [], canUndo: false, canRedo: false, dirty: false }),
    } as unknown as MuPdfWorkerClient
    const fixture = createOptionsFixture({ client: failingBeginClient })
    fixture.options.batchMutationGate = batchGate
    const adapter = createPdfBridgeAdapter(() => fixture.options)
    await assert.rejects(async () => { await adapter.beginBatch!() }, /simulated beginBatch failure/)
    assert.equal(batchGate.isBatchActive(), false)
    let userRan = false
    await batchGate.enqueueUserMutation(fixture.options.mutationQueueRef, async () => {
      userRan = true
    })
    assert.equal(userRan, true)
  }

  // Case B: endBatch throws -> gate must be released in finally so queued user edits still run.
  {
    const batchGate = createPdfBatchMutationGate()
    const failingEndClient = {
      beginBatch: async () => ({ active: true }),
      endBatch: async () => {
        throw new Error('simulated endBatch failure')
      },
    } as unknown as MuPdfWorkerClient
    const fixture = createOptionsFixture({ client: failingEndClient })
    fixture.options.batchMutationGate = batchGate
    const adapter = createPdfBridgeAdapter(() => fixture.options)
    await adapter.beginBatch!()
    assert.equal(batchGate.isBatchActive(), true)
    let userRan = false
    const userPromise = batchGate.enqueueUserMutation(fixture.options.mutationQueueRef, async () => {
      userRan = true
    })
    assert.equal(userRan, false)
    await assert.rejects(async () => { await adapter.endBatch!() }, /simulated endBatch failure/)
    assert.equal(batchGate.isBatchActive(), false)
    await userPromise
    assert.equal(userRan, true)
  }

  // Case C: component unmount mid-batch -> gate must reset so pending user tasks unblock.
  {
    documentBridge.clear()
    const harness = createHookHarness()
    const batchGate = createPdfBatchMutationGate()
    const batchClient = {
      beginBatch: async () => ({ active: true }),
      endBatch: async () => ({ annotations: [], canUndo: false, canRedo: false, dirty: false }),
    } as unknown as MuPdfWorkerClient
    const fixture = createOptionsFixture({ filePath: 'unmount-batch.pdf', client: batchClient })
    fixture.options.batchMutationGate = batchGate
    harness.render(() => usePdfBridgeAdapter(fixture.options))
    const adapter = documentBridge.getState().pdfAdapter
    assert.ok(adapter)
    await adapter.beginBatch!()
    assert.equal(batchGate.isBatchActive(), true)
    let userRan = false
    const userPromise = batchGate.enqueueUserMutation(fixture.options.mutationQueueRef, async () => {
      userRan = true
    })
    harness.unmount()
    assert.equal(batchGate.isBatchActive(), false)
    await userPromise
    assert.equal(userRan, true)
    documentBridge.clear()
  }
}

async function main(): Promise<void> {
  await testCase08BatchEditsRollbackAcrossPageCountGrowth()
  await testUsePdfBridgeAdapterLifecycleEdgeCases()
  await testInsertTextRollbackOnClientSwitch()
  await testBatchMutationGateReleasedOnErrorsAndUnmount()
  console.log('pdf-bridge-adapter-reregister-rollback: all tests passed')
}

main().catch((cause) => {
  console.error(cause)
  process.exitCode = 1
})
