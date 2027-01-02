/**
 * Regression test for table drag selection performance and correctness:
 * - markTableRowRangeSelected performs incremental attribute diffing (no full-table strip/rewrite)
 *   while preserving nested-table isolation and full-table selection attributes.
 * - useNotepadPointerSelection coalesces mousemove into rAF, caches row geometry per drag
 *   (invalidated on preview scroll), early-exits on same-row moves, only focuses/clears selection
 *   once on drag entry, and flushes pending moves on mouseup / cancels on unmount.
 */
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import {
  clearTableRowSelection,
  getDirectRows,
  markTableRowRangeSelected,
  measureTableRowBounds,
  tableRowAtPointFromBounds,
} from '../src/lightweight-office/editors/text-editor/table'
import { useNotepadPointerSelection } from '../src/lightweight-office/editors/use-notepad-pointer-selection'
import type { TableDragCandidate } from '../src/lightweight-office/editors/text-editor/selection-types'

const ROW_HEIGHT = 30

function setupDomEnv() {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="mount"></div></body></html>',
    { url: 'http://localhost/' },
  )
  const { window } = dom
  const prevDescriptors = new Map<string, PropertyDescriptor | undefined>()
  const globals: Record<string, unknown> = {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLTableElement: window.HTMLTableElement,
    HTMLTableRowElement: window.HTMLTableRowElement,
    HTMLTableCellElement: window.HTMLTableCellElement,
    HTMLTableSectionElement: window.HTMLTableSectionElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(globals)) {
    prevDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }

  let nextRafId = 1
  const pendingFrames = new Map<number, FrameRequestCallback>()
  const cancelledFrames: number[] = []
  const prevRaf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame')
  const prevCancelRaf = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame')

  const mockRaf = (cb: FrameRequestCallback) => {
    const id = nextRafId++
    pendingFrames.set(id, cb)
    return id
  }
  const mockCancelRaf = (id: number) => {
    cancelledFrames.push(id)
    pendingFrames.delete(id)
  }
  Object.defineProperty(globalThis, 'requestAnimationFrame', { value: mockRaf, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: mockCancelRaf, configurable: true, writable: true })
  window.requestAnimationFrame = mockRaf
  window.cancelAnimationFrame = mockCancelRaf

  const flushRaf = () => {
    const entries = Array.from(pendingFrames.entries())
    pendingFrames.clear()
    for (const [, cb] of entries) {
      cb(performance.now())
    }
  }

  const cleanup = () => {
    if (prevRaf) Object.defineProperty(globalThis, 'requestAnimationFrame', prevRaf)
    else delete (globalThis as Record<string, unknown>).requestAnimationFrame
    if (prevCancelRaf) Object.defineProperty(globalThis, 'cancelAnimationFrame', prevCancelRaf)
    else delete (globalThis as Record<string, unknown>).cancelAnimationFrame
    for (const [key, desc] of prevDescriptors.entries()) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }

  return { dom, window, pendingFrames, cancelledFrames, flushRaf, cleanup }
}

function instrumentRowAttrCounters(rows: HTMLTableRowElement[]) {
  let setCalls = 0
  let removeCalls = 0
  for (const row of rows) {
    const origSet = row.setAttribute.bind(row)
    const origRemove = row.removeAttribute.bind(row)
    row.setAttribute = (name: string, value: string) => {
      if (name === 'data-notepad-row-selected') setCalls += 1
      origSet(name, value)
    }
    row.removeAttribute = (name: string) => {
      if (name === 'data-notepad-row-selected') removeCalls += 1
      origRemove(name)
    }
  }
  return {
    get setCalls() { return setCalls },
    get removeCalls() { return removeCalls },
    reset() {
      setCalls = 0
      removeCalls = 0
    },
  }
}

function buildTable(document: Document, rowCount: number, withNestedTable = false) {
  const table = document.createElement('table')
  const tbody = document.createElement('tbody')
  table.appendChild(tbody)
  let nestedRow: HTMLTableRowElement | null = null
  for (let i = 0; i < rowCount; i += 1) {
    const tr = document.createElement('tr')
    const td1 = document.createElement('td')
    td1.textContent = `R${i}C0`
    const td2 = document.createElement('td')
    td2.textContent = `R${i}C1`
    if (withNestedTable && i === 1) {
      const innerTable = document.createElement('table')
      const innerBody = document.createElement('tbody')
      nestedRow = document.createElement('tr')
      const innerCell = document.createElement('td')
      innerCell.textContent = 'nested'
      nestedRow.appendChild(innerCell)
      innerBody.appendChild(nestedRow)
      innerTable.appendChild(innerBody)
      td2.appendChild(innerTable)
    }
    tr.appendChild(td1)
    tr.appendChild(td2)
    tbody.appendChild(tr)
  }
  return { table, rows: getDirectRows(table), nestedRow }
}

