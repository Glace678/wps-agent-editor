import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import * as esbuild from 'esbuild'
import catalog from '../src-tauri/resources/provider-catalog.json'
import * as realAgentModel from '../src/lib/agent-model'
import * as realProviderSearch from '../src/lib/provider-search'
import type { ProviderSearchLocale } from '../src/lib/provider-search-aliases'
import type { AuthStatus, ProviderDefinition } from '../src/types/provider'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BUNDLED_CATALOG = catalog as ProviderDefinition[]

/**
 * Build a deterministic 175-provider, 5,425-model dataset derived from the
 * bundled catalog so regression tests and A/B benchmarks exercise realistic
 * provider metadata and exact scale.
 */
function buildBenchmarkCatalog(targetProviders = 175, targetModels = 5_425): ProviderDefinition[] {
  const base = BUNDLED_CATALOG.slice(0, targetProviders).map((provider) => ({
    ...provider,
    models: provider.models.map((model) => ({ ...model })),
  }))

  let totalModels = base.reduce((sum, provider) => sum + provider.models.length, 0)

  if (totalModels > targetModels) {
    for (let i = base.length - 1; i >= 0 && totalModels > targetModels; i -= 1) {
      const provider = base[i]
      if (provider.models.length <= 1) continue
      const removable = Math.min(provider.models.length - 1, totalModels - targetModels)
      provider.models = provider.models.slice(0, provider.models.length - removable)
      totalModels -= removable
    }
  } else if (totalModels < targetModels) {
    let extra = 0
    while (totalModels < targetModels) {
      const provider = base[extra % base.length]
      extra += 1
      provider.models.push({
        id: `${provider.id}-extra-model-${extra}`,
        name: `${provider.name} Extra Model ${extra}`,
      })
      totalModels += 1
    }
  }

  return base
}

const BENCHMARK_QUERIES = [
  'gpt',
  'claude',
  'qwen',
  'deepseek',
  'gemini',
  'llama',
  'kimi',
  'glm',
  'mistral',
  'o3',
] as const

interface VNode {
  type: unknown
  props: Record<string, unknown>
}

function isVNode(value: unknown): value is VNode {
  return typeof value === 'object' && value !== null && 'type' in value && 'props' in value
}

function collectNodes(node: unknown, predicate: (vnode: VNode) => boolean, out: VNode[] = []): VNode[] {
  if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, predicate, out)
    return out
  }
  if (isVNode(node)) {
    if (predicate(node)) out.push(node)
    if (typeof node.type === 'function') {
      const rendered = (node.type as (props: Record<string, unknown>) => unknown)(node.props)
      collectNodes(rendered, predicate, out)
    } else if ('children' in node.props) {
      collectNodes(node.props.children, predicate, out)
    }
  }
  return out
}

function extractText(node: unknown): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractText).join('')
  if (isVNode(node)) {
    if (typeof node.type === 'function') {
      return extractText((node.type as (props: Record<string, unknown>) => unknown)(node.props))
    }
    return extractText(node.props.children)
  }
  return ''
}

function depsEqual(a: readonly unknown[] | undefined, b: readonly unknown[] | undefined): boolean {
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false
  }
  return true
}

interface HarnessEnv {
  providersToLoad: ProviderDefinition[]
  authStatus: Record<string, AuthStatus>
  language: ProviderSearchLocale
  spyCounts: {
    createProviderSearchIndex: number
    searchProviderIndex: number
    searchProviders: number
  }
  resetSpyCounts: () => void
}

let harnessInstanceCounter = 0
let cachedPickerBundleCode: string | null = null

