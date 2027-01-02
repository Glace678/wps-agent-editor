/**
 * Regression tests for:
 * 1. AgentModelPicker Ollama negative-cache recovery (short TTL <= 2s + immediate
 *    invalidation on onProviderCatalogMutated / base URL update).
 * 2. AgentModelPicker Ollama 30s positive-cache TTL preservation, in-flight
 *    deduplication, and generation guard against stale responses.
 * 3. AgentModelPicker Ollama LRU entry cap (32 entries) and global cache-lifecycle
 *    eviction/clearing via registerCacheEvictionParticipant.
 * 4. AgentReasoningPicker subscription to onProviderCatalogMutated so editing a
 *    custom provider's protocol reloads the provider definition via loadProviderById
 *    even when providerId and model stay unchanged, and normalizes invalid selections.
 */
import assert from 'node:assert/strict'
import Module from 'node:module'
import { JSDOM } from 'jsdom'
import type { AgentReasoningSelection } from '../src/types/agent'
import type { CustomProviderConfig, ProviderDefinition } from '../src/types/provider'

const moduleInternals = Module as unknown as {
  _extensions: Record<string, (mod: { exports: unknown }, filename: string) => void>
  _load: (request: string, parent: unknown, isMain: boolean) => unknown
}
for (const ext of ['.svg', '.png', '.jpg', '.jpeg', '.webp', '.css']) {
  moduleInternals._extensions[ext] = (mod, filename) => {
    mod.exports = filename
  }
}
const origModuleLoad = moduleInternals._load
moduleInternals._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request.endsWith('/lib/provider-logos') || request === '@/lib/provider-logos') {
    return {
      getProviderLogo: () => null,
      resolveProviderLogo: () => null,
      resolveProviderLogoAsset: () => null,
      loadProviderLogoAsset: async () => null,
    }
  }
  return origModuleLoad.call(this, request, parent, isMain)
}

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://127.0.0.1/',
})
const { window: jsdomWindow } = dom

