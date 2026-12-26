import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import React, { useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  DocumentZoom,
  invokeDocumentZoomCommand,
  useDocumentZoom,
} from '../src/components/layout/modules/DocumentZoom.tsx'
import {
  DEFAULT_PDF_FIT_MODE,
  DEFAULT_PDF_LAYOUT,
  DEFAULT_PDF_VIEW_STATE_CAPACITY,
  DEFAULT_PDF_ZOOM,
  PdfViewStateCache,
  clampPdfPage,
  computeRestoredPdfPageTargets,
} from '../src/lightweight-office/editors/pdf-view-state-cache.ts'
import { usePdfViewport } from '../src/lightweight-office/editors/use-pdf-viewport.ts'

const { act, createElement } = React
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function installDomGlobals() {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
    url: 'http://localhost/',
  })
  const keys = [
    'window',
    'document',
    'Element',
    'HTMLElement',
    'Node',
    'Event',
    'KeyboardEvent',
    'WheelEvent',
    'localStorage',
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
    KeyboardEvent: dom.window.KeyboardEvent,
    WheelEvent: dom.window.WheelEvent,
    localStorage: dom.window.localStorage,
    requestAnimationFrame: (cb) => setTimeout(() => cb(performance.now()), 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  return {
    dom,
    cleanup() {
      for (const [key, desc] of previous) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else Reflect.deleteProperty(globalThis, key)
      }
      dom.window.close()
    },
  }
}

function makeSnapshot(overrides = {}) {
  return {
    currentPage: 1,
    scrollTop: 0,
    scrollLeft: 0,
    rotation: 0,
    layout: DEFAULT_PDF_LAYOUT,
    fitMode: DEFAULT_PDF_FIT_MODE,
    zoom: DEFAULT_PDF_ZOOM,
    ...overrides,
  }
}

function testBoundedLruEvictionAndNormalization() {
  assert.equal(DEFAULT_PDF_VIEW_STATE_CAPACITY, 64)

  const cache = new PdfViewStateCache(3)
  cache.set('/docs/a.pdf', makeSnapshot({ currentPage: 5, scrollTop: 1200, rotation: 90, layout: 'two', zoom: 1 }))
  cache.set('/docs/b.pdf', makeSnapshot({ currentPage: 2, scrollTop: 300, zoom: 1.5 }))
  cache.set('/docs/c.pdf', makeSnapshot({ currentPage: 7, scrollTop: 2100, fitMode: 'width' }))
  assert.equal(cache.size, 3)

  // Touch /docs/a.pdf so it becomes MRU; /docs/b.pdf becomes LRU.
  const hitA = cache.get('/docs//a.pdf')
  assert.ok(hitA, 'normalized path lookup must hit cached entry')
  assert.equal(hitA.currentPage, 5)
  assert.equal(hitA.scrollTop, 1200)
  assert.equal(hitA.rotation, 90)
  assert.equal(hitA.layout, 'two')
  assert.equal(hitA.zoom, 1)

  // Defensive copy: mutating returned snapshot must not mutate cached entry.
  hitA.currentPage = 99
  hitA.zoom = 4
  assert.equal(cache.peek('/docs/a.pdf')?.currentPage, 5)
  assert.equal(cache.peek('/docs/a.pdf')?.zoom, 1)

  // Inserting a 4th entry evicts /docs/b.pdf (LRU), keeping a, c, d.
  cache.set('/docs/d.pdf', makeSnapshot({ currentPage: 3 }))
  assert.equal(cache.size, 3)
  assert.equal(cache.get('/docs/b.pdf'), undefined, 'oldest unaccessed entry must be evicted')
  assert.ok(cache.get('/docs/a.pdf'), 'recently accessed entry must survive eviction')
  assert.ok(cache.get('/docs/c.pdf'))
  assert.ok(cache.get('/docs/d.pdf'))

  // Path normalization for Windows-style slashes and UNC paths.
  const pathCache = new PdfViewStateCache(10)
  pathCache.set('C:\\workspace\\\\pdfs\\report.pdf', makeSnapshot({ currentPage: 4, zoom: 1.25 }))
  assert.equal(pathCache.get('C:/workspace/pdfs/report.pdf')?.currentPage, 4)
  pathCache.set('\\\\server\\share\\deck.pdf', makeSnapshot({ currentPage: 8 }))
  assert.equal(pathCache.get('//server/share//deck.pdf')?.currentPage, 8)

  // Value sanitization.
  pathCache.set('/docs/sanitize.pdf', makeSnapshot({
    currentPage: -3,
    scrollTop: -50,
    scrollLeft: Number.NaN,
    zoom: 99,
  }))
  const sanitized = pathCache.get('/docs/sanitize.pdf')
  assert.ok(sanitized)
  assert.equal(sanitized.currentPage, 1)
  assert.equal(sanitized.scrollTop, 0)
  assert.equal(sanitized.scrollLeft, 0)
  assert.equal(sanitized.zoom, 5)

  // Default 64-entry capacity stays strictly bounded.
  const fullCache = new PdfViewStateCache()
  for (let i = 0; i < 80; i += 1) {
    fullCache.set(`/docs/file-${i}.pdf`, makeSnapshot({ currentPage: i + 1 }))
  }
  assert.equal(fullCache.size, 64)
  assert.equal(fullCache.get('/docs/file-0.pdf'), undefined)
  assert.equal(fullCache.get('/docs/file-15.pdf'), undefined)
  assert.equal(fullCache.get('/docs/file-16.pdf')?.currentPage, 17)
  assert.equal(fullCache.get('/docs/file-79.pdf')?.currentPage, 80)
}