async function loadAgentModelPickerHarness(env: HarnessEnv) {
  let hookStates: unknown[] = []
  let hookIndex = 0
  let pendingEffects: Array<{ index: number; effect: () => void | (() => void); deps: readonly unknown[] | undefined }> = []
  const cleanups = new Map<number, () => void>()
  let dirty = false

  const reactShim = {
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = hookIndex++
      if (!(idx in hookStates)) {
        hookStates[idx] = typeof initial === 'function' ? (initial as () => T)() : initial
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = hookStates[idx] as T
        const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next
        if (!Object.is(prev, resolved)) {
          hookStates[idx] = resolved
          dirty = true
        }
      }
      return [hookStates[idx] as T, setState]
    },
    useMemo<T>(factory: () => T, deps: readonly unknown[]): T {
      const idx = hookIndex++
      const prev = hookStates[idx] as { value: T; deps: readonly unknown[] } | undefined
      if (prev && depsEqual(prev.deps, deps)) {
        return prev.value
      }
      const value = factory()
      hookStates[idx] = { value, deps }
      return value
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]): T {
      return reactShim.useMemo(() => fn, deps)
    },
    useRef<T>(initial: T): { current: T } {
      const idx = hookIndex++
      if (!(idx in hookStates)) {
        hookStates[idx] = { current: initial }
      }
      return hookStates[idx] as { current: T }
    },
    useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
      const idx = hookIndex++
      const prev = hookStates[idx] as { deps: readonly unknown[] | undefined } | undefined
      if (!prev || !depsEqual(prev.deps, deps)) {
        hookStates[idx] = { deps }
        pendingEffects.push({ index: idx, effect, deps })
      }
    },
    useLayoutEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
      reactShim.useEffect(effect, deps)
    },
  }

  const jsxRuntime = {
    Fragment: ({ children }: { children?: unknown }) => children ?? null,
    jsx(type: unknown, props: Record<string, unknown>, key?: unknown) {
      return { type, props: key !== undefined ? { ...props, key } : props }
    },
    jsxs(type: unknown, props: Record<string, unknown>, key?: unknown) {
      return { type, props: key !== undefined ? { ...props, key } : props }
    },
  }

  const providerSearchSpy = {
    createProviderSearchIndex(providers: readonly ProviderDefinition[], language?: ProviderSearchLocale) {
      env.spyCounts.createProviderSearchIndex += 1
      return realProviderSearch.createProviderSearchIndex(providers, language)
    },
    searchProviderIndex(
      index: realProviderSearch.ProviderSearchIndex,
      query: string,
      options?: realProviderSearch.ProviderSearchOptions,
    ) {
      env.spyCounts.searchProviderIndex += 1
      return realProviderSearch.searchProviderIndex(index, query, options)
    },
    searchProviders(
      providers: readonly ProviderDefinition[],
      query: string,
      language?: ProviderSearchLocale,
      options?: realProviderSearch.ProviderSearchOptions,
    ) {
      env.spyCounts.searchProviders += 1
      // Mirror realProviderSearch.searchProviders so createProviderSearchIndex count reflects unindexed rebuilds.
      const index = providerSearchSpy.createProviderSearchIndex(providers, language)
      return providerSearchSpy.searchProviderIndex(index, query, options)
    },
  }

  const globalRegistryKey = '__AGENT_MODEL_PICKER_TEST_HARNESS__'
  ;(globalThis as Record<string, unknown>)[globalRegistryKey] = {
    react: reactShim,
    jsxRuntime,
    agentModel: realAgentModel,
    providerSearch: providerSearchSpy,
    platform: {
      desktopApi: {
        providers: {
          auth: {
            getAll: async () => env.authStatus,
          },
          detectOllama: async () => ({ available: false, models: [] as string[] }),
        },
      },
    },
    catalogCache: {
      loadProviderCatalog: async () => env.providersToLoad,
    },
    i18n: {
      useTranslation: () => ({
        language: env.language,
        t: (key: string) => key,
      }),
    },
  }

  const mockPlugin: esbuild.Plugin = {
    name: 'agent-model-picker-test-mocks',
    setup(build) {
      const shims: Record<string, string> = {
        react: `const m = globalThis.${globalRegistryKey}.react; export const { useState, useMemo, useCallback, useRef, useEffect, useLayoutEffect } = m; export default m;`,
        'react/jsx-runtime': `const m = globalThis.${globalRegistryKey}.jsxRuntime; export const { jsx, jsxs, Fragment } = m;`,
        'react-dom': `export const createPortal = (node) => node;`,
        'lucide-react': `
          const Icon = (props) => ({ type: 'svg', props });
          export const Check = Icon;
          export const ChevronDown = Icon;
          export const Loader2 = Icon;
          export const Plus = Icon;
          export const Search = Icon;
          export const SlidersHorizontal = Icon;
        `,
        '@/platform': `export const { desktopApi } = globalThis.${globalRegistryKey}.platform;`,
        '@/hooks/use-popover': `
          export const computePopoverPosition = () => ({ left: 12, top: 40, width: 280 });
          export const isTriggerVisibleInViewport = () => true;
        `,
        '@/platform/desktop': `export const onProviderCatalogMutated = () => () => {};`,
        '@/lib/agent-model': `export const { modelDisplayName, stripCustomPrefix } = globalThis.${globalRegistryKey}.agentModel;`,
        '@/lib/cache-lifecycle': `export const registerCacheEvictionParticipant = () => () => {};`,
        '@/lib/ime': `export const isImeComposing = () => false; export const ensureImeCompositionTracking = () => null;`,
        '@/lib/provider-catalog-cache': `export const { loadProviderCatalog } = globalThis.${globalRegistryKey}.catalogCache;`,
        '@/lib/provider-search': `export const { createProviderSearchIndex, searchProviderIndex, searchProviders } = globalThis.${globalRegistryKey}.providerSearch;`,
        '@/lib/i18n/runtime': `export const { useTranslation } = globalThis.${globalRegistryKey}.i18n;`,
        '@/components/agent/ProviderLogo': `export const ProviderLogo = (props) => ({ type: 'span', props });`,
        '@/components/ui/tooltip': `
          export const Tooltip = ({ children }) => children ?? null;
          export const TooltipTrigger = ({ children }) => children ?? null;
          export const TooltipContent = ({ children }) => children ?? null;
        `,
      }

      for (const specifier of Object.keys(shims)) {
        const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        build.onResolve({ filter: new RegExp(`^${escaped}$`) }, () => ({
          path: specifier,
          namespace: 'picker-mock',
        }))
      }
      build.onLoad({ filter: /.*/, namespace: 'picker-mock' }, (args) => ({
        contents: shims[args.path],
        loader: 'js',
      }))
    },
  }

  if (cachedPickerBundleCode === null) {
    const result = await esbuild.build({
      entryPoints: [path.join(root, 'src/components/agent/AgentModelPicker.tsx')],
      bundle: true,
      write: false,
      format: 'esm',
      jsx: 'automatic',
      platform: 'node',
      plugins: [mockPlugin],
    })
    cachedPickerBundleCode = result.outputFiles[0].text
  }

  const code = `${cachedPickerBundleCode}\n// harness-instance-${++harnessInstanceCounter}\n`
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
  const mod = await import(moduleUrl) as {
    AgentModelPicker: (props: Record<string, unknown>) => unknown
    __setProviderSearchLoaderForTests: (loader: (() => Promise<typeof realProviderSearch>) | null) => void
  }

  // Provide minimal browser globals used inside AgentModelPicker effects.
  const prevDocument = (globalThis as Record<string, unknown>).document
  const prevRaf = (globalThis as Record<string, unknown>).requestAnimationFrame
  const prevCancelRaf = (globalThis as Record<string, unknown>).cancelAnimationFrame
  ;(globalThis as Record<string, unknown>).document = {
    body: {},
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  ;(globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void) => {
    cb()
    return 0
  }
  ;(globalThis as Record<string, unknown>).cancelAnimationFrame = () => {}

  let currentProps: Record<string, unknown> = {}
  let tree: unknown = null

  function render(nextProps?: Record<string, unknown>) {
    if (nextProps) currentProps = nextProps
    let passes = 0
    do {
      dirty = false
      hookIndex = 0
      pendingEffects = []
      tree = mod.AgentModelPicker(currentProps)
      const effectsToRun = pendingEffects
      pendingEffects = []
      for (const entry of effectsToRun) {
        const prevCleanup = cleanups.get(entry.index)
        if (prevCleanup) prevCleanup()
        const nextCleanup = entry.effect()
        if (typeof nextCleanup === 'function') {
          cleanups.set(entry.index, nextCleanup)
        } else {
          cleanups.delete(entry.index)
        }
      }
      passes += 1
      if (passes > 20) throw new Error('Too many re-render passes in test harness')
    } while (dirty)
    return tree
  }

  async function flushAsync() {
    for (let i = 0; i < 6; i += 1) {
      await new Promise((resolve) => setImmediate(resolve))
      if (dirty) render()
    }
  }

  function unmount() {
    for (const cleanup of cleanups.values()) cleanup()
    cleanups.clear()
    hookStates = []
    ;(globalThis as Record<string, unknown>).document = prevDocument
    ;(globalThis as Record<string, unknown>).requestAnimationFrame = prevRaf
    ;(globalThis as Record<string, unknown>).cancelAnimationFrame = prevCancelRaf
  }

  return {
    render,
    flushAsync,
    unmount,
    getTree: () => tree,
    setProviderSearchLoader: mod.__setProviderSearchLoaderForTests,
    providerSearchSpy,
  }
}

