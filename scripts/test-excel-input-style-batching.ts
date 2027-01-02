import assert from 'node:assert/strict'
import type { WorkbookInstance } from '@fortune-sheet/react'
import { attachExcelInputStyleSync } from '../src/lightweight-office/editors/use-excel-input-style'
import {
  getActiveExcelCellEditor,
  isExcelInputBoxActive,
  syncExcelCellEditorLayout,
} from '../src/lightweight-office/utils/excel-cell-editor'

type StyleRecord = Record<string, string> & {
  setProperty: (prop: string, value: string, priority?: string) => void
}

function createTrackedStyle(onWrite: (prop: string, value: string) => void): StyleRecord {
  const values: Record<string, string> = {}
  const target: Record<string, unknown> = {
    setProperty(prop: string, value: string) {
      values[prop] = value
      onWrite(prop, value)
    },
  }
  return new Proxy(target, {
    get(obj, prop) {
      if (typeof prop === 'string' && prop in obj) return obj[prop]
      return typeof prop === 'string' ? (values[prop] ?? '') : undefined
    },
    set(_obj, prop, value) {
      if (typeof prop === 'string') {
        values[prop] = String(value)
        onWrite(prop, String(value))
      }
      return true
    },
  }) as StyleRecord
}

interface MockSpan {
  classList: { contains: (cls: string) => boolean }
  dataset: Record<string, string>
  style: StyleRecord
}

function createMockSpan(classes: string[], onWrite: (prop: string, value: string) => void): MockSpan {
  const classSet = new Set(classes)
  return {
    classList: { contains: (cls: string) => classSet.has(cls) },
    dataset: {},
    style: createTrackedStyle(onWrite),
  }
}

interface FakeObserverInstance {
  callback: MutationCallback
  observed: Array<{ target: unknown; options?: MutationObserverInit }>
  disconnectedCount: number
  takeRecordsCount: number
  trigger: () => void
}

