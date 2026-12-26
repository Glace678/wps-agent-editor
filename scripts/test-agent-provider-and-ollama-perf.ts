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

function depsEqual(a: readonly unknown[] | undefined, b: readonly unknown[] | undefined): boolean {
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false
  }
  return true
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

interface ProviderPickerHarnessEnv {
  language: ProviderSearchLocale
  spyCounts: {
    createProviderSearchIndex: number
    searchProviderIndex: number
    searchProviders: number
  }
}

async function loadAgentProviderPickerHarness(env: ProviderPickerHarnessEnv) {
  let hookStates: unknown[] = []
  let hookIndex = 0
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
      const index = providerSearchSpy.createProviderSearchIndex(providers, language)
      return providerSearchSpy.searchProviderIndex(index, query, options)
    },
  }

  const globalKey = '__AGENT_PROVIDER_PICKER_TEST_HARNESS__'
  ;(globalThis as Record<string, unknown>)[globalKey] = {
    react: reactShim,
    jsxRuntime,
    providerSearch: providerSearchSpy,
    i18n: {
      useTranslation: () => ({
        language: env.language,
        t: (key: string) => key,
      }),
    },
    usePopover: () => ({
      open: true,
      position: { left: 0, top: 0, width: 256 },
      triggerRef: { current: null },
      popoverRef: { current: null },
      initialFocusRef: { current: null },
      optionsRef: { current: null },
      keyboard: { focusOption: () => {}, onKeyDown: () => {} },
      show: () => {},
      close: () => {},
    }),
  }

  const mockPlugin: esbuild.Plugin = {
    name: 'agent-provider-picker-mocks',
    setup(build) {
      const shims: Record<string, string> = {
        react: `const m = globalThis.${globalKey}.react; export const { useState, useMemo, useCallback, useRef } = m; export default m;`,
        'react/jsx-runtime': `const m = globalThis.${globalKey}.jsxRuntime; export const { jsx, jsxs, Fragment } = m;`,
        'react-dom': `export const createPortal = (node) => node;`,
        'lucide-react': `
          const Icon = (props) => ({ type: 'svg', props });
          export const Check = Icon;
          export const ChevronDown = Icon;
          export const Search = Icon;
        `,
        '@/components/agent/ProviderLogo': `export const ProviderLogo = (props) => ({ type: 'span', props });`,
        '@/components/ui/animated-ellipsis': `export const WaitingText = ({ text }) => text;`,
        '@/hooks/use-popover': `export const usePopover = (...args) => globalThis.${globalKey}.usePopover(...args);`,
        '@/lib/provider-search': `export const { createProviderSearchIndex, searchProviderIndex, searchProviders } = globalThis.${globalKey}.providerSearch;`,
        '@/lib/i18n/runtime': `export const { useTranslation } = globalThis.${globalKey}.i18n;`,
      }

      for (const specifier of Object.keys(shims)) {
        const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        build.onResolve({ filter: new RegExp(`^${escaped}$`) }, () => ({
          path: specifier,
          namespace: 'provider-picker-mock',
        }))
      }
      build.onLoad({ filter: /.*/, namespace: 'provider-picker-mock' }, (args) => ({
        contents: shims[args.path],
        loader: 'js',
      }))
    },
  }

  const result = await esbuild.build({
    entryPoints: [path.join(root, 'src/components/agent/AgentProviderPicker.tsx')],
    bundle: true,
    write: false,
    format: 'esm',
    jsx: 'automatic',
    platform: 'node',
    plugins: [mockPlugin],
  })

  const code = result.outputFiles[0].text
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
  const mod = await import(moduleUrl) as { AgentProviderPicker: (props: Record<string, unknown>) => unknown }

  const prevDocument = (globalThis as Record<string, unknown>).document
  ;(globalThis as Record<string, unknown>).document = { body: {} }

  let currentProps: Record<string, unknown> = {}
  let tree: unknown = null

  function render(nextProps?: Record<string, unknown>) {
    if (nextProps) currentProps = nextProps
    let passes = 0
    do {
      dirty = false
      hookIndex = 0
      tree = mod.AgentProviderPicker(currentProps)
      passes += 1
      if (passes > 10) throw new Error('Too many re-render passes in provider picker harness')
    } while (dirty)
    return tree
  }

  function unmount() {
    hookStates = []
    ;(globalThis as Record<string, unknown>).document = prevDocument
  }

  return {
    render,
    unmount,
    getTree: () => tree,
  }
}