function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

async function runRegressionTests(benchmarkCatalog: ProviderDefinition[]) {
  const authStatus: Record<string, AuthStatus> = {}
  for (const provider of benchmarkCatalog) {
    authStatus[provider.id] = { configured: true, type: 'api' }
  }

  const env: HarnessEnv = {
    providersToLoad: benchmarkCatalog,
    authStatus,
    language: 'zh-CN',
    spyCounts: {
      createProviderSearchIndex: 0,
      searchProviderIndex: 0,
      searchProviders: 0,
    },
    resetSpyCounts() {
      this.spyCounts.createProviderSearchIndex = 0
      this.spyCounts.searchProviderIndex = 0
      this.spyCounts.searchProviders = 0
    },
  }

  const harness = await loadAgentModelPickerHarness(env)

  try {
    const firstProvider = benchmarkCatalog[0]
    const customModelId = 'custom-unlisted-model-v1'
    const baseProps = {
      providerId: firstProvider.id,
      model: customModelId,
      disabled: false,
      onSelect: async () => {},
      onConfigureProviders: () => {},
      onEditAgent: () => {},
    }

    // 1. Closed state: zero createProviderSearchIndex calls even across prop/language updates.
    harness.render(baseProps)
    await harness.flushAsync()
    assert.equal(
      env.spyCounts.createProviderSearchIndex,
      0,
      'must not build provider search index while picker is closed',
    )
    assert.equal(
      env.spyCounts.searchProviders,
      0,
      'must not call unindexed searchProviders',
    )

    // Closed trigger preserves custom model ID label without indexing.
    const triggerClosed = collectNodes(
      harness.getTree(),
      (n) => n.type === 'button' && n.props['data-testid'] === 'agent-model-picker-trigger',
    )[0]
    assert.ok(triggerClosed, 'closed trigger button must render')
    const expectedClosedLabel = realAgentModel.modelDisplayName(firstProvider.id, customModelId, [])
    assert.ok(
      extractText(triggerClosed).includes(expectedClosedLabel),
      `closed trigger button must preserve custom model label (${expectedClosedLabel})`,
    )

    // 2. Open the picker and load all 175 providers / 5,425 models.
    ;(triggerClosed.props.onClick as () => void)()
    harness.render()
    await harness.flushAsync()

    assert.equal(
      env.spyCounts.createProviderSearchIndex,
      1,
      'opening picker with 175 providers must build provider search index exactly once',
    )
    assert.equal(
      env.spyCounts.searchProviders,
      0,
      'picker must use indexed search rather than unindexed searchProviders',
    )

    // Verify bounded rendered option button count for 5,425 models and required attributes.
    const listbox = collectNodes(harness.getTree(), (n) => n.props.role === 'listbox')[0]
    assert.ok(listbox, 'open picker must render role="listbox"')

    const initialOptionButtons = collectNodes(
      harness.getTree(),
      (n) => n.type === 'button' && n.props.role === 'option',
    )
    assert.ok(initialOptionButtons.length > 0, 'open picker must render option buttons')
    assert.ok(
      initialOptionButtons.length <= 200,
      `rendered option buttons must be bounded for 5,425 models (got ${initialOptionButtons.length})`,
    )

    // Custom model missing from provider.models must appear in the open listbox as selected.
    const customOption = initialOptionButtons.find(
      (btn) => btn.props['data-testid'] === `agent-model-option-${firstProvider.id}-${customModelId}`,
    )
    assert.ok(customOption, 'custom model ID missing from provider.models must appear in open listbox')
    assert.equal(customOption.props['aria-selected'], true, 'custom model option must have aria-selected=true')
    assert.equal(customOption.props.title, customModelId, 'option must preserve title={item.id}')
    assert.equal(customOption.props.disabled, false, 'option must preserve disabled={Boolean(savingModel)}')

    // Verify virtualized scroll shifts rendered window while keeping button count bounded.
    const initialCount = initialOptionButtons.length
    const initialFirstTestId = initialOptionButtons[0]?.props['data-testid']
    if (typeof listbox.props.onScroll === 'function') {
      ;(listbox.props.onScroll as (event: unknown) => void)({
        currentTarget: { scrollHeight: 20000, scrollTop: 3000, clientHeight: 300 },
      })
      harness.render()
      const afterScrollButtons = collectNodes(
        harness.getTree(),
        (n) => n.type === 'button' && n.props.role === 'option',
      )
      assert.ok(
        afterScrollButtons.length > 0 && afterScrollButtons.length <= 60,
        `scrolling virtualized listbox must keep rendered option count bounded (got ${afterScrollButtons.length})`,
      )
      assert.notEqual(
        afterScrollButtons[0]?.props['data-testid'],
        initialFirstTestId,
        'scrolling down must shift the virtualized window to later options',
      )
    }

    // 3. Run 10 query changes while open: index must NOT rebuild (still 1 build total).
    const searchInput = collectNodes(
      harness.getTree(),
      (n) => n.type === 'input' && n.props['data-testid'] === 'agent-model-search',
    )[0]
    assert.ok(searchInput, 'open picker must render search input')

    for (const q of BENCHMARK_QUERIES) {
      const currentInput = collectNodes(
        harness.getTree(),
        (n) => n.type === 'input' && n.props['data-testid'] === 'agent-model-search',
      )[0]
      ;(currentInput.props.onChange as (event: { target: { value: string } }) => void)({
        target: { value: q },
      })
      harness.render()
      const matchedButtons = collectNodes(
        harness.getTree(),
        (n) => n.type === 'button' && n.props.role === 'option',
      )
      assert.ok(matchedButtons.length > 0, `query "${q}" must return matching models`)
      assert.ok(
        matchedButtons.length <= initialCount,
        `query "${q}" must reset/bound rendered buttons (got ${matchedButtons.length}, cap ${initialCount})`,
      )
    }

    assert.equal(
      env.spyCounts.createProviderSearchIndex,
      1,
      '10 query changes while open must reuse the single memoized search index',
    )

    // 4. Verify RTL layout is preserved when language === 'ar'.
    env.language = 'ar'
    harness.render(baseProps)
    const rtlDialog = collectNodes(
      harness.getTree(),
      (n) => n.props['data-testid'] === 'agent-model-picker',
    )[0]
    assert.ok(rtlDialog, 'picker dialog must remain rendered')
    assert.equal(rtlDialog.props.dir, 'rtl', 'picker must preserve dir="rtl" when language is ar')

    // 5. Close picker and verify subsequent prop/language updates do not rebuild index while closed.
    const triggerOpen = collectNodes(
      harness.getTree(),
      (n) => n.type === 'button' && n.props['data-testid'] === 'agent-model-picker-trigger',
    )[0]
    ;(triggerOpen.props.onClick as () => void)()
    harness.render()

    const indexBuildsBeforeClosedUpdates = env.spyCounts.createProviderSearchIndex
    env.language = 'en'
    harness.render({ ...baseProps, model: 'another-custom-model' })
    assert.equal(
      env.spyCounts.createProviderSearchIndex,
      indexBuildsBeforeClosedUpdates,
      'updating language or model while closed must not rebuild search index',
    )
    const closedTriggerAfterUpdate = collectNodes(
      harness.getTree(),
      (n) => n.type === 'button' && n.props['data-testid'] === 'agent-model-picker-trigger',
    )[0]
    const expectedUpdatedLabel = realAgentModel.modelDisplayName(firstProvider.id, 'another-custom-model', [])
    assert.ok(
      extractText(closedTriggerAfterUpdate).includes(expectedUpdatedLabel),
      `closed trigger must reflect updated model label (${expectedUpdatedLabel}) without indexing`,
    )
  } finally {
    harness.unmount()
  }
}

