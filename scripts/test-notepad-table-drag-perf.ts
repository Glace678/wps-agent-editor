/**
 * Regression test: Notepad table pointer drag selection must:
 * 1. Incrementally diff `data-notepad-row-selected` / `data-notepad-table-selected` / `aria-selected`
 *    without clearing/rewriting unchanged rows or touching nested table rows.
 * 2. Coalesce `mousemove` hit-testing and selection updates into a single `requestAnimationFrame`.
 * 3. Cache row geometry per drag session, early-exit on same-row moves, and invoke `focus` /
 *    `removeAllRanges` only once upon entering drag selection.
 * 4. Invalidate cached row bounds when the preview container scrolls.
 * 5. Cancel pending rAF and synchronously flush the last pointer move on `mouseup`, and clean up on unmount.
 */
import assert from 'node:assert/strict'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import {
  markTableRowRangeSelected,
  measureTableRowBounds,
  tableRowAtCachedPoint,
} from '../src/lightweight-office/editors/text-editor/table'
import type { TableDragCandidate } from '../src/lightweight-office/editors/text-editor/selection-types'
import { useNotepadPointerSelection } from '../src/lightweight-office/editors/use-notepad-pointer-selection'

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="mount"></div></body></html>', {
    url: 'http://localhost/',
  })
  const g = globalThis as Record<string, unknown>
  g.window = dom.window
  g.document = dom.window.document
  g.HTMLElement = dom.window.HTMLElement
  g.HTMLTableElement = dom.window.HTMLTableElement
  g.HTMLTableRowElement = dom.window.HTMLTableRowElement
  g.HTMLTableCellElement = dom.window.HTMLTableCellElement
  g.HTMLTableSectionElement = dom.window.HTMLTableSectionElement
  g.Node = dom.window.Node
  g.Event = dom.window.Event
  g.IS_REACT_ACT_ENVIRONMENT = true
  return dom
}

interface AttrCounters {
  setCount: number
  removeCount: number
}

function instrumentRowAttributes(rows: HTMLTableRowElement[]): AttrCounters {
  const counters: AttrCounters = { setCount: 0, removeCount: 0 }
  for (const row of rows) {
    const origSet = row.setAttribute.bind(row)
    const origRemove = row.removeAttribute.bind(row)
    row.setAttribute = (name: string, value: string) => {
      if (name === 'data-notepad-row-selected') counters.setCount += 1
      return origSet(name, value)
    }
    row.removeAttribute = (name: string) => {
      if (name === 'data-notepad-row-selected') counters.removeCount += 1
      return origRemove(name)
    }
  }
  return counters
}

function buildTable(doc: Document, rowCount: number, withNested = false) {
  const table = doc.createElement('table')
  const tbody = doc.createElement('tbody')
  table.appendChild(tbody)
  const rows: HTMLTableRowElement[] = []
  for (let i = 0; i < rowCount; i += 1) {
    const tr = doc.createElement('tr')
    const td = doc.createElement('td')
    td.textContent = `R${i}C0`
    if (withNested && i === 1) {
      const nested = doc.createElement('table')
      const nestedBody = doc.createElement('tbody')
      const nestedRow = doc.createElement('tr')
      const nestedCell = doc.createElement('td')
      nestedCell.textContent = 'Nested'
      nestedRow.appendChild(nestedCell)
      nestedBody.appendChild(nestedRow)
      nested.appendChild(nestedBody)
      td.appendChild(nested)
    }
    tr.appendChild(td)
    tbody.appendChild(tr)
    rows.push(tr)
  }
  return { table, rows }
}