// 1. Unit tests for markTableRowRangeSelected incremental diff & nested table isolation
{
  const env = setupDomEnv()
  try {
    const { document } = env.window
    const { table, rows, nestedRow } = buildTable(document, 5, true)
    assert.equal(rows.length, 5, 'getDirectRows excludes nested table rows')
    assert.ok(nestedRow, 'nested row created')

    const counters = instrumentRowAttrCounters(rows)

    // Initial selection: rows 1..3
    markTableRowRangeSelected(table, rows[1], rows[3], rows)
    assert.equal(counters.setCalls, 3, 'initial select writes 3 rows')
    assert.equal(counters.removeCalls, 0, 'initial select removes 0 rows')
    assert.equal(table.getAttribute('data-notepad-table-selected'), null, 'partial range does not mark whole table')
    assert.equal(table.getAttribute('aria-selected'), null)
    assert.equal(nestedRow.getAttribute('data-notepad-row-selected'), null, 'nested row untouched')

    // Re-applying exact same range should write 0 attributes
    counters.reset()
    markTableRowRangeSelected(table, rows[1], rows[3], rows)
    assert.equal(counters.setCalls, 0, 'same range writes 0 attributes')
    assert.equal(counters.removeCalls, 0, 'same range removes 0 attributes')

    // Extend forward to rows 1..4 -> only row 4 should be written
    counters.reset()
    markTableRowRangeSelected(table, rows[1], rows[4], rows)
    assert.equal(counters.setCalls, 1, 'extending by 1 row writes only 1 attribute')
    assert.equal(counters.removeCalls, 0, 'extending removes 0 attributes')
    assert.equal(rows[4].getAttribute('data-notepad-row-selected'), 'true')

    // Pull back (reverse) to rows 1..2 -> only rows 3 & 4 should be removed
    counters.reset()
    markTableRowRangeSelected(table, rows[1], rows[2], rows)
    assert.equal(counters.setCalls, 0, 'shrinking writes 0 attributes')
    assert.equal(counters.removeCalls, 2, 'shrinking by 2 rows removes only 2 attributes')
    assert.equal(rows[2].getAttribute('data-notepad-row-selected'), 'true')
    assert.equal(rows[3].getAttribute('data-notepad-row-selected'), null)
    assert.equal(rows[4].getAttribute('data-notepad-row-selected'), null)

    // Full table selection: rows 0..4
    counters.reset()
    markTableRowRangeSelected(table, rows[0], rows[4], rows)
    assert.equal(counters.setCalls, 3, 'expanding 1..2 to 0..4 writes only rows 0, 3, 4')
    assert.equal(counters.removeCalls, 0)
    assert.equal(table.getAttribute('data-notepad-table-selected'), 'true', 'all rows selected marks table')
    assert.equal(table.getAttribute('aria-selected'), 'true', 'all rows selected sets aria-selected')
    assert.equal(nestedRow.getAttribute('data-notepad-row-selected'), null, 'nested row still untouched')

    // Deselect from full table to partial (rows 0..3)
    counters.reset()
    markTableRowRangeSelected(table, rows[0], rows[3], rows)
    assert.equal(counters.setCalls, 0)
    assert.equal(counters.removeCalls, 1, 'deselecting last row removes only row 4')
    assert.equal(table.getAttribute('data-notepad-table-selected'), null, 'partial range clears table selection')
    assert.equal(table.getAttribute('aria-selected'), null, 'partial range clears aria-selected')

    // Bounds helper check
    rows.forEach((row, idx) => {
      row.getBoundingClientRect = () => ({
        top: idx * ROW_HEIGHT,
        bottom: (idx + 1) * ROW_HEIGHT,
        left: 20,
        right: 300,
        width: 280,
        height: ROW_HEIGHT,
        x: 20,
        y: idx * ROW_HEIGHT,
        toJSON: () => ({}),
      } as DOMRect)
    })
    const bounds = measureTableRowBounds(table, rows)
    assert.equal(tableRowAtPointFromBounds(bounds, 45), rows[1])
    assert.equal(tableRowAtPointFromBounds(bounds, 135), rows[4])
    assert.equal(tableRowAtPointFromBounds(bounds, 999), null)

    clearTableRowSelection(table)
    assert.ok(rows.every((r) => !r.hasAttribute('data-notepad-row-selected')))
    console.log('PASS  incremental diff & nested table isolation')
  } finally {
    env.cleanup()
  }
}

