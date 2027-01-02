import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { JSDOM } from 'jsdom'
import type { ConversationSummary } from '../src/types/generated'

// 1. Set up JSDOM and React DevTools hook BEFORE importing React / ReactDOM.
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://127.0.0.1/',
})
const { window: jsdomWindow } = dom

Object.defineProperty(globalThis, 'window', { value: jsdomWindow, configurable: true, writable: true })
Object.defineProperty(globalThis, 'document', { value: jsdomWindow.document, configurable: true, writable: true })
Object.defineProperty(globalThis, 'navigator', { value: jsdomWindow.navigator, configurable: true, writable: true })
Object.defineProperty(globalThis, 'HTMLElement', { value: jsdomWindow.HTMLElement, configurable: true, writable: true })
Object.defineProperty(globalThis, 'HTMLInputElement', { value: jsdomWindow.HTMLInputElement, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Element', { value: jsdomWindow.Element, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Node', { value: jsdomWindow.Node, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Event', { value: jsdomWindow.Event, configurable: true, writable: true })
Object.defineProperty(globalThis, 'KeyboardEvent', { value: jsdomWindow.KeyboardEvent, configurable: true, writable: true })
Object.defineProperty(globalThis, 'MouseEvent', { value: jsdomWindow.MouseEvent, configurable: true, writable: true })
Object.defineProperty(globalThis, 'CustomEvent', { value: jsdomWindow.CustomEvent, configurable: true, writable: true })
Object.defineProperty(globalThis, 'getComputedStyle', { value: jsdomWindow.getComputedStyle.bind(jsdomWindow), configurable: true, writable: true })
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true, writable: true })

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.defineProperty(globalThis, 'ResizeObserver', { value: MockResizeObserver, configurable: true, writable: true })
Object.defineProperty(jsdomWindow, 'ResizeObserver', { value: MockResizeObserver, configurable: true, writable: true })

interface FiberNode {
  type: unknown
  flags: number
  actualStartTime?: number
  alternate: FiberNode | null
  child: FiberNode | null
  sibling: FiberNode | null
}

let trackingRenders = false
const renderCounts: Record<string, number> = {}
const lastRenderedStartTime = new WeakMap<FiberNode, number>()

function getFiberName(fiber: FiberNode): string | null {
  const t = fiber.type as Record<string, unknown> | ((...args: unknown[]) => unknown) | string | null
  if (!t || typeof t === 'string') return null
  if (typeof t === 'function') return (t as { displayName?: string; name?: string }).displayName || t.name || null
  if (typeof t === 'object') {
    if (typeof t.displayName === 'string') return t.displayName
    const inner = (t.type ?? t.render) as { displayName?: string; name?: string } | undefined
    if (inner) return inner.displayName || inner.name || null
  }
  return null
}

function walkFiber(fiber: FiberNode | null, countThisCommit: boolean) {
  if (!fiber) return
  const startTime = typeof fiber.actualStartTime === 'number' ? fiber.actualStartTime : -1
  const renderedNow = (fiber.flags & 1) !== 0 && startTime >= 0 && lastRenderedStartTime.get(fiber) !== startTime
  if (renderedNow) {
    lastRenderedStartTime.set(fiber, startTime)
    if (countThisCommit) {
      const name = getFiberName(fiber)
      if (name) {
        renderCounts[name] = (renderCounts[name] ?? 0) + 1
      }
    }
  }
  walkFiber(fiber.child, countThisCommit)
  walkFiber(fiber.sibling, countThisCommit)
}

function resetRenderCounts() {
  for (const key of Object.keys(renderCounts)) delete renderCounts[key]
}

Object.defineProperty(globalThis, '__REACT_DEVTOOLS_GLOBAL_HOOK__', {
  value: {
    supportsFiber: true,
    renderers: new Map(),
    inject(renderer: unknown) {
      const id = this.renderers.size + 1
      this.renderers.set(id, renderer)
      return id
    },
    onCommitFiberRoot(_id: number, root: { current: FiberNode }) {
      walkFiber(root.current, trackingRenders)
    },
    onCommitFiberUnmount() {},
  },
  configurable: true,
  writable: true,
})

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]
}

function makeConversations(count: number, nowMs: number): ConversationSummary[] {
  const dayMs = 24 * 60 * 60 * 1000
  return Array.from({ length: count }, (_, idx) => {
    const isOld = idx % 2 === 1
    const updatedAt = isOld ? nowMs - (320 + idx) * dayMs : nowMs - (idx % 60) * dayMs
    return {
      id: `conv-${idx}`,
      title: `Conversation Title ${idx}`,
      source: idx % 3 === 0 ? 'codex' : 'native',
      createdAt: updatedAt - 60_000,
      updatedAt,
      messageCount: (idx % 12) + 1,
      importedMessageCount: 0,
      projectPath: idx % 4 === 0 ? `/workspace/project-${idx}` : undefined,
      originalModel: idx % 2 === 0 ? `gpt-5-mini-${idx}` : undefined,
      originalProvider: idx % 5 === 0 ? `anthropic-${idx}` : 'openai',
      archived: idx % 7 === 0,
      sourceSize: 1024,
      sourceModifiedAt: updatedAt,
      revision: 0,
    }
  })
}