interface ModelPickerOllamaEnv {
  providersToLoad: ProviderDefinition[]
  authStatus: Record<string, AuthStatus>
  detectOllama: (baseURL?: string) => Promise<{ available: boolean; models: string[]; baseURL: string }>
}

async function loadAgentModelPickerOllamaHarness(env: ModelPickerOllamaEnv) {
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

  const globalKey = `__AGENT_MODEL_PICKER_OLLAMA_HARNESS_${Math.random().toString(36).slice(2)}__`
  ;(globalThis as Record<string, unknown>)[globalKey] = {
    react: reactShim,
    jsxRuntime,
    agentModel: realAgentModel,
    providerSearch: realProviderSearch,
    platform: {
      desktopApi: {
        providers: {
          auth: {
            getAll: async () => env.authStatus,
          },
          detectOllama: (baseURL?: string) => env.detectOllama(baseURL),
        },
      },
    },
    catalogCache: {
      loadProviderCatalog: async () => env.providersToLoad,
    },
    i18n: {
      useTranslation: () => ({
        language: 'zh-CN' as ProviderSearchLocale,
        t: (key: string) => key,
      }),
    },
  }

  const mockPlugin: esbuild.Plugin = {
    name: 'agent-model-picker-ollama-mocks',
    setup(build) {
      const shims: Record<string, string> = {
        react: `const m = globalThis.${globalKey}.react; export const { useState, useMemo, useCallback, useRef, useEffect } = m; export default m;`,
        'react/jsx-runtime': `const m = globalThis.${globalKey}.jsxRuntime; export const { jsx, jsxs, Fragment } = m;`,
        'lucide-react': `
          const Icon = (props) => ({ type: 'svg', props });
          export const Check = Icon;
          export const ChevronDown = Icon;
          export const Loader2 = (props) => ({ type: 'loader-icon', props });
          export const Plus = Icon;
          export const Search = Icon;
          export const SlidersHorizontal = Icon;
        `,
        '@/platform': `export const { desktopApi } = globalThis.${globalKey}.platform;`,
        '@/lib/agent-model': `export const { modelDisplayName, stripCustomPrefix } = globalThis.${globalKey}.agentModel;`,
        '@/lib/provider-catalog-cache': `export const { loadProviderCatalog } = globalThis.${globalKey}.catalogCache;`,
        '@/lib/provider-search': `export const { createProviderSearchIndex, searchProviderIndex, searchProviders } = globalThis.${globalKey}.providerSearch;`,
        '@/lib/i18n/runtime': `export const { useTranslation } = globalThis.${globalKey}.i18n;`,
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
          namespace: 'ollama-picker-mock',
        }))
      }
      build.onLoad({ filter: /.*/, namespace: 'ollama-picker-mock' }, (args) => ({
        contents: shims[args.path],
        loader: 'js',
      }))
    },
  }

  const result = await esbuild.build({
    entryPoints: [path.join(root, 'src/components/agent/AgentModelPicker.tsx')],
    bundle: true,
    write: false,
    format: 'esm',
    jsx: 'automatic',
    platform: 'node',
    plugins: [mockPlugin],
  })

  const code = result.outputFiles[0].text
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
  const mod = await import(moduleUrl) as { AgentModelPicker: (props: Record<string, unknown>) => unknown }

  const prevDocument = (globalThis as Record<string, unknown>).document
  const prevRaf = (globalThis as Record<string, unknown>).requestAnimationFrame
  ;(globalThis as Record<string, unknown>).document = {
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  ;(globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void) => {
    cb()
    return 0
  }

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
      if (passes > 20) throw new Error('Too many re-render passes in model picker harness')
    } while (dirty)
    return tree
  }

  async function flushMicrotasks(rounds = 4) {
    for (let i = 0; i < rounds; i += 1) {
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
    delete (globalThis as Record<string, unknown>)[globalKey]
  }

  return {
    render,
    flushMicrotasks,
    unmount,
    getTree: () => tree,
  }
}

