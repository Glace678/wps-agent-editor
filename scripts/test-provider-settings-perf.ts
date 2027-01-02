import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module from 'node:module'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import type { Root } from 'react-dom/client'
import catalog from '../src-tauri/resources/provider-catalog.json'
import type { AuthStatus, CustomProviderConfig, ProviderDefinition } from '../src/types/provider'

declare global {
  var __PROVIDER_SEARCH_INDEX_CALLS__: number
  var __PROVIDER_SEARCH_INDEX_POPULATED_CALLS__: number
  var __PROVIDER_SEARCH_INDEX_DURATIONS_MS__: number[]
  var __PROVIDER_LIST_PANEL_RENDERS__: number
  var IS_REACT_ACT_ENVIRONMENT: boolean
}

globalThis.__PROVIDER_SEARCH_INDEX_CALLS__ = 0
globalThis.__PROVIDER_SEARCH_INDEX_POPULATED_CALLS__ = 0
globalThis.__PROVIDER_SEARCH_INDEX_DURATIONS_MS__ = []
globalThis.__PROVIDER_LIST_PANEL_RENDERS__ = 0
globalThis.IS_REACT_ACT_ENVIRONMENT = true

// Instrument createProviderSearchIndex and ProviderListPanel via Module._load
// without modifying production source files, so the same regression suite can
// run on both the baseline commit (old-red) and the patched commit (new-green).
const moduleInternals = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown
}
const origLoad = moduleInternals._load
const wrappedExportsCache = new WeakMap<object, object>()

moduleInternals._load = function instrumentedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request === '@/lib/provider-logos' || request.endsWith('/lib/provider-logos') || request.endsWith('/lib/provider-logos.ts')) {
    return {
      resolveProviderLogoAsset: () => null,
      loadProviderLogoAsset: async () => null,
    }
  }

  const loaded = origLoad.call(this, request, parent, isMain)
  if (!loaded || typeof loaded !== 'object') return loaded

  if (request === '@/lib/provider-search' || request.endsWith('/lib/provider-search') || request.endsWith('/lib/provider-search.ts')) {
    const cached = wrappedExportsCache.get(loaded)
    if (cached) return cached
    const original = (loaded as { createProviderSearchIndex?: (...args: unknown[]) => unknown }).createProviderSearchIndex
    if (typeof original === 'function') {
      const wrapped = {
        ...loaded,
        createProviderSearchIndex(providers: unknown, language?: unknown) {
          const start = performance.now()
          const res = original(providers, language)
          const elapsed = performance.now() - start
          globalThis.__PROVIDER_SEARCH_INDEX_CALLS__ += 1
          if (Array.isArray(providers) && providers.length > 0) {
            globalThis.__PROVIDER_SEARCH_INDEX_POPULATED_CALLS__ += 1
            globalThis.__PROVIDER_SEARCH_INDEX_DURATIONS_MS__.push(elapsed)
          }
          return res
        },
      }
      wrappedExportsCache.set(loaded, wrapped)
      return wrapped
    }
  }

  if (
    request.endsWith('/ProviderListPanel')
    || request.endsWith('/ProviderListPanel.tsx')
    || request === './provider-settings/ProviderListPanel'
  ) {
    const cached = wrappedExportsCache.get(loaded)
    if (cached) return cached
    const origPanel = (loaded as { ProviderListPanel?: unknown }).ProviderListPanel
    if (origPanel) {
      let wrappedPanel: unknown = origPanel
      if (typeof origPanel === 'function') {
        const fn = origPanel as (props: unknown) => unknown
        wrappedPanel = function InstrumentedProviderListPanel(props: unknown) {
          globalThis.__PROVIDER_LIST_PANEL_RENDERS__ += 1
          return fn(props)
        }
      } else if (
        typeof origPanel === 'object'
        && origPanel !== null
        && (origPanel as { $$typeof?: symbol; type?: unknown }).$$typeof === Symbol.for('react.memo')
        && typeof (origPanel as { type?: unknown }).type === 'function'
      ) {
        const memoObj = origPanel as {
          type: (props: unknown) => unknown
          compare?: ((prev: unknown, next: unknown) => boolean) | null
        }
        const inner = memoObj.type
        const instrumentedInner = function InstrumentedProviderListPanel(props: unknown) {
          globalThis.__PROVIDER_LIST_PANEL_RENDERS__ += 1
          return inner(props)
        }
        wrappedPanel = React.memo(instrumentedInner as React.FC<Record<string, unknown>>, memoObj.compare ?? undefined)
      }
      const wrapped = { ...loaded, ProviderListPanel: wrappedPanel }
      wrappedExportsCache.set(loaded, wrapped)
      return wrapped
    }
  }

  return loaded
}

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  const { window } = dom
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLButtonElement: window.HTMLButtonElement,
    Node: window.Node,
    Element: window.Element,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    MouseEvent: window.MouseEvent,
    MutationObserver: window.MutationObserver,
    localStorage: window.localStorage,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    ResizeObserver: class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  })
  Object.defineProperty(globalThis, 'navigator', {
    value: window.navigator,
    configurable: true,
  })
  return dom
}

