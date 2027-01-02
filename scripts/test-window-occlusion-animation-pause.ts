/**
 * Regression suite for global CSS animation pause & WordCaret occlusion handling:
 * 1. src/index.css pauses .animate-spin, .animate-pulse, and .officeagentic-word-caret
 *    under both :root[data-window-occluded="true"] and :root[data-window-hidden="true"].
 * 2. src/lightweight-office/word-editor.css keeps .officeagentic-word-caret static
 *    and visible under @media (prefers-reduced-motion: reduce).
 * 3. WordCaret.tsx wires isWindowEffectivelyHidden() and subscribeWindowOccluded()
 *    to hide immediately on native occlusion (even when visibilityState === 'visible'),
 *    stay hidden while occluded, restore on un-occlusion, and unsubscribe on unmount.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const readSource = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8')

function testCssAndSourceContracts() {
  const indexCss = readSource('src/index.css')
  const wordEditorCss = readSource('src/lightweight-office/word-editor.css')
  const wordCaretSrc = readSource('src/lightweight-office/components/WordCaret.tsx')

  // 1. Extract the paused animation rule block in src/index.css and verify all required selectors.
  const pauseRuleMatch = /((?::root\[data-window-(?:occluded|hidden)="true"\][^,{]*,\s*)+:root\[data-window-(?:occluded|hidden)="true"\][^{]*)\{([^}]*)\}/.exec(
    indexCss,
  )
  assert.ok(pauseRuleMatch, 'src/index.css must define a :root[data-window-occluded/hidden="true"] pause rule')
  const selectorList = pauseRuleMatch[1]
  const ruleBody = pauseRuleMatch[2]
  assert.match(ruleBody, /animation-play-state:\s*paused;/, 'occlusion pause rule must set animation-play-state: paused')

  const requiredSelectors = [
    ':root[data-window-occluded="true"] .animate-spin',
    ':root[data-window-hidden="true"] .animate-spin',
    ':root[data-window-occluded="true"] .animate-pulse',
    ':root[data-window-hidden="true"] .animate-pulse',
    ':root[data-window-occluded="true"] .officeagentic-word-caret',
    ':root[data-window-hidden="true"] .officeagentic-word-caret',
  ]
  for (const selector of requiredSelectors) {
    assert.ok(
      selectorList.includes(selector),
      `src/index.css pause rule must include selector: ${selector}`,
    )
  }

  // 2. Verify word-editor.css keeps .officeagentic-word-caret static and visible under prefers-reduced-motion.
  const reducedMotionMatch = /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/.exec(wordEditorCss)
  assert.ok(reducedMotionMatch, 'word-editor.css must define @media (prefers-reduced-motion: reduce)')
  assert.match(
    reducedMotionMatch[1],
    /\.officeagentic-word-caret\s*\{[^}]*animation:\s*none;[^}]*opacity:\s*1;/,
    'word-editor.css must keep .officeagentic-word-caret static (animation: none) and visible (opacity: 1) under prefers-reduced-motion',
  )

  // 3. Verify WordCaret.tsx imports and wires window-events occlusion helpers.
  assert.match(
    wordCaretSrc,
    /import\s*\{[^}]*isWindowEffectivelyHidden[^}]*subscribeWindowOccluded[^}]*\}\s*from\s*['"]@\/lib\/window-events['"]/,
    'WordCaret.tsx must import isWindowEffectivelyHidden and subscribeWindowOccluded from @/lib/window-events',
  )
  assert.ok(
    wordCaretSrc.includes('isWindowEffectivelyHidden()'),
    'WordCaret.tsx must check isWindowEffectivelyHidden()',
  )
  assert.ok(
    wordCaretSrc.includes('subscribeWindowOccluded('),
    'WordCaret.tsx must subscribe to subscribeWindowOccluded',
  )
}

async function testWordCaretOcclusionLifecycle() {
  const require = createRequire(import.meta.url)
  const { JSDOM } = require('jsdom') as {
    JSDOM: new (html: string, options?: { url?: string }) => {
      window: Window & typeof globalThis
    }
  }

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })

  let nextRafId = 1
  const rafQueue = new Map<number, FrameRequestCallback>()
  const mockRequestAnimationFrame = (cb: FrameRequestCallback): number => {
    const id = nextRafId++
    rafQueue.set(id, cb)
    return id
  }
  const mockCancelAnimationFrame = (id: number): void => {
    rafQueue.delete(id)
  }
  function flushRaf(): number {
    const entries = Array.from(rafQueue.entries())
    rafQueue.clear()
    for (const [, cb] of entries) {
      cb(performance.now())
    }
    return entries.length
  }

  let visibilityStateValue: DocumentVisibilityState = 'visible'
  const hasFocusValue = true

  Object.defineProperty(dom.window.document, 'visibilityState', {
    configurable: true,
    get: () => visibilityStateValue,
  })
  Object.defineProperty(dom.window.document, 'hasFocus', {
    configurable: true,
    value: () => hasFocusValue,
  })

  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true })
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true })
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true })
  Object.defineProperty(globalThis, 'HTMLElement', { value: dom.window.HTMLElement, configurable: true })
  Object.defineProperty(globalThis, 'Event', { value: dom.window.Event, configurable: true })
  Object.defineProperty(globalThis, 'Node', { value: dom.window.Node, configurable: true })
  Object.defineProperty(globalThis, 'requestAnimationFrame', { value: mockRequestAnimationFrame, configurable: true })
  Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: mockCancelAnimationFrame, configurable: true })
  Object.defineProperty(dom.window, 'requestAnimationFrame', { value: mockRequestAnimationFrame, configurable: true })
  Object.defineProperty(dom.window, 'cancelAnimationFrame', { value: mockCancelAnimationFrame, configurable: true })
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  const {
    handleWindowOccludedEvent,
    resetWindowEventStateForTest,
  } = await import('../src/lib/window-events')
  const { WordCaret } = await import('../src/lightweight-office/components/WordCaret')

  resetWindowEventStateForTest()

  const container = document.getElementById('root')!
  const editorPanel = document.createElement('div')
  editorPanel.className = 'word-editor-panel'
  editorPanel.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    right: 800,
    bottom: 600,
    width: 800,
    height: 600,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  })
  const proseMirror = document.createElement('div')
  proseMirror.className = 'ProseMirror ProseMirror-focused'
  proseMirror.tabIndex = 0
  editorPanel.appendChild(proseMirror)
  container.appendChild(editorPanel)

  const mountNode = document.createElement('div')
  editorPanel.appendChild(mountNode)

  const editorRootRef = { current: editorPanel as HTMLElement | null }
  const fakeEditor = {
    view: {
      state: { selection: { from: 1 } },
      coordsAtPos: () => ({ left: 48, right: 49, top: 24, bottom: 42 }),
    },
  }

  dom.window.getSelection = (() => ({
    rangeCount: 1,
    isCollapsed: true,
    getRangeAt: () => ({
      startContainer: proseMirror,
      getClientRects: () => [],
      getBoundingClientRect: () => ({ left: 48, top: 24, height: 18 }),
    }),
  })) as unknown as typeof dom.window.getSelection

  const reactRoot = createRoot(mountNode)

  try {
    visibilityStateValue = 'visible'
    proseMirror.focus()

    act(() => {
      reactRoot.render(
        React.createElement(WordCaret, {
          editorRootRef,
          editor: fakeEditor as never,
          superdoc: null,
          viewMode: 'page',
        }),
      )
    })
    act(() => {
      flushRaf()
    })

    assert.ok(
      mountNode.querySelector('[data-testid="officeagentic-word-caret"]'),
      'WordCaret must render when visible and focused',
    )
    assert.equal(editorPanel.getAttribute('data-officeagentic-caret-active'), 'true')

    // Native window occlusion while document.visibilityState stays 'visible' must hide caret immediately.
    act(() => {
      assert.equal(handleWindowOccludedEvent({ occluded: true }), true)
    })
    assert.equal(
      mountNode.querySelector('[data-testid="officeagentic-word-caret"]'),
      null,
      'WordCaret must hide immediately when window becomes occluded',
    )
    assert.equal(
      editorPanel.getAttribute('data-officeagentic-caret-active'),
      null,
      'data-officeagentic-caret-active must be cleared when window becomes occluded',
    )
    assert.equal(document.documentElement.dataset.windowOccluded, 'true')

    // Selection change while still occluded must not re-show caret.
    act(() => {
      dom.window.document.dispatchEvent(new dom.window.Event('selectionchange'))
      flushRaf()
    })
    assert.equal(
      mountNode.querySelector('[data-testid="officeagentic-word-caret"]'),
      null,
      'WordCaret must remain hidden on selectionchange while occluded',
    )

    // Un-occluding restores caret on the next measurement frame.
    act(() => {
      assert.equal(handleWindowOccludedEvent({ occluded: false }), true)
      flushRaf()
    })
    assert.ok(
      mountNode.querySelector('[data-testid="officeagentic-word-caret"]'),
      'WordCaret must restore when window is no longer occluded',
    )
    assert.equal(editorPanel.getAttribute('data-officeagentic-caret-active'), 'true')

    // Unmount must unsubscribe cleanly without leaving stale listeners or pending rAFs.
    act(() => {
      reactRoot.unmount()
    })
    assert.equal(editorPanel.getAttribute('data-officeagentic-caret-active'), null)
    const pendingRafBefore = rafQueue.size
    handleWindowOccludedEvent({ occluded: true })
    handleWindowOccludedEvent({ occluded: false })
    assert.equal(
      rafQueue.size,
      pendingRafBefore,
      'Unmounted WordCaret must not schedule rAF updates on subsequent occlusion events',
    )
  } finally {
    resetWindowEventStateForTest()
  }
}

async function main() {
  testCssAndSourceContracts()
  await testWordCaretOcclusionLifecycle()
  console.log('PASS window occlusion CSS animation pause and WordCaret lifecycle tests')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
