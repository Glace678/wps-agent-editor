import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import React, { useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'

const require = createRequire(import.meta.url)
const { DocumentZoom } = require('../src/components/layout/modules/DocumentZoom.tsx')
const {
  DEFAULT_PDF_FIT_MODE,
  DEFAULT_PDF_LAYOUT,
  DEFAULT_PDF_ZOOM,
  PdfViewStateCache,
  createDefaultPdfViewState,
} = require('../src/lightweight-office/editors/pdf-view-state-cache.ts')
const { usePdfViewport } = require('../src/lightweight-office/editors/use-pdf-viewport.ts')
const { PdfPageOrganizer } = require('../src/lightweight-office/editors/PdfPageOrganizer.tsx')

const { act, createElement } = React
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function installDomGlobals() {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
    url: 'http://localhost/',
  })
  const resizeListeners = new Set()
  class FakeResizeObserver {
    constructor(callback) {
      this.callback = callback
    }
    observe() {
      resizeListeners.add(this.callback)
    }
    disconnect() {
      resizeListeners.delete(this.callback)
    }
  }
  const keys = [
    'window',
    'document',
    'Element',
    'HTMLElement',
    'Node',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'WheelEvent',
    'localStorage',
    'ResizeObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ]
  const previous = new Map(
    keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  )
  const overrides = {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    WheelEvent: dom.window.WheelEvent,
    localStorage: dom.window.localStorage,
    ResizeObserver: FakeResizeObserver,
    requestAnimationFrame: (cb) => setTimeout(() => cb(performance.now()), 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  if (typeof dom.window.HTMLElement.prototype.scrollIntoView !== 'function') {
    dom.window.HTMLElement.prototype.scrollIntoView = () => {}
  }
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  return {
    dom,
    triggerResize() {
      for (const cb of resizeListeners) cb()
    },
    cleanup() {
      for (const [key, desc] of previous) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else Reflect.deleteProperty(globalThis, key)
      }
      dom.window.close()
    },
  }
}

function testOrganizerCacheIsolationAndLegacyDefault() {
  const defaults = createDefaultPdfViewState()
  assert.equal(defaults.organizerOpen, false, 'default view state must have organizerOpen=false')

  const cache = new PdfViewStateCache(8)
  // Older snapshot shape without organizerOpen must sanitize to false.
  cache.set('/docs/legacy.pdf', {
    currentPage: 3,
    scrollTop: 420,
    scrollLeft: 10,
    rotation: 0,
    layout: DEFAULT_PDF_LAYOUT,
    fitMode: 'width',
    zoom: DEFAULT_PDF_ZOOM,
  })
  const legacy = cache.get('/docs/legacy.pdf')
  assert.ok(legacy)
  assert.equal(legacy.organizerOpen, false, 'legacy snapshot without organizerOpen must default to false')

  cache.set('/docs/tab-a.pdf', {
    ...createDefaultPdfViewState(),
    currentPage: 4,
    scrollTop: 1280,
    fitMode: 'page',
    organizerOpen: true,
  })
  cache.set('/docs/tab-b.pdf', {
    ...createDefaultPdfViewState(),
    currentPage: 1,
    scrollTop: 0,
    fitMode: DEFAULT_PDF_FIT_MODE,
    organizerOpen: false,
  })

  assert.equal(cache.get('/docs/tab-a.pdf')?.organizerOpen, true)
  assert.equal(cache.get('/docs/tab-b.pdf')?.organizerOpen, false)
  assert.equal(cache.get('/docs/tab-c.pdf'), undefined)
}

async function testFitModeScrollRestoreForMode(fitMode) {
  const env = installDomGlobals()
  const host = document.getElementById('app')
  const rootHandle = createRoot(host)

  let clientWidth = 1280
  let clientHeight = 720
  let api = null
  let setState = null
  let scrollEl = null
  let prevWidthRef = null

  function PdfRestoreHarness() {
    const scrollRef = useRef(null)
    const [filePath, setFilePath] = useState('/docs/fit-tab.pdf')
    const [loading, setLoading] = useState(true)
    const [pages, setPages] = useState([])
    const [currentPage, setCurrentPage] = useState(1)
    const [organizerOpen, setOrganizerOpen] = useState(true)
    const currentPageRef = useRef(currentPage)
    currentPageRef.current = currentPage
    const previousDisplayWidthRef = useRef(0)
    const scrollRestoredInCommitRef = useRef(false)
    const pendingScrollRestoreRef = useRef(null)

    const viewport = usePdfViewport({
      scrollRef,
      pages,
      currentPage,
      currentPageRef,
      setCurrentPage,
      rotation: 0,
      initialViewport: { zoom: 1, layout: 'single', fitMode },
    })

    // Scroll-restore layout effect (mirrors PdfViewer.tsx)
    useLayoutEffect(() => {
      const pending = pendingScrollRestoreRef.current
      const scroller = scrollRef.current
      if (!pending || !scroller || loading || pages.length === 0) return
      pendingScrollRestoreRef.current = null
      scrollRestoredInCommitRef.current = true
      scroller.scrollTop = pending.scrollTop
      scroller.scrollLeft = pending.scrollLeft
    }, [filePath, loading, pages.length])

    // Guarded zoom-centering layout effect (mirrors PdfViewer.tsx)
    useLayoutEffect(() => {
      const element = scrollRef.current
      if (!element || pages.length === 0) return
      const previous = previousDisplayWidthRef.current
      previousDisplayWidthRef.current = viewport.displayWidth
      const skipRescale = Boolean(pendingScrollRestoreRef.current) || scrollRestoredInCommitRef.current
      scrollRestoredInCommitRef.current = false
      if (skipRescale || previous <= 0 || previous === viewport.displayWidth) return
      const ratio = viewport.displayWidth / previous
      const centerY = element.scrollTop + element.clientHeight / 2
      element.scrollTop = centerY * ratio - element.clientHeight / 2
      const centerX = element.scrollLeft + element.clientWidth / 2
      element.scrollLeft = centerX * ratio - element.clientWidth / 2
    }, [viewport.displayWidth, pages.length, loading])

    api = viewport
    prevWidthRef = previousDisplayWidthRef
    setState = {
      setFilePath,
      setLoading,
      setPages,
      setOrganizerOpen,
      getOrganizerOpen: () => organizerOpen,
      resetTab(nextPath, nextViewport) {
        previousDisplayWidthRef.current = 0
        scrollRestoredInCommitRef.current = false
        pendingScrollRestoreRef.current = null
        setOrganizerOpen(false)
        setPages([])
        setLoading(true)
        setFilePath(nextPath)
        viewport.restoreViewport(nextViewport)
      },
      readyTab(nextPages, savedView) {
        if (savedView) {
          viewport.restoreViewport(savedView)
          setOrganizerOpen(Boolean(savedView.organizerOpen))
          pendingScrollRestoreRef.current = {
            filePath,
            scrollTop: savedView.scrollTop,
            scrollLeft: savedView.scrollLeft,
          }
        }
        setPages(nextPages)
        setLoading(false)
      },
    }

    return createElement('div', {
      ref(node) {
        scrollRef.current = node
        scrollEl = node
        if (node) {
          Object.defineProperty(node, 'clientWidth', { configurable: true, get: () => clientWidth })
          Object.defineProperty(node, 'clientHeight', { configurable: true, get: () => clientHeight })
        }
      },
      'data-fit': viewport.fitMode,
      'data-width': String(viewport.displayWidth),
      'data-organizer': String(organizerOpen),
    })
  }

  try {
    await act(async () => {
      rootHandle.render(createElement(DocumentZoom, null, createElement(PdfRestoreHarness)))
    })

    // While loading with pages=[], previousDisplayWidthRef must stay 0 even across resizes.
    assert.equal(prevWidthRef.current, 0, `${fitMode}: previousDisplayWidthRef must remain 0 while pages is empty`)
    const unfittedWidth = api.displayWidth

    clientWidth = 1400
    await act(async () => {
      env.triggerResize()
    })
    assert.equal(prevWidthRef.current, 0, `${fitMode}: resize while loading must not seed previousDisplayWidthRef`)

    // Restore tab with saved fitMode + exact scrollTop/scrollLeft.
    const savedScrollTop = 1840
    const savedScrollLeft = 36
    await act(async () => {
      setState.readyTab(
        [
          { index: 0, width: 612, height: 792 },
          { index: 1, width: 612, height: 792 },
        ],
        {
          currentPage: 2,
          scrollTop: savedScrollTop,
          scrollLeft: savedScrollLeft,
          rotation: 0,
          layout: 'single',
          fitMode,
          zoom: 1,
          organizerOpen: true,
        },
      )
    })

    const fittedWidth = api.displayWidth
    assert.notEqual(
      fittedWidth,
      unfittedWidth,
      `${fitMode}: test setup must produce distinct fitted (${fittedWidth}) vs unfitted (${unfittedWidth}) width`,
    )
    assert.equal(
      scrollEl.scrollTop,
      savedScrollTop,
      `${fitMode}: restored scrollTop must not be rescaled by fittedWidth/unfittedWidth`,
    )
    assert.equal(
      scrollEl.scrollLeft,
      savedScrollLeft,
      `${fitMode}: restored scrollLeft must not be rescaled by fittedWidth/unfittedWidth`,
    )
    assert.equal(
      prevWidthRef.current,
      fittedWidth,
      `${fitMode}: settled fitted displayWidth must be recorded as the new baseline`,
    )
    assert.equal(setState.getOrganizerOpen(), true, `${fitMode}: saved organizerOpen=true should restore for same tab`)

    // Interactive zoom after load must still center-rescale scroll offsets.
    const beforeZoomWidth = api.displayWidth
    const beforeZoomTop = scrollEl.scrollTop
    const beforeZoomLeft = scrollEl.scrollLeft
    await act(async () => {
      api.zoomInPdf()
    })
    const afterZoomWidth = api.displayWidth
    assert.ok(afterZoomWidth > beforeZoomWidth, `${fitMode}: interactive zoomInPdf must increase displayWidth`)
    const expectedRatio = afterZoomWidth / beforeZoomWidth
    const expectedTop = (beforeZoomTop + clientHeight / 2) * expectedRatio - clientHeight / 2
    const expectedLeft = (beforeZoomLeft + clientWidth / 2) * expectedRatio - clientWidth / 2
    assert.ok(
      Math.abs(scrollEl.scrollTop - expectedTop) < 1e-6,
      `${fitMode}: interactive zoom must preserve center-anchored scrollTop`,
    )
    assert.ok(
      Math.abs(scrollEl.scrollLeft - expectedLeft) < 1e-6,
      `${fitMode}: interactive zoom must preserve center-anchored scrollLeft`,
    )

    // Switching to an unrelated PDF tab must reset organizerOpen to false (no drawer leak).
    await act(async () => {
      setState.resetTab('/docs/other-tab.pdf', undefined)
    })
    assert.equal(setState.getOrganizerOpen(), false, `${fitMode}: reset must close organizerOpen on tab switch`)
    assert.equal(prevWidthRef.current, 0, `${fitMode}: reset must clear previousDisplayWidthRef`)

    await act(async () => {
      setState.readyTab([{ index: 0, width: 612, height: 792 }], undefined)
    })
    assert.equal(setState.getOrganizerOpen(), false, `${fitMode}: unrelated tab must not inherit open organizer drawer`)
  } finally {
    await act(async () => {
      rootHandle.unmount()
    })
    env.cleanup()
  }
}

function testSourceContracts() {
  const viewerSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/PdfViewer.tsx'),
    'utf8',
  )

  // Verify zoom-centering useLayoutEffect resets previousGeometryRef when pages is empty
  // and skips rescaling during pending/just-completed scroll restores.
  const zoomEffectMatch = viewerSrc.match(
    /useLayoutEffect\(\(\) => \{\s*const element = scrollRef\.current[\s\S]*?\}, \[displayWidth, layout, pageBands, pages, rotation, loading\]\)/,
  )
  assert.ok(zoomEffectMatch, 'PdfViewer.tsx must contain the zoom-centering useLayoutEffect')
  const zoomEffectBody = zoomEffectMatch[0]
  assert.ok(
    zoomEffectBody.includes('previousGeometryRef.current = pages.length > 0'),
    'zoom-centering effect must clear previousGeometryRef when pages.length === 0',
  )
  assert.ok(
    zoomEffectBody.includes('if (!element) return') && zoomEffectBody.includes('!skipRescale'),
    'zoom-centering effect must guard !element and skipRescale before rescaling scroll position',
  )
  assert.ok(
    zoomEffectBody.includes('pendingScrollRestoreRef.current')
      && zoomEffectBody.includes('scrollRestoredInCommitRef.current')
      && zoomEffectBody.includes('justRestoredScrollRef.current'),
    'zoom-centering effect must skip rescaling when pendingScrollRestoreRef or restore commit flags are active',
  )

  // Verify reset() closes organizerOpen alongside clearing selectedOrganizerPages.
  const resetStart = viewerSrc.indexOf('reset(nextFilePath) {')
  const releaseStart = viewerSrc.indexOf('release() {', resetStart)
  assert.ok(resetStart >= 0 && releaseStart > resetStart, 'PdfViewer.tsx must define reset(nextFilePath)')
  const resetBody = viewerSrc.slice(resetStart, releaseStart)
  assert.ok(
    resetBody.includes('setOrganizerOpen(false)'),
    'reset() must call setOrganizerOpen(false) so switching PDF tabs never leaks an open organizer drawer',
  )
  assert.ok(
    resetBody.includes('setSelectedOrganizerPages([])'),
    'reset() must keep clearing selectedOrganizerPages',
  )
  assert.ok(
    resetBody.includes('scrollRestoredInCommitRef.current = false'),
    'reset() must clear scrollRestoredInCommitRef',
  )

  // Verify saveView() and ready() persist and restore organizerOpen.
  const saveViewStart = viewerSrc.indexOf('saveView(targetFilePath) {')
  assert.ok(saveViewStart >= 0 && resetStart > saveViewStart, 'PdfViewer.tsx must define saveView(targetFilePath)')
  const saveViewBody = viewerSrc.slice(saveViewStart, resetStart)
  assert.ok(saveViewBody.includes('organizerOpen:'), 'saveView() must persist organizerOpen in PdfViewStateSnapshot')

  const readyStart = viewerSrc.indexOf('ready(result, stat) {', releaseStart)
  const readyEnd = viewerSrc.indexOf('onReady()', readyStart)
  assert.ok(readyStart >= 0 && readyEnd > readyStart, 'PdfViewer.tsx must define ready(result, stat)')
  const readyBody = viewerSrc.slice(readyStart, readyEnd)
  assert.ok(
    readyBody.includes('savedView.organizerOpen') && readyBody.includes('setOrganizerOpen('),
    'ready() must restore organizerOpen from savedView',
  )

  // Verify applyMutationResult clears selectedOrganizerPages when page count changes
  // and keeps bounds-filtered selection when page count is unchanged.
  const applyMutationStart = viewerSrc.indexOf('const applyMutationResult = useCallback(')
  const showOpErrorStart = viewerSrc.indexOf('const showOperationError = useCallback(', applyMutationStart)
  assert.ok(applyMutationStart >= 0 && showOpErrorStart > applyMutationStart, 'PdfViewer.tsx must define applyMutationResult')
  const applyMutationBody = viewerSrc.slice(applyMutationStart, showOpErrorStart)
  assert.ok(
    applyMutationBody.includes('const previousPageCount = pagesRef.current.length'),
    'applyMutationResult must capture previousPageCount before updating pagesRef.current',
  )
  assert.ok(
    applyMutationBody.includes('if (result.pages.length !== previousPageCount)')
      && applyMutationBody.includes('setSelectedOrganizerPages([])'),
    'applyMutationResult must clear selectedOrganizerPages when page count changes',
  )
  assert.ok(
    applyMutationBody.includes('prev.filter((index) => index >= 0 && index < result.pages!.length)'),
    'applyMutationResult must retain bounds-filtered selection when page count is unchanged',
  )

  // Verify runExport only uses selectedOrganizerPages when thumbnails panel is visible.
  const runExportStart = viewerSrc.indexOf('const runExport = useCallback(')
  const runExportEnd = viewerSrc.indexOf('// Dedicated PDF print pipeline', runExportStart)
  assert.ok(runExportStart >= 0 && runExportEnd > runExportStart, 'PdfViewer.tsx must define runExport')
  const runExportBody = viewerSrc.slice(runExportStart, runExportEnd)
  assert.ok(
    runExportBody.includes("organizerOpen && sidebarTab === 'thumbnails' && selectedOrganizerPages.length > 0"),
    'runExport must guard selectedOrganizerPages with organizerOpen && sidebarTab === thumbnails',
  )
  assert.ok(
    runExportBody.includes('[exportDocument, organizerOpen, selectedOrganizerPages, sidebarTab]'),
    'runExport useCallback dependencies must include organizerOpen and sidebarTab',
  )

  // Verify closing organizer or switching to outline clears selectedOrganizerPages.
  const toggleOrganizerStart = viewerSrc.indexOf('onToggleOrganizer={() => {')
  const toggleOutlineStart = viewerSrc.indexOf('onToggleOutline={() => {', toggleOrganizerStart)
  const toggleAnnotationsStart = viewerSrc.indexOf('onToggleAnnotations={', toggleOutlineStart)
  assert.ok(
    toggleOrganizerStart >= 0 && toggleOutlineStart > toggleOrganizerStart && toggleAnnotationsStart > toggleOutlineStart,
    'PdfViewer.tsx must define onToggleOrganizer and onToggleOutline',
  )
  const toggleOrganizerBody = viewerSrc.slice(toggleOrganizerStart, toggleOutlineStart)
  const toggleOutlineBody = viewerSrc.slice(toggleOutlineStart, toggleAnnotationsStart)
  assert.ok(
    toggleOrganizerBody.includes('setOrganizerOpen(false)') && toggleOrganizerBody.includes('setSelectedOrganizerPages([])'),
    'onToggleOrganizer must clear selectedOrganizerPages when closing thumbnails',
  )
  assert.ok(
    toggleOutlineBody.includes("setSidebarTab('outline')") && toggleOutlineBody.includes('setSelectedOrganizerPages([])'),
    'onToggleOutline must clear selectedOrganizerPages when switching to outline',
  )

  const outlineTabStart = viewerSrc.indexOf('data-testid="pdf-sidebar-tab-outline"')
  const outlineTabEnd = viewerSrc.indexOf('</button>', outlineTabStart)
  assert.ok(outlineTabStart >= 0 && outlineTabEnd > outlineTabStart, 'PdfViewer.tsx must define pdf-sidebar-tab-outline button')
  const outlineTabBody = viewerSrc.slice(outlineTabStart, outlineTabEnd)
  assert.ok(
    outlineTabBody.includes("setSidebarTab('outline')") && outlineTabBody.includes('setSelectedOrganizerPages([])'),
    'pdf-sidebar-tab-outline button must clear selectedOrganizerPages when switching to outline',
  )

  // Verify PdfPageOrganizer clears selectionAnchorRef when selectedPages becomes empty.
  const organizerSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/PdfPageOrganizer.tsx'),
    'utf8',
  )
  assert.ok(
    /if\s*\(\s*selectedPages\.length\s*===\s*0\s*\)\s*\{\s*selectionAnchorRef\.current\s*=\s*null\s*\}/.test(organizerSrc),
    'PdfPageOrganizer.tsx must reset selectionAnchorRef.current to null when selectedPages is empty',
  )
}

