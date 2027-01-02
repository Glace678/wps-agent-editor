import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import {
  computeDragAutoScrollDelta,
  computeDropPlacement,
  computeMoveTargetIndex,
} from '../src/lightweight-office/utils/presentation-slide-reorder'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function testReorderIndexMath() {
  // Drop placement
  assert.equal(computeDropPlacement(10, 0, 100), 'before')
  assert.equal(computeDropPlacement(49, 0, 100), 'before')
  assert.equal(computeDropPlacement(50, 0, 100), 'after')
  assert.equal(computeDropPlacement(90, 0, 100), 'after')
  assert.equal(computeDropPlacement(10, 0, 0), 'before')

  // Moving backward: slide 3 -> before slide 1 => index 1
  assert.equal(computeMoveTargetIndex(3, { index: 1, placement: 'before' }, 4), 1)
  // Moving backward: slide 3 -> before slide 0 => index 0
  assert.equal(computeMoveTargetIndex(3, { index: 0, placement: 'before' }, 4), 0)
  // Moving backward: slide 3 -> after slide 0 => index 1
  assert.equal(computeMoveTargetIndex(3, { index: 0, placement: 'after' }, 4), 1)

  // Moving forward: slide 0 -> after slide 2 => index 2
  assert.equal(computeMoveTargetIndex(0, { index: 2, placement: 'after' }, 4), 2)
  // Moving forward: slide 0 -> after slide 3 => index 3
  assert.equal(computeMoveTargetIndex(0, { index: 3, placement: 'after' }, 4), 3)
  // Moving forward: slide 0 -> before slide 3 => index 2
  assert.equal(computeMoveTargetIndex(0, { index: 3, placement: 'before' }, 4), 2)

  // No-op drops (same visual position)
  assert.equal(computeMoveTargetIndex(1, { index: 1, placement: 'before' }, 4), null)
  assert.equal(computeMoveTargetIndex(1, { index: 1, placement: 'after' }, 4), null)
  assert.equal(computeMoveTargetIndex(1, { index: 2, placement: 'before' }, 4), null)
  assert.equal(computeMoveTargetIndex(1, { index: 0, placement: 'after' }, 4), null)

  // Boundary / invalid inputs
  assert.equal(computeMoveTargetIndex(0, { index: 0, placement: 'after' }, 1), null)
  assert.equal(computeMoveTargetIndex(-1, { index: 1, placement: 'before' }, 4), null)
  assert.equal(computeMoveTargetIndex(4, { index: 1, placement: 'before' }, 4), null)
  assert.equal(computeMoveTargetIndex(0, null, 4), null)

  // Auto-scroll near edges
  assert.ok(computeDragAutoScrollDelta(10, 0, 400) < 0)
  assert.equal(computeDragAutoScrollDelta(200, 0, 400), 0)
  assert.ok(computeDragAutoScrollDelta(390, 0, 400) > 0)
}

function createDomEnv() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  dom.window.HTMLElement.prototype.scrollIntoView = () => {}
  const observed = new Set()
  class MockIntersectionObserver {
    constructor(callback) {
      this.callback = callback
    }
    observe(target) {
      observed.add(target)
      this.callback([{ target, isIntersecting: true }], this)
    }
    unobserve(target) {
      observed.delete(target)
    }
    disconnect() {
      observed.clear()
    }
  }
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    IntersectionObserver: MockIntersectionObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const originals = new Map()
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  return {
    dom,
    observed,
    cleanup() {
      for (const [key, desc] of originals) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else Reflect.deleteProperty(globalThis, key)
      }
      dom.window.close()
    },
  }
}

function dispatchPointerEvent(dom, target, type, init) {
  const event = new dom.window.MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: init?.button ?? 0,
    clientX: init?.clientX ?? 40,
    clientY: init?.clientY ?? 0,
  })
  Object.defineProperty(event, 'pointerId', { value: init?.pointerId ?? 1 })
  target.dispatchEvent(event)
  return event
}

