import assert from 'node:assert/strict'
import Module from 'node:module'
import { JSDOM } from 'jsdom'
import type { AgentConfig } from '../src/types/agent'
import type { AuthStatus, ProviderDefinition } from '../src/types/provider'

// Stub Vite static asset imports (.svg, .png, .css) and Vite-only import.meta.glob modules in Node/JSDOM.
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

// 1. Set up JSDOM and React DevTools hook BEFORE importing React / ReactDOM.
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://127.0.0.1/',
})
const { window: jsdomWindow } = dom

Object.defineProperty(globalThis, 'window', { value: jsdomWindow, configurable: true, writable: true })
Object.defineProperty(globalThis, 'document', { value: jsdomWindow.document, configurable: true, writable: true })
Object.defineProperty(globalThis, 'navigator', { value: jsdomWindow.navigator, configurable: true, writable: true })
Object.defineProperty(globalThis, 'localStorage', { value: jsdomWindow.localStorage, configurable: true, writable: true })
Object.defineProperty(globalThis, 'HTMLElement', { value: jsdomWindow.HTMLElement, configurable: true, writable: true })
Object.defineProperty(globalThis, 'HTMLInputElement', { value: jsdomWindow.HTMLInputElement, configurable: true, writable: true })
Object.defineProperty(globalThis, 'HTMLTextAreaElement', { value: jsdomWindow.HTMLTextAreaElement, configurable: true, writable: true })
Object.defineProperty(globalThis, 'HTMLSelectElement', { value: jsdomWindow.HTMLSelectElement, configurable: true, writable: true })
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
Object.defineProperty(globalThis, 'requestAnimationFrame', {
  value: (cb: FrameRequestCallback) => {
    cb(16)
    return 1
  },
  configurable: true,
  writable: true,
})
Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: () => {}, configurable: true, writable: true })
Object.defineProperty(jsdomWindow, 'requestAnimationFrame', { value: globalThis.requestAnimationFrame, configurable: true, writable: true })
Object.defineProperty(jsdomWindow, 'cancelAnimationFrame', { value: globalThis.cancelAnimationFrame, configurable: true, writable: true })
jsdomWindow.HTMLElement.prototype.getBoundingClientRect = () => ({
  left: 20,
  top: 20,
  right: 280,
  bottom: 56,
  width: 260,
  height: 36,
  x: 20,
  y: 20,
  toJSON() {},
})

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

function setInputValue(input: Element, value: string) {
  const proto = input.tagName === 'TEXTAREA'
    ? jsdomWindow.HTMLTextAreaElement.prototype
    : jsdomWindow.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new jsdomWindow.Event('input', { bubbles: true }))
}

async function flushAsync(actFn: (cb: () => Promise<void> | void) => Promise<void> | void, rounds = 4) {
  for (let i = 0; i < rounds; i += 1) {
    await actFn(async () => {
      await new Promise((resolve) => setImmediate(resolve))
    })
  }
}