async function testOrganizerSelectionLifecycleAndAnchorReset() {
  const env = installDomGlobals()
  const host = document.getElementById('app')
  const rootHandle = createRoot(host)
  const makePages = (count) => Array.from({ length: count }, (_, index) => ({ index, width: 612, height: 792 }))

  let harness = null
  const exportedCalls = []
  const reorderedCalls = []
  const rotatedCalls = []

  function OrganizerLifecycleHarness() {
    const clientRef = useRef(null)
    const [pages, setPages] = useState(() => makePages(4))
    const pagesRef = useRef(pages)
    pagesRef.current = pages
    const [currentPage, setCurrentPage] = useState(1)
    const currentPageRef = useRef(currentPage)
    currentPageRef.current = currentPage
    const [organizerOpen, setOrganizerOpen] = useState(true)
    const [sidebarTab, setSidebarTab] = useState('thumbnails')
    const [selectedOrganizerPages, setSelectedOrganizerPages] = useState([])

    const applyMutationResult = (nextPages) => {
      const previousPageCount = pagesRef.current.length
      pagesRef.current = nextPages
      setPages(nextPages)
      if (nextPages.length > 0 && currentPageRef.current > nextPages.length) {
        currentPageRef.current = nextPages.length
        setCurrentPage(nextPages.length)
      }
      if (nextPages.length !== previousPageCount) {
        setSelectedOrganizerPages([])
      } else {
        setSelectedOrganizerPages((prev) => prev.filter((index) => index >= 0 && index < nextPages.length))
      }
    }

    const runExport = (format, pageIndices) => {
      const targets = pageIndices && pageIndices.length > 0
        ? pageIndices
        : organizerOpen && sidebarTab === 'thumbnails' && selectedOrganizerPages.length > 0
          ? selectedOrganizerPages
          : pagesRef.current.length > 0
            ? [Math.min(Math.max(currentPageRef.current - 1, 0), pagesRef.current.length - 1)]
            : []
      exportedCalls.push({ format, targets })
    }

    harness = {
      getState: () => ({
        pagesCount: pages.length,
        currentPage,
        organizerOpen,
        sidebarTab,
        selectedOrganizerPages,
      }),
      setCurrentPage: (page) => {
        currentPageRef.current = page
        setCurrentPage(page)
      },
      toggleOrganizer: () => {
        if (organizerOpen && sidebarTab === 'thumbnails') {
          setOrganizerOpen(false)
          setSelectedOrganizerPages([])
        } else {
          setSidebarTab('thumbnails')
          setOrganizerOpen(true)
        }
      },
      toggleOutline: () => {
        if (organizerOpen && sidebarTab === 'outline') {
          setOrganizerOpen(false)
        } else {
          setSidebarTab('outline')
          setOrganizerOpen(true)
        }
        setSelectedOrganizerPages([])
      },
      switchSidebarToOutline: () => {
        setSidebarTab('outline')
        setSelectedOrganizerPages([])
      },
      switchSidebarToThumbnails: () => {
        setSidebarTab('thumbnails')
      },
      applyMutationResult,
      runExport,
    }

    if (!organizerOpen || sidebarTab !== 'thumbnails') {
      return createElement('div', { 'data-testid': 'organizer-hidden' })
    }

    return createElement(PdfPageOrganizer, {
      embedded: true,
      pages,
      currentPage,
      selectedPages: selectedOrganizerPages,
      canAssemble: true,
      canExport: true,
      busy: false,
      clientRef,
      thumbnailVersion: 0,
      rotation: 0,
      onSelectPages: setSelectedOrganizerPages,
      onGoToPage: (page) => {
        currentPageRef.current = page
        setCurrentPage(page)
      },
      onInsertBlankPage: () => {},
      onMergePdf: () => {},
      onRotatePages: (indices, delta) => {
        rotatedCalls.push({ indices, delta })
        applyMutationResult([...pagesRef.current])
      },
      onDeletePages: () => {},
      onReorderPages: (order) => {
        reorderedCalls.push(order)
        applyMutationResult(order.map((_, idx) => ({ index: idx, width: 612, height: 792 })))
      },
      onExportPages: (format, indices) => runExport(format, indices),
    })
  }

  try {
    await act(async () => {
      rootHandle.render(createElement(OrganizerLifecycleHarness))
    })

    // 1. Select thumbnail 2 (index 1) while thumbnails panel is open.
    const option1 = host.querySelector('[role="option"][aria-label*="2"]')
    assert.ok(option1, 'thumbnail option for page 2 must render')
    await act(async () => {
      option1.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    assert.deepEqual(harness.getState().selectedOrganizerPages, [1])

    // Toolbar export while thumbnails panel is visible uses selectedOrganizerPages.
    harness.runExport('pdf')
    assert.deepEqual(exportedCalls.at(-1), { format: 'pdf', targets: [1] })

    // 2. Closing organizer clears selection; browsing to page 4 exports [3], not stale [1].
    await act(async () => {
      harness.toggleOrganizer()
    })
    assert.deepEqual(harness.getState().selectedOrganizerPages, [])
    await act(async () => {
      harness.setCurrentPage(4)
    })
    harness.runExport('pdf')
    assert.deepEqual(exportedCalls.at(-1), { format: 'pdf', targets: [3] })

    // Re-open organizer: stale selection must not resurrect.
    await act(async () => {
      harness.toggleOrganizer()
    })
    assert.deepEqual(harness.getState().selectedOrganizerPages, [])

    // 3. Switching to outline via toolbar button and via sidebar tab button both clear selection.
    const option0 = host.querySelector('[role="option"][aria-label*="1"]')
    assert.ok(option0)
    await act(async () => {
      option0.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    assert.deepEqual(harness.getState().selectedOrganizerPages, [0])

    await act(async () => {
      harness.toggleOutline()
    })
    assert.deepEqual(harness.getState().selectedOrganizerPages, [])
    await act(async () => {
      harness.setCurrentPage(3)
    })
    harness.runExport('png')
    assert.deepEqual(exportedCalls.at(-1), { format: 'png', targets: [2] })

    await act(async () => {
      harness.switchSidebarToThumbnails()
    })
    const option1Again = host.querySelector('[role="option"][aria-label*="2"]')
    assert.ok(option1Again)
    await act(async () => {
      option1Again.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    assert.deepEqual(harness.getState().selectedOrganizerPages, [1])

    await act(async () => {
      harness.switchSidebarToOutline()
    })
    assert.deepEqual(harness.getState().selectedOrganizerPages, [])

    // 4. Page-count-preserving rotate & reorder retain selection; page-count changes clear selection.
    await act(async () => {
      harness.switchSidebarToThumbnails()
    })
    const option2 = host.querySelector('[role="option"][aria-label*="3"]')
    assert.ok(option2)
    await act(async () => {
      option2.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    assert.deepEqual(harness.getState().selectedOrganizerPages, [2])

    // Rotate (page count unchanged = 4) keeps selection [2].
    const rotateBtn = host.querySelector('[data-testid="pdf-organizer-rotate"]')
    assert.ok(rotateBtn)
    await act(async () => {
      rotateBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    assert.equal(rotatedCalls.length, 1)
    assert.deepEqual(harness.getState().selectedOrganizerPages, [2], 'rotate must preserve selectedOrganizerPages')

    // Reorder (page count unchanged = 4) keeps moved selection [1].
    const moveUpBtn = host.querySelector('[data-testid="pdf-organizer-move-up-3"]')
    assert.ok(moveUpBtn)
    await act(async () => {
      moveUpBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    assert.equal(reorderedCalls.length, 1)
    assert.deepEqual(harness.getState().selectedOrganizerPages, [1], 'movePage must preserve moved page selection')

    // Select page 4 (index 3) so selectionAnchorRef = 3, then simulate deleting pages (4 -> 2).
    const option3 = host.querySelector('[role="option"][aria-label*="4"]')
    assert.ok(option3)
    await act(async () => {
      option3.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    assert.deepEqual(harness.getState().selectedOrganizerPages, [3])

    await act(async () => {
      harness.applyMutationResult(makePages(2))
    })
    assert.deepEqual(harness.getState().selectedOrganizerPages, [], 'page deletion must clear selectedOrganizerPages')

    // 5. After selection is cleared by deletion, Shift+Click on page 1 (index 0) must select only [0],
    //    NOT [0, 1, 2, 3] from the stale/out-of-bounds selectionAnchorRef (3).
    const remainingOption0 = host.querySelector('[role="option"][aria-label*="1"]')
    assert.ok(remainingOption0)
    await act(async () => {
      remainingOption0.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
    })
    assert.deepEqual(
      harness.getState().selectedOrganizerPages,
      [0],
      'Shift+Click after deletion must not reuse stale selectionAnchorRef',
    )

    // Also verify insert blank / merge / undo-delete (page count 2 -> 3) clears selection
    // and Shift+ArrowDown starts from focused card (0 -> [0, 1]) instead of any stale anchor.
    await act(async () => {
      harness.applyMutationResult(makePages(3))
    })
    assert.deepEqual(harness.getState().selectedOrganizerPages, [], 'insert/merge/undo page count change must clear selection')

    const option0AfterInsert = host.querySelector('[role="option"][aria-label*="1"]')
    assert.ok(option0AfterInsert)
    await act(async () => {
      option0AfterInsert.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true }))
    })
    assert.deepEqual(
      harness.getState().selectedOrganizerPages,
      [0, 1],
      'Shift+ArrowDown after cleared selection must start from current card index',
    )
  } finally {
    await act(async () => {
      rootHandle.unmount()
    })
    env.cleanup()
  }
}

async function main() {
  testOrganizerCacheIsolationAndLegacyDefault()
  await testFitModeScrollRestoreForMode('width')
  await testFitModeScrollRestoreForMode('page')
  await testOrganizerSelectionLifecycleAndAnchorReset()
  testSourceContracts()
  console.log('PDF fit-mode scroll restore and organizer tab isolation regressions passed')
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
