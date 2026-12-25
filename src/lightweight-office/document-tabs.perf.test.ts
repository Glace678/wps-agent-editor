/**
 * Regression & benchmark tests for DocumentTabBar memoization and O(N) drag offsets.
 * Run: node --import ./scripts/lib/tsx-web-register.mjs src/lightweight-office/document-tabs.perf.test.ts
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'
import React, { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import * as documentTabsModule from './document-tabs'
import * as documentTabBarModule from './components/DocumentTabBar'
import type { DocumentTabBarItem } from './components/DocumentTabBar'

const require = createRequire(import.meta.url)

interface JsdomModule {
  JSDOM: new (html?: string, options?: { url?: string }) => {
    window: Window & typeof globalThis
  }
}

interface MemoComponentLike {
  $$typeof?: symbol
  type?: (...args: unknown[]) => unknown
}

function percentile(sorted: readonly number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))
  return sorted[index]
}

function median(sorted: readonly number[]): number {
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

// ---------------------------------------------------------------------------
// 1. O(N) drag displacement parity and edge cases
// ---------------------------------------------------------------------------
function testLinearDragDisplacementParity() {
  const getTabTransformX = documentTabsModule.getTabTransformX as (
    tabId: string,
    tabIndex: number,
    draggingId: string | null,
    dropTargetId: string | null,
    tabs: readonly { id: string }[],
    tabWidths: Record<string, number>,
    gap?: number,
    precomputedFromIndex?: number,
    precomputedTargetIndex?: number,
  ) => number
  const getTabTransformXByIndex = (
    documentTabsModule as unknown as {
      getTabTransformXByIndex?: (
        tabIndex: number,
        fromIndex: number,
        targetIndex: number,
        draggedWidth: number,
      ) => number
    }
  ).getTabTransformXByIndex

  assert.equal(
    typeof getTabTransformXByIndex,
    'function',
    'Expected getTabTransformXByIndex helper to be exported from document-tabs.ts',
  )

  const tabs = Array.from({ length: 50 }, (_, i) => ({ id: `tab-${i}` }))
  const widths: Record<string, number> = {}
  for (let i = 0; i < tabs.length; i++) {
    widths[tabs[i].id] = 100 + (i % 7) * 12
  }

  const cases: Array<[string | null, string | null]> = [
    ['tab-0', 'tab-49'],
    ['tab-49', 'tab-0'],
    ['tab-10', 'tab-35'],
    ['tab-35', 'tab-10'],
    ['tab-22', 'tab-22'],
    [null, 'tab-10'],
    ['tab-10', null],
    [null, null],
    ['missing-drag', 'tab-10'],
    ['tab-10', 'missing-drop'],
  ]

  for (const [draggingId, dropTargetId] of cases) {
    const fromIndex = draggingId ? tabs.findIndex((t) => t.id === draggingId) : -1
    const targetIndex = dropTargetId ? tabs.findIndex((t) => t.id === dropTargetId) : -1
    const draggedWidth = draggingId ? (widths[draggingId] || 120) + 4 : 124

    for (let i = 0; i < tabs.length; i++) {
      const legacy = getTabTransformX(tabs[i].id, i, draggingId, dropTargetId, tabs, widths, 4)
      const withPrecomputed = getTabTransformX(
        tabs[i].id,
        i,
        draggingId,
        dropTargetId,
        tabs,
        widths,
        4,
        fromIndex,
        targetIndex,
      )
      const byIndex = getTabTransformXByIndex!(i, fromIndex, targetIndex, draggedWidth)

      assert.equal(
        withPrecomputed,
        legacy,
        `Precomputed getTabTransformX mismatch for tab=${i}, drag=${draggingId}, drop=${dropTargetId}`,
      )
      assert.equal(
        byIndex,
        legacy,
        `getTabTransformXByIndex mismatch for tab=${i}, drag=${draggingId}, drop=${dropTargetId}`,
      )
    }
  }

  console.log('PASS  linear drag displacement parity and edge cases')
}

// ---------------------------------------------------------------------------
// 2. A/B benchmark: >= 5x median & p95 speedup (50 tabs x 200 frames, 9 trials)
// ---------------------------------------------------------------------------
function testLinearDragDisplacementSpeedup() {
  const getTabTransformX = documentTabsModule.getTabTransformX as (
    tabId: string,
    tabIndex: number,
    draggingId: string | null,
    dropTargetId: string | null,
    tabs: readonly { id: string }[],
    tabWidths: Record<string, number>,
    gap?: number,
    precomputedFromIndex?: number,
    precomputedTargetIndex?: number,
  ) => number

  const TAB_COUNT = 50
  const FRAMES = 200
  const TRIALS = 9

  const tabs = Array.from({ length: TAB_COUNT }, (_, i) => ({ id: `tab-${i}` }))
  const widths: Record<string, number> = {}
  for (let i = 0; i < TAB_COUNT; i++) {
    widths[tabs[i].id] = 100 + (i % 5) * 15
  }

  const frames = Array.from({ length: FRAMES }, (_, f) => ({
    draggingId: tabs[(f * 7) % TAB_COUNT].id,
    dropTargetId: tabs[(f * 13 + 5) % TAB_COUNT].id,
  }))

  // Reference O(N^2) path: calls getTabTransformX without precomputed indices
  const runQuadratic = () => {
    let checksum = 0
    for (let f = 0; f < FRAMES; f++) {
      const { draggingId, dropTargetId } = frames[f]
      for (let i = 0; i < TAB_COUNT; i++) {
        checksum += getTabTransformX(tabs[i].id, i, draggingId, dropTargetId, tabs, widths, 4)
      }
    }
    return checksum
  }

  // Optimized O(N) path: precomputes fromIndex and targetIndex once per frame
  const runLinear = () => {
    let checksum = 0
    for (let f = 0; f < FRAMES; f++) {
      const { draggingId, dropTargetId } = frames[f]
      const fromIndex = tabs.findIndex((t) => t.id === draggingId)
      const targetIndex = tabs.findIndex((t) => t.id === dropTargetId)
      for (let i = 0; i < TAB_COUNT; i++) {
        checksum += getTabTransformX(
          tabs[i].id,
          i,
          draggingId,
          dropTargetId,
          tabs,
          widths,
          4,
          fromIndex,
          targetIndex,
        )
      }
    }
    return checksum
  }

  // Warmup
  const expectedChecksum = runQuadratic()
  const linearChecksum = runLinear()
  assert.equal(linearChecksum, expectedChecksum, 'Linear checksum must equal quadratic checksum')
  runQuadratic()
  runLinear()

  const quadraticTimes: number[] = []
  const linearTimes: number[] = []

  for (let trial = 0; trial < TRIALS; trial++) {
    const t0 = performance.now()
    const c1 = runQuadratic()
    const t1 = performance.now()
    const c2 = runLinear()
    const t2 = performance.now()

    assert.equal(c1, expectedChecksum)
    assert.equal(c2, expectedChecksum)
    quadraticTimes.push(t1 - t0)
    linearTimes.push(t2 - t1)
  }

  quadraticTimes.sort((a, b) => a - b)
  linearTimes.sort((a, b) => a - b)

  const quadMedian = median(quadraticTimes)
  const quadP95 = percentile(quadraticTimes, 0.95)
  const linMedian = median(linearTimes)
  const linP95 = percentile(linearTimes, 0.95)
  const medianSpeedup = quadMedian / Math.max(linMedian, 1e-6)
  const p95Speedup = quadP95 / Math.max(linP95, 1e-6)

  console.log(
    `BENCH quadratic median=${quadMedian.toFixed(3)}ms p95=${quadP95.toFixed(3)}ms | `
      + `linear median=${linMedian.toFixed(3)}ms p95=${linP95.toFixed(3)}ms | `
      + `speedup median=${medianSpeedup.toFixed(1)}x p95=${p95Speedup.toFixed(1)}x`,
  )

  assert.ok(
    medianSpeedup >= 5,
    `Expected >= 5x median speedup from O(N) precomputed drag indices, got ${medianSpeedup.toFixed(2)}x`,
  )
  assert.ok(
    p95Speedup >= 5,
    `Expected >= 5x p95 speedup from O(N) precomputed drag indices, got ${p95Speedup.toFixed(2)}x`,
  )

  console.log('PASS  linear drag displacement >= 5x A/B speedup across 9 trials')
}

// ---------------------------------------------------------------------------
// 3. Component memoization, selective re-render, and will-change-transform gate
// ---------------------------------------------------------------------------
async function testComponentMemoizationAndWillChange() {
  const DocumentTabBar = documentTabBarModule.DocumentTabBar as unknown as React.ComponentType<{
    tabs: DocumentTabBarItem[]
    activeTabId: string
    onSelect: (tabId: string) => void
    onClose: (tabId: string) => void
    onReorder: (orderedIds: string[]) => void
    showKindIcons?: boolean
  }> &
    MemoComponentLike

  const DocumentTabItem = (
    documentTabBarModule as unknown as { DocumentTabItem?: MemoComponentLike }
  ).DocumentTabItem

  const REACT_MEMO_TYPE = Symbol.for('react.memo')
  assert.equal(
    DocumentTabBar.$$typeof,
    REACT_MEMO_TYPE,
    'DocumentTabBar must be wrapped in React.memo',
  )
  assert.ok(DocumentTabItem, 'DocumentTabItem must be extracted and exported')
  assert.equal(
    DocumentTabItem.$$typeof,
    REACT_MEMO_TYPE,
    'DocumentTabItem must be wrapped in React.memo',
  )

  // Set up JSDOM for real React 18 mount + update verification
  const { JSDOM } = require('jsdom') as JsdomModule
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })

  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }

  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true })
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true })
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true })
  Object.defineProperty(globalThis, 'HTMLElement', { value: dom.window.HTMLElement, configurable: true })
  Object.defineProperty(globalThis, 'Element', { value: dom.window.Element, configurable: true })
  Object.defineProperty(globalThis, 'Node', { value: dom.window.Node, configurable: true })
  Object.defineProperty(globalThis, 'Event', { value: dom.window.Event, configurable: true })
  Object.defineProperty(globalThis, 'CustomEvent', { value: dom.window.CustomEvent, configurable: true })
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    value: (cb: FrameRequestCallback) => {
      cb(0)
      return 0
    },
    configurable: true,
  })
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  const renderCounts = new Map<string, number>()
  const originalTabItemRender = DocumentTabItem.type!
  DocumentTabItem.type = (...args: unknown[]) => {
    const props = args[0] as { id?: string; tab?: { id: string } }
    const tabId = props?.id ?? props?.tab?.id ?? 'unknown'
    renderCounts.set(tabId, (renderCounts.get(tabId) ?? 0) + 1)
    return originalTabItemRender(...args)
  }

  const container = dom.window.document.getElementById('root')!
  const root = createRoot(container)

  try {
    const baseTabs: DocumentTabBarItem[] = [
      { id: 'tab-0', name: 'doc0.docx', kind: 'word' },
      { id: 'tab-1', name: 'sheet1.xlsx', path: '/tmp/sheet1.xlsx', kind: 'excel' },
      { id: 'tab-2', name: 'slides2.pptx', path: '/tmp/slides2.pptx', kind: 'slide' },
      { id: 'tab-3', name: 'notes3.md', path: '/tmp/notes3.md', kind: 'text', dirty: true },
      { id: 'tab-4', name: 'app4.ts', path: '/tmp/app4.ts', kind: 'code' },
    ]
    const reorderedCalls: string[][] = []
    const onSelect = () => {}
    const onClose = () => {}
    const onReorder = (orderedIds: string[]) => {
      reorderedCalls.push(orderedIds)
    }

    // Initial mount with tab-0 active
    await act(async () => {
      root.render(
        createElement(DocumentTabBar, {
          tabs: baseTabs,
          activeTabId: 'tab-0',
          onSelect,
          onClose,
          onReorder,
          showKindIcons: true,
        }),
      )
    })

    for (const tab of baseTabs) {
      assert.equal(renderCounts.get(tab.id), 1, `Expected initial render count 1 for ${tab.id}`)
    }

    // Verify will-change-transform is absent at rest
    const restingTabEls = Array.from(container.querySelectorAll('[role="tab"]'))
    assert.equal(restingTabEls.length, 5, 'Expected 5 rendered tab elements')
    for (const el of restingTabEls) {
      assert.ok(
        !el.className.includes('will-change-transform'),
        `Expected will-change-transform to be absent at rest, got className="${el.className}"`,
      )
    }

    // Switch selection from tab-0 to tab-1 (even with freshly cloned tab objects)
    const clonedTabs = baseTabs.map((t) => ({ ...t }))
    await act(async () => {
      root.render(
        createElement(DocumentTabBar, {
          tabs: clonedTabs,
          activeTabId: 'tab-1',
          onSelect,
          onClose,
          onReorder,
          showKindIcons: true,
        }),
      )
    })

    assert.equal(renderCounts.get('tab-0'), 2, 'Previously active tab-0 should re-render')
    assert.equal(renderCounts.get('tab-1'), 2, 'Newly active tab-1 should re-render')
    assert.equal(renderCounts.get('tab-2'), 1, 'Inactive tab-2 must skip re-render on tab switch')
    assert.equal(renderCounts.get('tab-3'), 1, 'Inactive tab-3 must skip re-render on tab switch')
    assert.equal(renderCounts.get('tab-4'), 1, 'Inactive tab-4 must skip re-render on tab switch')

    // Trigger dragstart on tab-0 and verify will-change-transform is applied during active drag
    const tab0El = container.querySelector('[data-document-tab-id="tab-0"]')!
    const dragStartEvent = new dom.window.Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(dragStartEvent, 'dataTransfer', {
      value: {
        effectAllowed: '',
        dropEffect: '',
        setData: () => {},
        getData: () => '',
      },
    })
    await act(async () => {
      tab0El.dispatchEvent(dragStartEvent)
    })

    const draggingTabEls = Array.from(container.querySelectorAll('[role="tab"]'))
    for (const el of draggingTabEls) {
      assert.ok(
        el.className.includes('will-change-transform'),
        `Expected will-change-transform during active drag, got className="${el.className}"`,
      )
    }

    // Drag over tab-2 and verify displacement transform is applied to tab-1 and tab-2 only
    const tab1El = container.querySelector('[data-document-tab-id="tab-1"]') as HTMLElement
    const tab2El = container.querySelector('[data-document-tab-id="tab-2"]') as HTMLElement
    const tab3El = container.querySelector('[data-document-tab-id="tab-3"]') as HTMLElement
    const dragOverEvent = new dom.window.Event('dragover', { bubbles: true, cancelable: true })
    Object.defineProperty(dragOverEvent, 'dataTransfer', {
      value: { effectAllowed: '', dropEffect: '', setData: () => {}, getData: () => '' },
    })
    await act(async () => {
      tab2El.dispatchEvent(dragOverEvent)
    })
    assert.equal(tab1El.style.transform, 'translate3d(-124px, 0, 0)')
    assert.equal(tab2El.style.transform, 'translate3d(-124px, 0, 0)')
    assert.equal(tab3El.style.transform, '')

    // Drop on tab-2 and verify reorder callback + will-change-transform cleanup
    const dropEvent = new dom.window.Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(dropEvent, 'dataTransfer', {
      value: { effectAllowed: '', dropEffect: '', setData: () => {}, getData: () => '' },
    })
    await act(async () => {
      tab2El.dispatchEvent(dropEvent)
    })
    assert.deepEqual(reorderedCalls, [['tab-1', 'tab-2', 'tab-0', 'tab-3', 'tab-4']])
    for (const el of Array.from(container.querySelectorAll('[role="tab"]'))) {
      assert.ok(
        !el.className.includes('will-change-transform'),
        'Expected will-change-transform to be removed after drop',
      )
    }

    console.log('PASS  DocumentTabBar/DocumentTabItem memoization, selective re-render, and will-change-transform gating')
  } finally {
    await act(async () => {
      root.unmount()
    })
    DocumentTabItem.type = originalTabItemRender
    Object.defineProperty(globalThis, 'window', { value: prevGlobals.window, configurable: true })
    Object.defineProperty(globalThis, 'document', { value: prevGlobals.document, configurable: true })
    Object.defineProperty(globalThis, 'navigator', { value: prevGlobals.navigator, configurable: true })
    Object.defineProperty(globalThis, 'HTMLElement', { value: prevGlobals.HTMLElement, configurable: true })
    Object.defineProperty(globalThis, 'Element', { value: prevGlobals.Element, configurable: true })
    Object.defineProperty(globalThis, 'Node', { value: prevGlobals.Node, configurable: true })
    Object.defineProperty(globalThis, 'Event', { value: prevGlobals.Event, configurable: true })
    Object.defineProperty(globalThis, 'CustomEvent', { value: prevGlobals.CustomEvent, configurable: true })
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      value: prevGlobals.requestAnimationFrame,
      configurable: true,
    })
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevGlobals.IS_REACT_ACT_ENVIRONMENT
  }
}

async function main() {
  testLinearDragDisplacementParity()
  testLinearDragDisplacementSpeedup()
  await testComponentMemoizationAndWillChange()
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
