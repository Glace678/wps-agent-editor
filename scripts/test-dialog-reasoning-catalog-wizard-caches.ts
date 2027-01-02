/**
 * Component + behavior tests for:
 * 1. AgentConfigDialog normalizing form.reasoning on provider fallback, provider change,
 *    model change, and save (e.g. Anthropic budget -> OpenAI gpt-4o normalizes to { kind: 'auto' }).
 * 2. AgentConfigDialog and CollaborationConfigDialog reusing warm loadProviderCatalog()
 *    cache without uncached desktopApi.providers.list() IPC calls.
 * 3. AgentConfigDialog triggering at most 1 detectOllama call per Ollama provider session
 *    even when form.model changes 8 times.
 * 4. ProviderSettings clearing detectedModels and canceling late in-flight connection test
 *    results when baseURL or protocol changes, while preserving detectedModels on name edits.
 */
import assert from 'node:assert/strict'
import Module from 'node:module'
import { JSDOM } from 'jsdom'
import type { AgentConfig } from '../src/types/agent'
import type { CustomProviderConfig, ProviderDefinition, ProviderModel } from '../src/types/provider'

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
Object.defineProperty(globalThis, 'HTMLInputElement', { value: jsdomWindow.HTMLInputElement, configurable: true, writable: true })
Object.defineProperty(globalThis, 'HTMLSelectElement', { value: jsdomWindow.HTMLSelectElement, configurable: true, writable: true })
Object.defineProperty(globalThis, 'HTMLTextAreaElement', { value: jsdomWindow.HTMLTextAreaElement, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Element', { value: jsdomWindow.Element, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Node', { value: jsdomWindow.Node, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Event', { value: jsdomWindow.Event, configurable: true, writable: true })
Object.defineProperty(globalThis, 'KeyboardEvent', { value: jsdomWindow.KeyboardEvent, configurable: true, writable: true })
Object.defineProperty(globalThis, 'MouseEvent', { value: jsdomWindow.MouseEvent, configurable: true, writable: true })
Object.defineProperty(globalThis, 'CustomEvent', { value: jsdomWindow.CustomEvent, configurable: true, writable: true })
Object.defineProperty(globalThis, 'MutationObserver', { value: jsdomWindow.MutationObserver, configurable: true, writable: true })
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
jsdomWindow.HTMLElement.prototype.getBoundingClientRect = () => ({
  left: 20,
  top: 20,
  right: 220,
  bottom: 56,
  width: 200,
  height: 36,
  x: 20,
  y: 20,
  toJSON: () => ({}),
})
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

function setInputValue(input: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = input instanceof jsdomWindow.HTMLSelectElement
    ? jsdomWindow.HTMLSelectElement.prototype
    : jsdomWindow.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  if (setter) {
    setter.call(input, value)
  } else {
    input.value = value
  }
  const eventName = input instanceof jsdomWindow.HTMLSelectElement ? 'change' : 'input'
  input.dispatchEvent(new jsdomWindow.Event(eventName, { bubbles: true }))
  if (eventName !== 'change') {
    input.dispatchEvent(new jsdomWindow.Event('change', { bubbles: true }))
  }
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

const anthropicProvider: ProviderDefinition = {
  id: 'anthropic',
  name: 'Anthropic',
  api: 'https://anthropic.test.local/v1',
  env: ['ANTHROPIC_API_KEY'],
  npm: '@ai-sdk/anthropic',
  protocol: 'anthropic',
  defaultModel: 'claude-haiku-4-5',
  models: [
    {
      id: 'claude-haiku-4-5',
      name: 'Claude Haiku 4.5',
      reasoning: true,
      reasoningOptions: [{ type: 'budget_tokens', min: 1024, max: 32768 }],
    },
  ],
}

const openAiProvider: ProviderDefinition = {
  id: 'openai',
  name: 'OpenAI',
  api: 'https://openai.test.local/v1',
  env: ['OPENAI_API_KEY'],
  npm: '@ai-sdk/openai',
  protocol: 'openai',
  defaultModel: 'gpt-4o',
  models: [
    { id: 'gpt-4o', name: 'GPT-4o', reasoning: false },
    { id: 'gpt-5.2', name: 'GPT-5.2', reasoning: true },
  ],
}

const ollamaProvider: ProviderDefinition = {
  id: 'ollama',
  name: 'Ollama',
  api: 'http://127.0.0.1:11434/v1',
  env: [],
  npm: '@ai-sdk/openai-compatible',
  protocol: 'openai-compatible',
  isLocal: true,
  models: [],
}

function makeAgent(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: 'agent-test-1',
    name: 'Test Agent',
    role: 'Reviewer',
    systemPrompt: 'Help review documents.',
    providerId: 'anthropic',
    model: 'claude-haiku-4-5',
    reasoning: { kind: 'budget', tokens: 8192 },
    color: '#6366f1',
    enabled: true,
    ...overrides,
  }
}

async function flush(act: (fn: () => Promise<void>) => Promise<void>, rounds = 3) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function runTests() {
  const React = await import('react')
  const { act } = React
  const { createRoot } = await import('react-dom/client')

  const agentConfigDialogPath = '../src/components/agent/AgentConfigDialog'
  const collaborationConfigDialogPath = '../src/components/agent/CollaborationConfigDialog'
  const providerSettingsPath = '../src/components/agent/ProviderSettings'
  const platformPath = '../src/platform'
  const catalogCachePath = '../src/lib/provider-catalog-cache'

  const { AgentConfigDialog } = await import(agentConfigDialogPath)
  const { CollaborationConfigDialog } = await import(collaborationConfigDialogPath)
  const { ProviderSettings } = await import(providerSettingsPath)
  const { desktopApi } = await import(platformPath)
  const { invalidateProviderCatalog, loadProviderCatalog } = await import(catalogCachePath)

  const providersApi = desktopApi.providers as unknown as {
    list: (forceRefresh?: boolean) => Promise<ProviderDefinition[]>
    detectOllama: (api?: string) => Promise<{ available: boolean; models: string[]; baseURL: string }>
    auth: {
      getAll: () => Promise<Record<string, { configured: boolean; type: string }>>
      set: (providerId: string, apiKey: string) => Promise<boolean>
    }
    custom: {
      testConnection: (
        baseURL: string,
        apiKey: string,
      ) => Promise<{ success: boolean; models: ProviderModel[]; error?: string }>
      save: (provider: CustomProviderConfig) => Promise<CustomProviderConfig>
    }
  }

  const origList = providersApi.list
  const origDetectOllama = providersApi.detectOllama
  const origAuthGetAll = providersApi.auth.getAll
  const origAuthSet = providersApi.auth.set
  const origCustomTest = providersApi.custom.testConnection
  const origCustomSave = providersApi.custom.save

  const container = document.getElementById('root')!

  try {
    // -------------------------------------------------------------------------
    // Test 1: AgentConfigDialog normalizes reasoning across provider change,
    // model change, provider fallback, and save, and reuses warm catalog cache.
    // -------------------------------------------------------------------------
    {
      invalidateProviderCatalog()
      let listCalls = 0
      providersApi.list = async () => {
        listCalls += 1
        return [anthropicProvider, openAiProvider, ollamaProvider]
      }
      providersApi.auth.getAll = async () => ({
        anthropic: { configured: true, type: 'api' },
        openai: { configured: true, type: 'api' },
      })
      providersApi.detectOllama = async () => ({
        available: false,
        models: [],
        baseURL: 'http://127.0.0.1:11434/v1',
      })

      // Warm catalog cache once.
      await loadProviderCatalog({ force: true })
      assert.equal(listCalls, 1, 'Warming catalog cache should invoke providers.list once')

      // 1a. Provider switch: Anthropic budget(8192) -> OpenAI gpt-4o -> { kind: 'auto' }
      const saved: AgentConfig[] = []
      const root = createRoot(container)
      await act(async () => {
        root.render(
          React.createElement(AgentConfigDialog, {
            agent: makeAgent(),
            onSave: async (next: AgentConfig) => {
              saved.push(next)
            },
            onClose: () => {},
            onConfigureProviders: () => {},
          }),
        )
      })
      await flush(act)

      assert.equal(listCalls, 1, 'AgentConfigDialog must reuse warm loadProviderCatalog() with 0 extra providers.list() calls')

      const providerTrigger = document.querySelector('#agent-config-provider') as HTMLButtonElement | null
      assert.ok(providerTrigger, 'Provider picker trigger should render')
      assert.equal(providerTrigger.disabled, false, 'Provider picker trigger should be enabled after providers load')
      await act(async () => {
        providerTrigger.click()
      })
      await flush(act)
      const openAiOption = document.querySelector('[data-testid="agent-provider-option-openai"]') as HTMLButtonElement | null
      assert.ok(openAiOption, 'OpenAI option should appear in provider picker')
      await act(async () => {
        openAiOption.click()
      })

      const buttons = Array.from(document.querySelectorAll('[role="dialog"] button'))
      const saveButton = buttons[buttons.length - 1] as HTMLButtonElement | undefined
      assert.ok(saveButton, 'Save button should render')
      await act(async () => {
        saveButton.click()
      })

      assert.equal(saved.length, 1, 'onSave should be called once')
      assert.equal(saved[0].providerId, 'openai')
      assert.equal(saved[0].model, 'gpt-4o')
      assert.deepEqual(
        saved[0].reasoning,
        { kind: 'auto' },
        'Switching from Anthropic budget(8192) to OpenAI gpt-4o must normalize reasoning to { kind: "auto" }',
      )

      // 1b. Model switch: OpenAI gpt-5.2 effort(high) -> gpt-4o -> { kind: 'auto' }
      saved.length = 0
      await act(async () => {
        root.render(
          React.createElement(AgentConfigDialog, {
            agent: makeAgent({
              id: 'agent-test-2',
              providerId: 'openai',
              model: 'gpt-5.2',
              reasoning: { kind: 'effort', value: 'high' },
            }),
            onSave: async (next: AgentConfig) => {
              saved.push(next)
            },
            onClose: () => {},
            onConfigureProviders: () => {},
          }),
        )
      })
      await flush(act)

      const modelSelect = document.querySelector('[data-testid="agent-model-select"]') as HTMLSelectElement | null
      assert.ok(modelSelect, 'Model select should render for OpenAI')
      await act(async () => {
        setInputValue(modelSelect, 'gpt-4o')
      })

      const saveButtons2 = Array.from(document.querySelectorAll('[role="dialog"] button'))
      await act(async () => {
        ;(saveButtons2[saveButtons2.length - 1] as HTMLButtonElement).click()
      })
      assert.equal(saved.length, 1)
      assert.equal(saved[0].model, 'gpt-4o')
      assert.deepEqual(
        saved[0].reasoning,
        { kind: 'auto' },
        'Switching model from gpt-5.2 effort(high) to gpt-4o must normalize reasoning to { kind: "auto" }',
      )

      // 1c. Provider fallback: unconfigured Anthropic budget(8192) falls back to OpenAI gpt-4o -> { kind: 'auto' }
      saved.length = 0
      providersApi.auth.getAll = async () => ({
        openai: { configured: true, type: 'api' },
      })
      await act(async () => {
        root.render(
          React.createElement(AgentConfigDialog, {
            agent: makeAgent({ id: 'agent-test-3' }),
            onSave: async (next: AgentConfig) => {
              saved.push(next)
            },
            onClose: () => {},
            onConfigureProviders: () => {},
          }),
        )
      })
      await flush(act)

      const saveButtons3 = Array.from(document.querySelectorAll('[role="dialog"] button'))
      await act(async () => {
        ;(saveButtons3[saveButtons3.length - 1] as HTMLButtonElement).click()
      })
      assert.equal(saved.length, 1)
      assert.equal(saved[0].providerId, 'openai')
      assert.equal(saved[0].model, 'gpt-4o')
      assert.deepEqual(
        saved[0].reasoning,
        { kind: 'auto' },
        'Provider fallback from unconfigured Anthropic to OpenAI gpt-4o must normalize reasoning to { kind: "auto" }',
      )

      // 1d. Failed onSave keeps dialog open and renders alert
      let closedOnError = false
      await act(async () => {
        root.render(
          React.createElement(AgentConfigDialog, {
            agent: makeAgent({ id: 'agent-test-4', providerId: 'openai', model: 'gpt-4o' }),
            onSave: async () => {
              throw new Error('synthetic save error')
            },
            onClose: () => {
              closedOnError = true
            },
            onConfigureProviders: () => {},
          }),
        )
      })
      await flush(act)
      const saveButtons4 = Array.from(document.querySelectorAll('[role="dialog"] button'))
      await act(async () => {
        ;(saveButtons4[saveButtons4.length - 1] as HTMLButtonElement).click()
      })
      assert.equal(closedOnError, false, 'Failed save must keep dialog open')
      assert.ok(document.querySelector('[role="alert"]'), 'Failed save must render error alert')

      await act(async () => {
        root.unmount()
      })
      console.log('PASS  AgentConfigDialog normalizes reasoning and reuses warm catalog cache')
    }

    // -------------------------------------------------------------------------
    // Test 2: CollaborationConfigDialog reuses warm loadProviderCatalog() cache
    // -------------------------------------------------------------------------
    {
      invalidateProviderCatalog()
      let listCalls = 0
      providersApi.list = async () => {
        listCalls += 1
        return [anthropicProvider, openAiProvider]
      }
      await loadProviderCatalog({ force: true })
      assert.equal(listCalls, 1)

      const root = createRoot(container)
      await act(async () => {
        root.render(
          React.createElement(CollaborationConfigDialog, {
            agents: [
              makeAgent({ id: 'collab-1', name: 'Agent A', providerId: 'openai', model: 'gpt-4o' }),
              makeAgent({ id: 'collab-2', name: 'Agent B', providerId: 'anthropic', model: 'claude-haiku-4-5' }),
            ],
            isRunning: false,
            onStart: () => {},
            onClose: () => {},
          }),
        )
      })
      await flush(act)

      assert.equal(
        listCalls,
        1,
        'CollaborationConfigDialog must reuse warm loadProviderCatalog() with 0 uncached providers.list() calls',
      )
      assert.match(document.body.textContent ?? '', /OpenAI/, 'Provider name from cached catalog should render')

      await act(async () => {
        root.unmount()
      })
      console.log('PASS  CollaborationConfigDialog reuses warm provider catalog cache')
    }

    // -------------------------------------------------------------------------
    // Test 3: AgentConfigDialog triggers at most 1 detectOllama call when typing
    // an 8-character Ollama model name
    // -------------------------------------------------------------------------
    {
      invalidateProviderCatalog()
      let detectCalls = 0
      providersApi.list = async () => [ollamaProvider, openAiProvider]
      providersApi.auth.getAll = async () => ({
        openai: { configured: true, type: 'api' },
      })
      providersApi.detectOllama = async () => {
        detectCalls += 1
        return { available: false, models: [], baseURL: 'http://127.0.0.1:11434/v1' }
      }
      await loadProviderCatalog({ force: true })

      const root = createRoot(container)
      await act(async () => {
        root.render(
          React.createElement(AgentConfigDialog, {
            agent: makeAgent({
              id: 'agent-ollama',
              providerId: 'ollama',
              model: '',
              reasoning: { kind: 'auto' },
            }),
            onSave: async () => {},
            onClose: () => {},
            onConfigureProviders: () => {},
          }),
        )
      })
      await flush(act)

      assert.equal(detectCalls, 1, 'Selecting Ollama with empty model list should probe detectOllama once')

      const typedSteps = ['l', 'll', 'lla', 'llam', 'llama', 'llama3', 'llama3.', 'llama3.2']
      for (const nextModel of typedSteps) {
        const input = document.querySelector('[data-testid="agent-model-input"]') as HTMLInputElement | null
        const select = document.querySelector('[data-testid="agent-model-select"]') as HTMLSelectElement | null
        const control = input ?? select
        assert.ok(control, `Model control should exist while updating model to "${nextModel}"`)
        await act(async () => {
          setInputValue(control, nextModel)
        })
      }
      await flush(act)

      assert.equal(
        detectCalls,
        1,
        'Typing an 8-character Ollama model name must trigger at most 1 detectOllama call',
      )

      await act(async () => {
        root.unmount()
      })
      console.log('PASS  AgentConfigDialog triggers at most 1 detectOllama probe during 8-char model input')
    }

    // -------------------------------------------------------------------------
    // Test 4: ProviderSettings resets detectedModels and ignores late in-flight
    // connection test results when baseURL changes; preserves them on name edit
    // -------------------------------------------------------------------------
    {
      invalidateProviderCatalog()
      providersApi.list = async () => [openAiProvider]
      providersApi.auth.getAll = async () => ({ openai: { configured: true, type: 'api' } })
      providersApi.auth.set = async () => true

      const savedCustomProviders: CustomProviderConfig[] = []
      providersApi.custom.save = async (provider: CustomProviderConfig) => {
        savedCustomProviders.push(provider)
        return provider
      }

      const endpointAModels: ProviderModel[] = [
        { id: 'endpoint-a-model-1', name: 'Endpoint A Model 1' },
      ]
      const endpointBModels: ProviderModel[] = [
        { id: 'endpoint-b-model-1', name: 'Endpoint B Model 1' },
      ]
      const lateTestDeferred = createDeferred<{ success: boolean; models: ProviderModel[] }>()
      let testCallCount = 0
      providersApi.custom.testConnection = async () => {
        testCallCount += 1
        if (testCallCount === 1) {
          return { success: true, models: endpointAModels }
        }
        return lateTestDeferred.promise
      }

      const root = createRoot(container)
      await act(async () => {
        root.render(React.createElement(ProviderSettings, { onClose: () => {} }))
      })
      await flush(act)

      // Open custom provider wizard
      const addCustomBtn = document.querySelector('[data-testid="provider-add-custom"]') as HTMLButtonElement | null
      const fallbackAddBtn = addCustomBtn ?? Array.from(document.querySelectorAll('[role="dialog"] button')).find(
        (btn) => btn.textContent?.includes('自定义') || btn.textContent?.toLowerCase().includes('custom'),
      ) as HTMLButtonElement | undefined
      assert.ok(fallbackAddBtn, 'Add custom provider button should render')
      await act(async () => {
        fallbackAddBtn.click()
      })

      const baseUrlInput = document.querySelector('[data-testid="custom-provider-base-url"]') as HTMLInputElement | null
      const apiKeyInput = document.querySelector('[data-testid="custom-provider-api-key"]') as HTMLInputElement | null
      const testBtn = document.querySelector('[data-testid="custom-provider-test-connection"]') as HTMLButtonElement | null
      assert.ok(baseUrlInput && apiKeyInput && testBtn, 'Custom provider wizard inputs should render')

      // Test endpoint A -> populates detectedModels
      await act(async () => {
        setInputValue(baseUrlInput, 'https://endpoint-a.test.local/v1')
        setInputValue(apiKeyInput, 'synthetic-key-a')
      })
      await act(async () => {
        testBtn.click()
      })
      await flush(act)
      assert.ok(
        document.querySelector('[data-testid="custom-provider-models-detected"]'),
        'Testing endpoint A should display detected models',
      )

      // Editing name must NOT clear detectedModels
      const nameInput = document.querySelector('[role="dialog"] input:not([data-testid])') as HTMLInputElement | null
      assert.ok(nameInput, 'Custom provider name input should render')
      await act(async () => {
        setInputValue(nameInput, 'Synthetic Custom Provider')
      })
      assert.ok(
        document.querySelector('[data-testid="custom-provider-models-detected"]'),
        'Editing provider name must preserve detectedModels',
      )

      // Editing baseURL to endpoint B must clear detectedModels
      await act(async () => {
        setInputValue(baseUrlInput, 'https://endpoint-b.test.local/v1')
      })
      assert.equal(
        document.querySelector('[data-testid="custom-provider-models-detected"]'),
        null,
        'Editing baseURL must clear detectedModels immediately',
      )

      // Start an in-flight test for endpoint B, then edit baseURL to endpoint C before it resolves
      await act(async () => {
        testBtn.click()
      })
      await act(async () => {
        setInputValue(baseUrlInput, 'https://endpoint-c.test.local/v1')
      })
      await act(async () => {
        lateTestDeferred.resolve({ success: true, models: endpointBModels })
      })
      await flush(act)

      assert.equal(
        document.querySelector('[data-testid="custom-provider-models-detected"]'),
        null,
        'Late in-flight connection test result must be ignored after baseURL edit',
      )

      // Create provider -> must NOT persist stale endpoint A or B models
      const createBtn = document.querySelector('[data-testid="custom-provider-create"]') as HTMLButtonElement | null
      assert.ok(createBtn, 'Create button should render')
      await act(async () => {
        createBtn.click()
      })
      await flush(act)

      assert.equal(savedCustomProviders.length, 1, 'Custom provider should be saved')
      assert.equal(savedCustomProviders[0].baseURL, 'https://endpoint-c.test.local/v1')
      assert.equal(
        savedCustomProviders[0].models,
        undefined,
        'Saved custom provider must not contain stale detectedModels from previous endpoints',
      )

      await act(async () => {
        root.unmount()
      })
      console.log('PASS  ProviderSettings clears detectedModels and ignores late in-flight results on baseURL edit')
    }

    // -------------------------------------------------------------------------
    // Test 5: ProviderSettings search summary counts total models across matched
    // providers while keeping default provider-names scope intact
    // -------------------------------------------------------------------------
    {
      invalidateProviderCatalog()
      const gatewayProvider: ProviderDefinition = {
        id: 'openrouter',
        name: 'OpenRouter',
        api: 'https://openrouter.test.local/v1',
        env: ['OPENROUTER_API_KEY'],
        npm: '@ai-sdk/openai-compatible',
        protocol: 'openai-compatible',
        defaultModel: 'openai/gpt-4o',
        models: [
          { id: 'openai/gpt-4o', name: 'OpenAI GPT-4o' },
          { id: 'anthropic/claude-haiku-4-5', name: 'Claude Haiku 4.5' },
        ],
      }
      providersApi.list = async () => [openAiProvider, anthropicProvider, ollamaProvider, gatewayProvider]
      providersApi.auth.getAll = async () => ({ openai: { configured: true, type: 'api' } })

      const root = createRoot(container)
      await act(async () => {
        root.render(React.createElement(ProviderSettings, { onClose: () => {} }))
      })
      await flush(act)

      const searchInput = document.querySelector('[data-testid="provider-search"]') as HTMLInputElement | null
      assert.ok(searchInput, 'Provider search input should render')
      assert.equal(
        document.querySelector('[data-testid="provider-search-summary"]'),
        null,
        'Empty search query must hide provider-search-summary',
      )

      // Search "openai" -> matches OpenAI only (not OpenRouter), summary reports 1 provider & 2 models
      await act(async () => {
        setInputValue(searchInput, 'openai')
      })
      await flush(act)
      const openAiSummary = document.querySelector('[data-testid="provider-search-summary"]')?.textContent ?? ''
      assert.ok(
        openAiSummary.includes('1') && openAiSummary.includes('2'),
        `Expected OpenAI search summary to report 1 provider and 2 models, got: ${openAiSummary}`,
      )
      assert.ok(
        document.querySelector('[data-testid="provider-option-openai"]'),
        'OpenAI option should be visible when searching "openai"',
      )
      assert.equal(
        document.querySelector('[data-testid="provider-option-openrouter"]'),
        null,
        'OpenRouter gateway must not leak into provider-names search for "openai"',
      )

      // Search "anthropic" -> 1 provider & 1 model
      await act(async () => {
        setInputValue(searchInput, 'anthropic')
      })
      await flush(act)
      const anthropicSummary = document.querySelector('[data-testid="provider-search-summary"]')?.textContent ?? ''
      assert.ok(
        anthropicSummary.includes('1') && !anthropicSummary.includes('0'),
        `Expected Anthropic search summary to report 1 provider and 1 model, got: ${anthropicSummary}`,
      )

      // Search "ollama" (empty models array) -> 1 provider & 0 models without throwing
      await act(async () => {
        setInputValue(searchInput, 'ollama')
      })
      await flush(act)
      const ollamaSummary = document.querySelector('[data-testid="provider-search-summary"]')?.textContent ?? ''
      assert.ok(
        ollamaSummary.includes('1') && ollamaSummary.includes('0'),
        `Expected Ollama search summary to report 1 provider and 0 models, got: ${ollamaSummary}`,
      )

      // Search non-matching / model-only query -> hides summary and shows empty state
      await act(async () => {
        setInputValue(searchInput, 'xyzqnotfound')
      })
      await flush(act)
      assert.equal(
        document.querySelector('[data-testid="provider-search-summary"]'),
        null,
        'Non-matching query must hide provider-search-summary',
      )
      assert.ok(
        document.querySelector('[data-testid="provider-search-empty"]'),
        'Non-matching query must display provider-search-empty',
      )

      await act(async () => {
        root.unmount()
      })
      console.log('PASS  ProviderSettings search summary counts matched provider models under provider-names scope')
    }
  } finally {
    providersApi.list = origList
    providersApi.detectOllama = origDetectOllama
    providersApi.auth.getAll = origAuthGetAll
    providersApi.auth.set = origAuthSet
    providersApi.custom.testConnection = origCustomTest
    providersApi.custom.save = origCustomSave
    invalidateProviderCatalog()
  }
}

runTests().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
