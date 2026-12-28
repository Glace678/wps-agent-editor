import assert from 'node:assert/strict'
import Module from 'node:module'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import type { Root } from 'react-dom/client'
import type { AgentConfig } from '@/types/agent'
import type { AuthStatus, ProviderDefinition } from '@/types/provider'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const moduleInternals = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown
}
const origLoad = moduleInternals._load

moduleInternals._load = function mockedLoad(request: string, parent: unknown, isMain: boolean) {
  if (
    request === '@/lib/provider-logos'
    || request.endsWith('/lib/provider-logos')
    || request.endsWith('/lib/provider-logos.ts')
  ) {
    return {
      resolveProviderLogoAsset: () => null,
      loadProviderLogoAsset: async () => null,
    }
  }
  return origLoad.call(this, request, parent, isMain)
}

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  const { window } = dom
  Object.assign(globalThis, {
    window,
    document: window.document,
    DOMParser: window.DOMParser,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLSelectElement: window.HTMLSelectElement,
    HTMLOptionElement: window.HTMLOptionElement,
    HTMLButtonElement: window.HTMLButtonElement,
    Node: window.Node,
    Element: window.Element,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    MouseEvent: window.MouseEvent,
    KeyboardEvent: window.KeyboardEvent,
    MutationObserver: window.MutationObserver,
    localStorage: window.localStorage,
    getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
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
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    return {
      left: 20,
      top: 20,
      right: 220,
      bottom: 56,
      width: 200,
      height: 36,
      x: 20,
      y: 20,
      toJSON: () => ({}),
    } as DOMRect
  }
  return dom
}

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')
  descriptor?.set?.call(input, value)
  input.dispatchEvent(new window.Event('input', { bubbles: true }))
  input.dispatchEvent(new window.Event('change', { bubbles: true }))
}

async function flushMicrotasks(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

function makeOllamaProvider(): ProviderDefinition {
  return {
    id: 'ollama',
    name: 'Ollama',
    api: 'http://localhost:11434/v1',
    env: [],
    models: [],
    isLocal: true,
  }
}

function makeDeepSeekProvider(): ProviderDefinition {
  return {
    id: 'deepseek',
    name: 'DeepSeek',
    api: 'https://api.deepseek.com/v1',
    env: [],
    defaultModel: 'deepseek-chat',
    models: [
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
      { id: 'deepseek-chat', name: 'DeepSeek Chat' },
    ],
  }
}

function makeOpenAiNoDefaultProvider(): ProviderDefinition {
  return {
    id: 'openai',
    name: 'OpenAI',
    api: 'https://api.openai.com/v1',
    env: [],
    models: [
      { id: 'gpt-4o-mini', name: 'GPT-4o Mini' },
      { id: 'gpt-4o', name: 'GPT-4o' },
    ],
  }
}

function makeAgent(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: 'agent-1',
    name: 'Test Agent',
    role: 'assistant',
    systemPrompt: 'You are helpful.',
    providerId: 'ollama',
    model: '',
    color: '#3b82f6',
    enabled: true,
    ...overrides,
  }
}