async function main() {
  const React = await import('react')
  const { act } = React
  const { createRoot } = await import('react-dom/client')
  const tooltipPath = '../src/components/ui/tooltip'
  const historyPath = '../src/components/agent/AgentChatHistory'
  const { TooltipProvider } = await import(tooltipPath)
  const { setAppLanguage } = await import('../src/lib/i18n/runtime')
  const { ensureLocaleLoaded } = await import('../src/lib/i18n/locale-loader')
  const {
    AgentChatHistory,
    formatConversationDate,
    getChatHistoryDateFormatters,
  } = await import(historyPath)

  await ensureLocaleLoaded('en')
  await ensureLocaleLoaded('zh-CN')
  await ensureLocaleLoaded('ja')

  const nowMs = Date.now()
  const dayMs = 24 * 60 * 60 * 1000
  const thresholdMs = nowMs - 300 * dayMs
  const recentTs = nowMs - 10 * dayMs
  const oldTs = nowMs - 400 * dayMs

  // --- 1. Date formatting equivalence across locales (recent, old, invalid) ---
  for (const locale of ['en', 'zh-CN', 'ja']) {
    const formatters = getChatHistoryDateFormatters(locale)
    assert.strictEqual(
      getChatHistoryDateFormatters(locale),
      formatters,
      `date formatters must be cached per locale (${locale})`,
    )

    const expectedRecent = new Date(recentTs).toLocaleDateString(locale, {
      month: 'short',
      day: 'numeric',
      year: undefined,
    })
    const expectedOld = new Date(oldTs).toLocaleDateString(locale, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    })

    assert.equal(
      formatConversationDate(recentTs, thresholdMs, formatters),
      expectedRecent,
      `recent date must match toLocaleDateString for locale ${locale}`,
    )
    assert.equal(
      formatConversationDate(oldTs, thresholdMs, formatters),
      expectedOld,
      `older (>300d) date must match toLocaleDateString for locale ${locale}`,
    )
    assert.equal(
      formatConversationDate(Number.NaN, thresholdMs, formatters),
      'Invalid Date',
      `invalid timestamp must safely return 'Invalid Date' (${locale})`,
    )
  }

  // --- 2. Component tests: date display, locale switch, search, selection, clear, Codex import, memo isolation ---
  const conversations: ConversationSummary[] = [
    {
      id: 'conv-recent',
      title: 'Alpha Design Review',
      source: 'native',
      createdAt: recentTs - 1000,
      updatedAt: recentTs,
      messageCount: 5,
      importedMessageCount: 0,
      projectPath: '/repos/alpha-app',
      originalModel: 'claude-sonnet-4',
      originalProvider: 'anthropic',
      archived: false,
      sourceSize: 512,
      sourceModifiedAt: recentTs,
      revision: 0,
    },
    {
      id: 'conv-old',
      title: 'Legacy Migration',
      source: 'codex',
      createdAt: oldTs - 1000,
      updatedAt: oldTs,
      messageCount: 12,
      importedMessageCount: 12,
      projectPath: '/repos/legacy-core',
      originalModel: 'gpt-4o',
      originalProvider: 'openai',
      archived: true,
      sourceSize: 2048,
      sourceModifiedAt: oldTs,
      revision: 0,
    },
    {
      id: 'conv-plain',
      title: 'Quick Note',
      source: 'native',
      createdAt: recentTs - 2000,
      updatedAt: recentTs - 1000,
      messageCount: 1,
      importedMessageCount: 0,
      archived: false,
      sourceSize: 128,
      sourceModifiedAt: recentTs - 1000,
      revision: 0,
    },
  ]

  let closedCount = 0
  let clearedCount = 0
  let resolveSelect: (() => void) | null = null
  let rejectSelect: ((err: Error) => void) | null = null
  const selectedIds: string[] = []

  const container = jsdomWindow.document.getElementById('root')!
  const root = createRoot(container)

  function renderHistory(overrides: Record<string, unknown> = {}) {
    act(() => {
      root.render(
        React.createElement(
          TooltipProvider,
          null,
          React.createElement(AgentChatHistory, {
            conversations,
            activeConversationId: 'conv-recent',
            currentMessageCount: 5,
            isImportingCodex: false,
            importResult: null,
            isRunning: false,
            onClose: () => { closedCount += 1 },
            onClear: () => { clearedCount += 1 },
            onNew: () => {},
            onImportCodex: () => {},
            onSelect: (id: string) => {
              selectedIds.push(id)
              return new Promise<void>((resolve, reject) => {
                resolveSelect = resolve
                rejectSelect = reject
              })
            },
            ...overrides,
          }),
        ),
      )
    })
  }

  function setSearchValue(value: string) {
    const input = container.querySelector('[data-testid="agent-history-search"]') as (Element & { value: string; dispatchEvent: (e: Event) => boolean })
    assert.ok(input, 'search input must be rendered')
    const setter = Object.getOwnPropertyDescriptor(jsdomWindow.HTMLInputElement.prototype, 'value')!.set!
    act(() => {
      setter.call(input, value)
      input.dispatchEvent(new jsdomWindow.Event('input', { bubbles: true }))
    })
  }

  act(() => {
    setAppLanguage('en')
  })
  renderHistory()

  const initialRows = [...container.querySelectorAll('[data-testid="agent-history-conversation"]')] as HTMLButtonElement[]
  assert.equal(initialRows.length, 3, 'all 3 conversations should render initially')

  const enRecent = new Date(recentTs).toLocaleDateString('en', { month: 'short', day: 'numeric' })
  const enOld = new Date(oldTs).toLocaleDateString('en', { month: 'short', day: 'numeric', year: 'numeric' })
  assert.ok(initialRows[0].textContent?.includes(enRecent), 'first row must show English recent date')
  assert.ok(initialRows[0].textContent?.includes('/repos/alpha-app · claude-sonnet-4'), 'first row must show joined subtitle')
  assert.ok(initialRows[1].textContent?.includes(enOld), 'second row must show English date with year')
  assert.ok(initialRows[1].textContent?.includes('Codex'), 'codex row must show Codex label')

  // Runtime locale change updates formatted dates immediately
  act(() => {
    setAppLanguage('zh-CN')
  })
  const zhRows = [...container.querySelectorAll('[data-testid="agent-history-conversation"]')] as HTMLButtonElement[]
  const zhRecent = new Date(recentTs).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' })
  const zhOld = new Date(oldTs).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric', year: 'numeric' })
  assert.ok(zhRows[0].textContent?.includes(zhRecent), 'runtime language change must update recent date to zh-CN')
  assert.ok(zhRows[1].textContent?.includes(zhOld), 'runtime language change must update old date to zh-CN')

  act(() => {
    setAppLanguage('en')
  })

  // Memo isolation: toggling confirmClear must not re-render any AgentChatHistoryRow
  const clearBtn = container.querySelector('[data-testid="agent-history-clear"]') as HTMLButtonElement
  assert.ok(clearBtn, 'clear button must render when currentMessageCount > 0 and activeConversationId is set')

  resetRenderCounts()
  trackingRenders = true
  act(() => {
    clearBtn.click()
  })
  trackingRenders = false
  assert.equal(clearedCount, 0, 'first clear click should only arm confirmation')
  assert.equal(
    renderCounts.AgentChatHistoryRow ?? 0,
    0,
    `toggling confirmClear must not re-render AgentChatHistoryRow (got ${renderCounts.AgentChatHistoryRow ?? 0})`,
  )

  // Second click confirms clear
  await act(async () => {
    clearBtn.click()
  })
  assert.equal(clearedCount, 1, 'second clear click must invoke onClear')

  // Search filtering & memo isolation on surviving rows
  resetRenderCounts()
  trackingRenders = true
  setSearchValue('  LEGACY-CORE  ')
  trackingRenders = false
  const legacyMatches = [...container.querySelectorAll('[data-testid="agent-history-conversation"]')]
  assert.equal(legacyMatches.length, 1, 'search by projectPath must match case-insensitively with trimming')
  assert.ok(legacyMatches[0].textContent?.includes('Legacy Migration'))
  assert.equal(
    renderCounts.AgentChatHistoryRow ?? 0,
    0,
    `filtering query must not re-render surviving AgentChatHistoryRow (got ${renderCounts.AgentChatHistoryRow ?? 0})`,
  )

  // Search by originalProvider
  setSearchValue('anthropic')
  assert.equal(container.querySelectorAll('[data-testid="agent-history-conversation"]').length, 1, 'search by provider must match')

  // Search by originalModel
  setSearchValue('gpt-4o')
  assert.equal(container.querySelectorAll('[data-testid="agent-history-conversation"]').length, 1, 'search by model must match')

  // No cross-field false positive (title + projectPath joined with \0, not space)
  setSearchValue('Alpha Design Review /repos/alpha-app')
  assert.equal(container.querySelectorAll('[data-testid="agent-history-conversation"]').length, 0, 'search must not match across distinct fields')

  // Reset search
  setSearchValue('')
  assert.equal(container.querySelectorAll('[data-testid="agent-history-conversation"]').length, 3, 'clearing search restores all rows')

  // Active row click is ignored
  const rowsForClick = [...container.querySelectorAll('[data-testid="agent-history-conversation"]')] as HTMLButtonElement[]
  act(() => {
    rowsForClick[0].click()
  })
  assert.equal(selectedIds.length, 0, 'clicking active conversation must be a no-op')

  // Non-active row click triggers onSelect, disables all rows while loading, and closes on resolve
  act(() => {
    rowsForClick[1].click()
  })
  assert.deepEqual(selectedIds, ['conv-old'], 'clicking non-active row must call onSelect with its id')
  const loadingRows = [...container.querySelectorAll('[data-testid="agent-history-conversation"]')] as HTMLButtonElement[]
  assert.ok(loadingRows.every((btn) => btn.disabled), 'all rows must be disabled while a row is loading')

  await act(async () => {
    resolveSelect?.()
  })
  assert.equal(closedCount, 1, 'resolving onSelect must call onClose')
  const unlockedRows = [...container.querySelectorAll('[data-testid="agent-history-conversation"]')] as HTMLButtonElement[]
  assert.ok(unlockedRows.every((btn) => !btn.disabled), 'rows must re-enable after onSelect settles')

  // Error path on selection failure
  const origConsoleError = console.error
  console.error = () => {}
  try {
    act(() => {
      unlockedRows[2].click()
    })
    await act(async () => {
      rejectSelect?.(new Error('load failed'))
    })
  } finally {
    console.error = origConsoleError
  }
  assert.equal(closedCount, 1, 'rejecting onSelect must not call onClose')
  assert.ok(container.querySelector('p.text-destructive'), 'rejecting onSelect must show error message')

  // Codex import status rendering
  renderHistory({ isImportingCodex: true, importResult: null })
  assert.ok(container.textContent?.includes('Importing'), 'importing state must render importing banner')
  renderHistory({
    isImportingCodex: false,
    importResult: { discovered: 5, imported: 4, skipped: 0, failed: 1 },
  })
  assert.ok(container.textContent?.includes('4'), 'completed import must render summary counts')

  act(() => {
    root.unmount()
  })

  // --- 3. 9-trial A/B benchmark: 200 rows x 10 renders ---
  const benchConversations = makeConversations(200, nowMs)
  const trials = 9
  const rendersPerTrial = 10
  const baselineTimes: number[] = []
  const optimizedTimes: number[] = []
  const locale = 'en'

  // Warmup
  const warmupFormatters = getChatHistoryDateFormatters(locale)
  for (const c of benchConversations) {
    new Date(c.updatedAt).toLocaleDateString(locale, {
      month: 'short',
      day: 'numeric',
      year: c.updatedAt < Date.now() - 300 * dayMs ? 'numeric' : undefined,
    })
    formatConversationDate(c.updatedAt, thresholdMs, warmupFormatters)
  }

  for (let trial = 0; trial < trials; trial += 1) {
    let sink = 0
    const baseStart = performance.now()
    for (let r = 0; r < rendersPerTrial; r += 1) {
      for (const c of benchConversations) {
        const d = new Date(c.updatedAt).toLocaleDateString(locale, {
          month: 'short',
          day: 'numeric',
          year: c.updatedAt < Date.now() - 300 * dayMs ? 'numeric' : undefined,
        })
        sink += d.length
      }
    }
    baselineTimes.push(performance.now() - baseStart)

    const optStart = performance.now()
    for (let r = 0; r < rendersPerTrial; r += 1) {
      const formatters = getChatHistoryDateFormatters(locale)
      const cutoff = Date.now() - 300 * dayMs
      for (const c of benchConversations) {
        const d = formatConversationDate(c.updatedAt, cutoff, formatters)
        sink += d.length
      }
    }
    optimizedTimes.push(performance.now() - optStart)
    assert.ok(sink > 0)
  }

  const baseMedian = median(baselineTimes)
  const baseP95 = percentile(baselineTimes, 95)
  const optMedian = median(optimizedTimes)
  const optP95 = percentile(optimizedTimes, 95)

  console.log(
    `BENCH (${trials} trials x 200 rows x ${rendersPerTrial} renders): `
      + `baseline median=${baseMedian.toFixed(3)}ms p95=${baseP95.toFixed(3)}ms | `
      + `cached median=${optMedian.toFixed(3)}ms p95=${optP95.toFixed(3)}ms | `
      + `speedup=${(baseMedian / optMedian).toFixed(1)}x`,
  )

  assert.ok(
    optMedian < baseMedian / 10,
    `cached formatting must be at least 10x faster than baseline (baseline=${baseMedian.toFixed(3)}ms, cached=${optMedian.toFixed(3)}ms)`,
  )

  console.log('PASS agent chat history date formatter cache, precomputed search, memoized rows, and benchmark')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