/**
 * Build a deterministic 175-provider / 5,425-model catalog from the bundled
 * provider catalog so benchmark figures match the 175 / 5,425 baseline scale.
 */
function buildBenchmarkCatalog(): ProviderDefinition[] {
  const full = catalog as ProviderDefinition[]
  const targetProviders = 175
  const targetModels = 5425

  // Ensure deepseek is always first so ProviderSettings' default selectedId exists.
  const deepseek = full.find((p) => p.id === 'deepseek')
  assert.ok(deepseek, 'bundled catalog must include deepseek')
  const rest = full.filter((p) => p.id !== 'deepseek')
  const selected = [deepseek, ...rest.slice(0, targetProviders - 1)].map((p) => ({
    ...p,
    env: [...p.env],
    models: p.models.map((m) => ({ ...m })),
  }))

  let totalModels = selected.reduce((sum, p) => sum + p.models.length, 0)
  // Trim models from the end if the bundled catalog has more than 5,425 models
  // across the 175 providers, or pad if fewer.
  for (let i = selected.length - 1; i >= 0 && totalModels > targetModels; i -= 1) {
    const excess = totalModels - targetModels
    const removable = Math.max(0, selected[i].models.length - 1)
    const cut = Math.min(excess, removable)
    if (cut > 0) {
      selected[i].models = selected[i].models.slice(0, selected[i].models.length - cut)
      totalModels -= cut
    }
  }
  while (totalModels < targetModels) {
    const idx = totalModels
    selected[selected.length - 1].models.push({
      id: `synthetic-model-${idx}`,
      name: `Synthetic Model ${idx}`,
    })
    totalModels += 1
  }

  return selected
}

function cloneProviders(list: readonly ProviderDefinition[]): ProviderDefinition[] {
  return list.map((p) => ({
    ...p,
    env: [...p.env],
    models: p.models.map((m) => ({ ...m })),
  }))
}

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')
  descriptor?.set?.call(input, value)
  input.dispatchEvent(new window.Event('input', { bubbles: true }))
  input.dispatchEvent(new window.Event('change', { bubbles: true }))
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

function percentile(sorted: readonly number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]
}

function resetCounters(): void {
  globalThis.__PROVIDER_SEARCH_INDEX_CALLS__ = 0
  globalThis.__PROVIDER_SEARCH_INDEX_POPULATED_CALLS__ = 0
  globalThis.__PROVIDER_SEARCH_INDEX_DURATIONS_MS__ = []
  globalThis.__PROVIDER_LIST_PANEL_RENDERS__ = 0
}