function runABBenchmark(benchmarkCatalog: ProviderDefinition[]) {
  const fullBench = process.env.WAE_FULL_BENCHMARK === '1' || process.argv.includes('--bench')
  const trials = fullBench ? 7 : 1
  const queries = fullBench ? BENCHMARK_QUERIES : BENCHMARK_QUERIES.slice(0, 1)
  const unindexedDurations: number[] = []
  const indexBuildDurations: number[] = []
  const indexedQueriesDurations: number[] = []

  // Warmup
  const warmupIndex = realProviderSearch.createProviderSearchIndex(benchmarkCatalog, 'zh-CN')
  realProviderSearch.searchProviderIndex(warmupIndex, queries[0], {
    scope: 'provider-names-and-models',
  })

  for (let trial = 0; trial < trials; trial += 1) {
    // Baseline (A): unindexed searchProviders
    const unindexedStart = performance.now()
    for (const q of queries) {
      realProviderSearch.searchProviders(benchmarkCatalog, q, 'zh-CN', {
        scope: 'provider-names-and-models',
      })
    }
    unindexedDurations.push(performance.now() - unindexedStart)

    // Optimized (B): single createProviderSearchIndex + searchProviderIndex queries
    const buildStart = performance.now()
    const index = realProviderSearch.createProviderSearchIndex(benchmarkCatalog, 'zh-CN')
    indexBuildDurations.push(performance.now() - buildStart)

    const queryStart = performance.now()
    for (const q of queries) {
      realProviderSearch.searchProviderIndex(index, q, {
        scope: 'provider-names-and-models',
      })
    }
    indexedQueriesDurations.push(performance.now() - queryStart)
  }

  const unindexedMedian = median(unindexedDurations)
  const unindexedP95 = percentile(unindexedDurations, 95)
  const buildMedian = median(indexBuildDurations)
  const buildP95 = percentile(indexBuildDurations, 95)
  const indexedMedian = median(indexedQueriesDurations)
  const indexedP95 = percentile(indexedQueriesDurations, 95)

  const referenceBuildMs = 45
  const cpuScale = Math.max(1, buildMedian / referenceBuildMs)
  const medianSpeedup = unindexedMedian / indexedMedian
  const p95Speedup = unindexedP95 / indexedP95

  console.log(
    `BENCH (${trials} trials, ${benchmarkCatalog.length} providers, `
      + `${benchmarkCatalog.reduce((sum, p) => sum + p.models.length, 0)} models, ${queries.length} queries):`,
  )
  console.log(`  unindexed searchProviders (${queries.length} queries):   median=${unindexedMedian.toFixed(2)}ms p95=${unindexedP95.toFixed(2)}ms`)
  console.log(`  single createProviderSearchIndex:         median=${buildMedian.toFixed(2)}ms p95=${buildP95.toFixed(2)}ms`)
  console.log(`  indexed searchProviderIndex (${queries.length} queries): median=${indexedMedian.toFixed(2)}ms p95=${indexedP95.toFixed(2)}ms`)
  console.log(`  speedup: median=${medianSpeedup.toFixed(1)}x p95=${p95Speedup.toFixed(1)}x (cpuScale=${cpuScale.toFixed(2)}x)`)
}

