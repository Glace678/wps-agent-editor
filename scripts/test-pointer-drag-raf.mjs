import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { test } from 'node:test'

const hookPath = new URL('../src/hooks/use-pointer-drag.ts', import.meta.url)

function loadUseDocumentDrag() {
  const tsSource = readFileSync(hookPath, 'utf8')
  const jsSource = stripTypeScriptTypes(tsSource, { mode: 'strip' })
  const body = jsSource
    .replace(/import\s+\{[^}]*\}\s+from\s+['"]react['"]\s*;?/, '')
    .replace(/export\s+function\s+useDocumentDrag/, 'function useDocumentDrag')

  let cleanups = []
  const ReactShim = {
    useRef(initialValue) {
      return { current: initialValue }
    },
    useCallback(fn) {
      return fn
    },
    useEffect(effect) {
      const cleanup = effect()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
  }

  const factory = new Function(
    'useCallback',
    'useEffect',
    'useRef',
    `${body}\nreturn useDocumentDrag;`,
  )
  const useDocumentDrag = factory(
    ReactShim.useCallback,
    ReactShim.useEffect,
    ReactShim.useRef,
  )

  return {
    useDocumentDrag,
    unmount() {
      const toRun = cleanups
      cleanups = []
      for (const fn of toRun) fn()
    },
  }
}

function createMockElement(tagName = 'div') {
  const attrs = new Map()
  const children = []
  const el = {
    tagName: tagName.toUpperCase(),
    parentElement: null,
    style: {},
    children,
    setAttribute(name, value) {
      attrs.set(name, String(value))
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null
    },
    hasAttribute(name) {
      return attrs.has(name)
    },
    removeAttribute(name) {
      attrs.delete(name)
    },
    appendChild(child) {
      child.parentElement = el
      children.push(child)
      return child
    },
    removeChild(child) {
      const idx = children.indexOf(child)
      if (idx !== -1) children.splice(idx, 1)
      child.parentElement = null
      return child
    },
    remove() {
      if (el.parentElement) el.parentElement.removeChild(el)
    },
  }
  return el
}

function createFakeEnvironment({ withEditorHost = true, bodyCursor = '', bodyUserSelect = '' } = {}) {
  const docListeners = []
  const winListeners = []

  const documentElement = createMockElement('html')
  const body = createMockElement('body')
  body.style.cursor = bodyCursor
  body.style.userSelect = bodyUserSelect

  const layoutHost = createMockElement('div')
  const editorPanel = createMockElement('div')
  editorPanel.setAttribute('data-panel', 'document-editor')
  layoutHost.appendChild(editorPanel)

  let nextRafId = 1
  const scheduledFrames = new Map()
  const cancelledRafIds = []

  const requestAnimationFrame = (cb) => {
    const id = nextRafId++
    scheduledFrames.set(id, cb)
    return id
  }
  const cancelAnimationFrame = (id) => {
    cancelledRafIds.push(id)
    scheduledFrames.delete(id)
  }

  const fakeDocument = {
    documentElement,
    body,
    createElement(tag) {
      return createMockElement(tag)
    },
    querySelector(selector) {
      if (selector === '[data-panel="document-editor"]' && withEditorHost) {
        return editorPanel
      }
      return null
    },
    addEventListener(type, listener, options) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
      docListeners.push({ type, listener, capture })
    },
    removeEventListener(type, listener, options) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
      const idx = docListeners.findIndex(
        (entry) => entry.type === type && entry.listener === listener && entry.capture === capture,
      )
      if (idx !== -1) docListeners.splice(idx, 1)
    },
  }

  const fakeWindow = {
    requestAnimationFrame,
    cancelAnimationFrame,
    addEventListener(type, listener, options) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
      winListeners.push({ type, listener, capture })
    },
    removeEventListener(type, listener, options) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
      const idx = winListeners.findIndex(
        (entry) => entry.type === type && entry.listener === listener && entry.capture === capture,
      )
      if (idx !== -1) winListeners.splice(idx, 1)
    },
  }

  const dispatchDoc = (type, event = {}) => {
    for (const entry of [...docListeners]) {
      if (entry.type === type) entry.listener(event)
    }
  }

  const dispatchWin = (type, event = {}) => {
    for (const entry of [...winListeners]) {
      if (entry.type === type) entry.listener(event)
    }
  }

  const flushFrame = () => {
    const batch = [...scheduledFrames.entries()]
    scheduledFrames.clear()
    for (const [, cb] of batch) cb(16)
  }

  const prevDocument = globalThis.document
  const prevWindow = globalThis.window
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame

  globalThis.document = fakeDocument
  globalThis.window = fakeWindow
  globalThis.requestAnimationFrame = requestAnimationFrame
  globalThis.cancelAnimationFrame = cancelAnimationFrame

  const restore = () => {
    globalThis.document = prevDocument
    globalThis.window = prevWindow
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }

  return {
    fakeDocument,
    fakeWindow,
    documentElement,
    body,
    layoutHost,
    docListeners,
    winListeners,
    scheduledFrames,
    cancelledRafIds,
    dispatchDoc,
    dispatchWin,
    flushFrame,
    restore,
  }
}