function runTests() {
  const dom = setupDom()
  const { document, window } = dom.window

  // --- Test 1: Incremental attribute diff + nested table isolation ---
  {
    const { table, rows } = buildTable(document, 5, true)
    const nestedRow = table.querySelector('td table tr') as HTMLTableRowElement
    assert.ok(nestedRow, 'nested table row should exist')
    nestedRow.setAttribute('data-notepad-row-selected', 'true')

    const counters = instrumentRowAttributes(rows)

    // Initial range [1..3]
    markTableRowRangeSelected(table, rows[1], rows[3])
    assert.equal(counters.setCount, 3, 'initial range [1..3] sets 3 rows')
    assert.equal(counters.removeCount, 0, 'initial range [1..3] removes 0 rows')
    assert.equal(table.getAttribute('data-notepad-table-selected'), null)
    assert.equal(table.getAttribute('aria-selected'), null)
    assert.equal(nestedRow.getAttribute('data-notepad-row-selected'), 'true', 'nested row untouched')

    // Re-applying identical range [1..3] does zero DOM attribute writes
    markTableRowRangeSelected(table, rows[1], rows[3], rows)
    assert.equal(counters.setCount, 3, 'same range triggers zero extra setAttribute')
    assert.equal(counters.removeCount, 0, 'same range triggers zero extra removeAttribute')

    // Extending forward to [1..4] touches only row 4
    markTableRowRangeSelected(table, rows[1], rows[4], rows)
    assert.equal(counters.setCount, 4, 'extending by 1 row triggers 1 setAttribute')
    assert.equal(counters.removeCount, 0, 'extending triggers 0 removeAttribute')

    // Reversing back to [1..2] removes only rows 3 and 4
    markTableRowRangeSelected(table, rows[1], rows[2], rows)
    assert.equal(counters.setCount, 4, 'shrinking triggers 0 setAttribute')
    assert.equal(counters.removeCount, 2, 'shrinking by 2 rows triggers 2 removeAttribute')
    assert.deepEqual(
      rows.map((r) => r.getAttribute('data-notepad-row-selected') === 'true'),
      [false, true, true, false, false],
    )

    // Selecting full table [0..4] marks table selected & aria-selected
    markTableRowRangeSelected(table, rows[0], rows[4], rows)
    assert.equal(table.getAttribute('data-notepad-table-selected'), 'true')
    assert.equal(table.getAttribute('aria-selected'), 'true')

    // Shrinking back from full table clears table-level attributes
    markTableRowRangeSelected(table, rows[0], rows[3], rows)
    assert.equal(table.getAttribute('data-notepad-table-selected'), null)
    assert.equal(table.getAttribute('aria-selected'), null)
    assert.equal(nestedRow.getAttribute('data-notepad-row-selected'), 'true', 'nested row still untouched')
  }

  // --- Test 2: measureTableRowBounds + tableRowAtCachedPoint ---
  {
    const { table, rows } = buildTable(document, 4)
    let rectCalls = 0
    rows.forEach((row, index) => {
      row.getBoundingClientRect = () => {
        rectCalls += 1
        return {
          top: 100 + index * 30,
          bottom: 130 + index * 30,
          left: 20,
          right: 400,
          width: 380,
          height: 30,
          x: 20,
          y: 100 + index * 30,
          toJSON: () => ({}),
        } as DOMRect
      }
    })
    const bounds = measureTableRowBounds(table, rows)
    assert.equal(rectCalls, 4)
    assert.equal(tableRowAtCachedPoint(bounds, 105), rows[0])
    assert.equal(tableRowAtCachedPoint(bounds, 175), rows[2])
    assert.equal(tableRowAtCachedPoint(bounds, 215), rows[3])
    assert.equal(tableRowAtCachedPoint(bounds, 50), null)
    assert.equal(rectCalls, 4, 'tableRowAtCachedPoint performs zero reflows')
  }

  // --- Test 3: useNotepadPointerSelection rAF coalescing, cache, scroll invalidation, mouseup flush ---
  {
    let nextRafId = 1
    const rafQueue = new Map<number, FrameRequestCallback>()
    const cancelledRafIds: number[] = []

    const fakeRaf = (cb: FrameRequestCallback): number => {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    }
    const fakeCancelRaf = (id: number): void => {
      cancelledRafIds.push(id)
      rafQueue.delete(id)
    }
    const flushOneRaf = () => {
      const entries = Array.from(rafQueue.entries())
      rafQueue.clear()
      for (const [, cb] of entries) cb(16)
    }
    ;(globalThis as Record<string, unknown>).requestAnimationFrame = fakeRaf
    ;(globalThis as Record<string, unknown>).cancelAnimationFrame = fakeCancelRaf
    ;(window as unknown as Record<string, unknown>).requestAnimationFrame = fakeRaf
    ;(window as unknown as Record<string, unknown>).cancelAnimationFrame = fakeCancelRaf

    let removeAllRangesCount = 0
    ;(window as unknown as Record<string, unknown>).getSelection = () => ({
      removeAllRanges: () => {
        removeAllRangesCount += 1
      },
    })

    const preview = document.createElement('article')
    document.body.appendChild(preview)
    let focusCount = 0
    preview.focus = () => {
      focusCount += 1
    }
    preview.getBoundingClientRect = () =>
      ({
        top: 0,
        bottom: 600,
        left: 0,
        right: 800,
        width: 800,
        height: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect

    const { table, rows } = buildTable(document, 6)
    preview.appendChild(table)
    let scrollOffsetY = 0
    let rowRectReads = 0
    table.getBoundingClientRect = () =>
      ({
        top: 100 - scrollOffsetY,
        bottom: 100 + rows.length * 30 - scrollOffsetY,
        left: 50,
        right: 500,
        width: 450,
        height: rows.length * 30,
        x: 50,
        y: 100 - scrollOffsetY,
        toJSON: () => ({}),
      }) as DOMRect
    rows.forEach((row, index) => {
      row.getBoundingClientRect = () => {
        rowRectReads += 1
        return {
          top: 100 + index * 30 - scrollOffsetY,
          bottom: 130 + index * 30 - scrollOffsetY,
          left: 50,
          right: 500,
          width: 450,
          height: 30,
          x: 50,
          y: 100 + index * 30 - scrollOffsetY,
          toJSON: () => ({}),
        } as DOMRect
      }
    })

    const previewRef = { current: preview } as React.RefObject<HTMLElement>
    const selectedTableRef = { current: null as HTMLTableElement | null }
    const tableDragCandidateRef = { current: null as TableDragCandidate | null }
    const rowInsertTargetRef = { current: null as HTMLTableRowElement | null }

    let handlers!: ReturnType<typeof useNotepadPointerSelection>
    function Harness() {
      handlers = useNotepadPointerSelection({
        handleLinkCtrlClick: () => {},
        previewRef,
        selectedTableRef,
        tableDragCandidateRef,
        rowInsertTargetRef,
        documentType: 'markdown',
      })
      return null
    }

    const mountEl = document.getElementById('mount')!
    const root = createRoot(mountEl)
    React.act(() => {
      root.render(React.createElement(Harness))
    })

    const makeMouseEvent = (
      init: { clientX: number; clientY: number; target: EventTarget; button?: number; buttons?: number },
    ) => {
      let prevented = false
      let stopped = false
      return {
        button: init.button ?? 0,
        buttons: init.buttons ?? 1,
        clientX: init.clientX,
        clientY: init.clientY,
        target: init.target,
        get defaultPrevented() {
          return prevented
        },
        preventDefault() {
          prevented = true
        },
        stopPropagation() {
          stopped = true
        },
        get _stopped() {
          return stopped
        },
      } as unknown as React.MouseEvent<HTMLElement> & { _stopped: boolean }
    }

    const counters = instrumentRowAttributes(rows)

    // MouseDown beside row 1 (left margin x=10, y=145)
    handlers.handlePreviewMouseDown(makeMouseEvent({ clientX: 10, clientY: 145, target: preview }))
    assert.ok(tableDragCandidateRef.current, 'drag candidate created beside table')
    assert.equal(tableDragCandidateRef.current.startRow, rows[1])
    rowRectReads = 0 // reset after mousedown hit-test

    // Fire 5 rapid mousemoves in the same frame from row 1 -> row 3 -> row 2 -> row 3
    const m1 = makeMouseEvent({ clientX: 10, clientY: 175, target: preview })
    const m2 = makeMouseEvent({ clientX: 10, clientY: 205, target: preview })
    const m3 = makeMouseEvent({ clientX: 10, clientY: 175, target: preview })
    const m4 = makeMouseEvent({ clientX: 10, clientY: 205, target: preview })
    handlers.handlePreviewMouseMove(m1)
    handlers.handlePreviewMouseMove(m2)
    handlers.handlePreviewMouseMove(m3)
    handlers.handlePreviewMouseMove(m4)

    assert.equal(m1.defaultPrevented, true, 'entering drag prevents default synchronously')
    assert.equal(rafQueue.size, 1, 'multiple mousemoves coalesce into 1 rAF')
    assert.equal(rowRectReads, 0, 'no row getBoundingClientRect synchronously in mousemove')
    assert.equal(counters.setCount, 0, 'no DOM attribute writes before rAF fires')

    // Flush rAF -> measures rows once, selects [1..3], focuses once
    flushOneRaf()
    assert.equal(rowRectReads, rows.length, 'measures all direct rows once on first drag frame')
    assert.equal(focusCount, 1, 'focus called once on entering drag')
    assert.equal(removeAllRangesCount, 1, 'removeAllRanges called once on entering drag')
    assert.equal(counters.setCount, 3, 'rows 1..3 selected')
    assert.equal(counters.removeCount, 0)

    // Multiple moves within the SAME row (row 3: y=195, 200, 210) -> early exit, zero DOM reads/writes
    handlers.handlePreviewMouseMove(makeMouseEvent({ clientX: 12, clientY: 195, target: preview }))
    flushOneRaf()
    handlers.handlePreviewMouseMove(makeMouseEvent({ clientX: 14, clientY: 200, target: preview }))
    flushOneRaf()
    handlers.handlePreviewMouseMove(makeMouseEvent({ clientX: 16, clientY: 210, target: preview }))
    flushOneRaf()
    assert.equal(rowRectReads, rows.length, 'same-row moves do zero additional getBoundingClientRect')
    assert.equal(counters.setCount, 3, 'same-row moves do zero additional setAttribute')
    assert.equal(counters.removeCount, 0, 'same-row moves do zero additional removeAttribute')
    assert.equal(focusCount, 1, 'same-row moves do not re-call focus')
    assert.equal(removeAllRangesCount, 1, 'same-row moves do not re-call removeAllRanges')

    // Reverse drag back to row 2 (y=175) -> only row 3 removed, zero reflows
    handlers.handlePreviewMouseMove(makeMouseEvent({ clientX: 10, clientY: 175, target: preview }))
    flushOneRaf()
    assert.equal(rowRectReads, rows.length, 'cross-row move uses cached bounds without reflow')
    assert.equal(counters.setCount, 3)
    assert.equal(counters.removeCount, 1, 'reverse drag removes only row 3')
    assert.deepEqual(
      rows.map((r) => r.getAttribute('data-notepad-row-selected') === 'true'),
      [false, true, true, false, false, false],
    )

    // Scroll preview container by 60px (2 rows up) -> invalidates cached bounds
    scrollOffsetY = 60
    preview.dispatchEvent(new dom.window.Event('scroll'))
    assert.equal(tableDragCandidateRef.current.cachedRowBounds, null, 'scroll invalidates cached bounds')

    // Move at y=175 now hits row 4 (100 + 4*30 - 60 = 160..190) -> re-measures once and selects [1..4]
    handlers.handlePreviewMouseMove(makeMouseEvent({ clientX: 10, clientY: 175, target: preview }))
    flushOneRaf()
    assert.equal(rowRectReads, rows.length * 2, 're-measures rows once after scroll')
    assert.deepEqual(
      rows.map((r) => r.getAttribute('data-notepad-row-selected') === 'true'),
      [false, true, true, true, true, false],
    )

    // Rapid move to row 5 (100 + 5*30 - 60 = 190..220) followed immediately by mouseup BEFORE rAF fires
    handlers.handlePreviewMouseMove(makeMouseEvent({ clientX: 10, clientY: 205, target: preview }))
    assert.equal(rafQueue.size, 1, 'rAF pending before mouseup')
    const pendingRafId = Array.from(rafQueue.keys())[0]

    handlers.handlePreviewMouseUp(makeMouseEvent({ clientX: 10, clientY: 205, target: preview, buttons: 0 }))
    assert.ok(cancelledRafIds.includes(pendingRafId), 'mouseup cancels pending rAF')
    assert.equal(rafQueue.size, 0, 'rAF queue empty after mouseup')
    assert.deepEqual(
      rows.map((r) => r.getAttribute('data-notepad-row-selected') === 'true'),
      [false, true, true, true, true, true],
      'mouseup synchronously flushes final pointer move to row 5',
    )

    // Unmount mid-drag cancels pending rAF cleanly
    handlers.handlePreviewMouseDown(makeMouseEvent({ clientX: 10, clientY: 145, target: preview }))
    handlers.handlePreviewMouseMove(makeMouseEvent({ clientX: 10, clientY: 175, target: preview }))
    assert.equal(rafQueue.size, 1)
    const unmountRafId = Array.from(rafQueue.keys())[0]
    React.act(() => {
      root.unmount()
    })
    assert.ok(cancelledRafIds.includes(unmountRafId), 'unmount cancels pending rAF')
  }

  console.log('PASS test-notepad-table-drag-perf')
}

runTests()
