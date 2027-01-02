import assert from 'node:assert/strict'
import {
  attachExcelToolbarPopupBoundary,
  EXCEL_TOOLBAR_POPUP_EDGE_INSET,
  fitExcelToolbarPopupToShell,
} from '../src/lightweight-office/utils/excel-toolbar-popup-boundary'

type EventListenerEntry = {
  type: string
  listener: (event: unknown) => void
  capture: boolean
}

type ReadWriteOp = { kind: 'read' | 'write'; detail: string }

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON() {
      return { x: left, y: top, left, top, right: left + width, bottom: top + height, width, height }
    },
  } as DOMRect
}

function matchesSingleSelector(el: StubElement, rawSelector: string): boolean {
  const selector = rawSelector.trim()
  if (!selector) return false
  if (selector.startsWith(':scope > ')) {
    const inner = selector.slice(':scope > '.length).trim()
    return matchesSelectorList(el, inner)
  }
  const classParts = selector.match(/\.[a-zA-Z0-9_-]+/g)
  if (!classParts || classParts.length === 0) return false
  return classParts.every((cls) => el.classList.has(cls.slice(1)))
}

function matchesSelectorList(el: StubElement, selectorList: string): boolean {
  return selectorList.split(',').some((part) => matchesSingleSelector(el, part))
}

class StubStyle {
  private values = new Map<string, string>()
  private customProps = new Map<string, string>()
  private onWrite?: (prop: string, val: string) => void

  constructor(onWrite?: (prop: string, val: string) => void) {
    this.onWrite = onWrite
  }

  private getProp(name: string): string {
    return this.values.get(name) ?? ''
  }

  private setProp(name: string, value: string) {
    this.values.set(name, value)
    this.onWrite?.(`style.${name}`, value)
  }

  get display() { return this.getProp('display') }
  set display(v: string) { this.setProp('display', v) }

  get visibility() { return this.getProp('visibility') }
  set visibility(v: string) { this.setProp('visibility', v) }

  get maxWidth() { return this.getProp('maxWidth') }
  set maxWidth(v: string) { this.setProp('maxWidth', v) }

  get minWidth() { return this.getProp('minWidth') }
  set minWidth(v: string) { this.setProp('minWidth', v) }

  get width() { return this.getProp('width') }
  set width(v: string) { this.setProp('width', v) }

  get translate() { return this.getProp('translate') }
  set translate(v: string) { this.setProp('translate', v) }

  get position() { return this.getProp('position') }
  set position(v: string) { this.setProp('position', v) }

  get right() { return this.getProp('right') }
  set right(v: string) { this.setProp('right', v) }

  get bottom() { return this.getProp('bottom') }
  set bottom(v: string) { this.setProp('bottom', v) }

  get left() { return this.getProp('left') }
  set left(v: string) { this.setProp('left', v) }

  get top() { return this.getProp('top') }
  set top(v: string) { this.setProp('top', v) }

  get zIndex() { return this.getProp('zIndex') }
  set zIndex(v: string) { this.setProp('zIndex', v) }

  getPropertyValue(name: string): string {
    return this.customProps.get(name) ?? ''
  }

  setProperty(name: string, value: string): void {
    this.customProps.set(name, value)
    this.onWrite?.(`style.setProperty(${name})`, value)
  }

  get cssText(): string {
    const entries: string[] = []
    for (const [k, v] of this.values) {
      if (v !== '') entries.push(`${k}:${v}`)
    }
    for (const [k, v] of this.customProps) {
      if (v !== '') entries.push(`${k}:${v}`)
    }
    return entries.join(';')
  }

  set cssText(text: string) {
    this.values.clear()
    this.customProps.clear()
    if (!text) return
    for (const pair of text.split(';')) {
      const idx = pair.indexOf(':')
      if (idx === -1) continue
      const k = pair.slice(0, idx).trim()
      const v = pair.slice(idx + 1).trim()
      if (k.startsWith('--')) this.customProps.set(k, v)
      else this.values.set(k, v)
    }
  }
}

class StubNode {}

