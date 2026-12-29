/**
 * Regression test: PDF annotation drag/resize preview must coalesce pointermove
 * updates into requestAnimationFrame DOM writes (translate3d for moves, inline
 * percentage box for resizes), commit once on pointerup, roll back cleanly on
 * pointercancel/unmount, index annotations by page via Map, and skip mounting
 * offscreen page edit/annotation layers when isPageMounted is false.
 */
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import type {
  PdfAnnotationRecord,
  PdfMutationResult,
  PdfNormalizedRect,
  PdfOpenResult,
  PdfRotation,
  PdfTextAnnotationRecord,
  PdfWorkerRequest,
} from '../src/lightweight-office/pdf/mupdf-protocol'
import {
  normalizePdfRect,
  pdfCanonicalToViewRect,
  pdfViewToCanonicalRect,
  rotateResizeCorner,
} from '../src/lightweight-office/pdf/pdf-coordinates'

interface DragState {
  annotationId: string
  pageIndex: number
  startX: number
  startY: number
  originalCanonicalRect: PdfNormalizedRect
  originalViewRect: PdfNormalizedRect
  latestCanonicalRect?: PdfNormalizedRect
  latestClientX?: number
  latestClientY?: number
  element?: HTMLElement | null
  rafId?: number | null
  pageWidth: number
  pageHeight: number
  resizeCorner: string | null
  moved: boolean
}

type PdfUiAnnotation = PdfAnnotationRecord

function makeTextAnnotation(
  id: string,
  pageIndex: number,
  rect: PdfNormalizedRect,
  overrides: Partial<PdfTextAnnotationRecord> = {},
): PdfTextAnnotationRecord {
  return {
    id,
    type: 'text',
    pageIndex,
    rect,
    text: `Annotation ${id}`,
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
    ...overrides,
  }
}

