/**
 * Structural / unit regression tests for
 * `src/lightweight-office/utils/excel-toolbar-popup-boundary.ts`.
 *
 * Verifies:
 * (a) Pointer/click/mouse events on worksheet cells or outside the shell do not
 *     schedule requestAnimationFrame or invoke getComputedStyle.
 * (b) Hovering toolbar buttons or combo controls (with shared `:scope > .fortune-tooltip`)
 *     targets only that tooltip without scanning hidden tooltips; hovering a popup
 *     also targets nested submenus inside it.
 * (c) `fitExcelToolbarPopupToShell()` and nested popup placement strictly read layout
 *     before writing inline styles (no write-then-read forced reflow), honor
 *     `premeasuredShellRect`, and compute accurate boundary/width/translate/picker metrics.
 * (d) `fitOpenPopups()` calls `popupObserver.takeRecords()` to discard self-triggered
 *     style mutations and avoid extra follow-up frames.
 * (e) Nested border submenu open, diagonal-move close guard, immediate close on regular
 *     border commands (e.g. diagonal border), and full `detach()` listener/snapshot cleanup.
 */
import assert from 'node:assert/strict'
import {
  EXCEL_TOOLBAR_POPUP_EDGE_INSET,
  fitExcelToolbarPopupToShell,
  attachExcelToolbarPopupBoundary,
} from '../src/lightweight-office/utils/excel-toolbar-popup-boundary'

type EventListenerEntry = {
  listener: (event: unknown) => void
  capture: boolean
}

interface RectLike {
  left: number
  top: number
  width: number
  height: number
  right: number
  bottom: number
  x: number
  y: number
  toJSON: () => Record<string, number>
}

function makeRect(left: number, top: number, width: number, height: number): RectLike {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON() {
      return { left, top, width, height, right: left + width, bottom: top + height }
    },
  }
}

class FakeStyle {
  private values = new Map<string, string>()
  private onWrite?: (prop: string, value: string) => void

  constructor(onWrite?: (prop: string, value: string) => void) {
    this.onWrite = onWrite
  }

  private get(prop: string): string {
    return this.values.get(prop) ?? ''
  }

  private set(prop: string, value: string): void {
    this.onWrite?.(prop, value)
    if (value === '') {
      this.values.delete(prop)
    } else {
      this.values.set(prop, value)
    }
  }

  get display(): string { return this.get('display') }
  set display(v: string) { this.set('display', v) }

  get visibility(): string { return this.get('visibility') }
  set visibility(v: string) { this.set('visibility', v) }

  get width(): string { return this.get('width') }
  set width(v: string) { this.set('width', v) }

  get minWidth(): string { return this.get('minWidth') }
  set minWidth(v: string) { this.set('minWidth', v) }

  get maxWidth(): string { return this.get('maxWidth') }
  set maxWidth(v: string) { this.set('maxWidth', v) }

  get translate(): string { return this.get('translate') }
  set translate(v: string) { this.set('translate', v) }

  get position(): string { return this.get('position') }
  set position(v: string) { this.set('position', v) }

  get left(): string { return this.get('left') }
  set left(v: string) { this.set('left', v) }

  get top(): string { return this.get('top') }
  set top(v: string) { this.set('top', v) }

  get right(): string { return this.get('right') }
  set right(v: string) { this.set('right', v) }

  get bottom(): string { return this.get('bottom') }
  set bottom(v: string) { this.set('bottom', v) }

  get zIndex(): string { return this.get('zIndex') }
  set zIndex(v: string) { this.set('zIndex', v) }

  get cssText(): string {
    const entries: string[] = []
    for (const [k, v] of this.values) {
      entries.push(`${k}:${v}`)
    }
    return entries.join(';')
  }

  set cssText(text: string) {
    this.values.clear()
    if (!text) {
      return
    }
    for (const part of text.split(';')) {
      const idx = part.indexOf(':')
      if (idx > 0) {
        this.values.set(part.slice(0, idx), part.slice(idx + 1))
      }
    }
  }

