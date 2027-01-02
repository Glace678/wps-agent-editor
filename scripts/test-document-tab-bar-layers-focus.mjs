/**
 * Regression test: DocumentTabBar will-change-transform scoping and cancellable ref focus.
 *
 * Verifies:
 * 1. Idle tabs (20 open tabs) render zero `will-change-transform` classes.
 * 2. Active drag reordering enables `will-change-transform` only while dragging and clears it on drag end.
 * 3. 5 rapid ArrowRight presses in one frame cancel earlier frames, run one tabElementsRef focus call
 *    with `{ preventScroll: true }`, and make zero `document.querySelector` calls.
 * 4. Ctrl+Shift+ArrowRight keyboard reorder focuses via tabElementsRef with `{ preventScroll: true }`
 *    and makes zero `document.querySelector` calls.
 * 5. Closing a target tab before a scheduled focus frame runs skips focus safely.
 * 6. Unmounting DocumentTabBar while a focus frame is pending cancels the scheduled frame.
 *
 * Run: node scripts/test-document-tab-bar-layers-focus.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { transformSync } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tabBarSourcePath = path.join(root, 'src/lightweight-office/components/DocumentTabBar.tsx')
const documentTabsSourcePath = path.join(root, 'src/lightweight-office/document-tabs.ts')

function loadModuleFromTs(filePath, customRequire) {
  const source = fs.readFileSync(filePath, 'utf8')
  const { code } = transformSync(source, {
    loader: filePath.endsWith('.tsx') ? 'tsx' : 'ts',
    format: 'cjs',
    jsx: 'automatic',
    sourcefile: filePath,
  })
  const mod = { exports: {} }
  const fn = new Function('require', 'module', 'exports', code)
  fn(customRequire, mod, mod.exports)
  return mod.exports
}

function createHarness() {
  let hookIndex = 0
  const hooks = []
  const effects = []
  let pendingEffects = []
  let mounted = true

  const ReactMock = {
    Fragment: Symbol.for('react.fragment'),
    memo(component) {
      return { $$typeof: Symbol.for('react.memo'), type: component }
    },
    useState(initial) {
      const idx = hookIndex++
      if (!(idx in hooks)) {
        hooks[idx] = typeof initial === 'function' ? initial() : initial
      }
      const setState = (next) => {
        hooks[idx] = typeof next === 'function' ? next(hooks[idx]) : next
      }
      return [hooks[idx], setState]
    },
    useRef(initial) {
      const idx = hookIndex++
      if (!(idx in hooks)) {
        hooks[idx] = { current: initial }
      }
      return hooks[idx]
    },
    useCallback(fn) {
      const idx = hookIndex++
      hooks[idx] = fn
      return hooks[idx]
    },
    useEffect(setup, deps) {
      const idx = hookIndex++
      const prev = hooks[idx]
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
        || deps.some((dep, i) => !Object.is(dep, prev.deps[i]))
      if (changed) {
        pendingEffects.push({ idx, prev, setup, deps })
      }
    },
  }

  const jsxRuntime = {
    Fragment: ReactMock.Fragment,
    jsx(type, props, key) {
      return { type, props: props ?? {}, key }
    },
    jsxs(type, props, key) {
      return { type, props: props ?? {}, key }
    },
  }

  const documentTabsMod = loadModuleFromTs(documentTabsSourcePath, () => {
    throw new Error('document-tabs.ts should have no external imports')
  })

  const passthrough = ({ children }) => children ?? null
  const iconStub = () => null

  const { DocumentTabBar } = loadModuleFromTs(tabBarSourcePath, (specifier) => {
    if (specifier === 'react') return ReactMock
    if (specifier === 'react/jsx-runtime') return jsxRuntime
    if (specifier === 'lucide-react') return { FileText: iconStub, Plus: iconStub, X: iconStub }
    if (specifier === '@/lib/i18n/runtime') return { useTranslation: () => ({ t: (key) => key }) }
    if (specifier === '@/lib/code-official-icons') return { CodeOfficialIcon: iconStub }
    if (specifier === '@/components/ui/tooltip') {
      return {
        Tooltip: passthrough,
        TooltipContent: () => null,
        TooltipProvider: passthrough,
        TooltipTrigger: passthrough,
      }
    }
    if (specifier === '@/lib/utils') {
      return {
        cn: (...parts) => parts.flat().filter((part) => typeof part === 'string' && part.length > 0).join(' '),
      }
    }
    if (specifier === '../document-tabs') return documentTabsMod
    if (specifier === '@/lib/agent-attachments') {
      return {
        createAgentAttachment: (filePath, source) => ({ filePath, source }),
        writeAgentAttachmentDragData: () => {},
      }
    }
    throw new Error(`Unexpected import in DocumentTabBar.tsx: ${specifier}`)
  })

  const tabDomElements = new Map()
  const tabWrapperDomElements = new Map()
  const refCallbacks = new Map()
  const wrapperRefCallbacks = new Map()
  const objectRefs = new Set()

  function createEventTarget(extra = {}) {
    const listeners = new Map()
    return {
      ...extra,
      listeners,
      addEventListener(type, fn, options) {
        if (!listeners.has(type)) listeners.set(type, [])
        listeners.get(type).push({ fn, options })
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type)
        if (!list) return
        const idx = list.findIndex((entry) => entry.fn === fn)
        if (idx >= 0) list.splice(idx, 1)
      },
      dispatchEvent(type, event) {
        const list = listeners.get(type) ?? []
        for (const entry of Array.from(list)) {
          entry.fn(event)
        }
      },
    }
  }

  const stripEl = createEventTarget({
    tagName: 'DIV',
    scrollLeft: 0,
    scrollWidth: 400,
    clientWidth: 400,
    contains(node) {
      if (!node) return false
      if (node === this) return true
      for (const el of tabWrapperDomElements.values()) {
        if (el.contains(node)) return true
      }
      for (const el of tabDomElements.values()) {
        if (el.contains(node)) return true
      }
      return false
    },
  })

  const tabListEl = stripEl

  function assignRef(ref, value) {
    if (!ref) return
    if (typeof ref === 'function') {
      ref(value)
    } else if (typeof ref === 'object' && 'current' in ref) {
      ref.current = value
      objectRefs.add(ref)
    }
  }

  function getOrCreateDomElement(tabId) {
    if (!tabDomElements.has(tabId)) {
      const focusCalls = []
      const scrollCalls = []
      const closeButtonEl = { tagName: 'BUTTON', tabId }
      const tabButtonEl = {
        tagName: 'BUTTON',
        tabId,
        offsetWidth: 100,
        focusCalls,
        scrollCalls,
        closeButtonEl,
        contains(node) {
          return node === this
        },
        focus(options) {
          focusCalls.push(options)
        },
        scrollIntoView(options) {
          scrollCalls.push(options)
        },
      }
      const wrapperEl = {
        tagName: 'DIV',
        tabId,
        offsetWidth: 120,
        closeButtonEl,
        tabButtonEl,
        scrollCalls,
        contains(node) {
          return node === this || node === tabButtonEl || node === closeButtonEl
        },
        scrollIntoView(options) {
          scrollCalls.push(options)
        },
      }
      tabDomElements.set(tabId, tabButtonEl)
      tabWrapperDomElements.set(tabId, wrapperEl)
    }
    return tabDomElements.get(tabId)
  }

  function collectNodes(node, result = { tabNodes: [], tabWrapperNodes: [], tabBarNode: null, tabListNode: null, stripNode: null }) {
    if (!node || typeof node !== 'object') return result
    if (Array.isArray(node)) {
      for (const child of node) collectNodes(child, result)
      return result
    }
    if (typeof node.type === 'function') {
      collectNodes(node.type(node.props), result)
      return result
    }
    if (node.type && typeof node.type === 'object' && typeof node.type.type === 'function') {
      collectNodes(node.type.type(node.props), result)
      return result
    }
    if (node.props?.dir === 'ltr' && node.props?.['data-testid'] && !result.tabBarNode) {
      result.tabBarNode = node
    }
    if (node.props?.role === 'tablist' && !result.tabListNode) {
      result.tabListNode = node
    }
    if (typeof node.props?.['data-testid'] === 'string' && node.props['data-testid'].endsWith('-strip') && !result.stripNode) {
      result.stripNode = node
    }
    if (node.props?.['data-document-tab-id']) {
      result.tabWrapperNodes.push(node)
    }
    if (node.props?.role === 'tab') {
      result.tabNodes.push(node)
    }
    if (node.props?.children) {
      collectNodes(node.props.children, result)
    }
    return result
  }

  function flushPendingEffects() {
    const batch = pendingEffects
    pendingEffects = []
    for (const { idx, prev, setup, deps } of batch) {
      if (prev?.cleanup) prev.cleanup()
      const cleanup = setup()
      const entry = { deps, cleanup: typeof cleanup === 'function' ? cleanup : null }
      hooks[idx] = entry
      effects[idx] = entry
    }
  }

  function render(props) {
    assert.ok(mounted, 'Cannot render after unmount')
    hookIndex = 0
    pendingEffects = []
    const renderTabBar = typeof DocumentTabBar === 'function' ? DocumentTabBar : DocumentTabBar.type
    const tree = renderTabBar(props)
    const { tabNodes, tabWrapperNodes, tabBarNode, tabListNode, stripNode } = collectNodes(tree)
    const nextIds = new Set()

    if (stripNode?.props?.ref) {
      assignRef(stripNode.props.ref, stripEl)
    }
    if (!tree) {
      for (const ref of objectRefs) {
        ref.current = null
      }
    }

    for (let i = 0; i < tabWrapperNodes.length; i += 1) {
      const wrapperNode = tabWrapperNodes[i]
      const tabNode = tabNodes[i]
      const tabId = wrapperNode.props['data-document-tab-id']
      nextIds.add(tabId)
      const tabButtonEl = getOrCreateDomElement(tabId)
      const wrapperEl = tabWrapperDomElements.get(tabId)
      if (typeof wrapperNode.props.ref === 'function') {
        wrapperNode.props.ref(wrapperEl)
        wrapperRefCallbacks.set(tabId, wrapperNode.props.ref)
      }
      if (tabNode && typeof tabNode.props.ref === 'function') {
        tabNode.props.ref(tabButtonEl)
        refCallbacks.set(tabId, tabNode.props.ref)
      }
    }

    for (const [tabId, refCb] of Array.from(refCallbacks.entries())) {
      if (!nextIds.has(tabId)) {
        refCb(null)
        refCallbacks.delete(tabId)
      }
    }
    for (const [tabId, refCb] of Array.from(wrapperRefCallbacks.entries())) {
      if (!nextIds.has(tabId)) {
        refCb(null)
        wrapperRefCallbacks.delete(tabId)
      }
    }

    flushPendingEffects()

    return { tree, tabNodes, tabWrapperNodes, tabBarNode, tabListNode, stripNode }
  }

  function unmount() {
    mounted = false
    for (const [, refCb] of Array.from(refCallbacks.entries())) {
      refCb(null)
    }
    refCallbacks.clear()
    for (const [, refCb] of Array.from(wrapperRefCallbacks.entries())) {
      refCb(null)
    }
    wrapperRefCallbacks.clear()
    for (const ref of objectRefs) {
      ref.current = null
    }
    objectRefs.clear()
    for (const entry of effects) {
      if (entry?.cleanup) {
        entry.cleanup()
        entry.cleanup = null
      }
    }
  }

  return { render, unmount, tabDomElements, tabWrapperDomElements, tabListEl, stripEl }
}

function withMockBrowserEnv(fn) {
  const origRaf = globalThis.requestAnimationFrame
  const origCaf = globalThis.cancelAnimationFrame
  const origDocument = globalThis.document
  const origCss = globalThis.CSS

  let nextFrameId = 1
  const pendingFrames = new Map()
  const cancelledIds = []
  let rafCalls = 0
  let executedFrameCallbacks = 0
  let querySelectorCalls = 0

  globalThis.requestAnimationFrame = (cb) => {
    rafCalls += 1
    const id = nextFrameId++
    pendingFrames.set(id, cb)
    return id
  }
  globalThis.cancelAnimationFrame = (id) => {
    cancelledIds.push(id)
    pendingFrames.delete(id)
  }
  const docListeners = new Map()
  const docBody = { tagName: 'BODY' }
  const docElement = { tagName: 'HTML' }

  globalThis.CSS = { escape: (value) => String(value) }
  globalThis.document = {
    body: docBody,
    documentElement: docElement,
    activeElement: docBody,
    addEventListener(type, fn, options) {
      if (!docListeners.has(type)) docListeners.set(type, [])
      docListeners.get(type).push({ fn, options })
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type)
      if (!list) return
      const idx = list.findIndex((entry) => entry.fn === fn)
      if (idx >= 0) list.splice(idx, 1)
    },
    querySelector(selector) {
      querySelectorCalls += 1
      return {
        selector,
        focus() {},
      }
    },
  }

  const env = {
    pendingFrames,
    cancelledIds,
    get rafCalls() { return rafCalls },
    get executedFrameCallbacks() { return executedFrameCallbacks },
    get querySelectorCalls() { return querySelectorCalls },
    dispatchFocusIn(target) {
      globalThis.document.activeElement = target
      const list = docListeners.get('focusin') ?? []
      for (const entry of Array.from(list)) {
        entry.fn({ target })
      }
    },
    flushFrames() {
      const entries = Array.from(pendingFrames.entries())
      pendingFrames.clear()
      for (const [, cb] of entries) {
        executedFrameCallbacks += 1
        cb(16)
      }
    },
  }

  try {
    return fn(env)
  } finally {
    globalThis.requestAnimationFrame = origRaf
    globalThis.cancelAnimationFrame = origCaf
    globalThis.document = origDocument
    globalThis.CSS = origCss
  }
}

function makeTabs(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `tab-${i}`,
    name: `doc-${i}.md`,
    path: `/docs/doc-${i}.md`,
    kind: 'text',
  }))
}

function hasWillChangeTransform(tabNode) {
  return String(tabNode.props.className ?? '').split(/\s+/).includes('will-change-transform')
}

function createKeyEvent(key, extra = {}) {
  let defaultPrevented = false
  return {
    key,
    ctrlKey: false,
    shiftKey: false,
    ...extra,
    preventDefault() {
      defaultPrevented = true
    },
    get defaultPrevented() {
      return defaultPrevented
    },
  }
}

function createDragEvent() {
  const store = new Map()
  return {
    preventDefault() {},
    dataTransfer: {
      effectAllowed: 'none',
      dropEffect: 'none',
      setData(k, v) { store.set(k, v) },
      getData(k) { return store.get(k) ?? '' },
    },
  }
}

let passed = 0
function test(name, fn) {
  try {
    fn()
    console.log(`PASS  ${name}`)
    passed += 1
  } catch (err) {
    console.error(`FAIL  ${name}`)
    console.error(err)
    process.exitCode = 1
  }
}

test('20 idle tabs render zero will-change-transform classes', () => {
  withMockBrowserEnv(() => {
    const harness = createHarness()
    const tabs = makeTabs(20)
    const { tabWrapperNodes } = harness.render({
      tabs,
      activeTabId: 'tab-0',
      onSelect: () => {},
      onClose: () => {},
      onReorder: () => {},
    })

    assert.equal(tabWrapperNodes.length, 20)
    const promotedCount = tabWrapperNodes.filter(hasWillChangeTransform).length
    assert.equal(promotedCount, 0, `expected 0 idle tabs with will-change-transform, got ${promotedCount}`)
    harness.unmount()
  })
})

test('active drag reordering enables will-change-transform only while dragging', () => {
  withMockBrowserEnv(() => {
    const harness = createHarness()
    const tabs = makeTabs(20)
    const props = {
      tabs,
      activeTabId: 'tab-0',
      onSelect: () => {},
      onClose: () => {},
      onReorder: () => {},
    }

    let { tabWrapperNodes } = harness.render(props)
    assert.equal(tabWrapperNodes.filter(hasWillChangeTransform).length, 0)

    tabWrapperNodes[0].props.onDragStart(createDragEvent())
    ;({ tabWrapperNodes } = harness.render(props))
    tabWrapperNodes[3].props.onDragOver(createDragEvent())
    ;({ tabWrapperNodes } = harness.render(props))

    const promotedDuringDrag = tabWrapperNodes.filter(hasWillChangeTransform).length
    assert.ok(promotedDuringDrag > 0, 'expected will-change-transform to be active during drag')

    tabWrapperNodes[0].props.onDragEnd()
    ;({ tabWrapperNodes } = harness.render(props))
    assert.equal(tabWrapperNodes.filter(hasWillChangeTransform).length, 0, 'expected will-change-transform cleared after drag end')
    harness.unmount()
  })
})

test('5 rapid ArrowRight presses coalesce frames, focus via tabElementsRef, and never call document.querySelector', () => {
  withMockBrowserEnv((env) => {
    const harness = createHarness()
    const tabs = makeTabs(20)
    let activeTabId = 'tab-0'
    const selectedIds = []

    const renderBar = () => harness.render({
      tabs,
      activeTabId,
      onSelect: (id) => {
        selectedIds.push(id)
        activeTabId = id
      },
      onClose: () => {},
      onReorder: () => {},
    })

    let { tabNodes } = renderBar()
    for (let step = 0; step < 5; step += 1) {
      const currentNode = tabNodes[step]
      currentNode.props.onKeyDown(createKeyEvent('ArrowRight'))
      ;({ tabNodes } = renderBar())
    }

    assert.deepEqual(selectedIds, ['tab-1', 'tab-2', 'tab-3', 'tab-4', 'tab-5'])
    assert.equal(env.rafCalls, 5, 'expected 5 rAF schedules')
    assert.equal(env.cancelledIds.length, 4, 'expected 4 earlier frames to be cancelled')
    assert.equal(env.pendingFrames.size, 1, 'expected only 1 pending focus frame')

    env.flushFrames()

    assert.equal(env.executedFrameCallbacks, 1, 'expected only 1 focus frame callback to execute')
    assert.equal(env.querySelectorCalls, 0, 'expected zero document.querySelector calls')

    for (let i = 0; i < tabs.length; i += 1) {
      const el = harness.tabDomElements.get(`tab-${i}`)
      if (i === 5) {
        assert.deepEqual(el.focusCalls, [{ preventScroll: true }])
      } else {
        assert.deepEqual(el.focusCalls, [])
      }
    }

    harness.unmount()
  })
})

test('Ctrl+Shift+ArrowRight focuses via tabElementsRef with preventScroll and zero document.querySelector calls', () => {
  withMockBrowserEnv((env) => {
    const harness = createHarness()
    let tabs = makeTabs(4)
    let reordered = null

    const renderBar = () => harness.render({
      tabs,
      activeTabId: 'tab-0',
      onSelect: () => {},
      onClose: () => {},
      onReorder: (ids) => {
        reordered = ids
        tabs = ids.map((id) => tabs.find((tab) => tab.id === id))
      },
    })

    const { tabNodes } = renderBar()
    tabNodes[0].props.onKeyDown(createKeyEvent('ArrowRight', { ctrlKey: true, shiftKey: true }))
    renderBar()

    assert.deepEqual(reordered, ['tab-1', 'tab-0', 'tab-2', 'tab-3'])
    assert.equal(env.pendingFrames.size, 1)

    env.flushFrames()

    assert.equal(env.querySelectorCalls, 0, 'expected zero document.querySelector calls')
    assert.deepEqual(harness.tabDomElements.get('tab-0').focusCalls, [{ preventScroll: true }])

    harness.unmount()
  })
})

test('closing a target tab before scheduled focus frame runs skips focus safely', () => {
  withMockBrowserEnv((env) => {
    const harness = createHarness()
    let tabs = makeTabs(3)

    const renderBar = () => harness.render({
      tabs,
      activeTabId: tabs[0].id,
      onSelect: () => {},
      onClose: () => {},
      onReorder: () => {},
    })

    const { tabNodes } = renderBar()
    tabNodes[0].props.onKeyDown(createKeyEvent('ArrowRight'))
    assert.equal(env.pendingFrames.size, 1)

    // Remove tab-1 before the scheduled rAF fires
    tabs = tabs.filter((tab) => tab.id !== 'tab-1')
    renderBar()

    env.flushFrames()

    assert.equal(env.querySelectorCalls, 0)
    assert.deepEqual(harness.tabDomElements.get('tab-1').focusCalls, [])
    harness.unmount()
  })
})

test('unmounting DocumentTabBar cancels any pending focus animation frame', () => {
  withMockBrowserEnv((env) => {
    const harness = createHarness()
    const tabs = makeTabs(3)
    const { tabNodes } = harness.render({
      tabs,
      activeTabId: 'tab-0',
      onSelect: () => {},
      onClose: () => {},
      onReorder: () => {},
    })

    tabNodes[0].props.onKeyDown(createKeyEvent('ArrowRight'))
    assert.equal(env.pendingFrames.size, 1)

    harness.unmount()

    assert.equal(env.cancelledIds.length, 1, 'expected pending focus frame to be cancelled on unmount')
    assert.equal(env.pendingFrames.size, 0, 'expected zero pending frames after unmount')

    env.flushFrames()
    assert.equal(env.executedFrameCallbacks, 0)
    assert.equal(env.querySelectorCalls, 0)
  })
})

function findCloseButtonNode(node) {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findCloseButtonNode(child)
      if (found) return found
    }
    return null
  }
  if (node.type === 'button' && node.props?.role !== 'tab') return node
  if (node.props?.children) return findCloseButtonNode(node.props.children)
  return null
}

function findNestedButtons(node, results = []) {
  if (!node || typeof node !== 'object') return results
  if (Array.isArray(node)) {
    for (const child of node) findNestedButtons(child, results)
    return results
  }
  if (node.type === 'button') results.push(node)
  if (node.props?.children) findNestedButtons(node.props.children, results)
  return results
}

test('Enter and Space from nested close button are ignored by onTabKeyDown', () => {
  withMockBrowserEnv(() => {
    const harness = createHarness()
    const tabs = makeTabs(3)
    const selectedIds = []
    const { tabNodes } = harness.render({
      tabs,
      activeTabId: 'tab-0',
      onSelect: (id) => selectedIds.push(id),
      onClose: () => {},
      onReorder: () => {},
    })

    const tabEl = harness.tabDomElements.get('tab-1')
    for (const key of ['Enter', ' ']) {
      const event = createKeyEvent(key, {
        target: tabEl.closeButtonEl,
        currentTarget: tabEl,
      })
      tabNodes[1].props.onKeyDown(event)
      assert.equal(event.defaultPrevented, false, `expected ${key} on nested close button not to be prevented`)
    }
    assert.deepEqual(selectedIds, [], 'expected nested close button Enter/Space not to call onSelect')
    harness.unmount()
  })
})

test('middle-click closes target tab and prevents middle-button mousedown default', () => {
  withMockBrowserEnv(() => {
    const harness = createHarness()
    const tabs = makeTabs(3)
    const closedIds = []
    const { tabWrapperNodes } = harness.render({
      tabs,
      activeTabId: 'tab-0',
      onSelect: () => {},
      onClose: (id) => closedIds.push(id),
      onReorder: () => {},
    })

    let mdPrevented = false
    tabWrapperNodes[1].props.onMouseDown({
      button: 1,
      preventDefault() { mdPrevented = true },
    })
    assert.equal(mdPrevented, true, 'expected middle-button mousedown to preventDefault')

    let auxPrevented = false
    tabWrapperNodes[1].props.onAuxClick({
      button: 1,
      preventDefault() { auxPrevented = true },
    })
    assert.equal(auxPrevented, true, 'expected middle-button auxclick to preventDefault')
    assert.deepEqual(closedIds, ['tab-1'])

    // Primary button auxclick must be ignored
    tabWrapperNodes[2].props.onAuxClick({
      button: 0,
      preventDefault() {},
    })
    assert.deepEqual(closedIds, ['tab-1'])
    harness.unmount()
  })
})

test('focus handoff waits until closed tab leaves tabs and skips when last tab closes', () => {
  withMockBrowserEnv((env) => {
    const harness = createHarness()
    let tabs = makeTabs(3)
    let activeTabId = 'tab-1'
    let allowClose = false

    const renderBar = () => harness.render({
      tabs,
      activeTabId,
      onSelect: (id) => { activeTabId = id },
      onClose: (id) => {
        if (allowClose) {
          tabs = tabs.filter((tab) => tab.id !== id)
          activeTabId = tabs[0]?.id ?? ''
        }
      },
      onReorder: () => {},
    })

    let { tabWrapperNodes } = renderBar()
    const tab1El = harness.tabDomElements.get('tab-1')
    globalThis.document.activeElement = tab1El.closeButtonEl

    // Dirty tab scenario: onClose opens dialog without removing tab-1 yet
    const closeBtn1 = findCloseButtonNode(tabWrapperNodes[1])
    assert.ok(closeBtn1, 'expected sibling close button inside tab-1 wrapper')
    closeBtn1.props.onClick({ stopPropagation() {} })
    ;({ tabWrapperNodes } = renderBar())
    assert.equal(env.pendingFrames.size, 0, 'must not steal focus while dirty tab remains in tabs')

    // User confirms discard -> tab-1 leaves tabs -> focus moves to adjacent tab-2
    tabs = tabs.filter((tab) => tab.id !== 'tab-1')
    activeTabId = 'tab-2'
    ;({ tabWrapperNodes } = renderBar())
    assert.equal(env.pendingFrames.size, 1, 'expected focus handoff once closed tab leaves tabs')
    env.flushFrames()
    assert.deepEqual(harness.tabDomElements.get('tab-2').focusCalls, [{ preventScroll: true }])

    // Close remaining tabs down to empty: closing last tab must skip scheduleTabFocus
    allowClose = true
    tabs = [tabs[0]]
    activeTabId = tabs[0].id
    ;({ tabWrapperNodes } = renderBar())
    const lastEl = harness.tabDomElements.get(tabs[0].id)
    globalThis.document.activeElement = lastEl.closeButtonEl
    const lastCloseBtn = findCloseButtonNode(tabWrapperNodes[0])
    lastCloseBtn.props.onClick({ stopPropagation() {} })
    renderBar()
    assert.equal(env.pendingFrames.size, 0, 'closing last tab must not schedule focus')
    harness.unmount()
  })
})

test('activeTabId change scrolls active tab into view', () => {
  withMockBrowserEnv(() => {
    const harness = createHarness()
    const tabs = makeTabs(14)
    harness.render({
      tabs,
      activeTabId: 'tab-0',
      onSelect: () => {},
      onClose: () => {},
      onReorder: () => {},
    })
    harness.render({
      tabs,
      activeTabId: 'tab-13',
      onSelect: () => {},
      onClose: () => {},
      onReorder: () => {},
    })
    assert.deepEqual(
      harness.tabDomElements.get('tab-13').scrollCalls,
      [{ block: 'nearest', inline: 'nearest' }],
    )
    harness.unmount()
  })
})

function createWheelEvent(deltaY, deltaX = 0) {
  let defaultPrevented = false
  return {
    deltaX,
    deltaY,
    preventDefault() {
      defaultPrevented = true
    },
    get defaultPrevented() {
      return defaultPrevented
    },
  }
}

test('vertical wheel translates deltaY into strip scrollLeft on overflow and outer wrapper avoids h-[38px] overflow-hidden clipping', () => {
  withMockBrowserEnv(() => {
    const harness = createHarness()
    const tabs = makeTabs(20)
    const { tabBarNode } = harness.render({
      tabs,
      activeTabId: 'tab-0',
      onSelect: () => {},
      onClose: () => {},
      onReorder: () => {},
    })

    const outerClasses = String(tabBarNode?.props?.className ?? '').split(/\s+/)
    assert.ok(outerClasses.includes('min-h-[38px]'), 'expected outer container to use min-h-[38px]')
    assert.ok(!outerClasses.includes('h-[38px]'), 'expected outer container not to clip with rigid h-[38px]')
    assert.ok(!outerClasses.includes('overflow-hidden'), 'expected outer container not to clip scrollbar with overflow-hidden')

    const wheelEntries = harness.stripEl.listeners.get('wheel') ?? []
    assert.equal(wheelEntries.length, 1, 'expected a wheel listener registered on stripRef')
    assert.equal(wheelEntries[0].options?.passive, false, 'expected non-passive wheel listener so preventDefault works')

    // Non-overflowing strip: wheel must pass through without preventDefault
    harness.stripEl.scrollWidth = 400
    harness.stripEl.clientWidth = 400
    harness.stripEl.scrollLeft = 0
    const nonOverflowEvent = createWheelEvent(120, 0)
    harness.stripEl.dispatchEvent('wheel', nonOverflowEvent)
    assert.equal(nonOverflowEvent.defaultPrevented, false, 'non-overflowing strip must not preventDefault')
    assert.equal(harness.stripEl.scrollLeft, 0)

    // Overflowing strip with dominant vertical deltaY: translates to scrollLeft and prevents default
    harness.stripEl.scrollWidth = 1200
    harness.stripEl.clientWidth = 400
    harness.stripEl.scrollLeft = 0
    const verticalEvent = createWheelEvent(120, 10)
    harness.stripEl.dispatchEvent('wheel', verticalEvent)
    assert.equal(verticalEvent.defaultPrevented, true, 'vertical wheel on overflowing strip must preventDefault')
    assert.equal(harness.stripEl.scrollLeft, 120)

    // Dominant horizontal deltaX: must pass through untouched
    const horizontalEvent = createWheelEvent(20, 80)
    harness.stripEl.dispatchEvent('wheel', horizontalEvent)
    assert.equal(horizontalEvent.defaultPrevented, false, 'dominant horizontal wheel must not preventDefault')
    assert.equal(harness.stripEl.scrollLeft, 120)

    harness.unmount()
    assert.equal((harness.stripEl.listeners.get('wheel') ?? []).length, 0, 'wheel listener must be removed on unmount')
  })
})

test('Ctrl+Shift+ArrowRight scrolls reordered active tab into view inside scheduled focus frame', () => {
  withMockBrowserEnv((env) => {
    const harness = createHarness()
    let tabs = makeTabs(8)

    const renderBar = () => harness.render({
      tabs,
      activeTabId: 'tab-0',
      onSelect: () => {},
      onClose: () => {},
      onReorder: (ids) => {
        tabs = ids.map((id) => tabs.find((tab) => tab.id === id))
      },
    })

    const { tabNodes } = renderBar()
    const tab0El = harness.tabDomElements.get('tab-0')
    tab0El.scrollCalls.length = 0

    tabNodes[0].props.onKeyDown(createKeyEvent('ArrowRight', { ctrlKey: true, shiftKey: true }))
    renderBar()
    assert.equal(env.pendingFrames.size, 1)

    env.flushFrames()

    assert.equal(env.querySelectorCalls, 0, 'expected zero document.querySelector calls')
    assert.deepEqual(tab0El.focusCalls, [{ preventScroll: true }])
    assert.deepEqual(
      tab0El.scrollCalls,
      [{ block: 'nearest', inline: 'nearest' }],
      'expected Ctrl+Shift+ArrowRight to scroll reordered tab into view',
    )
    harness.unmount()
  })
})

test('cancelled dirty-tab close clears pendingCloseFocusRef when editor receives focus and does not steal focus on later Ctrl+W', () => {
  withMockBrowserEnv((env) => {
    const harness = createHarness()
    let tabs = makeTabs(3)
    let activeTabId = 'tab-1'

    const renderBar = () => harness.render({
      tabs,
      activeTabId,
      onSelect: (id) => { activeTabId = id },
      onClose: () => {
        // Dirty tab: opens SaveConfirmDialog without removing tab-1 yet
      },
      onReorder: () => {},
    })

    let { tabWrapperNodes } = renderBar()
    const tab1El = harness.tabDomElements.get('tab-1')
    globalThis.document.activeElement = tab1El.closeButtonEl

    // Click close on dirty tab-1 -> records pendingCloseFocusRef
    const closeBtn1 = findCloseButtonNode(tabWrapperNodes[1])
    closeBtn1.props.onClick({ stopPropagation() {} })
    renderBar()
    assert.equal(env.pendingFrames.size, 0)

    // Dialog opens and receives focus -> must NOT clear pendingCloseFocusRef
    const dialogBtn = {
      tagName: 'BUTTON',
      closest(selector) {
        return selector.includes('[role="dialog"]') ? { role: 'dialog' } : null
      },
    }
    env.dispatchFocusIn(dialogBtn)

    // User cancels dialog and clicks into editor (non-dialog element outside tabListRef)
    const editorEl = {
      tagName: 'TEXTAREA',
      closest() { return null },
    }
    env.dispatchFocusIn(editorEl)

    // Later, user presses Ctrl+W from editor -> tab-1 leaves tabs
    tabs = tabs.filter((tab) => tab.id !== 'tab-1')
    activeTabId = 'tab-2'
    renderBar()

    assert.equal(env.pendingFrames.size, 0, 'must not schedule tab focus when focus moved to editor after cancelled close')
    env.flushFrames()
    assert.deepEqual(harness.tabDomElements.get('tab-2').focusCalls, [])

    // Also verify guard when focus moves directly to editorEl without a focusin event
    const tab2El = harness.tabDomElements.get('tab-2')
    globalThis.document.activeElement = tab2El.closeButtonEl
    ;({ tabWrapperNodes } = renderBar())
    const closeBtn2 = findCloseButtonNode(tabWrapperNodes[1])
    closeBtn2.props.onClick({ stopPropagation() {} })
    renderBar()

    // Editor holds activeElement directly when tab-2 is removed
    globalThis.document.activeElement = editorEl
    tabs = tabs.filter((tab) => tab.id !== 'tab-2')
    activeTabId = 'tab-0'
    renderBar()

    assert.equal(env.pendingFrames.size, 0, 'must not steal focus when activeElement is outside tabListRef')
    env.flushFrames()
    assert.deepEqual(harness.tabDomElements.get('tab-0').focusCalls, [])

    harness.unmount()
  })
})

test('confirmed dirty-tab close from dialog preserves focus handoff when dialog unmounts to document.body', () => {
  withMockBrowserEnv((env) => {
    const harness = createHarness()
    let tabs = makeTabs(3)
    let activeTabId = 'tab-1'

    const renderBar = () => harness.render({
      tabs,
      activeTabId,
      onSelect: (id) => { activeTabId = id },
      onClose: () => {},
      onReorder: () => {},
    })

    const { tabWrapperNodes } = renderBar()
    const tab1El = harness.tabDomElements.get('tab-1')
    globalThis.document.activeElement = tab1El.closeButtonEl

    const closeBtn1 = findCloseButtonNode(tabWrapperNodes[1])
    closeBtn1.props.onClick({ stopPropagation() {} })
    renderBar()

    // Focus moves into SaveConfirmDialog
    const dialogBtn = {
      tagName: 'BUTTON',
      closest(selector) {
        return selector.includes('[role="dialog"]') ? { role: 'dialog' } : null
      },
    }
    env.dispatchFocusIn(dialogBtn)

    // User confirms discard -> dialog unmounts -> activeElement falls back to document.body -> tab-1 removed
    globalThis.document.activeElement = globalThis.document.body
    tabs = tabs.filter((tab) => tab.id !== 'tab-1')
    activeTabId = 'tab-2'
    renderBar()

    assert.equal(env.pendingFrames.size, 1, 'confirmed dirty-tab close must hand focus to adjacent tab')
    env.flushFrames()
    assert.deepEqual(harness.tabDomElements.get('tab-2').focusCalls, [{ preventScroll: true }])

    harness.unmount()
  })
})

test('WAI-ARIA contract: no nested buttons in role=tab, new-tab button outside role=tablist, close buttons tabIndex=-1, dirty focus-visible, and Delete closes focused tab', () => {
  withMockBrowserEnv((env) => {
    const harness = createHarness()
    let tabs = [
      { id: 'tab-0', name: 'doc-0.md', path: '/docs/doc-0.md', dirty: true, kind: 'text' },
      { id: 'tab-1', name: 'doc-1.md', path: '/docs/doc-1.md', dirty: false, kind: 'text' },
      { id: 'tab-2', name: 'doc-2.md', path: '/docs/doc-2.md', dirty: false, kind: 'text' },
    ]
    let activeTabId = 'tab-0'

    const renderBar = () => harness.render({
      tabs,
      activeTabId,
      onSelect: (id) => { activeTabId = id },
      onClose: (id) => {
        tabs = tabs.filter((tab) => tab.id !== id)
        if (activeTabId === id) activeTabId = tabs[0]?.id ?? ''
      },
      onReorder: () => {},
      onNew: () => {},
      panelId: 'test-tabpanel',
      tabIdPrefix: 'test-tabs',
    })

    const { tabNodes, tabWrapperNodes, tabListNode, stripNode } = renderBar()

    // role="tablist" is on stripRef, not the outer bar containing New Tab button
    assert.equal(tabListNode, stripNode, 'role="tablist" must be on the strip container')
    const directTablistChildren = Array.isArray(tabListNode.props.children)
      ? tabListNode.props.children.flat()
      : [tabListNode.props.children]
    const directTablistButtons = directTablistChildren.filter((child) => child && child.type === 'button')
    assert.equal(directTablistButtons.length, 0, 'role="tablist" must not contain direct <button> children such as New Tab')

    // Each role="tab" is a <button> with id, aria-controls, and zero nested buttons
    assert.equal(tabNodes.length, 3)
    for (let i = 0; i < tabNodes.length; i += 1) {
      const tabNode = tabNodes[i]
      assert.equal(tabNode.type, 'button', 'role="tab" should be a native <button>')
      assert.equal(tabNode.props.type, 'button')
      assert.equal(tabNode.props['aria-controls'], 'test-tabpanel')
      assert.equal(tabNode.props.id, `test-tabs-tab-tab-${i}`)
      assert.equal(tabNode.props.tabIndex, i === 0 ? 0 : -1)
      const nestedButtons = findNestedButtons(tabNode.props.children)
      assert.equal(nestedButtons.length, 0, 'role="tab" must not contain nested <button> elements')

      const closeBtn = findCloseButtonNode(tabWrapperNodes[i])
      assert.ok(closeBtn, `expected sibling close button for tab-${i}`)
      assert.equal(closeBtn.props.tabIndex, -1, 'close button must have tabIndex={-1}')
    }

    // Dirty tab close button dot and X support group-focus-visible/btn
    const dirtyCloseBtn = findCloseButtonNode(tabWrapperNodes[0])
    const dirtyChildren = Array.isArray(dirtyCloseBtn.props.children?.props?.children)
      ? dirtyCloseBtn.props.children.props.children
      : []
    const dotClasses = String(dirtyChildren[0]?.props?.className ?? '').split(/\s+/)
    const xClasses = String(dirtyChildren[1]?.props?.className ?? '').split(/\s+/)
    assert.ok(dotClasses.includes('group-focus-visible/btn:hidden'), 'dirty dot must hide on group-focus-visible/btn')
    assert.ok(xClasses.includes('group-focus-visible/btn:block'), 'dirty X icon must show on group-focus-visible/btn')

    // Pressing Delete on focused tab-1 closes it and hands focus to adjacent tab-2
    const tab1El = harness.tabDomElements.get('tab-1')
    globalThis.document.activeElement = tab1El
    const deleteEvent = createKeyEvent('Delete', { target: tab1El, currentTarget: tab1El })
    tabNodes[1].props.onKeyDown(deleteEvent)
    assert.equal(deleteEvent.defaultPrevented, true, 'Delete key must preventDefault')
    renderBar()
    assert.deepEqual(tabs.map((tab) => tab.id), ['tab-0', 'tab-2'])
    assert.equal(env.pendingFrames.size, 1, 'Delete close must schedule focus handoff')
    env.flushFrames()
    assert.deepEqual(harness.tabDomElements.get('tab-2').focusCalls, [{ preventScroll: true }])

    harness.unmount()
  })
})

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