function assertRectClose(actual: PdfNormalizedRect, expected: PdfNormalizedRect, label: string, eps = 1e-6): void {
  assert.ok(Math.abs(actual.x - expected.x) <= eps, `${label}: x ${actual.x} !== ${expected.x}`)
  assert.ok(Math.abs(actual.y - expected.y) <= eps, `${label}: y ${actual.y} !== ${expected.y}`)
  assert.ok(Math.abs(actual.width - expected.width) <= eps, `${label}: width ${actual.width} !== ${expected.width}`)
  assert.ok(Math.abs(actual.height - expected.height) <= eps, `${label}: height ${actual.height} !== ${expected.height}`)
}

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  })
  const { window } = dom
  Object.defineProperty(globalThis, 'window', { value: window, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'document', { value: window.document, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'HTMLElement', { value: window.HTMLElement, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'HTMLDivElement', { value: window.HTMLDivElement, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'Element', { value: window.Element, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'Node', { value: window.Node, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'Event', { value: window.Event, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'MouseEvent', { value: window.MouseEvent, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'PointerEvent', {
    value: window.PointerEvent ?? window.MouseEvent,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'DOMRect', {
    value: class DOMRectShim {
      x: number
      y: number
      width: number
      height: number
      top: number
      left: number
      right: number
      bottom: number
      constructor(x = 0, y = 0, width = 0, height = 0) {
        this.x = x
        this.y = y
        this.width = width
        this.height = height
        this.top = y
        this.left = x
        this.right = x + width
        this.bottom = y + height
      }
      toJSON() {
        return { x: this.x, y: this.y, width: this.width, height: this.height }
      }
    },
    configurable: true,
    writable: true,
  })
  if (!window.ResizeObserver) {
    class ResizeObserverShim {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    ;(window as unknown as Record<string, unknown>).ResizeObserver = ResizeObserverShim
    Object.defineProperty(globalThis, 'ResizeObserver', { value: ResizeObserverShim, configurable: true, writable: true })
  }
  if (!window.matchMedia) {
    window.matchMedia = (() => ({
      matches: false,
      media: '',
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return false },
    })) as unknown as typeof window.matchMedia
  }
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let nextRafId = 1
  const pendingRafs = new Map<number, FrameRequestCallback>()
  let rafScheduleCount = 0
  let rafCancelCount = 0

  const raf = (cb: FrameRequestCallback): number => {
    rafScheduleCount += 1
    const id = nextRafId++
    pendingRafs.set(id, cb)
    return id
  }
  const caf = (id: number): void => {
    if (pendingRafs.delete(id)) {
      rafCancelCount += 1
    }
  }
  window.requestAnimationFrame = raf
  window.cancelAnimationFrame = caf
  Object.defineProperty(globalThis, 'requestAnimationFrame', { value: raf, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: caf, configurable: true, writable: true })

  const flushRaf = () => {
    const callbacks = [...pendingRafs.entries()]
    pendingRafs.clear()
    for (const [, cb] of callbacks) {
      cb(performance.now())
    }
  }

  return {
    dom,
    window,
    flushRaf,
    pendingRafCount: () => pendingRafs.size,
    getRafScheduleCount: () => rafScheduleCount,
    getRafCancelCount: () => rafCancelCount,
    resetRafCounters: () => {
      pendingRafs.clear()
      rafScheduleCount = 0
      rafCancelCount = 0
    },
  }
}

function createPointerEvent(type: string, clientX: number, clientY: number): PointerEvent {
  const EventCtor = globalThis.PointerEvent ?? globalThis.MouseEvent
  const evt = new EventCtor(type, {
    bubbles: true,
    cancelable: true,
    clientX,
    clientY,
    button: 0,
  })
  return evt as PointerEvent
}

async function main() {
  const env = setupDom()
  const React = await import('react')
  const { act } = React
  const { createRoot } = await import('react-dom/client')
  const dragModulePath = '../src/lightweight-office/editors/use-pdf-annotation-drag'
  const viewerModulePath = '../src/lightweight-office/editors/PdfViewer'
  const { usePdfAnnotationDrag, computeDragCanonicalRect } = await import(dragModulePath)
  const { groupPdfAnnotationsByPage, PdfViewer } = await import(viewerModulePath)

  // ---------------------------------------------------------------------------
  // 1. Test 240 pointermoves -> 0 mid-drag setAnnotations, 1 commit on pointerup
  // ---------------------------------------------------------------------------
  {
    env.resetRafCounters()
    const annot = makeTextAnnotation('a1', 0, { x: 0.1, y: 0.2, width: 0.25, height: 0.1 })
    const scrollEl = document.createElement('div')
    const pageEl = document.createElement('div')
    pageEl.setAttribute('data-page-num', '1')
    pageEl.getBoundingClientRect = () => new DOMRect(0, 0, 800, 1000)
    const annotEl = document.createElement('div')
    annotEl.setAttribute('data-annot-id', annot.id)
    annotEl.style.left = `${annot.rect.x * 100}%`
    annotEl.style.top = `${annot.rect.y * 100}%`
    annotEl.style.width = `${annot.rect.width * 100}%`
    annotEl.style.height = `${annot.rect.height * 100}%`
    pageEl.appendChild(annotEl)
    scrollEl.appendChild(pageEl)
    document.body.appendChild(scrollEl)

    const dragStateRef: React.MutableRefObject<DragState | null> = { current: null }
    const rotationRef: React.MutableRefObject<PdfRotation> = { current: 0 }
    const annotationsRef: React.MutableRefObject<PdfUiAnnotation[]> = { current: [annot] }
    const dragDetachRef: React.MutableRefObject<(() => void) | null> = { current: null }
    const currentToolRef = { current: 'select' as const }
    const bodyDraftsRef = { current: new Map<string, unknown>() }
    const pendingGeometryRef = { current: new Map<string, { token: number; rect: PdfNormalizedRect }>() }
    const pendingGeometrySeqRef = { current: 0 }
    const fakeClient = { updateGeometry: async () => ({ annotations: [], canUndo: true, canRedo: false, dirty: true }) }
    const clientRef = { current: fakeClient as never }

    let setAnnotationsCalls = 0
    let renderCount = 0
    let queueMutationCalls = 0
    let upsertTextCalls = 0
    let enterEditCalls = 0
    let startDragFn: ((e: React.PointerEvent<HTMLDivElement>, a: PdfUiAnnotation) => void) | null = null

    function Harness() {
      renderCount += 1
      const [, setLocalAnnotations] = React.useState<PdfUiAnnotation[]>([annot])
      const setAnnotations: React.Dispatch<React.SetStateAction<PdfUiAnnotation[]>> = React.useCallback((next) => {
        setAnnotationsCalls += 1
        setLocalAnnotations(next)
      }, [])
      startDragFn = usePdfAnnotationDrag({
        editMode: true,
        bodyDraftsRef,
        selectAnnotation: () => {},
        enterTextAnnotationEdit: () => { enterEditCalls += 1 },
        scrollRef: { current: scrollEl },
        dragStateRef,
        rotationRef,
        annotationsRef,
        setAnnotations,
        dragDetachRef,
        currentToolRef,
        clientRef,
        pendingGeometryRef,
        pendingGeometrySeqRef,
        queueMutation: (_client: unknown, op: () => Promise<unknown>) => {
          queueMutationCalls += 1
          void op()
        },
        upsertText: async () => {
          upsertTextCalls += 1
          return { annotations: annotationsRef.current, canUndo: true, canRedo: false, dirty: true }
        },
      })
      return null
    }

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(React.createElement(Harness))
    })
    assert.equal(renderCount, 1)
    const startDrag = startDragFn as ((e: React.PointerEvent<HTMLDivElement>, a: PdfUiAnnotation) => void) | null
    assert.ok(startDrag)

    const syntheticDown = {
      button: 0,
      clientX: 100,
      clientY: 200,
      target: annotEl,
      currentTarget: annotEl,
      preventDefault() {},
      stopPropagation() {},
    } as unknown as React.PointerEvent<HTMLDivElement>

    startDrag(syntheticDown, annot)
    assert.ok(dragStateRef.current, 'dragStateRef should be populated on pointerdown')
    assert.equal(dragStateRef.current!.element, annotEl, 'active [data-annot-id] element should be captured')

    // Dispatch 240 pointermove events across 16 frames (15 moves per frame)
    const totalMoves = 240
    const movesPerFrame = 15
    for (let i = 1; i <= totalMoves; i += 1) {
      document.dispatchEvent(createPointerEvent('pointermove', 100 + i, 200 + i * 0.5))
      if (i % movesPerFrame === 0) {
        assert.equal(env.pendingRafCount(), 1, 'at most one rAF callback should be scheduled per frame')
        env.flushRaf()
      }
    }

    assert.equal(setAnnotationsCalls, 0, '240 pointermove events must trigger 0 mid-drag setAnnotations calls')
    assert.equal(renderCount, 1, '240 pointermove events must trigger 0 mid-drag React renders')
    assert.equal(env.getRafScheduleCount(), totalMoves / movesPerFrame, 'rAF should coalesce moves to 1 per frame')
    assert.equal(annotEl.style.willChange, 'transform')
    const moveMatch = /^translate3d\(([-\d.e]+)px,\s*([-\d.e]+)px,\s*0(?:px)?\)$/.exec(annotEl.style.transform)
    assert.ok(moveMatch, `expected translate3d transform, got: ${annotEl.style.transform}`)
    assert.ok(Math.abs(Number(moveMatch[1]) - 240) < 1e-6, `tx=${moveMatch[1]} expected 240`)
    assert.ok(Math.abs(Number(moveMatch[2]) - 120) < 1e-6, `ty=${moveMatch[2]} expected 120`)

    await act(async () => {
      document.dispatchEvent(createPointerEvent('pointerup', 340, 320))
    })

    assert.equal(setAnnotationsCalls, 1, 'pointerup must commit exactly once')
    assert.equal(renderCount, 2, 'only 1 React render should occur on pointerup')
    assert.equal(queueMutationCalls, 1, 'queueMutation must be called once on pointerup')
    assert.equal(upsertTextCalls, 1, 'upsertText must be called once on pointerup')
    assert.equal(enterEditCalls, 0, 'dragged annotation must not enter text edit mode')
    assert.equal(annotEl.style.transform, '', 'temporary transform must be cleared on pointerup')
    assert.equal(annotEl.style.willChange, '', 'temporary willChange must be cleared on pointerup')
    assert.equal(dragStateRef.current, null)

    const expectedFinal = normalizePdfRect({
      x: 0.1 + 240 / 800,
      y: 0.2 + 120 / 1000,
      width: 0.25,
      height: 0.1,
    })
    assertRectClose(annotationsRef.current[0]!.rect, expectedFinal, 'final committed rect after 240 moves')

    await act(async () => {
      root.unmount()
    })
    scrollEl.remove()
    host.remove()
  }

  // ---------------------------------------------------------------------------
  // 2. Move & resize geometry accuracy across 0, 90, 180, 270 degree rotations
  //    + pointerup before pending rAF fires + minimum 20px clamp
  // ---------------------------------------------------------------------------
  {
    const rotations: PdfRotation[] = [0, 90, 180, 270]
    for (const rotation of rotations) {
      env.resetRafCounters()
      const baseRect: PdfNormalizedRect = { x: 0.2, y: 0.25, width: 0.3, height: 0.2 }
      const annot = makeTextAnnotation(`rot-${rotation}`, 0, baseRect)
      const pageWidth = rotation === 90 || rotation === 270 ? 600 : 800
      const pageHeight = rotation === 90 || rotation === 270 ? 800 : 600
      const swapped = rotation === 90 || rotation === 270
      const canonicalWidth = swapped ? pageHeight : pageWidth
      const canonicalHeight = swapped ? pageWidth : pageHeight

      const scrollEl = document.createElement('div')
      const pageEl = document.createElement('div')
      pageEl.setAttribute('data-page-num', '1')
      pageEl.getBoundingClientRect = () => new DOMRect(0, 0, pageWidth, pageHeight)
      const annotEl = document.createElement('div')
      annotEl.setAttribute('data-annot-id', annot.id)
      const handleEl = document.createElement('div')
      handleEl.className = 'pdf-annot-resize-handle'
      handleEl.dataset.corner = 'se'
      annotEl.appendChild(handleEl)
      pageEl.appendChild(annotEl)
      scrollEl.appendChild(pageEl)
      document.body.appendChild(scrollEl)

      const dragStateRef: React.MutableRefObject<DragState | null> = { current: null }
      const rotationRef: React.MutableRefObject<PdfRotation> = { current: rotation }
      const annotationsRef: React.MutableRefObject<PdfUiAnnotation[]> = { current: [annot] }
      const dragDetachRef: React.MutableRefObject<(() => void) | null> = { current: null }
      const currentToolRef = { current: 'select' as const }
      const bodyDraftsRef = { current: new Map<string, unknown>() }
      const pendingGeometryRef = { current: new Map<string, { token: number; rect: PdfNormalizedRect }>() }
      const pendingGeometrySeqRef = { current: 0 }
      const fakeClient = { updateGeometry: async () => ({ annotations: [], canUndo: true, canRedo: false, dirty: true }) }
      const clientRef = { current: fakeClient as never }

      let setAnnotationsCalls = 0
      let startDragFn: ((e: React.PointerEvent<HTMLDivElement>, a: PdfUiAnnotation) => void) | null = null

      function RotHarness() {
        startDragFn = usePdfAnnotationDrag({
          editMode: true,
          bodyDraftsRef,
          selectAnnotation: () => {},
          enterTextAnnotationEdit: () => {},
          scrollRef: { current: scrollEl },
          dragStateRef,
          rotationRef,
          annotationsRef,
          setAnnotations: () => { setAnnotationsCalls += 1 },
          dragDetachRef,
          currentToolRef,
          clientRef,
          pendingGeometryRef,
          pendingGeometrySeqRef,
          queueMutation: (_c: unknown, op: () => Promise<unknown>) => { void op() },
          upsertText: async () => ({ annotations: annotationsRef.current, canUndo: true, canRedo: false, dirty: true }),
        })
        return null
      }

      const host = document.createElement('div')
      document.body.appendChild(host)
      const root = createRoot(host)
      await act(async () => {
        root.render(React.createElement(RotHarness))
      })

      // 2a. Move under rotation
      startDragFn!({
        button: 0,
        clientX: 100,
        clientY: 100,
        target: annotEl,
        currentTarget: annotEl,
        preventDefault() {},
        stopPropagation() {},
      } as unknown as React.PointerEvent<HTMLDivElement>, annot)

      document.dispatchEvent(createPointerEvent('pointermove', 160, 140))
      env.flushRaf()

      const expectedMoveView = normalizePdfRect({
        ...pdfCanonicalToViewRect(baseRect, rotation),
        x: pdfCanonicalToViewRect(baseRect, rotation).x + 60 / pageWidth,
        y: pdfCanonicalToViewRect(baseRect, rotation).y + 40 / pageHeight,
      })
      const expectedMoveCanonical = pdfViewToCanonicalRect(expectedMoveView, rotation)
      const expectedTx = (expectedMoveCanonical.x - baseRect.x) * canonicalWidth
      const expectedTy = (expectedMoveCanonical.y - baseRect.y) * canonicalHeight
      assert.equal(annotEl.style.transform, `translate3d(${expectedTx}px, ${expectedTy}px, 0)`)

      // Dispatch one more pointermove WITHOUT flushing rAF, then pointerup immediately
      document.dispatchEvent(createPointerEvent('pointermove', 180, 150))
      assert.equal(env.pendingRafCount(), 1)
      document.dispatchEvent(createPointerEvent('pointerup', 180, 150))
      assert.equal(env.pendingRafCount(), 0, 'pending rAF must be cancelled on pointerup')
      assert.equal(setAnnotationsCalls, 1)

      const expectedFinalMoveView = normalizePdfRect({
        ...pdfCanonicalToViewRect(baseRect, rotation),
        x: pdfCanonicalToViewRect(baseRect, rotation).x + 80 / pageWidth,
        y: pdfCanonicalToViewRect(baseRect, rotation).y + 50 / pageHeight,
      })
      assertRectClose(
        annotationsRef.current[0]!.rect,
        pdfViewToCanonicalRect(expectedFinalMoveView, rotation),
        `move commit rotation=${rotation}`,
      )

      // 2b. Resize 'se' handle under rotation (including minimum 20px bound check)
      const currentAnnot = annotationsRef.current[0]!
      const resizeStartRect = { ...currentAnnot.rect }
      startDragFn!({
        button: 0,
        clientX: 200,
        clientY: 200,
        target: handleEl,
        currentTarget: annotEl,
        preventDefault() {},
        stopPropagation() {},
      } as unknown as React.PointerEvent<HTMLDivElement>, currentAnnot)

      // Shrink aggressively to test 20px minimum bound
      document.dispatchEvent(createPointerEvent('pointermove', -500, -500))
      env.flushRaf()
      const expectedMin = computeDragCanonicalRect(
        {
          startX: 200,
          startY: 200,
          originalViewRect: pdfCanonicalToViewRect(resizeStartRect, rotation),
          pageWidth,
          pageHeight,
          resizeCorner: rotateResizeCorner('se', rotation),
        },
        -500,
        -500,
        rotation,
      ).canonical

      assert.equal(annotEl.style.left, `${expectedMin.x * 100}%`)
      assert.equal(annotEl.style.top, `${expectedMin.y * 100}%`)
      assert.equal(annotEl.style.width, `${expectedMin.width * 100}%`)
      assert.equal(annotEl.style.height, `${expectedMin.height * 100}%`)
      assert.equal(annotEl.style.transform, '', 'resize preview must not set translate3d')

      // Check 20px minimum dimension in view space
      const minView = pdfCanonicalToViewRect(expectedMin, rotation)
      assert.ok(minView.width * pageWidth >= 20 - 1e-6, `minWidth >= 20px for rotation=${rotation}`)
      assert.ok(minView.height * pageHeight >= 20 - 1e-6, `minHeight >= 20px for rotation=${rotation}`)

      // Expand to a valid size and commit
      document.dispatchEvent(createPointerEvent('pointermove', 240, 230))
      env.flushRaf()
      document.dispatchEvent(createPointerEvent('pointerup', 240, 230))
      assert.equal(setAnnotationsCalls, 2)
      const expectedResize = computeDragCanonicalRect(
        {
          startX: 200,
          startY: 200,
          originalViewRect: pdfCanonicalToViewRect(resizeStartRect, rotation),
          pageWidth,
          pageHeight,
          resizeCorner: rotateResizeCorner('se', rotation),
        },
        240,
        230,
        rotation,
      ).canonical
      assertRectClose(annotationsRef.current[0]!.rect, expectedResize, `resize commit rotation=${rotation}`)

      await act(async () => {
        root.unmount()
      })
      scrollEl.remove()
      host.remove()
    }
  }

  // ---------------------------------------------------------------------------
  // 3. Click below threshold enters text edit; pointercancel & unmount rollback
  // ---------------------------------------------------------------------------
  {
    env.resetRafCounters()
    const baseRect: PdfNormalizedRect = { x: 0.15, y: 0.25, width: 0.3, height: 0.15 }
    const annot = makeTextAnnotation('cancel-test', 0, baseRect, { baseline: 0.8 })
    const scrollEl = document.createElement('div')
    const pageEl = document.createElement('div')
    pageEl.setAttribute('data-page-num', '1')
    pageEl.getBoundingClientRect = () => new DOMRect(0, 0, 800, 1000)
    const annotEl = document.createElement('div')
    annotEl.setAttribute('data-annot-id', annot.id)
    annotEl.style.left = `${baseRect.x * 100}%`
    annotEl.style.top = `${baseRect.y * 100}%`
    annotEl.style.width = `${baseRect.width * 100}%`
    annotEl.style.height = `${baseRect.height * 100}%`
    const handleEl = document.createElement('div')
    handleEl.className = 'pdf-annot-resize-handle'
    handleEl.dataset.corner = 'se'
    annotEl.appendChild(handleEl)
    pageEl.appendChild(annotEl)
    scrollEl.appendChild(pageEl)
    document.body.appendChild(scrollEl)

    const dragStateRef: React.MutableRefObject<DragState | null> = { current: null }
    const rotationRef: React.MutableRefObject<PdfRotation> = { current: 0 }
    const annotationsRef: React.MutableRefObject<PdfUiAnnotation[]> = { current: [annot] }
    const dragDetachRef: React.MutableRefObject<(() => void) | null> = { current: null }
    const currentToolRef = { current: 'select' as const }
    const bodyDraftsRef = { current: new Map<string, unknown>() }
    const pendingGeometryRef = { current: new Map<string, { token: number; rect: PdfNormalizedRect }>() }
    const pendingGeometrySeqRef = { current: 0 }
    const fakeClient = { updateGeometry: async () => ({ annotations: [], canUndo: true, canRedo: false, dirty: true }) }
    const clientRef = { current: fakeClient as never }

    let setAnnotationsCalls = 0
    let queueMutationCalls = 0
    const enterEditArgs: Array<[string, boolean, number | undefined, number | undefined]> = []
    let startDragFn: ((e: React.PointerEvent<HTMLDivElement>, a: PdfUiAnnotation) => void) | null = null

    function CancelHarness() {
      startDragFn = usePdfAnnotationDrag({
        editMode: true,
        bodyDraftsRef,
        selectAnnotation: () => {},
        enterTextAnnotationEdit: (id: string, selectAll: boolean, x?: number, y?: number) => {
          enterEditArgs.push([id, selectAll, x, y])
        },
        scrollRef: { current: scrollEl },
        dragStateRef,
        rotationRef,
        annotationsRef,
        setAnnotations: () => { setAnnotationsCalls += 1 },
        dragDetachRef,
        currentToolRef,
        clientRef,
        pendingGeometryRef,
        pendingGeometrySeqRef,
        queueMutation: () => { queueMutationCalls += 1 },
        upsertText: async () => ({ annotations: annotationsRef.current, canUndo: true, canRedo: false, dirty: true }),
      })
      return null
    }

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(React.createElement(CancelHarness))
    })

    // 3a. Sub-threshold click -> enter text edit, 0 state commits
    startDragFn!({
      button: 0,
      clientX: 150,
      clientY: 260,
      target: annotEl,
      currentTarget: annotEl,
      preventDefault() {},
      stopPropagation() {},
    } as unknown as React.PointerEvent<HTMLDivElement>, annot)
    document.dispatchEvent(createPointerEvent('pointermove', 150.2, 260.2))
    env.flushRaf()
    assert.equal(annotEl.style.transform, '', 'sub-threshold jitter must not apply transform')
    document.dispatchEvent(createPointerEvent('pointerup', 150.2, 260.2))
    assert.equal(setAnnotationsCalls, 0)
    assert.equal(queueMutationCalls, 0)
    assert.deepEqual(enterEditArgs, [['cancel-test', false, 150, 260]])

    // 3b. Move drag + pointercancel -> cancels pending rAF and clears transform/willChange
    startDragFn!({
      button: 0,
      clientX: 150,
      clientY: 260,
      target: annotEl,
      currentTarget: annotEl,
      preventDefault() {},
      stopPropagation() {},
    } as unknown as React.PointerEvent<HTMLDivElement>, annot)
    document.dispatchEvent(createPointerEvent('pointermove', 250, 360))
    env.flushRaf()
    assert.notEqual(annotEl.style.transform, '')
    assert.equal(annotEl.style.willChange, 'transform')
    // Queue another pending rAF then cancel
    document.dispatchEvent(createPointerEvent('pointermove', 280, 390))
    assert.equal(env.pendingRafCount(), 1)
    const cancelsBefore = env.getRafCancelCount()
    document.dispatchEvent(createPointerEvent('pointercancel', 280, 390))
    assert.equal(env.pendingRafCount(), 0)
    assert.equal(env.getRafCancelCount(), cancelsBefore + 1)
    assert.equal(annotEl.style.transform, '')
    assert.equal(annotEl.style.willChange, '')
    assert.equal(dragStateRef.current, null)
    assert.equal(setAnnotationsCalls, 0)
    assert.equal(queueMutationCalls, 0)

    // 3c. Resize drag + unmount (dragDetachRef) -> cancels pending rAF and restores original rect
    startDragFn!({
      button: 0,
      clientX: 300,
      clientY: 300,
      target: handleEl,
      currentTarget: annotEl,
      preventDefault() {},
      stopPropagation() {},
    } as unknown as React.PointerEvent<HTMLDivElement>, annot)
    document.dispatchEvent(createPointerEvent('pointermove', 380, 360))
    env.flushRaf()
    assert.notEqual(annotEl.style.width, `${baseRect.width * 100}%`)
    document.dispatchEvent(createPointerEvent('pointermove', 400, 380))
    assert.equal(env.pendingRafCount(), 1)
    const cancelsBeforeDetach = env.getRafCancelCount()
    dragDetachRef.current?.()
    assert.equal(env.pendingRafCount(), 0)
    assert.equal(env.getRafCancelCount(), cancelsBeforeDetach + 1)
    assert.equal(annotEl.style.left, `${baseRect.x * 100}%`)
    assert.equal(annotEl.style.top, `${baseRect.y * 100}%`)
    assert.equal(annotEl.style.width, `${baseRect.width * 100}%`)
    assert.equal(annotEl.style.height, `${baseRect.height * 100}%`)
    assert.equal(annotEl.style.transform, '')
    assert.equal(annotEl.style.willChange, '')
    assert.equal(dragStateRef.current, null)
    assert.equal(setAnnotationsCalls, 0)
    assert.equal(queueMutationCalls, 0)

    await act(async () => {
      root.unmount()
    })
    scrollEl.remove()
    host.remove()
  }

  // ---------------------------------------------------------------------------
  // 4. groupPdfAnnotationsByPage + PdfViewer offscreen edit/annotation gating
  // ---------------------------------------------------------------------------
  {
    const sampleAnnotations: PdfAnnotationRecord[] = []
    for (let i = 0; i < 30; i += 1) {
      sampleAnnotations.push(
        makeTextAnnotation(`ann-${i}`, (i * 3) % 100, { x: 0.1, y: 0.1, width: 0.2, height: 0.05 }),
      )
    }
    const grouped = groupPdfAnnotationsByPage(sampleAnnotations)
    assert.equal(grouped.size, 30)
    assert.equal(grouped.get(0)?.length, 1)
    assert.equal(grouped.get(1), undefined)
    assert.equal(grouped.get(87)?.[0]?.id, 'ann-29')
  }

  {
    // Mount real PdfViewer with 20 pages and annotations on page 0 (mounted) and page 15 (offscreen)
    const page0Annot = makeTextAnnotation('p0-annot', 0, { x: 0.1, y: 0.1, width: 0.3, height: 0.1 })
    const page15Annot = makeTextAnnotation('p15-annot', 15, { x: 0.1, y: 0.1, width: 0.3, height: 0.1 })
    const initialList: PdfAnnotationRecord[] = [page0Annot, page15Annot]

    class MockPdfWorker extends env.window.EventTarget {
      readonly requests: PdfWorkerRequest[] = []
      private records: PdfAnnotationRecord[] = structuredClone(initialList)

      postMessage(request: PdfWorkerRequest): void {
        const req = structuredClone(request)
        this.requests.push(req)
        queueMicrotask(() => {
          let result: unknown
          switch (req.type) {
            case 'open': {
              const pages = Array.from({ length: 20 }, (_, index) => ({
                index,
                width: 600,
                height: 800,
              }))
              const opened: PdfOpenResult = {
                annotations: structuredClone(this.records),
                canUndo: false,
                canRedo: false,
                dirty: false,
                encrypted: false,
                hasSignatures: false,
                canAnnotate: true,
                canEdit: true,
                canAssemble: true,
                canPrint: true,
                canCopy: true,
                needsPassword: false,
                pages,
              }
              result = opened
              break
            }
            case 'render': {
              const w = Math.max(1, Math.round(req.targetWidth))
              const h = Math.max(1, Math.round(w * 4 / 3))
              result = {
                pageIndex: req.pageIndex,
                width: w,
                height: h,
                rgba: new ArrayBuffer(w * h * 4),
              }
              break
            }
            case 'loadTextLayer':
              result = { pageIndex: req.pageIndex, lines: [], paragraphs: [], images: [] }
              break
            case 'loadOutline':
            case 'loadPageLinks':
              result = []
              break
            case 'upsertText': {
              const idx = this.records.findIndex((r) => r.id === req.annotation.id)
              if (idx >= 0) this.records[idx] = structuredClone(req.annotation)
              else this.records.push(structuredClone(req.annotation))
              const mut: PdfMutationResult = {
                annotations: structuredClone(this.records),
                canUndo: true,
                canRedo: false,
                dirty: true,
              }
              result = mut
              break
            }
            default:
              result = {
                annotations: structuredClone(this.records),
                canUndo: false,
                canRedo: false,
                dirty: false,
              }
          }
          this.dispatchEvent(new env.window.MessageEvent('message', {
            data: { requestId: req.requestId, documentId: req.documentId, ok: true, result },
          }))
        })
      }

      terminate(): void {}
    }

    const { desktopApi } = await import('../src/platform/desktop')
    const { configureTauriBindings } = await import('../src/platform/transport')
    const pdfBytes = new TextEncoder().encode('%PDF-1.7\nminimal mock')
    configureTauriBindings({
      invoke: async <T,>(command: string): Promise<T> => {
        if (command === 'documents_read_file') return pdfBytes as T
        if (command === 'files_stat') {
          return {
            exists: true,
            size: pdfBytes.byteLength,
            modifiedAt: 1_700_000_000_000,
            createdAt: 1_700_000_000_000,
            extension: 'pdf',
          } as T
        }
        if (command === 'documents_list_fonts') return [] as T
        return null as T
      },
    })
    desktopApi.files.registerGrant({ path: '/tmp/test-20-pages.pdf', grantId: 'mock-drag-raf-grant' })

    const originalWorker = (globalThis as Record<string, unknown>).Worker
    let activeWorker: MockPdfWorker | null = null
    ;(globalThis as Record<string, unknown>).Worker = class extends MockPdfWorker {
      constructor() {
        super()
        activeWorker = this
      }
    }

    const origGetBCR = env.window.HTMLElement.prototype.getBoundingClientRect
    env.window.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const pageNumAttr = this.getAttribute('data-page-num')
      if (pageNumAttr) {
        const idx = Number(pageNumAttr) - 1
        return new DOMRect(0, idx * 900, 600, 800)
      }
      if (this.hasAttribute('data-pdf-pages-list')) {
        return new DOMRect(0, 0, 600, 20 * 900)
      }
      return origGetBCR.call(this)
    }
    const origClientHeight = Object.getOwnPropertyDescriptor(env.window.HTMLElement.prototype, 'clientHeight')
    Object.defineProperty(env.window.HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get() {
        return 800
      },
    })

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(React.createElement(PdfViewer, {
          filePath: '/tmp/test-20-pages.pdf',
          onDirty: () => {},
          onSaveSuccess: () => {},
          onReady: () => {},
          onRegisterSave: () => {},
        }))
      })
      // Allow worker open microtasks and page visibility effects to settle
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 10))
          env.flushRaf()
        })
      }

      // Page 0 is mounted -> edit layer and annotation must be present
      assert.ok(host.querySelector('[data-edit-page="0"]'), 'mounted page 0 should render edit layer')
      assert.ok(host.querySelector('[data-annot-id="p0-annot"]'), 'mounted page 0 should render its annotation')

      // Page 15 is offscreen -> placeholder rendered, edit layer and annotation must NOT be mounted
      assert.ok(
        host.querySelector('[data-pdf-page-placeholder="16"]'),
        'offscreen page 15 should render placeholder',
      )
      assert.equal(
        host.querySelector('[data-edit-page="15"]'),
        null,
        'offscreen page 15 must skip mounting edit layer',
      )
      assert.equal(
        host.querySelector('[data-annot-id="p15-annot"]'),
        null,
        'offscreen page 15 must skip mounting annotation DOM nodes',
      )
      assert.ok(activeWorker, 'MockPdfWorker should have been instantiated')
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
      env.window.HTMLElement.prototype.getBoundingClientRect = origGetBCR
      if (origClientHeight) {
        Object.defineProperty(env.window.HTMLElement.prototype, 'clientHeight', origClientHeight)
      }
      ;(globalThis as Record<string, unknown>).Worker = originalWorker
    }
  }

  console.log('test-pdf-annotation-drag-raf: all assertions passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
