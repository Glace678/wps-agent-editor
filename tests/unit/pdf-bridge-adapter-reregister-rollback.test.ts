import assert from 'node:assert/strict'
import React from 'react'
import { documentBridge } from '../../src/lightweight-office/agent/document-bridge'
import {
  createPdfBridgeAdapter,
  usePdfBridgeAdapter,
  type PdfCachedExtractEntry,
  type UsePdfBridgeAdapterOptions,
} from '../../src/lightweight-office/editors/use-pdf-bridge-adapter'
import type { MuPdfWorkerClient } from '../../src/lightweight-office/pdf/mupdf-client'
import type {
  PdfMutationResult,
  PdfPageInfo,
  PdfTextAnnotationRecord,
  PdfTextLayer,
} from '../../src/lightweight-office/pdf/mupdf-protocol'
import type { SystemFontFace } from '../../src/lightweight-office/utils/system-fonts'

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
        if (!(index in slots)) {
          slots[index] = { current: initialValue }
        }
        return slots[index] as { current: T }
      },
      useEffect(create, deps) {
        const index = cursor++
        const prev = effects.get(index)
        if (!prev || depsChanged(prev.deps, deps)) {
          pendingEffects.push({ index, create, deps })
        }
      },
    }

    const prevDispatcher = reactInternals.ReactCurrentDispatcher.current
    reactInternals.ReactCurrentDispatcher.current = dispatcher
    try {
      fn()
    } finally {
      reactInternals.ReactCurrentDispatcher.current = prevDispatcher
    }

    for (const pending of pendingEffects) {
      const prev = effects.get(pending.index)
      if (typeof prev?.cleanup === 'function') {
        prev.cleanup()
      }
      const cleanup = pending.create()
      effects.set(pending.index, { deps: pending.deps, cleanup })
    }
  }

  const unmount = (): void => {
    for (const record of effects.values()) {
      if (typeof record.cleanup === 'function') {
        record.cleanup()
      }
    }
    effects.clear()
    slots.length = 0
  }

  return { render, unmount }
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
    annotations: [...annotations],
    canUndo: undoStack.length > 0,
    canRedo: false,
    dirty: undoStack.length > 0,
  })

  const defaultClient = {
    extractText: async () => annotations.map((a) => a.text).join('\n'),
    loadTextLayer: async (pageIndex: number): Promise<PdfTextLayer> => ({
      pageIndex,
      lines: [],
      paragraphs: [],
      images: [],
    }),
    invalidateTextLayer: () => {},
    undo: async () => {
      clientUndoCalls += 1
      const prev = undoStack.pop()
      if (prev) {
        annotations = prev
      }
      return makeMutationResult()
    },
  } as unknown as MuPdfWorkerClient

  const client = overrides.client !== undefined ? overrides.client : defaultClient
  const initialPages = makePages(overrides.pageCount ?? 1)
  const annotationsRef = { current: annotations as UsePdfBridgeAdapterOptions['annotationsRef']['current'] }
  const pagesRef = { current: initialPages }

  const options: UsePdfBridgeAdapterOptions = {
    filePath: overrides.filePath ?? 'case-08.pdf',
    pages: initialPages,
    canAnnotate: overrides.canAnnotate ?? true,
    clientRef: { current: client },
    pagesRef,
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
    defaultClient,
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
  let upsertCallCount = 0
  fixture.options.upsertText = async (_c, record) => {
    upsertCallCount += 1
    if (upsertCallCount === 2) {
      throw new Error('simulated step 2 runtime failure')
    }
    fixture.pushUndoSnapshot()
    const result = fixture.appendAnnotation(record)
    // Simulate page count growing from 1 -> 2 during step 1 and React re-rendering usePdfBridgeAdapter.
    const nextPages = makePages(2)
    fixture.options.pagesRef.current = nextPages
    currentOptions = { ...currentOptions, pages: nextPages }
    harness.render(() => usePdfBridgeAdapter(currentOptions))
    return result
  }

  harness.render(() => usePdfBridgeAdapter(currentOptions))

  const initialAdapter = documentBridge.getState().pdfAdapter
  assert.ok(initialAdapter, 'initial PDF adapter must be registered')
  assert.equal(typeof initialAdapter.undoSteps, 'function')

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
      { tool: 'insert_text', args: { text: 'STEP2_FAIL', position: 'end' } },
    ],
  }) as {
    success: boolean
    changed?: boolean
    rolledBack?: boolean
    appliedCount?: number
    failedIndex?: number
  }

  assert.equal(
    documentBridge.getState().pdfAdapter,
    initialAdapter,
    'PDF adapter instance must remain stable when pages.length grows from 1 to 2',
  )
  assert.equal(batchResult.success, false)
  assert.equal(batchResult.failedIndex, 1)
  assert.equal(batchResult.rolledBack, true, 'batchEdits must roll back step 1 after step 2 fails')
  assert.equal(batchResult.changed, false, 'rolled-back batchEdits must report changed: false')
  assert.equal(batchResult.appliedCount, 0)
  assert.equal(undoStepsCalls, 1, 'undoSteps must be invoked on the stable adapter')
  assert.equal(fixture.getClientUndoCalls(), 1, 'underlying client.undo() must be called once')
  assert.equal(fixture.getAnnotations().length, 0, 'step 1 annotation must be undone')

  harness.unmount()
  assert.equal(documentBridge.getState().pdfAdapter, null, 'unmount must unregister PDF adapter')
  documentBridge.clear()
}