async function testNavigatorDragAndDrop() {
  const env = createDomEnv()
  try {
    const { PresentationSlideNavigator } = await import(
      '../src/lightweight-office/editors/PresentationSlideNavigator'
    )
    const container = env.dom.window.document.getElementById('root')
    const rootInstance = createRoot(container)
    const paneRef = { current: null }
    const mockViewer = {
      renderThumbnailToContainer: () => ({ ready: Promise.resolve(), dispose() {} }),
    }

    const moves = []
    const outline = [
      { title: 'Slide One', body: 'Body 1' },
      { title: 'Slide Two', body: 'Body 2' },
      { title: 'Slide Three', body: 'Body 3' },
      { title: 'Slide Four', body: 'Body 4' },
    ]

    const renderNav = async (sidebarView, canReorderSlides = true, slideCount = 4) => {
      await act(async () => {
        rootInstance.render(
          React.createElement(PresentationSlideNavigator, {
            thumbnailPaneRef: paneRef,
            thumbnailPaneStyle: {},
            sidebarView,
            setSidebarView: () => {},
            presentationOutline: outline.slice(0, slideCount),
            viewer: mockViewer,
            slideCount,
            currentSlide: 0,
            aspectRatio: 16 / 9,
            goToSlide: () => {},
            canReorderSlides,
            onMoveSlide: (from, to) => {
              moves.push([from, to])
            },
          }),
        )
      })
    }

    // 1. Thumbnail view pointer drag-and-drop: drag slide 4 (index 3) before slide 2 (index 1) -> (3, 1)
    await renderNav('slides', true, 4)
    assert.equal(env.observed.size, 4, 'All 4 thumbnails should be registered with IntersectionObserver')
    const thumbsPanel = container.querySelector('[data-testid="presentation-thumbnails"]')
    thumbsPanel.getBoundingClientRect = () => ({
      top: 0, bottom: 420, left: 0, right: 160, width: 160, height: 420, x: 0, y: 0, toJSON: () => ({}),
    })
    for (let i = 0; i < 4; i += 1) {
      const thumb = container.querySelector(`[data-testid="presentation-thumbnail-${i + 1}"]`)
      thumb.getBoundingClientRect = () => ({
        top: i * 100, bottom: (i + 1) * 100, left: 0, right: 150, width: 150, height: 100, x: 0, y: i * 100, toJSON: () => ({}),
      })
    }
    const thumb4 = container.querySelector('[data-testid="presentation-thumbnail-4"]')
    const thumb2 = container.querySelector('[data-testid="presentation-thumbnail-2"]')
    assert.equal(thumb4.getAttribute('draggable'), null, 'HTML5 draggable must be removed')
    assert.equal(thumb4.getAttribute('data-reorderable'), 'true')

    await act(async () => {
      dispatchPointerEvent(env.dom, thumb4, 'pointerdown', { clientX: 50, clientY: 350 })
      dispatchPointerEvent(env.dom, env.dom.window, 'pointermove', { clientX: 50, clientY: 120 })
    })
    assert.equal(thumb4.getAttribute('data-dragging'), 'true')
    assert.equal(thumb2.getAttribute('data-drop-indicator'), 'before')

    await act(async () => {
      dispatchPointerEvent(env.dom, env.dom.window, 'pointerup', { clientX: 50, clientY: 120 })
    })
    assert.deepEqual(moves, [[3, 1]])
    assert.equal(thumb4.getAttribute('data-dragging'), null)
    assert.equal(thumb2.getAttribute('data-drop-indicator'), null)
    assert.equal(env.observed.size, 4, 'IntersectionObserver mappings must not leak during drag')

    // 2. Escape cancels active drag and suppresses subsequent pointerup
    moves.length = 0
    await act(async () => {
      dispatchPointerEvent(env.dom, thumb4, 'pointerdown', { clientX: 50, clientY: 350 })
      dispatchPointerEvent(env.dom, env.dom.window, 'pointermove', { clientX: 50, clientY: 120 })
    })
    assert.equal(thumb2.getAttribute('data-drop-indicator'), 'before')
    await act(async () => {
      env.dom.window.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    assert.equal(thumb4.getAttribute('data-dragging'), null)
    assert.equal(thumb2.getAttribute('data-drop-indicator'), null)
    await act(async () => {
      dispatchPointerEvent(env.dom, env.dom.window, 'pointerup', { clientX: 50, clientY: 120 })
    })
    assert.deepEqual(moves, [], 'Cancelled drag must not invoke onMoveSlide')

    // 3. Outside drop (pointerup outside panel bounds) must not invoke onMoveSlide
    await act(async () => {
      dispatchPointerEvent(env.dom, thumb4, 'pointerdown', { clientX: 50, clientY: 350 })
      dispatchPointerEvent(env.dom, env.dom.window, 'pointermove', { clientX: 50, clientY: 120 })
      dispatchPointerEvent(env.dom, env.dom.window, 'pointermove', { clientX: 300, clientY: 120 })
      dispatchPointerEvent(env.dom, env.dom.window, 'pointerup', { clientX: 300, clientY: 120 })
    })
    assert.deepEqual(moves, [], 'Dropping outside list must not invoke onMoveSlide')

    // 4. Outline view pointer drag-and-drop: drag slide 1 (index 0) after slide 3 (index 2) -> (0, 2)
    await renderNav('outline', true, 4)
    const outlinePanel = container.querySelector('[data-testid="presentation-outline"]')
    outlinePanel.getBoundingClientRect = () => ({
      top: 80, bottom: 340, left: 0, right: 160, width: 160, height: 260, x: 0, y: 80, toJSON: () => ({}),
    })
    for (let i = 0; i < 4; i += 1) {
      const item = container.querySelector(`[data-testid="presentation-outline-slide-${i + 1}"]`)
      item.getBoundingClientRect = () => ({
        top: 80 + i * 60, bottom: 140 + i * 60, left: 0, right: 150, width: 150, height: 60, x: 0, y: 80 + i * 60, toJSON: () => ({}),
      })
    }
    const outline1 = container.querySelector('[data-testid="presentation-outline-slide-1"]')
    const outline3 = container.querySelector('[data-testid="presentation-outline-slide-3"]')
    assert.equal(outline1.getAttribute('draggable'), null, 'HTML5 draggable must be removed in outline view')
    assert.equal(outline1.getAttribute('data-reorderable'), 'true')
    await act(async () => {
      dispatchPointerEvent(env.dom, outline1, 'pointerdown', { clientX: 50, clientY: 100 })
      dispatchPointerEvent(env.dom, env.dom.window, 'pointermove', { clientX: 50, clientY: 250 })
    })
    assert.equal(outline3.getAttribute('data-drop-indicator'), 'after')
    await act(async () => {
      dispatchPointerEvent(env.dom, env.dom.window, 'pointerup', { clientX: 50, clientY: 250 })
    })
    assert.deepEqual(moves, [[0, 2]])

    // 5. Disabled when canReorderSlides is false or single slide
    moves.length = 0
    await renderNav('slides', false, 4)
    const disabledThumb = container.querySelector('[data-testid="presentation-thumbnail-1"]')
    assert.equal(disabledThumb.getAttribute('data-reorderable'), null)

    await renderNav('slides', true, 1)
    const singleThumb = container.querySelector('[data-testid="presentation-thumbnail-1"]')
    assert.equal(singleThumb.getAttribute('data-reorderable'), null)

    await act(async () => {
      rootInstance.unmount()
    })
  } finally {
    env.cleanup()
  }
}

function testViewerSourceContracts() {
  const viewerSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/PresentationViewer.tsx'),
    'utf8',
  )
  assert.ok(
    viewerSrc.includes('data-testid="presentation-move-slide-up"'),
    'PresentationViewer must render move-slide-up toolbar button',
  )
  assert.ok(
    viewerSrc.includes('data-testid="presentation-move-slide-down"'),
    'PresentationViewer must render move-slide-down toolbar button',
  )
  assert.ok(
    viewerSrc.includes('inline.hasDraft()') && viewerSrc.includes('await inline.commit()'),
    'PresentationViewer must commit pending inline draft before moving slides',
  )
  assert.ok(
    viewerSrc.includes("type: 'moveSlide'"),
    'PresentationViewer must invoke executeEditOperation with moveSlide',
  )
  assert.ok(
    viewerSrc.includes("event.key === 'ArrowUp' || event.key === 'ArrowDown'"),
    'PresentationViewer must handle keyboard shortcuts for moving slides',
  )
}

async function main() {
  testReorderIndexMath()
  await testNavigatorDragAndDrop()
  testViewerSourceContracts()
  console.log('Presentation slide reorder unit and component tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
