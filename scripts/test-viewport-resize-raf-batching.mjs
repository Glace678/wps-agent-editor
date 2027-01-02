/**
 * Deterministic unit + structural regressions for requestAnimationFrame batching
 * of ResizeObserver callbacks in usePdfViewport and useNotepadZoom.
 */
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

function createDomEnv({ withRaf = true } = {}) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  const resizeObservers = []
  let nextRafId = 1
  const pendingFrames = new Map()
  const cancelledRafIds = []
  let rafScheduleCount = 0

  class MockResizeObserver {
    constructor(callback) {
      this.record = { targets: new Set(), callback, disconnected: false }
      resizeObservers.push(this.record)
    }
    observe(target) {
      this.record.targets.add(target)
    }
    unobserve(target) {
      this.record.targets.delete(target)
    }
    disconnect() {
      this.record.disconnected = true
      this.record.targets.clear()
    }
  }

  const requestAnimationFrame = (cb) => {
    rafScheduleCount += 1
    const id = nextRafId++
    pendingFrames.set(id, cb)
    return id
  }

  const cancelAnimationFrame = (id) => {
    cancelledRafIds.push(id)
    pendingFrames.delete(id)
  }

  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    ResizeObserver: MockResizeObserver,
    requestAnimationFrame: withRaf ? requestAnimationFrame : undefined,
    cancelAnimationFrame: withRaf ? cancelAnimationFrame : undefined,
    IS_REACT_ACT_ENVIRONMENT: true,
  }

  const originals = new Map()
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    if (value === undefined) {
      delete globalThis[key]
    } else {
      Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
    }
  }
  Object.defineProperty(dom.window, 'ResizeObserver', {
    value: MockResizeObserver,
    configurable: true,
    writable: true,
  })

  const triggerResize = (target) => {
    for (const record of resizeObservers) {
      if (record.disconnected) continue
      if (target && !record.targets.has(target)) continue
      record.callback([], {})
    }
  }

  const flushNextFrame = () => {
    const entries = [...pendingFrames.entries()]
    pendingFrames.clear()
    for (const [, cb] of entries) {
      cb(performance.now())
    }
    return entries.length
  }

  const cleanup = () => {
    for (const [key, desc] of originals) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
    dom.window.close()
  }

  return {
    dom,
    resizeObservers,
    pendingFrames,
    cancelledRafIds,
    getRafScheduleCount: () => rafScheduleCount,
    resetRafScheduleCount: () => { rafScheduleCount = 0 },
    triggerResize,
    flushNextFrame,
    cleanup,
  }
}