function testPageClampingAndRestoreTargets() {
  assert.equal(clampPdfPage(5, 10), 5)
  assert.equal(clampPdfPage(12, 4), 4, 'saved page beyond reloaded page count must clamp to last page')
  assert.equal(clampPdfPage(0, 4), 1)
  assert.equal(clampPdfPage(5, 0), 1)

  const normal = computeRestoredPdfPageTargets(5, 10)
  assert.equal(normal.currentPage, 5)
  assert.deepEqual(normal.visiblePages, [4])
  assert.deepEqual(normal.renderTargets, [4, 5, 3, 6, 2])

  const clamped = computeRestoredPdfPageTargets(9, 3)
  assert.equal(clamped.currentPage, 3)
  assert.deepEqual(clamped.visiblePages, [2])
  assert.deepEqual(clamped.renderTargets, [2, 1, 0])

  const empty = computeRestoredPdfPageTargets(5, 0)
  assert.equal(empty.currentPage, 1)
  assert.deepEqual(empty.visiblePages, [])
  assert.deepEqual(empty.renderTargets, [])
}

async function testPerFileViewportAndGlobalZoomIsolation() {
  const env = installDomGlobals()
  const host = document.getElementById('app')
  const rootHandle = createRoot(host)
  const cache = new PdfViewStateCache(8)

  // Seed global document zoom (e.g. from a Word tab) to 120%.
  window.localStorage.setItem('officeagentic-document-zoom', '1.2')

  let api = null
  let globalZoomPercent = 0

  function GlobalZoomProbe() {
    const ctx = useDocumentZoom()
    globalZoomPercent = ctx.percent
    return createElement('span', { 'data-global-zoom': String(ctx.percent) })
  }

  function PdfViewportHarness({ initialViewport }) {
    const scrollRef = useRef(null)
    const [currentPage, setCurrentPage] = useState(1)
    const currentPageRef = useRef(currentPage)
    currentPageRef.current = currentPage
    const viewport = usePdfViewport({
      scrollRef,
      pages: [{ index: 0, width: 612, height: 792 }],
      currentPage,
      currentPageRef,
      setCurrentPage,
      rotation: 0,
      initialViewport,
    })
    api = viewport
    return createElement('div', {
      ref: scrollRef,
      'data-pdf-percent': String(viewport.displayPercent),
      'data-pdf-layout': viewport.layout,
      'data-pdf-fit': viewport.fitMode,
    })
  }

  try {
    await act(async () => {
      rootHandle.render(
        createElement(
          DocumentZoom,
          null,
          createElement(GlobalZoomProbe),
          createElement(PdfViewportHarness, { initialViewport: cache.peek('/docs/tab-a.pdf') }),
        ),
      )
    })

    // Tab A starts at local defaults (100%, single, custom), NOT inheriting global 120%.
    assert.equal(globalZoomPercent, 120)
    assert.equal(api.zoom, 1)
    assert.equal(api.displayPercent, 100)
    assert.equal(api.layout, 'single')
    assert.equal(api.fitMode, 'custom')

    // Configure Tab A: two-page layout, 100% zoom, page 5, 90deg rotation, scroll offset.
    await act(async () => {
      api.setLayoutMode('two')
    })
    assert.equal(api.layout, 'two')
    cache.set('/docs/tab-a.pdf', {
      currentPage: 5,
      scrollTop: 2450,
      scrollLeft: 48,
      rotation: 90,
      ...api.getViewportSnapshot(),
    })

    // Switch to unseen Tab B: restoreViewport(undefined) resets layout/fitMode/zoom to defaults.
    await act(async () => {
      api.restoreViewport(cache.get('/docs/tab-b.pdf'))
    })
    assert.equal(api.layout, 'single', 'Tab B must not inherit Tab A two-page layout')
    assert.equal(api.fitMode, 'custom')
    assert.equal(api.zoom, 1)
    assert.equal(api.displayPercent, 100)

    // Zoom Tab B to 150% via top-level DocumentZoom override bridge (Ctrl+/menu command).
    await act(async () => {
      for (let i = 0; i < 5; i += 1) {
        assert.equal(invokeDocumentZoomCommand('zoomIn'), true)
      }
    })
    assert.equal(api.zoom, 1.5)
    assert.equal(api.displayPercent, 150)

    // Global DocumentZoom and localStorage must remain completely untouched.
    assert.equal(window.localStorage.getItem('officeagentic-document-zoom'), '1.2')
    assert.equal(globalZoomPercent, 120)

    // Save Tab B and switch back to Tab A.
    cache.set('/docs/tab-b.pdf', {
      currentPage: 2,
      scrollTop: 640,
      scrollLeft: 0,
      rotation: 0,
      ...api.getViewportSnapshot(),
    })
    const savedA = cache.get('/docs/tab-a.pdf')
    assert.ok(savedA)
    await act(async () => {
      api.restoreViewport(savedA)
    })
    assert.equal(savedA.currentPage, 5)
    assert.equal(savedA.scrollTop, 2450)
    assert.equal(savedA.scrollLeft, 48)
    assert.equal(savedA.rotation, 90)
    assert.equal(api.layout, 'two')
    assert.equal(api.fitMode, 'custom')
    assert.equal(api.zoom, 1)
    assert.equal(api.displayPercent, 100)

    // Tab B's saved snapshot must remain 150% / single.
    const savedB = cache.peek('/docs/tab-b.pdf')
    assert.equal(savedB?.zoom, 1.5)
    assert.equal(savedB?.layout, 'single')

    // Simulate switching to a non-PDF tab (unmount PdfViewer) and returning to Tab B (remount).
    await act(async () => {
      rootHandle.render(createElement(DocumentZoom, null, createElement(GlobalZoomProbe)))
    })
    await act(async () => {
      rootHandle.render(
        createElement(
          DocumentZoom,
          null,
          createElement(GlobalZoomProbe),
          createElement(PdfViewportHarness, { initialViewport: cache.peek('/docs/tab-b.pdf') }),
        ),
      )
    })
    assert.equal(api.zoom, 1.5, 'remounted PDF tab must restore saved zoom from LRU cache')
    assert.equal(api.displayPercent, 150)
    assert.equal(api.layout, 'single')
  } finally {
    await act(async () => {
      rootHandle.unmount()
    })
    env.cleanup()
  }
}