async function main() {
  const dom = setupDom()
  const { createRoot } = await import('react-dom/client')
  const { desktopApi } = await import('@/platform')
  const { invalidateProviderCatalog } = await import('@/lib/provider-catalog-cache')
  const { AgentConfigDialog } = await import('@/components/agent/AgentConfigDialog')

  const originalList = desktopApi.providers.list
  const originalAuthGetAll = desktopApi.providers.auth.getAll
  const originalDetectOllama = desktopApi.providers.detectOllama

  let activeProviders: ProviderDefinition[] = []
  let activeAuth: Record<string, AuthStatus> = {}
  let detectOllamaCalls = 0
  let detectOllamaResult: { available: boolean; models: string[] } = {
    available: false,
    models: [],
  }

  desktopApi.providers.list = async () => activeProviders.map((provider) => ({
    ...provider,
    env: [...provider.env],
    models: provider.models.map((model) => ({ ...model })),
  }))
  desktopApi.providers.auth.getAll = async () => ({ ...activeAuth })
  desktopApi.providers.detectOllama = async () => {
    detectOllamaCalls += 1
    return {
      available: detectOllamaResult.available,
      models: [...detectOllamaResult.models],
    }
  }

  let root: Root | null = null
  const mountDialog = async (agent: AgentConfig) => {
    const container = document.getElementById('root')!
    root = createRoot(container)
    await act(async () => {
      root!.render(
        React.createElement(AgentConfigDialog, {
          agent,
          onSave: () => {},
          onClose: () => {},
          onConfigureProviders: () => {},
        }),
      )
      await flushMicrotasks()
    })
  }

  const unmountDialog = async () => {
    if (!root) return
    await act(async () => {
      root!.unmount()
      await flushMicrotasks()
    })
    root = null
  }

  let passed = 0
  const runCase = async (name: string, fn: () => Promise<void>) => {
    detectOllamaCalls = 0
    invalidateProviderCatalog()
    try {
      await fn()
      console.log(`PASS  ${name}`)
      passed += 1
    } finally {
      await unmountDialog()
      invalidateProviderCatalog()
    }
  }

  try {
    await runCase('offline empty-model Ollama provider initializes empty, renders input, allows multi-char typing without re-detect', async () => {
      activeProviders = [makeOllamaProvider()]
      activeAuth = {}
      detectOllamaResult = { available: false, models: [] }

      await mountDialog(makeAgent({ providerId: 'ollama', model: '' }))

      const input = document.querySelector<HTMLInputElement>('[data-testid="agent-model-input"]')
      const select = document.querySelector<HTMLSelectElement>('[data-testid="agent-model-select"]')
      assert.ok(input, 'expected free-text agent-model-input when Ollama has no models')
      assert.equal(select, null, 'expected agent-model-select to be hidden when modelOptions is empty')
      assert.equal(input.value, '', 'expected empty-model provider to initialize form.model to ""')
      assert.equal(detectOllamaCalls, 1, 'expected detectOllama to run once on mount')

      for (const typed of ['q', 'qw', 'qwen', 'qwen2.5:7b']) {
        await act(async () => {
          setNativeInputValue(input, typed)
          await flushMicrotasks()
        })
        const currentInput = document.querySelector<HTMLInputElement>('[data-testid="agent-model-input"]')
        assert.ok(currentInput, `agent-model-input unmounted after typing "${typed}"`)
        assert.ok(currentInput === input, `agent-model-input DOM node should stay mounted after typing "${typed}"`)
        assert.equal(currentInput.value, typed)
        assert.equal(document.querySelector('[data-testid="agent-model-select"]'), null)
      }

      assert.equal(
        detectOllamaCalls,
        1,
        'typing into agent-model-input while Ollama is offline must not re-trigger detectOllama',
      )
    })

    await runCase('switching from preset provider to offline Ollama clears model to "" and renders input', async () => {
      activeProviders = [makeDeepSeekProvider(), makeOllamaProvider()]
      activeAuth = {
        deepseek: { configured: true, type: 'api' },
      }
      detectOllamaResult = { available: false, models: [] }

      await mountDialog(makeAgent({ providerId: 'deepseek', model: '' }))

      const initialSelect = document.querySelector<HTMLSelectElement>('[data-testid="agent-model-select"]')
      assert.ok(initialSelect, 'expected agent-model-select for preset provider deepseek')
      assert.equal(initialSelect.value, 'deepseek-chat')

      const pickerTrigger = document.querySelector<HTMLButtonElement>('[data-testid="agent-provider-select"]')
      assert.ok(pickerTrigger, 'expected agent-provider-select trigger')
      await act(async () => {
        pickerTrigger.click()
        await flushMicrotasks()
      })

      const ollamaOption = document.querySelector<HTMLButtonElement>('[data-testid="agent-provider-option-ollama"]')
      assert.ok(ollamaOption, 'expected ollama option in provider picker')
      await act(async () => {
        ollamaOption.click()
        await flushMicrotasks()
      })

      const input = document.querySelector<HTMLInputElement>('[data-testid="agent-model-input"]')
      assert.ok(input, 'expected agent-model-input after switching to offline Ollama')
      assert.equal(document.querySelector('[data-testid="agent-model-select"]'), null)
      assert.equal(input.value, '', 'handleProviderChange must fall back to "" for empty-model provider')
      assert.equal(detectOllamaCalls, 1)

      await act(async () => {
        setNativeInputValue(input, 'm')
        await flushMicrotasks()
      })
      await act(async () => {
        setNativeInputValue(input, 'mistral:latest')
        await flushMicrotasks()
      })
      const afterInput = document.querySelector<HTMLInputElement>('[data-testid="agent-model-input"]')
      assert.ok(afterInput && afterInput === input, 'agent-model-input must stay mounted during typing')
      assert.equal(afterInput.value, 'mistral:latest')
      assert.equal(detectOllamaCalls, 1)
    })

    await runCase('online Ollama auto-selects llama3.2:latest when initial provider has no preset models', async () => {
      activeProviders = [makeOllamaProvider()]
      activeAuth = {}
      detectOllamaResult = {
        available: true,
        models: ['llama3.2:latest', 'qwen2.5:7b'],
      }

      // Agent references an unconfigured provider so fallback path selects Ollama.
      await mountDialog(makeAgent({ providerId: 'unconfigured-cloud', model: '' }))

      const select = document.querySelector<HTMLSelectElement>('[data-testid="agent-model-select"]')
      assert.ok(select, 'expected agent-model-select after detectOllama returns models')
      assert.equal(
        select.value,
        'llama3.2:latest',
        'detectOllama should auto-select the first detected local model',
      )
      assert.equal(detectOllamaCalls, 1)
    })

    await runCase('saved Ollama agent with custom model keeps its model offline and online', async () => {
      activeProviders = [makeOllamaProvider()]
      activeAuth = {}
      detectOllamaResult = { available: false, models: [] }

      await mountDialog(makeAgent({ providerId: 'ollama', model: 'my-custom:latest' }))

      const input = document.querySelector<HTMLInputElement>('[data-testid="agent-model-input"]')
      assert.ok(input, 'expected agent-model-input when Ollama is offline even with saved custom model')
      assert.equal(input.value, 'my-custom:latest')
      await unmountDialog()

      detectOllamaCalls = 0
      detectOllamaResult = {
        available: true,
        models: ['llama3.2:latest', 'qwen2.5:7b'],
      }
      await mountDialog(makeAgent({ providerId: 'ollama', model: 'my-custom:latest' }))

      const select = document.querySelector<HTMLSelectElement>('[data-testid="agent-model-select"]')
      assert.ok(select, 'expected agent-model-select when Ollama models are detected')
      assert.equal(
        select.value,
        'my-custom:latest',
        'detectOllama must preserve an existing non-empty saved model',
      )
    })

    await runCase('providers with preset models initialize to defaultModel or models[0].id and render select', async () => {
      activeProviders = [makeDeepSeekProvider(), makeOpenAiNoDefaultProvider()]
      activeAuth = {
        deepseek: { configured: true, type: 'api' },
        openai: { configured: true, type: 'api' },
      }

      await mountDialog(makeAgent({ providerId: 'deepseek', model: '' }))
      const deepseekSelect = document.querySelector<HTMLSelectElement>('[data-testid="agent-model-select"]')
      assert.ok(deepseekSelect, 'expected agent-model-select for deepseek')
      assert.equal(deepseekSelect.value, 'deepseek-chat', 'expected provider.defaultModel to be selected')
      await unmountDialog()

      await mountDialog(makeAgent({ providerId: 'openai', model: '' }))
      const openaiSelect = document.querySelector<HTMLSelectElement>('[data-testid="agent-model-select"]')
      assert.ok(openaiSelect, 'expected agent-model-select for openai')
      assert.equal(openaiSelect.value, 'gpt-4o-mini', 'expected provider.models[0].id to be selected')
    })

    console.log(`\n${passed} passed`)
  } finally {
    desktopApi.providers.list = originalList
    desktopApi.providers.auth.getAll = originalAuthGetAll
    desktopApi.providers.detectOllama = originalDetectOllama
    dom.window.close()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