  getPropertyValue(name: string): string {
    return this.values.get(name) ?? ''
  }

  setProperty(name: string, value: string): void {
    this.set(name, value)
  }
}

class FakeNode {
  parentElement: FakeElement | null = null
  isConnected = true
}

class FakeElement extends FakeNode {
  readonly classList: Set<string>
  readonly children: FakeElement[] = []
  readonly dataset: Record<string, string | undefined> = {}
  readonly style: FakeStyle
  rect: RectLike
  computedDisplay = 'block'
  computedVisibility = 'visible'
  computedMaxWidth = 'none'
  scrollWidthValue = 0
  visibleRects = true
  querySelectorAllCount = 0
  onRead?: (op: string) => void
  onWrite?: (prop: string, value: string) => void
  private listeners = new Map<string, EventListenerEntry[]>()

  constructor(classes: string[] = [], rect: RectLike = makeRect(0, 0, 100, 30)) {
    super()
    this.classList = new Set(classes)
    this.rect = rect
    this.style = new FakeStyle((prop, value) => {
      this.onWrite?.(prop, value)
    })
  }

  get scrollWidth(): number {
    this.onRead?.('scrollWidth')
    return this.scrollWidthValue
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentElement = this
    child.isConnected = this.isConnected
    this.children.push(child)
    return child
  }

  contains(node: unknown): boolean {
    if (node === this) {
      return true
    }
    for (const child of this.children) {
      if (child.contains(node)) {
        return true
      }
    }
    return false
  }

  matches(selector: string): boolean {
    const parts = selector.split(',').map((s) => s.trim()).filter(Boolean)
    return parts.some((part) => {
      if (part.startsWith('.')) {
        return this.classList.has(part.slice(1))
      }
      return false
    })
  }

  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this
    while (cur) {
      if (cur.matches(selector)) {
        return cur
      }
      cur = cur.parentElement
    }
    return null
  }

  querySelectorAll(selector: string): FakeElement[] {
    this.querySelectorAllCount += 1
    if (selector.startsWith(':scope > ')) {
      const childSelector = selector.slice(':scope > '.length).trim()
      return this.children.filter((c) => c.matches(childSelector))
    }
    const results: FakeElement[] = []
    const walk = (el: FakeElement) => {
      for (const child of el.children) {
        if (child.matches(selector)) {
          results.push(child)
        }
        walk(child)
      }
    }
    walk(this)
    return results
  }

  querySelector(selector: string): FakeElement | null {
    if (selector.startsWith(':scope > ')) {
      const childSelector = selector.slice(':scope > '.length).trim()
      return this.children.find((c) => c.matches(childSelector)) ?? null
    }
    const all = this.querySelectorAll(selector)
    return all[0] ?? null
  }

  getClientRects(): RectLike[] {
    if (this.style.display === 'none' || !this.visibleRects || this.computedDisplay === 'none') {
      return []
    }
    return [this.rect]
  }

  getBoundingClientRect(): RectLike {
    this.onRead?.('getBoundingClientRect')
    return this.rect
  }

  addEventListener(type: string, listener: (event: unknown) => void, capture = false): void {
    const list = this.listeners.get(type) ?? []
    list.push({ listener, capture: Boolean(capture) })
    this.listeners.set(type, list)
  }

  removeEventListener(type: string, listener: (event: unknown) => void, capture = false): void {
    const list = this.listeners.get(type)
    if (!list) {
      return
    }
    this.listeners.set(
      type,
      list.filter((entry) => entry.listener !== listener || entry.capture !== Boolean(capture)),
    )
  }

  listenerCount(type?: string): number {
    if (type) {
      return this.listeners.get(type)?.length ?? 0
    }
    let total = 0
    for (const list of this.listeners.values()) {
      total += list.length
    }
    return total
  }

  dispatchEvent(event: FakeEvent): void {
    const list = [...(this.listeners.get(event.type) ?? [])]
    for (const entry of list) {
      if (event.immediateStopped) {
        break
      }
      entry.listener(event)
    }
  }
}