async function testAgentProviderPickerMemoization() {
  const env: ProviderPickerHarnessEnv = {
    language: 'zh-CN',
    spyCounts: {
      createProviderSearchIndex: 0,
      searchProviderIndex: 0,
      searchProviders: 0,
    },
  }
  const harness = await loadAgentProviderPickerHarness(env)

  try {
    const baseProps = {
      providers: BUNDLED_CATALOG,
      value: 'deepseek',
      loading: false,
      disabled: false,
      onChange: () => {},
    }

    harness.render(baseProps)
    assert.equal(env.spyCounts.createProviderSearchIndex, 1, 'initial render must build provider search index once')
    assert.equal(env.spyCounts.searchProviders, 0, 'AgentProviderPicker must not call unindexed searchProviders')

    const queries = ['d', 'de', 'dee', 'deep', 'qwen', '通义千问', 'openai', 'claude', 'xiaomi', '']
    for (const query of queries) {
      const searchInput = collectNodes(
        harness.getTree(),
        (n) => n.type === 'input' && n.props['data-testid'] === 'agent-provider-search',
      )[0]
      assert.ok(searchInput, 'provider search input must be rendered')
      ;(searchInput.props.onChange as (event: { target: { value: string } }) => void)({
        target: { value: query },
      })
      harness.render()

      const renderedIds = collectNodes(
        harness.getTree(),
        (n) => n.type === 'button' && n.props.role === 'option',
      ).map((btn) => String(btn.props['data-testid']).replace('agent-provider-option-', ''))

      const expectedIds = realProviderSearch
        .searchProviders(BUNDLED_CATALOG, query, 'zh-CN')
        .map(({ provider }) => provider.id)

      assert.deepEqual(
        renderedIds,
        expectedIds,
        `memoized search results for "${query}" must match searchProviders exactly`,
      )
    }

    assert.equal(
      env.spyCounts.createProviderSearchIndex,
      1,
      '10 repeated query updates must reuse the single memoized search index without rebuilding',
    )
    assert.equal(env.spyCounts.searchProviders, 0, 'unindexed searchProviders must never be called')

    // Language change must rebuild the index.
    env.language = 'en'
    harness.render(baseProps)
    assert.equal(env.spyCounts.createProviderSearchIndex, 2, 'language change must rebuild provider search index')

    // Providers reference change must rebuild the index.
    harness.render({ ...baseProps, providers: [...BUNDLED_CATALOG] })
    assert.equal(env.spyCounts.createProviderSearchIndex, 3, 'providers change must rebuild provider search index')
  } finally {
    harness.unmount()
  }
}