test('coalesces 24 raw mousemove events over 2 animation frames into 2 callbacks and flushes final pending event on mouseup', () => {
  const env = createFakeEnvironment()
  try {
    const { useDocumentDrag, unmount } = loadUseDocumentDrag()
    const received = []
    const { start } = useDocumentDrag((event) => received.push(event.clientY))

    start()

    // Frame 1: 12 raw mousemove events -> 1 coalesced callback with final coordinate (112)
    for (let i = 1; i <= 12; i++) {
      env.dispatchDoc('mousemove', { clientY: 100 + i })
    }
    assert.equal(received.length, 0, 'mousemove must wait for requestAnimationFrame')
    assert.equal(env.scheduledFrames.size, 1, 'at most one rAF should be scheduled per frame')
    env.flushFrame()
    assert.deepEqual(received, [112])

    // Frame 2: 12 raw mousemove events -> 1 coalesced callback with final coordinate (212)
    for (let i = 1; i <= 12; i++) {
      env.dispatchDoc('mousemove', { clientY: 200 + i })
    }
    assert.equal(received.length, 1)
    assert.equal(env.scheduledFrames.size, 1)
    env.flushFrame()
    assert.deepEqual(received, [112, 212])

    // Pending move before mouseup -> flushed once on mouseup, rAF cancelled
    env.dispatchDoc('mousemove', { clientY: 250 })
    assert.equal(env.scheduledFrames.size, 1)
    env.dispatchDoc('mouseup', { clientY: 250 })
    assert.deepEqual(received, [112, 212, 250])
    assert.equal(env.scheduledFrames.size, 0, 'pending rAF must be cancelled on mouseup')
    assert.equal(env.cancelledRafIds.length, 1)

    unmount()
  } finally {
    env.restore()
  }
})

test('toggles data-panel-resizing="true" on layout host with ownership tracking and mounts capture drag shield', () => {
  const env = createFakeEnvironment()
  try {
    const { useDocumentDrag, unmount } = loadUseDocumentDrag()
    const { start } = useDocumentDrag(() => {}, { cursor: 'row-resize' })

    assert.equal(env.layoutHost.getAttribute('data-panel-resizing'), null)
    start()

    assert.equal(env.layoutHost.getAttribute('data-panel-resizing'), 'true')

    const shield = env.body.children.find(
      (child) => child.getAttribute('data-panel-resize-shield') === 'true',
    )
    assert.ok(shield, 'drag shield should be mounted on document.body')
    assert.equal(shield.style.position, 'fixed')
    assert.equal(shield.style.inset, '0')
    assert.equal(shield.style.zIndex, '2147483647')
    assert.equal(shield.style.cursor, 'row-resize')
    assert.equal(shield.style.userSelect, 'none')
    assert.equal(shield.style.touchAction, 'none')

    const moveListener = env.docListeners.find((l) => l.type === 'mousemove')
    const upListener = env.docListeners.find((l) => l.type === 'mouseup')
    const keyListener = env.docListeners.find((l) => l.type === 'keydown')
    assert.equal(moveListener?.capture, true, 'mousemove must use capture phase')
    assert.equal(upListener?.capture, true, 'mouseup must use capture phase')
    assert.equal(keyListener?.capture, true, 'keydown must use capture phase')

    env.dispatchDoc('mouseup', {})
    assert.equal(env.layoutHost.getAttribute('data-panel-resizing'), null)
    assert.equal(env.body.children.length, 0, 'drag shield should be removed on stop')
    assert.equal(env.docListeners.length, 0, 'all document listeners should be removed on stop')
    assert.equal(env.winListeners.length, 0, 'window blur listener should be removed on stop')

    // Overlapping drag: if data-panel-resizing="true" is already set, stop() must not remove it
    env.layoutHost.setAttribute('data-panel-resizing', 'true')
    start()
    assert.equal(env.layoutHost.getAttribute('data-panel-resizing'), 'true')
    env.dispatchDoc('mouseup', {})
    assert.equal(
      env.layoutHost.getAttribute('data-panel-resizing'),
      'true',
      'non-owned data-panel-resizing attribute must remain intact on stop',
    )

    unmount()
  } finally {
    env.restore()
  }
})