async function testPdfViewportResizeBatching() {
  const env = createDomEnv({ withRaf: true })
  try {
    const { act, createElement, useRef } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { usePdfViewport } = await import('../src/lightweight-office/editors/use-pdf-viewport.ts')

    let currentWidth = 800
    let currentHeight = 600
    let clientWidthReads = 0
    let renderCount = 0
    let latestViewport = null
    let scrollEl = null

    const pages = [{ pageNumber: 1, width: 612, height: 792 }]

    function PdfHarness() {
      renderCount += 1
      const scrollRef = useRef(null)
      const currentPageRef = useRef(1)
      latestViewport = usePdfViewport({
        scrollRef,
        pages,
        currentPage: 1,
        currentPageRef,
        setCurrentPage: () => {},
        rotation: 0,
      })
      return createElement('div', {
        ref: (node) => {
          scrollRef.current = node
          if (node && node !== scrollEl) {
            scrollEl = node
            Object.defineProperty(node, 'clientWidth', {
              configurable: true,
              get() {
                clientWidthReads += 1
                return currentWidth
              },
            })
            Object.defineProperty(node, 'clientHeight', {
              configurable: true,
              get() {
                return currentHeight
              },
            })
          }
        },
      })
    }

    const container = document.getElementById('root')
    const root = createRoot(container)

    // Initial mount measures synchronously without scheduling a rAF.
    await act(async () => {
      root.render(createElement(PdfHarness))
    })
    assert.equal(clientWidthReads, 1, 'initial mount must measure clientWidth synchronously once')
    assert.equal(env.pendingFrames.size, 0, 'initial mount must not leave a pending rAF')
    assert.equal(latestViewport.viewportHeight, 600)

    // 30 rapid ResizeObserver callbacks within a single animation frame -> 1 rAF -> 1 measure & 1 setBox commit.
    clientWidthReads = 0
    renderCount = 0
    env.resetRafScheduleCount()

    await act(async () => {
      for (let i = 1; i <= 30; i += 1) {
        currentWidth = 800 + i * 10
        currentHeight = 600 + i * 5
        env.triggerResize(scrollEl)
      }
    })

    assert.equal(clientWidthReads, 0, '30 burst ResizeObserver callbacks must not read layout synchronously')
    assert.equal(renderCount, 0, '30 burst ResizeObserver callbacks must not call setBox synchronously')
    assert.equal(env.getRafScheduleCount(), 1, '30 burst callbacks must schedule exactly 1 rAF')
    assert.equal(env.pendingFrames.size, 1)

    await act(async () => {
      env.flushNextFrame()
    })

    assert.equal(clientWidthReads, 1, '30 burst callbacks must coalesce into 1 layout measurement')
    assert.equal(renderCount, 1, '30 burst callbacks must coalesce into 1 React setBox commit')
    assert.equal(latestViewport.viewportHeight, 750)

    // Subsequent animation frame still measures and commits.
    clientWidthReads = 0
    renderCount = 0
    currentWidth = 1200
    currentHeight = 900
    await act(async () => {
      env.triggerResize(scrollEl)
    })
    assert.equal(env.pendingFrames.size, 1, 'subsequent frame must schedule a fresh rAF')
    await act(async () => {
      env.flushNextFrame()
    })
    assert.equal(clientWidthReads, 1)
    assert.equal(renderCount, 1)
    assert.equal(latestViewport.viewportHeight, 900)

    // Unmount before pending rAF fires cancels the frame and disconnects observer without leaking.
    clientWidthReads = 0
    renderCount = 0
    currentWidth = 1400
    currentHeight = 1000
    const cancelledBefore = env.cancelledRafIds.length
    await act(async () => {
      env.triggerResize(scrollEl)
    })
    assert.equal(env.pendingFrames.size, 1)

    await act(async () => {
      root.unmount()
    })
    assert.equal(env.cancelledRafIds.length, cancelledBefore + 1, 'unmount must call cancelAnimationFrame')
    assert.equal(env.pendingFrames.size, 0, 'unmount must not leave pending rAF frames')
    assert.ok(env.resizeObservers.every((o) => o.disconnected), 'unmount must disconnect ResizeObserver')

    await act(async () => {
      env.flushNextFrame()
    })
    assert.equal(clientWidthReads, 0, 'cancelled frame must not read DOM after unmount')
    assert.equal(renderCount, 0, 'cancelled frame must not trigger setBox after unmount')
  } finally {
    env.cleanup()
  }
}

async function testPdfViewportFallbackWithoutRaf() {
  const env = createDomEnv({ withRaf: false })
  try {
    const { act, createElement, useRef } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { usePdfViewport } = await import('../src/lightweight-office/editors/use-pdf-viewport.ts')

    let currentWidth = 800
    let currentHeight = 600
    let latestViewport = null
    let scrollEl = null

    function PdfHarness() {
      const scrollRef = useRef(null)
      const currentPageRef = useRef(1)
      latestViewport = usePdfViewport({
        scrollRef,
        pages: [{ pageNumber: 1, width: 612, height: 792 }],
        currentPage: 1,
        currentPageRef,
        setCurrentPage: () => {},
        rotation: 0,
      })
      return createElement('div', {
        ref: (node) => {
          scrollRef.current = node
          if (node && node !== scrollEl) {
            scrollEl = node
            Object.defineProperty(node, 'clientWidth', { configurable: true, get: () => currentWidth })
            Object.defineProperty(node, 'clientHeight', { configurable: true, get: () => currentHeight })
          }
        },
      })
    }

    const container = document.getElementById('root')
    const root = createRoot(container)
    await act(async () => {
      root.render(createElement(PdfHarness))
    })
    assert.equal(latestViewport.viewportHeight, 600)

    currentWidth = 1000
    currentHeight = 720
    await act(async () => {
      env.triggerResize(scrollEl)
    })
    assert.equal(latestViewport.viewportHeight, 720, 'without requestAnimationFrame, ResizeObserver falls back synchronously')

    await act(async () => {
      root.unmount()
    })
  } finally {
    env.cleanup()
  }
}