async function testUsePdfBridgeAdapterLifecycleEdgeCases(): Promise<void> {
  documentBridge.clear()
  const harness = createHookHarness()
  const fixture = createOptionsFixture({ filePath: 'doc-a.pdf', pageCount: 1, canAnnotate: false })

  let currentOptions: UsePdfBridgeAdapterOptions = fixture.options
  harness.render(() => usePdfBridgeAdapter(currentOptions))

  const adapterA = documentBridge.getState().pdfAdapter
  assert.ok(adapterA, 'adapter must register when pages.length > 0')
  assert.equal(adapterA.canEdit(), false, 'canEdit must reflect initial canAnnotate=false')

  // Flipping canAnnotate from false -> true on the same PDF must NOT re-register.
  currentOptions = { ...currentOptions, canAnnotate: true }
  harness.render(() => usePdfBridgeAdapter(currentOptions))
  assert.equal(
    documentBridge.getState().pdfAdapter,
    adapterA,
    'flipping canAnnotate must keep the same adapter instance',
  )
  assert.equal(adapterA.canEdit(), true, 'canEdit must dynamically read latestRef.current.canAnnotate')

  // Switching to a different filePath must register a new adapter for the new file.
  currentOptions = { ...currentOptions, filePath: 'doc-b.pdf' }
  harness.render(() => usePdfBridgeAdapter(currentOptions))
  const adapterB = documentBridge.getState().pdfAdapter
  assert.ok(adapterB, 'new filePath must register an adapter')
  assert.notEqual(adapterB, adapterA, 'switching filePath must create a fresh adapter instance')
  assert.equal(documentBridge.getState().filePath, 'doc-b.pdf')

  // Unloading to 0 pages must unregister the adapter.
  currentOptions = { ...currentOptions, pages: [] }
  harness.render(() => usePdfBridgeAdapter(currentOptions))
  assert.equal(documentBridge.getState().pdfAdapter, null, 'unloading to 0 pages must unregister adapter')

  harness.unmount()
  documentBridge.clear()
}