test('falls back to document.documentElement when [data-panel="document-editor"] is absent', () => {
  const env = createFakeEnvironment({ withEditorHost: false })
  try {
    const { useDocumentDrag, unmount } = loadUseDocumentDrag()
    const { start } = useDocumentDrag(() => {})

    start()
    assert.equal(env.documentElement.getAttribute('data-panel-resizing'), 'true')
    env.dispatchDoc('mouseup', {})
    assert.equal(env.documentElement.getAttribute('data-panel-resizing'), null)

    unmount()
  } finally {
    env.restore()
  }
})

test('Escape cancels active drag, drops pending frame, invokes onCancel, and restores prior body styles', () => {
  const env = createFakeEnvironment({ bodyCursor: 'grab', bodyUserSelect: 'text' })
  try {
    const { useDocumentDrag, unmount } = loadUseDocumentDrag()
    const moves = []
    let cancelCount = 0
    let endCount = 0
    const { start } = useDocumentDrag((event) => moves.push(event.clientY), {
      cursor: 'ns-resize',
      onEnd: () => {
        endCount += 1
      },
      onCancel: () => {
        cancelCount += 1
      },
    })

    start()
    assert.equal(env.body.style.cursor, 'ns-resize')
    assert.equal(env.body.style.userSelect, 'none')

    env.dispatchDoc('mousemove', { clientY: 320 })
    assert.equal(env.scheduledFrames.size, 1)

    // Non-Escape key does not cancel
    env.dispatchDoc('keydown', { key: 'Shift' })
    assert.equal(cancelCount, 0)
    assert.equal(env.scheduledFrames.size, 1)

    // Escape cancels drag and drops pending move
    env.dispatchDoc('keydown', { key: 'Escape' })
    assert.equal(cancelCount, 1)
    assert.equal(endCount, 0, 'Escape must not invoke onEnd')
    assert.equal(moves.length, 0, 'Escape must drop pending move without invoking onMove')
    assert.equal(env.scheduledFrames.size, 0, 'Escape must cancel pending rAF')
    assert.equal(env.body.style.cursor, 'grab', 'prior body cursor must be restored')
    assert.equal(env.body.style.userSelect, 'text', 'prior body userSelect must be restored')
    assert.equal(env.layoutHost.getAttribute('data-panel-resizing'), null)
    assert.equal(env.body.children.length, 0)

    // Subsequent mousemove after Escape does nothing
    env.dispatchDoc('mousemove', { clientY: 400 })
    env.flushFrame()
    assert.equal(moves.length, 0)

    unmount()
  } finally {
    env.restore()
  }
})

test('blur and unmount cancel pending rAF and drop pending mousemove without invoking onMove', () => {
  const env = createFakeEnvironment({ bodyCursor: 'pointer', bodyUserSelect: 'auto' })
  try {
    const { useDocumentDrag, unmount } = loadUseDocumentDrag()
    const moves = []
    const { start } = useDocumentDrag((event) => moves.push(event.clientY))

    // Blur case
    start()
    env.dispatchDoc('mousemove', { clientY: 180 })
    assert.equal(env.scheduledFrames.size, 1)
    env.dispatchWin('blur', {})
    assert.equal(moves.length, 0, 'blur must drop pending move')
    assert.equal(env.scheduledFrames.size, 0, 'blur must cancel pending rAF')
    assert.equal(env.body.style.cursor, 'pointer')
    assert.equal(env.body.style.userSelect, 'auto')

    // Unmount case
    start()
    env.dispatchDoc('mousemove', { clientY: 260 })
    assert.equal(env.scheduledFrames.size, 1)
    unmount()
    assert.equal(moves.length, 0, 'unmount must drop pending move')
    assert.equal(env.scheduledFrames.size, 0, 'unmount must cancel pending rAF')
    assert.equal(env.body.style.cursor, 'pointer')
    assert.equal(env.body.style.userSelect, 'auto')
    assert.equal(env.layoutHost.getAttribute('data-panel-resizing'), null)
    assert.equal(env.body.children.length, 0)
  } finally {
    env.restore()
  }
})
