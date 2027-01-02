/**
 * Component + behavior tests for:
 * 1. AgentReasoningPicker mount normalization on unsupported models (e.g. gpt-4o)
 *    with stale reasoning selection (effort=high -> auto), keeping dropdown disabled.
 * 2. AgentSidebar handleSelectModel normalizing reasoning to { kind: 'auto' } when
 *    switching from gpt-5.2 (effort=high) to gpt-4o (unsupported), with zero extra
 *    provider IPC calls when cached, and fallback to { kind: 'auto' } when provider lookup fails.
 * 3. AgentChat SessionCachePill scoping to active providerId + model and avoiding
 *    extra re-renders on streaming token deltas without cacheUsage changes.
 */
import assert from 'node:assert/strict'
import Module from 'node:module'
import { JSDOM } from 'jsdom'
import type { AgentCacheUsage, AgentConfig, AgentReasoningSelection } from '../src/types/agent'
import type { ProviderDefinition } from '../src/types/provider'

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
Object.defineProperty(globalThis, 'HTMLTextAreaElement', { value: jsdomWindow.HTMLTextAreaElement, configurable: true, writable: true })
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
jsdomWindow.Element.prototype.scrollIntoView = () => {}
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

// Track React component commits via DevTools fiber hook to verify SessionCachePill render isolation
interface FiberNode {
  type: unknown
  flags: number
  actualStartTime?: number
  alternate: FiberNode | null
  child: FiberNode | null
  sibling: FiberNode | null
}
let trackingRenders = false
const renderCounts = new Map<string, number>()
const lastRenderedStartTime = new WeakMap<FiberNode, number>()

function fiberComponentName(fiber: FiberNode): string | null {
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

function walkFibers(node: FiberNode | null, countThisCommit: boolean) {
  if (!node) return
  const startTime = typeof node.actualStartTime === 'number' ? node.actualStartTime : -1
  const renderedNow = (node.flags & 1) !== 0 && startTime >= 0 && lastRenderedStartTime.get(node) !== startTime
  if (renderedNow) {
    lastRenderedStartTime.set(node, startTime)
    if (countThisCommit) {
      const name = fiberComponentName(node)
      if (name) renderCounts.set(name, (renderCounts.get(name) ?? 0) + 1)
    }
  }
  walkFibers(node.child, countThisCommit)
  walkFibers(node.sibling, countThisCommit)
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
      walkFibers(root.current, trackingRenders)
    },
    onCommitFiberUnmount() {},
  },
  configurable: true,
  writable: true,
})

function makeUsage(overrides: Partial<AgentCacheUsage>): AgentCacheUsage {
  return {
    measured: true,
    requests: 1,
    promptTokens: 0,
    cacheReadTokens: 0,
    cacheMissTokens: 0,
    cacheWriteTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    hitRate: 0,
    ...overrides,
  }
}

