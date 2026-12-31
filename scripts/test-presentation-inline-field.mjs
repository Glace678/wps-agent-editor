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
  const observers = []

  class MockResizeObserver {
    constructor(callback) {
      this.record = { targets: new Set(), callback, disconnected: false }
      observers.push(this.record)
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

  const triggerResize = (target) => {
    for (const record of observers) {
      if (record.disconnected) continue
      if (target && !record.targets.has(target)) continue
      record.callback([], {})
    }
  }

  const cleanup = () => {
    for (const [key, desc] of originals) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
    dom.window.close()
  }

  return { dom, observers, triggerResize, cleanup }
}

async function mountHarness(initialProps) {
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
    return createElement(
      'div',
      { className: 'relative' },
      createElement(
        'div',
        {
          ref: (node) => {
            slideHostRef.current = node
            hostEl = node
            if (node && !node.firstElementChild) {
              const wrapper = document.createElement('div')
              const slide = document.createElement('div')
              slide.getBoundingClientRect = () => {
                getBoundingClientRectCalls += 1
                return { ...slideRect, x: slideRect.left, y: slideRect.top, toJSON: () => ({}) }
              }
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
    getHostEl: () => hostEl,
    getContainer: () => container,
    setSlideRect: (next) => {
      const left = next.left ?? 0
      const top = next.top ?? 0
      slideRect = { left, top, width: next.width, height: next.height, right: left + next.width, bottom: top + next.height }
    },
    getRectReadCount: () => getBoundingClientRectCalls,
    resetRectReadCount: () => { getBoundingClientRectCalls = 0 },
    clickSlideAt: async (clientX, clientY) => {
      await act(async () => {
        latestField.onSlideHostMouseDown({
          clientX,
          clientY,
          target: slideEl,
          preventDefault() {},
        })
      })
    },
    unmount: async () => {
      await act(async () => {
        root.unmount()
      })
    },
  }
}

async function testOverlappingShapesSelectsTopmost() {
  const env = createDomEnv()
  try {
    const file = new PresentationFileSession('/mock/overlap.pptx')
    const viewer = makeViewer([
      {
        nodes: [
          makeShape('bg-rect', 'Background box', 100, 100, 400, 200),
          makeShape('fg-callout', 'Foreground callout', 150, 120, 200, 100),
        ],
      },
    ])
    const harness = await mountHarness({
      viewer,
      file,
      currentSlide: 0,
      executeEditOperation: async () => ({ ok: true }),
    })

    // Click inside the intersection of bg-rect (100..500, 100..300) and fg-callout (150..350, 120..220)
    await harness.clickSlideAt(200, 160)

    const textarea = harness.getContainer().querySelector('textarea')
    assert.ok(textarea, 'inline textarea should open on click')
    assert.equal(textarea.value, 'Foreground callout', 'clicking intersection must select last-painted topmost shape')
    assert.equal(harness.getField().metrics?.left, 150)
    assert.equal(harness.getField().metrics?.top, 120)

    await harness.unmount()
  } finally {
    env.cleanup()
  }
}

async function testResizeObserverUpdatesOverlayMetricsWithoutReopening() {
  const env = createDomEnv()
  try {
    const file = new PresentationFileSession('/mock/resize.pptx')
    const viewer = makeViewer([
      {
        nodes: [makeShape('shape-1', 'Resizable title', 100, 50, 300, 100)],
      },
    ], 960, 540)
    const harness = await mountHarness({
      viewer,
      file,
      currentSlide: 0,
      executeEditOperation: async () => ({ ok: true }),
    })

    await harness.clickSlideAt(150, 80)
    const initialOverlay = harness.getContainer().querySelector('[data-testid="presentation-inline-edit"]')
    assert.ok(initialOverlay, 'overlay should be mounted')
    assert.equal(initialOverlay.style.left, '100px')
    assert.equal(initialOverlay.style.top, '50px')
    assert.equal(initialOverlay.style.width, '300px')
    assert.equal(initialOverlay.style.height, '100px')

    // Verify ResizeObserver is observing the active slide element
    const activeSlideObservers = env.observers.filter(
      (obs) => !obs.disconnected && obs.targets.has(harness.getSlideEl()),
    )
    assert.ok(activeSlideObservers.length > 0, 'ResizeObserver must observe the active slide element while editing')

    // Simulate zoom/resize to 150% (1440 x 810) and trigger ResizeObserver without reopening
    harness.setSlideRect({ width: 1440, height: 810 })
    await harness.act(async () => {
      env.triggerResize(harness.getSlideEl())
    })

    const resizedOverlay = harness.getContainer().querySelector('[data-testid="presentation-inline-edit"]')
    assert.ok(resizedOverlay, 'overlay should remain open after resize')
    assert.equal(resizedOverlay.style.left, '150px', 'left must scale by 1.5x on ResizeObserver')
    assert.equal(resizedOverlay.style.top, '75px', 'top must scale by 1.5x on ResizeObserver')
    assert.equal(resizedOverlay.style.width, '450px', 'width must scale by 1.5x on ResizeObserver')
    assert.equal(resizedOverlay.style.height, '150px', 'height must scale by 1.5x on ResizeObserver')

    // Verify unrelated re-renders do NOT call getBoundingClientRect synchronously during render
    harness.resetRectReadCount()
    await harness.act(async () => {
      harness.getField().change('Updated while zoomed')
    })
    assert.equal(harness.getRectReadCount(), 0, 'render body must not call getBoundingClientRect synchronously')

    await harness.unmount()
  } finally {
    env.cleanup()
  }
}

async function testFailedCommitPreservesDraftAndDeduplicatesConcurrentSubmits() {
  const env = createDomEnv()
  try {
    const file = new PresentationFileSession('/mock/fail-save.pptx')
    const viewer = makeViewer([
      {
        nodes: [makeShape('shape-1', 'Original text', 50, 50, 300, 100)],
      },
    ])

    let mode = 'null'
    let resolveDeferred = null
    const ops = []

    const harness = await mountHarness({
      viewer,
      file,
      currentSlide: 0,
      executeEditOperation: (op) => {
        ops.push(op)
        if (mode === 'throw') return Promise.reject(new Error('backend write failed'))
        if (mode === 'null') return new Promise((resolve) => { resolveDeferred = resolve })
        return Promise.resolve({ ok: true })
      },
    })

    await harness.clickSlideAt(100, 80)
    await harness.act(async () => {
      harness.getField().change('Unsaved important draft')
    })

    // Fire two concurrent commits (e.g. blur + Ctrl+Enter race) while save is in flight
    let firstCommit
    let secondCommit
    await harness.act(async () => {
      firstCommit = harness.getField().commit()
      secondCommit = harness.getField().commit()
    })
    assert.equal(ops.length, 1, 'concurrent commits must be deduplicated into a single executeEditOperation call')

    // Backend returns null (failure)
    await harness.act(async () => {
      resolveDeferred?.(null)
      const [r1, r2] = await Promise.all([firstCommit, secondCommit])
      assert.equal(r1, false)
      assert.equal(r2, false)
    })

    const textareaAfterNull = harness.getContainer().querySelector('textarea')
    assert.ok(textareaAfterNull, 'editor must remain open when executeEditOperation returns null')
    assert.equal(textareaAfterNull.value, 'Unsaved important draft', 'draft must remain intact after null result')

    // Backend rejects with an error
    mode = 'throw'
    await harness.act(async () => {
      const result = await harness.getField().commit()
      assert.equal(result, false)
    })

    const textareaAfterThrow = harness.getContainer().querySelector('textarea')
    assert.ok(textareaAfterThrow, 'editor must remain open when executeEditOperation throws')
    assert.equal(textareaAfterThrow.value, 'Unsaved important draft', 'draft must remain intact after rejection')

    // Now retry and succeed -> editor closes
    mode = 'succeed'
    await harness.act(async () => {
      const result = await harness.getField().commit()
      assert.equal(result, true)
    })
    assert.equal(harness.getContainer().querySelector('textarea'), null, 'editor must close after commit succeeds')

    await harness.unmount()
  } finally {
    env.cleanup()
  }
}

async function testSlideChangeAndPresentingCommitDirtyDraftWhileFileChangeResets() {
  const env = createDomEnv()
  try {
    const fileA = new PresentationFileSession('/mock/deck-a.pptx')
    const fileB = new PresentationFileSession('/mock/deck-b.pptx')
    const viewer = makeViewer([
      { nodes: [makeShape('s0-shape', 'Slide 1 text', 50, 50, 300, 100)] },
      { nodes: [makeShape('s1-shape', 'Slide 2 text', 50, 50, 300, 100)] },
    ])

    const ops = []
    const harness = await mountHarness({
      viewer,
      file: fileA,
      currentSlide: 0,
      executeEditOperation: async (op) => {
        ops.push(op)
        return { ok: true }
      },
    })

    // 1. Edit shape on slide 0, then switch to slide 1 on the same file
    await harness.clickSlideAt(100, 80)
    await harness.act(async () => {
      harness.getField().change('Edited on slide 1')
    })

    await harness.render({ currentSlide: 1 })

    assert.equal(ops.length, 1, 'switching slides with dirty draft must invoke executeEditOperation')
    assert.deepEqual(ops[0], {
      type: 'updateNodeText',
      slideIndex: 0,
      nodeId: 's0-shape',
      occurrence: 0,
      text: 'Edited on slide 1',
    }, 'dirty draft must commit to the original selection.slideIndex (0), not the new slide (1)')
    assert.equal(harness.getContainer().querySelector('textarea'), null, 'editor closes after slide-switch commit resolves')

    // 2. Edit shape on slide 1, then enter presentation mode (F5) -> must flush dirty draft
    await harness.clickSlideAt(100, 80)
    await harness.act(async () => {
      harness.getField().change('Edited before F5')
    })
    await harness.render({ isPresenting: true })

    assert.equal(ops.length, 2, 'entering presentation mode with dirty draft must invoke executeEditOperation')
    assert.deepEqual(ops[1], {
      type: 'updateNodeText',
      slideIndex: 1,
      nodeId: 's1-shape',
      occurrence: 0,
      text: 'Edited before F5',
    })
    await harness.render({ isPresenting: false })

    // 3. Edit shape on slide 1, then switch to a different file -> must reset cleanly WITHOUT committing
    await harness.clickSlideAt(100, 80)
    await harness.act(async () => {
      harness.getField().change('Draft before switching files')
    })
    await harness.render({ file: fileB, currentSlide: 0 })

    assert.equal(ops.length, 2, 'switching files must reset cleanly without committing old draft to new file')
    assert.equal(harness.getContainer().querySelector('textarea'), null)

    await harness.unmount()
  } finally {
    env.cleanup()
  }
}

async function testMenuFocusTransitionScopedToEditMenuOnly() {
  const env = createDomEnv()
  try {
    const { isMenuFocusTransition } = await import(
      '../src/lightweight-office/editors/PresentationInlineField.tsx'
    )

    const menubar = document.createElement('div')
    menubar.setAttribute('role', 'menubar')

    const editTrigger = document.createElement('button')
    editTrigger.setAttribute('data-testid', 'app-menu-edit')
    editTrigger.setAttribute('data-preserve-inline-focus', 'true')
    menubar.appendChild(editTrigger)

    const fileTrigger = document.createElement('button')
    fileTrigger.setAttribute('data-testid', 'app-menu-file')
    menubar.appendChild(fileTrigger)

    const editContent = document.createElement('div')
    editContent.setAttribute('role', 'menu')
    editContent.setAttribute('data-testid', 'app-menu-content-edit')
    editContent.setAttribute('data-preserve-inline-focus', 'true')
    const editCopyItem = document.createElement('div')
    editCopyItem.setAttribute('role', 'menuitem')
    editCopyItem.setAttribute('data-testid', 'app-menu-action-copy')
    editContent.appendChild(editCopyItem)

    const toolbarDropdown = document.createElement('div')
    toolbarDropdown.setAttribute('role', 'menu')
    const newSlideItem = document.createElement('div')
    newSlideItem.setAttribute('role', 'menuitem')
    newSlideItem.textContent = 'New Slide'
    toolbarDropdown.appendChild(newSlideItem)

    document.body.append(menubar, editContent, toolbarDropdown)

    assert.equal(isMenuFocusTransition(editTrigger), true, 'top-level Edit trigger must preserve inline focus')
    assert.equal(isMenuFocusTransition(editContent), true, 'top-level Edit menu content must preserve inline focus')
    assert.equal(isMenuFocusTransition(editCopyItem), true, 'top-level Edit menu item must preserve inline focus')

    assert.equal(isMenuFocusTransition(fileTrigger), false, 'non-Edit top-level menu trigger must NOT preserve inline focus')
    assert.equal(isMenuFocusTransition(toolbarDropdown), false, 'toolbar Radix dropdown menu must NOT preserve inline focus')
    assert.equal(isMenuFocusTransition(newSlideItem), false, 'toolbar Radix dropdown menuitem must NOT preserve inline focus')
    assert.equal(isMenuFocusTransition(null), false, 'null relatedTarget must NOT preserve inline focus')
  } finally {
    env.cleanup()
  }
}

async function testToolbarDropdownFlushesDirtyDraftBeforeCommandAndLeavesNoStaleSelection() {
  const env = createDomEnv()
  try {
    const file = new PresentationFileSession('/mock/dropdown-flush.pptx')
    const viewer = makeViewer([
      { nodes: [makeShape('shape-1', 'Slide 1 title', 50, 50, 300, 100)] },
    ])

    const ops = []
    let resolveCommit = null
    let failCommit = false

    const harness = await mountHarness({
      viewer,
      file,
      currentSlide: 0,
      executeEditOperation: (op) => {
        ops.push(op)
        if (op.type === 'updateNodeText') {
          if (failCommit) return Promise.resolve(null)
          return new Promise((resolve) => { resolveCommit = resolve })
        }
        return Promise.resolve({ ok: true })
      },
    })

    // 1. Dirty draft + blur to toolbar Radix menuitem + guarded dropdown command
    await harness.clickSlideAt(100, 80)
    await harness.act(async () => {
      harness.getField().change('Updated before New Slide')
    })

    const toolbarMenu = document.createElement('div')
    toolbarMenu.setAttribute('role', 'menu')
    const toolbarMenuItem = document.createElement('div')
    toolbarMenuItem.setAttribute('role', 'menuitem')
    toolbarMenu.appendChild(toolbarMenuItem)
    document.body.appendChild(toolbarMenu)

    const textarea = harness.getContainer().querySelector('textarea')
    assert.ok(textarea, 'inline textarea should be open')

    // Simulate focus moving to toolbar dropdown menuitem (blur) followed by dropdown onSelect
    let commandPromise
    await harness.act(async () => {
      const blurEvent = new window.FocusEvent('blur', { relatedTarget: toolbarMenuItem })
      textarea.dispatchEvent(blurEvent)
      commandPromise = (async () => {
        if (!(await harness.getField().commit())) return false
        ops.push({ type: 'add', afterSlideIndex: 0 })
        return true
      })()
    })

    // Before commit resolves, only updateNodeText has been issued; add must wait
    assert.equal(ops.length, 1, 'blur + dropdown command must deduplicate into one updateNodeText before add')
    assert.equal(ops[0].type, 'updateNodeText')

    await harness.act(async () => {
      resolveCommit?.({ ok: true })
      const ran = await commandPromise
      assert.equal(ran, true)
    })

    assert.deepEqual(ops.map((op) => op.type), ['updateNodeText', 'add'], 'dirty draft must flush before dropdown command runs')
    assert.equal(harness.getContainer().querySelector('textarea'), null, 'no stale inline overlay after dropdown command')
    assert.equal(harness.getField().hasDraft(), false, 'no stale draft after dropdown command')

    // 2. If commit fails, follow-up dropdown command must NOT run and draft remains visible for retry
    ops.length = 0
    failCommit = true
    await harness.clickSlideAt(100, 80)
    await harness.act(async () => {
      harness.getField().change('Draft that fails to save')
    })
    await harness.act(async () => {
      const committed = await harness.getField().commit()
      assert.equal(committed, false)
      if (committed) {
        ops.push({ type: 'add', afterSlideIndex: 0 })
      }
    })
    assert.deepEqual(ops.map((op) => op.type), ['updateNodeText'], 'failed commit must abort follow-up dropdown command')
    const retryTextarea = harness.getContainer().querySelector('textarea')
    assert.ok(retryTextarea, 'overlay must stay visible for retry after failed commit')
    assert.equal(retryTextarea.value, 'Draft that fails to save')

    await harness.unmount()
  } finally {
    env.cleanup()
  }
}

async function testSlideReloadClosesUnmodifiedAndUncommittableOverlays() {
  const env = createDomEnv()
  try {
    const file = new PresentationFileSession('/mock/reload-cleanup.pptx')
    const viewer = makeViewer([
      { nodes: [makeShape('shape-1', 'Slide 1 text', 50, 50, 300, 100)] },
      { nodes: [makeShape('shape-2', 'Slide 2 text', 50, 50, 300, 100)] },
    ])
    const ops = []
    const harness = await mountHarness({
      viewer,
      file,
      currentSlide: 0,
      loading: false,
      editBusy: false,
      executeEditOperation: async (op) => {
        ops.push(op)
        return { ok: true }
      },
    })

    // 1. Unmodified overlay interrupted by slide reload (loading: true) -> closes cleanly
    await harness.clickSlideAt(100, 80)
    assert.ok(harness.getContainer().querySelector('textarea'))
    await harness.render({ loading: true })
    assert.equal(harness.getContainer().querySelector('textarea'), null, 'reload must close unmodified overlay')
    assert.equal(harness.getField().hasDraft(), false)
    await harness.render({ loading: false })

    // 2. Dirty overlay interrupted by slide reload while no commit is in flight -> closes cleanly
    await harness.clickSlideAt(100, 80)
    await harness.act(async () => {
      harness.getField().change('Interrupted by reload')
    })
    assert.equal(harness.getField().hasDraft(), true)
    await harness.render({ loading: true })
    assert.equal(harness.getContainer().querySelector('textarea'), null, 'reload must close uncommittable overlay')
    assert.equal(harness.getField().hasDraft(), false, 'reload must clear stale draft state')
    await harness.render({ loading: false })

    // 3. Slide change while editBusy is true -> commit queues updateNodeText instead of dropping the draft
    await harness.clickSlideAt(100, 80)
    await harness.act(async () => {
      harness.getField().change('Queued during busy edit')
    })
    await harness.render({ editBusy: true, currentSlide: 1 })
    assert.equal(harness.getContainer().querySelector('textarea'), null, 'committed slide change must close overlay')
    assert.equal(harness.getField().hasDraft(), false, 'committed slide change must clear draft state')
    assert.equal(ops.length, 1, 'slide change while editBusy is true must still enqueue updateNodeText')
    assert.deepEqual(ops[0], {
      type: 'updateNodeText',
      slideIndex: 0,
      nodeId: 'shape-1',
      occurrence: 0,
      text: 'Queued during busy edit',
    })

    await harness.unmount()
  } finally {
    env.cleanup()
  }
}

async function testInlineCommitQueuesBehindConcurrentNotesCommitOnSlideChangeAndSave() {
  const env = createDomEnv()
  try {
    const file = new PresentationFileSession('/mock/concurrent-notes-inline.pptx')
    file.open()
    file.bytes = new Uint8Array([1, 2, 3, 4]).buffer
    file.setSlideState(0, 2)
    const viewer = makeViewer([
      { nodes: [makeShape('shape-1', 'Slide 1 original', 50, 50, 300, 100)] },
      { nodes: [makeShape('shape-2', 'Slide 2 original', 50, 50, 300, 100)] },
    ])

    const executedOrder = []
    let releaseNotesEdit = null
    let busyState = false

    const submitEdit = async (request) => {
      const op = request.operation
      executedOrder.push(`start:${op.type}`)
      if (op.type === 'updateNotes') {
        await new Promise((resolve) => { releaseNotesEdit = resolve })
      }
      executedOrder.push(`end:${op.type}`)
      return {
        data: new Uint8Array(request.data),
        currentSlideIndex: op.slideIndex ?? 0,
        slideCount: 2,
      }
    }

    const executeEditOperation = (operation) => file.edit(
      operation,
      submitEdit,
      () => {},
      (nextBusy) => { busyState = nextBusy },
    )

    const harness = await mountHarness({
      viewer,
      file,
      currentSlide: 0,
      editBusy: false,
      executeEditOperation,
    })

    // Scenario A: Speaker notes commit is in flight (editBusy=true) while user edits inline shape and switches slides.
    await harness.clickSlideAt(100, 80)
    await harness.act(async () => {
      harness.getField().change('Inline edit during notes commit')
    })

    const notesPromiseA = executeEditOperation({
      type: 'updateNotes',
      slideIndex: 0,
      notes: 'Speaker notes batch 1',
    })
    assert.equal(busyState, true, 'in-flight notes commit must mark editBusy true')

    // Switch to slide 1 while editBusy is true -> inline commit must enqueue behind updateNotes instead of bailing out.
    await harness.render({ currentSlide: 1, editBusy: true })
    assert.deepEqual(executedOrder, ['start:updateNotes'], 'updateNodeText must wait behind in-flight updateNotes')

    await harness.act(async () => {
      releaseNotesEdit?.()
      releaseNotesEdit = null
      await notesPromiseA
    })
    await harness.render({ editBusy: busyState })

    assert.deepEqual(
      executedOrder,
      ['start:updateNotes', 'end:updateNotes', 'start:updateNodeText', 'end:updateNodeText'],
      'inline commit must execute sequentially after in-flight notes commit on slide change',
    )
    assert.equal(harness.getField().hasDraft(), false, 'inline draft must clear after queued commit succeeds')

    // Scenario B: Concurrent Promise.all([inline.commit(), notesCommit]) (beforeSave path) while editBusy=true.
    executedOrder.length = 0
    await harness.clickSlideAt(100, 80)
    await harness.act(async () => {
      harness.getField().change('Inline edit before Ctrl+S')
    })

    const notesPromiseB = executeEditOperation({
      type: 'updateNotes',
      slideIndex: 1,
      notes: 'Speaker notes before save',
    })
    await harness.render({ editBusy: true })

    let saveCommitsPromise
    await harness.act(async () => {
      saveCommitsPromise = Promise.all([
        harness.getField().commit(),
        notesPromiseB.then((res) => Boolean(res)),
      ])
    })

    await harness.act(async () => {
      releaseNotesEdit?.()
      releaseNotesEdit = null
      const [inlineCommitted, notesCommitted] = await saveCommitsPromise
      assert.equal(inlineCommitted, true, 'inline.commit() must succeed under editBusy during beforeSave')
      assert.equal(notesCommitted, true, 'notes commit must succeed during beforeSave')
    })

    assert.deepEqual(
      executedOrder,
      ['start:updateNotes', 'end:updateNotes', 'start:updateNodeText', 'end:updateNodeText'],
      'beforeSave must serialize notes and inline commits through PresentationFileSession.enqueue',
    )
    assert.equal(harness.getField().hasDraft(), false)

    await harness.unmount()
  } finally {
    env.cleanup()
  }
}

async function testDuplicateNodeIdSwitchCommitsDirtyDraftAndCarriesOccurrence() {
  const env = createDomEnv()
  try {
    const file = new PresentationFileSession('/mock/duplicate-node-id.pptx')
    const viewer = makeViewer([
      {
        nodes: [
          makeShape('5', 'First duplicate box', 40, 40, 200, 80),
          makeShape('5', 'Second duplicate box', 320, 40, 200, 80),
        ],
      },
    ])

    const ops = []
    const harness = await mountHarness({
      viewer,
      file,
      currentSlide: 0,
      executeEditOperation: async (op) => {
        ops.push(op)
        return { ok: true }
      },
    })

    // 1. Click first shape (nodeId="5", occurrence=0), edit draft, then click second shape (same nodeId="5", occurrence=1)
    await harness.clickSlideAt(100, 70)
    const firstEditKey = harness.getField().editKey
    assert.equal(firstEditKey, '0:slides/0/nodes/5#0')
    await harness.act(async () => {
      harness.getField().change('First duplicate edited')
    })

    await harness.clickSlideAt(380, 70)
    assert.equal(ops.length, 1, 'switching between same-nodeId shapes with a dirty draft must commit the first shape draft')
    assert.deepEqual(ops[0], {
      type: 'updateNodeText',
      slideIndex: 0,
      nodeId: '5',
      occurrence: 0,
      text: 'First duplicate edited',
    })
    assert.equal(harness.getContainer().querySelector('textarea'), null, 'dirty switch commits first before opening the next shape')

    // 2. Click second shape (nodeId="5", occurrence=1), edit and commit -> must carry occurrence=1
    await harness.clickSlideAt(380, 70)
    const secondTextarea = harness.getContainer().querySelector('textarea')
    assert.ok(secondTextarea, 'second duplicate shape textarea should open')
    assert.equal(secondTextarea.value, 'Second duplicate box')
    const secondEditKey = harness.getField().editKey
    assert.equal(secondEditKey, '0:slides/0/nodes/5#1')
    assert.notEqual(secondEditKey, firstEditKey, 'same-nodeId shapes must have distinct editKey values')

    await harness.act(async () => {
      harness.getField().change('Second duplicate edited')
    })
    await harness.act(async () => {
      const committed = await harness.getField().commit()
      assert.equal(committed, true)
    })
    assert.equal(ops.length, 2)
    assert.deepEqual(ops[1], {
      type: 'updateNodeText',
      slideIndex: 0,
      nodeId: '5',
      occurrence: 1,
      text: 'Second duplicate edited',
    })

    // 3. Direct unmodified switch between same-nodeId shapes must remount textarea via distinct key
    await harness.clickSlideAt(100, 70)
    const textareaA = harness.getContainer().querySelector('textarea')
    assert.ok(textareaA)
    await harness.clickSlideAt(380, 70)
    const textareaB = harness.getContainer().querySelector('textarea')
    assert.ok(textareaB)
    assert.notEqual(textareaB, textareaA, 'switching unmodified same-nodeId shapes must remount textarea DOM instance')
    assert.equal(textareaB.value, 'Second duplicate box')

    await harness.unmount()
  } finally {
    env.cleanup()
  }
}

async function main() {
  await testOverlappingShapesSelectsTopmost()
  await testResizeObserverUpdatesOverlayMetricsWithoutReopening()
  await testFailedCommitPreservesDraftAndDeduplicatesConcurrentSubmits()
  await testSlideChangeAndPresentingCommitDirtyDraftWhileFileChangeResets()
  await testMenuFocusTransitionScopedToEditMenuOnly()
  await testToolbarDropdownFlushesDirtyDraftBeforeCommandAndLeavesNoStaleSelection()
  await testSlideReloadClosesUnmodifiedAndUncommittableOverlays()
  await testInlineCommitQueuesBehindConcurrentNotesCommitOnSlideChangeAndSave()
  await testDuplicateNodeIdSwitchCommitsDirtyDraftAndCarriesOccurrence()
  console.log('Presentation inline field regressions passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