async function testInsertTextRollbackOnClientSwitch(): Promise<void> {
  // (a) client.undo() succeeds -> rolledBack: true, changed: false, cachedExtractRef cleared.
  {
    let undoCalls = 0
    const oldClient = {
      undo: async () => {
        undoCalls += 1
        return { annotations: [], canUndo: false, canRedo: false, dirty: false }
      },
    } as unknown as MuPdfWorkerClient
    const newClient = {} as unknown as MuPdfWorkerClient

    const fixture = createOptionsFixture({ client: oldClient })
    fixture.options.upsertText = async () => {
      fixture.options.clientRef.current = newClient
      return { annotations: [], canUndo: true, canRedo: false, dirty: true }
    }
    const cachedExtractRef: { current: PdfCachedExtractEntry | null } = {
      current: { client: oldClient, epoch: 1, text: 'cached pdf text', lastAccessedAt: Date.now() },
    }
    const adapter = createPdfBridgeAdapter(() => fixture.options, cachedExtractRef)
    const result = await adapter.insertText('Inserted note', 'end')

    assert.equal(undoCalls, 1, 'old client.undo() must run when client switches mid-insertText')
    assert.equal(cachedExtractRef.current, null, 'cachedExtractRef must be cleared on client switch')
    assert.deepEqual(result, {
      success: false,
      changed: false,
      rolledBack: true,
      error: 'PDF changed during edit',
    })
  }

  // (b) client.undo() throws -> rolledBack: false, changed: true, cachedExtractRef cleared.
  {
    let undoCalls = 0
    const oldClient = {
      undo: async () => {
        undoCalls += 1
        throw new Error('worker disposed')
      },
    } as unknown as MuPdfWorkerClient
    const newClient = {} as unknown as MuPdfWorkerClient

    const fixture = createOptionsFixture({ client: oldClient })
    fixture.options.upsertText = async () => {
      fixture.options.clientRef.current = newClient
      return { annotations: [], canUndo: true, canRedo: false, dirty: true }
    }
    const cachedExtractRef: { current: PdfCachedExtractEntry | null } = {
      current: { client: oldClient, epoch: 1, text: 'cached pdf text', lastAccessedAt: Date.now() },
    }
    const adapter = createPdfBridgeAdapter(() => fixture.options, cachedExtractRef)
    const result = await adapter.insertText('Inserted note', 'end')

    assert.equal(undoCalls, 1, 'old client.undo() must be attempted even if it throws')
    assert.equal(cachedExtractRef.current, null, 'cachedExtractRef must be cleared when undo throws')
    assert.deepEqual(result, {
      success: false,
      changed: true,
      rolledBack: false,
      error: 'PDF changed during edit',
    })
  }

  // (c) client.undo is missing -> rolledBack: false, changed: true, cachedExtractRef cleared.
  {
    const oldClient = {} as unknown as MuPdfWorkerClient
    const newClient = {} as unknown as MuPdfWorkerClient

    const fixture = createOptionsFixture({ client: oldClient })
    fixture.options.upsertText = async () => {
      fixture.options.clientRef.current = newClient
      return { annotations: [], canUndo: true, canRedo: false, dirty: true }
    }
    const cachedExtractRef: { current: PdfCachedExtractEntry | null } = {
      current: { client: oldClient, epoch: 1, text: 'cached pdf text', lastAccessedAt: Date.now() },
    }
    const adapter = createPdfBridgeAdapter(() => fixture.options, cachedExtractRef)
    const result = await adapter.insertText('Inserted note', 'end')

    assert.equal(cachedExtractRef.current, null, 'cachedExtractRef must be cleared when undo is absent')
    assert.deepEqual(result, {
      success: false,
      changed: true,
      rolledBack: false,
      error: 'PDF changed during edit',
    })
  }
}

async function main(): Promise<void> {
  await testCase08BatchEditsRollbackAcrossPageCountGrowth()
  await testUsePdfBridgeAdapterLifecycleEdgeCases()
  await testInsertTextRollbackOnClientSwitch()
  console.log('pdf-bridge-adapter-reregister-rollback: all tests passed')
}

main().catch((cause) => {
  console.error(cause)
  process.exitCode = 1
})