const openAiProvider: ProviderDefinition = {
  id: 'openai',
  name: 'OpenAI',
  api: 'https://api.openai.com/v1',
  env: ['OPENAI_API_KEY'],
  npm: '@ai-sdk/openai',
  protocol: 'openai',
  models: [
    { id: 'gpt-5.2', name: 'GPT-5.2', reasoning: true },
    { id: 'gpt-4o', name: 'GPT-4o', reasoning: false },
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
  models: [{ id: 'llama3.2', name: 'Llama 3.2' }],
}

async function runTests() {
  const React = await import('react')
  const { act } = React
  const { createRoot } = await import('react-dom/client')

  const tooltipPath = '../src/components/ui/tooltip'
  const pickerPath = '../src/components/agent/AgentReasoningPicker'
  const chatPath = '../src/components/agent/AgentChat'
  const sidebarPath = '../src/components/agent/AgentSidebar'
  const storePath = '../src/stores/agent.store'
  const platformPath = '../src/platform'
  const catalogPath = '../src/lib/provider-catalog-cache'

  const { TooltipProvider } = await import(tooltipPath)
  const { AgentReasoningPicker } = await import(pickerPath)
  const { AgentChat } = await import(chatPath)
  const { AgentSidebar } = await import(sidebarPath)
  const { useAgentStore } = await import(storePath)
  const { desktopApi } = await import(platformPath)
  const { invalidateProviderCatalog, loadProviderCatalog } = await import(catalogPath)

  const providersApi = desktopApi.providers as unknown as {
    list: () => Promise<ProviderDefinition[]>
    get: (id: string) => Promise<ProviderDefinition | null>
    detectOllama: (api?: string) => Promise<{ available: boolean; models: string[] }>
    auth: {
      getAll: () => Promise<Record<string, { configured: boolean; type: string }>>
    }
  }
  const agentsApi = desktopApi.agents as unknown as {
    list: () => Promise<AgentConfig[]>
    save: (agent: AgentConfig) => Promise<AgentConfig[]>
    conversations: {
      list: () => Promise<unknown[]>
    }
  }

  const origProvidersList = providersApi.list
  const origProvidersGet = providersApi.get
  const origDetectOllama = providersApi.detectOllama
  const origAuthGetAll = providersApi.auth.getAll
  const origAgentsList = agentsApi.list
  const origAgentsSave = agentsApi.save
  const origConversationsList = agentsApi.conversations.list

  const container = document.getElementById('root')!

  try {
    // -------------------------------------------------------------------------
    // Test 1: AgentReasoningPicker mount normalization on unsupported model
    // -------------------------------------------------------------------------
    {
      invalidateProviderCatalog()
      let getProviderCalls = 0
      providersApi.list = async () => [openAiProvider, ollamaProvider]
      providersApi.get = async (id: string) => {
        getProviderCalls += 1
        return id === 'openai' ? openAiProvider : null
      }
      providersApi.detectOllama = async () => ({ available: false, models: [] })
      await loadProviderCatalog({ force: true })

      const selectedValues: AgentReasoningSelection[] = []
      const root = createRoot(container)
      await act(async () => {
        root.render(
          React.createElement(
            TooltipProvider,
            null,
            React.createElement(AgentReasoningPicker, {
              providerId: 'openai',
              model: 'gpt-4o',
              value: { kind: 'effort', value: 'high' },
              disabled: false,
              onSelect: async (selection: AgentReasoningSelection) => {
                selectedValues.push(selection)
              },
            }),
          ),
        )
      })

      assert.ok(
        selectedValues.length >= 1,
        'AgentReasoningPicker must normalize stale effort=high on unsupported gpt-4o',
      )
      for (const item of selectedValues) {
        assert.deepEqual(
          item,
          { kind: 'auto' },
          'AgentReasoningPicker must normalize stale effort=high on unsupported gpt-4o to { kind: "auto" }',
        )
      }
      const callsBeforeAutoRender = selectedValues.length
      const trigger = container.querySelector('[data-testid="agent-reasoning-trigger"]') as HTMLButtonElement | null
      assert.ok(trigger, 'Reasoning trigger button should render')
      assert.equal(trigger.disabled, true, 'Reasoning dropdown must remain disabled on unsupported model')
      assert.equal(getProviderCalls, 0, 'Cached provider should not trigger extra providers.get IPC')

      // Re-rendering with already-normalized { kind: 'auto' } must not call onSelect again
      await act(async () => {
        root.render(
          React.createElement(
            TooltipProvider,
            null,
            React.createElement(AgentReasoningPicker, {
              providerId: 'openai',
              model: 'gpt-4o',
              value: { kind: 'auto' },
              disabled: false,
              onSelect: async (selection: AgentReasoningSelection) => {
                selectedValues.push(selection)
              },
            }),
          ),
        )
      })
      assert.equal(
        selectedValues.length,
        callsBeforeAutoRender,
        'Already-auto unsupported model must not invoke onSelect again',
      )

      await act(async () => {
        root.unmount()
      })
      console.log('PASS  AgentReasoningPicker normalizes stale effort=high on unsupported gpt-4o')
    }

    // -------------------------------------------------------------------------
    // Test 2: AgentSidebar handleSelectModel normalizes reasoning before saving
    // -------------------------------------------------------------------------
    {
      invalidateProviderCatalog()
      let getProviderCalls = 0
      const savedAgents: AgentConfig[] = []
      const initialAgent: AgentConfig = {
        id: 'agent-1',
        name: 'Writer',
        role: 'Assistant',
        systemPrompt: 'Help',
        providerId: 'openai',
        model: 'gpt-5.2',
        reasoning: { kind: 'effort', value: 'high' },
        color: '#6366f1',
        enabled: true,
      }

      providersApi.list = async () => [openAiProvider, ollamaProvider]
      providersApi.get = async (id: string) => {
        getProviderCalls += 1
        if (id === 'openai') return openAiProvider
        if (id === 'ollama') return ollamaProvider
        throw new Error('provider unavailable')
      }
      providersApi.detectOllama = async () => ({ available: false, models: [] })
      providersApi.auth.getAll = async () => ({ openai: { configured: true, type: 'api' } })
      agentsApi.list = async () => [initialAgent]
      agentsApi.save = async (agent: AgentConfig) => {
        savedAgents.push(agent)
        return [agent]
      }
      agentsApi.conversations.list = async () => []

      await loadProviderCatalog({ force: true })
      useAgentStore.setState({
        agents: [initialAgent],
        activeAgentId: initialAgent.id,
        messages: {},
        conversationSummaries: [],
        isRunning: false,
      })

      const root = createRoot(container)
      await act(async () => {
        root.render(
          React.createElement(
            TooltipProvider,
            null,
            React.createElement(AgentSidebar, {}),
          ),
        )
      })

      // Open AgentModelPicker and click gpt-4o
      const modelTrigger = container.querySelector('[data-testid="agent-model-picker-trigger"]') as HTMLButtonElement | null
      assert.ok(modelTrigger, 'AgentModelPicker trigger should render inside AgentSidebar')
      await act(async () => {
        modelTrigger.click()
      })

      const gpt4oOption = document.querySelector('[data-testid="agent-model-option-openai-gpt-4o"]') as HTMLElement | null
      assert.ok(gpt4oOption, 'gpt-4o option should appear in AgentModelPicker menu')
      await act(async () => {
        gpt4oOption.click()
      })

      assert.ok(savedAgents.length >= 1, 'handleSelectModel must persist agent config')
      const persisted = savedAgents[savedAgents.length - 1]
      assert.equal(persisted.providerId, 'openai')
      assert.equal(persisted.model, 'gpt-4o')
      assert.deepEqual(
        persisted.reasoning,
        { kind: 'auto' },
        'Switching from gpt-5.2 (effort=high) to gpt-4o (unsupported) must persist { kind: "auto" }',
      )
      assert.equal(getProviderCalls, 0, 'Cached provider switch must make zero extra providers.get IPC calls')

      await act(async () => {
        root.unmount()
      })
      console.log('PASS  AgentSidebar handleSelectModel persists { kind: "auto" } on gpt-5.2 -> gpt-4o switch')
    }

    // -------------------------------------------------------------------------
    // Test 3: SessionCachePill scopes by active providerId + model & stays render-isolated
    // -------------------------------------------------------------------------
    {
      const agentId = 'agent-cache'
      const anthropicAgent: AgentConfig = {
        id: agentId,
        name: 'Analyst',
        role: 'Assistant',
        systemPrompt: 'Help',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-6',
        reasoning: { kind: 'auto' },
        color: '#6366f1',
        enabled: true,
      }

      useAgentStore.setState({
        agents: [anthropicAgent],
        activeAgentId: agentId,
        messages: {
          [agentId]: [
            { role: 'user', content: 'hi' },
            {
              role: 'assistant',
              content: 'anthropic cached reply',
              providerId: 'anthropic',
              model: 'claude-sonnet-4-6',
              cacheUsage: makeUsage({ cacheReadTokens: 9000, cacheWriteTokens: 0, cacheMissTokens: 1000, requests: 1 }),
            },
          ],
        },
        drafts: {},
        attachmentDrafts: {},
        isRunning: false,
      })

      const root = createRoot(container)
      const renderChat = (agent: AgentConfig) =>
        React.createElement(
          TooltipProvider,
          null,
          React.createElement(AgentChat, {
            agentId: agent.id,
            agentName: agent.name,
            providerId: agent.providerId,
            model: agent.model,
            reasoning: agent.reasoning,
            conversations: [],
            isImportingCodex: false,
            codexImportResult: null,
            isRunning: false,
            onStop: () => {},
            onSend: () => {},
            onSelectModel: async () => {},
            onSelectReasoning: async () => {},
            onConfigureProviders: () => {},
            onEditAgent: () => {},
            onClearHistory: () => {},
            onNewConversation: () => {},
            onImportCodex: () => {},
            onLoadConversation: () => {},
          }),
        )

      await act(async () => {
        root.render(renderChat(anthropicAgent))
      })

      // Anthropic shows 90%
      let pill = container.querySelector('[data-testid="agent-session-cache-rate"]')
      assert.ok(pill, 'SessionCachePill should be visible for measured Anthropic turns')
      assert.match(pill.textContent ?? '', /90%/)

      // Switch to Ollama -> pill hides
      const ollamaAgent: AgentConfig = { ...anthropicAgent, providerId: 'ollama', model: 'llama3.2' }
      await act(async () => {
        useAgentStore.setState({ agents: [ollamaAgent] })
        root.render(renderChat(ollamaAgent))
      })
      pill = container.querySelector('[data-testid="agent-session-cache-rate"]')
      assert.equal(pill, null, 'SessionCachePill must hide when switching from Anthropic (90%) to unmeasured Ollama')

      // Switch to OpenAI + uncached OpenAI turn -> pill shows 0%, not blended 60%
      const openAiAgent: AgentConfig = { ...anthropicAgent, providerId: 'openai', model: 'gpt-4o' }
      await act(async () => {
        useAgentStore.setState((state: { messages: Record<string, unknown[]> }) => ({
          agents: [openAiAgent],
          messages: {
            ...state.messages,
            [agentId]: [
              ...(state.messages[agentId] ?? []),
              {
                role: 'assistant',
                content: 'openai uncached reply',
                providerId: 'openai',
                model: 'gpt-4o',
                cacheUsage: makeUsage({ cacheReadTokens: 0, cacheWriteTokens: 0, cacheMissTokens: 5000, requests: 1 }),
              },
            ],
          },
        }))
        root.render(renderChat(openAiAgent))
      })
      pill = container.querySelector('[data-testid="agent-session-cache-rate"]')
      assert.ok(pill, 'SessionCachePill should appear after measured OpenAI turn')
      assert.match(pill.textContent ?? '', /0%/)
      assert.doesNotMatch(pill.textContent ?? '', /60%/)

      // Streaming token deltas without cacheUsage changes must NOT re-render SessionCachePill
      renderCounts.clear()
      trackingRenders = true
      await act(async () => {
        useAgentStore.getState().setActiveRunId('run-stream-1')
        useAgentStore.getState().appendAssistantStream(agentId, 'run-stream-1', 'run-stream-1', 'delta 1 ')
        useAgentStore.getState().appendAssistantStream(agentId, 'run-stream-1', 'run-stream-1', 'delta 2 ')
        useAgentStore.getState().appendAssistantStream(agentId, 'run-stream-1', 'run-stream-1', 'delta 3')
      })
      trackingRenders = false
      assert.equal(
        renderCounts.get('SessionCachePill') ?? 0,
        0,
        'Streaming token deltas without cacheUsage changes must not re-render SessionCachePill',
      )

      await act(async () => {
        root.unmount()
      })
      console.log('PASS  SessionCachePill scopes by provider/model and avoids streaming re-renders')
    }

    // Test 4: SessionCachePill distinguishes empty vs unmeasured assistant turns
    {
      const agentId = 'agent-unmeasured'
      const ollamaAgent: AgentConfig = {
        id: agentId,
        name: 'Local',
        role: 'Assistant',
        systemPrompt: 'Help',
        providerId: 'ollama',
        model: 'llama3.2',
        reasoning: { kind: 'auto' },
        color: '#6366f1',
        enabled: true,
      }

      useAgentStore.setState({
        agents: [ollamaAgent],
        activeAgentId: agentId,
        messages: { [agentId]: [] },
        drafts: {},
        attachmentDrafts: {},
        isRunning: false,
      })

      const root = createRoot(container)
      const renderChat = () =>
        React.createElement(
          TooltipProvider,
          null,
          React.createElement(AgentChat, {
            agentId: ollamaAgent.id,
            agentName: ollamaAgent.name,
            providerId: ollamaAgent.providerId,
            model: ollamaAgent.model,
            reasoning: ollamaAgent.reasoning,
            conversations: [],
            isImportingCodex: false,
            codexImportResult: null,
            isRunning: false,
            onStop: () => {},
            onSend: () => {},
            onSelectModel: async () => {},
            onSelectReasoning: async () => {},
            onConfigureProviders: () => {},
            onEditAgent: () => {},
            onClearHistory: () => {},
            onNewConversation: () => {},
            onImportCodex: () => {},
            onLoadConversation: () => {},
          }),
        )

      await act(async () => {
        root.render(renderChat())
      })
      assert.equal(
        container.querySelector('[data-testid="agent-session-cache-rate"]'),
        null,
        'Empty conversation must render no SessionCachePill',
      )

      await act(async () => {
        useAgentStore.setState({
          messages: {
            [agentId]: [
              { role: 'user', content: 'hello' },
              {
                role: 'assistant',
                content: 'local reply',
                providerId: 'ollama',
                model: 'llama3.2',
                cacheUsage: makeUsage({ measured: false, promptTokens: 500, requests: 1 }),
              },
            ],
          },
        })
      })
      const pill = container.querySelector('[data-testid="agent-session-cache-rate"]')
      assert.ok(pill, 'Unmeasured assistant turn must render unsupported SessionCachePill')
      assert.equal(pill.getAttribute('data-cache-state'), 'unmeasured')
      assert.ok(
        pill.className.includes('bg-muted/50') && pill.className.includes('text-muted-foreground'),
        'Unsupported pill must use neutral tone classes',
      )
      assert.ok((pill.getAttribute('title') ?? '').length > 0, 'Unsupported pill must include a tooltip')

      await act(async () => {
        root.unmount()
      })
      console.log('PASS  SessionCachePill distinguishes empty sessions from unmeasured providers')
    }

    // Test 5: CollaborationChat derives cache badge tone from computeSessionCacheMetrics
    {
      const collaborationChatPath = '../src/components/agent/CollaborationChat'
      const { CollaborationChat } = await import(collaborationChatPath)
      const { SESSION_CACHE_TONE_CLASS } = await import('../src/lib/agent-session-cache')
      const root = createRoot(container)
      const cases = [
        {
          name: 'neutral (0% hit, 0 writes)',
          usage: makeUsage({ measured: true, cacheReadTokens: 0, cacheWriteTokens: 0, cacheMissTokens: 10_000, requests: 1 }),
          expectedTone: 'neutral' as const,
        },
        {
          name: 'warmed (0% hit, writes > 0)',
          usage: makeUsage({ measured: true, cacheReadTokens: 0, cacheWriteTokens: 4_000, cacheMissTokens: 1_000, requests: 1 }),
          expectedTone: 'warmed' as const,
        },
        {
          name: 'partial (< 50% hit)',
          usage: makeUsage({ measured: true, cacheReadTokens: 9_500, cacheWriteTokens: 0, cacheMissTokens: 12_500, requests: 2 }),
          expectedTone: 'partial' as const,
        },
        {
          name: 'high (>= 50% hit)',
          usage: makeUsage({ measured: true, cacheReadTokens: 6_000, cacheWriteTokens: 0, cacheMissTokens: 4_000, requests: 2 }),
          expectedTone: 'high' as const,
        },
      ]

      for (const testCase of cases) {
        await act(async () => {
          root.render(
            React.createElement(CollaborationChat, {
              events: [
                {
                  runId: 'run-tone',
                  windowLabel: 'main',
                  type: 'agent-complete',
                  timestamp: 1,
                  agentId: 'a1',
                  cacheUsage: testCase.usage,
                },
              ],
              agents: [],
              providers: [],
              mode: 'directed',
              isRunning: false,
              isStopping: false,
              onStop: () => {},
              onClose: () => {},
            }),
          )
        })
        const badge = container.querySelector('[data-testid="collaboration-cache-rate"]')
        assert.ok(badge, `CollaborationChat badge must render for ${testCase.name}`)
        assert.equal(badge.getAttribute('data-cache-tone'), testCase.expectedTone)
        for (const cls of SESSION_CACHE_TONE_CLASS[testCase.expectedTone].split(' ')) {
          assert.ok(
            badge.className.includes(cls),
            `CollaborationChat badge for ${testCase.name} must include tone class "${cls}", got "${badge.className}"`,
          )
        }
      }

      await act(async () => {
        root.unmount()
      })
      console.log('PASS  CollaborationChat derives neutral/warmed/partial/high cache badge tones')
    }

    // Test 6: CollaborationChat resets measuredHeightsRef on truncation / run switch via head fingerprint
    {
      const collaborationChatPath = '../src/components/agent/CollaborationChat'
      const {
        CollaborationChat,
        computeTranscriptHeadFingerprint,
      } = await import(collaborationChatPath)
      const { createCollaborationTranscriptBuilder } = await import('../src/lib/collaboration-transcript')

      const makeSpeechEvents = (
        runId: string,
        count: number,
        startIdx = 0,
        includeRunStart = true,
        truncatedCount?: number,
      ) => {
        const list: Array<{
          runId: string
          windowLabel: string
          type: 'run-start' | 'events-truncated' | 'agent-message'
          timestamp: number
          agentId?: string
          agentName?: string
          content: string
        }> = []
        if (includeRunStart) {
          list.push({
            runId,
            windowLabel: 'main',
            type: 'run-start',
            timestamp: 1000,
            content: `Task for ${runId}`,
          })
        }
        if (truncatedCount !== undefined) {
          list.push({
            runId,
            windowLabel: 'main',
            type: 'events-truncated',
            timestamp: 1000,
            content: String(truncatedCount),
          })
        }
        for (let i = 0; i < count; i += 1) {
          const seq = startIdx + i
          list.push({
            runId,
            windowLabel: 'main',
            type: 'agent-message',
            timestamp: 2000 + seq,
            agentId: seq % 2 === 0 ? 'a1' : 'a2',
            agentName: seq % 2 === 0 ? 'Agent 1' : 'Agent 2',
            content: `Message ${seq}`,
          })
        }
        return list
      }

      const builder = createCollaborationTranscriptBuilder()
      assert.equal(computeTranscriptHeadFingerprint([], []), undefined)

      const run1Events = makeSpeechEvents('run-1', 30)
      const run1Items = builder.update(run1Events, [], 'directed')
      const fpInitial = computeTranscriptHeadFingerprint(run1Items, run1Events)
      assert.ok(fpInitial, 'non-empty transcript must produce a head fingerprint')

      const run1Appended = [
        ...run1Events,
        {
          runId: 'run-1',
          windowLabel: 'main',
          type: 'agent-message' as const,
          timestamp: 9999,
          agentId: 'a1',
          agentName: 'Agent 1',
          content: 'Tail append',
        },
      ]
      const run1AppendedItems = builder.update(run1Appended, [], 'directed')
      assert.equal(
        computeTranscriptHeadFingerprint(run1AppendedItems, run1Appended),
        fpInitial,
        'normal tail append must keep head fingerprint unchanged',
      )

      const run1Truncated = makeSpeechEvents('run-1', 30, 5, true, 5)
      const run1TruncatedItems = builder.update(run1Truncated, [], 'directed')
      assert.equal(run1TruncatedItems[0]?.key, 'item-0', 'truncated rebuild still starts at item-0')
      const fpTruncated5 = computeTranscriptHeadFingerprint(run1TruncatedItems, run1Truncated)
      assert.notEqual(
        fpTruncated5,
        fpInitial,
        'truncation rebuild with preserved run-start must change head fingerprint even when items[0].key stays item-0',
      )

      const run1TruncatedAgain = makeSpeechEvents('run-1', 30, 6, true, 6)
      const run1TruncatedAgainItems = builder.update(run1TruncatedAgain, [], 'directed')
      assert.notEqual(
        computeTranscriptHeadFingerprint(run1TruncatedAgainItems, run1TruncatedAgain),
        fpTruncated5,
        'subsequent truncation increment must change head fingerprint',
      )

      const run2Events = makeSpeechEvents('run-2', 30)
      const run2Items = builder.update(run2Events, [], 'directed')
      assert.equal(run2Items[0]?.key, 'item-0', 'new run rebuild still starts at item-0')
      assert.notEqual(
        computeTranscriptHeadFingerprint(run2Items, run2Events),
        fpInitial,
        'switching to a new run must change head fingerprint even when items[0].key stays item-0',
      )

      // Component-level check: verify measuredHeightsRef is reused on tail append
      // and cleared when a truncation/new-run rebuild reuses key "item-0".
      const origGetBoundingClientRect = jsdomWindow.HTMLElement.prototype.getBoundingClientRect
      let mockRowHeight = 200
      jsdomWindow.HTMLElement.prototype.getBoundingClientRect = function patchedRect() {
        const isRow = typeof this.getAttribute === 'function' && this.hasAttribute('data-transcript-row-key')
        const h = isRow ? mockRowHeight : 0
        return {
          x: 0,
          y: 0,
          width: 300,
          height: h,
          top: 0,
          right: 300,
          bottom: h,
          left: 0,
          toJSON: () => ({}),
        } as DOMRect
      }

      const root = createRoot(container)
      try {
        // Render Run 1 with 30 items and mockRowHeight = 200 so measuredHeightsRef stores 200px rows.
        await act(async () => {
          root.render(
            React.createElement(CollaborationChat, {
              events: run1Events,
              agents: [],
              providers: [],
              mode: 'directed',
              isRunning: true,
              isStopping: false,
              onStop: () => {},
              onClose: () => {},
            }),
          )
        })
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 25))
        })

        // Switch mock height to 0 so subsequent renders only reflect previously cached heights vs estimates.
        mockRowHeight = 0
        await act(async () => {
          root.render(
            React.createElement(CollaborationChat, {
              events: run1Appended,
              agents: [],
              providers: [],
              mode: 'directed',
              isRunning: true,
              isStopping: false,
              onStop: () => {},
              onClose: () => {},
            }),
          )
        })
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 25))
        })

        const spacerAfterAppend = container.querySelector('[data-testid="collaboration-window-top-spacer"]') as HTMLElement | null
        assert.ok(spacerAfterAppend, 'windowed transcript must render top spacer after tail append')
        const topHeightAfterAppend = Number.parseFloat(spacerAfterAppend.style.height || '0')
        assert.ok(
          topHeightAfterAppend > 1500,
          `tail append must preserve 200px measured heights (got topSpacer=${topHeightAfterAppend})`,
        )

        // Now trigger a truncated rebuild whose first item key is still "item-0".
        await act(async () => {
          root.render(
            React.createElement(CollaborationChat, {
              events: run1Truncated,
              agents: [],
              providers: [],
              mode: 'directed',
              isRunning: true,
              isStopping: false,
              onStop: () => {},
              onClose: () => {},
            }),
          )
        })
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 25))
        })

        const spacerAfterTruncate = container.querySelector('[data-testid="collaboration-window-top-spacer"]') as HTMLElement | null
        assert.ok(spacerAfterTruncate, 'windowed transcript must render top spacer after truncation rebuild')
        const topHeightAfterTruncate = Number.parseFloat(spacerAfterTruncate.style.height || '0')
        assert.ok(
          topHeightAfterTruncate < topHeightAfterAppend - 400,
          `truncation rebuild must evict stale 200px heights (before=${topHeightAfterAppend}, after=${topHeightAfterTruncate})`,
        )

        // Clearing events to [] must also clear measuredHeightsRef so the next session starts clean.
        mockRowHeight = 200
        await act(async () => {
          root.render(
            React.createElement(CollaborationChat, {
              events: run2Events,
              agents: [],
              providers: [],
              mode: 'directed',
              isRunning: true,
              isStopping: false,
              onStop: () => {},
              onClose: () => {},
            }),
          )
        })
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 25))
        })
        await act(async () => {
          root.render(
            React.createElement(CollaborationChat, {
              events: [],
              agents: [],
              providers: [],
              mode: 'directed',
              isRunning: false,
              isStopping: false,
              onStop: () => {},
              onClose: () => {},
            }),
          )
        })
        mockRowHeight = 0
        await act(async () => {
          root.render(
            React.createElement(CollaborationChat, {
              events: run2Events,
              agents: [],
              providers: [],
              mode: 'directed',
              isRunning: true,
              isStopping: false,
              onStop: () => {},
              onClose: () => {},
            }),
          )
        })
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 25))
        })
        const spacerAfterEmptyReset = container.querySelector('[data-testid="collaboration-window-top-spacer"]') as HTMLElement | null
        assert.ok(spacerAfterEmptyReset, 'windowed transcript must render top spacer after empty reset')
        const topHeightAfterEmptyReset = Number.parseFloat(spacerAfterEmptyReset.style.height || '0')
        assert.ok(
          topHeightAfterEmptyReset < topHeightAfterAppend - 400,
          `clearing events to [] must evict measuredHeightsRef (before=${topHeightAfterAppend}, after=${topHeightAfterEmptyReset})`,
        )
      } finally {
        jsdomWindow.HTMLElement.prototype.getBoundingClientRect = origGetBoundingClientRect
        await act(async () => {
          root.unmount()
        })
      }
      console.log('PASS  CollaborationChat evicts measuredHeightsRef on truncation/run switch while preserving cache on tail append')
    }

    // Test 7: CollaborationChat falls back to store activeRunId on first frame in collaboration mode only
    {
      const collaborationChatPath = '../src/components/agent/CollaborationChat'
      const {
        CollaborationChat,
        resolveActiveCollaborationRunId,
      } = await import(collaborationChatPath)
      const { useAgentStore } = await import('../src/stores/agent.store')

      assert.equal(
        resolveActiveCollaborationRunId([], 'collab-1', 'collaboration', true),
        'collab-1',
        'must fall back to store activeRunId when events are empty during collaboration run',
      )
      assert.equal(
        resolveActiveCollaborationRunId([], 'single-1', 'single', true),
        undefined,
        'must not fall back to single-agent activeRunId',
      )
      assert.equal(
        resolveActiveCollaborationRunId([], 'collab-1', 'collaboration', false),
        undefined,
        'must not fall back to store activeRunId when not running',
      )
      assert.equal(
        resolveActiveCollaborationRunId(
          [{ runId: 'collab-from-events', windowLabel: 'main', type: 'run-start', timestamp: 1, content: 'go' }],
          'collab-store',
          'collaboration',
          true,
        ),
        'collab-from-events',
        'must prefer latest runId from events over store activeRunId',
      )

      const root = createRoot(container)
      const makeProposal = (operationId: string, runId: string) => ({
        operationId,
        runId,
        agentId: 'a1',
        agentName: 'Agent 1',
        action: 'replaceText' as const,
        policy: 'confirm' as const,
        status: 'pending' as const,
        preview: {
          canApply: true,
          action: 'replaceText' as const,
          filePath: 'report.docx',
          engine: 'superdoc' as const,
          baseRevision: 1,
          locationLabel: 'Section 1',
          summary: 'Update heading',
          hunks: [],
          warnings: [],
        },
        createdAt: 1,
        updatedAt: 1,
      })

      try {
        await act(async () => {
          useAgentStore.getState().setActiveRunId('collab-first-frame', 'collaboration')
          useAgentStore.setState({
            documentProposals: [makeProposal('op-collab-1', 'collab-first-frame')],
          })
          root.render(
            React.createElement(CollaborationChat, {
              events: [],
              agents: [],
              providers: [],
              mode: 'directed',
              isRunning: true,
              isStopping: false,
              onStop: () => {},
              onClose: () => {},
            }),
          )
        })

        const collabCard = container.querySelector('[data-testid="document-proposal-card"]')
        assert.ok(
          collabCard,
          'CollaborationChat must render pending proposal on first frame via store activeRunId fallback',
        )

        // Single-agent activeRunId must not leak into CollaborationChat.
        await act(async () => {
          useAgentStore.getState().setActiveRunId('single-run-1', 'single')
          useAgentStore.setState({
            documentProposals: [makeProposal('op-single-1', 'single-run-1')],
          })
          root.render(
            React.createElement(CollaborationChat, {
              events: [],
              agents: [],
              providers: [],
              mode: 'directed',
              isRunning: true,
              isStopping: false,
              onStop: () => {},
              onClose: () => {},
            }),
          )
        })

        const leakedCard = container.querySelector('[data-testid="document-proposal-card"]')
        assert.equal(
          leakedCard,
          null,
          'CollaborationChat must not render proposals belonging to a single-agent activeRunId',
        )
      } finally {
        await act(async () => {
          useAgentStore.getState().setActiveRunId(null)
          useAgentStore.setState({ documentProposals: [] })
          root.unmount()
        })
      }
      console.log('PASS  CollaborationChat falls back to collaboration store activeRunId on first frame without leaking single-agent runs')
    }
  } finally {
    providersApi.list = origProvidersList
    providersApi.get = origProvidersGet
    providersApi.detectOllama = origDetectOllama
    providersApi.auth.getAll = origAuthGetAll
    agentsApi.list = origAgentsList
    agentsApi.save = origAgentsSave
    agentsApi.conversations.list = origConversationsList
  }
}

runTests().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