class FakeEvent {
  readonly type: string
  readonly target: FakeElement | null
  readonly relatedTarget: FakeElement | null
  readonly clientX: number
  readonly clientY: number
  immediateStopped = false

  constructor(
    type: string,
    init: {
      target?: FakeElement | null
      relatedTarget?: FakeElement | null
      clientX?: number
      clientY?: number
    } = {},
  ) {
    this.type = type
    this.target = init.target ?? null
    this.relatedTarget = init.relatedTarget ?? null
    this.clientX = init.clientX ?? Number.NaN
    this.clientY = init.clientY ?? Number.NaN
  }

  stopImmediatePropagation(): void {
    this.immediateStopped = true
  }
}

// --- Install minimal DOM globals ---
let getComputedStyleCalls = 0
let rafCalls = 0
let nextRafId = 1
const rafQueue = new Map<number, () => void>()
let nextTimerId = 1
const timers = new Map<number, { fn: () => void; ms: number }>()
const windowListeners = new Map<string, EventListenerEntry[]>()

class FakeMutationObserver {
  static instances: FakeMutationObserver[] = []
  readonly callback: (records: Array<{ type: string; target: unknown; addedNodes: unknown[] }>) => void
  pendingRecords: Array<{ type: string; target: unknown; addedNodes: unknown[] }> = []
  takeRecordsCount = 0
  disconnected = false

  constructor(callback: (records: Array<{ type: string; target: unknown; addedNodes: unknown[] }>) => void) {
    this.callback = callback
    FakeMutationObserver.instances.push(this)
  }

  observe(): void {
    this.disconnected = false
  }

  disconnect(): void {
    this.disconnected = true
  }

  takeRecords(): Array<{ type: string; target: unknown; addedNodes: unknown[] }> {
    this.takeRecordsCount += 1
    const records = this.pendingRecords
    this.pendingRecords = []
    return records
  }

  emit(records: Array<{ type: string; target: unknown; addedNodes: unknown[] }>): void {
    if (!this.disconnected) {
      this.callback(records)
    }
  }
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = []
  readonly callback: () => void
  disconnected = false

  constructor(callback: () => void) {
    this.callback = callback
    FakeResizeObserver.instances.push(this)
  }

  observe(): void {
    this.disconnected = false
  }

  disconnect(): void {
    this.disconnected = true
  }
}

const fakeWindow = {
  addEventListener(type: string, listener: (event: unknown) => void, capture = false) {
    const list = windowListeners.get(type) ?? []
    list.push({ listener, capture: Boolean(capture) })
    windowListeners.set(type, list)
  },
  removeEventListener(type: string, listener: (event: unknown) => void, capture = false) {
    const list = windowListeners.get(type)
    if (!list) {
      return
    }
    windowListeners.set(
      type,
      list.filter((entry) => entry.listener !== listener || entry.capture !== Boolean(capture)),
    )
  },
  dispatchEvent(event: FakeEvent) {
    const list = [...(windowListeners.get(event.type) ?? [])]
    for (const entry of list) {
      if (event.immediateStopped) {
        break
      }
      entry.listener(event)
    }
  },
  listenerCount(type?: string): number {
    if (type) {
      return windowListeners.get(type)?.length ?? 0
    }
    let total = 0
    for (const list of windowListeners.values()) {
      total += list.length
    }
    return total
  },
  setTimeout(fn: () => void, ms: number) {
    const id = nextTimerId++
    timers.set(id, { fn, ms })
    return id
  },
  clearTimeout(id: number) {
    timers.delete(id)
  },
}

function flushRaf(): number {
  const callbacks = Array.from(rafQueue.values())
  rafQueue.clear()
  for (const cb of callbacks) {
    cb()
  }
  return callbacks.length
}