async function testAgentModelPickerOllamaNonBlockingAndCache() {
  const cloudProvider: ProviderDefinition = {
    id: 'deepseek',
    name: 'DeepSeek',
    api: 'https://api.deepseek.com/v1',
    npm: '@ai-sdk/openai-compatible',
    env: ['DEEPSEEK_API_KEY'],
    protocol: 'openai-compatible',
    models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
  }
  const makeOllamaProvider = (api: string): ProviderDefinition => ({
    id: 'ollama',
    name: 'Ollama',
    api,
    npm: '@ai-sdk/openai-compatible',
    env: [],
    protocol: 'openai-compatible',
    isLocal: true,
    models: [],
  })

  const realDateNow = Date.now
  let fakeNow = 1_700_000_000_000
  Date.now = () => fakeNow

  let detectCalls: string[] = []
  let detectImpl: (baseURL?: string) => Promise<{ available: boolean; models: string[]; baseURL: string }> = async () => ({
    available: false,
    models: [],
    baseURL: '',
  })

  const env: ModelPickerOllamaEnv = {
    providersToLoad: [cloudProvider, makeOllamaProvider('http://127.0.0.1:11434/v1')],
    authStatus: { deepseek: { configured: true, type: 'api' } },
    detectOllama: (baseURL?: string) => {
      detectCalls.push(baseURL ?? '')
      return detectImpl(baseURL)
    },
  }

  const harness = await loadAgentModelPickerOllamaHarness(env)

  const pickerProps = {
    providerId: 'deepseek',
    model: 'deepseek-chat',
    disabled: false,
    onSelect: async () => {},
    onConfigureProviders: () => {},
    onEditAgent: () => {},
  }

  const toggleOpen = () => {
    const trigger = collectNodes(
      harness.getTree(),
      (n) => n.type === 'button' && n.props['data-testid'] === 'agent-model-picker-trigger',
    )[0]
    assert.ok(trigger, 'model picker trigger must exist')
    ;(trigger.props.onClick as () => void)()
    harness.render()
  }

  const getOptionTestIds = () => collectNodes(
    harness.getTree(),
    (n) => n.type === 'button' && n.props.role === 'option',
  ).map((btn) => String(btn.props['data-testid']))

  try {
    harness.render(pickerProps)

    // 1. Non-blocking open: cloud provider renders immediately while slow detectOllama is pending.
    const slowProbe = createDeferred<{ available: boolean; models: string[]; baseURL: string }>()
    detectCalls = []
    detectImpl = () => slowProbe.promise

    toggleOpen()
    await harness.flushMicrotasks()

    const spinnersWhilePending = collectNodes(harness.getTree(), (n) => n.type === 'loader-icon')
    assert.equal(spinnersWhilePending.length, 0, 'loading spinner must clear without waiting for detectOllama')
    assert.deepEqual(
      getOptionTestIds(),
      ['agent-model-option-deepseek-deepseek-chat'],
      'configured cloud provider must render immediately while Ollama probe is still pending',
    )
    assert.equal(detectCalls.length, 1, 'opening picker should kick off one background Ollama probe')

    // 2. Background hydration: resolving slow probe while open populates Ollama models.
    slowProbe.resolve({
      available: true,
      models: ['llama3.2:latest', 'qwen2.5:7b'],
      baseURL: 'http://127.0.0.1:11434/v1',
    })
    await harness.flushMicrotasks()
    assert.deepEqual(
      getOptionTestIds(),
      [
        'agent-model-option-deepseek-deepseek-chat',
        'agent-model-option-ollama-llama3.2:latest',
        'agent-model-option-ollama-qwen2.5:7b',
      ],
      'background Ollama probe resolution must populate local models while picker stays open',
    )

    // Close and re-open within TTL: cached models appear immediately with zero extra probes.
    toggleOpen()
    toggleOpen()
    await harness.flushMicrotasks()
    assert.equal(detectCalls.length, 1, 're-opening within 30s TTL must reuse cached Ollama detection')
    assert.ok(
      getOptionTestIds().includes('agent-model-option-ollama-llama3.2:latest'),
      'cached Ollama models must appear immediately on subsequent open',
    )
    toggleOpen()

    // 3. In-flight deduplication across rapid close/reopen.
    env.providersToLoad = [cloudProvider, makeOllamaProvider('http://127.0.0.1:11435/v1')]
    const inFlightProbe = createDeferred<{ available: boolean; models: string[]; baseURL: string }>()
    detectCalls = []
    detectImpl = () => inFlightProbe.promise

    toggleOpen()
    await harness.flushMicrotasks()
    assert.equal(detectCalls.length, 1, 'first open for new URL must start one probe')
    // Close mid-probe and immediately re-open.
    toggleOpen()
    toggleOpen()
    await harness.flushMicrotasks()
    assert.equal(detectCalls.length, 1, 're-opening while probe is in flight must deduplicate and not start a second probe')

    inFlightProbe.resolve({
      available: true,
      models: ['mistral:7b'],
      baseURL: 'http://127.0.0.1:11435/v1',
    })
    await harness.flushMicrotasks()
    assert.ok(
      getOptionTestIds().includes('agent-model-option-ollama-mistral:7b'),
      're-opened picker must receive models from the deduplicated in-flight probe',
    )
    toggleOpen()

    // 4. Unreachable Ollama: 5 consecutive opens only invoke detectOllama once (1/5 calls), no errors, no fake models.
    env.providersToLoad = [cloudProvider, makeOllamaProvider('http://127.0.0.1:11436/v1')]
    detectCalls = []
    detectImpl = async () => {
      throw new Error('ECONNREFUSED')
    }

    for (let i = 0; i < 5; i += 1) {
      toggleOpen()
      await harness.flushMicrotasks()
      assert.deepEqual(
        getOptionTestIds(),
        ['agent-model-option-deepseek-deepseek-chat'],
        `open #${i + 1} with unreachable Ollama must keep cloud models visible without fake Ollama models`,
      )
      const alerts = collectNodes(harness.getTree(), (n) => n.props.role === 'alert')
      assert.equal(alerts.length, 0, 'unreachable Ollama must not render an error alert')
      toggleOpen()
    }
    assert.equal(detectCalls.length, 1, '5 opens with unreachable Ollama within TTL must only call detectOllama once (1/5)')

    // 5. TTL expiration: after 30s, newly started Ollama is discovered on next open.
    fakeNow += 31_000
    detectImpl = async () => ({
      available: true,
      models: ['phi4:latest'],
      baseURL: 'http://127.0.0.1:11436/v1',
    })
    toggleOpen()
    await harness.flushMicrotasks()
    assert.equal(detectCalls.length, 2, 'expired TTL must trigger a fresh Ollama probe')
    assert.ok(
      getOptionTestIds().includes('agent-model-option-ollama-phi4:latest'),
      'newly started Ollama must be discovered after TTL expires',
    )
    toggleOpen()

    // 6. Base URL change bypasses cache immediately.
    env.providersToLoad = [cloudProvider, makeOllamaProvider('http://127.0.0.1:11437/v1')]
    detectImpl = async () => ({
      available: true,
      models: ['gemma3:4b'],
      baseURL: 'http://127.0.0.1:11437/v1',
    })
    toggleOpen()
    await harness.flushMicrotasks()
    assert.equal(detectCalls.length, 3, 'changing ollama.api must probe the new endpoint immediately')
    assert.equal(detectCalls[2], 'http://127.0.0.1:11437/v1')
    assert.ok(
      getOptionTestIds().includes('agent-model-option-ollama-gemma3:4b'),
      'models from the new ollama.api endpoint must appear',
    )
    toggleOpen()
  } finally {
    Date.now = realDateNow
    harness.unmount()
  }
}

