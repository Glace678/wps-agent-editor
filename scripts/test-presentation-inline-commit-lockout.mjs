import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { PresentationFileSession } from '../src/lightweight-office/utils/presentation-file-session.ts'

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

function createDomEnv() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })

  class MockResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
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
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: MockResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  }

  const originals = new Map()
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  Object.defineProperty(dom.window, 'ResizeObserver', {
    value: MockResizeObserver,
    configurable: true,
    writable: true,
  })

  const cleanup = () => {
    for (const [key, desc] of originals) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
    dom.window.close()
  }

  return { dom, cleanup }
}

async function mountHarness(initialProps) {
  const { act, createElement, useLayoutEffect, useRef } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { PresentationInlineField, usePresentationInlineField } = await import(
    '../src/lightweight-office/editors/PresentationInlineField.tsx'
  )

  const slideRect = { left: 0, top: 0, width: 960, height: 540, right: 960, bottom: 540 }
  let latestField = null
  let slideEl = null
  let ancestorEl = null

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
      loading: props.loading ?? false,
      editBusy: props.editBusy ?? false,
      isPresenting: props.isPresenting ?? false,
      executeEditOperation: props.executeEditOperation,
    })
    latestField = field

    useLayoutEffect(() => {
      props.onLayout?.({ field, slideEl })
    })

    return createElement(
      'div',
      {
        className: 'relative',
        ref: (node) => { ancestorEl = node },
        onKeyDown: props.onAncestorKeyDown,
      },
      createElement(
        'div',
        {
          ref: (node) => {
            slideHostRef.current = node
            if (node && !node.firstElementChild) {
              const wrapper = document.createElement('div')
              const slide = document.createElement('div')
              slide.getBoundingClientRect = () => ({
                ...slideRect,
                x: slideRect.left,
                y: slideRect.top,
                toJSON: () => ({}),
              })
              wrapper.appendChild(slide)
              node.appendChild(wrapper)
              slideEl = slide
            }
          },
          'data-testid': 'presentation-slide-host',
          onMouseDown: field.onSlideHostMouseDown,
        },
      ),
      createElement(PresentationInlineField, { field }),
    )
  }

  const container = document.getElementById('root')
  const root = createRoot(container)
  let currentProps = { ...initialProps }

  const render = async (patch) => {
    if (patch) currentProps = { ...currentProps, ...patch }
    await act(async () => {
      root.render(createElement(Harness, currentProps))
    })
  }

  await render()

  return {
    act,
    render,
    getField: () => latestField,
    getSlideEl: () => slideEl,
    getAncestorEl: () => ancestorEl,
    getContainer: () => container,
    clickSlideAt: async (clientX, clientY) => {
      let prevented = false
      await act(async () => {
        latestField.onSlideHostMouseDown({
          clientX,
          clientY,
          target: slideEl,
          preventDefault() { prevented = true },
        })
      })
      return { prevented }
    },
    unmount: async () => {
      await act(async () => {
        root.unmount()
      })
    },
  }
}

async function testCrossSlideFailedCommitDoesNotLockOutNewSlide() {
  const env = createDomEnv()
  try {
    const file = new PresentationFileSession('/mock/cross-slide-fail.pptx')
    const viewer = makeViewer([
      { nodes: [makeShape('s0-shape', 'Slide 0 original', 50, 50, 300, 100)] },
      { nodes: [makeShape('s1-shape', 'Slide 1 original', 50, 50, 300, 100)] },
    ])

    const ops = []
    let shouldFail = true
    const harness = await mountHarness({
      viewer,
      file,
      currentSlide: 0,
      executeEditOperation: async (op) => {
        ops.push(op)
        return shouldFail ? null : { ok: true }
      },
    })

    await harness.clickSlideAt(100, 80)
    await harness.act(async () => {
      harness.getField().change('Slide 0 dirty draft')
    })

    // Switch to slide 1 while commit fails
    await harness.render({ currentSlide: 1 })
    assert.equal(ops.length, 1, 'switching slides should attempt to commit old slide draft once')
    assert.equal(ops[0].slideIndex, 0)
    assert.equal(ops[0].nodeId, 's0-shape')
    assert.equal(harness.getContainer().querySelector('textarea'), null, 'overlay must be hidden on new slide')
    assert.equal(harness.getField().hasDraft(), false, 'failed hidden cross-slide draft must be cleared')

    // beforeSaveRef calls commit(); it must not stay blocked by the hidden old-slide draft
    await harness.act(async () => {
      const committed = await harness.getField().commit()
      assert.equal(committed, true, 'commit() must not stay blocked after hidden cross-slide failure')
    })

    // Clicking a shape on slide 1 must open slide 1 editor instead of retrying slide 0 and locking out
    shouldFail = false
    await harness.clickSlideAt(100, 80)
    const textarea = harness.getContainer().querySelector('textarea')
    assert.ok(textarea, 'clicking shape on slide 1 must open inline editor instead of being locked out')
    assert.equal(textarea.value, 'Slide 1 original')
    assert.equal(harness.getField().editKey, '1:slides/1/nodes/s1-shape#0')
    assert.equal(ops.length, 1, 'clicking shape on slide 1 must not retry failed slide 0 commit')

    await harness.unmount()
  } finally {
    env.cleanup()
  }
}