const g = globalThis as Record<string, unknown>
g.Node = FakeNode
g.Element = FakeElement
g.HTMLElement = FakeElement
g.window = fakeWindow
g.document = {
  elementFromPoint: () => null,
}
g.getComputedStyle = (el: FakeElement) => {
  getComputedStyleCalls += 1
  return {
    display: el.style.display || el.computedDisplay,
    visibility: el.style.visibility || el.computedVisibility,
    maxWidth: el.style.maxWidth || el.computedMaxWidth,
  }
}
g.requestAnimationFrame = (cb: () => void) => {
  rafCalls += 1
  const id = nextRafId++
  rafQueue.set(id, cb)
  return id
}
g.cancelAnimationFrame = (id: number) => {
  rafQueue.delete(id)
}
g.MutationObserver = FakeMutationObserver
g.ResizeObserver = FakeResizeObserver

// ---------------------------------------------------------------------------
// Test (c): Read-before-write order, premeasuredShellRect, picker width, nested popup
// ---------------------------------------------------------------------------
{
  const shell = new FakeElement(['excel-editor-shell'], makeRect(100, 50, 500, 400))
  const ops: string[] = []
  let shellRectReads = 0
  shell.onRead = () => {
    shellRectReads += 1
  }

  // Regular popup with preferredWidth (excel-picker-width.ts contract)
  const pickerPopup = new FakeElement(['fortune-toolbar-combo-popup'], makeRect(480, 90, 260, 200))
  pickerPopup.dataset.excelPopupPreferredWidth = '300'
  pickerPopup.onRead = (op) => ops.push(`R:${op}`)
  pickerPopup.onWrite = (prop) => ops.push(`W:${prop}`)
  shell.appendChild(pickerPopup)

  const premeasured = makeRect(100, 50, 500, 400)
  fitExcelToolbarPopupToShell(
    shell as unknown as HTMLElement,
    pickerPopup as unknown as HTMLElement,
    premeasured as unknown as DOMRect,
  )

  assert.equal(shellRectReads, 0, 'premeasuredShellRect must prevent redundant shell.getBoundingClientRect()')
  const firstWriteIdx = ops.findIndex((o) => o.startsWith('W:'))
  const lastReadIdx = ops.reduce((acc, o, i) => (o.startsWith('R:') ? i : acc), -1)
  assert.ok(firstWriteIdx > lastReadIdx, `All reads must precede writes; got ops=${ops.join(',')}`)
  assert.equal(pickerPopup.dataset.excelPopupBoundary, 'true')
  assert.equal(
    pickerPopup.style.getPropertyValue('--excel-popup-available-width'),
    `${500 - EXCEL_TOOLBAR_POPUP_EDGE_INSET * 2}px`,
  )
  assert.equal(pickerPopup.dataset.excelPickerContentWidth, '300')
  assert.equal(pickerPopup.style.width, '300px')
  // rightBoundary = 100 + 500 - 8 = 592; rightmostLeft = 592 - 300 = 292; naturalLeft = 480 -> shift = -188
  assert.equal(pickerPopup.style.translate, '-188px 0px')
  assert.equal(pickerPopup.dataset.excelPopupShiftX, '-188')

  // Nested border submenu: read-before-write on first escape AND steady-state second fit
  const borderOption = new FakeElement(['fortune-border-select-option'], makeRect(420, 120, 140, 28))
  const borderSubmenu = new FakeElement(['fortune-border-select-menu'], makeRect(420, 120, 180, 160))
  borderSubmenu.scrollWidthValue = 200
  const nestedOps: string[] = []
  borderSubmenu.onRead = (op) => nestedOps.push(`R:${op}`)
  borderSubmenu.onWrite = (prop) => nestedOps.push(`W:${prop}`)
  borderOption.appendChild(borderSubmenu)
  shell.appendChild(borderOption)

  fitExcelToolbarPopupToShell(
    shell as unknown as HTMLElement,
    borderSubmenu as unknown as HTMLElement,
    premeasured as unknown as DOMRect,
  )

  const nestedFirstWrite = nestedOps.findIndex((o) => o.startsWith('W:'))
  const nestedLastRead = nestedOps.reduce((acc, o, i) => (o.startsWith('R:') ? i : acc), -1)
  assert.ok(nestedFirstWrite > nestedLastRead, `Nested popup reads must precede writes; got ${nestedOps.join(',')}`)
  assert.equal(borderSubmenu.dataset.excelPopupBoundary, 'true')
  assert.equal(borderSubmenu.dataset.excelPopupEscapedClip, 'true')
  assert.equal(borderSubmenu.dataset.excelPopupAnchorSide, 'left')
  assert.equal(borderSubmenu.style.position, 'fixed')
  assert.equal(borderSubmenu.style.width, '200px')
  // naturalLeft = trigger.left (420) - popupWidth (200) = 220
  assert.equal(borderSubmenu.style.left, '220px')
  assert.equal(borderSubmenu.style.top, '120px')
  assert.equal(borderSubmenu.style.zIndex, '10001')

  // Second fit when already escaped (simulating containing block offset of +10px)
  borderSubmenu.rect = makeRect(230, 125, 200, 160)
  fitExcelToolbarPopupToShell(
    shell as unknown as HTMLElement,
    borderSubmenu as unknown as HTMLElement,
    premeasured as unknown as DOMRect,
  )
  // currentLeft(220) + targetLeft(220) - popupRect.left(230) = 210
  assert.equal(borderSubmenu.style.left, '210px')
  assert.equal(borderSubmenu.style.top, '115px')
}