function createHarness() {
  const events: string[] = []
  let nextRafId = 1
  const pendingRaf = new Map<number, FrameRequestCallback>()
  let rafRequestCount = 0
  let rafCancelCount = 0
  const observers: FakeObserverInstance[] = []

  class FakeMutationObserver {
    callback: MutationCallback
    observed: Array<{ target: unknown; options?: MutationObserverInit }> = []
    disconnectedCount = 0
    takeRecordsCount = 0

    constructor(callback: MutationCallback) {
      this.callback = callback
      observers.push(this)
    }

    observe(target: Node, options?: MutationObserverInit) {
      this.observed.push({ target, options })
    }

    disconnect() {
      this.disconnectedCount += 1
    }

    takeRecords(): MutationRecord[] {
      this.takeRecordsCount += 1
      return []
    }

    trigger() {
      this.callback([], this as unknown as MutationObserver)
    }
  }

  let boxVisible = false
  let boxZIndex = '-1'
  let boxConnected = true
  let darkMode = false
  let getClientRectsCalls = 0
  let getComputedStyleCalls = 0
  let shellQuerySelectorCalls = 0

  const plainSpan = createMockSpan([], (prop, value) => events.push(`write:span.${prop}=${value}`))
  const formulaRangeSpan = createMockSpan(
    ['fortune-formula-functionrange-cell'],
    (prop, value) => events.push(`write:formulaRangeSpan.${prop}=${value}`),
  )
  const formulaTextSpan = createMockSpan(
    ['luckysheet-formula-text-color'],
    (prop, value) => events.push(`write:formulaTextSpan.${prop}=${value}`),
  )

  const inputEl = {
    dataset: {} as Record<string, string>,
    style: createTrackedStyle((prop, value) => events.push(`write:input.${prop}=${value}`)),
    querySelectorAll(selector: string) {
      if (selector === 'span') return [plainSpan, formulaRangeSpan, formulaTextSpan]
      return []
    },
    closest(selector: string) {
      return selector === '.luckysheet-input-box' ? inputBoxEl : null
    },
  }

  const innerEl = {
    dataset: {} as Record<string, string>,
    style: createTrackedStyle((prop, value) => events.push(`write:inner.${prop}=${value}`)),
    querySelector(selector: string) {
      if (selector === '.luckysheet-cell-input') return inputEl
      return null
    },
    closest(selector: string) {
      return selector === '.luckysheet-input-box' ? inputBoxEl : null
    },
  }

  const inputBoxEl = {
    get isConnected() {
      return boxConnected
    },
    querySelector(selector: string) {
      if (selector === '.luckysheet-input-box-inner') return innerEl
      return null
    },
    getClientRects() {
      getClientRectsCalls += 1
      events.push('read:getClientRects')
      return boxVisible ? [{ width: 80, height: 22 }] : []
    },
  }

  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>()
  const shellEl = {
    querySelector(selector: string) {
      if (selector.includes('luckysheet-input-box')) {
        shellQuerySelectorCalls += 1
      }
      if (selector === '.luckysheet-input-box-inner') return innerEl
      if (selector === '.luckysheet-input-box .luckysheet-cell-input') return inputEl
      return null
    },
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(listener)
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      listeners.get(type)?.delete(listener)
    },
  }

  const prevRaf = globalThis.requestAnimationFrame
  const prevCancelRaf = globalThis.cancelAnimationFrame
  const prevObserver = globalThis.MutationObserver
  const prevGetComputedStyle = globalThis.getComputedStyle
  const prevDocument = globalThis.document

  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    rafRequestCount += 1
    const id = nextRafId++
    pendingRaf.set(id, cb)
    return id
  }) as typeof requestAnimationFrame

  globalThis.cancelAnimationFrame = ((id: number) => {
    rafCancelCount += 1
    pendingRaf.delete(id)
  }) as typeof cancelAnimationFrame

  globalThis.MutationObserver = FakeMutationObserver as unknown as typeof MutationObserver

  globalThis.getComputedStyle = ((el: Element) => {
    getComputedStyleCalls += 1
    events.push('read:getComputedStyle')
    if (el === (inputBoxEl as unknown as Element)) {
      return {
        display: boxVisible ? 'block' : 'none',
        visibility: boxVisible ? 'visible' : 'hidden',
        zIndex: boxZIndex,
      } as CSSStyleDeclaration
    }
    return {
      display: 'none',
      visibility: 'hidden',
      zIndex: '-1',
    } as CSSStyleDeclaration
  }) as typeof getComputedStyle

  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: {
      documentElement: {
        classList: {
          contains: (cls: string) => cls === 'dark' && darkMode,
        },
      },
    },
  })

  const restore = () => {
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCancelRaf
    globalThis.MutationObserver = prevObserver
    globalThis.getComputedStyle = prevGetComputedStyle
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: prevDocument,
    })
  }

  const flushFrame = () => {
    const entries = Array.from(pendingRaf.entries())
    pendingRaf.clear()
    for (const [, cb] of entries) {
      cb(16)
    }
    return entries.length
  }

  return {
    events,
    observers,
    shellEl: shellEl as unknown as HTMLElement,
    innerEl: innerEl as unknown as HTMLElement,
    inputEl: inputEl as unknown as HTMLElement,
    inputBoxEl: inputBoxEl as unknown as HTMLElement,
    plainSpan,
    formulaRangeSpan,
    formulaTextSpan,
    listeners,
    flushFrame,
    restore,
    setBoxState(visible: boolean, zIndex: string) {
      boxVisible = visible
      boxZIndex = zIndex
    },
    setBoxConnected(connected: boolean) {
      boxConnected = connected
    },
    setDarkMode(dark: boolean) {
      darkMode = dark
    },
    getCounts() {
      return {
        rafRequestCount,
        rafCancelCount,
        pendingRafSize: pendingRaf.size,
        getClientRectsCalls,
        getComputedStyleCalls,
        shellQuerySelectorCalls,
      }
    },
    resetCounters() {
      events.length = 0
      rafRequestCount = 0
      rafCancelCount = 0
      getClientRectsCalls = 0
      getComputedStyleCalls = 0
      shellQuerySelectorCalls = 0
    },
  }
}