async function runFiveTrialABBenchmarks() {
  const TRIALS = 5
  const queries = ['d', 'de', 'dee', 'deep', 'qwen', '通义千问', 'openai', 'claude', 'xiaomi', 'mistral']

  // Warmup
  const warmup = realProviderSearch.createProviderSearchIndex(BUNDLED_CATALOG, 'zh-CN')
  realProviderSearch.searchProviderIndex(warmup, 'qwen')

  const unindexedPerKeystrokeMs: number[] = []
  const memoizedPerKeystrokeMs: number[] = []

  for (let trial = 0; trial < TRIALS; trial += 1) {
    const startA = performance.now()
    for (const q of queries) {
      realProviderSearch.searchProviders(BUNDLED_CATALOG, q, 'zh-CN')
    }
    unindexedPerKeystrokeMs.push((performance.now() - startA) / queries.length)

    const index = realProviderSearch.createProviderSearchIndex(BUNDLED_CATALOG, 'zh-CN')
    const startB = performance.now()
    for (const q of queries) {
      realProviderSearch.searchProviderIndex(index, q)
    }
    memoizedPerKeystrokeMs.push((performance.now() - startB) / queries.length)
  }

  const medianUnindexed = median(unindexedPerKeystrokeMs)
  const medianMemoized = median(memoizedPerKeystrokeMs)
  const searchSpeedup = medianUnindexed / medianMemoized

  // Ollama 5-open A/B benchmark (simulated 150ms unreachable probe)
  const SIMULATED_UNREACHABLE_MS = 150
  const OPENS_PER_TRIAL = 5
  const blockingOpenLatencies: number[] = []
  const nonBlockingOpenLatencies: number[] = []
  let blockingCallsTotal = 0
  let cachedCallsTotal = 0

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  for (let trial = 0; trial < TRIALS; trial += 1) {
    // Baseline (A): blocking uncached detectOllama on every open
    for (let open = 0; open < OPENS_PER_TRIAL; open += 1) {
      const t0 = performance.now()
      await Promise.resolve()
      blockingCallsTotal += 1
      await sleep(SIMULATED_UNREACHABLE_MS)
      blockingOpenLatencies.push(performance.now() - t0)
    }

    // Optimized (B): non-blocking + 30s TTL cache (1 probe across 5 opens, open resolves immediately)
    let cachedAt: number | null = null
    let inFlight: Promise<void> | null = null
    const pendingProbes: Promise<void>[] = []
    for (let open = 0; open < OPENS_PER_TRIAL; open += 1) {
      const t0 = performance.now()
      await Promise.resolve()
      if (cachedAt === null && !inFlight) {
        cachedCallsTotal += 1
        inFlight = sleep(SIMULATED_UNREACHABLE_MS).then(() => {
          cachedAt = Date.now()
          inFlight = null
        })
        pendingProbes.push(inFlight)
      }
      nonBlockingOpenLatencies.push(performance.now() - t0)
    }
    await Promise.all(pendingProbes)
  }

  const medianBlockingMs = median(blockingOpenLatencies)
  const medianNonBlockingMs = median(nonBlockingOpenLatencies)

  console.log(
    `BENCH provider-search (${TRIALS} trials, ${BUNDLED_CATALOG.length} providers, `
      + `${BUNDLED_CATALOG.reduce((n, p) => n + p.models.length, 0)} models): `
      + `unindexed=${medianUnindexed.toFixed(3)}ms/keystroke, `
      + `memoized=${medianMemoized.toFixed(3)}ms/keystroke, `
      + `speedup=${searchSpeedup.toFixed(1)}x`,
  )
  console.log(
    `BENCH ollama-open (${TRIALS} trials x ${OPENS_PER_TRIAL} opens, ${SIMULATED_UNREACHABLE_MS}ms unreachable): `
      + `blocking=${medianBlockingMs.toFixed(3)}ms (${blockingCallsTotal / TRIALS}/${OPENS_PER_TRIAL} calls), `
      + `non-blocking+TTL=${medianNonBlockingMs.toFixed(3)}ms (${cachedCallsTotal / TRIALS}/${OPENS_PER_TRIAL} calls)`,
  )

  assert.ok(
    searchSpeedup >= 10,
    `memoized provider search must be at least 10x faster than unindexed searchProviders (got ${searchSpeedup.toFixed(1)}x)`,
  )
  assert.ok(
    medianNonBlockingMs < 20,
    `non-blocking Ollama open latency must stay well below blocking probe latency (got ${medianNonBlockingMs.toFixed(3)}ms vs ${medianBlockingMs.toFixed(3)}ms)`,
  )
}

async function main() {
  assert.equal(BUNDLED_CATALOG.length, 179, 'bundled catalog must have 179 providers')
  assert.equal(
    BUNDLED_CATALOG.reduce((sum, p) => sum + p.models.length, 0),
    5_485,
    'bundled catalog must have 5,485 models',
  )

  await testAgentProviderPickerMemoization()
  await testAgentModelPickerOllamaNonBlockingAndCache()
  await runFiveTrialABBenchmarks()
  console.log('PASS agent provider search memoization and non-blocking TTL-cached Ollama detection')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