async function testNotepadZoomResizeBatching() {
  const env = createDomEnv({ withRaf: true })
  try {
    const { act, createElement, useRef } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { useNotepadZoom } = await import('../src/lightweight-office/editors/use-notepad-zoom.ts')

    let currentWidth = 640
    let rectReads = 0
    let widthPropWrites = 0
    let viewportEl = null
    let textareaEl = null
    let previewEl = null

    function NotepadHarness({ wordWrap = true }) {
      const textareaRef = useRef(null)
      const previewRef = useRef(null)
      const editorRootRef = useRef(null)
      const zoomStatusRef = useRef(null)
      const notepadFontSizeRef = useRef(14)
      const wordWrapRef = useRef(wordWrap)
      wordWrapRef.current = wordWrap
      const editorViewportRef = useRef(null)
      const settingsOpenRef = useRef(false)

      useNotepadZoom({
        textareaRef,
        previewRef,
        editorRootRef,
        zoomStatusRef,
        notepadFontSizeRef,
        wordWrapRef,
        editorViewportRef,
        activeTabId: 'tab-1',
        loading: false,
        markdownView: 'syntax',
        settingsOpen: false,
        settingsOpenRef,
        wordWrap,
        fontSize: 14,
      })

      return createElement(
        'div',
        { ref: editorRootRef },
        createElement('span', { ref: zoomStatusRef }),
        createElement(
          'div',
          {
            ref: (node) => {
              editorViewportRef.current = node
              if (node && node !== viewportEl) {
                viewportEl = node
                node.getBoundingClientRect = () => {
                  rectReads += 1
                  return {
                    left: 0,
                    top: 0,
                    right: currentWidth,
                    bottom: 400,
                    width: currentWidth,
                    height: 400,
                    x: 0,
                    y: 0,
                    toJSON: () => ({}),
                  }
                }
                const origSetProperty = node.style.setProperty.bind(node.style)
                node.style.setProperty = (prop, value, priority) => {
                  if (prop === '--notepad-content-width') {
                    widthPropWrites += 1
                  }
                  return origSetProperty(prop, value, priority)
                }
              }
            },
          },
          createElement('textarea', {
            ref: (node) => {
              textareaRef.current = node
              if (node) textareaEl = node
            },
          }),
          createElement('div', {
            ref: (node) => {
              previewRef.current = node
              if (node) previewEl = node
            },
          }),
        ),
      )
    }

    const container = document.getElementById('root')
    const root = createRoot(container)

    // Initial useLayoutEffect runs syncViewportWidth synchronously.
    await act(async () => {
      root.render(createElement(NotepadHarness, { wordWrap: true }))
    })
    assert.equal(rectReads, 1, 'initial mount must read getBoundingClientRect synchronously once')
    assert.equal(widthPropWrites, 1, 'initial mount must write --notepad-content-width synchronously once')
    assert.equal(viewportEl.style.getPropertyValue('--notepad-content-width'), '640px')
    assert.equal(env.pendingFrames.size, 0, 'initial mount must not leave a pending rAF')

    // 30 rapid ResizeObserver callbacks in one animation frame -> 1 rAF -> 1 read & 1 CSS var write.
    rectReads = 0
    widthPropWrites = 0
    env.resetRafScheduleCount()
    textareaEl.scrollLeft = 48
    previewEl.scrollLeft = 32

    await act(async () => {
      for (let i = 1; i <= 30; i += 1) {
        currentWidth = 640 + i * 8
        env.triggerResize(viewportEl)
      }
    })

    assert.equal(rectReads, 0, '30 burst ResizeObserver callbacks must not read getBoundingClientRect synchronously')
    assert.equal(widthPropWrites, 0, '30 burst ResizeObserver callbacks must not write --notepad-content-width synchronously')
    assert.equal(env.getRafScheduleCount(), 1, '30 burst callbacks must schedule exactly 1 rAF')
    assert.equal(env.pendingFrames.size, 1)

    await act(async () => {
      env.flushNextFrame()
    })

    assert.equal(rectReads, 1, '30 burst callbacks must coalesce into 1 getBoundingClientRect read')
    assert.equal(widthPropWrites, 1, '30 burst callbacks must coalesce into 1 --notepad-content-width write')
    assert.equal(viewportEl.style.getPropertyValue('--notepad-content-width'), '880px')
    assert.equal(textareaEl.scrollLeft, 0, 'wordWrap must still reset textarea scrollLeft to 0 on coalesced resize')
    assert.equal(previewEl.scrollLeft, 0, 'wordWrap must still reset preview scrollLeft to 0 on coalesced resize')

    // Subsequent frame with wordWrap=false updates width without resetting scrollLeft.
    await act(async () => {
      root.render(createElement(NotepadHarness, { wordWrap: false }))
    })
    rectReads = 0
    widthPropWrites = 0
    textareaEl.scrollLeft = 75
    previewEl.scrollLeft = 60
    currentWidth = 960
    await act(async () => {
      env.triggerResize(viewportEl)
    })
    assert.equal(env.pendingFrames.size, 1)
    await act(async () => {
      env.flushNextFrame()
    })
    assert.equal(rectReads, 1)
    assert.equal(widthPropWrites, 1)
    assert.equal(viewportEl.style.getPropertyValue('--notepad-content-width'), '960px')
    assert.equal(textareaEl.scrollLeft, 75, 'wordWrap=false must preserve textarea scrollLeft')
    assert.equal(previewEl.scrollLeft, 60, 'wordWrap=false must preserve preview scrollLeft')

    // Unmount before pending rAF fires cancels the frame and disconnects observer cleanly.
    rectReads = 0
    widthPropWrites = 0
    currentWidth = 1120
    const cancelledBefore = env.cancelledRafIds.length
    await act(async () => {
      env.triggerResize(viewportEl)
    })
    assert.equal(env.pendingFrames.size, 1)

    await act(async () => {
      root.unmount()
    })
    assert.equal(env.cancelledRafIds.length, cancelledBefore + 1, 'unmount must call cancelAnimationFrame')
    assert.equal(env.pendingFrames.size, 0, 'unmount must not leave pending rAF frames')
    assert.ok(env.resizeObservers.every((o) => o.disconnected), 'unmount must disconnect ResizeObserver')

    await act(async () => {
      env.flushNextFrame()
    })
    assert.equal(rectReads, 0, 'cancelled frame must not read DOM after unmount')
    assert.equal(widthPropWrites, 0, 'cancelled frame must not write --notepad-content-width after unmount')
  } finally {
    env.cleanup()
  }
}