// ---------------------------------------------------------------------------
// Test (a), (b), (d), (e): Scoped events, targeted tooltips, observer takeRecords,
// border submenu interaction, and detach cleanup
// ---------------------------------------------------------------------------
{
  const shell = new FakeElement(['excel-editor-shell'], makeRect(0, 0, 800, 600))
  const cellCanvas = new FakeElement(['fortune-sheet-canvas'], makeRect(0, 60, 800, 500))
  const outsideSidebar = new FakeElement(['agent-sidebar'], makeRect(800, 0, 300, 600))
  shell.appendChild(cellCanvas)

  const toolbar = new FakeElement(['fortune-toolbar'], makeRect(0, 0, 800, 40))
  shell.appendChild(toolbar)

  // 20 hidden tooltips on toolbar buttons
  const hiddenTooltips: FakeElement[] = []
  for (let i = 0; i < 20; i++) {
    const btn = new FakeElement(['fortune-toolbar-button'], makeRect(i * 30, 4, 28, 28))
    const tip = new FakeElement(['fortune-tooltip'], makeRect(i * 30, 36, 90, 24))
    tip.computedDisplay = 'none'
    tip.visibleRects = false
    btn.appendChild(tip)
    toolbar.appendChild(btn)
    hiddenTooltips.push(tip)
  }

  // Combo control with shared :scope > .fortune-tooltip
  const combo = new FakeElement(['fortune-toolbar-combo'], makeRect(700, 4, 48, 28))
  const comboBtn = new FakeElement(['fortune-toolbar-combo-button'], makeRect(700, 4, 32, 28))
  const comboArrow = new FakeElement(['fortune-toolbar-combo-arrow'], makeRect(732, 4, 16, 28))
  const sharedTooltip = new FakeElement(['fortune-tooltip'], makeRect(740, 36, 120, 24))
  sharedTooltip.computedDisplay = 'none'
  sharedTooltip.visibleRects = false
  combo.appendChild(comboBtn)
  combo.appendChild(comboArrow)
  combo.appendChild(sharedTooltip)
  toolbar.appendChild(combo)

  // Combo popup with nested submenu + border submenu options + regular diagonal border command
  const comboPopup = new FakeElement(['fortune-toolbar-combo-popup'], makeRect(600, 40, 160, 200))
  comboPopup.style.display = 'none'
  const nestedHoverMenu = new FakeElement(['toolbar-item-sub-menu'], makeRect(760, 80, 140, 100))
  nestedHoverMenu.style.display = 'none'
  const colorRow = new FakeElement(['fortune-border-select-option'], makeRect(600, 160, 160, 28))
  const colorRowLabel = new FakeElement(['fortune-toolbar-menu-line'], makeRect(605, 162, 120, 24))
  const colorSubmenu = new FakeElement(['fortune-border-select-menu'], makeRect(600, 160, 180, 150))
  colorSubmenu.scrollWidthValue = 180
  colorSubmenu.style.display = 'none'
  colorRow.appendChild(colorRowLabel)
  colorRow.appendChild(colorSubmenu)

  const styleRow = new FakeElement(['fortune-border-select-option'], makeRect(600, 188, 160, 28))
  const styleSubmenu = new FakeElement(['fortune-border-select-menu'], makeRect(600, 188, 180, 150))
  styleSubmenu.scrollWidthValue = 180
  styleSubmenu.style.display = 'none'
  styleRow.appendChild(styleSubmenu)

  const diagonalRow = new FakeElement(['fortune-toolbar-select-option'], makeRect(600, 130, 160, 28))
  comboPopup.appendChild(nestedHoverMenu)
  comboPopup.appendChild(diagonalRow)
  comboPopup.appendChild(colorRow)
  comboPopup.appendChild(styleRow)
  shell.appendChild(comboPopup)

  const csBeforeAttach = getComputedStyleCalls
  const detach = attachExcelToolbarPopupBoundary(shell as unknown as HTMLElement)
  // Drain initial mount full-scan frame
  assert.equal(flushRaf(), 1)
  assert.equal(
    getComputedStyleCalls,
    csBeforeAttach,
    'Hidden tooltips must be short-circuited without calling getComputedStyle during initial scan',
  )

  // Verify window does NOT have mouseover/mouseout listeners
  assert.equal(fakeWindow.listenerCount('mouseover'), 0, 'mouseover must be scoped to shell, not window')
  assert.equal(fakeWindow.listenerCount('mouseout'), 0, 'mouseout must be scoped to shell, not window')
  assert.equal(fakeWindow.listenerCount('resize'), 1, 'window resize listener must be attached')

  // (a) Events on spreadsheet cells and outside shell must not schedule rAF or getComputedStyle
  const rafBeforeIdle = rafCalls
  const csBeforeIdle = getComputedStyleCalls
  shell.dispatchEvent(new FakeEvent('pointerover', { target: cellCanvas }))
  shell.dispatchEvent(new FakeEvent('click', { target: cellCanvas }))
  shell.dispatchEvent(new FakeEvent('mouseover', { target: cellCanvas }))
  shell.dispatchEvent(new FakeEvent('mouseout', { target: cellCanvas }))
  shell.dispatchEvent(new FakeEvent('pointerover', { target: outsideSidebar }))
  shell.dispatchEvent(new FakeEvent('click', { target: outsideSidebar }))

  assert.equal(rafCalls, rafBeforeIdle, 'Cell/outside events must not schedule requestAnimationFrame')
  assert.equal(getComputedStyleCalls, csBeforeIdle, 'Cell/outside events must not call getComputedStyle')

  // (b) Hovering combo button targets only shared :scope > .fortune-tooltip without full-shell querySelectorAll
  sharedTooltip.computedDisplay = 'block'
  sharedTooltip.visibleRects = true
  const qsaBeforeHover = shell.querySelectorAllCount
  shell.dispatchEvent(new FakeEvent('pointerover', { target: comboBtn }))
  assert.equal(rafQueue.size, 1)
  flushRaf()
  assert.equal(
    shell.querySelectorAllCount,
    qsaBeforeHover,
    'Targeted tooltip hover must not run full-shell querySelectorAll',
  )
  assert.equal(sharedTooltip.dataset.excelPopupBoundary, 'true')
  assert.equal(sharedTooltip.style.translate, '-68px 0px')
  assert.equal(hiddenTooltips[0].dataset.excelPopupBoundary, undefined)

  // (d) fitOpenPopups() must call popupObserver.takeRecords() to discard self-triggered writes
  const observer = FakeMutationObserver.instances[FakeMutationObserver.instances.length - 1]
  observer.pendingRecords.push({
    type: 'attributes',
    target: sharedTooltip,
    addedNodes: [],
  })
  const takeBefore = observer.takeRecordsCount
  shell.dispatchEvent(new FakeEvent('pointerover', { target: comboArrow }))
  flushRaf()
  assert.equal(observer.takeRecordsCount, takeBefore + 1, 'fitOpenPopups must invoke takeRecords()')
  assert.equal(observer.pendingRecords.length, 0, 'Self-triggered mutation records must be drained')
  assert.equal(rafQueue.size, 0, 'No follow-up self-triggered frame should be scheduled')

  // Hovering a popup also schedules nested submenus inside it (pure CSS :hover support)
  comboPopup.style.display = 'block'
  nestedHoverMenu.style.display = 'block'
  shell.dispatchEvent(new FakeEvent('pointerover', { target: comboPopup }))
  flushRaf()
  assert.equal(comboPopup.dataset.excelPopupBoundary, 'true')
  assert.equal(nestedHoverMenu.dataset.excelPopupBoundary, 'true')
  assert.equal(nestedHoverMenu.dataset.excelPopupEscapedClip, 'true')
  nestedHoverMenu.style.display = 'none'

  // (e) Border submenu open, diagonal-move guard, regular border command close
  shell.dispatchEvent(new FakeEvent('click', { target: colorRowLabel, clientX: 650, clientY: 174 }))
  assert.equal(colorSubmenu.style.display, 'block', 'Clicking border color row must open submenu')
  flushRaf()
  assert.equal(colorSubmenu.dataset.excelPopupBoundary, 'true')
  // Update submenu rect to reflect placed position to the left of colorRow (420..600, 160..310)
  colorSubmenu.rect = makeRect(420, 160, 180, 150)

  // Diagonal movement toward active left-anchored submenu across styleRow must be guarded
  const diagEvent = new FakeEvent('mouseover', { target: styleRow, clientX: 610, clientY: 195 })
  shell.dispatchEvent(diagEvent)
  assert.equal(diagEvent.immediateStopped, true, 'Diagonal move toward active submenu must stop sibling switch')
  assert.equal(colorSubmenu.style.display, 'block', 'Active border submenu must stay open during diagonal move')
  assert.equal(styleSubmenu.style.display, 'none', 'Sibling border submenu must remain closed')

  // Hovering regular border command ("边框斜线") when NOT moving toward submenu closes submenu immediately
  const regularHover = new FakeEvent('mouseover', { target: diagonalRow, clientX: 660, clientY: 140 })
  shell.dispatchEvent(regularHover)
  assert.equal(colorSubmenu.style.display, 'none', 'Hovering regular border command must close border submenu')

  // Detach must clean up all listeners, observers, and restore touched popup snapshots
  detach()
  assert.equal(shell.listenerCount(), 0, 'All shell listeners must be removed on detach')
  assert.equal(fakeWindow.listenerCount(), 0, 'All window listeners (including resize) must be removed on detach')
  assert.equal(observer.disconnected, true, 'MutationObserver must be disconnected on detach')
  assert.equal(
    FakeResizeObserver.instances[FakeResizeObserver.instances.length - 1].disconnected,
    true,
    'ResizeObserver must be disconnected on detach',
  )
  assert.equal(sharedTooltip.dataset.excelPopupBoundary, undefined, 'Touched popup dataset must be restored')
  assert.equal(sharedTooltip.style.translate, '', 'Touched popup inline style must be restored')
}
