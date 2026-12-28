// Regression test for collapsed sidebar DOM inert sync, focus handoff,
// and ResizeHandle ARIA min/value bounds in ResizableThreeColumnLayout.tsx.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { ResizableThreeColumnLayout } from '../src/components/layout/resize/ResizableThreeColumnLayout.tsx'
import {
  COLLAPSED_PANEL_WIDTH,
  MIN_LEFT_WIDTH,
  MIN_RIGHT_WIDTH,
  PANEL_COLLAPSE_STORAGE_KEY,
} from '../src/components/layout/resize/constants.ts'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const layoutSource = fs.readFileSync(
  path.join(repoRoot, 'src/components/layout/resize/ResizableThreeColumnLayout.tsx'),
  'utf8',
)

function testSourceStructure() {
  // 1. All 4 hidden containers sync native DOM inert via refs + useEffect,
  //    without React 19 JSX boolean inert or Tailwind `invisible`.
  assert.match(layoutSource, /const leftContentRef = useRef<HTMLDivElement>\(null\)/)
  assert.match(layoutSource, /const leftRailRef = useRef<HTMLDivElement>\(null\)/)
  assert.match(layoutSource, /const rightContentRef = useRef<HTMLDivElement>\(null\)/)
  assert.match(layoutSource, /const rightRailRef = useRef<HTMLDivElement>\(null\)/)
  assert.match(layoutSource, /ref=\{leftContentRef\}[\s\S]*?data-panel-content/)
  assert.match(layoutSource, /ref=\{leftRailRef\}[\s\S]*?data-panel-collapsed-rail/)
  assert.match(layoutSource, /ref=\{rightContentRef\}[\s\S]*?data-panel-content/)
  assert.match(layoutSource, /ref=\{rightRailRef\}[\s\S]*?data-panel-collapsed-rail/)
  assert.match(layoutSource, /\.inert\s*=\s*false/)
  assert.match(layoutSource, /\.inert\s*=\s*true/)
  assert.match(
    layoutSource,
    /useEffect\(\(\) => \{\s*syncPanelInert\(leftContentRef\.current, leftRailRef\.current, collapsed\.left\)\s*syncPanelInert\(rightContentRef\.current, rightRailRef\.current, collapsed\.right\)\s*\}, \[collapsed\.left, collapsed\.right\]\)/,
  )
  assert.doesNotMatch(layoutSource, /\binert=\{/)
  assert.doesNotMatch(layoutSource, /pointer-events-none invisible opacity-0/)

  // 2. Focus handoff guard checks document.activeElement before marking inert.
  assert.match(layoutSource, /document\.activeElement/)
  assert.match(layoutSource, /hiddenEl\.contains\(activeElement\)/)
  assert.match(layoutSource, /activeElement\.blur\(\)/)

  // 3. Collapsed ResizeHandle passes COLLAPSED_PANEL_WIDTH as min.
  assert.match(
    layoutSource,
    /min=\{collapsed\.left \? COLLAPSED_PANEL_WIDTH : MIN_LEFT_WIDTH\}/,
  )
  assert.match(
    layoutSource,
    /min=\{collapsed\.right \? COLLAPSED_PANEL_WIDTH : MIN_RIGHT_WIDTH\}/,
  )
}

async function withLayoutDom(initialCollapsed, fn) {
  const dom = new JSDOM(
    '<!doctype html><html><body><button id="outside-focus" type="button">Outside</button><div id="root"></div></body></html>',
    { url: 'http://localhost/' },
  )

  dom.window.HTMLElement.prototype.attachEvent = () => {}
  dom.window.HTMLElement.prototype.detachEvent = () => {}

  class StubResizeObserver {
    constructor(callback) {
      this.callback = callback
    }
    observe(target) {
      this.callback([{ target, contentRect: { width: 1280 } }])
    }
    unobserve() {}
    disconnect() {}
  }

  if (initialCollapsed) {
    dom.window.localStorage.setItem(
      PANEL_COLLAPSE_STORAGE_KEY,
      JSON.stringify(initialCollapsed),
    )
  }

  const keys = [
    'window',
    'document',
    'navigator',
    'localStorage',
    'Element',
    'HTMLElement',
    'Node',
    'Event',
    'KeyboardEvent',
    'MouseEvent',
    'ResizeObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ]
  const saved = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const overrides = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (cb) => dom.window.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id) => dom.window.clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const rootEl = dom.window.document.getElementById('root')
  const outsideBtn = dom.window.document.getElementById('outside-focus')
  outsideBtn.focus()

  const root = createRoot(rootEl)
  try {
    await fn({ dom, root, outsideBtn })
  } finally {
    await act(async () => {
      root.unmount()
    })
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
    dom.window.close()
  }
}

function getLayoutNodes(doc) {
  const leftSection = doc.querySelector('[data-panel="file-manager"]')
  const rightSection = doc.querySelector('[data-panel="agent-assistant"]')
  const separators = Array.from(doc.querySelectorAll('[role="separator"]'))
  return {
    leftContent: leftSection.querySelector('[data-panel-content]'),
    leftRail: leftSection.querySelector('[data-panel-collapsed-rail]'),
    leftRailBtn: leftSection.querySelector('[data-panel-collapsed-rail] button'),
    rightContent: rightSection.querySelector('[data-panel-content]'),
    rightRail: rightSection.querySelector('[data-panel-collapsed-rail]'),
    rightRailBtn: rightSection.querySelector('[data-panel-collapsed-rail] button'),
    leftSeparator: separators[0],
    rightSeparator: separators[1],
  }
}

function assertSeparatorRangeValid(separator, expectedMin, expectedValue, label) {
  const min = Number(separator.getAttribute('aria-valuemin'))
  const now = Number(separator.getAttribute('aria-valuenow'))
  const max = Number(separator.getAttribute('aria-valuemax'))
  assert.equal(min, expectedMin, `${label} aria-valuemin`)
  if (expectedValue !== null) {
    assert.equal(now, expectedValue, `${label} aria-valuenow`)
  }
  assert.ok(min <= now && now <= max, `${label} ARIA range (${min} <= ${now} <= ${max})`)
}

async function testExpandedCollapseAndExpandFocusHandoff() {
  await withLayoutDom(null, async ({ dom, root }) => {
    await act(async () => {
      root.render(
        createElement(ResizableThreeColumnLayout, {
          left: (controls) =>
            createElement(
              'div',
              null,
              createElement('input', { id: 'left-first-input', type: 'text' }),
              createElement(
                'button',
                { id: 'left-collapse-btn', type: 'button', onClick: controls.collapseLeft },
                'Collapse Left',
              ),
            ),
          center: createElement('div', { id: 'center-editor' }, 'Center'),
          right: (controls) =>
            createElement(
              'div',
              null,
              createElement(
                'button',
                { id: 'right-collapse-btn', type: 'button', onClick: controls.collapseRight },
                'Collapse Right',
              ),
            ),
        }),
      )
    })

    const doc = dom.window.document
    const nodes = getLayoutNodes(doc)

    // Default expanded state
    assert.equal(nodes.leftContent.inert, false)
    assert.equal(nodes.leftRail.inert, true)
    assert.equal(nodes.rightContent.inert, false)
    assert.equal(nodes.rightRail.inert, true)
    assertSeparatorRangeValid(nodes.leftSeparator, MIN_LEFT_WIDTH, null, 'left expanded')
    assertSeparatorRangeValid(nodes.rightSeparator, MIN_RIGHT_WIDTH, null, 'right expanded')

    // Focus inside left panel and collapse -> focus moves to left CollapsedRail button
    const leftCollapseBtn = doc.getElementById('left-collapse-btn')
    leftCollapseBtn.focus()
    assert.ok(doc.activeElement === leftCollapseBtn, 'left collapse button should be focused')

    await act(async () => {
      leftCollapseBtn.click()
    })

    assert.equal(nodes.leftContent.inert, true, 'collapsed left content must be inert')
    assert.equal(nodes.leftRail.inert, false, 'visible left rail must not be inert')
    assert.ok(
      doc.activeElement === nodes.leftRailBtn,
      'collapsing left panel while focused inside should move focus to left expand rail button',
    )
    assertSeparatorRangeValid(
      nodes.leftSeparator,
      COLLAPSED_PANEL_WIDTH,
      COLLAPSED_PANEL_WIDTH,
      'left collapsed',
    )

    // Expand left panel from its focused rail button -> focus moves to first focusable child
    await act(async () => {
      nodes.leftRailBtn.click()
    })

    assert.equal(nodes.leftContent.inert, false, 'expanded left content must not be inert')
    assert.equal(nodes.leftRail.inert, true, 'hidden left rail must be inert')
    assert.ok(
      doc.activeElement === doc.getElementById('left-first-input'),
      'expanding left panel from rail button should move focus to first focusable control in left panel',
    )
    assertSeparatorRangeValid(nodes.leftSeparator, MIN_LEFT_WIDTH, null, 'left re-expanded')

    // Focus inside right panel and collapse -> focus moves to right CollapsedRail button
    const rightCollapseBtn = doc.getElementById('right-collapse-btn')
    rightCollapseBtn.focus()
    await act(async () => {
      rightCollapseBtn.click()
    })

    assert.equal(nodes.rightContent.inert, true, 'collapsed right content must be inert')
    assert.equal(nodes.rightRail.inert, false, 'visible right rail must not be inert')
    assert.ok(
      doc.activeElement === nodes.rightRailBtn,
      'collapsing right panel while focused inside should move focus to right expand rail button',
    )
    assertSeparatorRangeValid(
      nodes.rightSeparator,
      COLLAPSED_PANEL_WIDTH,
      COLLAPSED_PANEL_WIDTH,
      'right collapsed',
    )
  })
}

async function testInitialCollapsedMountDoesNotStealFocusAndBlurFallback() {
  await withLayoutDom({ left: true, right: true }, async ({ dom, root, outsideBtn }) => {
    await act(async () => {
      root.render(
        createElement(ResizableThreeColumnLayout, {
          left: createElement('div', null, 'No focusable controls'),
          center: createElement('div', null, 'Center'),
          right: createElement('div', null, 'No focusable controls'),
        }),
      )
    })

    const doc = dom.window.document
    const nodes = getLayoutNodes(doc)

    // Initial mount with persisted collapsed state sets inert immediately without stealing focus
    assert.equal(nodes.leftContent.inert, true)
    assert.equal(nodes.leftRail.inert, false)
    assert.equal(nodes.rightContent.inert, true)
    assert.equal(nodes.rightRail.inert, false)
    assert.ok(
      doc.activeElement === outsideBtn,
      'initial collapsed mount must not steal page focus',
    )
    assertSeparatorRangeValid(
      nodes.leftSeparator,
      COLLAPSED_PANEL_WIDTH,
      COLLAPSED_PANEL_WIDTH,
      'initial left collapsed',
    )
    assertSeparatorRangeValid(
      nodes.rightSeparator,
      COLLAPSED_PANEL_WIDTH,
      COLLAPSED_PANEL_WIDTH,
      'initial right collapsed',
    )

    // Expanding a panel with no focusable controls blurs the rail button so focus never stays in inert rail
    nodes.leftRailBtn.focus()
    assert.ok(doc.activeElement === nodes.leftRailBtn)
    await act(async () => {
      nodes.leftRailBtn.click()
    })
    assert.equal(nodes.leftRail.inert, true)
    assert.equal(nodes.leftContent.inert, false)
    assert.ok(
      !nodes.leftRail.contains(doc.activeElement),
      'focus must not remain inside inert rail after expanding panel without focusable children',
    )
  })
}

async function main() {
  testSourceStructure()
  await testExpandedCollapseAndExpandFocusHandoff()
  await testInitialCollapsedMountDoesNotStealFocusAndBlurFallback()
  console.log('All sidebar collapsed inert and ARIA checks passed.')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
