import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'

const require = createRequire(import.meta.url)

// Set up JSDOM + tracked localStorage + manual rAF queue BEFORE importing stores/components.
const { JSDOM } = require('jsdom') as {
  JSDOM: new (html: string, options?: { url?: string }) => {
    window: Window & typeof globalThis
  }
}

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/',
})

const storageMap = new Map<string, string>()
const trackedStorage: Storage = {
  get length() {
    return storageMap.size
  },
  clear() {
    storageMap.clear()
  },
  getItem(key: string) {
    return storageMap.has(key) ? storageMap.get(key)! : null
  },
  key(index: number) {
    return Array.from(storageMap.keys())[index] ?? null
  },
  removeItem(key: string) {
    storageMap.delete(key)
  },
  setItem(key: string, value: string) {
    storageMap.set(key, String(value))
  },
}

let nextRafId = 1
const rafQueue = new Map<number, FrameRequestCallback>()
let rafScheduleCount = 0
let rafCancelCount = 0

const mockRequestAnimationFrame = (cb: FrameRequestCallback): number => {
  rafScheduleCount += 1
  const id = nextRafId++
  rafQueue.set(id, cb)
  return id
}

const mockCancelAnimationFrame = (id: number): void => {
  rafCancelCount += 1
  rafQueue.delete(id)
}

function flushNextRafFrame(): number {
  const entries = Array.from(rafQueue.entries())
  rafQueue.clear()
  for (const [, cb] of entries) {
    cb(performance.now())
  }
  return entries.length
}

function resetRafStats(): void {
  rafQueue.clear()
  rafScheduleCount = 0
  rafCancelCount = 0
}

let lastCopiedText = ''
const mockClipboard = {
  writeText: async (text: string) => {
    lastCopiedText = text
  },
}

Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true })
Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true })
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true })
Object.defineProperty(dom.window.navigator, 'clipboard', { value: mockClipboard, configurable: true })
Object.defineProperty(globalThis, 'HTMLElement', { value: dom.window.HTMLElement, configurable: true })
Object.defineProperty(globalThis, 'MouseEvent', { value: dom.window.MouseEvent, configurable: true })
Object.defineProperty(globalThis, 'KeyboardEvent', { value: dom.window.KeyboardEvent, configurable: true })
Object.defineProperty(globalThis, 'Event', { value: dom.window.Event, configurable: true })
Object.defineProperty(globalThis, 'Node', { value: dom.window.Node, configurable: true })
Object.defineProperty(globalThis, 'localStorage', { value: trackedStorage, configurable: true })
Object.defineProperty(dom.window, 'localStorage', { value: trackedStorage, configurable: true })
Object.defineProperty(globalThis, 'requestAnimationFrame', {
  value: mockRequestAnimationFrame,
  configurable: true,
})
Object.defineProperty(globalThis, 'cancelAnimationFrame', {
  value: mockCancelAnimationFrame,
  configurable: true,
})
Object.defineProperty(dom.window, 'requestAnimationFrame', {
  value: mockRequestAnimationFrame,
  configurable: true,
})
Object.defineProperty(dom.window, 'cancelAnimationFrame', {
  value: mockCancelAnimationFrame,
  configurable: true,
})
Object.defineProperty(dom.window, 'innerHeight', { value: 1000, configurable: true, writable: true })
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

