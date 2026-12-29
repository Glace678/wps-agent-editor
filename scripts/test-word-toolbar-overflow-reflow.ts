import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { JSDOM } from 'jsdom'
import {
  installWordToolbarOverflowPolicy,
  type SuperToolbarLike,
} from '../src/lightweight-office/word-toolbar-overflow'

interface MockToolbarItem {
  name?: { value?: string }
  group?: { value?: string }
  type?: string
}

interface HarnessOptions {
  uncountedSideWidth?: number
  uncountedSideMargin?: number
  uncountedSideBtnName?: string
  initialAvailableWidth?: number
}

function makeItem(name: string, type?: string): MockToolbarItem {
  return type ? { name: { value: name }, type } : { name: { value: name } }
}

function createHarness(options: HarnessOptions = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>')
  const { window } = dom
  const { document } = window

  const widthMap = new WeakMap<Element, number>()
  let bcrCount = 0
  let gcsCount = 0
  let widthVarWriteCount = 0

  const originalGetComputedStyle = window.getComputedStyle.bind(window)
  const trackedGetComputedStyle: typeof window.getComputedStyle = ((
    elt: Element,
    pseudoElt?: string | null,
  ) => {
    gcsCount += 1
    return originalGetComputedStyle(elt, pseudoElt)
  }) as typeof window.getComputedStyle

  const originalBcr = window.HTMLElement.prototype.getBoundingClientRect
  window.HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    bcrCount += 1
    const w = widthMap.get(this) ?? 0
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: w,
      bottom: 32,
      width: w,
      height: 32,
      toJSON: () => ({}),
    } as DOMRect
  }

  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const prevGetComputedStyle = globalThis.getComputedStyle
  const prevHTMLElement = globalThis.HTMLElement

  Object.assign(globalThis, {
    window,
    document,
    getComputedStyle: trackedGetComputedStyle,
    HTMLElement: window.HTMLElement,
  })

  const panelHost = document.createElement('div')
  const container = document.createElement('div')
  container.className = 'superdoc-toolbar-container'
  const row = document.createElement('div')
  row.className = 'superdoc-toolbar'
  row.style.paddingLeft = '8px'
  row.style.paddingRight = '8px'
  row.style.columnGap = '2px'

  const leftGroup = document.createElement('div')
  leftGroup.setAttribute('data-toolbar-position', 'left')
  const centerGroup = document.createElement('div')
  centerGroup.setAttribute('data-toolbar-position', 'center')
  centerGroup.style.paddingRight = '37px'
  const rightGroup = document.createElement('div')
  rightGroup.setAttribute('data-toolbar-position', 'right')

  row.append(leftGroup, centerGroup, rightGroup)
  container.append(row)
  panelHost.append(container)
  document.body.append(panelHost)

  const originalSetProperty = container.style.setProperty.bind(container.style)
  container.style.setProperty = (property: string, value: string | null, priority?: string) => {
    if (property === '--word-toolbar-width') {
      widthVarWriteCount += 1
    }
    originalSetProperty(property, value, priority)
  }

  const addWrapper = (
    parent: HTMLElement,
    width: number,
    btnName?: string,
    margin = 0,
  ): HTMLElement => {
    const wrapper = document.createElement('div')
    wrapper.className = 'sd-toolbar-item-ctn'
    if (margin > 0) {
      wrapper.style.marginLeft = `${margin}px`
      wrapper.style.marginRight = `${margin}px`
    }
    if (btnName) {
      const btn = document.createElement('button')
      btn.setAttribute('data-item', `btn-${btnName}`)
      wrapper.append(btn)
    }
    widthMap.set(wrapper, width)
    parent.append(wrapper)
    return wrapper
  }

  // Side-group items that ARE part of orderedItems (must NOT be double-counted).
  addWrapper(leftGroup, 34, 'undo')
  addWrapper(leftGroup, 34, 'redo')

  // Center-group items.
  const centerDefs: Array<[string, number]> = [
    ['search', 34],
    ['zoom', 56],
    ['fontFamily', 160],
    ['fontSize', 50],
    ['bold', 34],
    ['italic', 34],
    ['underline', 34],
    ['strike', 34],
    ['color', 34],
    ['highlight', 34],
  ]
  for (const [name, width] of centerDefs) {
    addWrapper(centerGroup, width, name)
  }

  // Uncounted side-group item (e.g. divider or custom widget not in orderedItems).
  const uncountedSideWrapper = addWrapper(
    rightGroup,
    options.uncountedSideWidth ?? 48,
    options.uncountedSideBtnName,
    options.uncountedSideMargin ?? 4,
  )

  let availableWidth = options.initialAvailableWidth ?? 520
  let catalogItems: MockToolbarItem[] = [
    makeItem('undo'),
    makeItem('redo'),
    ...centerDefs.map(([name]) => makeItem(name)),
    makeItem('overflow', 'overflow'),
  ]

  const listeners = new Map<string, Set<() => void>>()
  let emitCount = 0

  const toolbar: SuperToolbarLike = {
    toolbarContainer: container,
    toolbarItems: [...catalogItems],
    overflowItems: [],
    getAvailableWidth: () => availableWidth,
    onToolbarResize() {
      // Simulate SuperDoc rebuilding full item list when given infinite width.
      this.toolbarItems = [...catalogItems]
      this.overflowItems = []
    },
    on(event: string, handler: () => void) {
      let set = listeners.get(event)
      if (!set) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(handler)
    },
    off(event: string, handler: () => void) {
      listeners.get(event)?.delete(handler)
    },
    emit(event: string) {
      emitCount += 1
      for (const fn of listeners.get(event) ?? []) {
        fn()
      }
    },
  }

  const uninstall = installWordToolbarOverflowPolicy(toolbar)

  return {
    panelHost,
    container,
    row,
    toolbar,
    uncountedSideWrapper,
    widthMap,
    setAvailableWidth: (next: number) => {
      availableWidth = next
    },
    setCatalogItems: (next: MockToolbarItem[]) => {
      catalogItems = next
    },
    setPanelResizing: (active: boolean) => {
      if (active) panelHost.setAttribute('data-panel-resizing', 'true')
      else panelHost.removeAttribute('data-panel-resizing')
    },
    resetCounters: () => {
      bcrCount = 0
      gcsCount = 0
      widthVarWriteCount = 0
      emitCount = 0
    },
    getCounters: () => ({
      bcrCount,
      gcsCount,
      widthVarWriteCount,
      emitCount,
    }),
    visibleNames: () => (toolbar.toolbarItems ?? []).map((item) => item.name?.value ?? ''),
    overflowNames: () => (toolbar.overflowItems ?? []).map((item) => item.name?.value ?? ''),
    cleanup: () => {
      uninstall()
      window.HTMLElement.prototype.getBoundingClientRect = originalBcr
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window
      else Object.assign(globalThis, { window: prevWindow })
      if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document
      else Object.assign(globalThis, { document: prevDocument })
      if (prevGetComputedStyle === undefined) delete (globalThis as Record<string, unknown>).getComputedStyle
      else Object.assign(globalThis, { getComputedStyle: prevGetComputedStyle })
      if (prevHTMLElement === undefined) delete (globalThis as Record<string, unknown>).HTMLElement
      else Object.assign(globalThis, { HTMLElement: prevHTMLElement })
      window.close()
    },
  }
}