// 2. Hook tests for useNotepadPointerSelection (rAF coalescing, row cache, scroll invalidation, mouseup flush, unmount cancel)
{
  const env = setupDomEnv()
  try {
    const { window, pendingFrames, cancelledFrames, flushRaf } = env
    const { document } = window

    const preview = document.createElement('article')
    document.body.appendChild(preview)

    let scrollOffset = 0
    const { table, rows } = buildTable(document, 10)
    preview.appendChild(table)

    let rectReads = 0
    const makeRect = (top: number, bottom: number, left = 20, right = 320): DOMRect => ({
      top,
      bottom,
      left,
      right,
      width: right - left,
      height: bottom - top,
      x: left,
      y: top,
      toJSON: () => ({}),
    } as DOMRect)

    preview.getBoundingClientRect = () => makeRect(0, 400, 0, 400)
    Object.defineProperty(preview, 'offsetWidth', { value: 400, configurable: true })
    Object.defineProperty(preview, 'clientWidth', { value: 400, configurable: true })
    Object.defineProperty(preview, 'offsetHeight', { value: 400, configurable: true })
    Object.defineProperty(preview, 'clientHeight', { value: 400, configurable: true })

    table.getBoundingClientRect = () => makeRect(-scrollOffset, rows.length * ROW_HEIGHT - scrollOffset, 20, 320)
    rows.forEach((row, idx) => {
      row.getBoundingClientRect = () => {
        rectReads += 1
        return makeRect(idx * ROW_HEIGHT - scrollOffset, (idx + 1) * ROW_HEIGHT - scrollOffset, 20, 320)
      }
    })

    let focusCalls = 0
    preview.focus = () => {
      focusCalls += 1
    }
    let removeAllRangesCalls = 0
    window.getSelection = () => ({
      removeAllRanges() {
        removeAllRangesCalls += 1
      },
    } as unknown as Selection)

    const previewRef = { current: preview } as React.RefObject<HTMLElement>
    const selectedTableRef: React.MutableRefObject<HTMLTableElement | null> = { current: null }
    const tableDragCandidateRef: React.MutableRefObject<TableDragCandidate | null> = { current: null }
    const rowInsertTargetRef: React.MutableRefObject<HTMLTableRowElement | null> = { current: null }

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

    const mountNode = document.getElementById('mount')!
    const root = createRoot(mountNode)
    act(() => {
      root.render(React.createElement(Harness))
    })

    const makeMouseEvent = (overrides: {
      clientX: number
      clientY: number
      target: EventTarget
      button?: number
      buttons?: number
    }) => {
      let defaultPrevented = false
      let stopped = false
      return {
        button: overrides.button ?? 0,
        buttons: overrides.buttons ?? 1,
        clientX: overrides.clientX,
        clientY: overrides.clientY,
        target: overrides.target,
        get defaultPrevented() { return defaultPrevented },
        get stopped() { return stopped },
        preventDefault() { defaultPrevented = true },
        stopPropagation() { stopped = true },
      } as unknown as React.MouseEvent<HTMLElement> & { stopped: boolean }
    }

    const counters = instrumentRowAttrCounters(rows)

    // Scenario A: Drag from beside row 1 down across multiple rows, coalescing many mousemove events per frame
    handlers.handlePreviewMouseDown(makeMouseEvent({ clientX: 5, clientY: 40, target: preview }))
    assert.ok(tableDragCandidateRef.current, 'drag candidate created beside table')
    rectReads = 0
    focusCalls = 0
    removeAllRangesCalls = 0
    counters.reset()

    // Fire 10 mousemove events in the same frame ending on row 3 (y = 100)
    for (let i = 0; i < 10; i += 1) {
      handlers.handlePreviewMouseMove(makeMouseEvent({
        clientX: 5,
        clientY: 50 + i * 5,
        target: preview,
      }))
    }
    assert.equal(pendingFrames.size, 1, '10 mousemove events coalesce into 1 rAF')
    assert.equal(rectReads, 0, 'no row getBoundingClientRect before rAF fires')
    assert.equal(counters.setCalls, 0, 'no DOM attribute writes before rAF fires')

    flushRaf()
    assert.equal(rectReads, rows.length, 'row bounds measured once on first drag frame')
    assert.equal(counters.setCalls, 3, 'rows 1..3 selected (3 writes)')
    assert.equal(focusCalls, 1, 'root.focus called once on drag entry')
    assert.equal(removeAllRangesCalls, 1, 'removeAllRanges called once on drag entry')

    // Move within same row 3 across 5 more frames -> zero rect reads, zero attr writes, zero focus/selection calls
    rectReads = 0
    counters.reset()
    for (let frame = 0; frame < 5; frame += 1) {
      handlers.handlePreviewMouseMove(makeMouseEvent({
        clientX: 5,
        clientY: 95 + frame * 2,
        target: preview,
      }))
      flushRaf()
    }
    assert.equal(rectReads, 0, 'cached row bounds reused across frames')
    assert.equal(counters.setCalls, 0, 'same-row moves perform 0 setAttribute calls')
    assert.equal(counters.removeCalls, 0, 'same-row moves perform 0 removeAttribute calls')
    assert.equal(focusCalls, 1, 'root.focus NOT called again during drag')
    assert.equal(removeAllRangesCalls, 1, 'removeAllRanges NOT called again during drag')

    // Move to row 5 -> uses cached bounds (0 rect reads), writes only rows 4..5
    handlers.handlePreviewMouseMove(makeMouseEvent({ clientX: 5, clientY: 160, target: preview }))
    flushRaf()
    assert.equal(rectReads, 0, 'cross-row move still uses cached row bounds')
    assert.equal(counters.setCalls, 2, 'extending 1..3 to 1..5 writes only rows 4 and 5')
    assert.equal(counters.removeCalls, 0)

    // Scroll preview by 2 rows (60px): cache invalidates, next frame re-measures and selects row 7 at same clientY=160
    scrollOffset = 60
    preview.dispatchEvent(new window.Event('scroll'))
    counters.reset()
    handlers.handlePreviewMouseMove(makeMouseEvent({ clientX: 5, clientY: 160, target: preview }))
    flushRaf()
    assert.equal(rectReads, rows.length, 'scroll invalidates row bounds and triggers single re-measure')
    assert.equal(counters.setCalls, 2, 'post-scroll selection extends 1..5 to 1..7 (2 writes)')
    assert.equal(rows[7].getAttribute('data-notepad-row-selected'), 'true')

    // Rapid move to row 8 followed immediately by mouseup BEFORE rAF fires -> mouseup flushes row 8!
    counters.reset()
    handlers.handlePreviewMouseMove(makeMouseEvent({ clientX: 5, clientY: 190, target: preview }))
    assert.equal(pendingFrames.size, 1, 'frame pending before mouseup')
    handlers.handlePreviewMouseUp(makeMouseEvent({ clientX: 5, clientY: 190, target: preview, buttons: 0 }))
    assert.equal(pendingFrames.size, 0, 'mouseup cancels pending rAF')
    assert.equal(rows[8].getAttribute('data-notepad-row-selected'), 'true', 'mouseup flushed final row 8')
    assert.equal(tableDragCandidateRef.current, null, 'drag candidate cleared on mouseup')
    console.log('PASS  rAF coalescing, row bounds cache, scroll invalidation, and mouseup flush')

    // Scenario B: Drag inside cell and unmount while rAF is pending -> rAF is cancelled
    scrollOffset = 0
    const startCell = rows[0].cells[0]
    const targetCell = rows[2].cells[1]
    handlers.handlePreviewMouseDown(makeMouseEvent({ clientX: 30, clientY: 10, target: startCell }))
    const cancelledBefore = cancelledFrames.length
    handlers.handlePreviewMouseMove(makeMouseEvent({ clientX: 120, clientY: 70, target: targetCell }))
    assert.equal(pendingFrames.size, 1, 'pending rAF scheduled before unmount')

    act(() => {
      root.unmount()
    })
    assert.equal(pendingFrames.size, 0, 'unmount cancels pending rAF')
    assert.ok(cancelledFrames.length > cancelledBefore, 'cancelAnimationFrame invoked on unmount')
    console.log('PASS  unmount cancels pending rAF and cleans up listeners')
  } finally {
    env.cleanup()
  }
}

console.log('ALL NOTEPAD TABLE DRAG SELECTION TESTS PASSED')
