import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import type {
  PdfImageAnnotationRecord,
  PdfMutationResult,
  PdfNormalizedRect,
  PdfTextAnnotationRecord,
} from '../src/lightweight-office/pdf/mupdf-protocol'

type TestAnnotation = PdfTextAnnotationRecord | PdfImageAnnotationRecord

interface MockClient {
  id: string
  updateGeometry: (record: TestAnnotation) => Promise<PdfMutationResult>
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

function makeTextAnnotation(rect: PdfNormalizedRect): PdfTextAnnotationRecord {
  return {
    id: 'annot-text-1',
    type: 'text',
    pageIndex: 0,
    rect: { ...rect },
    text: 'Drag me',
    font: {
      fontId: 'builtin:Helvetica',
      familyName: 'Helvetica',
      faceIndex: 0,
      weight: 400,
      style: 'normal',
    },
    fontSize: 14,
    underline: false,
    color: '#111111',
    align: 'left',
  }
}

function makeImageAnnotation(rect: PdfNormalizedRect): PdfImageAnnotationRecord {
  return {
    id: 'annot-image-1',
    type: 'image',
    pageIndex: 0,
    rect: { ...rect },
    mimeType: 'image/png',
  }
}

function assertRectClose(actual: PdfNormalizedRect, expected: PdfNormalizedRect, message: string): void {
  const eps = 1e-6
  assert.ok(
    Math.abs(actual.x - expected.x) < eps
    && Math.abs(actual.y - expected.y) < eps
    && Math.abs(actual.width - expected.width) < eps
    && Math.abs(actual.height - expected.height) < eps,
    `${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  )
}

async function flushMicrotasks(act: (fn: () => Promise<void> | void) => Promise<void>, ticks = 4): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

async function run(): Promise<void> {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="root"></div><div id="scroll"><div data-page-num="1"></div></div></body></html>',
    { url: 'http://localhost/', pretendToBeVisual: true },
  )

  Object.defineProperty(dom.window.HTMLElement.prototype, 'isContentEditable', {
    configurable: true,
    get() {
      return false
    },
  })

  const env: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    MouseEvent: dom.window.MouseEvent,
    PointerEvent: dom.window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const { act, createElement, useState } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const hookModulePath = '../src/lightweight-office/editors/use-pdf-annotation-drag'
  const { usePdfAnnotationDrag } = await import(hookModulePath)

  const scrollEl = dom.window.document.getElementById('scroll')!
  const pageEl = scrollEl.querySelector('[data-page-num="1"]')!
  pageEl.getBoundingClientRect = () => ({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 400,
    bottom: 500,
    width: 400,
    height: 500,
    toJSON: () => ({}),
  })

  const bodyDraftsRef = { current: new Map<string, unknown>() }
  const scrollRef = { current: scrollEl }
  const dragStateRef: { current: unknown } = { current: null }
  const rotationRef = { current: 0 as const }
  const dragDetachRef: { current: (() => void) | null } = { current: null }
  const currentToolRef = { current: 'select' as const }
  const pendingGeometryRef = { current: new Map<string, { token: number; rect: PdfNormalizedRect }>() }
  const pendingGeometrySeqRef = { current: 0 }

  let initialRecords: TestAnnotation[] = []
  const annotationsRef: { current: TestAnnotation[] } = { current: [] }
  const clientRef: { current: MockClient | null } = { current: null }
  const capturedErrors: Array<{ description: string; cause: unknown }> = []
  let queuedPromises: Promise<void>[] = []

  let upsertImpl: (client: MockClient, record: PdfTextAnnotationRecord) => Promise<PdfMutationResult> = async () => ({
    annotations: annotationsRef.current,
    canUndo: true,
    canRedo: false,
    dirty: true,
  })

  let startDragFn: ((event: unknown, annotation: TestAnnotation) => void) | null = null
  let latestReactAnnotations: TestAnnotation[] = []
  let resetStateFn: ((records: TestAnnotation[]) => void) | null = null

  const queueMutation = (
    client: MockClient,
    operation: () => Promise<PdfMutationResult>,
    description: string,
  ): void => {
    const p = (async () => {
      try {
        await operation()
      } catch (cause) {
        if (clientRef.current === client) {
          capturedErrors.push({ description, cause })
        }
      }
    })()
    queuedPromises.push(p)
  }

  function Harness(): null {
    const [annotations, setAnnotations] = useState<TestAnnotation[]>(initialRecords)
    latestReactAnnotations = annotations
    resetStateFn = (records: TestAnnotation[]) => {
      annotationsRef.current = records
      setAnnotations(records)
    }
    startDragFn = usePdfAnnotationDrag({
      editMode: true,
      bodyDraftsRef,
      selectAnnotation: () => {},
      enterTextAnnotationEdit: () => {},
      scrollRef,
      dragStateRef,
      rotationRef,
      annotationsRef,
      setAnnotations,
      dragDetachRef,
      currentToolRef,
      clientRef,
      pendingGeometryRef,
      pendingGeometrySeqRef,
      queueMutation,
      upsertText: (client: MockClient, record: PdfTextAnnotationRecord) => upsertImpl(client, record),
    })
    return null
  }

  const host = dom.window.document.getElementById('root')!
  const root = createRoot(host)

  const performDrag = async (annotation: TestAnnotation, dxPx: number, dyPx: number): Promise<void> => {
    const targetEl = dom.window.document.createElement('div')
    const pointerDownEvent = {
      button: 0,
      clientX: 100,
      clientY: 100,
      target: targetEl,
      currentTarget: targetEl,
      preventDefault() {},
      stopPropagation() {},
    }
    await act(async () => {
      startDragFn!(pointerDownEvent, annotation)
    })
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.MouseEvent('pointermove', {
        bubbles: true,
        clientX: 100 + dxPx,
        clientY: 100 + dyPx,
      }))
    })
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.MouseEvent('pointerup', {
        bubbles: true,
        clientX: 100 + dxPx,
        clientY: 100 + dyPx,
      }))
    })
  }

  const resetHarness = async (records: TestAnnotation[], client: MockClient | null): Promise<void> => {
    queuedPromises = []
    capturedErrors.length = 0
    pendingGeometryRef.current.clear()
    pendingGeometrySeqRef.current = 0
    dragStateRef.current = null
    clientRef.current = client
    await act(async () => {
      resetStateFn!(records)
    })
  }

  try {
    await act(async () => {
      root.render(createElement(Harness))
    })
    assert.ok(startDragFn, 'usePdfAnnotationDrag should return startAnnotationDrag callback')

    // -------------------------------------------------------------------------
    // Case 1: upsertText rejects -> text annotation rect reverts + error rethrown
    // -------------------------------------------------------------------------
    {
      const originalRect: PdfNormalizedRect = { x: 0.1, y: 0.2, width: 0.3, height: 0.1 }
      const textAnnot = makeTextAnnotation(originalRect)
      const client: MockClient = {
        id: 'doc-1',
        updateGeometry: async () => {
          throw new Error('updateGeometry should not be called for text annotation')
        },
      }
      const upsertDeferred = createDeferred<PdfMutationResult>()
      upsertImpl = () => upsertDeferred.promise

      await resetHarness([textAnnot], client)
      await performDrag(textAnnot, 40, 50)

      // Optimistic state should reflect the dragged position before failure.
      assertRectClose(
        annotationsRef.current[0]!.rect,
        { x: 0.2, y: 0.3, width: 0.3, height: 0.1 },
        'Case 1 optimistic ref rect',
      )
      assert.equal(pendingGeometryRef.current.size, 1, 'Case 1 pendingGeometry should track in-flight drag')

      await act(async () => {
        upsertDeferred.reject(new Error('worker timeout on upsertText'))
        await Promise.all(queuedPromises)
      })
      await flushMicrotasks(act)

      assertRectClose(annotationsRef.current[0]!.rect, originalRect, 'Case 1 annotationsRef should revert on upsertText error')
      assertRectClose(latestReactAnnotations[0]!.rect, originalRect, 'Case 1 React state should revert on upsertText error')
      assert.equal(pendingGeometryRef.current.size, 0, 'Case 1 pendingGeometry should be cleaned up')
      assert.equal(capturedErrors.length, 1, 'Case 1 error must be re-thrown to queueMutation')
      assert.equal(capturedErrors[0]!.description, 'move or resize annotation')
    }

    // -------------------------------------------------------------------------
    // Case 2: client.updateGeometry rejects -> image annotation rect reverts + error rethrown
    // -------------------------------------------------------------------------
    {
      const originalRect: PdfNormalizedRect = { x: 0.2, y: 0.15, width: 0.25, height: 0.2 }
      const imageAnnot = makeImageAnnotation(originalRect)
      const geomDeferred = createDeferred<PdfMutationResult>()
      const client: MockClient = {
        id: 'doc-2',
        updateGeometry: () => geomDeferred.promise,
      }
      upsertImpl = async () => {
        throw new Error('upsertText should not be called for image annotation')
      }

      await resetHarness([imageAnnot], client)
      await performDrag(imageAnnot, 80, 100)

      assertRectClose(
        annotationsRef.current[0]!.rect,
        { x: 0.4, y: 0.35, width: 0.25, height: 0.2 },
        'Case 2 optimistic ref rect',
      )

      await act(async () => {
        geomDeferred.reject(new Error('worker failed updateGeometry'))
        await Promise.all(queuedPromises)
      })
      await flushMicrotasks(act)

      assertRectClose(annotationsRef.current[0]!.rect, originalRect, 'Case 2 annotationsRef should revert on updateGeometry error')
      assertRectClose(latestReactAnnotations[0]!.rect, originalRect, 'Case 2 React state should revert on updateGeometry error')
      assert.equal(pendingGeometryRef.current.size, 0, 'Case 2 pendingGeometry should be cleaned up')
      assert.equal(capturedErrors.length, 1, 'Case 2 error must be re-thrown to queueMutation')
    }

    // -------------------------------------------------------------------------
    // Case 3: Rapid consecutive drags -> stale failure must NOT overwrite newer token/coords
    // -------------------------------------------------------------------------
    {
      const rect0: PdfNormalizedRect = { x: 0.1, y: 0.1, width: 0.2, height: 0.1 }
      const rect1: PdfNormalizedRect = { x: 0.2, y: 0.2, width: 0.2, height: 0.1 }
      const rect2: PdfNormalizedRect = { x: 0.3, y: 0.3, width: 0.2, height: 0.1 }
      const textAnnot0 = makeTextAnnotation(rect0)

      const firstDeferred = createDeferred<PdfMutationResult>()
      const secondDeferred = createDeferred<PdfMutationResult>()
      let callCount = 0
      upsertImpl = () => {
        callCount += 1
        return callCount === 1 ? firstDeferred.promise : secondDeferred.promise
      }
      const client: MockClient = {
        id: 'doc-3',
        updateGeometry: async () => ({
          annotations: annotationsRef.current,
          canUndo: true,
          canRedo: false,
          dirty: true,
        }),
      }

      await resetHarness([textAnnot0], client)

      // Drag 1: rect0 -> rect1 (token 1)
      await performDrag(textAnnot0, 40, 50)
      assertRectClose(annotationsRef.current[0]!.rect, rect1, 'Case 3 after drag 1')
      assert.equal(pendingGeometryRef.current.get(textAnnot0.id)?.token, 1)

      // Drag 2 immediately from rect1 -> rect2 (token 2) while Drag 1 is still pending
      const textAnnot1 = annotationsRef.current[0]!
      await performDrag(textAnnot1, 40, 50)
      assertRectClose(annotationsRef.current[0]!.rect, rect2, 'Case 3 after drag 2')
      assert.equal(pendingGeometryRef.current.get(textAnnot0.id)?.token, 2)

      // Reject Drag 1: must NOT roll back rect2 or remove token 2!
      await act(async () => {
        firstDeferred.reject(new Error('stale drag 1 failed'))
        await queuedPromises[0]
      })
      await flushMicrotasks(act)

      assertRectClose(annotationsRef.current[0]!.rect, rect2, 'Case 3 stale failure must not overwrite newer ref rect')
      assertRectClose(latestReactAnnotations[0]!.rect, rect2, 'Case 3 stale failure must not overwrite newer React rect')
      assert.equal(pendingGeometryRef.current.get(textAnnot0.id)?.token, 2, 'Case 3 stale failure must preserve newer token')
      assert.equal(capturedErrors.length, 1, 'Case 3 stale failure still propagates to queueMutation')

      // Resolve Drag 2: cleans up token 2 and keeps rect2
      await act(async () => {
        secondDeferred.resolve({
          annotations: annotationsRef.current,
          canUndo: true,
          canRedo: false,
          dirty: true,
        })
        await queuedPromises[1]
      })
      await flushMicrotasks(act)

      assertRectClose(annotationsRef.current[0]!.rect, rect2, 'Case 3 final rect remains at drag 2 position')
      assert.equal(pendingGeometryRef.current.size, 0, 'Case 3 pendingGeometry cleared after drag 2 settles')
    }

    // -------------------------------------------------------------------------
    // Case 4: Document switched before rejection -> must NOT touch new document state
    // -------------------------------------------------------------------------
    {
      const originalRect: PdfNormalizedRect = { x: 0.1, y: 0.1, width: 0.2, height: 0.1 }
      const newDocRect: PdfNormalizedRect = { x: 0.5, y: 0.5, width: 0.2, height: 0.1 }
      const textAnnot = makeTextAnnotation(originalRect)
      const upsertDeferred = createDeferred<PdfMutationResult>()
      upsertImpl = () => upsertDeferred.promise

      const clientA: MockClient = {
        id: 'doc-A',
        updateGeometry: async () => ({ annotations: [], canUndo: false, canRedo: false, dirty: false }),
      }
      const clientB: MockClient = {
        id: 'doc-B',
        updateGeometry: async () => ({ annotations: [], canUndo: false, canRedo: false, dirty: false }),
      }

      await resetHarness([textAnnot], clientA)
      await performDrag(textAnnot, 40, 50)

      // Simulate switching document while clientA's request is still in flight.
      clientRef.current = clientB
      await act(async () => {
        resetStateFn!([makeTextAnnotation(newDocRect)])
      })

      await act(async () => {
        upsertDeferred.reject(new Error('old doc failed after switch'))
        await Promise.all(queuedPromises)
      })
      await flushMicrotasks(act)

      assertRectClose(annotationsRef.current[0]!.rect, newDocRect, 'Case 4 new document ref rect must not be overwritten')
      assertRectClose(latestReactAnnotations[0]!.rect, newDocRect, 'Case 4 new document React rect must not be overwritten')
    }

    // -------------------------------------------------------------------------
    // Case 5: clientRef.current becomes null before onUp -> reverts dirty drag coords
    // -------------------------------------------------------------------------
    {
      const originalRect: PdfNormalizedRect = { x: 0.15, y: 0.25, width: 0.2, height: 0.1 }
      const textAnnot = makeTextAnnotation(originalRect)
      const client: MockClient = {
        id: 'doc-5',
        updateGeometry: async () => ({ annotations: [], canUndo: false, canRedo: false, dirty: false }),
      }

      await resetHarness([textAnnot], client)

      const targetEl = dom.window.document.createElement('div')
      await act(async () => {
        startDragFn!({
          button: 0,
          clientX: 100,
          clientY: 100,
          target: targetEl,
          currentTarget: targetEl,
          preventDefault() {},
          stopPropagation() {},
        }, textAnnot)
      })
      await act(async () => {
        dom.window.document.dispatchEvent(new dom.window.MouseEvent('pointermove', {
          bubbles: true,
          clientX: 140,
          clientY: 150,
        }))
      })

      // Drop client before pointerup (e.g. worker degraded/closed mid-drag).
      clientRef.current = null

      await act(async () => {
        dom.window.document.dispatchEvent(new dom.window.MouseEvent('pointerup', {
          bubbles: true,
          clientX: 140,
          clientY: 150,
        }))
      })
      await flushMicrotasks(act)

      assertRectClose(annotationsRef.current[0]!.rect, originalRect, 'Case 5 annotationsRef should revert when client is null on pointerup')
      assertRectClose(latestReactAnnotations[0]!.rect, originalRect, 'Case 5 React state should revert when client is null on pointerup')
    }
  } finally {
    await act(async () => {
      root.unmount()
    })
    for (const [key, desc] of saved.entries()) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
}

void run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