async function main() {
  const React = await import('react')
  const { act } = React
  const { createRoot } = await import('react-dom/client')
  const { desktopApi } = await import('../src/platform')
  const { setAppLanguage } = await import('../src/lib/i18n/runtime')
  const {
    OLLAMA_DETECT_NEGATIVE_CACHE_TTL_MS,
    invalidateOllamaDetectCache,
  } = await import('../src/lib/ollama-detect-cache')
  const dialogModulePath = '../src/components/agent/AgentConfigDialog'
  const { AgentConfigDialog } = await import(dialogModulePath) as {
    AgentConfigDialog: React.ComponentType<{
      agent: AgentConfig | null
      onSave: (agent: AgentConfig) => Promise<void> | void
      onClose: () => void
      onConfigureProviders: () => void
    }>
  }

  const origList = desktopApi.providers.list
  const origAuthGetAll = desktopApi.providers.auth.getAll
  const origDetectOllama = desktopApi.providers.detectOllama
  const origSetLanguage = desktopApi.app.setLanguage
  const realDateNow = Date.now

  let providerListCalls = 0
  let detectOllamaCalls: Array<string | undefined> = []

  const cloudProvider: ProviderDefinition = {
    id: 'deepseek',
    name: 'DeepSeek',
    api: 'https://api.deepseek.com/v1',
    npm: '@ai-sdk/openai-compatible',
    env: ['DEEPSEEK_API_KEY'],
    protocol: 'openai-compatible',
    defaultModel: 'deepseek-chat',
    models: [
      { id: 'deepseek-chat', name: 'DeepSeek Chat' },
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
    ],
  }

  let ollamaApiUrl = 'http://127.0.0.1:11434/v1'
  let detectOllamaResult: { available: boolean; models: string[]; baseURL: string } = {
    available: true,
    models: [],
    baseURL: ollamaApiUrl,
  }
  let customDetectOllama: ((baseURL?: string) => Promise<{ available: boolean; models: string[]; baseURL: string }>) | null = null

  desktopApi.app.setLanguage = async () => ({ success: true as const })
  desktopApi.providers.list = async () => {
    providerListCalls += 1
    return [
      cloudProvider,
      {
        id: 'ollama',
        name: 'Ollama',
        api: ollamaApiUrl,
        npm: '@ai-sdk/openai-compatible',
        env: [],
        protocol: 'openai-compatible',
        isLocal: true,
        models: [],
      },
    ]
  }
  desktopApi.providers.auth.getAll = async () => ({
    deepseek: { configured: true, type: 'api' } as AuthStatus,
  })
  desktopApi.providers.detectOllama = async (baseURL?: string) => {
    detectOllamaCalls.push(baseURL)
    if (customDetectOllama) return customDetectOllama(baseURL)
    return { ...detectOllamaResult, baseURL: baseURL ?? ollamaApiUrl }
  }

  const container = jsdomWindow.document.getElementById('root')!
  const root = createRoot(container)
  const noop = () => {}

  const renderDialog = async (agent: AgentConfig | null) => {
    await act(async () => {
      root.render(
        React.createElement(AgentConfigDialog, {
          agent,
          onSave: noop,
          onClose: noop,
          onConfigureProviders: noop,
        }),
      )
    })
    await flushAsync(act)
  }

  try {
    // Ensure initial language is zh-CN
    await act(async () => {
      setAppLanguage('zh-CN')
    })
    await flushAsync(act)

    const ollamaAgent: AgentConfig = {
      id: 'agent-ollama-1',
      name: '新建 Agent',
      role: '自定义助手',
      systemPrompt: '你是一名实用的 AI 助手。请遵循用户指示，准确、高效地协助编辑文档。',
      providerId: 'ollama',
      model: '',
      color: '#2563eb',
      enabled: true,
    }

    // 1. Open dialog with Ollama provider and empty ollama.models.
    //    Typing 10 characters into the Ollama model input must call detectOllama only 1 time.
    await renderDialog(ollamaAgent)
    assert.equal(providerListCalls, 1, 'initial open must call desktopApi.providers.list once')
    assert.equal(detectOllamaCalls.length, 1, 'initial open with Ollama must call detectOllama once')
    assert.equal(detectOllamaCalls[0], ollamaApiUrl, 'detectOllama must receive the Ollama provider endpoint')

    const modelInput = jsdomWindow.document.querySelector('[data-testid="agent-model-input"]') as (Element & { value: string }) | null
    assert.ok(modelInput, 'model input must be rendered when ollama.models is empty')

    const typedModel = 'llama3270b'
    assert.equal(typedModel.length, 10)
    let modelValue = ''
    for (const ch of typedModel) {
      modelValue += ch
      await act(async () => {
        setInputValue(modelInput, modelValue)
      })
    }
    await flushAsync(act)

    assert.equal(modelInput.value, typedModel, 'model input must retain all 10 typed characters')
    assert.equal(
      detectOllamaCalls.length,
      1,
      `typing 10 characters into Ollama model input when ollama.models is empty must call detectOllama only 1 time (got ${detectOllamaCalls.length})`,
    )

    // 2. Switching language triggers 0 extra desktopApi.providers.list calls while preserving localized default text.
    const nameInput = jsdomWindow.document.getElementById('agent-config-name') as (Element & { value: string }) | null
    const roleInput = jsdomWindow.document.getElementById('agent-config-role') as (Element & { value: string }) | null
    const promptTextarea = jsdomWindow.document.getElementById('agent-config-system-prompt') as (Element & { value: string }) | null
    assert.ok(nameInput && roleInput && promptTextarea, 'name, role, and systemPrompt inputs must exist')
    assert.equal(nameInput.value, '新建 Agent')
    assert.equal(roleInput.value, '自定义助手')

    const listCallsBeforeLanguageSwitch = providerListCalls
    await act(async () => {
      setAppLanguage('en')
    })
    await flushAsync(act)

    assert.equal(
      providerListCalls,
      listCallsBeforeLanguageSwitch,
      `switching language must trigger 0 extra desktopApi.providers.list calls (before=${listCallsBeforeLanguageSwitch}, after=${providerListCalls})`,
    )
    assert.equal(nameInput.value, 'New Agent', 'switching language must localize default agent name')
    assert.equal(roleInput.value, 'Custom Assistant', 'switching language must localize default agent role')
    assert.ok(
      promptTextarea.value.includes('helpful AI assistant'),
      'switching language must localize default system prompt',
    )

    // 3. Typing in name, role, and system prompt fields triggers 0 re-renders of AgentProviderPicker.
    resetRenderCounts()
    trackingRenders = true

    for (const value of ['My', 'My ', 'My Agent']) {
      await act(async () => {
        setInputValue(nameInput, value)
      })
    }
    for (const value of ['Ed', 'Edit', 'Editor']) {
      await act(async () => {
        setInputValue(roleInput, value)
      })
    }
    for (const value of ['Be ', 'Be concise', 'Be concise and clear.']) {
      await act(async () => {
        setInputValue(promptTextarea, value)
      })
    }

    trackingRenders = false

    assert.equal(
      renderCounts.AgentProviderPicker ?? 0,
      0,
      `typing in name, role, and systemPrompt must trigger 0 re-renders of AgentProviderPicker (got ${renderCounts.AgentProviderPicker ?? 0})`,
    )

    // 4. Shared cache: switching away from Ollama and back or reopening within the 30s positive TTL
    //    hits the shared ollama-detect-cache (still 1 IPC call); after invalidation it probes again
    //    and populates the detected models.
    const providerTrigger = jsdomWindow.document.querySelector('[data-testid="agent-provider-select"]') as (Element & { click: () => void }) | null
    assert.ok(providerTrigger, 'provider picker trigger must exist')

    // Switch to deepseek
    await act(async () => {
      providerTrigger.click()
    })
    const deepseekOption = jsdomWindow.document.querySelector('[data-testid="agent-provider-option-deepseek"]') as (Element & { click: () => void }) | null
    assert.ok(deepseekOption, 'deepseek option must exist in provider picker menu')
    await act(async () => {
      deepseekOption.click()
    })
    await flushAsync(act)
    assert.equal(detectOllamaCalls.length, 1, 'switching away from Ollama must not call detectOllama')

    // Switch back to ollama within 30s TTL: must hit shared cache with 0 extra detectOllama IPC calls
    detectOllamaResult = {
      available: true,
      models: ['qwen2.5:7b', 'llama3.2:latest'],
      baseURL: ollamaApiUrl,
    }
    await act(async () => {
      providerTrigger.click()
    })
    const ollamaOption = jsdomWindow.document.querySelector('[data-testid="agent-provider-option-ollama"]') as (Element & { click: () => void }) | null
    assert.ok(ollamaOption, 'ollama option must exist in provider picker menu')
    await act(async () => {
      ollamaOption.click()
    })
    await flushAsync(act)

    assert.equal(
      detectOllamaCalls.length,
      1,
      'switching away from Ollama and back within positive TTL must reuse shared cache without extra detectOllama IPC',
    )

    // Reopen dialog within 30s TTL: still hits shared cache (1 IPC call total)
    await renderDialog(null)
    await renderDialog({ ...ollamaAgent, id: 'agent-ollama-reopen-cached' })
    assert.equal(
      detectOllamaCalls.length,
      1,
      'reopening dialog within positive TTL must reuse shared cache without extra detectOllama IPC',
    )

    // Invalidate shared cache and reopen: must probe again and populate detected models
    invalidateOllamaDetectCache()
    await renderDialog(null)
    await renderDialog({ ...ollamaAgent, id: 'agent-ollama-after-invalidate', model: '' })
    assert.equal(
      detectOllamaCalls.length,
      2,
      'reopening dialog after invalidateOllamaDetectCache must trigger a fresh detectOllama probe',
    )
    const invalidatedModelSelect = jsdomWindow.document.querySelector('[data-testid="agent-model-select"]') as (Element & { value: string }) | null
    assert.ok(invalidatedModelSelect, 'fresh probe after invalidation must populate the model select')
    assert.equal(
      invalidatedModelSelect.value,
      'qwen2.5:7b',
      'fresh probe after invalidation must auto-fill the first detected model when current.model is empty',
    )

    // 5. Edge case: changing Ollama endpoint URL triggers detectOllama for the new endpoint
    //    and fills the first detected model when current.model is empty.
    const { invalidateProviderCatalog } = await import('../src/lib/provider-catalog-cache')
    ollamaApiUrl = 'http://127.0.0.1:11435/v1'
    invalidateProviderCatalog()
    let resolveDeferredOllama!: (value: { available: boolean; models: string[]; baseURL: string }) => void
    customDetectOllama = () => new Promise((resolve) => {
      resolveDeferredOllama = resolve
    })
    const freshOllamaAgent: AgentConfig = {
      ...ollamaAgent,
      id: 'agent-ollama-2',
      model: '',
    }
    await renderDialog(freshOllamaAgent)

    assert.equal(
      detectOllamaCalls.length,
      3,
      'opening with a new Ollama endpoint URL must run detectOllama for the new endpoint',
    )
    assert.equal(
      detectOllamaCalls[2],
      'http://127.0.0.1:11435/v1',
      'detectOllama must be called with the updated endpoint URL',
    )

    // Clear model input to empty while detectOllama is in flight to test empty current.model fallback
    const emptyModelInput = jsdomWindow.document.querySelector('[data-testid="agent-model-input"]') as (Element & { value: string }) | null
    assert.ok(emptyModelInput, 'model input must be present while Ollama models are not yet detected')
    await act(async () => {
      setInputValue(emptyModelInput, '')
    })
    assert.equal(detectOllamaCalls.length, 3, 'clearing model input while detectOllama is pending must not re-trigger detectOllama')

    resolveDeferredOllama({
      available: true,
      models: ['mistral:7b', 'phi4:latest'],
      baseURL: ollamaApiUrl,
    })
    customDetectOllama = null
    await flushAsync(act)

    const modelSelect = jsdomWindow.document.querySelector('[data-testid="agent-model-select"]') as (Element & { value: string }) | null
    assert.ok(modelSelect, 'detected Ollama models must populate the model select')
    assert.equal(
      modelSelect.value,
      'mistral:7b',
      'when detectOllama succeeds and current.model is empty, form.model must fall back to the first detected model',
    )

    // 6. Edge case: offline/throwing detectOllama enters the 2s negative cache so rapid reopen
    //    does not spam IPC, and recovers automatically once the negative TTL expires.
    let fakeNow = 1_760_000_000_000
    Date.now = () => fakeNow
    ollamaApiUrl = 'http://127.0.0.1:11436/v1'
    invalidateProviderCatalog()
    invalidateOllamaDetectCache()
    let offlineShouldThrow = true
    customDetectOllama = async (baseURL?: string) => {
      if (offlineShouldThrow) {
        throw new Error('ECONNREFUSED')
      }
      return {
        available: true,
        models: ['deepseek-r1:8b'],
        baseURL: baseURL ?? ollamaApiUrl,
      }
    }

    await renderDialog(null)
    await renderDialog({ ...ollamaAgent, id: 'agent-ollama-offline-1', model: '' })
    assert.equal(
      detectOllamaCalls.length,
      4,
      'first open on offline endpoint must probe detectOllama once',
    )

    // Reopen within 2s negative TTL -> must hit negative cache with 0 extra IPC calls
    fakeNow += OLLAMA_DETECT_NEGATIVE_CACHE_TTL_MS - 500
    await renderDialog(null)
    await renderDialog({ ...ollamaAgent, id: 'agent-ollama-offline-2', model: '' })
    assert.equal(
      detectOllamaCalls.length,
      4,
      'reopening within 2s negative cache TTL after rejected detectOllama must not trigger extra IPC',
    )

    // Advance past 2s negative TTL and bring Ollama online -> must re-probe and populate model
    fakeNow += 600
    offlineShouldThrow = false
    await renderDialog(null)
    await renderDialog({ ...ollamaAgent, id: 'agent-ollama-recovered', model: '' })
    customDetectOllama = null
    assert.equal(
      detectOllamaCalls.length,
      5,
      'reopening after 2s negative cache TTL expires must re-probe detectOllama',
    )
    const recoveredSelect = jsdomWindow.document.querySelector('[data-testid="agent-model-select"]') as (Element & {
      value: string
      querySelector: (selector: string) => Element | null
    }) | null
    assert.ok(recoveredSelect, 'recovered Ollama models must populate the model select')
    assert.ok(
      recoveredSelect.querySelector('option[value="deepseek-r1:8b"]'),
      'recovered probe must populate the detected Ollama model option',
    )

    console.log('PASS agent config dialog effects and provider picker memoization')
  } finally {
    Date.now = realDateNow
    await act(async () => {
      root.unmount()
    })
    desktopApi.providers.list = origList
    desktopApi.providers.auth.getAll = origAuthGetAll
    desktopApi.providers.detectOllama = origDetectOllama
    desktopApi.app.setLanguage = origSetLanguage
    invalidateOllamaDetectCache()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