function testSourceContracts() {
  const viewportSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/use-pdf-viewport.ts'),
    'utf8',
  )
  assert.equal(
    /\buseDocumentZoom\b/.test(viewportSrc),
    false,
    'use-pdf-viewport.ts must not bind PDF zoom to global useDocumentZoom()',
  )
  assert.ok(
    viewportSrc.includes('registerDocumentZoomOverride'),
    'use-pdf-viewport.ts must keep registerDocumentZoomOverride wired to active PDF zoom callbacks',
  )

  const sessionSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/use-pdf-document-session.ts'),
    'utf8',
  )
  assert.ok(
    sessionSrc.includes('latest.current.saveView?.(filePath)'),
    'use-pdf-document-session.ts must save outgoing view state on filePath change and unmount',
  )
  assert.ok(
    sessionSrc.includes('latest.current.reset(filePath)'),
    'use-pdf-document-session.ts must pass incoming filePath to reset()',
  )

  const viewerSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/PdfViewer.tsx'),
    'utf8',
  )
  assert.ok(
    viewerSrc.includes('pagesRef.current.length === 0'),
    'PdfViewer.tsx must guard view snapshot recording until the document has loaded',
  )
  assert.ok(
    viewerSrc.includes('pdfViewStateCache.set('),
    'PdfViewer.tsx must persist outgoing view snapshots into pdfViewStateCache',
  )
  assert.ok(
    viewerSrc.includes('computeRestoredPdfPageTargets('),
    'PdfViewer.tsx must restore clamped page, visiblePages, and renderTargets in ready()',
  )

  const editorSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/LightweightDocumentEditor.tsx'),
    'utf8',
  )
  const pdfViewerMounts = editorSrc.match(/<PdfViewer\b/g) ?? []
  assert.equal(
    pdfViewerMounts.length,
    1,
    'LightweightDocumentEditor.tsx must keep mounting a single active PdfViewer instance',
  )
}

async function main() {
  testBoundedLruEvictionAndNormalization()
  testPageClampingAndRestoreTargets()
  await testPerFileViewportAndGlobalZoomIsolation()
  testSourceContracts()
  console.log('PDF per-file view state LRU and zoom isolation invariants passed')
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