function parseBenchArgs(argv: string[]): { bench: boolean; trials: number; ticks: number } {
  let bench = false
  let trials = 7
  let ticks = 60
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--bench') {
      bench = true
    } else if (arg === '--trials' && argv[i + 1]) {
      trials = Math.max(1, Number.parseInt(argv[++i], 10) || 7)
    } else if (arg === '--ticks' && argv[i + 1]) {
      ticks = Math.max(1, Number.parseInt(argv[++i], 10) || 60)
    }
  }
  return { bench, trials, ticks }
}

function runBench(trials: number, ticks: number) {
  const durations: number[] = []
  let bcrPerTick = 0
  let gcsPerTick = 0

  for (let t = 0; t < trials; t++) {
    const h = createHarness({
      uncountedSideWidth: 48,
      uncountedSideMargin: 4,
      initialAvailableWidth: 640,
    })
    try {
      h.setPanelResizing(true)
      h.resetCounters()
      const start = performance.now()
      for (let i = 0; i < ticks; i++) {
        h.setAvailableWidth(400 + (i % 30) * 10)
        h.toolbar.onToolbarResize?.()
      }
      const elapsed = performance.now() - start
      durations.push(elapsed)
      const { bcrCount, gcsCount } = h.getCounters()
      bcrPerTick = bcrCount / ticks
      gcsPerTick = gcsCount / ticks
    } finally {
      h.cleanup()
    }
  }

  const sorted = [...durations].sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]
  const mean = durations.reduce((sum, v) => sum + v, 0) / durations.length
  console.log(
    `BENCH trials=${trials} ticks=${ticks} bcr=${bcrPerTick} gcs=${gcsPerTick} median=${median.toFixed(3)}ms mean=${mean.toFixed(3)}ms`,
  )
}