async function runLazyProviderSearchTests(benchmarkCatalog: ProviderDefinition[]) {
  const authStatus: Record<string, AuthStatus> = {}
  for (const provider of benchmarkCatalog) {
    authStatus[provider.id] = { configured: true, type: 'api' }
  }

  const createEnv = (): HarnessEnv => ({
    providersToLoad: benchmarkCatalog,
    authStatus,
    language: 'zh-CN',
    spyCounts: {
      createProviderSearchIndex: 0,
      searchProviderIndex: 0,
      searchProviders: 0,
    },
    resetSpyCounts() {
      this.spyCounts.createProviderSearchIndex = 0
      this.spyCounts.searchProviderIndex = 0
      this.spyCounts.searchProviders = 0
    },
  })

  // 1. Closed picker does not load provider-search; early query typed while loading
  //    is preserved and filtered with the latest query and language once resolved.
  const env = createEnv()
  const harness = await loadAgentModelPickerHarness(env)
  try {
    let loadCount = 0
    let resolveSearchModule: ((mod: typeof realProviderSearch) => void) | null = null
    harness.setProviderSearchLoader(() => {
      loadCount += 1
      return new Promise<typeof realProviderSearch>((resolve) => {
        resolveSearchModule = resolve
      })
    })

    const baseProps = {
      providerId: benchmarkCatalog[0].id,
      model: benchmarkCatalog[0].models[0]?.id ?? 'default-model',
      disabled: false,
      onSelect: async () => {},
      onConfigureProviders: () => {},
      onEditAgent: () => {},
    }

    harness.render(baseProps)
    await harness.flushAsync()
    assert.equal(loadCount, 0, 'closed picker must not dynamically import provider-search')
    assert.equal(env.spyCounts.createProviderSearchIndex, 0)

    const trigger = collectNodes(
      harness.getTree(),
      (n) => n.type === 'button' && n.props['data-testid'] === 'agent-model-picker-trigger',
    )[0]
    assert.ok(trigger, 'trigger button must render')
    ;(trigger.props.onClick as () => void)()
    harness.render()
    await harness.flushAsync()

    assert.equal(loadCount, 1, 'opening picker must trigger provider-search dynamic import once')
    assert.equal(env.spyCounts.createProviderSearchIndex, 0, 'index must not build before module resolves')

    // User types a query and language changes before provider-search finishes loading.
    const searchInput = collectNodes(
      harness.getTree(),
      (n) => n.type === 'input' && n.props['data-testid'] === 'agent-model-search',
    )[0]
    assert.ok(searchInput, 'search input must be usable while provider-search is loading')
    ;(searchInput.props.onChange as (event: { target: { value: string } }) => void)({
      target: { value: 'gpt' },
    })
    env.language = 'en'
    harness.render(baseProps)

    assert.ok(resolveSearchModule, 'deferred provider-search resolver must be registered')
    ;(resolveSearchModule as (mod: typeof realProviderSearch) => void)(
      {
        ...realProviderSearch,
        createProviderSearchIndex: harness.providerSearchSpy.createProviderSearchIndex,
        searchProviderIndex: harness.providerSearchSpy.searchProviderIndex,
        searchProviders: harness.providerSearchSpy.searchProviders,
      },
    )
    await harness.flushAsync()

    assert.equal(env.spyCounts.createProviderSearchIndex, 1, 'index must build once after module resolves')
    assert.ok(env.spyCounts.searchProviderIndex >= 1, 'must search using latest query after module resolves')
    const matchedButtons = collectNodes(
      harness.getTree(),
      (n) => n.type === 'button' && n.props.role === 'option',
    )
    assert.ok(matchedButtons.length > 0, 'early typed query "gpt" must yield matching options after async load')
    const expectedFirst = realProviderSearch.searchProviders(benchmarkCatalog, 'gpt', 'en', {
      scope: 'provider-names-and-models',
    })
    const expectedFirstProviderId = expectedFirst[0]?.provider.id
    const expectedFirstModelId = (expectedFirst[0]?.matchedModels[0] ?? expectedFirst[0]?.provider.models[0])?.id
    assert.equal(
      matchedButtons[0]?.props['data-testid'],
      `agent-model-option-${expectedFirstProviderId}-${expectedFirstModelId}`,
      'resolved async search results must match the latest query and language',
    )
  } finally {
    harness.setProviderSearchLoader(null)
    harness.unmount()
  }

  // 2. Unmounting while provider-search is still loading cancels state updates safely.
  const unmountEnv = createEnv()
  const unmountHarness = await loadAgentModelPickerHarness(unmountEnv)
  try {
    let resolveAfterUnmount: ((mod: typeof realProviderSearch) => void) | null = null
    unmountHarness.setProviderSearchLoader(() => new Promise<typeof realProviderSearch>((resolve) => {
      resolveAfterUnmount = resolve
    }))
    unmountHarness.render({
      providerId: benchmarkCatalog[0].id,
      model: benchmarkCatalog[0].models[0]?.id ?? 'default-model',
      disabled: false,
      onSelect: async () => {},
      onConfigureProviders: () => {},
      onEditAgent: () => {},
    })
    const trigger = collectNodes(
      unmountHarness.getTree(),
      (n) => n.type === 'button' && n.props['data-testid'] === 'agent-model-picker-trigger',
    )[0]
    ;(trigger.props.onClick as () => void)()
    unmountHarness.render()
    unmountHarness.unmount()

    assert.ok(resolveAfterUnmount, 'deferred loader should have started before unmount')
    ;(resolveAfterUnmount as (mod: typeof realProviderSearch) => void)(realProviderSearch)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(unmountEnv.spyCounts.createProviderSearchIndex, 0, 'unmounted picker must not build search index')
  } finally {
    unmountHarness.setProviderSearchLoader(null)
  }
}

async function main() {
  const benchmarkCatalog = buildBenchmarkCatalog(175, 5_425)
  assert.equal(benchmarkCatalog.length, 175, 'benchmark catalog must have 175 providers')
  assert.equal(
    benchmarkCatalog.reduce((sum, p) => sum + p.models.length, 0),
    5_425,
    'benchmark catalog must have 5,425 models',
  )

  await runRegressionTests(benchmarkCatalog)
  await runLazyProviderSearchTests(benchmarkCatalog)
  runABBenchmark(benchmarkCatalog)
  console.log('PASS agent model picker search memoization, open gate, render cap, and benchmark')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
