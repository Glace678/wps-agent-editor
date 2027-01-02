/**
 * Regression tests for useExcelInputStyle rAF batching and read-before-write
 * reflow elimination, plus excel-cell-editor element-reuse compatibility.
 */
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

interface ObserverRecord {
  targets: Set<Node>
  callback: MutationCallback
  disconnected: boolean
  takeRecordsCount: number
}

function createDomEnv() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  const mutationObservers: ObserverRecord[] = []
  let nextRafId = 1
  const pendingFrames = new Map<number, FrameRequestCallback>()
  const cancelledRafIds: number[] = []
  let rafScheduleCount = 0

  class MockMutationObserver {
    record: ObserverRecord
    constructor(callback: MutationCallback) {
      this.record = { targets: new Set(), callback, disconnected: false, takeRecordsCount: 0 }
      mutationObservers.push(this.record)
    }
    observe(target: Node) {
      this.record.disconnected = false
      this.record.targets.add(target)
    }
    disconnect() {
      this.record.disconnected = true
      this.record.targets.clear()
    }
    takeRecords() {
      this.record.takeRecordsCount += 1
      return []
    }
  }

  const requestAnimationFrame = (cb: FrameRequestCallback) => {
    rafScheduleCount += 1
    const id = nextRafId++
    pendingFrames.set(id, cb)
    return id
  }

  const cancelAnimationFrame = (id: number) => {
    cancelledRafIds.push(id)
    pendingFrames.delete(id)
  }

  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    MutationObserver: MockMutationObserver,
    requestAnimationFrame,
    cancelAnimationFrame,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  }

  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  Object.defineProperty(dom.window, 'MutationObserver', {
    value: MockMutationObserver,
    configurable: true,
    writable: true,
  })

  const triggerMutation = (target: Node) => {
    for (const record of mutationObservers) {
      if (record.disconnected) continue
      if (!record.targets.has(target)) continue
      record.callback([], {} as MutationObserver)
    }
  }

  const flushNextFrame = () => {
    const entries = [...pendingFrames.entries()]
    pendingFrames.clear()
    for (const [, cb] of entries) {
      cb(performance.now())
    }
    return entries.length
  }

  const cleanup = () => {
    for (const [key, desc] of originals) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }

  return {
    dom,
    mutationObservers,
    pendingFrames,
    cancelledRafIds,
    getRafScheduleCount: () => rafScheduleCount,
    resetRafScheduleCount: () => { rafScheduleCount = 0 },
    triggerMutation,
    flushNextFrame,
    cleanup,
  }
}

function createInputBoxDom(doc: Document, options?: { withSpans?: boolean }) {
  const inputBox = doc.createElement('div')
  inputBox.className = 'luckysheet-input-box'
  const inner = doc.createElement('div')
  inner.className = 'luckysheet-input-box-inner'
  const input = doc.createElement('div')
  input.className = 'luckysheet-cell-input'

  if (options?.withSpans) {
    const plainSpan = doc.createElement('span')
    plainSpan.className = 'plain-span'
    plainSpan.textContent = 'hello'
    const formulaRangeSpan = doc.createElement('span')
    formulaRangeSpan.className = 'fortune-formula-functionrange-cell'
    formulaRangeSpan.style.color = 'rgb(0, 128, 0)'
    formulaRangeSpan.textContent = 'A1:A5'
    const formulaTextSpan = doc.createElement('span')
    formulaTextSpan.className = 'luckysheet-formula-text-color'
    formulaTextSpan.style.color = 'rgb(0, 0, 255)'
    formulaTextSpan.textContent = 'SUM'
    input.append(plainSpan, formulaRangeSpan, formulaTextSpan)
  }

  inner.appendChild(input)
  inputBox.appendChild(inner)
  return { inputBox, inner, input }
}