class StubElement extends StubNode {
  classList = new Set<string>()
  parentElement: StubElement | null = null
  children: StubElement[] = []
  isConnected = true
  dataset: Record<string, string | undefined>
  style: StubStyle
  listeners: EventListenerEntry[] = []
  rect: DOMRect = makeRect(0, 0, 100, 30)
  clientRectsCount = 1
  private _scrollWidth = 100
  computedStyle = { display: 'block', visibility: 'visible', maxWidth: 'none' }
  private opLog?: ReadWriteOp[]
  private onQuery?: (selector: string) => void

  constructor(
    classes: string[] = [],
    options: {
      rect?: DOMRect
      clientRectsCount?: number
      scrollWidth?: number
      computedStyle?: { display?: string; visibility?: string; maxWidth?: string }
      opLog?: ReadWriteOp[]
      onQuery?: (selector: string) => void
    } = {},
  ) {
    super()
    for (const cls of classes) this.classList.add(cls)
    if (options.rect) this.rect = options.rect
    if (options.clientRectsCount !== undefined) this.clientRectsCount = options.clientRectsCount
    if (options.scrollWidth !== undefined) this._scrollWidth = options.scrollWidth
    else this._scrollWidth = this.rect.width
    if (options.computedStyle) {
      this.computedStyle = {
        display: options.computedStyle.display ?? 'block',
        visibility: options.computedStyle.visibility ?? 'visible',
        maxWidth: options.computedStyle.maxWidth ?? 'none',
      }
    }
    this.opLog = options.opLog
    this.onQuery = options.onQuery

    this.style = new StubStyle((prop, val) => {
      this.opLog?.push({ kind: 'write', detail: `${prop}=${val}` })
    })

    const rawDataset: Record<string, string | undefined> = {}
    this.dataset = new Proxy(rawDataset, {
      set: (target, prop, value) => {
        target[String(prop)] = value
        this.opLog?.push({ kind: 'write', detail: `dataset.${String(prop)}=${String(value)}` })
        return true
      },
      deleteProperty: (target, prop) => {
        delete target[String(prop)]
        return true
      },
    })
  }

  get scrollWidth(): number {
    this.opLog?.push({ kind: 'read', detail: 'scrollWidth' })
    return this._scrollWidth
  }

  set scrollWidth(v: number) {
    this._scrollWidth = v
  }

  append(...nodes: StubElement[]): void {
    for (const node of nodes) {
      node.parentElement = this
      this.children.push(node)
    }
  }

  contains(node: unknown): boolean {
    if (node === this) return true
    if (!(node instanceof StubElement)) return false
    let cur: StubElement | null = node
    while (cur) {
      if (cur === this) return true
      cur = cur.parentElement
    }
    return false
  }

  matches(selector: string): boolean {
    return matchesSelectorList(this, selector)
  }

  closest(selector: string): StubElement | null {
    let cur: StubElement | null = this
    while (cur) {
      if (cur.matches(selector)) return cur
      cur = cur.parentElement
    }
    return null
  }

  querySelector(selector: string): StubElement | null {
    this.onQuery?.(selector)
    if (selector.trim().startsWith(':scope > ')) {
      const inner = selector.trim().slice(':scope > '.length).trim()
      return this.children.find((child) => matchesSelectorList(child, inner)) ?? null
    }
    const stack = [...this.children]
    while (stack.length > 0) {
      const next = stack.shift()!
      if (matchesSelectorList(next, selector)) return next
      stack.unshift(...next.children)
    }
    return null
  }

