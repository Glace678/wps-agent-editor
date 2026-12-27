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
        if (prev?.cleanup) prev.cleanup()
        const cleanup = setup()
        const entry = { deps, cleanup: typeof cleanup === 'function' ? cleanup : null }
        hooks[idx] = entry
        effects[idx] = entry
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
  const refCallbacks = new Map()

  function getOrCreateDomElement(tabId) {
    if (!tabDomElements.has(tabId)) {
      const focusCalls = []
      const scrollCalls = []
      const closeButtonEl = { tagName: 'BUTTON', tabId }
      tabDomElements.set(tabId, {
        tabId,
        offsetWidth: 120,
        focusCalls,
        scrollCalls,
        closeButtonEl,
        contains(node) {
          return node === this || node === closeButtonEl
        },
        focus(options) {
          focusCalls.push(options)
        },
        scrollIntoView(options) {
          scrollCalls.push(options)
        },
      })
    }
    return tabDomElements.get(tabId)
  }

  function collectTabNodes(node, result = []) {
    if (!node || typeof node !== 'object') return result
    if (Array.isArray(node)) {
      for (const child of node) collectTabNodes(child, result)
      return result
    }
    if (typeof node.type === 'function') {
      collectTabNodes(node.type(node.props), result)
      return result
    }
    if (node.props?.role === 'tab') {
      result.push(node)
    }
    if (node.props?.children) {
      collectTabNodes(node.props.children, result)
    }
    return result
  }

  function render(props) {
    assert.ok(mounted, 'Cannot render after unmount')
    hookIndex = 0
    const renderComponent = typeof DocumentTabBar === 'function' ? DocumentTabBar : DocumentTabBar.type
    const tree = renderComponent(props)
    const tabNodes = collectTabNodes(tree)
    const nextIds = new Set()

    for (const node of tabNodes) {
      const tabId = node.props['data-document-tab-id']
      nextIds.add(tabId)
      if (typeof node.props.ref === 'function') {
        const el = getOrCreateDomElement(tabId)
        node.props.ref(el)
        refCallbacks.set(tabId, node.props.ref)
      }
    }

    for (const [tabId, refCb] of Array.from(refCallbacks.entries())) {
      if (!nextIds.has(tabId)) {
        refCb(null)
        refCallbacks.delete(tabId)
      }
    }

    return { tree, tabNodes }
  }

  function unmount() {
    mounted = false
    for (const [, refCb] of Array.from(refCallbacks.entries())) {
      refCb(null)
    }
    refCallbacks.clear()
    for (const entry of effects) {
      if (entry?.cleanup) {
        entry.cleanup()
        entry.cleanup = null
      }
    }
  }

  return { render, unmount, tabDomElements }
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
  globalThis.CSS = { escape: (value) => String(value) }
  globalThis.document = {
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
    const { tabNodes } = harness.render({
      tabs,
      activeTabId: 'tab-0',
      onSelect: () => {},
      onClose: () => {},
      onReorder: () => {},
    })

    assert.equal(tabNodes.length, 20)
    const promotedCount = tabNodes.filter(hasWillChangeTransform).length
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

    let { tabNodes } = harness.render(props)
    assert.equal(tabNodes.filter(hasWillChangeTransform).length, 0)

    tabNodes[0].props.onDragStart(createDragEvent())
    ;({ tabNodes } = harness.render(props))
    tabNodes[3].props.onDragOver(createDragEvent())
    ;({ tabNodes } = harness.render(props))

    const promotedDuringDrag = tabNodes.filter(hasWillChangeTransform).length
    assert.ok(promotedDuringDrag > 0, 'expected will-change-transform to be active during drag')

    tabNodes[0].props.onDragEnd()
    ;({ tabNodes } = harness.render(props))
    assert.equal(tabNodes.filter(hasWillChangeTransform).length, 0, 'expected will-change-transform cleared after drag end')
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

function findButtonNode(node) {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findButtonNode(child)
      if (found) return found
    }
    return null
  }
  if (node.type === 'button') return node
  if (node.props?.children) return findButtonNode(node.props.children)
  return null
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
    const { tabNodes } = harness.render({
      tabs,
      activeTabId: 'tab-0',
      onSelect: () => {},
      onClose: (id) => closedIds.push(id),
      onReorder: () => {},
    })

    let mdPrevented = false
    tabNodes[1].props.onMouseDown({
      button: 1,
      preventDefault() { mdPrevented = true },
    })
    assert.equal(mdPrevented, true, 'expected middle-button mousedown to preventDefault')

    let auxPrevented = false
    tabNodes[1].props.onAuxClick({
      button: 1,
      preventDefault() { auxPrevented = true },
    })
    assert.equal(auxPrevented, true, 'expected middle-button auxclick to preventDefault')
    assert.deepEqual(closedIds, ['tab-1'])

    // Primary button auxclick must be ignored
    tabNodes[2].props.onAuxClick({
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

    let { tabNodes } = renderBar()
    const tab1El = harness.tabDomElements.get('tab-1')
    globalThis.document.activeElement = tab1El.closeButtonEl

    // Dirty tab scenario: onClose opens dialog without removing tab-1 yet
    const closeBtn1 = findButtonNode(tabNodes[1])
    assert.ok(closeBtn1, 'expected close button inside tab-1')
    closeBtn1.props.onClick({ stopPropagation() {} })
    ;({ tabNodes } = renderBar())
    assert.equal(env.pendingFrames.size, 0, 'must not steal focus while dirty tab remains in tabs')

    // User confirms discard -> tab-1 leaves tabs -> focus moves to adjacent tab-2
    tabs = tabs.filter((tab) => tab.id !== 'tab-1')
    activeTabId = 'tab-2'
    ;({ tabNodes } = renderBar())
    assert.equal(env.pendingFrames.size, 1, 'expected focus handoff once closed tab leaves tabs')
    env.flushFrames()
    assert.deepEqual(harness.tabDomElements.get('tab-2').focusCalls, [{ preventScroll: true }])

    // Close remaining tabs down to empty: closing last tab must skip scheduleTabFocus
    allowClose = true
    tabs = [tabs[0]]
    activeTabId = tabs[0].id
    ;({ tabNodes } = renderBar())
    const lastEl = harness.tabDomElements.get(tabs[0].id)
    globalThis.document.activeElement = lastEl.closeButtonEl
    const lastCloseBtn = findButtonNode(tabNodes[0])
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

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