async function runTests() {
  const env = createDomEnv()
  try {
    const { act, createElement, useRef } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { useExcelInputStyle } = await import('../src/lightweight-office/editors/use-excel-input-style')
    const {
      getActiveExcelCellEditor,
      isExcelCellEditorBoxActive,
      syncExcelCellEditorLayout,
    } = await import('../src/lightweight-office/utils/excel-cell-editor')

    // --- Test 1: Same-frame style mutation burst coalesces to 1 rAF with 0 cancel churn ---
    const rootEl = env.dom.window.document.getElementById('root')!
    const shellHolder: { current: HTMLDivElement | null } = { current: null }
    let selectionCalls = 0
    let activeCell = { bg: '#ffffff', fc: '#112233', fs: 12, vt: 0, ht: 1 }
    const sheets = [{ id: 's1', name: 'Sheet1', data: [[activeCell]] }] as any
    const workbookRef = {
      current: {
        getSelection: () => {
          selectionCalls += 1
          return [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]
        },
        getSheet: () => ({ id: 's1', name: 'Sheet1', data: [[activeCell]] }),
      } as any,
    }
    const activeCellColorSyncRef = { current: () => {} }

    function Harness() {
      const ref = useRef<HTMLDivElement>(null)
      useExcelInputStyle({
        shellRef: ref,
        sheets,
        fontLibraryReady: true,
        workbookRef,
        activeCellColorSyncRef,
      })
      return createElement('div', {
        ref: (node: HTMLDivElement | null) => {
          ;(ref as { current: HTMLDivElement | null }).current = node
          shellHolder.current = node
        },
      })
    }

    const reactRoot = createRoot(rootEl)
    await act(async () => {
      reactRoot.render(createElement(Harness))
    })
    assert.ok(shellHolder.current, 'shell element must be mounted')
    const shellEl = shellHolder.current!

    const { inputBox, inner, input } = createInputBoxDom(env.dom.window.document, { withSpans: true })
    shellEl!.appendChild(inputBox)

    // Initial rAF attaches inputBoxStyleObserver
    assert.equal(env.flushNextFrame(), 1)
    assert.equal(selectionCalls, 1)

    // Instrument style writes vs. layout reads (getComputedStyle & getClientRects)
    const events: string[] = []
    let rectCalls = 0
    let boxActive = false

    const origGetComputedStyle = globalThis.getComputedStyle
    Object.defineProperty(globalThis, 'getComputedStyle', {
      configurable: true,
      writable: true,
      value: (el: Element) => {
        if (el === inputBox) {
          events.push('read:getComputedStyle')
          return {
            display: boxActive ? 'block' : 'none',
            visibility: boxActive ? 'visible' : 'hidden',
            zIndex: boxActive ? '100' : '-1',
          } as CSSStyleDeclaration
        }
        return origGetComputedStyle(el)
      },
    })
    inputBox.getClientRects = (() => {
      rectCalls += 1
      events.push('read:getClientRects')
      return boxActive ? ([{ width: 100, height: 24 }] as unknown as DOMRectList) : ([] as unknown as DOMRectList)
    }) as typeof inputBox.getClientRects

    const origInnerSetProp = inner.style.setProperty.bind(inner.style)
    const wrapStyleWrite = (el: HTMLElement, prop: 'backgroundColor' | 'color' | 'fontSize') => {
      const styleObj = el.style as unknown as Record<string, unknown>
      const protoDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el.style), prop)
      if (protoDesc?.set && protoDesc?.get) {
        Object.defineProperty(styleObj, prop, {
          configurable: true,
          get() {
            return protoDesc.get!.call(this)
          },
          set(val: string) {
            events.push(`write:${prop}`)
            protoDesc.set!.call(this, val)
          },
        })
      }
    }
    wrapStyleWrite(inner, 'backgroundColor')
    wrapStyleWrite(inner, 'color')
    wrapStyleWrite(inner, 'fontSize')
    wrapStyleWrite(input, 'backgroundColor')
    wrapStyleWrite(input, 'color')
    void origInnerSetProp

    // Burst 50 style mutations + keydown/click events in the same frame
    env.resetRafScheduleCount()
    env.cancelledRafIds.length = 0
    selectionCalls = 0
    activeCell = { bg: '#ffeeaa', fc: '#334455', fs: 14, vt: 1, ht: 2 }

    for (let i = 0; i < 50; i += 1) {
      env.triggerMutation(inputBox)
    }
    shellEl!.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'ArrowRight' }))
    shellEl!.dispatchEvent(new env.dom.window.MouseEvent('click'))
    activeCellColorSyncRef.current()

    assert.equal(selectionCalls, 0, 'mutations must not run syncActiveCellColors synchronously')
    assert.equal(env.getRafScheduleCount(), 1, 'same-frame burst must schedule exactly 1 rAF')
    assert.equal(env.cancelledRafIds.length, 0, 'same-frame coalescing must not churn cancelAnimationFrame')

    // Flush the single frame: verify read-before-write ordering and formula span exclusion
    events.length = 0
    assert.equal(env.flushNextFrame(), 1)
    assert.equal(selectionCalls, 1, 'single flushed frame must execute syncActiveCellColors once')

    const firstWriteIdx = events.findIndex((e) => e.startsWith('write:'))
    const lastReadIdx = Math.max(
      events.lastIndexOf('read:getComputedStyle'),
      events.lastIndexOf('read:getClientRects'),
    )
    assert.ok(firstWriteIdx >= 0, 'expected inline style writes during sync')
    assert.ok(lastReadIdx >= 0, 'expected visibility read when spans are present')
    assert.ok(
      lastReadIdx < firstWriteIdx,
      `all layout/style reads must precede inline style writes, got order: ${JSON.stringify(events)}`,
    )

    const plainSpan = input.querySelector<HTMLElement>('.plain-span')!
    const formulaRangeSpan = input.querySelector<HTMLElement>('.fortune-formula-functionrange-cell')!
    const formulaTextSpan = input.querySelector<HTMLElement>('.luckysheet-formula-text-color')!
    assert.equal(plainSpan.dataset.excelSpanForeground, '#334455', 'inactive editor must color plain spans')
    assert.equal(formulaRangeSpan.dataset.excelSpanForeground, undefined, 'formula range span must not be recolored')
    assert.equal(formulaRangeSpan.style.color, 'rgb(0, 128, 0)')
    assert.equal(formulaTextSpan.dataset.excelSpanForeground, undefined, 'formula text span must not be recolored')
    assert.equal(formulaTextSpan.style.color, 'rgb(0, 0, 255)')

    // --- Test 2: Active editor skips span recoloring and still reads before writes ---
    boxActive = true
    activeCell = { bg: '#ffffff', fc: '#aa0000', fs: 16, vt: 0, ht: 0 }
    events.length = 0
    env.triggerMutation(inputBox)
    assert.equal(env.flushNextFrame(), 1)
    assert.equal(plainSpan.dataset.excelSpanForeground, '#334455', 'active editor must not overwrite span colors')
    const activeFirstWriteIdx = events.findIndex((e) => e.startsWith('write:'))
    const activeLastReadIdx = Math.max(
      events.lastIndexOf('read:getComputedStyle'),
      events.lastIndexOf('read:getClientRects'),
    )
    assert.ok(activeLastReadIdx < activeFirstWriteIdx, 'active editor visibility read must precede style writes')

    // --- Test 3: No spans -> zero getClientRects calls ---
    input.innerHTML = 'plain text without spans'
    rectCalls = 0
    activeCell = { bg: '#f0f0f0', fc: '#222222', fs: 11, vt: 2, ht: 1 }
    env.triggerMutation(inputBox)
    assert.equal(env.flushNextFrame(), 1)
    assert.equal(rectCalls, 0, 'when input has no spans, getClientRects must not be called at all')

    // --- Test 4: Sheet switch detaching observedInputBox re-enables shell observer ---
    inputBox.remove()
    activeCellColorSyncRef.current()
    assert.equal(env.flushNextFrame(), 1)
    const { inputBox: newInputBox } = createInputBoxDom(env.dom.window.document, { withSpans: false })
    shellEl!.appendChild(newInputBox)
    env.triggerMutation(shellEl!)
    assert.equal(env.flushNextFrame(), 1)

    // Verify newInputBox is now directly observed
    selectionCalls = 0
    env.triggerMutation(newInputBox)
    assert.equal(env.flushNextFrame(), 1)
    assert.equal(selectionCalls, 1, 're-attached inputBoxStyleObserver must observe replacement inputBox')

    // --- Test 5: Unmount cancels pending rAF and disconnects observers ---
    env.cancelledRafIds.length = 0
    env.triggerMutation(newInputBox)
    assert.equal(env.pendingFrames.size, 1)
    await act(async () => {
      reactRoot.unmount()
    })
    assert.equal(env.cancelledRafIds.length, 1, 'unmount must cancel pending syncFrame')
    assert.equal(env.pendingFrames.size, 0)
    assert.ok(
      env.mutationObservers.every((obs) => obs.disconnected),
      'unmount must disconnect all MutationObservers',
    )

    // --- Test 6: syncExcelCellEditorLayout element reuse & getActiveExcelCellEditor contract ---
    const utilShell = env.dom.window.document.createElement('div')
    const { inputBox: utilBox, inner: utilInner, input: utilInput } = createInputBoxDom(
      env.dom.window.document,
    )
    utilShell.appendChild(utilBox)

    let inputBoxQueryCount = 0
    const origQuerySelector = utilShell.querySelector.bind(utilShell)
    utilShell.querySelector = ((selector: string) => {
      if (selector.includes('luckysheet-input-box') || selector.includes('luckysheet-cell-input')) {
        inputBoxQueryCount += 1
      }
      return origQuerySelector(selector)
    }) as typeof utilShell.querySelector

    syncExcelCellEditorLayout(utilShell, { fs: 13, bl: 1, it: 1, vt: 1, ht: 2 } as any, 11, {
      inner: utilInner,
      input: utilInput,
    })
    assert.equal(inputBoxQueryCount, 0, 'passing { inner, input } must avoid input-box shell.querySelector')
    assert.equal(utilInner.style.fontSize, '13pt')
    assert.equal(utilInner.style.fontWeight, 'bold')
    assert.equal(utilInner.style.fontStyle, 'italic')
    assert.equal(utilInner.style.alignItems, 'flex-start')
    assert.equal(utilInner.style.textAlign, 'right')

    // Backward-compatible 3-arg call still queries shell
    syncExcelCellEditorLayout(utilShell, { fs: 15, bl: 0, it: 0, vt: 2, ht: 0 } as any, 11)
    assert.equal(inputBoxQueryCount, 1, 'omitting elements must preserve backward-compatible shell.querySelector')
    assert.equal(utilInner.style.fontSize, '15pt')
    assert.equal(utilInner.style.alignItems, 'flex-end')
    assert.equal(utilInner.style.textAlign, 'center')

    // getActiveExcelCellEditor & isExcelCellEditorBoxActive contract
    Object.defineProperty(globalThis, 'getComputedStyle', {
      configurable: true,
      writable: true,
      value: () => ({ display: 'block', visibility: 'visible', zIndex: '50' } as CSSStyleDeclaration),
    })
    utilBox.getClientRects = (() => [{ width: 80, height: 20 }] as unknown as DOMRectList)
    assert.equal(isExcelCellEditorBoxActive(utilBox), true)
    assert.equal(getActiveExcelCellEditor(utilShell), utilInput)

    Object.defineProperty(globalThis, 'getComputedStyle', {
      configurable: true,
      writable: true,
      value: () => ({ display: 'block', visibility: 'visible', zIndex: '-1' } as CSSStyleDeclaration),
    })
    assert.equal(isExcelCellEditorBoxActive(utilBox), false)
    assert.equal(getActiveExcelCellEditor(utilShell), null)

    console.log('PASS test-excel-input-style-batching')
  } finally {
    env.cleanup()
  }
}

runTests().catch((err) => {
  console.error(err)
  process.exit(1)
})