function createFakeWorkbookApi(cell: Record<string, unknown> | null) {
  let getSelectionCalls = 0
  const api = {
    getSelection() {
      getSelectionCalls += 1
      return [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]
    },
    getSheet() {
      return {
        celldata: cell ? [{ r: 0, c: 0, v: cell }] : [],
      }
    },
  } as unknown as WorkbookInstance
  return {
    api,
    getSelectionCalls: () => getSelectionCalls,
    resetSelectionCalls: () => {
      getSelectionCalls = 0
    },
  }
}

function lastIndexOfPrefix(items: string[], prefix: string): number {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (items[i].startsWith(prefix)) return i
  }
  return -1
}

// 1. Multiple style mutations on .luckysheet-input-box in the same frame coalesce
//    into a single rAF without cancelAnimationFrame churn, and layout reads occur
//    strictly before style writes (zero post-write getClientRects/getComputedStyle).
{
  const h = createHarness()
  try {
    const wb = createFakeWorkbookApi({ v: 'hello', fs: 14, bl: 1, ht: 0, vt: 1 })
    const activeCellColorSyncRef = { current: () => {} }
    const cleanup = attachExcelInputStyleSync({
      shell: h.shellEl,
      workbookRef: { current: wb.api },
      activeCellColorSyncRef,
    })

    // Initial mount schedules 1 rAF and observes shell + theme.
    assert.equal(h.getCounts().rafRequestCount, 1)
    assert.equal(h.getCounts().rafCancelCount, 0)

    // Flush initial sync so inputBoxStyleObserver attaches to inputBoxEl.
    h.flushFrame()
    const inputBoxObserver = h.observers[0]
    assert.ok(inputBoxObserver, 'inputBoxStyleObserver should be created')
    assert.equal(inputBoxObserver.observed.length, 1, 'inputBoxStyleObserver should observe inputBox')
    assert.equal(inputBoxObserver.takeRecordsCount, 1, 'takeRecords should clear self-writes')

    // Verify read-before-write ordering on initial sync:
    // no read:* event may appear after any write:* event.
    const firstWriteIndex = h.events.findIndex((e) => e.startsWith('write:'))
    const lastReadIndex = lastIndexOfPrefix(h.events, 'read:')
    assert.ok(firstWriteIndex > 0, 'at least one style write should occur')
    assert.ok(
      lastReadIndex < firstWriteIndex,
      `all layout reads must precede style writes; events=${JSON.stringify(h.events)}`,
    )

    // Verify formula highlight spans were untouched while plain span was colored.
    assert.ok(h.plainSpan.style.color.length > 0, 'plain span should receive foreground color')
    assert.equal(h.formulaRangeSpan.style.color, '', 'formula range span must not be recolored')
    assert.equal(h.formulaTextSpan.style.color, '', 'formula text span must not be recolored')

    // Reset counters and fire 120 consecutive style mutations in the same frame.
    h.resetCounters()
    wb.resetSelectionCalls()
    for (let i = 0; i < 120; i += 1) {
      inputBoxObserver.trigger()
    }

    // Must NOT have executed synchronously; must have requested exactly 1 rAF and 0 cancels.
    assert.equal(wb.getSelectionCalls(), 0, 'inputBoxStyleObserver must not sync synchronously')
    assert.equal(h.getCounts().rafRequestCount, 1, '120 same-frame mutations must coalesce to 1 rAF')
    assert.equal(h.getCounts().rafCancelCount, 0, 'coalescing must not cancel/re-request rAF')
    assert.equal(h.getCounts().getClientRectsCalls, 0, 'no layout reads before rAF flush')

    // Flush the single frame -> sync executes exactly once.
    h.flushFrame()
    assert.equal(wb.getSelectionCalls(), 1, 'batched mutations should run syncActiveCellColors once')
    assert.equal(
      h.getCounts().shellQuerySelectorCalls,
      0,
      'sync should reuse observedInputBox and pre-resolved elements without shell.querySelector',
    )

    // Verify active editor does not overwrite span colors when editor is visible.
    h.setBoxState(true, '100')
    h.setDarkMode(true)
    h.plainSpan.style.color = '#123456'
    h.plainSpan.dataset.excelSpanForeground = ''
    h.resetCounters()
    inputBoxObserver.trigger()
    h.flushFrame()

    const firstWrite2 = h.events.findIndex((e) => e.startsWith('write:'))
    const lastRead2 = lastIndexOfPrefix(h.events, 'read:')
    assert.ok(firstWrite2 > 0, 'dark mode switch should write updated colors')
    assert.ok(lastRead2 < firstWrite2, 'reads must still precede writes when editor is active')
    assert.equal(
      h.plainSpan.style.color,
      '#123456',
      'active editor must not overwrite span colors',
    )

    // Verify disconnected observedInputBox re-attaches shell observer.
    const shellObserver = h.observers[1]
    const prevShellObserveCount = shellObserver.observed.length
    h.setBoxConnected(false)
    activeCellColorSyncRef.current()
    h.flushFrame()
    assert.equal(
      shellObserver.observed.length,
      prevShellObserveCount + 1,
      'disconnecting observedInputBox must re-attach shell observer',
    )

    // Verify cleanup cancels a pending rAF and disconnects observers.
    h.resetCounters()
    activeCellColorSyncRef.current()
    assert.equal(h.getCounts().pendingRafSize, 1)
    cleanup()
    assert.equal(h.getCounts().rafCancelCount, 1, 'cleanup must cancel pending rAF')
    assert.equal(h.getCounts().pendingRafSize, 0)
  } finally {
    h.restore()
  }
}

