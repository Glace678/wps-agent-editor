/**
 * Deterministic unit + structural regressions for requestAnimationFrame coalescing
 * of resize and mutation layout reads in PresentationInlineField and NotepadCommandBar.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { PresentationFileSession } from '../src/lightweight-office/utils/presentation-file-session.ts'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeShape(id, text, x, y, w, h) {
  return {
    id,
    nodeType: 'shape',
    position: { x, y },
    size: { w, h },
    textBody: {
      paragraphs: [{ runs: [{ text }] }],
    },
  }
}

function makeViewer(slides, width = 960, height = 540) {
  return {
    slideWidth: width,
    slideHeight: height,
    presentationData: {
      width,
      height,
      slides: slides.map((slide, index) => ({ index, ...slide })),
      masters: new Map(),
      layouts: new Map(),
      themes: new Map(),
      slideToLayout: new Map(),
      layoutToMaster: new Map(),
      masterToTheme: new Map(),
      media: new Map(),
      charts: new Map(),
      isWps: false,
    },
  }
}

function createDomEnv({ withRaf = true } = {}) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  const resizeObservers = []
  const mutationObservers = []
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

  class MockMutationObserver {
    constructor(callback) {
      this.record = { targets: new Set(), callback, disconnected: false }
      mutationObservers.push(this.record)
    }
    observe(target) {
      this.record.targets.add(target)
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

  let windowResizeListenerCount = 0
  const origAddEventListener = dom.window.addEventListener.bind(dom.window)
  const origRemoveEventListener = dom.window.removeEventListener.bind(dom.window)
  dom.window.addEventListener = (type, listener, options) => {
    if (type === 'resize') windowResizeListenerCount += 1
    return origAddEventListener(type, listener, options)
  }
  dom.window.removeEventListener = (type, listener, options) => {
    if (type === 'resize') windowResizeListenerCount -= 1
    return origRemoveEventListener(type, listener, options)
  }

  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    MutationObserver: MockMutationObserver,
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
  Object.defineProperty(dom.window, 'MutationObserver', {
    value: MockMutationObserver,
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

  const triggerMutation = (target) => {
    for (const record of mutationObservers) {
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
    mutationObservers,
    pendingFrames,
    cancelledRafIds,
    getRafScheduleCount: () => rafScheduleCount,
    resetRafScheduleCount: () => { rafScheduleCount = 0 },
    getWindowResizeListenerCount: () => windowResizeListenerCount,
    triggerResize,
    triggerMutation,
    flushNextFrame,
    cleanup,
  }
}

async function testPresentationInlineFieldCoalescing() {
  const env = createDomEnv({ withRaf: true })
  try {
    const { act, createElement, useRef } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { PresentationInlineField, usePresentationInlineField } = await import(
      '../src/lightweight-office/editors/PresentationInlineField.tsx'
    )

    let slideRect = { left: 0, top: 0, width: 960, height: 540, right: 960, bottom: 540 }
    let getBoundingClientRectCalls = 0
    let latestField = null
    let slideEl = null
    let hostEl = null

    const attachRectSpy = (el) => {
      el.getBoundingClientRect = () => {
        getBoundingClientRectCalls += 1
        return { ...slideRect, x: slideRect.left, y: slideRect.top, toJSON: () => ({}) }
      }
      return el
    }

    function Harness(props) {
      const viewerRef = useRef(props.viewer)
      viewerRef.current = props.viewer
      const slideHostRef = useRef(null)
      const field = usePresentationInlineField({
        viewer: props.viewer,
        viewerRef,
        slideHostRef,
        file: props.file,
        currentSlide: props.currentSlide,
        loading: false,
        editBusy: false,
        isPresenting: props.isPresenting ?? false,
        executeEditOperation: async () => ({ ok: true }),
      })
      latestField = field
      return createElement(
        'div',
        { className: 'relative' },
        createElement('div', {
          ref: (node) => {
            slideHostRef.current = node
            hostEl = node
            if (node && !node.firstElementChild) {
              const wrapper = document.createElement('div')
              const slide = attachRectSpy(document.createElement('div'))
              wrapper.appendChild(slide)
              node.appendChild(wrapper)
              slideEl = slide
            }
          },
          onMouseDown: field.onSlideHostMouseDown,
        }),
        createElement(PresentationInlineField, { field }),
      )
    }

    const file = new PresentationFileSession('/mock/raf-coalesce.pptx')
    const viewer = makeViewer([{ nodes: [makeShape('s1', 'Title', 100, 50, 300, 100)] }], 960, 540)
    const container = document.getElementById('root')
    const root = createRoot(container)

    let currentProps = { viewer, file, currentSlide: 0, isPresenting: false }
    const render = async (patch) => {
      if (patch) currentProps = { ...currentProps, ...patch }
      await act(async () => {
        root.render(createElement(Harness, currentProps))
      })
    }

    await render()

    // Activate inline overlay: initial mount measures synchronously without waiting for rAF.
    await act(async () => {
      latestField.onSlideHostMouseDown({
        clientX: 150,
        clientY: 80,
        target: slideEl,
        preventDefault() {},
      })
    })
    assert.equal(env.pendingFrames.size, 0, 'initial mount measurement must be synchronous')
    assert.equal(latestField.metrics?.left, 100)
    assert.equal(latestField.metrics?.width, 300)

    // 20 rapid mixed ResizeObserver, MutationObserver, and window.resize events in one frame.
    getBoundingClientRectCalls = 0
    env.resetRafScheduleCount()
    slideRect = { left: 0, top: 0, width: 1440, height: 810, right: 1440, bottom: 810 }

    await act(async () => {
      for (let i = 0; i < 20; i += 1) {
        if (i % 3 === 0) env.triggerResize(slideEl)
        else if (i % 3 === 1) env.triggerMutation(hostEl)
        else window.dispatchEvent(new Event('resize'))
      }
    })

    assert.equal(getBoundingClientRectCalls, 0, 'burst events must not read layout synchronously')
    assert.equal(env.getRafScheduleCount(), 1, '20 burst events must schedule exactly 1 rAF')
    assert.equal(env.pendingFrames.size, 1)

    await act(async () => {
      env.flushNextFrame()
    })

    assert.equal(getBoundingClientRectCalls, 1, '20 burst events must coalesce into 1 getBoundingClientRect() read')
    assert.equal(latestField.metrics?.left, 150)
    assert.equal(latestField.metrics?.width, 450)

    // Subsequent frame still measures and updates geometry.
    getBoundingClientRectCalls = 0
    slideRect = { left: 0, top: 0, width: 1920, height: 1080, right: 1920, bottom: 1080 }
    await act(async () => {
      env.triggerResize(slideEl)
    })
    assert.equal(env.pendingFrames.size, 1, 'next frame must schedule a fresh rAF')
    await act(async () => {
      env.flushNextFrame()
    })
    assert.equal(getBoundingClientRectCalls, 1)
    assert.equal(latestField.metrics?.left, 200)
    assert.equal(latestField.metrics?.width, 600)

    // Slide node swap during DOM mutation rebinds ResizeObserver immediately before frame runs.
    const oldSlide = slideEl
    const newSlide = attachRectSpy(document.createElement('div'))
    hostEl.firstElementChild.replaceChild(newSlide, oldSlide)
    slideEl = newSlide
    getBoundingClientRectCalls = 0
    slideRect = { left: 0, top: 0, width: 480, height: 270, right: 480, bottom: 270 }

    await act(async () => {
      env.triggerMutation(hostEl)
    })

    const activeObs = env.resizeObservers.filter((o) => !o.disconnected)
    assert.ok(activeObs.some((o) => o.targets.has(newSlide) && !o.targets.has(oldSlide)),
      'MutationObserver must rebind ResizeObserver to swapped slide element immediately')
    assert.equal(getBoundingClientRectCalls, 0, 'slide swap measurement must still coalesce into rAF')

    await act(async () => {
      env.flushNextFrame()
    })
    assert.equal(getBoundingClientRectCalls, 1)
    assert.equal(latestField.metrics?.left, 50)
    assert.equal(latestField.metrics?.width, 150)

    // Cleanup on overlay deactivation cancels pending rAF and prevents layout reads / state updates.
    getBoundingClientRectCalls = 0
    const cancelledBefore = env.cancelledRafIds.length
    await act(async () => {
      env.triggerResize(slideEl)
    })
    assert.equal(env.pendingFrames.size, 1)
    await render({ isPresenting: true })
    assert.equal(env.cancelledRafIds.length, cancelledBefore + 1, 'cleanup must call cancelAnimationFrame')
    assert.equal(env.pendingFrames.size, 0, 'pending rAF must be removed on cleanup')
    await act(async () => {
      env.flushNextFrame()
    })
    assert.equal(getBoundingClientRectCalls, 0, 'cancelled frame must not call getBoundingClientRect')

    await act(async () => {
      root.unmount()
    })
  } finally {
    env.cleanup()
  }
}

async function testNotepadCommandBarFormattingTierCoalescing() {
  const env = createDomEnv({ withRaf: true })
  try {
    const { act, createElement, useRef } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { useFormattingTier } = await import(
      '../src/lightweight-office/editors/NotepadCommandBar.tsx'
    )

    let currentWidth = 800
    let clientWidthReads = 0
    let latestTier = -1
    let barEl = null

    function TierHarness({ layoutKey }) {
      const ref = useRef(null)
      latestTier = useFormattingTier(ref, layoutKey)
      return createElement('div', {
        ref: (node) => {
          ref.current = node
          if (node && node !== barEl) {
            barEl = node
            Object.defineProperty(node, 'clientWidth', {
              configurable: true,
              get() {
                clientWidthReads += 1
                return currentWidth
              },
            })
          }
        },
        'data-tier': String(latestTier),
      })
    }

    const container = document.getElementById('root')
    const root = createRoot(container)

    await act(async () => {
      root.render(createElement(TierHarness, { layoutKey: 'zh-CN' }))
    })

    // Initial useLayoutEffect measurement is synchronous.
    assert.equal(latestTier, 6)
    assert.equal(clientWidthReads, 1, 'initial mount must read clientWidth synchronously once')
    assert.equal(env.pendingFrames.size, 0)
    assert.equal(
      env.getWindowResizeListenerCount(),
      0,
      'useFormattingTier must not register a redundant window.resize listener',
    )

    // 20 rapid ResizeObserver callbacks in one frame -> 1 rAF -> 1 clientWidth read.
    clientWidthReads = 0
    env.resetRafScheduleCount()
    currentWidth = 500 // tier 2

    await act(async () => {
      for (let i = 0; i < 20; i += 1) {
        env.triggerResize(barEl)
      }
    })

    assert.equal(clientWidthReads, 0, 'burst ResizeObserver events must not read clientWidth synchronously')
    assert.equal(env.getRafScheduleCount(), 1, '20 burst events must schedule exactly 1 rAF')
    assert.equal(env.pendingFrames.size, 1)

    await act(async () => {
      env.flushNextFrame()
    })

    assert.equal(clientWidthReads, 1, '20 burst events must coalesce into 1 clientWidth read')
    assert.equal(latestTier, 2)

    // Subsequent frame updates tier, and width 0 preserves last good tier.
    clientWidthReads = 0
    currentWidth = 0
    await act(async () => {
      env.triggerResize(barEl)
      env.flushNextFrame()
    })
    assert.equal(clientWidthReads, 1)
    assert.equal(latestTier, 2, 'zero-width detached frame must preserve previous tier')

    clientWidthReads = 0
    currentWidth = 400 // tier 0
    await act(async () => {
      env.triggerResize(barEl)
      env.flushNextFrame()
    })
    assert.equal(clientWidthReads, 1)
    assert.equal(latestTier, 0)

    // Unmount cancels pending rAF and prevents layout reads / state updates.
    clientWidthReads = 0
    currentWidth = 800
    const cancelledBefore = env.cancelledRafIds.length
    await act(async () => {
      env.triggerResize(barEl)
    })
    assert.equal(env.pendingFrames.size, 1)

    await act(async () => {
      root.unmount()
    })
    assert.equal(env.cancelledRafIds.length, cancelledBefore + 1, 'unmount must call cancelAnimationFrame')
    assert.equal(env.pendingFrames.size, 0)
    await act(async () => {
      env.flushNextFrame()
    })
    assert.equal(clientWidthReads, 0, 'cancelled frame must not read clientWidth after unmount')
    assert.equal(latestTier, 0, 'unmounted hook must not update tier')
  } finally {
    env.cleanup()
  }
}

async function testFallbackWithoutRequestAnimationFrame() {
  const env = createDomEnv({ withRaf: false })
  try {
    const { act, createElement, useRef } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { useFormattingTier } = await import(
      '../src/lightweight-office/editors/NotepadCommandBar.tsx'
    )

    let currentWidth = 800
    let latestTier = -1
    let barEl = null

    function TierHarness() {
      const ref = useRef(null)
      latestTier = useFormattingTier(ref, 'en-US')
      return createElement('div', {
        ref: (node) => {
          ref.current = node
          if (node && node !== barEl) {
            barEl = node
            Object.defineProperty(node, 'clientWidth', {
              configurable: true,
              get: () => currentWidth,
            })
          }
        },
      })
    }

    const container = document.getElementById('root')
    const root = createRoot(container)
    await act(async () => {
      root.render(createElement(TierHarness))
    })
    assert.equal(latestTier, 6)

    currentWidth = 450 // tier 1
    await act(async () => {
      env.triggerResize(barEl)
    })
    assert.equal(latestTier, 1, 'when requestAnimationFrame is unavailable, ResizeObserver falls back directly')

    await act(async () => {
      root.unmount()
    })
  } finally {
    env.cleanup()
  }
}

function testSourceGuards() {
  const commandBarSrc = fs.readFileSync(
    path.join(rootDir, 'src/lightweight-office/editors/NotepadCommandBar.tsx'),
    'utf8',
  )
  assert.doesNotMatch(
    commandBarSrc,
    /window\.addEventListener\(['"]resize['"]/,
    'NotepadCommandBar.tsx must not attach a redundant window.resize listener',
  )
  assert.doesNotMatch(
    commandBarSrc,
    /window\.removeEventListener\(['"]resize['"]/,
    'NotepadCommandBar.tsx must not reference window.removeEventListener("resize", ...)',
  )
}

async function main() {
  testSourceGuards()
  await testPresentationInlineFieldCoalescing()
  await testNotepadCommandBarFormattingTierCoalescing()
  await testFallbackWithoutRequestAnimationFrame()
  console.log('Resize and mutation rAF coalescing tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