async function main() {
  const benchmarkOnly = process.argv.includes('--benchmark-only')
  const dom = setupDom()

  const { createRoot } = await import('react-dom/client')
  const { desktopApi } = await import('../src/platform')
  const {
    getCachedProviderCatalog,
    invalidateProviderCatalog,
  } = await import('../src/lib/provider-catalog-cache')
  const providerSettingsModulePath = '../src/components/agent/ProviderSettings'
  const { ProviderSettings } = await import(providerSettingsModulePath) as {
    ProviderSettings: React.ComponentType<{ onClose: () => void }>
  }

  const benchmarkCatalog = buildBenchmarkCatalog()
  const modelCount = benchmarkCatalog.reduce((sum, p) => sum + p.models.length, 0)
  assert.equal(benchmarkCatalog.length, 175)
  assert.equal(modelCount, 5425)

  const defaultAuth: Record<string, AuthStatus> = {
    deepseek: { configured: true, type: 'api' },
  }

  // Track desktopApi calls for behavioral assertions.
  let savedBaseURLCalls: Array<{ id: string; url: string }> = []
  let savedKeyCalls: Array<{ id: string; key: string }> = []
  let savedCustomCalls: CustomProviderConfig[] = []
  let listCalls: Array<{ forceRefresh?: boolean }> = []
  let activeCatalog: ProviderDefinition[] = benchmarkCatalog

  desktopApi.providers.list = async (forceRefresh?: boolean) => {
    listCalls.push({ forceRefresh })
    return cloneProviders(activeCatalog)
  }
  desktopApi.providers.auth.getAll = async () => ({ ...defaultAuth })
  desktopApi.providers.setBaseURL = async (id: string, url: string) => {
    savedBaseURLCalls.push({ id, url })
    activeCatalog = activeCatalog.map((p) => (
      p.id === id
        ? {
            ...p,
            defaultApi: p.defaultApi ?? p.api,
            api: url || p.defaultApi || p.api,
            isApiOverridden: Boolean(url),
          }
        : p
    ))
    return { success: true }
  }
  desktopApi.providers.auth.set = async (id: string, key: string) => {
    savedKeyCalls.push({ id, key })
    return { success: true }
  }
  desktopApi.providers.auth.remove = async () => ({ success: true })
  desktopApi.providers.custom.save = async (provider: CustomProviderConfig) => {
    savedCustomCalls.push(provider)
    const nextProvider: ProviderDefinition = {
      id: provider.id,
      name: provider.name,
      api: provider.baseURL,
      env: [],
      npm: '@ai-sdk/openai-compatible',
      protocol: provider.protocol,
      defaultModel: provider.defaultModel,
      models: provider.models ?? [{ id: provider.defaultModel, name: provider.defaultModel }],
      isCustom: true,
    }
    activeCatalog = [...activeCatalog.filter((item) => item.id !== provider.id), nextProvider]
    return [...savedCustomCalls]
  }

  const mountModal = async (): Promise<{ container: HTMLDivElement; root: Root }> => {
    const container = dom.window.document.createElement('div')
    dom.window.document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(ProviderSettings, { onClose: () => {} }))
      await flushMicrotasks(12)
    })
    return { container, root }
  }

  const unmountModal = async (container: HTMLDivElement, root: Root): Promise<void> => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }

  // 1. A/B Benchmark: 9 trials of cold mount index-build latency over 175 providers / 5,425 models.
  const TRIALS = 9
  const trialTotalsMs: number[] = []
  const trialBuildCounts: number[] = []
  for (let trial = 0; trial < TRIALS; trial += 1) {
    invalidateProviderCatalog()
    activeCatalog = benchmarkCatalog
    listCalls = []
    resetCounters()
    const { container, root } = await mountModal()
    const totalIndexMs = globalThis.__PROVIDER_SEARCH_INDEX_DURATIONS_MS__.reduce((a, b) => a + b, 0)
    trialTotalsMs.push(totalIndexMs)
    trialBuildCounts.push(globalThis.__PROVIDER_SEARCH_INDEX_POPULATED_CALLS__)
    await unmountModal(container, root)
  }
  const sortedTotals = [...trialTotalsMs].sort((a, b) => a - b)
  const medianMs = percentile(sortedTotals, 50)
  const p95Ms = percentile(sortedTotals, 95)
  const minMs = sortedTotals[0]
  console.log(
    `BENCHMARK mount index-build (${TRIALS} trials, 175 providers, 5425 models): `
      + `builds=${trialBuildCounts[0]}, median=${medianMs.toFixed(3)}ms, p95=${p95Ms.toFixed(3)}ms, min=${minMs.toFixed(3)}ms`,
  )

  if (benchmarkOnly) {
    invalidateProviderCatalog()
    dom.window.close()
    return
  }

  // 2. Regression assertion 1: First cold mount triggers exactly 1 non-forced
  //    desktopApi.providers.list call and 1 createProviderSearchIndex call.
  invalidateProviderCatalog()
  activeCatalog = benchmarkCatalog
  listCalls = []
  resetCounters()
  const { container, root } = await mountModal()

  assert.equal(
    listCalls.length,
    1,
    `Expected exactly 1 desktopApi.providers.list call on cold mount, got ${listCalls.length}`,
  )
  assert.notEqual(
    listCalls[0].forceRefresh,
    true,
    'Cold mount must not issue a forced desktopApi.providers.list(true) call',
  )
  assert.equal(
    globalThis.__PROVIDER_SEARCH_INDEX_CALLS__,
    1,
    `Expected exactly 1 createProviderSearchIndex call on cold mount, got ${globalThis.__PROVIDER_SEARCH_INDEX_CALLS__}`,
  )
  assert.equal(
    globalThis.__PROVIDER_SEARCH_INDEX_POPULATED_CALLS__,
    1,
    `Expected exactly 1 populated createProviderSearchIndex call on cold mount, got ${globalThis.__PROVIDER_SEARCH_INDEX_POPULATED_CALLS__}`,
  )
  assert.ok(
    getCachedProviderCatalog(),
    'ProviderSettings mount must populate shared provider-catalog-cache',
  )

  // 3. Regression assertion 2: Zero ProviderListPanel re-renders across 10 baseURL
  //    and 10 apiKey keystrokes.
  const modalRoot = dom.window.document.body
  const baseUrlInput = modalRoot.querySelector('[data-testid="provider-base-url"]') as HTMLInputElement | null
  const apiKeyInput = modalRoot.querySelector('[data-testid="provider-api-key"]') as HTMLInputElement | null
  assert.ok(baseUrlInput, 'provider-base-url input must be rendered')
  assert.ok(apiKeyInput, 'provider-api-key input must be rendered')

  const rendersBeforeTyping = globalThis.__PROVIDER_LIST_PANEL_RENDERS__
  const baseDraftPrefix = 'https://proxy.example.com/v'
  for (let i = 0; i < 10; i += 1) {
    await act(async () => {
      setNativeInputValue(baseUrlInput, `${baseDraftPrefix}${i}`)
    })
  }
  const rendersAfterBaseUrl = globalThis.__PROVIDER_LIST_PANEL_RENDERS__ - rendersBeforeTyping
  assert.equal(
    rendersAfterBaseUrl,
    0,
    `Expected 0 ProviderListPanel re-renders across 10 baseURL keystrokes, got ${rendersAfterBaseUrl}`,
  )

  for (let i = 0; i < 10; i += 1) {
    await act(async () => {
      setNativeInputValue(apiKeyInput, `test-key-${i}`)
    })
  }
  const rendersAfterApiKey = globalThis.__PROVIDER_LIST_PANEL_RENDERS__ - rendersBeforeTyping
  assert.equal(
    rendersAfterApiKey,
    0,
    `Expected 0 ProviderListPanel re-renders across 10 baseURL + 10 apiKey keystrokes, got ${rendersAfterApiKey}`,
  )

  // 4. Behavioral edge cases: Save Base URL, Reset Base URL, Save API Key, switch selectedId, and Save Custom Provider.
  savedBaseURLCalls = []
  const listCallsBeforeBaseUrlSave = listCalls.length
  const indexBuildsBeforeBaseUrlSave = globalThis.__PROVIDER_SEARCH_INDEX_POPULATED_CALLS__
  const saveBaseUrlBtn = modalRoot.querySelector('[data-testid="provider-save-base-url"]') as HTMLButtonElement | null
  assert.ok(saveBaseUrlBtn, 'save base URL button must exist')
  await act(async () => {
    saveBaseUrlBtn.click()
    await flushMicrotasks(10)
  })
  assert.equal(savedBaseURLCalls.length, 1, 'saving base URL should invoke desktopApi.providers.setBaseURL')
  assert.equal(savedBaseURLCalls[0].url, `${baseDraftPrefix}9`)
  assert.equal(
    listCalls.length,
    listCallsBeforeBaseUrlSave + 1,
    'saving base URL should trigger a forced catalog refresh',
  )
  assert.equal(
    listCalls[listCalls.length - 1].forceRefresh,
    true,
    'saving base URL should pass forceRefresh=true to desktopApi.providers.list',
  )
  assert.equal(
    globalThis.__PROVIDER_SEARCH_INDEX_POPULATED_CALLS__,
    indexBuildsBeforeBaseUrlSave + 1,
    'saving base URL should rebuild the provider search index with refreshed catalog data',
  )
  assert.equal(
    getCachedProviderCatalog()?.find((provider) => provider.id === 'deepseek')?.api,
    `${baseDraftPrefix}9`,
    'shared catalog cache should reflect the updated base URL',
  )
  assert.ok(
    modalRoot.querySelector('[data-testid="provider-base-url-saved"]'),
    'saved indicator should remain visible after saving base URL',
  )

  // Reset Base URL should clear saved indicator and restore defaultApi.
  const resetBaseUrlBtn = modalRoot.querySelector('[data-testid="provider-reset-base-url"]') as HTMLButtonElement | null
  assert.ok(resetBaseUrlBtn, 'reset base URL button must exist')
  await act(async () => {
    resetBaseUrlBtn.click()
    await flushMicrotasks(10)
  })
  assert.equal(
    Boolean(modalRoot.querySelector('[data-testid="provider-base-url-saved"]')),
    false,
    'saved indicator should clear after resetting base URL',
  )

  // Save API key should submit draft and clear local apiKey input.
  savedKeyCalls = []
  const saveKeyBtn = modalRoot.querySelector('[data-testid="provider-save-key"]') as HTMLButtonElement | null
  assert.ok(saveKeyBtn, 'save key button must exist')
  await act(async () => {
    saveKeyBtn.click()
    await flushMicrotasks(10)
  })
  assert.equal(savedKeyCalls.length, 1, 'saving API key should invoke desktopApi.providers.auth.set')
  assert.equal(savedKeyCalls[0].key, 'test-key-9')
  assert.equal(apiKeyInput.value, '', 'apiKey draft should clear after successful save')

  // Switching selectedId should reset draft baseURL and apiKey.
  await act(async () => {
    setNativeInputValue(baseUrlInput, 'https://unsaved-draft.example.com')
    setNativeInputValue(apiKeyInput, 'test-unsaved-draft')
  })
  const secondProvider = benchmarkCatalog[1]
  const secondOption = modalRoot.querySelector(`[data-testid="provider-option-${secondProvider.id}"]`) as HTMLElement | null
  assert.ok(secondOption, 'second provider option must exist')
  await act(async () => {
    secondOption.click()
    await flushMicrotasks(6)
  })
  assert.equal(baseUrlInput.value, secondProvider.api || '', 'baseURL should sync to newly selected provider')
  assert.equal(apiKeyInput.value, '', 'apiKey draft should reset when switching selectedId')

  // Creating a custom provider should force-refresh the catalog and rebuild the index.
  savedCustomCalls = []
  const listCallsBeforeCustomSave = listCalls.length
  const indexBuildsBeforeCustomSave = globalThis.__PROVIDER_SEARCH_INDEX_POPULATED_CALLS__
  const addCustomBtn = modalRoot.querySelector('[data-testid="add-custom-provider"]') as HTMLButtonElement | null
  assert.ok(addCustomBtn, 'add-custom-provider button must exist')
  await act(async () => {
    addCustomBtn.click()
    await flushMicrotasks(6)
  })
  const customBaseUrlInput = modalRoot.querySelector('[data-testid="custom-provider-base-url"]') as HTMLInputElement | null
  const customModelInput = modalRoot.querySelector('[data-testid="custom-provider-default-model"]') as HTMLInputElement | null
  const createCustomBtn = modalRoot.querySelector('[data-testid="custom-provider-create"]') as HTMLButtonElement | null
  assert.ok(customBaseUrlInput && customModelInput && createCustomBtn, 'custom provider form inputs must exist')
  await act(async () => {
    setNativeInputValue(customBaseUrlInput, 'https://custom-gateway.example.com/v1')
    setNativeInputValue(customModelInput, 'custom-model-v1')
  })
  await act(async () => {
    createCustomBtn.click()
    await flushMicrotasks(12)
  })
  assert.equal(savedCustomCalls.length, 1, 'creating custom provider should invoke desktopApi.providers.custom.save')
  assert.equal(
    listCalls.length,
    listCallsBeforeCustomSave + 1,
    'saving custom provider should trigger a forced catalog refresh',
  )
  assert.equal(
    listCalls[listCalls.length - 1].forceRefresh,
    true,
    'saving custom provider should pass forceRefresh=true to desktopApi.providers.list',
  )
  assert.equal(
    globalThis.__PROVIDER_SEARCH_INDEX_POPULATED_CALLS__,
    indexBuildsBeforeCustomSave + 1,
    'saving custom provider should rebuild search index with newly created provider',
  )
  const createdCustomId = savedCustomCalls[0].id
  assert.ok(
    getCachedProviderCatalog()?.some((provider) => provider.id === createdCustomId),
    'shared catalog cache should include newly created custom provider',
  )
  assert.ok(
    modalRoot.querySelector(`[data-testid="provider-option-${createdCustomId}"]`),
    'provider list should render the newly created custom provider',
  )

  await unmountModal(container, root)

  // 5. Cache reuse on reopen within 60s TTL: unmounting without mutations retains
  //    shared cache and reopening triggers 0 extra desktopApi.providers.list calls.
  assert.ok(
    getCachedProviderCatalog(),
    'closing ProviderSettings without mutations must preserve shared provider-catalog-cache',
  )
  listCalls = []
  resetCounters()
  const warmMount = await mountModal()
  assert.equal(
    listCalls.length,
    0,
    `Expected 0 desktopApi.providers.list calls when reopening ProviderSettings within 60s TTL, got ${listCalls.length}`,
  )
  assert.equal(
    globalThis.__PROVIDER_SEARCH_INDEX_CALLS__,
    1,
    `Expected exactly 1 createProviderSearchIndex call on warm reopen, got ${globalThis.__PROVIDER_SEARCH_INDEX_CALLS__}`,
  )
  assert.equal(
    globalThis.__PROVIDER_SEARCH_INDEX_POPULATED_CALLS__,
    1,
    `Expected exactly 1 populated createProviderSearchIndex call on warm reopen, got ${globalThis.__PROVIDER_SEARCH_INDEX_POPULATED_CALLS__}`,
  )
  assert.ok(
    dom.window.document.body.querySelector('[data-testid="provider-option-deepseek"]'),
    'warm reopen should render cached providers immediately',
  )
  await unmountModal(warmMount.container, warmMount.root)
  assert.ok(
    getCachedProviderCatalog(),
    'closing warm ProviderSettings without mutations must still preserve shared provider-catalog-cache',
  )

  // 6. Contract check: AgentSidebar onClose for ProviderSettings must not unconditionally
  //    call invalidateProviderCatalog().
  const agentSidebarSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/agent/AgentSidebar.tsx'),
    'utf8',
  )
  assert.equal(
    agentSidebarSource.includes('invalidateProviderCatalog'),
    false,
    'AgentSidebar.tsx must not unconditionally call invalidateProviderCatalog when closing ProviderSettings',
  )

  invalidateProviderCatalog()
  dom.window.close()
  console.log('PASS provider settings performance and isolation regressions')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