function runTests() {
  // 1. Initial install computes budget with uncounted side-group width (56px)
  //    without double-counting left-group undo/redo (which are in orderedItems).
  //    Available = 520, rowPadding = 16, uncountedSide = 56, groupGap*2 = 4 => fullBudget = 444.
  //    totalWidth = 34+34+34+56+160+50+34*6 = 572 > 444 => needsOverflow = true.
  //    budget = 444 - 37 = 407.
  //    Prefix sums: undo(34), redo(68), search(102), zoom(158), fontFamily(318), fontSize(368), bold(402), italic(436 > 407).
  //    Expected visible: [undo, redo, search, zoom, fontFamily, fontSize, bold, overflow].
  {
    const h = createHarness({
      uncountedSideWidth: 48,
      uncountedSideMargin: 4,
      initialAvailableWidth: 520,
    })
    try {
      assert.deepEqual(
        h.visibleNames(),
        ['undo', 'redo', 'search', 'zoom', 'fontFamily', 'fontSize', 'bold', 'overflow'],
        'initial install should subtract uncounted side-group width without double-counting undo/redo',
      )
      assert.deepEqual(
        h.overflowNames(),
        ['italic', 'underline', 'strike', 'color', 'highlight'],
        'initial install should place remaining items in overflow',
      )
    } finally {
      h.cleanup()
    }
  }

  // 2. 60 resize ticks under data-panel-resizing="true" with an uncounted side-group item
  //    must trigger zero getBoundingClientRect and zero getComputedStyle calls,
  //    preserve identical partitioning, and skip redundant --word-toolbar-width writes.
  {
    const h = createHarness({
      uncountedSideWidth: 48,
      uncountedSideMargin: 4,
      initialAvailableWidth: 520,
    })
    try {
      h.setPanelResizing(true)
      h.resetCounters()

      // First tick at same width (520) should not rewrite --word-toolbar-width.
      h.toolbar.onToolbarResize?.()
      assert.equal(
        h.getCounters().widthVarWriteCount,
        0,
        'unchanged available width must skip --word-toolbar-width setProperty',
      )

      for (let i = 0; i < 60; i++) {
        // Oscillate between 520px and 440px (and repeat 520px on even ticks).
        h.setAvailableWidth(i % 2 === 0 ? 440 : 520)
        h.toolbar.onToolbarResize?.()
      }

      const { bcrCount, gcsCount, widthVarWriteCount } = h.getCounters()
      assert.equal(bcrCount, 0, `expected 0 getBoundingClientRect calls during drag, got ${bcrCount}`)
      assert.equal(gcsCount, 0, `expected 0 getComputedStyle calls during drag, got ${gcsCount}`)
      assert.equal(widthVarWriteCount, 60, 'each width change should update --word-toolbar-width once')

      // Last tick (i = 59) was 520px -> same partition as initial install.
      assert.deepEqual(
        h.visibleNames(),
        ['undo', 'redo', 'search', 'zoom', 'fontFamily', 'fontSize', 'bold', 'overflow'],
      )
      assert.deepEqual(
        h.overflowNames(),
        ['italic', 'underline', 'strike', 'color', 'highlight'],
      )

      // Check narrow width (440px): fullBudget = 440 - 16 - 56 - 4 = 364, budget = 327.
      // Prefix sums: undo(34), redo(68), search(102), zoom(158), fontFamily(318), fontSize(368 > 327).
      h.setAvailableWidth(440)
      h.toolbar.onToolbarResize?.()
      assert.deepEqual(
        h.visibleNames(),
        ['undo', 'redo', 'search', 'zoom', 'fontFamily', 'overflow'],
        'drag resize to 440px must account for cached uncountedSideWidth',
      )
      assert.deepEqual(
        h.overflowNames(),
        ['fontSize', 'bold', 'italic', 'underline', 'strike', 'color', 'highlight'],
      )
      assert.equal(h.getCounters().bcrCount, 0)
      assert.equal(h.getCounters().gcsCount, 0)
    } finally {
      h.cleanup()
    }
  }

  // 3. Non-drag resize refreshes cached uncountedSideWidth when side-group item width changes,
  //    and subsequent drag ticks reuse the refreshed cache with zero DOM reads.
  {
    const h = createHarness({
      uncountedSideWidth: 48,
      uncountedSideMargin: 4,
      initialAvailableWidth: 520,
    })
    try {
      // Grow uncounted side item from 48 (+8 margin = 56) to 120 (+8 margin = 128).
      // New fullBudget = 520 - 16 - 128 - 4 = 372, budget = 335.
      // Prefix sums: undo(34), redo(68), search(102), zoom(158), fontFamily(318), fontSize(368 > 335).
      h.widthMap.set(h.uncountedSideWrapper, 120)
      h.setPanelResizing(false)
      h.toolbar.onToolbarResize?.()

      assert.deepEqual(
        h.visibleNames(),
        ['undo', 'redo', 'search', 'zoom', 'fontFamily', 'overflow'],
        'non-drag resize must re-measure updated uncounted side-group width',
      )

      h.setPanelResizing(true)
      h.resetCounters()
      h.setAvailableWidth(522)
      h.toolbar.onToolbarResize?.()
      assert.equal(h.getCounters().bcrCount, 0)
      assert.equal(h.getCounters().gcsCount, 0)
      assert.deepEqual(
        h.visibleNames(),
        ['undo', 'redo', 'search', 'zoom', 'fontFamily', 'overflow'],
        'subsequent drag tick must reuse refreshed uncountedSideWidth',
      )
    } finally {
      h.cleanup()
    }
  }

  // 4. toolbar-items-changed refreshes orderedNames and recomputes uncountedSideWidth
  //    so a side-group item that joins orderedItems is no longer double-counted.
  {
    const h = createHarness({
      uncountedSideWidth: 92,
      uncountedSideMargin: 4,
      uncountedSideBtnName: 'customSide',
      initialAvailableWidth: 520,
    })
    try {
      // Initially customSide (100px) is NOT in catalogItems => uncountedSideWidth = 100.
      // fullBudget = 520 - 16 - 100 - 4 = 400, budget = 363.
      // Prefix sums: undo(34), redo(68), search(102), zoom(158), fontFamily(318), fontSize(368 > 363).
      assert.deepEqual(
        h.visibleNames(),
        ['undo', 'redo', 'search', 'zoom', 'fontFamily', 'overflow'],
        'named side item absent from orderedItems must count toward uncountedSideWidth',
      )

      // Now add customSide to catalogItems and fire toolbar-items-changed.
      // customSide enters orderedItems (appended in extras), so uncountedSideWidth drops to 0.
      // fullBudget = 520 - 16 - 0 - 4 = 500, budget = 463.
      // Prefix sums: ... bold(402), italic(436), underline(470 > 463).
      h.setCatalogItems([
        makeItem('undo'),
        makeItem('redo'),
        makeItem('search'),
        makeItem('zoom'),
        makeItem('fontFamily'),
        makeItem('fontSize'),
        makeItem('bold'),
        makeItem('italic'),
        makeItem('underline'),
        makeItem('strike'),
        makeItem('color'),
        makeItem('highlight'),
        makeItem('customSide'),
        makeItem('overflow', 'overflow'),
      ])
      h.toolbar.emit?.('toolbar-items-changed')

      assert.deepEqual(
        h.visibleNames(),
        ['undo', 'redo', 'search', 'zoom', 'fontFamily', 'fontSize', 'bold', 'italic', 'overflow'],
        'toolbar-items-changed must stop counting side item once it enters orderedItems',
      )
    } finally {
      h.cleanup()
    }
  }

  // 5. Edge case: toolbarRow() returning null keeps uncountedSideWidth at 0 without throwing.
  {
    const h = createHarness({
      uncountedSideWidth: 48,
      uncountedSideMargin: 4,
      initialAvailableWidth: 520,
    })
    try {
      h.toolbar.toolbarContainer = null
      h.setPanelResizing(false)
      h.toolbar.onToolbarResize?.()

      // With toolbarRow() === null, uncountedSideWidth resets to 0.
      // fullBudget = 520 - 16 - 0 - 4 = 500, budget = 463 => includes italic (436 <= 463).
      assert.deepEqual(
        h.visibleNames(),
        ['undo', 'redo', 'search', 'zoom', 'fontFamily', 'fontSize', 'bold', 'italic', 'overflow'],
        'null toolbarRow() must reset uncountedSideWidth to 0',
      )
    } finally {
      h.cleanup()
    }
  }

  console.log('word toolbar overflow reflow: ok')
}

const args = parseBenchArgs(process.argv.slice(2))
if (args.bench) {
  runBench(args.trials, args.ticks)
} else {
  runTests()
}