async function main() {
  const panelStoreMod = await import('../src/stores/panel.store')
  const bottomPanelBodyPath = '../src/components/layout/BottomPanelBody'
  const tooltipPath = '../src/components/ui/tooltip'
  const bottomPanelBodyMod = (await import(bottomPanelBodyPath)) as {
    BottomPanelBody: React.ComponentType
  }
  const tooltipMod = (await import(tooltipPath)) as {
    TooltipProvider: React.ComponentType<{ children?: React.ReactNode }>
  }

  const { usePanelStore, PANEL_MIN_HEIGHT, PANEL_MAX_HEIGHT_RATIO } = panelStoreMod
  const { clampHeight } = panelStoreMod as typeof panelStoreMod & {
    clampHeight?: (height: number, viewportHeight?: number) => number
  }
  const { BottomPanelBody } = bottomPanelBodyMod
  const { TooltipProvider } = tooltipMod

  // =========================================================================
  // (1) clampHeight clamps to Math.max(PANEL_MIN_HEIGHT, floor(vh * 0.55)),
  //     preserves PANEL_MIN_HEIGHT on tiny viewports, and falls back to 800
  // =========================================================================
  assert.equal(typeof clampHeight, 'function', 'Expected clampHeight to be exported from panel.store')
  assert.equal(
    clampHeight!(700, 1000),
    Math.floor(1000 * PANEL_MAX_HEIGHT_RATIO),
    'Expected clampHeight(700, 1000) to cap at 550',
  )
  assert.equal(
    clampHeight!(700, 600),
    Math.floor(600 * PANEL_MAX_HEIGHT_RATIO),
    'Expected clampHeight(700, 600) to cap at 330',
  )
  assert.equal(
    clampHeight!(200, 120),
    PANEL_MIN_HEIGHT,
    'Expected tiny viewport (120 * 0.55 = 66 < 96) to preserve PANEL_MIN_HEIGHT (96)',
  )
  assert.equal(
    clampHeight!(50, 120),
    PANEL_MIN_HEIGHT,
    'Expected height below min on tiny viewport to clamp to PANEL_MIN_HEIGHT (96)',
  )

  // Guard when window is undefined -> fallback to 800
  const savedWindow = globalThis.window
  try {
    Object.defineProperty(globalThis, 'window', { value: undefined, configurable: true, writable: true })
    assert.equal(
      clampHeight!(950),
      800,
      'Expected clampHeight(950) without window to fall back to 800',
    )
    assert.equal(
      clampHeight!(750),
      750,
      'Expected clampHeight(750) without window to allow up to 800',
    )
  } finally {
    Object.defineProperty(globalThis, 'window', { value: savedWindow, configurable: true, writable: true })
  }

  // Mount BottomPanel
  const container = document.getElementById('root')!
  const root = createRoot(container)
  usePanelStore.setState({ open: true, tab: 'output', height: 500, outputText: '', references: [] })

  act(() => {
    root.render(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(BottomPanelBody),
      ),
    )
  })

  const panelEl = document.querySelector('[data-testid="bottom-panel"]') as HTMLElement | null
  const handleEl = document.querySelector('[data-testid="bottom-panel-resize-handle"]') as HTMLElement | null
  assert.ok(panelEl, 'Expected BottomPanel root element to be mounted')
  assert.ok(handleEl, 'Expected BottomPanel resize handle to be mounted')

  // =========================================================================
  // (2) Windowed OutputView bounds DOM row count for 4 MiB multi-line output,
  //     chunks single 4 MiB line without newlines, updates on scroll, and
  //     keeps handleCopyOutput copying the full outputText
  // =========================================================================
  const lineTemplate = '0123456789abcdef0123456789abcdef0123456789abcdef' // 48 bytes
  const lineCount = Math.ceil((4 * 1024 * 1024) / (lineTemplate.length + 1)) // ~85,600 lines (~4 MiB)
  const lines4MiB = Array.from({ length: lineCount }, (_, i) => `L${i}:${lineTemplate}`).join('\n')
  assert.ok(Buffer.byteLength(lines4MiB, 'utf8') >= 4 * 1024 * 1024, 'Expected test fixture >= 4 MiB')

  act(() => {
    usePanelStore.setState({ open: true, tab: 'output', outputText: lines4MiB })
  })

  const outputContainer = document.querySelector('[data-testid="bottom-panel-output"]') as HTMLElement | null
  assert.ok(outputContainer, 'Expected windowed output container [data-testid="bottom-panel-output"]')

  const mountedRows = outputContainer.querySelectorAll('[data-testid="bottom-panel-output-row"]')
  assert.ok(mountedRows.length > 0, 'Expected at least 1 mounted output row')
  assert.ok(
    mountedRows.length <= 120,
    `Expected bounded DOM row count (<= 120) for 4 MiB multi-line output, got ${mountedRows.length}`,
  )
  assert.ok(
    (outputContainer.textContent ?? '').length < 64 * 1024,
    'Expected mounted DOM text length to be bounded well below 4 MiB',
  )
  assert.ok(
    (outputContainer.textContent ?? '').includes('L0:'),
    'Expected first line to be visible at scrollTop = 0',
  )

  // Scrolling down should advance the rendered window
  act(() => {
    Object.defineProperty(outputContainer, 'clientHeight', { value: 240, configurable: true })
    outputContainer.scrollTop = 2000 * 20 // scroll to line ~2000
    outputContainer.dispatchEvent(new dom.window.Event('scroll'))
  })
  const rowsAfterScroll = outputContainer.querySelectorAll('[data-testid="bottom-panel-output-row"]')
  assert.ok(rowsAfterScroll.length > 0 && rowsAfterScroll.length <= 120, 'Expected bounded rows after scrolling')
  const firstScrolledIndex = Number(rowsAfterScroll[0]?.getAttribute('data-line-index') ?? '-1')
  assert.ok(
    firstScrolledIndex > 1900 && firstScrolledIndex <= 2000,
    `Expected scrolled window to start near line 2000, got ${firstScrolledIndex}`,
  )

  // Copy output button still copies the FULL 4 MiB outputText
  lastCopiedText = ''
  const copyBtn = Array.from(document.querySelectorAll('button')).find((btn) => {
    const label = btn.getAttribute('aria-label')?.toLowerCase() ?? ''
    return label.includes('copy') || label.includes('复制')
  }) as HTMLButtonElement | undefined
  assert.ok(copyBtn, 'Expected Copy Output button to be mounted')
  await act(async () => {
    copyBtn.click()
    await Promise.resolve()
  })
  assert.equal(lastCopiedText.length, lines4MiB.length, 'Expected Copy Output to copy full 4 MiB outputText')

  // Single 4 MiB line with NO newlines must be chunked so mounted DOM stays bounded
  const singleLine4MiB = 'x'.repeat(4 * 1024 * 1024)
  act(() => {
    usePanelStore.setState({ outputText: singleLine4MiB })
  })
  const singleLineRows = outputContainer.querySelectorAll('[data-testid="bottom-panel-output-row"]')
  assert.ok(singleLineRows.length > 0 && singleLineRows.length <= 120, 'Expected bounded rows for 4 MiB single-line output')
  assert.ok(
    (outputContainer.textContent ?? '').length < 256 * 1024,
    `Expected chunked single-line DOM text to stay bounded, got ${(outputContainer.textContent ?? '').length} chars`,
  )

  // =========================================================================
  // (3) Panel container has maxHeight: 55vh and re-clamps stored height on
  //     rAF-coalesced window resize
  // =========================================================================
  assert.equal(
    panelEl.style.maxHeight,
    '55vh',
    `Expected open BottomPanel to have maxHeight: 55vh, got "${panelEl.style.maxHeight}"`,
  )

  act(() => {
    usePanelStore.setState({ open: true, height: 520 })
  })
  assert.equal(usePanelStore.getState().height, 520)

  resetRafStats()
  act(() => {
    Object.defineProperty(dom.window, 'innerHeight', { value: 600, configurable: true, writable: true })
    // Dispatch multiple rapid resize events -> coalesced into 1 rAF
    dom.window.dispatchEvent(new dom.window.Event('resize'))
    dom.window.dispatchEvent(new dom.window.Event('resize'))
    dom.window.dispatchEvent(new dom.window.Event('resize'))
  })
  assert.equal(rafScheduleCount, 1, `Expected rapid window resize events to coalesce into 1 rAF, got ${rafScheduleCount}`)
  assert.equal(usePanelStore.getState().height, 520, 'Expected height re-clamp to wait for rAF callback')

  act(() => {
    flushNextRafFrame()
  })
  assert.equal(
    usePanelStore.getState().height,
    330,
    `Expected window resize to innerHeight=600 to re-clamp stored height to 330, got ${usePanelStore.getState().height}`,
  )
  assert.equal(panelEl.style.height, '330px', `Expected panel style.height to be 330px after resize, got ${panelEl.style.height}`)

  // Shrinking to tiny viewport preserves PANEL_MIN_HEIGHT (96)
  act(() => {
    Object.defineProperty(dom.window, 'innerHeight', { value: 120, configurable: true, writable: true })
    dom.window.dispatchEvent(new dom.window.Event('resize'))
    flushNextRafFrame()
  })
  assert.equal(
    usePanelStore.getState().height,
    PANEL_MIN_HEIGHT,
    `Expected tiny viewport resize to preserve PANEL_MIN_HEIGHT (${PANEL_MIN_HEIGHT})`,
  )

  // Restore viewport to 1000 for drag and keyboard tests
  act(() => {
    Object.defineProperty(dom.window, 'innerHeight', { value: 1000, configurable: true, writable: true })
    dom.window.dispatchEvent(new dom.window.Event('resize'))
    flushNextRafFrame()
    usePanelStore.setState({ height: 240 })
  })

  // =========================================================================
  // (4) Non-primary mouse buttons (middle/right click) do not start drag;
  //     primary button (button === 0) starts drag
  // =========================================================================
  resetRafStats()
  act(() => {
    handleEl.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 }))
    document.dispatchEvent(new dom.window.MouseEvent('mousemove', { clientY: 600 }))
    flushNextRafFrame()
    document.dispatchEvent(new dom.window.MouseEvent('mouseup', { clientY: 600 }))
  })
  assert.equal(usePanelStore.getState().height, 240, 'Expected right-click (button=2) not to resize panel')
  assert.equal(panelEl.style.height, '240px', 'Expected right-click not to mutate preview height')

  act(() => {
    handleEl.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 1 }))
    document.dispatchEvent(new dom.window.MouseEvent('mousemove', { clientY: 600 }))
    flushNextRafFrame()
    document.dispatchEvent(new dom.window.MouseEvent('mouseup', { clientY: 600 }))
  })
  assert.equal(usePanelStore.getState().height, 240, 'Expected middle-click (button=1) not to resize panel')

  act(() => {
    handleEl.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
    document.dispatchEvent(new dom.window.MouseEvent('mousemove', { clientY: 650 }))
    flushNextRafFrame()
    document.dispatchEvent(new dom.window.MouseEvent('mouseup', { clientY: 650 }))
  })
  assert.equal(usePanelStore.getState().height, 350, 'Expected primary click (button=0) to resize panel to 350')

  // =========================================================================
  // (5) Separator ARIA attributes and keyboard resizing (ArrowUp, ArrowDown, Home, End)
  // =========================================================================
  assert.equal(handleEl.getAttribute('role'), 'separator', 'Expected role="separator" on resize handle')
  assert.equal(handleEl.getAttribute('aria-orientation'), 'horizontal', 'Expected aria-orientation="horizontal"')
  assert.equal(handleEl.getAttribute('tabindex'), '0', 'Expected tabIndex=0 on resize handle')
  assert.equal(handleEl.getAttribute('aria-valuemin'), String(PANEL_MIN_HEIGHT), 'Expected aria-valuemin=96')
  assert.equal(handleEl.getAttribute('aria-valuemax'), '550', 'Expected aria-valuemax=550 at innerHeight=1000')
  assert.equal(handleEl.getAttribute('aria-valuenow'), '350', 'Expected aria-valuenow=350')

  const heightBeforeUp = usePanelStore.getState().height
  act(() => {
    handleEl.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
  })
  assert.ok(
    usePanelStore.getState().height > heightBeforeUp,
    `Expected ArrowUp to increase panel height from ${heightBeforeUp}, got ${usePanelStore.getState().height}`,
  )
  assert.equal(handleEl.getAttribute('aria-valuenow'), String(usePanelStore.getState().height))

  const heightBeforeDown = usePanelStore.getState().height
  act(() => {
    handleEl.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
  })
  assert.ok(
    usePanelStore.getState().height < heightBeforeDown,
    `Expected ArrowDown to decrease panel height from ${heightBeforeDown}, got ${usePanelStore.getState().height}`,
  )

  act(() => {
    handleEl.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
  })
  assert.equal(
    usePanelStore.getState().height,
    PANEL_MIN_HEIGHT,
    `Expected Home to set panel height to PANEL_MIN_HEIGHT (${PANEL_MIN_HEIGHT})`,
  )

  act(() => {
    handleEl.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
  })
  assert.equal(
    usePanelStore.getState().height,
    550,
    'Expected End to set panel height to viewport max (550)',
  )

  // Unmount cancels any pending resize rAF
  resetRafStats()
  act(() => {
    Object.defineProperty(dom.window, 'innerHeight', { value: 700, configurable: true, writable: true })
    dom.window.dispatchEvent(new dom.window.Event('resize'))
  })
  assert.equal(rafQueue.size, 1, 'Expected 1 pending resize rAF before unmount')
  act(() => {
    root.unmount()
  })
  assert.equal(rafCancelCount, 1, 'Expected unmount to cancel pending resize rAF')
  assert.equal(rafQueue.size, 0, 'Expected no leftover rAF after unmount')

  console.log('PASS  bottom panel windowed output, viewport height clamp, primary-button drag guard, and separator a11y')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
