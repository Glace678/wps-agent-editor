import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { DocumentZoom, useDocumentZoom } from '../src/components/layout/modules/DocumentZoom.tsx'
import {
  WordDocumentLayout,
  syncWordLayoutWithZoom,
} from '../src/lightweight-office/components/WordDocumentLayout.tsx'

const { act, createElement } = React

function installDomEnv() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })

  class MockResizeObserver {
    constructor(callback) {
      this.callback = callback
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const keys = [
    'window',
    'document',
    'Element',
    'HTMLElement',
    'Node',
    'Event',
    'KeyboardEvent',
    'WheelEvent',
    'MutationObserver',
    'ResizeObserver',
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
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: MockResizeObserver,
    localStorage: dom.window.localStorage,
    requestAnimationFrame: (cb) => setTimeout(() => cb(performance.now()), 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  Object.defineProperty(dom.window, 'ResizeObserver', {
    configurable: true,
    writable: true,
    value: MockResizeObserver,
  })

  return {
    dom,
    cleanup() {
      for (const [key, desc] of previous) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else delete globalThis[key]
      }
      dom.window.close()
    },
  }
}

function createMockSuperDoc(initialZoomPercent = 100) {
  let zoomPercent = initialZoomPercent
  const layoutModeCalls = []
  const zoomCalls = []
  const presentationEditor = {
    zoom: initialZoomPercent / 100,
    setZoom(z) {
      this.zoom = z
      zoomCalls.push(z)
    },
    setLayoutMode(mode) {
      layoutModeCalls.push(mode)
    },
    on() {},
    off() {},
  }
  const superdoc = {
    getZoom: () => zoomPercent,
    setZoom: (percent) => {
      zoomPercent = percent
    },
    activeEditor: {
      presentationEditor,
    },
  }
  return { superdoc, layoutModeCalls, zoomCalls }
}

function makeMockPage(doc, index) {
  const page = doc.createElement('div')
  page.className = 'superdoc-page'
  page.dataset.pageIndex = String(index)
  Object.defineProperty(page, 'offsetWidth', { configurable: true, value: 816 })
  page.getBoundingClientRect = () => ({
    top: index * 1060,
    bottom: index * 1060 + 1056,
    left: 40,
    right: 856,
    width: 816,
    height: 1056,
    x: 40,
    y: index * 1060,
    toJSON: () => ({}),
  })
  return page
}

async function flushMutations() {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

async function runTests() {
  // 1. Mode switches (vertical -> book -> vertical) execute zero cloneNode calls
  //    and mount zero [data-word-mode-swap-cover] elements.
  {
    const env = installDomEnv()
    const host = document.getElementById('root')
    const root = createRoot(host)
    let cloneNodeCalls = 0
    const origCloneNode = env.dom.window.Node.prototype.cloneNode
    env.dom.window.Node.prototype.cloneNode = function (...args) {
      cloneNodeCalls += 1
      return origCloneNode.apply(this, args)
    }

    try {
      const { superdoc, layoutModeCalls } = createMockSuperDoc(100)
      const pagesContent = createElement(
        'div',
        { className: 'super-editor-container contained' },
        createElement('div', { className: 'presentation-editor__pages' }),
      )

      await act(async () => {
        root.render(
          createElement(
            DocumentZoom,
            null,
            createElement(WordDocumentLayout, { superdoc, totalPages: 4 }, pagesContent),
          ),
        )
      })

      const layoutEl = host.querySelector('.word-document-layout')
      const scrollEl = host.querySelector('.super-editor-container.contained')
      const pagesHost = host.querySelector('.presentation-editor__pages')
      assert.ok(layoutEl && scrollEl && pagesHost)

      Object.defineProperty(layoutEl, 'clientWidth', { configurable: true, value: 1400 })
      scrollEl.getBoundingClientRect = () => ({
        top: 0,
        bottom: 900,
        left: 0,
        right: 1400,
        width: 1400,
        height: 900,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      })

      for (let i = 0; i < 4; i += 1) {
        pagesHost.appendChild(makeMockPage(document, i))
      }

      // Switch vertical -> book at 60%
      await act(async () => {
        const swappedToBook = syncWordLayoutWithZoom(superdoc, { nextPercent: 60 })
        assert.equal(swappedToBook, true, 'crossing 60% with wide container must switch to book mode')
      })
      assert.equal(layoutEl.dataset.wordLayoutMode, 'book')
      assert.deepEqual(layoutModeCalls, ['book'])
      assert.equal(cloneNodeCalls, 0, 'vertical -> book switch must never call cloneNode')
      assert.equal(
        document.querySelectorAll('[data-word-mode-swap-cover]').length,
        0,
        'vertical -> book switch must not create any [data-word-mode-swap-cover] node',
      )

      // Switch book -> vertical at 75%
      await act(async () => {
        const swappedToVertical = syncWordLayoutWithZoom(superdoc, { nextPercent: 75 })
        assert.equal(swappedToVertical, true, 'crossing above 60% must switch back to vertical mode')
      })
      assert.equal(layoutEl.dataset.wordLayoutMode, 'vertical')
      assert.deepEqual(layoutModeCalls, ['book', 'vertical'])
      assert.equal(cloneNodeCalls, 0, 'book -> vertical switch must never call cloneNode')
      assert.equal(
        document.querySelectorAll('[data-word-mode-swap-cover]').length,
        0,
        'book -> vertical switch must not create any [data-word-mode-swap-cover] node',
      )

      await act(async () => {
        root.unmount()
      })
    } finally {
      env.dom.window.Node.prototype.cloneNode = origCloneNode
      env.cleanup()
    }
  }

  // 2. When totalPages is null before pagination-update, mounting pages updates
  //    mountedPageCount via effect/MutationObserver without cloning or render-body reads.
  {
    const env = installDomEnv()
    const host = document.getElementById('root')
    const root = createRoot(host)
    let cloneNodeCalls = 0
    const origCloneNode = env.dom.window.Node.prototype.cloneNode
    env.dom.window.Node.prototype.cloneNode = function (...args) {
      cloneNodeCalls += 1
      return origCloneNode.apply(this, args)
    }

    try {
      const { superdoc, layoutModeCalls } = createMockSuperDoc(60)
      const pagesContent = createElement(
        'div',
        { className: 'super-editor-container contained' },
        createElement('div', { className: 'presentation-editor__pages' }),
      )

      // Provide a non-zero clientWidth on HTMLDivElement so initial useLayoutEffect measures it.
      Object.defineProperty(env.dom.window.HTMLDivElement.prototype, 'clientWidth', {
        configurable: true,
        get() {
          return this.classList?.contains('word-document-layout') ? 1400 : 0
        },
      })

      let setZoomFn = null
      function ZoomDriver({ children }) {
        const { setZoomPercent } = useDocumentZoom()
        setZoomFn = setZoomPercent
        return children
      }

      await act(async () => {
        root.render(
          createElement(
            DocumentZoom,
            null,
            createElement(
              ZoomDriver,
              null,
              createElement(WordDocumentLayout, { superdoc, totalPages: null }, pagesContent),
            ),
          ),
        )
      })
      await act(async () => {
        setZoomFn(60)
      })

      const layoutEl = host.querySelector('.word-document-layout')
      const pagesHost = host.querySelector('.presentation-editor__pages')
      assert.equal(
        layoutEl.dataset.wordLayoutMode,
        'vertical',
        'with 0 mounted pages and totalPages=null, mode must stay vertical',
      )

      // Mount 2 pages dynamically and let the scoped MutationObserver update mountedPageCount.
      await act(async () => {
        pagesHost.appendChild(makeMockPage(document, 0))
        pagesHost.appendChild(makeMockPage(document, 1))
        await flushMutations()
      })

      assert.equal(
        layoutEl.dataset.wordLayoutMode,
        'book',
        'mounting >=2 pages with totalPages=null must enable book mode via effect state',
      )
      assert.deepEqual(layoutModeCalls, ['book'])
      assert.equal(cloneNodeCalls, 0, 'effect-driven mode switch must never call cloneNode')
      assert.equal(document.querySelectorAll('[data-word-mode-swap-cover]').length, 0)

      // Once pagination-update reports > 30 pages, useLayoutEffect must reconcile back to vertical.
      await act(async () => {
        root.render(
          createElement(
            DocumentZoom,
            null,
            createElement(
              ZoomDriver,
              null,
              createElement(WordDocumentLayout, { superdoc, totalPages: 100 }, pagesContent),
            ),
          ),
        )
      })
      assert.equal(
        layoutEl.dataset.wordLayoutMode,
        'vertical',
        'updating totalPages from null to 100 at 60% zoom must reconcile back to vertical',
      )
      assert.deepEqual(layoutModeCalls, ['book', 'vertical'])
    } finally {
      await act(async () => {
        root.unmount()
      })
      env.dom.window.Node.prototype.cloneNode = origCloneNode
      env.cleanup()
    }
  }

  // 3. Auto book-mode page limit boundary:
  //    totalPages=30 enters book mode at 60% zoom; totalPages=31 and 100 stay vertical
  //    at 60% / 50% zoom without calling setLayoutMode('book').
  for (const scenario of [
    { totalPages: 30, expectBook: true },
    { totalPages: 31, expectBook: false },
    { totalPages: 100, expectBook: false },
  ]) {
    const env = installDomEnv()
    const host = document.getElementById('root')
    const root = createRoot(host)

    try {
      const { superdoc, layoutModeCalls } = createMockSuperDoc(100)
      const pagesContent = createElement(
        'div',
        { className: 'super-editor-container contained' },
        createElement('div', { className: 'presentation-editor__pages' }),
      )

      await act(async () => {
        root.render(
          createElement(
            DocumentZoom,
            null,
            createElement(
              WordDocumentLayout,
              { superdoc, totalPages: scenario.totalPages },
              pagesContent,
            ),
          ),
        )
      })

      const layoutEl = host.querySelector('.word-document-layout')
      const scrollEl = host.querySelector('.super-editor-container.contained')
      const pagesHost = host.querySelector('.presentation-editor__pages')
      assert.ok(layoutEl && scrollEl && pagesHost)

      Object.defineProperty(layoutEl, 'clientWidth', { configurable: true, value: 1400 })
      scrollEl.getBoundingClientRect = () => ({
        top: 0,
        bottom: 900,
        left: 0,
        right: 1400,
        width: 1400,
        height: 900,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      })

      for (let i = 0; i < 4; i += 1) {
        pagesHost.appendChild(makeMockPage(document, i))
      }

      if (scenario.expectBook) {
        await act(async () => {
          const swapped = syncWordLayoutWithZoom(superdoc, { nextPercent: 60 })
          assert.equal(swapped, true, 'totalPages=30 at 60% zoom must switch to book mode')
        })
        assert.equal(layoutEl.dataset.wordLayoutMode, 'book')
        assert.deepEqual(layoutModeCalls, ['book'])
      } else {
        for (const nextPercent of [60, 50]) {
          await act(async () => {
            const swapped = syncWordLayoutWithZoom(superdoc, { nextPercent })
            assert.equal(
              swapped,
              false,
              `totalPages=${scenario.totalPages} at ${nextPercent}% zoom must stay vertical`,
            )
          })
          assert.equal(layoutEl.dataset.wordLayoutMode, 'vertical')
          assert.deepEqual(layoutModeCalls, [])
        }
        assert.equal(
          layoutEl.querySelector('[role="status"]'),
          null,
          `totalPages=${scenario.totalPages} must not show two-page mode hint`,
        )
      }

      await act(async () => {
        root.unmount()
      })
    } finally {
      env.cleanup()
    }
  }
}

void runTests()
  .then(() => {
    console.log('PASS WordDocumentLayout no-clone and effect-managed state unit tests')
  })
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