async function testCrossSlideBusyAndPresentingFailureCleansUpHiddenDraft() {
  const env = createDomEnv()
  try {
    const file = new PresentationFileSession('/mock/cross-slide-busy.pptx')
    const viewer = makeViewer([
      { nodes: [makeShape('s0-shape', 'Slide 0 text', 50, 50, 300, 100)] },
      { nodes: [makeShape('s1-shape', 'Slide 1 text', 50, 50, 300, 100)] },
    ])

    const ops = []
    const harness = await mountHarness({
      viewer,
      file,
      currentSlide: 0,
      editBusy: false,
      executeEditOperation: async (op) => {
        ops.push(op)
        return null
      },
    })

    // 1. Switch slide while editBusy is true -> commit enqueues executeEditOperation (no editBusy early bailout),
    //    and because executeEditOperation returns null here, the failed hidden draft is still cleaned up.
    await harness.clickSlideAt(100, 80)
    await harness.act(async () => {
      harness.getField().change('Dirty while busy')
    })
    await harness.render({ currentSlide: 1, editBusy: true })
    await harness.render({ editBusy: false })

    assert.equal(ops.length, 1, 'switching slides while editBusy is true must enqueue commit instead of dropping early')
    assert.equal(harness.getField().hasDraft(), false, 'hidden draft after busy slide switch failure must be cleared')
    await harness.clickSlideAt(100, 80)
    const slide1Textarea = harness.getContainer().querySelector('textarea')
    assert.ok(slide1Textarea, 'new slide shape must be editable after busy slide switch')
    assert.equal(slide1Textarea.value, 'Slide 1 text')

    // 2. Start presenting while commit fails -> hidden draft must be cleared
    await harness.act(async () => {
      harness.getField().change('Dirty before presenting')
    })
    await harness.render({ isPresenting: true })
    assert.equal(ops.length, 2, 'starting presentation should attempt commit once')
    assert.equal(harness.getField().hasDraft(), false, 'hidden draft after failed presentation commit must be cleared')

    await harness.render({ isPresenting: false })
    await harness.clickSlideAt(100, 80)
    const reopenedTextarea = harness.getContainer().querySelector('textarea')
    assert.ok(reopenedTextarea, 'exiting presentation should allow editing again without lockout')
    assert.equal(reopenedTextarea.value, 'Slide 1 text')

    await harness.unmount()
  } finally {
    env.cleanup()
  }
}

async function testSameSlideFailedCommitStillPreservesVisibleDraft() {
  const env = createDomEnv()
  try {
    const file = new PresentationFileSession('/mock/same-slide-fail.pptx')
    const viewer = makeViewer([
      { nodes: [makeShape('shape-1', 'Original', 50, 50, 300, 100)] },
    ])

    const harness = await mountHarness({
      viewer,
      file,
      currentSlide: 0,
      executeEditOperation: async () => null,
    })

    await harness.clickSlideAt(100, 80)
    await harness.act(async () => {
      harness.getField().change('Keep visible on failure')
    })
    await harness.act(async () => {
      const ok = await harness.getField().commit()
      assert.equal(ok, false)
    })

    const textarea = harness.getContainer().querySelector('textarea')
    assert.ok(textarea, 'same-slide failed commit must keep textarea visible')
    assert.equal(textarea.value, 'Keep visible on failure')
    assert.equal(harness.getField().hasDraft(), true)

    await harness.unmount()
  } finally {
    env.cleanup()
  }
}

async function testCrossSlideSameNodeIdTriggersSlideIndexGuard() {
  const env = createDomEnv()
  try {
    const file = new PresentationFileSession('/mock/same-node-id.pptx')
    const viewer = makeViewer([
      { nodes: [makeShape('2', 'Slide 0 Title', 50, 50, 300, 100)] },
      { nodes: [makeShape('2', 'Slide 1 Title', 50, 50, 300, 100)] },
    ])

    const ops = []
    let triggeredLayoutClick = false
    let layoutClickPrevented = false

    const harness = await mountHarness({
      viewer,
      file,
      currentSlide: 0,
      executeEditOperation: async (op) => {
        ops.push(op)
        return null
      },
    })

    await harness.clickSlideAt(100, 80)
    await harness.act(async () => {
      harness.getField().change('Slide 0 Modified Title')
    })

    // Fire onSlideHostMouseDown for slide 1's nodeId="2" during layout effect (before passive
    // slide-change effect runs) so selection.current still points to slide 0 with the same nodeId="2".
    await harness.render({
      currentSlide: 1,
      onLayout: ({ field, slideEl }) => {
        if (!triggeredLayoutClick) {
          triggeredLayoutClick = true
          field.onSlideHostMouseDown({
            clientX: 100,
            clientY: 80,
            target: slideEl,
            preventDefault() { layoutClickPrevented = true },
          })
        }
      },
    })

    assert.equal(layoutClickPrevented, true, 'cross-slide click on same nodeId must hit slideIndex guard')
    assert.equal(ops.length, 1, 'cross-slide click on same nodeId must attempt committing slide 0 draft instead of silently overwriting')
    assert.deepEqual(ops[0], {
      type: 'updateNodeText',
      slideIndex: 0,
      nodeId: '2',
      occurrence: 0,
      text: 'Slide 0 Modified Title',
    })
    // Because slide 0 commit failed while hidden on slide 1, stale state is cleaned up rather than locking slide 1
    assert.equal(harness.getContainer().querySelector('textarea'), null)
    assert.equal(harness.getField().hasDraft(), false)

    // Subsequent click on slide 1's nodeId="2" opens slide 1 cleanly
    await harness.render({ onLayout: undefined })
    await harness.clickSlideAt(100, 80)
    const textarea = harness.getContainer().querySelector('textarea')
    assert.ok(textarea, 'slide 1 title should open cleanly after stale slide 0 draft is cleared')
    assert.equal(textarea.value, 'Slide 1 Title')
    assert.equal(harness.getField().editKey, '1:slides/1/nodes/2#0')

    await harness.unmount()
  } finally {
    env.cleanup()
  }
}