Object.defineProperty(globalThis, 'window', { value: jsdomWindow, configurable: true, writable: true })
Object.defineProperty(globalThis, 'document', { value: jsdomWindow.document, configurable: true, writable: true })
Object.defineProperty(globalThis, 'navigator', { value: jsdomWindow.navigator, configurable: true, writable: true })
Object.defineProperty(globalThis, 'HTMLElement', { value: jsdomWindow.HTMLElement, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Element', { value: jsdomWindow.Element, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Node', { value: jsdomWindow.Node, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Event', { value: jsdomWindow.Event, configurable: true, writable: true })
Object.defineProperty(globalThis, 'KeyboardEvent', { value: jsdomWindow.KeyboardEvent, configurable: true, writable: true })
Object.defineProperty(globalThis, 'MouseEvent', { value: jsdomWindow.MouseEvent, configurable: true, writable: true })
Object.defineProperty(globalThis, 'CustomEvent', { value: jsdomWindow.CustomEvent, configurable: true, writable: true })
Object.defineProperty(globalThis, 'getComputedStyle', { value: jsdomWindow.getComputedStyle.bind(jsdomWindow), configurable: true, writable: true })
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true, writable: true })
const mockRaf = (cb: FrameRequestCallback): number => setTimeout(() => cb(16), 0) as unknown as number
const mockCancelRaf = (id: number): void => clearTimeout(id as unknown as ReturnType<typeof setTimeout>)
Object.defineProperty(globalThis, 'requestAnimationFrame', { value: mockRaf, configurable: true, writable: true })
Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: mockCancelRaf, configurable: true, writable: true })
Object.defineProperty(jsdomWindow, 'requestAnimationFrame', { value: mockRaf, configurable: true, writable: true })
Object.defineProperty(jsdomWindow, 'cancelAnimationFrame', { value: mockCancelRaf, configurable: true, writable: true })

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.defineProperty(globalThis, 'ResizeObserver', { value: MockResizeObserver, configurable: true, writable: true })
Object.defineProperty(jsdomWindow, 'ResizeObserver', { value: MockResizeObserver, configurable: true, writable: true })
Object.defineProperty(jsdomWindow, 'matchMedia', {
  value: () => ({
    matches: false,
    media: '',
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  }),
  configurable: true,
  writable: true,
})

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function runTests() {
  const React = await import('react')
  const { act } = React
  const { createRoot } = await import('react-dom/client')

  const tooltipPath = '../src/components/ui/tooltip'
  const modelPickerPath = '../src/components/agent/AgentModelPicker'
  const configDialogPath = '../src/components/agent/AgentConfigDialog'
  const ollamaCachePath = '../src/lib/ollama-detect-cache'
  const reasoningPickerPath = '../src/components/agent/AgentReasoningPicker'
  const platformPath = '../src/platform'
  const cacheLifecyclePath = '../src/lib/cache-lifecycle'
  const catalogCachePath = '../src/lib/provider-catalog-cache'
  const agentReasoningPath = '../src/lib/agent-reasoning'

  const { TooltipProvider } = await import(tooltipPath)
  const {
    AgentModelPicker,
    OLLAMA_DETECT_CACHE_MAX_ENTRIES,
    OLLAMA_DETECT_CACHE_TTL_MS,
    OLLAMA_DETECT_NEGATIVE_CACHE_TTL_MS,
    detectOllamaWithCache,
    evictIdleOllamaDetectCache,
    getCachedOllamaDetection,
    getOllamaDetectCacheSize,
    invalidateOllamaDetectCache,
  } = await import(modelPickerPath)
  const { AgentConfigDialog } = await import(configDialogPath)
  const directOllamaCache = await import(ollamaCachePath)
  const { AgentReasoningPicker } = await import(reasoningPickerPath)
  const { configureTauriBindings, DESKTOP_COMMANDS, desktopApi } = await import(platformPath)
  const {
    clearAllRegisteredCaches,
    evictIdleCaches,
    getRegisteredCacheParticipantIds,
  } = await import(cacheLifecyclePath)
  const { invalidateProviderCatalog, loadProviderCatalog } = await import(catalogCachePath)
  const { resolveAgentReasoningProfile } = await import(agentReasoningPath)

  const providersApi = desktopApi.providers as unknown as {
    list: () => Promise<ProviderDefinition[]>
    get: (id: string) => Promise<ProviderDefinition | null>
    detectOllama: (api?: string) => Promise<{ available: boolean; models: string[]; baseURL: string }>
    auth: {
      getAll: () => Promise<Record<string, { configured: boolean; type: string }>>
    }
  }

  const origProvidersList = providersApi.list
  const origProvidersGet = providersApi.get
  const origDetectOllama = providersApi.detectOllama
  const origAuthGetAll = providersApi.auth.getAll
  const realDateNow = Date.now

  const container = document.getElementById('root')!

  try {
    // -------------------------------------------------------------------------
    // Test 1: Negative cache TTL <= 2s, positive cache TTL === 30s, LRU cap 32
    // -------------------------------------------------------------------------
    {
      let fakeNow = 1_750_000_000_000
      Date.now = () => fakeNow
      invalidateOllamaDetectCache()

      assert.equal(OLLAMA_DETECT_CACHE_TTL_MS, 30_000, 'positive Ollama cache TTL must stay 30s')
      assert.ok(
        OLLAMA_DETECT_NEGATIVE_CACHE_TTL_MS <= 2_000,
        'negative Ollama cache TTL must be at most 2 seconds',
      )
      assert.equal(OLLAMA_DETECT_CACHE_MAX_ENTRIES, 32, 'Ollama cache cap must be 32 entries')

      // Failed detection expires within 2 seconds instead of 30 seconds
      const endpoint = 'http://127.0.0.1:11434/v1'
      let probeCount = 0
      const negResult = await detectOllamaWithCache(endpoint, async () => {
        probeCount += 1
        return { available: false, models: [] }
      })
      assert.equal(negResult.available, false)
      assert.equal(probeCount, 1)

      fakeNow += OLLAMA_DETECT_NEGATIVE_CACHE_TTL_MS
      assert.equal(
        getCachedOllamaDetection(endpoint),
        null,
        'negative detection must expire after short negative TTL (<= 2s)',
      )

      // Successful detection remains cached for 30s
      const posResult = await detectOllamaWithCache(endpoint, async () => {
        probeCount += 1
        return { available: true, models: ['llama3.2:latest'] }
      })
      assert.equal(posResult.available, true)
      assert.equal(probeCount, 2)

      fakeNow += 15_000
      assert.deepEqual(
        getCachedOllamaDetection(endpoint),
        { available: true, models: ['llama3.2:latest'] },
        'positive detection must remain cached within 30s TTL',
      )

      fakeNow += 15_000
      assert.equal(
        getCachedOllamaDetection(endpoint),
        null,
        'positive detection must expire after 30s TTL',
      )

      // LRU bounding: write 55 entries, access entry 0 to keep it hot, verify cap <= 32
      invalidateOllamaDetectCache()
      for (let i = 0; i < 32; i += 1) {
        fakeNow += 10
        await detectOllamaWithCache(`http://127.0.0.1:${20000 + i}/v1`, async () => ({
          available: true,
          models: [`model-${i}`],
        }))
      }
      assert.equal(getOllamaDetectCacheSize(), 32)
      // Touch entry 0 so entry 1 becomes the LRU entry
      fakeNow += 10
      assert.ok(getCachedOllamaDetection('http://127.0.0.1:20000/v1'))

      // Insert 1 more entry -> evicts entry 1, keeps entry 0
      fakeNow += 10
      await detectOllamaWithCache('http://127.0.0.1:20032/v1', async () => ({
        available: true,
        models: ['model-32'],
      }))
      assert.equal(getOllamaDetectCacheSize(), 32, 'cache size must never exceed LRU cap')
      assert.ok(
        getCachedOllamaDetection('http://127.0.0.1:20000/v1'),
        'recently accessed entry must be retained by LRU policy',
      )
      assert.equal(
        getCachedOllamaDetection('http://127.0.0.1:20001/v1'),
        null,
        'least recently used entry must be evicted when cap is exceeded',
      )

      // Write 20 more entries -> still capped at 32
      for (let i = 33; i < 53; i += 1) {
        fakeNow += 10
        await detectOllamaWithCache(`http://127.0.0.1:${20000 + i}/v1`, async () => ({
          available: true,
          models: [`model-${i}`],
        }))
      }
      assert.equal(getOllamaDetectCacheSize(), 32, 'cache size must remain bounded at 32 after 53 writes')

      // Global cache-lifecycle registration, idle eviction, and clearAllRegisteredCaches
      assert.ok(
        getRegisteredCacheParticipantIds().includes('ollamaDetectCache'),
        'ollamaDetectCache must be registered with registerCacheEvictionParticipant',
      )
      const idleEvicted = evictIdleOllamaDetectCache(5_000, fakeNow + 10_000)
      assert.equal(idleEvicted, 32, 'evictIdleOllamaDetectCache must evict idle entries')
      assert.equal(getOllamaDetectCacheSize(), 0)

      await detectOllamaWithCache('http://127.0.0.1:21000/v1', async () => ({
        available: true,
        models: ['qwen2.5:7b'],
      }))
      assert.equal(getOllamaDetectCacheSize(), 1)
      assert.equal(evictIdleCaches(60_000, fakeNow + 1_000), 0, 'fresh entry must not be evicted before maxAgeMs')
      clearAllRegisteredCaches()
      assert.equal(getOllamaDetectCacheSize(), 0, 'clearAllRegisteredCaches must empty ollamaDetectCache')

      Date.now = realDateNow
      console.log('PASS  Ollama cache short negative TTL, 30s positive TTL, LRU cap, and cache-lifecycle eviction')
    }

    // -------------------------------------------------------------------------
    // Test 2: In-flight deduplication + generation guard on catalog mutation
    // -------------------------------------------------------------------------
    {
      invalidateOllamaDetectCache()
      const endpoint = 'http://127.0.0.1:11438/v1'
      const staleDeferred = createDeferred<{ available: boolean; models: string[] }>()
      const freshDeferred = createDeferred<{ available: boolean; models: string[] }>()
      let probeCalls = 0

      const p1 = detectOllamaWithCache(endpoint, () => {
        probeCalls += 1
        return staleDeferred.promise
      })
      const p2 = detectOllamaWithCache(endpoint, () => {
        probeCalls += 1
        return freshDeferred.promise
      })
      assert.equal(p1, p2, 'concurrent probes for the same endpoint must deduplicate')
      assert.equal(probeCalls, 1)

      // Mutating provider catalog (via setBaseURL) invalidates generation and clears in-flight map
      configureTauriBindings({
        invoke: async <T>(command: string): Promise<T> => {
          if (command === DESKTOP_COMMANDS.providers.setBaseURL) {
            return { success: true } as T
          }
          throw new Error(`Unexpected command: ${command}`)
        },
      })
      try {
        await desktopApi.providers.setBaseURL('ollama', endpoint)
      } finally {
        configureTauriBindings(undefined)
      }

      // Start a fresh probe after invalidation
      const pFresh = detectOllamaWithCache(endpoint, () => {
        probeCalls += 1
        return freshDeferred.promise
      })
      assert.notEqual(pFresh, p1, 'probe after catalog mutation must not reuse stale in-flight promise')
      assert.equal(probeCalls, 2)

      // Fresh resolves first, then stale resolves later and must NOT overwrite fresh cache
      freshDeferred.resolve({ available: true, models: ['fresh-model:latest'] })
      assert.deepEqual(await pFresh, { available: true, models: ['fresh-model:latest'] })

      staleDeferred.resolve({ available: false, models: [] })
      await p1
      assert.deepEqual(
        getCachedOllamaDetection(endpoint),
        { available: true, models: ['fresh-model:latest'] },
        'stale in-flight response from previous generation must not overwrite newer cache entry',
      )
      console.log('PASS  Ollama in-flight deduplication and generation guard across catalog mutation')
    }

    // -------------------------------------------------------------------------
    // Test 3: AgentModelPicker immediate recovery after failed probe + baseURL mutation
    // -------------------------------------------------------------------------
    {
      invalidateProviderCatalog()
      invalidateOllamaDetectCache()

      let ollamaUrl = 'http://127.0.0.1:11439/v1'
      let ollamaRunning = false
      let detectCalls = 0

      const cloudProvider: ProviderDefinition = {
        id: 'deepseek',
        name: 'DeepSeek',
        api: 'https://api.deepseek.com/v1',
        npm: '@ai-sdk/openai-compatible',
        env: ['DEEPSEEK_API_KEY'],
        protocol: 'openai-compatible',
        models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
      }
      const makeOllama = (): ProviderDefinition => ({
        id: 'ollama',
        name: 'Ollama',
        api: ollamaUrl,
        npm: '@ai-sdk/openai-compatible',
        env: [],
        protocol: 'openai-compatible',
        isLocal: true,
        models: [],
      })

      providersApi.list = async () => [cloudProvider, makeOllama()]
      providersApi.auth.getAll = async () => ({ deepseek: { configured: true, type: 'api' } })
      providersApi.detectOllama = async (api?: string) => {
        detectCalls += 1
        if (!ollamaRunning) throw new Error('ECONNREFUSED')
        return {
          available: true,
          models: ['llama3.2:latest'],
          baseURL: api ?? ollamaUrl,
        }
      }

      const root = createRoot(container)
      await act(async () => {
        root.render(
          React.createElement(
            TooltipProvider,
            null,
            React.createElement(AgentModelPicker, {
              providerId: 'deepseek',
              model: 'deepseek-chat',
              disabled: false,
              onSelect: async () => {},
              onConfigureProviders: () => {},
              onEditAgent: () => {},
            }),
          ),
        )
      })

      // First open: Ollama is down -> throws -> no Ollama models rendered
      const trigger = container.querySelector('[data-testid="agent-model-picker-trigger"]') as HTMLButtonElement
      assert.ok(trigger)
      await act(async () => {
        trigger.click()
      })
      assert.equal(detectCalls, 1)
      assert.equal(
        document.querySelector('[data-testid="agent-model-option-ollama-llama3.2:latest"]'),
        null,
      )

      // Close picker
      await act(async () => {
        trigger.click()
      })

      // User starts Ollama and updates baseURL (or saves provider settings) -> fires onProviderCatalogMutated
      ollamaRunning = true
      configureTauriBindings({
        invoke: async <T>(command: string): Promise<T> => {
          if (command === DESKTOP_COMMANDS.providers.setBaseURL) {
            return { success: true } as T
          }
          throw new Error(`Unexpected command: ${command}`)
        },
      })
      try {
        await desktopApi.providers.setBaseURL('ollama', ollamaUrl)
      } finally {
        configureTauriBindings(undefined)
      }
      assert.equal(getOllamaDetectCacheSize(), 0, 'provider catalog mutation must empty ollamaDetectCache')

      // Reopen picker immediately (0ms later): must probe fresh and render Ollama model
      await act(async () => {
        trigger.click()
      })
      assert.equal(detectCalls, 2, 'reopening picker after catalog mutation must probe Ollama immediately')
      assert.ok(
        document.querySelector('[data-testid="agent-model-option-ollama-llama3.2:latest"]'),
        'recovered Ollama model must be rendered immediately after reopen',
      )

      await act(async () => {
        root.unmount()
      })
      console.log('PASS  AgentModelPicker recovers immediately when Ollama starts or base URL mutates')
    }

    // -------------------------------------------------------------------------
    // Test 4: AgentReasoningPicker refreshes on onProviderCatalogMutated & normalizes
    // -------------------------------------------------------------------------
    {
      invalidateProviderCatalog()

      const customProviderId = 'custom-protocol-switch-test'
      const modelId = 'custom-claude-model'
      let currentProtocol: 'openai-compatible' | 'anthropic' = 'openai-compatible'
      let getProviderCalls = 0

      const buildCustomProvider = (): ProviderDefinition => ({
        id: customProviderId,
        name: 'Custom Gateway',
        api: 'https://gateway.example.com/v1',
        env: [],
        npm: currentProtocol === 'anthropic' ? '@ai-sdk/anthropic' : '@ai-sdk/openai-compatible',
        protocol: currentProtocol,
        isCustom: true,
        models: [
          {
            id: modelId,
            name: 'Custom Claude Model',
            reasoningOptions: currentProtocol === 'anthropic'
              ? [{ type: 'budget_tokens', min: 1_024, max: 32_768 }]
              : [{ type: 'toggle' }],
          },
        ],
      })

      // Sanity check transport mapping matches requirement: generic-toggle -> anthropic-budget
      const initialResolved = resolveAgentReasoningProfile(buildCustomProvider(), modelId)
      assert.equal(initialResolved.transport, 'generic-toggle')
      assert.equal(initialResolved.mode, 'toggle')

      providersApi.list = async () => [buildCustomProvider()]
      providersApi.get = async (id: string) => {
        getProviderCalls += 1
        return id === customProviderId ? buildCustomProvider() : null
      }

      // Warm catalog cache with initial openai-compatible custom provider
      await loadProviderCatalog({ force: true })

      const normalizedSelections: AgentReasoningSelection[] = []
      const root = createRoot(container)
      await act(async () => {
        root.render(
          React.createElement(
            TooltipProvider,
            null,
            React.createElement(AgentReasoningPicker, {
              providerId: customProviderId,
              model: modelId,
              value: { kind: 'enabled' },
              disabled: false,
              onSelect: async (selection: AgentReasoningSelection) => {
                normalizedSelections.push(selection)
              },
            }),
          ),
        )
      })

      assert.equal(getProviderCalls, 0, 'warm cache must avoid extra providers.get on mount')
      assert.equal(
        normalizedSelections.length,
        0,
        'value={kind:"enabled"} is valid under generic-toggle and must not be normalized yet',
      )
      const triggerBefore = container.querySelector('[data-testid="agent-reasoning-trigger"]') as HTMLButtonElement
      assert.ok(triggerBefore)
      assert.equal(triggerBefore.disabled, false)

      // Now mutate custom provider protocol from openai-compatible -> anthropic without changing providerId or model
      currentProtocol = 'anthropic'
      const updatedResolved = resolveAgentReasoningProfile(buildCustomProvider(), modelId)
      assert.equal(updatedResolved.transport, 'anthropic-budget')
      assert.equal(updatedResolved.mode, 'budget')

      const customConfig: CustomProviderConfig = {
        id: customProviderId,
        name: 'Custom Gateway',
        baseURL: 'https://gateway.example.com/v1',
        defaultModel: modelId,
        protocol: 'anthropic',
        createdAt: 1_788_000_000_000,
      }
      configureTauriBindings({
        invoke: async <T>(command: string): Promise<T> => {
          if (command === DESKTOP_COMMANDS.providers.customSave) {
            return {
              id: customConfig.id,
              name: customConfig.name,
              baseUrl: customConfig.baseURL,
              defaultModel: customConfig.defaultModel,
              protocol: customConfig.protocol,
              createdAt: customConfig.createdAt,
            } as T
          }
          if (command === DESKTOP_COMMANDS.providers.customList) {
            return [] as T
          }
          throw new Error(`Unexpected command: ${command}`)
        },
      })

      await act(async () => {
        try {
          await desktopApi.providers.custom.save(customConfig)
        } finally {
          configureTauriBindings(undefined)
        }
      })

      assert.equal(
        getProviderCalls,
        1,
        'AgentReasoningPicker must reload provider via loadProviderById after onProviderCatalogMutated even when providerId and model stay unchanged',
      )
      assert.ok(
        normalizedSelections.length >= 1,
        'switching from generic-toggle (enabled) to anthropic-budget must trigger normalization effect',
      )
      assert.deepEqual(
        normalizedSelections[normalizedSelections.length - 1],
        { kind: 'auto' },
        'invalidated { kind: "enabled" } selection must normalize to { kind: "auto" }',
      )

      await act(async () => {
        root.unmount()
      })
      console.log('PASS  AgentReasoningPicker refreshes on onProviderCatalogMutated and normalizes invalidated selection')
    }

    // -------------------------------------------------------------------------
    // Test 5: AgentModelPicker and AgentConfigDialog share the extracted
    // ollama-detect-cache module with zero duplicate IPC across components
    // -------------------------------------------------------------------------
    {
      assert.equal(
        detectOllamaWithCache,
        directOllamaCache.detectOllamaWithCache,
        'AgentModelPicker must re-export detectOllamaWithCache from @/lib/ollama-detect-cache',
      )
      assert.equal(
        getCachedOllamaDetection,
        directOllamaCache.getCachedOllamaDetection,
        'AgentModelPicker must re-export getCachedOllamaDetection from @/lib/ollama-detect-cache',
      )

      invalidateProviderCatalog()
      invalidateOllamaDetectCache()

      const sharedOllamaUrl = 'http://127.0.0.1:11440/v1'
      let sharedDetectCalls = 0

      providersApi.list = async () => [
        {
          id: 'ollama',
          name: 'Ollama',
          api: sharedOllamaUrl,
          npm: '@ai-sdk/openai-compatible',
          env: [],
          protocol: 'openai-compatible',
          isLocal: true,
          models: [],
        },
      ]
      providersApi.auth.getAll = async () => ({})
      providersApi.detectOllama = async (api?: string) => {
        sharedDetectCalls += 1
        return {
          available: true,
          models: ['qwen2.5:14b', 'llama3.2:latest'],
          baseURL: api ?? sharedOllamaUrl,
        }
      }

      // 1) Open AgentModelPicker first to warm the shared cache (1 IPC call)
      const root = createRoot(container)
      await act(async () => {
        root.render(
          React.createElement(
            TooltipProvider,
            null,
            React.createElement(AgentModelPicker, {
              providerId: 'ollama',
              model: '',
              disabled: false,
              onSelect: async () => {},
              onConfigureProviders: () => {},
              onEditAgent: () => {},
            }),
          ),
        )
      })

      const pickerTrigger = container.querySelector('[data-testid="agent-model-picker-trigger"]') as HTMLButtonElement
      assert.ok(pickerTrigger)
      await act(async () => {
        pickerTrigger.click()
      })
      assert.equal(sharedDetectCalls, 1, 'AgentModelPicker must warm shared cache with 1 detectOllama call')

      // 2) Render AgentConfigDialog for an Ollama agent -> must synchronously hit shared cache (0 extra IPC)
      await act(async () => {
        root.render(
          React.createElement(AgentConfigDialog, {
            agent: {
              id: 'agent-shared-ollama',
              name: 'Shared Ollama Agent',
              role: 'Assistant',
              systemPrompt: 'Help edit documents.',
              providerId: 'ollama',
              model: '',
              color: '#2563eb',
              enabled: true,
            },
            onSave: async () => {},
            onClose: () => {},
            onConfigureProviders: () => {},
          }),
        )
      })
      await act(async () => {
        await new Promise((resolve) => setImmediate(resolve))
      })

      assert.equal(
        sharedDetectCalls,
        1,
        'AgentConfigDialog must reuse AgentModelPicker warm cache with 0 extra detectOllama calls',
      )
      const dialogModelSelect = document.querySelector('[data-testid="agent-model-select"]') as HTMLSelectElement | null
      assert.ok(dialogModelSelect, 'AgentConfigDialog must render detected Ollama models from shared cache')
      assert.equal(
        dialogModelSelect.value,
        'qwen2.5:14b',
        'AgentConfigDialog must auto-fill the first cached Ollama model',
      )

      await act(async () => {
        root.unmount()
      })
      console.log('PASS  AgentModelPicker and AgentConfigDialog share ollama-detect-cache without extra IPC')
    }
  } finally {
    Date.now = realDateNow
    providersApi.list = origProvidersList
    providersApi.get = origProvidersGet
    providersApi.detectOllama = origDetectOllama
    providersApi.auth.getAll = origAuthGetAll
    invalidateProviderCatalog()
    invalidateOllamaDetectCache()
  }
}

runTests().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
