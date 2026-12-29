/**
 * Pure-Node regression tests for:
 *  1. FileTree viewport windowing on 1,000-entry directories (plus <=80 & 0-height fallbacks)
 *  2. Zero per-row theme MutationObserver / APP_THEME_EVENT allocations on closed FileHoverCards
 *  3. Shared open-only theme subscription + immediate isDark sync on open
 *  4. rAF-coalesced scroll repositioning reads (<=2 getBoundingClientRect calls per 60-event burst)
 *
 * Run: TSX_TSCONFIG_PATH=tsconfig.web.json node --import tsx scripts/test-file-tree-hover-windowing.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'

const require = createRequire(import.meta.url)
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function createMockEnvironment() {
  const dom = new JSDOM('<div id="scroll-host" style="overflow-y: auto;"><div id="root"></div></div>', {
    url: 'http://localhost/',
  })
  const { window } = dom
  const { document } = window

  // Track MutationObserver allocations and active instances.
  let mutationObserverConstructed = 0
  let mutationObserverActive = 0
  const mutationObservers = new Set()

  class InstrumentedMutationObserver {
    constructor(callback) {
      mutationObserverConstructed += 1
      this._callback = callback
      this._observing = false
    }

    observe() {
      if (!this._observing) {
        this._observing = true
        mutationObserverActive += 1
        mutationObservers.add(this)
      }
    }

    disconnect() {
      if (this._observing) {
        this._observing = false
        mutationObserverActive -= 1
        mutationObservers.delete(this)
      }
    }

    takeRecords() {
      return []
    }

    _notify() {
      if (this._observing) {
        this._callback([], this)
      }
    }
  }

  // Track ResizeObserver instances.
  const resizeObservers = new Set()
  class InstrumentedResizeObserver {
    constructor(callback) {
      this._callback = callback
      this._targets = new Set()
      resizeObservers.add(this)
    }

    observe(target) {
      this._targets.add(target)
    }

    unobserve(target) {
      this._targets.delete(target)
    }

    disconnect() {
      this._targets.clear()
      resizeObservers.delete(this)
    }

    _trigger() {
      if (this._targets.size > 0) {
        this._callback([], this)
      }
    }
  }

  // Track APP_THEME_EVENT listeners on window.
  let themeListenersAdded = 0
  let themeListenersActive = 0
  let themeCallbacksFired = 0
  const origAddEventListener = window.addEventListener.bind(window)
  const origRemoveEventListener = window.removeEventListener.bind(window)
  const wrappedThemeListeners = new Map()

  window.addEventListener = (type, listener, options) => {
    if (type === 'app-theme-change' && typeof listener === 'function') {
      themeListenersAdded += 1
      themeListenersActive += 1
      const wrapped = (...args) => {
        themeCallbacksFired += 1
        return listener(...args)
      }
      wrappedThemeListeners.set(listener, wrapped)
      return origAddEventListener(type, wrapped, options)
    }
    return origAddEventListener(type, listener, options)
  }

  window.removeEventListener = (type, listener, options) => {
    if (type === 'app-theme-change' && typeof listener === 'function') {
      const wrapped = wrappedThemeListeners.get(listener)
      if (wrapped) {
        wrappedThemeListeners.delete(listener)
        themeListenersActive -= 1
        return origRemoveEventListener(type, wrapped, options)
      }
    }
    return origRemoveEventListener(type, listener, options)
  }

  // Manual requestAnimationFrame queue so tests can inspect coalescing deterministically.
  let nextRafId = 1
  let rafScheduledCount = 0
  let rafCancelledCount = 0
  const rafQueue = new Map()

  const requestAnimationFrame = (cb) => {
    const id = nextRafId++
    rafScheduledCount += 1
    rafQueue.set(id, cb)
    return id
  }

  const cancelAnimationFrame = (id) => {
    if (rafQueue.delete(id)) {
      rafCancelledCount += 1
    }
  }

  const flushAnimationFrames = () => {
    const callbacks = [...rafQueue.values()]
    rafQueue.clear()
    for (const cb of callbacks) cb(16)
  }

  window.requestAnimationFrame = requestAnimationFrame
  window.cancelAnimationFrame = cancelAnimationFrame
  window.MutationObserver = InstrumentedMutationObserver
  window.ResizeObserver = InstrumentedResizeObserver

  // Provide matchMedia for theme.ts if ever invoked.
  window.matchMedia = () => ({
    matches: false,
    media: '',
    addEventListener() {},
    removeEventListener() {},
  })

  // Track getBoundingClientRect reads across all elements.
  let rectReadCount = 0
  const defaultRect = {
    top: 100,
    left: 20,
    right: 220,
    bottom: 136,
    width: 200,
    height: 36,
    x: 20,
    y: 100,
    toJSON() { return this },
  }
  const origGetBoundingClientRect = window.HTMLElement.prototype.getBoundingClientRect
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    rectReadCount += 1
    return { ...defaultRect }
  }

  const globals = {
    window,
    document,
    navigator: window.navigator,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    MouseEvent: window.MouseEvent,
    MutationObserver: InstrumentedMutationObserver,
    ResizeObserver: InstrumentedResizeObserver,
    requestAnimationFrame,
    cancelAnimationFrame,
    getComputedStyle: window.getComputedStyle.bind(window),
    IS_REACT_ACT_ENVIRONMENT: true,
  }

  const savedGlobals = Object.entries(globals).map(([key, value]) => {
    const prev = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    return [key, prev]
  })

  const prevSvgExt = require.extensions['.svg']
  require.extensions['.svg'] = (mod, filename) => {
    mod.exports = filename
  }

  return {
    dom,
    window,
    document,
    scrollHost: document.getElementById('scroll-host'),
    rootHost: document.getElementById('root'),
    flushAnimationFrames,
    triggerResizeObservers() {
      for (const ro of resizeObservers) ro._trigger()
    },
    triggerDocumentThemeChange(isDark) {
      document.documentElement.classList.toggle('dark', isDark)
      document.documentElement.classList.toggle('light', !isDark)
      for (const mo of mutationObservers) mo._notify()
      window.dispatchEvent(new window.CustomEvent('app-theme-change', { detail: isDark ? 'dark' : 'light' }))
    },
    getMetrics() {
      return {
        mutationObserverConstructed,
        mutationObserverActive,
        themeListenersAdded,
        themeListenersActive,
        themeCallbacksFired,
        rafScheduledCount,
        rafCancelledCount,
        pendingRafCount: rafQueue.size,
        rectReadCount,
        resizeObserverCount: resizeObservers.size,
      }
    },
    resetCounters() {
      rafScheduledCount = 0
      rafCancelledCount = 0
      rectReadCount = 0
      themeCallbacksFired = 0
    },
    cleanup() {
      window.HTMLElement.prototype.getBoundingClientRect = origGetBoundingClientRect
      if (prevSvgExt) require.extensions['.svg'] = prevSvgExt
      else delete require.extensions['.svg']
      for (const [key, prev] of savedGlobals) {
        if (prev) Object.defineProperty(globalThis, key, prev)
        else delete globalThis[key]
      }
      dom.window.close()
    },
  }
}

function setElementBox(el, { clientHeight, scrollTop = 0 }) {
  Object.defineProperty(el, 'clientHeight', {
    configurable: true,
    get: () => clientHeight,
  })
  el.scrollTop = scrollTop
}

function makeEntries(dirCount, fileCount, rootDir = '/workspace') {
  const entries = []
  const max = Math.max(dirCount, fileCount)
  // Interleave dirs and files to prove FileTree keeps directories before files.
  for (let i = 0; i < max; i += 1) {
    if (i < fileCount) {
      entries.push({
        name: `file-${String(i).padStart(4, '0')}.txt`,
        path: `${rootDir}/file-${String(i).padStart(4, '0')}.txt`,
        isDirectory: false,
      })
    }
    if (i < dirCount) {
      entries.push({
        name: `dir-${String(i).padStart(4, '0')}`,
        path: `${rootDir}/dir-${String(i).padStart(4, '0')}`,
        isDirectory: true,
      })
    }
  }
  return entries
}

let passed = 0
async function test(name, fn) {
  try {
    await fn()
    console.log(`PASS  ${name}`)
    passed += 1
  } catch (err) {
    console.error(`FAIL  ${name}`)
    console.error(err)
    process.exitCode = 1
  }
}

async function main() {
  const env = createMockEnvironment()
  let root
  try {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { FileTree } = await import('../src/components/file-manager/FileTree.tsx')
    const { FileHoverCard } = await import('../src/components/file-manager/FileHoverCard.tsx')

    await test('FileTree windows 1,000 entries to the visible scroll window + overscan and keeps dirs before files', async () => {
      setElementBox(env.scrollHost, { clientHeight: 360, scrollTop: 0 })
      root = createRoot(env.rootHost)
      try {
        const entries = makeEntries(200, 800)

        await act(async () => {
          root.render(createElement(FileTree, {
            entries,
            onOpenFile() {},
            onOpenDir() {},
          }))
        })

        const initialButtons = [...env.rootHost.querySelectorAll('button')]
        assert.ok(
          initialButtons.length > 0 && initialButtons.length <= 40,
          `expected bounded visible window (<=40 rows) for 1,000 entries, got ${initialButtons.length}`,
        )
        // First visible rows must all be directories (dir-0000, dir-0001, ...).
        assert.equal(initialButtons[0].textContent, 'dir-0000')
        assert.equal(initialButtons[1].textContent, 'dir-0001')

        // Closed rows in the 1,000-entry tree must allocate 0 theme observers and 0 theme listeners.
        const metricsAfterMount = env.getMetrics()
        assert.equal(
          metricsAfterMount.mutationObserverConstructed,
          0,
          `expected 0 theme MutationObservers for closed rows, got ${metricsAfterMount.mutationObserverConstructed}`,
        )
        assert.equal(
          metricsAfterMount.themeListenersActive,
          0,
          `expected 0 APP_THEME_EVENT listeners for closed rows, got ${metricsAfterMount.themeListenersActive}`,
        )

        // Scroll to the boundary between dir-0199 (index 199) and file-0000.txt (index 200): 200 * 36 = 7200.
        env.scrollHost.scrollTop = 7200
        await act(async () => {
          env.scrollHost.dispatchEvent(new env.window.Event('scroll'))
          env.flushAnimationFrames()
        })

        const scrolledButtons = [...env.rootHost.querySelectorAll('button')]
        const scrolledLabels = scrolledButtons.map((b) => b.textContent)
        assert.ok(
          scrolledButtons.length > 0 && scrolledButtons.length <= 40,
          `expected bounded scrolled window (<=40 rows), got ${scrolledButtons.length}`,
        )
        assert.ok(scrolledLabels.includes('dir-0199'), 'expected dir-0199 near boundary')
        assert.ok(scrolledLabels.includes('file-0000.txt'), 'expected file-0000.txt after dir-0199')
        assert.ok(
          scrolledLabels.indexOf('dir-0199') < scrolledLabels.indexOf('file-0000.txt'),
          'directories must remain ordered before files',
        )

        // ResizeObserver should expand the rendered window when viewport grows.
        setElementBox(env.scrollHost, { clientHeight: 720, scrollTop: 7200 })
        await act(async () => {
          env.triggerResizeObservers()
          env.flushAnimationFrames()
        })
        const resizedButtons = [...env.rootHost.querySelectorAll('button')]
        assert.ok(
          resizedButtons.length > scrolledButtons.length && resizedButtons.length <= 60,
          `expected resized window to grow smoothly, got ${resizedButtons.length} vs ${scrolledButtons.length}`,
        )

        // Shrinking clientHeight (e.g. sibling FileSearch expanding above FileTree) or transiently
        // collapsing to 0 (inactive tab) must NOT commit/un-window when the current slice already covers it.
        const firstButtonBeforeShrink = resizedButtons[0]
        setElementBox(env.scrollHost, { clientHeight: 360, scrollTop: 7200 })
        await act(async () => {
          env.triggerResizeObservers()
          env.flushAnimationFrames()
        })
        const afterShrinkButtons = [...env.rootHost.querySelectorAll('button')]
        assert.equal(
          afterShrinkButtons.length,
          resizedButtons.length,
          'viewport shrink inside covered window should keep the existing window without re-rendering',
        )
        assert.equal(afterShrinkButtons[0], firstButtonBeforeShrink)

        setElementBox(env.scrollHost, { clientHeight: 0, scrollTop: 7200 })
        await act(async () => {
          env.triggerResizeObservers()
          env.flushAnimationFrames()
        })
        assert.equal(
          env.rootHost.querySelectorAll('button').length,
          resizedButtons.length,
          'transient 0-height resize must not un-window all 1,000 rows',
        )
      } finally {
        await act(async () => {
          root.unmount()
        })
        root = null
      }
    })

    await test('FileTree renders all rows for <=80 entries and preserves estimated windowing on 0-height mount until non-zero resize', async () => {
      root = createRoot(env.rootHost)
      try {
        // Case A: 80 entries (at threshold) -> renders all 80 rows.
        setElementBox(env.scrollHost, { clientHeight: 360, scrollTop: 0 })
        await act(async () => {
          root.render(createElement(FileTree, {
            entries: makeEntries(10, 70),
            onOpenFile() {},
            onOpenDir() {},
          }))
        })
        assert.equal(env.rootHost.querySelectorAll('button').length, 80)

        // Case B: 120 entries with clientHeight === 0 -> stays bounded via estimated viewport height.
        setElementBox(env.scrollHost, { clientHeight: 0, scrollTop: 0 })
        await act(async () => {
          root.render(createElement(FileTree, {
            entries: makeEntries(20, 100),
            onOpenFile() {},
            onOpenDir() {},
          }))
        })
        const zeroHeightButtons = env.rootHost.querySelectorAll('button')
        assert.ok(
          zeroHeightButtons.length > 0 && zeroHeightButtons.length <= 40,
          `expected bounded estimated window (<=40 rows) on clientHeight === 0, got ${zeroHeightButtons.length}`,
        )

        // When container becomes visible (positive clientHeight), ResizeObserver cleanly resyncs.
        setElementBox(env.scrollHost, { clientHeight: 360, scrollTop: 0 })
        await act(async () => {
          env.triggerResizeObservers()
          env.flushAnimationFrames()
        })
        const measuredButtons = env.rootHost.querySelectorAll('button')
        assert.equal(
          measuredButtons.length,
          18,
          `expected resynced window for 360px viewport (10 visible + 8 overscan = 18 rows), got ${measuredButtons.length}`,
        )

        // Subsequent positive growth still resyncs cleanly.
        setElementBox(env.scrollHost, { clientHeight: 720, scrollTop: 0 })
        await act(async () => {
          env.triggerResizeObservers()
          env.flushAnimationFrames()
        })
        const expandedButtons = env.rootHost.querySelectorAll('button')
        assert.equal(
          expandedButtons.length,
          28,
          `expected expanded window for 720px viewport (20 visible + 8 overscan = 28 rows), got ${expandedButtons.length}`,
        )
      } finally {
        await act(async () => {
          root.unmount()
        })
        root = null
      }
    })

    await test('FileTree retains exactly one mounted tabIndex=0 stop when active row scrolls out of window and handles empty folders', async () => {
      setElementBox(env.scrollHost, { clientHeight: 360, scrollTop: 0 })
      root = createRoot(env.rootHost)
      try {
        const entries = makeEntries(200, 800)
        await act(async () => {
          root.render(createElement(FileTree, {
            entries,
            directoryKey: '/workspace',
            onOpenFile() {},
            onOpenDir() {},
          }))
        })

        // Initially row 0 is the sole roving tab stop.
        let tabStops = [...env.rootHost.querySelectorAll('button[role="treeitem"][tabindex="0"]')]
        assert.equal(tabStops.length, 1, 'expected exactly one tabIndex=0 treeitem on initial mount')
        assert.equal(tabStops[0].getAttribute('data-file-tree-index'), '0')

        // Scroll row 0 far out of the visible window (window starts at 192).
        env.scrollHost.scrollTop = 7200
        await act(async () => {
          env.scrollHost.dispatchEvent(new env.window.Event('scroll'))
          env.flushAnimationFrames()
        })

        tabStops = [...env.rootHost.querySelectorAll('button[role="treeitem"][tabindex="0"]')]
        assert.equal(
          tabStops.length,
          1,
          `expected exactly one mounted tabIndex=0 treeitem after scrolling active row above window, got ${tabStops.length}`,
        )
        assert.equal(tabStops[0].getAttribute('data-file-tree-index'), '192')

        // Focus a deep row (index 205), then scroll back to top so row 205 is below the visible window [0, 18).
        const row205 = env.rootHost.querySelector('button[data-file-tree-index="205"]')
        assert.ok(row205, 'expected row 205 to be mounted in scrolled window')
        await act(async () => {
          row205.focus()
        })
        tabStops = [...env.rootHost.querySelectorAll('button[role="treeitem"][tabindex="0"]')]
        assert.equal(tabStops.length, 1)
        assert.equal(tabStops[0].getAttribute('data-file-tree-index'), '205')

        env.scrollHost.scrollTop = 0
        await act(async () => {
          env.scrollHost.dispatchEvent(new env.window.Event('scroll'))
          env.flushAnimationFrames()
        })

        tabStops = [...env.rootHost.querySelectorAll('button[role="treeitem"][tabindex="0"]')]
        assert.equal(
          tabStops.length,
          1,
          `expected exactly one mounted tabIndex=0 treeitem after scrolling active row below window, got ${tabStops.length}`,
        )
        assert.equal(tabStops[0].getAttribute('data-file-tree-index'), '17')

        // Empty folder renders placeholder without any out-of-bounds treeitems.
        await act(async () => {
          root.render(createElement(FileTree, {
            entries: [],
            directoryKey: '/workspace/empty',
            onOpenFile() {},
            onOpenDir() {},
          }))
        })
        assert.equal(env.rootHost.querySelectorAll('button[role="treeitem"]').length, 0)
        assert.ok(env.rootHost.querySelector('p'), 'expected empty folder placeholder paragraph')
      } finally {
        await act(async () => {
          root.unmount()
        })
        root = null
      }
    })

    await test('FileTree resyncs window and resets activeIndex on equal-length directory switch and FileManager resets scrollTop', async () => {
      setElementBox(env.scrollHost, { clientHeight: 360, scrollTop: 0 })
      root = createRoot(env.rootHost)
      try {
        const dirAEntries = makeEntries(100, 400, '/workspace/dir-a')
        const dirBEntries = makeEntries(100, 400, '/workspace/dir-b')
        assert.equal(dirAEntries.length, dirBEntries.length)

        await act(async () => {
          root.render(createElement(FileTree, {
            entries: dirAEntries,
            directoryKey: '/workspace/dir-a',
            onOpenFile() {},
            onOpenDir() {},
          }))
        })

        // Scroll deep into dir-a and focus row 200.
        env.scrollHost.scrollTop = 7200
        await act(async () => {
          env.scrollHost.dispatchEvent(new env.window.Event('scroll'))
          env.flushAnimationFrames()
        })
        const row200 = env.rootHost.querySelector('button[data-file-tree-index="200"]')
        assert.ok(row200, 'expected row 200 to be mounted in dir-a')
        await act(async () => {
          row200.focus()
        })

        // Switch to equal-length dir-b with scrollTop reset to 0 (as FileManager.loadDir does).
        env.scrollHost.scrollTop = 0
        await act(async () => {
          root.render(createElement(FileTree, {
            entries: dirBEntries,
            directoryKey: '/workspace/dir-b',
            onOpenFile() {},
            onOpenDir() {},
          }))
        })

        const mountedAfterSwitch = [...env.rootHost.querySelectorAll('button[role="treeitem"]')]
        assert.ok(mountedAfterSwitch.length > 0, 'expected mounted rows after equal-length directory switch')
        assert.equal(
          mountedAfterSwitch[0].getAttribute('data-file-tree-index'),
          '0',
          'expected viewport window to resync to index 0 on equal-length directory switch',
        )
        assert.equal(
          mountedAfterSwitch[0].getAttribute('tabindex'),
          '0',
          'expected activeIndex to reset to 0 on directory switch',
        )
        assert.equal(
          env.rootHost.querySelectorAll('button[role="treeitem"][tabindex="0"]').length,
          1,
          'expected exactly one tabIndex=0 treeitem after directory switch',
        )

        // Verify FileManager wires browseScrollRef, directoryKey={currentDir}, and conditional scrollTop reset.
        const fileManagerSource = fs.readFileSync(
          path.join(repoRoot, 'src/components/file-manager/FileManager.tsx'),
          'utf8',
        )
        assert.match(fileManagerSource, /const browseScrollRef = useRef<HTMLDivElement>\(null\)/)
        assert.match(fileManagerSource, /<div\s+ref=\{browseScrollRef\}[^>]*overflow-y-auto/)
        assert.match(fileManagerSource, /<FileTree[\s\S]*?directoryKey=\{currentDir\}/)
        assert.match(fileManagerSource, /sameDirectoryPath\(previousDir,\s*dir\)/)
        assert.match(fileManagerSource, /browseScrollRef\.current\.scrollTop\s*=\s*0/)
      } finally {
        await act(async () => {
          root.unmount()
        })
        root = null
      }
    })

    await test('1,000 closed FileHoverCards allocate 0 theme observers and fire 0 callbacks on theme toggle', async () => {
      root = createRoot(env.rootHost)
      try {
        const before = env.getMetrics().mutationObserverConstructed
        env.resetCounters()

        await act(async () => {
          root.render(createElement(
            'div',
            null,
            Array.from({ length: 1000 }, (_, i) =>
              createElement(
                FileHoverCard,
                { key: i, openDelay: 0, closeDelay: 0, content: `tip-${i}` },
                createElement('button', { type: 'button' }, `row-${i}`),
              )),
          ))
        })

        const after = env.getMetrics()
        assert.equal(
          after.mutationObserverConstructed - before,
          0,
          `expected 0 MutationObservers for 1,000 closed cards, got ${after.mutationObserverConstructed - before}`,
        )
        assert.equal(after.themeListenersActive, 0, 'expected 0 active APP_THEME_EVENT listeners')

        await act(async () => {
          env.triggerDocumentThemeChange(true)
        })
        assert.equal(env.getMetrics().themeCallbacksFired, 0, 'closed cards must not run theme callbacks')
      } finally {
        await act(async () => {
          root.unmount()
        })
        root = null
      }
    })

    await test('Open FileHoverCard syncs theme immediately, uses 1 shared observer, and coalesces 60 scroll events to 1 rAF', async () => {
      // Set dark theme while card is still closed.
      env.document.documentElement.classList.add('dark')
      env.document.documentElement.classList.remove('light')

      root = createRoot(env.rootHost)
      try {
        await act(async () => {
          root.render(createElement(
            FileHoverCard,
            { openDelay: 0, closeDelay: 0, content: 'full-file-name.docx' },
            createElement('button', { type: 'button', id: 'hover-trigger' }, 'file'),
          ))
        })

        const triggerWrapper = env.rootHost.querySelector('#hover-trigger').parentElement

        // Open the card via mouseover (openDelay = 0).
        await act(async () => {
          triggerWrapper.dispatchEvent(new env.window.MouseEvent('mouseover', { bubbles: true }))
          await new Promise((r) => setTimeout(r, 20))
        })
        // Flush the initial next-frame measurement scheduled by useLayoutEffect.
        await act(async () => {
          env.flushAnimationFrames()
        })

        const tooltip = env.document.body.querySelector('[role="tooltip"]')
        assert.ok(tooltip, 'expected hover card tooltip portal to mount when open')
        assert.equal(
          tooltip.getAttribute('data-theme'),
          'dark',
          'expected isDark to sync immediately from documentElement when opening',
        )

        // While open: 1 active MutationObserver and 1 APP_THEME_EVENT listener.
        let metrics = env.getMetrics()
        assert.equal(metrics.mutationObserverActive, 1, 'expected 1 active MutationObserver while open')
        assert.equal(metrics.themeListenersActive, 1, 'expected 1 active APP_THEME_EVENT listener while open')

        // Theme toggle while open updates data-theme immediately.
        await act(async () => {
          env.triggerDocumentThemeChange(false)
        })
        assert.equal(
          env.document.body.querySelector('[role="tooltip"]')?.getAttribute('data-theme'),
          'light',
          'expected open hover card to update theme on APP_THEME_EVENT / MutationObserver',
        )

        // Scroll burst: 60 capture-phase scroll events must coalesce to 1 rAF and <=2 layout reads.
        env.resetCounters()
        await act(async () => {
          for (let i = 0; i < 60; i += 1) {
            env.window.dispatchEvent(new env.window.Event('scroll'))
          }
        })

        metrics = env.getMetrics()
        assert.equal(
          metrics.rectReadCount,
          0,
          `expected 0 synchronous getBoundingClientRect reads during scroll burst, got ${metrics.rectReadCount}`,
        )
        assert.equal(
          metrics.rafScheduledCount,
          1,
          `expected 60 scroll events to coalesce into 1 rAF, got ${metrics.rafScheduledCount}`,
        )

        await act(async () => {
          env.flushAnimationFrames()
        })
        metrics = env.getMetrics()
        assert.equal(
          metrics.rectReadCount,
          2,
          `expected 2 getBoundingClientRect reads (trigger + card) after flushing 1 rAF, got ${metrics.rectReadCount}`,
        )

        // Queue one more scroll rAF, then unmount before it fires -> pending rAF must be cancelled.
        env.resetCounters()
        await act(async () => {
          env.window.dispatchEvent(new env.window.Event('scroll'))
        })
        assert.equal(env.getMetrics().pendingRafCount, 1, 'expected 1 pending reposition rAF')

        await act(async () => {
          root.unmount()
        })
        root = null

        metrics = env.getMetrics()
        assert.equal(metrics.pendingRafCount, 0, 'expected pending reposition rAF to be cancelled on unmount')
        assert.equal(metrics.rafCancelledCount, 1, 'expected cancelAnimationFrame to be called on unmount')
        assert.equal(metrics.mutationObserverActive, 0, 'expected 0 active MutationObservers after unmount')
        assert.equal(metrics.themeListenersActive, 0, 'expected 0 active APP_THEME_EVENT listeners after unmount')

        env.flushAnimationFrames()
        assert.equal(env.getMetrics().rectReadCount, 0, 'no layout reads should occur after unmount')
      } finally {
        if (root) {
          await act(async () => {
            root.unmount()
          })
          root = null
        }
      }
    })
  } finally {
    if (root) {
      const { act } = await import('react')
      await act(async () => {
        root.unmount()
      })
    }
    env.cleanup()
  }

  console.log(`\n${passed} tests passed`)
  if (process.exitCode) process.exit(1)
}

await main()