// 2. syncExcelCellEditorLayout works with both pre-resolved elements and legacy 3-arg signature,
//    and getActiveExcelCellEditor / isExcelInputBoxActive preserve their external contracts.
{
  const h = createHarness()
  try {
    h.resetCounters()
    syncExcelCellEditorLayout(h.shellEl, { fs: 12, bl: 1, ht: 2, vt: 2 }, 11, {
      inner: h.innerEl,
      input: h.inputEl,
    })
    assert.equal(h.getCounts().shellQuerySelectorCalls, 0, 'pre-resolved elements skip shell.querySelector')
    assert.equal(h.innerEl.style.fontSize, '12pt')
    assert.equal(h.innerEl.style.fontWeight, 'bold')
    assert.equal(h.innerEl.style.textAlign, 'right')
    assert.equal(h.innerEl.style.alignItems, 'flex-end')

    // Legacy 3-argument signature still works.
    h.resetCounters()
    syncExcelCellEditorLayout(h.shellEl, { fs: 16, it: 1, ht: 0, vt: 1 }, 11)
    assert.equal(h.getCounts().shellQuerySelectorCalls, 1, '3-arg signature falls back to shell.querySelector')
    assert.equal(h.innerEl.style.fontSize, '16pt')
    assert.equal(h.innerEl.style.fontStyle, 'italic')
    assert.equal(h.innerEl.style.textAlign, 'center')
    assert.equal(h.innerEl.style.alignItems, 'flex-start')

    // getActiveExcelCellEditor & isExcelInputBoxActive visibility contract.
    h.setBoxState(false, '-1')
    assert.equal(isExcelInputBoxActive(null), false)
    assert.equal(isExcelInputBoxActive(h.inputBoxEl), false)
    assert.equal(getActiveExcelCellEditor(h.shellEl), null)

    h.setBoxState(true, '-1')
    assert.equal(isExcelInputBoxActive(h.inputBoxEl), false, 'negative zIndex is inactive')
    assert.equal(getActiveExcelCellEditor(h.shellEl), null)

    h.setBoxState(true, '20')
    assert.equal(isExcelInputBoxActive(h.inputBoxEl), true)
    assert.equal(getActiveExcelCellEditor(h.shellEl), h.inputEl)
  } finally {
    h.restore()
  }
}

console.log('test-excel-input-style-batching: all assertions passed')