  querySelectorAll(selector: string): StubElement[] {
    this.onQuery?.(selector)
    if (selector.trim().startsWith(':scope > ')) {
      const inner = selector.trim().slice(':scope > '.length).trim()
      return this.children.filter((child) => matchesSelectorList(child, inner))
    }
    const out: StubElement[] = []
    const walk = (el: StubElement) => {
      for (const child of el.children) {
        if (matchesSelectorList(child, selector)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }

  getBoundingClientRect(): DOMRect {
    this.opLog?.push({ kind: 'read', detail: 'getBoundingClientRect' })
    return this.rect
  }

  getClientRects(): { length: number } {
    this.opLog?.push({ kind: 'read', detail: 'getClientRects' })
    return { length: this.clientRectsCount }
  }

  addEventListener(type: string, listener: (event: unknown) => void, capture = false): void {
    this.listeners.push({ type, listener, capture: Boolean(capture) })
  }

  removeEventListener(type: string, listener: (event: unknown) => void, capture = false): void {
    this.listeners = this.listeners.filter(
      (entry) => !(
        entry.type === type
        && entry.listener === listener
        && entry.capture === Boolean(capture)
      ),
    )
  }

  dispatchEvent(event: {
    type: string
    target?: StubElement
    relatedTarget?: StubElement | null
    clientX?: number
    clientY?: number
    stopImmediatePropagation?: () => void
  }): void {
    const evt = {
      ...event,
      target: event.target ?? this,
      stopImmediatePropagation: event.stopImmediatePropagation ?? (() => {}),
    }
    for (const entry of [...this.listeners]) {
      if (entry.type === evt.type) {
        entry.listener(evt)
      }
    }
  }
}

class StubHTMLElement extends StubElement {}

function setupEnvironment() {
  let rafId = 0
  let rafCallCount = 0
  const rafQueue = new Map<number, FrameRequestCallback>()
  let gcsCallCount = 0
  let qsaCallCount = 0
  let takeRecordsCallCount = 0
  let timeoutId = 0
  const timers = new Map<number, { fn: () => void; delay: number }>()

  const mutationObservers: Array<{
    cb: (records: MutationRecord[]) => void
    disconnected: boolean
    pendingRecords: MutationRecord[]
  }> = []
  const resizeObservers: Array<{
    cb: () => void
    disconnected: boolean
  }> = []

  const windowListeners: EventListenerEntry[] = []
  let elementFromPointResult: StubElement | null = null

  const stubWindow = {
    addEventListener(type: string, listener: (event: unknown) => void, capture = false) {
      windowListeners.push({ type, listener, capture: Boolean(capture) })
    },
    removeEventListener(type: string, listener: (event: unknown) => void, capture = false) {
      const idx = windowListeners.findIndex(
        (entry) => entry.type === type && entry.listener === listener && entry.capture === Boolean(capture),
      )
      if (idx >= 0) windowListeners.splice(idx, 1)
    },
    dispatchEvent(event: { type: string; target?: unknown; clientX?: number; clientY?: number }) {
      for (const entry of [...windowListeners]) {
        if (entry.type === event.type) entry.listener(event)
      }
    },
    setTimeout(fn: () => void, delay: number) {
      timeoutId += 1
      timers.set(timeoutId, { fn, delay })
      return timeoutId
    },
    clearTimeout(id: number) {
      timers.delete(id)
    },
  }

  class StubMutationObserver {
    private state: {
      cb: (records: MutationRecord[]) => void
      disconnected: boolean
      pendingRecords: MutationRecord[]
    }

    constructor(cb: (records: MutationRecord[]) => void) {
      this.state = { cb, disconnected: false, pendingRecords: [] }
      mutationObservers.push(this.state)
    }

    observe() {}

    disconnect() {
      this.state.disconnected = true
    }

    takeRecords(): MutationRecord[] {
      takeRecordsCallCount += 1
      const copy = [...this.state.pendingRecords]
      this.state.pendingRecords.length = 0
      return copy
    }
  }

  class StubResizeObserver {
    private state: { cb: () => void; disconnected: boolean }
    constructor(cb: () => void) {
      this.state = { cb, disconnected: false }
      resizeObservers.push(this.state)
    }
    observe() {}
    disconnect() {
      this.state.disconnected = true
    }
  }

  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
  }

  Object.assign(globalThis, {
    window: stubWindow,
    document: {
      elementFromPoint: () => elementFromPointResult,
    },
    Node: StubNode,
    Element: StubElement,
    HTMLElement: StubHTMLElement,
    getComputedStyle: (el: StubElement) => {
      gcsCallCount += 1
      return el.computedStyle
    },
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      rafCallCount += 1
      rafId += 1
      rafQueue.set(rafId, cb)
      return rafId
    },
    cancelAnimationFrame: (id: number) => {
      rafQueue.delete(id)
    },
    MutationObserver: StubMutationObserver,
    ResizeObserver: StubResizeObserver,
  })

  const flushRaf = () => {
    const entries = [...rafQueue.entries()]
    rafQueue.clear()
    for (const [, cb] of entries) {
      cb(16)
    }
  }

  const flushTimers = () => {
    const entries = [...timers.entries()]
    timers.clear()
    for (const [, { fn }] of entries) {
      fn()
    }
  }

  const resetCounters = () => {
    rafCallCount = 0
    gcsCallCount = 0
    qsaCallCount = 0
    takeRecordsCallCount = 0
  }

  const restore = () => {
    Object.assign(globalThis, prevGlobals)
  }

  return {
    stubWindow,
    windowListeners,
    mutationObservers,
    resizeObservers,
    timers,
    flushRaf,
    flushTimers,
    resetCounters,
    restore,
    setElementFromPoint(el: StubElement | null) {
      elementFromPointResult = el
    },
    onQuery() {
      qsaCallCount += 1
    },
    get counts() {
      return {
        raf: rafCallCount,
        pendingRaf: rafQueue.size,
        gcs: gcsCallCount,
        qsa: qsaCallCount,
        takeRecords: takeRecordsCallCount,
      }
    },
  }
}

let passed = 0
function test(name: string, fn: () => void) {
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

test('(a) worksheet cell & outside-shell pointer/mouse/click events do not trigger rAF or getComputedStyle', () => {
  const env = setupEnvironment()
  try {
    const shell = new StubHTMLElement(['excel-editor-shell'], {
      rect: makeRect(0, 0, 1000, 700),
      onQuery: env.onQuery,
    })
    const toolbar = new StubHTMLElement(['fortune-toolbar'])
    // Mount 30 hidden tooltips like syncExcelToolbarTooltipNode does
    for (let i = 0; i < 30; i += 1) {
      const btn = new StubHTMLElement(['fortune-toolbar-button'])
      const tip = new StubHTMLElement(['fortune-tooltip'], {
        clientRectsCount: 0,
        computedStyle: { display: 'none' },
      })
      tip.style.display = 'none'
      btn.append(tip)
      toolbar.append(btn)
    }
    const cell = new StubHTMLElement(['fortune-sheet-cell'])
    const outsideSidebar = new StubHTMLElement(['agent-sidebar'])
    shell.append(toolbar, cell)

    const detach = attachExcelToolbarPopupBoundary(shell as unknown as HTMLElement)
    // Initial full scan flushes once, and all 30 hidden tooltips short-circuit without getComputedStyle.
    env.flushRaf()
    assert.equal(env.counts.gcs, 0, 'hidden tooltips must not call getComputedStyle on initial scan')

    // mouseover/mouseout are scoped to shell, not global window.
    assert.equal(
      env.windowListeners.filter((l) => l.type === 'mouseover' || l.type === 'mouseout').length,
      0,
      'window must not bind global mouseover/mouseout listeners',
    )

    env.resetCounters()
    for (let i = 0; i < 20; i += 1) {
      shell.dispatchEvent({ type: 'pointerover', target: cell })
      shell.dispatchEvent({ type: 'click', target: cell })
      shell.dispatchEvent({ type: 'mouseover', target: cell })
      shell.dispatchEvent({ type: 'mouseout', target: cell })
      env.stubWindow.dispatchEvent({ type: 'mouseover', target: outsideSidebar })
      env.stubWindow.dispatchEvent({ type: 'mouseout', target: outsideSidebar })
    }

    assert.equal(env.counts.raf, 0, 'non-toolbar interactions must not schedule rAF')
    assert.equal(env.counts.gcs, 0, 'non-toolbar interactions must not call getComputedStyle')
    assert.equal(env.counts.qsa, 0, 'non-toolbar interactions must not querySelectorAll')

    detach()
  } finally {
    env.restore()
  }
})

test('(b) hovering toolbar button / combo targets only its :scope > .fortune-tooltip without scanning sibling hidden tooltips', () => {
  const env = setupEnvironment()
  try {
    const shell = new StubHTMLElement(['excel-editor-shell'], {
      rect: makeRect(0, 0, 500, 400),
      onQuery: env.onQuery,
    })
    const toolbar = new StubHTMLElement(['fortune-toolbar'])

    // Add 25 hidden sibling tooltips
    const siblingTooltips: StubHTMLElement[] = []
    for (let i = 0; i < 25; i += 1) {
      const btn = new StubHTMLElement(['fortune-toolbar-button'])
      const tip = new StubHTMLElement(['fortune-tooltip'], {
        clientRectsCount: 0,
        computedStyle: { display: 'none' },
      })
      btn.append(tip)
      toolbar.append(btn)
      siblingTooltips.push(tip)
    }

    // Shared combo tooltip structure: .fortune-toolbar-combo > (.fortune-toolbar-combo-button, .fortune-toolbar-combo-arrow, .fortune-tooltip)
    const borderCombo = new StubHTMLElement(['fortune-toolbar-combo'])
    const borderBtn = new StubHTMLElement(['fortune-toolbar-combo-button'])
    const borderArrow = new StubHTMLElement(['fortune-toolbar-combo-arrow'])
    const sharedTooltip = new StubHTMLElement(['fortune-tooltip'], {
      rect: makeRect(460, 40, 120, 28),
      clientRectsCount: 0,
      computedStyle: { display: 'none', visibility: 'visible', maxWidth: 'none' },
    })
    sharedTooltip.style.display = 'none'
    borderCombo.append(borderBtn, borderArrow, sharedTooltip)
    toolbar.append(borderCombo)

    // Popup with a pure CSS :hover nested submenu
    const comboPopup = new StubHTMLElement(['fortune-toolbar-combo-popup'], {
      rect: makeRect(300, 60, 180, 200),
      clientRectsCount: 1,
      computedStyle: { display: 'block', visibility: 'visible', maxWidth: 'none' },
    })
    const menuItem = new StubHTMLElement(['fortune-toolbar-select-option'], {
      rect: makeRect(300, 100, 180, 28),
    })
    const nestedSubmenu = new StubHTMLElement(['toolbar-item-sub-menu'], {
      rect: makeRect(480, 100, 150, 120),
      scrollWidth: 150,
      clientRectsCount: 1,
      computedStyle: { display: 'block', visibility: 'visible', maxWidth: 'none' },
    })
    menuItem.append(nestedSubmenu)
    comboPopup.append(menuItem)
    shell.append(toolbar, comboPopup)

    const detach = attachExcelToolbarPopupBoundary(shell as unknown as HTMLElement)
    env.flushRaf()
    assert.equal(sharedTooltip.dataset.excelPopupBoundary, undefined)
    env.resetCounters()

    // Reveal sharedTooltip on hover inside .fortune-toolbar-combo-arrow
    sharedTooltip.style.display = ''
    sharedTooltip.clientRectsCount = 1
    sharedTooltip.computedStyle.display = 'block'
    shell.dispatchEvent({ type: 'pointerover', target: borderArrow })
    assert.equal(env.counts.raf, 1)
    env.flushRaf()
    assert.equal(env.counts.qsa, 0, 'targeted tooltip fit must not full-scan shell via querySelectorAll')
    assert.equal(sharedTooltip.dataset.excelPopupBoundary, 'true')
    assert.equal(sharedTooltip.style.translate, '-88px 0px')
    // Only sharedTooltip was checked for visibility + initial naturalMaxWidth (2 gcs calls; 0 for 25 hidden siblings)
    assert.equal(env.counts.gcs, 2)
    for (const sibling of siblingTooltips) {
      assert.equal(sibling.dataset.excelPopupBoundary, undefined)
    }

    // Hovering inside comboPopup schedules both comboPopup and its nested submenu without scanning shell
    env.resetCounters()
    nestedSubmenu.dataset.excelPopupBoundary = undefined
    shell.dispatchEvent({ type: 'pointerover', target: menuItem })
    env.flushRaf()
    assert.equal(env.counts.qsa, 0, 'popup pointerover must not full-scan shell')
    assert.equal(nestedSubmenu.dataset.excelPopupBoundary, 'true')
    assert.equal(nestedSubmenu.style.position, 'fixed')

    detach()
  } finally {
    env.restore()
  }
})

test('(c) fitExcelToolbarPopupToShell and placeNestedPopup perform read-before-write and compute accurate geometry', () => {
  assert.equal(EXCEL_TOOLBAR_POPUP_EDGE_INSET, 8)
  const env = setupEnvironment()
  try {
    const shellOpLog: ReadWriteOp[] = []
    const shell = new StubHTMLElement(['excel-editor-shell'], {
      rect: makeRect(100, 50, 400, 300),
      opLog: shellOpLog,
    })

    // 1. Standard popup with excelPopupPreferredWidth (excel-picker-width contract)
    const pickerOpLog: ReadWriteOp[] = []
    const pickerPopup = new StubHTMLElement(['fortune-toolbar-combo-popup'], {
      rect: makeRect(420, 80, 320, 200),
      clientRectsCount: 1,
      computedStyle: { display: 'block', visibility: 'visible', maxWidth: 'none' },
      opLog: pickerOpLog,
    })
    pickerPopup.dataset.excelPopupPreferredWidth = '320'
    shell.append(pickerPopup)

    pickerOpLog.length = 0
    shellOpLog.length = 0
    const premeasured = shell.rect
    fitExcelToolbarPopupToShell(
      shell as unknown as HTMLElement,
      pickerPopup as unknown as HTMLElement,
      premeasured,
    )

    // Premeasured shellRect avoids calling shell.getBoundingClientRect()
    assert.equal(shellOpLog.length, 0, 'premeasuredShellRect must avoid shell.getBoundingClientRect()')

    // Verify strict read-before-write order (no read after any write)
    const firstWriteIdx = pickerOpLog.findIndex((op) => op.kind === 'write')
    assert.ok(firstWriteIdx > 0, 'must perform reads before writes')
    const readsAfterWrite = pickerOpLog.slice(firstWriteIdx).filter((op) => op.kind === 'read')
    assert.deepEqual(readsAfterWrite, [], 'must not read layout properties after writing styles')

    // Verify geometry values:
    // availableWidth = floor(400 - 16) = 384; width = min(320, 384) = 320
    // rightBoundary = 100 + 400 - 8 = 492; rightmostLeft = 492 - 320 = 172
    // naturalLeft = 420; desiredLeft = 172; nextShift = 172 - 420 = -248
    assert.equal(pickerPopup.dataset.excelPopupBoundary, 'true')
    assert.equal(pickerPopup.style.getPropertyValue('--excel-popup-available-width'), '384px')
    assert.equal(pickerPopup.style.width, '320px')
    assert.equal(pickerPopup.style.maxWidth, '320px')
    assert.equal(pickerPopup.style.minWidth, '320px')
    assert.equal(pickerPopup.dataset.excelPickerContentWidth, '320')
    assert.equal(pickerPopup.style.translate, '-248px 0px')
    assert.equal(pickerPopup.dataset.excelPopupShiftX, '-248')

    // 2. Nested border submenu: first escape uses viewport targetLeft/targetTop, steady state uses offset delta
    const nestedOpLog: ReadWriteOp[] = []
    const borderOption = new StubHTMLElement(['fortune-border-select-option'], {
      rect: makeRect(350, 120, 120, 28),
    })
    const borderSubmenu = new StubHTMLElement(['fortune-border-select-menu'], {
      rect: makeRect(200, 120, 180, 150),
      scrollWidth: 200,
      clientRectsCount: 1,
      computedStyle: { display: 'block', visibility: 'visible', maxWidth: 'none' },
      opLog: nestedOpLog,
    })
    borderOption.append(borderSubmenu)
    shell.append(borderOption)

    nestedOpLog.length = 0
    fitExcelToolbarPopupToShell(
      shell as unknown as HTMLElement,
      borderSubmenu as unknown as HTMLElement,
      premeasured,
    )

    const nestedFirstWrite = nestedOpLog.findIndex((op) => op.kind === 'write')
    assert.ok(nestedFirstWrite > 0, 'placeNestedPopup must read before write')
    const nestedReadsAfterWrite = nestedOpLog.slice(nestedFirstWrite).filter((op) => op.kind === 'read')
    assert.deepEqual(nestedReadsAfterWrite, [], 'placeNestedPopup must not read after write')

    // popupWidth = min(max(180, 200), 384) = 200
    // border submenu anchors left: naturalLeft = 350 - 200 = 150, within [108, 292] -> targetLeft = 150
    // naturalTop = 120 + 0 = 120, within [58, 192] -> targetTop = 120
    assert.equal(borderSubmenu.dataset.excelPopupBoundary, 'true')
    assert.equal(borderSubmenu.dataset.excelPopupEscapedClip, 'true')
    assert.equal(borderSubmenu.style.getPropertyValue('--excel-popup-available-width'), '384px')
    assert.equal(borderSubmenu.style.position, 'fixed')
    assert.equal(borderSubmenu.style.width, '200px')
    assert.equal(borderSubmenu.style.left, '150px')
    assert.equal(borderSubmenu.style.top, '120px')
    assert.equal(borderSubmenu.style.zIndex, '10001')

    // Steady-state refit (alreadyEscaped === true) preserves containing-block offset correction
    borderSubmenu.rect = makeRect(160, 130, 200, 150) // shifted +10px by hypothetical containing block
    nestedOpLog.length = 0
    fitExcelToolbarPopupToShell(
      shell as unknown as HTMLElement,
      borderSubmenu as unknown as HTMLElement,
      premeasured,
    )
    // currentLeft(150) + targetLeft(150) - popupRect.left(160) = 140
    assert.equal(borderSubmenu.style.left, '140px')
    assert.equal(borderSubmenu.style.top, '110px')
  } finally {
    env.restore()
  }
})

test('(d) fitOpenPopups discards self-triggered MutationObserver records via takeRecords() and handles incremental mutations', () => {
  const env = setupEnvironment()
  try {
    const shell = new StubHTMLElement(['excel-editor-shell'], {
      rect: makeRect(0, 0, 500, 400),
      onQuery: env.onQuery,
    })
    const toolbar = new StubHTMLElement(['fortune-toolbar'])
    const popup = new StubHTMLElement(['fortune-toolbar-combo-popup'], {
      rect: makeRect(420, 40, 120, 100),
      clientRectsCount: 1,
      computedStyle: { display: 'block', visibility: 'visible', maxWidth: 'none' },
    })
    const unrelatedCell = new StubHTMLElement(['fortune-sheet-cell'])
    shell.append(toolbar, popup, unrelatedCell)

    const detach = attachExcelToolbarPopupBoundary(shell as unknown as HTMLElement)
    assert.equal(env.mutationObservers.length, 1)
    const observer = env.mutationObservers[0]

    env.flushRaf()
    assert.equal(env.counts.takeRecords, 1, 'fitOpenPopups must call popupObserver.takeRecords() after mutating styles')
    assert.equal(env.counts.pendingRaf, 0, 'no self-triggered follow-up rAF should be queued')

    // Unrelated cell mutation must not schedule rAF
    env.resetCounters()
    observer.cb([{ type: 'attributes', target: unrelatedCell, addedNodes: [] } as unknown as MutationRecord])
    assert.equal(env.counts.raf, 0, 'unrelated mutation must not schedule rAF')

    // Targeted mutation inside popup schedules only that popup (no querySelectorAll)
    env.resetCounters()
    observer.cb([{ type: 'attributes', target: popup, addedNodes: [] } as unknown as MutationRecord])
    assert.equal(env.counts.raf, 1)
    env.flushRaf()
    assert.equal(env.counts.qsa, 0, 'targeted popup mutation must not full-scan shell')
    assert.equal(env.counts.takeRecords, 1)

    // childList insertion containing a popup falls back to full scan
    env.resetCounters()
    const insertedWrapper = new StubHTMLElement(['wrapper'])
    const insertedPopup = new StubHTMLElement(['fortune-toolbar-combo-popup'], {
      clientRectsCount: 0,
      computedStyle: { display: 'none' },
    })
    insertedWrapper.append(insertedPopup)
    observer.cb([{ type: 'childList', target: shell, addedNodes: [insertedWrapper] } as unknown as MutationRecord])
    assert.equal(env.counts.raf, 1)
    env.flushRaf()
    assert.equal(env.counts.qsa, 1, 'childList inserting a popup subtree must fall back to full scan')

    detach()
  } finally {
    env.restore()
  }
})

test('(e) border submenu open, diagonal anti-close, regular border command close, and detach cleanup', () => {
  const env = setupEnvironment()
  try {
    const shell = new StubHTMLElement(['excel-editor-shell'], {
      rect: makeRect(0, 0, 800, 600),
      onQuery: env.onQuery,
    })
    const borderPopup = new StubHTMLElement(['fortune-toolbar-combo-popup'], {
      rect: makeRect(500, 100, 180, 220),
    })

    const colorRow = new StubHTMLElement(['fortune-border-select-option'], {
      rect: makeRect(500, 200, 180, 28),
    })
    const colorLine = new StubHTMLElement(['fortune-toolbar-menu-line'])
    const colorSubmenu = new StubHTMLElement(['fortune-border-select-menu'], {
      rect: makeRect(300, 200, 200, 160),
      scrollWidth: 200,
      clientRectsCount: 1,
      computedStyle: { display: 'block', visibility: 'visible', maxWidth: 'none' },
    })
    colorSubmenu.style.display = 'none'
    colorRow.append(colorLine, colorSubmenu)

    const styleRow = new StubHTMLElement(['fortune-border-select-option'], {
      rect: makeRect(500, 228, 180, 28),
    })
    const styleSubmenu = new StubHTMLElement(['fortune-border-select-menu'], {
      rect: makeRect(300, 228, 180, 140),
      scrollWidth: 180,
      clientRectsCount: 1,
      computedStyle: { display: 'block', visibility: 'visible', maxWidth: 'none' },
    })
    styleSubmenu.style.display = 'none'
    styleRow.append(styleSubmenu)

    const diagonalRow = new StubHTMLElement(['fortune-toolbar-select-option'], {
      rect: makeRect(500, 172, 180, 28),
    })

    borderPopup.append(diagonalRow, colorRow, styleRow)
    shell.append(borderPopup)

    const detach = attachExcelToolbarPopupBoundary(shell as unknown as HTMLElement)
    env.flushRaf()

    // 1. Click colorRow opens colorSubmenu and schedules targeted fit
    shell.dispatchEvent({ type: 'click', target: colorLine, clientX: 560, clientY: 214 })
    assert.equal(colorSubmenu.style.display, 'block')
    env.flushRaf()
    assert.equal(colorSubmenu.dataset.excelPopupBoundary, 'true')
    assert.equal(colorSubmenu.style.position, 'fixed')

    // 2. Diagonal move from colorRow toward left-positioned colorSubmenu across styleRow prevents closing
    let stoppedProp = false
    env.stubWindow.dispatchEvent({ type: 'pointermove', target: colorRow, clientX: 540, clientY: 220 })
    shell.dispatchEvent({
      type: 'mouseout',
      target: colorRow,
      relatedTarget: styleRow,
      clientX: 520,
      clientY: 232,
      stopImmediatePropagation: () => { stoppedProp = true },
    })
    assert.equal(stoppedProp, true, 'mouseout while moving toward active submenu must stopImmediatePropagation')
    assert.equal(colorSubmenu.style.display, 'block', 'diagonal move toward submenu must keep it open')
    assert.equal(env.timers.size, 0, 'moving toward submenu must not start close timer')

    let styleStopped = false
    shell.dispatchEvent({
      type: 'mouseover',
      target: styleRow,
      clientX: 510,
      clientY: 235,
      stopImmediatePropagation: () => { styleStopped = true },
    })
    assert.equal(styleStopped, true, 'mouseover on sibling border option while moving toward submenu must be suppressed')
    assert.equal(colorSubmenu.style.display, 'block')
    assert.equal(styleSubmenu.style.display, 'none')

    // 3. Moving away from submenu (horizontally right) to regular border command (diagonalRow) closes colorSubmenu immediately
    env.stubWindow.dispatchEvent({ type: 'pointermove', target: colorRow, clientX: 540, clientY: 214 })
    shell.dispatchEvent({
      type: 'mouseover',
      target: diagonalRow,
      clientX: 560,
      clientY: 185,
    })
    assert.equal(colorSubmenu.style.display, 'none', 'hovering regular border command must close border submenu immediately')

    // 4. Re-open colorSubmenu, verify detach() cleans up all listeners, observers, and restores style/dataset snapshot
    shell.dispatchEvent({ type: 'click', target: colorLine, clientX: 560, clientY: 214 })
    env.flushRaf()
    assert.equal(colorSubmenu.dataset.excelPopupBoundary, 'true')

    detach()
    assert.equal(shell.listeners.length, 0, 'detach() must remove all shell listeners')
    assert.equal(env.windowListeners.length, 0, 'detach() must remove all window listeners (including resize & pointermove)')
    assert.equal(env.mutationObservers[0].disconnected, true, 'detach() must disconnect MutationObserver')
    assert.equal(env.resizeObservers[0].disconnected, true, 'detach() must disconnect ResizeObserver')
    assert.equal(colorSubmenu.dataset.excelPopupBoundary, undefined, 'detach() must restore popup dataset snapshot')
    assert.equal(colorSubmenu.style.position, '', 'detach() must restore popup style snapshot')
  } finally {
    env.restore()
  }
})

if (!process.exitCode) {
  console.log(`STRUCTURAL_OK: ${passed} assertions`)
}