async function testSwitchingShapesReplacesTextareaDomInstanceViaKey() {
  const env = createDomEnv()
  try {
    const file = new PresentationFileSession('/mock/textarea-key.pptx')
    const viewer = makeViewer([
      {
        nodes: [
          makeShape('shape-a', 'First shape', 40, 40, 200, 80),
          makeShape('shape-b', 'Second shape', 320, 40, 200, 80),
        ],
      },
    ])

    const harness = await mountHarness({
      viewer,
      file,
      currentSlide: 0,
      executeEditOperation: async () => ({ ok: true }),
    })

    await harness.clickSlideAt(100, 70)
    const textareaA = harness.getContainer().querySelector('textarea')
    assert.ok(textareaA, 'first shape textarea should mount')
    assert.equal(harness.getField().editKey, '0:slides/0/nodes/shape-a#0')

    // Switch directly to shape-b without editing shape-a (close() + setEdit() in same batch)
    await harness.clickSlideAt(380, 70)
    const textareaB = harness.getContainer().querySelector('textarea')
    assert.ok(textareaB, 'second shape textarea should mount')
    assert.equal(harness.getField().editKey, '0:slides/0/nodes/shape-b#0')
    assert.equal(textareaB.value, 'Second shape')
    assert.notEqual(textareaB, textareaA, 'switching shapes must remount textarea DOM node via key')

    await harness.unmount()
  } finally {
    env.cleanup()
  }
}

async function testImeComposingKeydownDoesNotBubbleToAncestors() {
  const env = createDomEnv()
  try {
    const file = new PresentationFileSession('/mock/ime-bubble.pptx')
    const viewer = makeViewer([
      { nodes: [makeShape('shape-1', 'Hello', 50, 50, 300, 100)] },
    ])

    const ancestorReactEvents = []
    const ancestorDomEvents = []
    const harness = await mountHarness({
      viewer,
      file,
      currentSlide: 0,
      executeEditOperation: async () => ({ ok: true }),
      onAncestorKeyDown: (event) => {
        ancestorReactEvents.push(event.key)
      },
    })

    const onDocumentKeyDown = (event) => {
      ancestorDomEvents.push(event.key)
    }
    document.addEventListener('keydown', onDocumentKeyDown)
    try {
      await harness.clickSlideAt(100, 80)
      const textarea = harness.getContainer().querySelector('textarea')
      assert.ok(textarea, 'textarea must be mounted')

      // Dispatch IME composing Enter, Escape, and Process keydowns
      await harness.act(async () => {
        const enterEvent = new KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
          isComposing: true,
        })
        textarea.dispatchEvent(enterEvent)

        const escapeEvent = new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
          isComposing: true,
        })
        textarea.dispatchEvent(escapeEvent)

        const processEvent = new KeyboardEvent('keydown', {
          key: 'Process',
          bubbles: true,
          cancelable: true,
        })
        textarea.dispatchEvent(processEvent)
      })

      assert.equal(ancestorReactEvents.length, 0, 'IME composing keydowns must not bubble to React ancestor onKeyDown')
      assert.equal(ancestorDomEvents.length, 0, 'IME composing keydowns must not bubble past React root to document listener')
      assert.ok(harness.getContainer().querySelector('textarea'), 'IME composing Enter/Escape must not close or commit editor')
    } finally {
      document.removeEventListener('keydown', onDocumentKeyDown)
    }

    await harness.unmount()
  } finally {
    env.cleanup()
  }
}

async function main() {
  await testCrossSlideFailedCommitDoesNotLockOutNewSlide()
  await testCrossSlideBusyAndPresentingFailureCleansUpHiddenDraft()
  await testSameSlideFailedCommitStillPreservesVisibleDraft()
  await testCrossSlideSameNodeIdTriggersSlideIndexGuard()
  await testSwitchingShapesReplacesTextareaDomInstanceViaKey()
  await testImeComposingKeydownDoesNotBubbleToAncestors()
  console.log('Presentation inline commit lockout & IME regressions passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