async function testNotepadZoomFallbackWithoutRaf() {
  const env = createDomEnv({ withRaf: false })
  try {
    const { act, createElement, useRef } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { useNotepadZoom } = await import('../src/lightweight-office/editors/use-notepad-zoom.ts')

    let currentWidth = 500
    let viewportEl = null

    function NotepadHarness() {
      const textareaRef = useRef(null)
      const previewRef = useRef(null)
      const editorRootRef = useRef(null)
      const zoomStatusRef = useRef(null)
      const notepadFontSizeRef = useRef(14)
      const wordWrapRef = useRef(true)
      const editorViewportRef = useRef(null)
      const settingsOpenRef = useRef(false)

      useNotepadZoom({
        textareaRef,
        previewRef,
        editorRootRef,
        zoomStatusRef,
        notepadFontSizeRef,
        wordWrapRef,
        editorViewportRef,
        activeTabId: 'tab-2',
        loading: false,
        markdownView: 'syntax',
        settingsOpen: false,
        settingsOpenRef,
        wordWrap: true,
        fontSize: 14,
      })

      return createElement(
        'div',
        { ref: editorRootRef },
        createElement('span', { ref: zoomStatusRef }),
        createElement('div', {
          ref: (node) => {
            editorViewportRef.current = node
            if (node && node !== viewportEl) {
              viewportEl = node
              node.getBoundingClientRect = () => ({
                left: 0,
                top: 0,
                right: currentWidth,
                bottom: 400,
                width: currentWidth,
                height: 400,
                x: 0,
                y: 0,
                toJSON: () => ({}),
              })
            }
          },
        }),
      )
    }

    const container = document.getElementById('root')
    const root = createRoot(container)
    await act(async () => {
      root.render(createElement(NotepadHarness))
    })
    assert.equal(viewportEl.style.getPropertyValue('--notepad-content-width'), '500px')

    currentWidth = 777.5
    await act(async () => {
      env.triggerResize(viewportEl)
    })
    assert.equal(
      viewportEl.style.getPropertyValue('--notepad-content-width'),
      '777.5px',
      'without requestAnimationFrame, ResizeObserver falls back synchronously',
    )

    await act(async () => {
      root.unmount()
    })
  } finally {
    env.cleanup()
  }
}

async function main() {
  await testPdfViewportResizeBatching()
  await testPdfViewportFallbackWithoutRaf()
  await testNotepadZoomResizeBatching()
  await testNotepadZoomFallbackWithoutRaf()
  console.log('PASS viewport ResizeObserver rAF batching tests')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
