/**
 * Regression tests for AgentSidebar conversation loading and auto Codex import:
 * 1. Unmounting while conversations.list() is in flight skips stale state updates.
 * 2. Cold-start conversations.list() transient rejection does not lock out
 *    handleOpenHistory() retry or last-conversation restore once backend recovers.
 * 3. triggerAutoCodexImport() resets codexAutoImportStarted on rejection so
 *    re-opening Chat History retries import and does not repeat after success.
 * 4. Rapid concurrent handleOpenHistory() calls reuse the in-flight Promise
 *    instead of triggering duplicate conversations.list() IPC calls.
 */
import assert from 'node:assert/strict'
import Module from 'node:module'
import { JSDOM } from 'jsdom'
import type { AgentConfig } from '../src/types/agent'
import type { CodexImportResult, ConversationRecord, ConversationSummary } from '../src/types/generated'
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
Object.defineProperty(globalThis, 'localStorage', { value: jsdomWindow.localStorage, configurable: true, writable: true })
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

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const openAiProvider: ProviderDefinition = {
  id: 'openai',
  name: 'OpenAI',
  api: 'https://api.openai.com/v1',
  env: ['OPENAI_API_KEY'],
  npm: '@ai-sdk/openai',
  protocol: 'openai-compatible',
  isLocal: false,
  models: [{ id: 'gpt-4o', name: 'GPT-4o' }],
}

const testAgent: AgentConfig = {
  id: 'agent-1',
  name: 'Writer',
  role: 'Assistant',
  systemPrompt: 'Help',
  providerId: 'openai',
  model: 'gpt-4o',
  reasoning: { kind: 'auto' },
  color: '#6366f1',
  enabled: true,
}

function makeSummary(id: string, title = 'Restored Chat'): ConversationSummary {
  return {
    id,
    title,
    source: 'native',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    messageCount: 2,
    importedMessageCount: 0,
    archived: false,
    sourceSize: 128,
    sourceModifiedAt: 1_700_000_000_000,
  }
}

function makeConversationRecord(id: string, title = 'Restored Chat'): ConversationRecord {
  return {
    summary: makeSummary(id, title),
    messages: [
      { role: 'user', content: 'Previous question', timestamp: 1_700_000_000_000 },
      { role: 'assistant', content: 'Previous answer', timestamp: 1_700_000_001_000 },
    ],
  }
}

function makeCodexImportResult(imported = 1): CodexImportResult {
  return {
    discovered: imported,
    imported,
    updated: 0,
    skipped: 0,
    failed: 0,
    messages: imported * 2,
    failures: [],
  }
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

async function runTests(): Promise<void> {
  const React = await import('react')
  const { act } = React
  const { createRoot } = await import('react-dom/client')

  const tooltipPath = '../src/components/ui/tooltip'
  const sidebarPath = '../src/components/agent/AgentSidebar'
  const storePath = '../src/stores/agent.store'
  const platformPath = '../src/platform'
  const transportPath = '../src/platform/transport'
  const catalogPath = '../src/lib/provider-catalog-cache'
  const lifecyclePath = '../src/lib/agent-session-lifecycle'

  const { TooltipProvider } = await import(tooltipPath)
  const { AgentSidebar } = await import(sidebarPath)
  const { useAgentStore } = await import(storePath)
  const { desktopApi } = await import(platformPath)
  const { configureTauriBindings } = await import(transportPath)
  const { invalidateProviderCatalog, loadProviderCatalog } = await import(catalogPath)
  const { setLastConversationId, clearLastConversationId } = await import(lifecyclePath)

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
    conversations: {
      list: () => Promise<ConversationSummary[]>
      get: (id: string) => Promise<ConversationRecord>
      importCodex: () => Promise<CodexImportResult>
    }
  }

  const origProvidersList = providersApi.list
  const origProvidersGet = providersApi.get
  const origDetectOllama = providersApi.detectOllama
  const origAuthGetAll = providersApi.auth.getAll
  const origAgentsList = agentsApi.list
  const origConversationsList = agentsApi.conversations.list
  const origConversationsGet = agentsApi.conversations.get
  const origImportCodex = agentsApi.conversations.importCodex
  const origConsoleError = console.error

  const idleCallbacks = new Map<number, () => void>()
  let nextIdleId = 1
  const idleWindow = jsdomWindow as unknown as {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
    cancelIdleCallback?: (id: number) => void
  }
  const origRequestIdleCallback = idleWindow.requestIdleCallback
  const origCancelIdleCallback = idleWindow.cancelIdleCallback
  idleWindow.requestIdleCallback = (cb: () => void) => {
    const id = nextIdleId++
    idleCallbacks.set(id, cb)
    return id
  }
  idleWindow.cancelIdleCallback = (id: number) => {
    idleCallbacks.delete(id)
  }

  const runPendingIdleCallbacks = async (): Promise<void> => {
    const callbacks = [...idleCallbacks.values()]
    idleCallbacks.clear()
    await act(async () => {
      for (const cb of callbacks) {
        cb()
      }
      await flushMicrotasks()
    })
  }

  const resetStore = (): void => {
    useAgentStore.setState({
      agents: [testAgent],
      activeAgentId: testAgent.id,
      messages: {},
      conversationIds: {},
      conversationSummaries: [],
      codexImportResult: null,
      isImportingCodex: false,
      isRunning: false,
      activeRunId: null,
      isStopping: false,
      taskStatus: '',
    })
  }

  const container = document.getElementById('root')!
  const capturedConsoleErrors: string[] = []
  console.error = (...args: unknown[]) => {
    capturedConsoleErrors.push(args.map((arg) => String(arg)).join(' '))
  }

  configureTauriBindings({
    invoke: async <T>() => undefined as unknown as T,
    listen: async () => () => {},
  })

  try {
    providersApi.list = async () => [openAiProvider]
    providersApi.get = async (id: string) => (id === 'openai' ? openAiProvider : null)
    providersApi.detectOllama = async () => ({ available: false, models: [] })
    providersApi.auth.getAll = async () => ({ openai: { configured: true, type: 'api' } })
    agentsApi.list = async () => [testAgent]

    invalidateProviderCatalog()
    await loadProviderCatalog({ force: true })

    // -------------------------------------------------------------------------
    // Test 1: Unmounting while conversations.list() is in flight skips updates
    // -------------------------------------------------------------------------
    {
      resetStore()
      clearLastConversationId(testAgent.id)
      const deferredList = createDeferred<ConversationSummary[]>()
      let listCalls = 0
      agentsApi.conversations.list = () => {
        listCalls += 1
        return deferredList.promise
      }
      agentsApi.conversations.get = async (id: string) => makeConversationRecord(id)
      agentsApi.conversations.importCodex = async () => makeCodexImportResult(0)

      const root = createRoot(container)
      await act(async () => {
        root.render(
          React.createElement(
            TooltipProvider,
            null,
            React.createElement(AgentSidebar, {}),
          ),
        )
        await flushMicrotasks()
      })

      // Trigger cold-start idle load; request remains pending.
      await runPendingIdleCallbacks()
      assert.equal(listCalls, 1, 'Idle load should start one conversations.list() request')

      // Unmount before the in-flight request settles.
      await act(async () => {
        root.unmount()
      })

      // Now resolve the in-flight request; unmounted sidebar must ignore it.
      await act(async () => {
        deferredList.resolve([makeSummary('conv-late')])
        await flushMicrotasks()
      })

      assert.equal(
        useAgentStore.getState().conversationSummaries.length,
        0,
        'Late conversations.list() response after unmount must not update store summaries',
      )
      console.log('PASS  unmount while conversations.list() is in flight skips stale state updates')
    }

    // -------------------------------------------------------------------------
    // Test 2: Cold-start list failure -> handleOpenHistory retry + restore +
    //         triggerAutoCodexImport failure reset & retry
    // -------------------------------------------------------------------------
    {
      resetStore()
      setLastConversationId(testAgent.id, 'conv-restore')
      let listCalls = 0
      let getCalls = 0
      let importCodexCalls = 0

      agentsApi.conversations.list = async () => {
        listCalls += 1
        if (listCalls === 1) {
          throw new Error('transient startup IPC failure')
        }
        return [makeSummary('conv-restore')]
      }
      agentsApi.conversations.get = async (id: string) => {
        getCalls += 1
        return makeConversationRecord(id)
      }
      agentsApi.conversations.importCodex = async () => {
        importCodexCalls += 1
        if (importCodexCalls === 1) {
          throw new Error('transient codex import failure')
        }
        return makeCodexImportResult(2)
      }

      const root = createRoot(container)
      await act(async () => {
        root.render(
          React.createElement(
            TooltipProvider,
            null,
            React.createElement(AgentSidebar, {}),
          ),
        )
        await flushMicrotasks()
      })

      // Trigger cold-start idle load (1st list call rejects).
      await runPendingIdleCallbacks()
      assert.equal(listCalls, 1, 'Cold start should have attempted conversations.list() once')
      assert.equal(getCalls, 0, 'Last conversation must not restore before conversations.list() succeeds')
      assert.equal(useAgentStore.getState().conversationSummaries.length, 0)
      assert.equal((useAgentStore.getState().messages[testAgent.id] ?? []).length, 0)

      // Backend recovers; user clicks Chat History button -> handleOpenHistory()
      const historyToggle = container.querySelector('[data-testid="agent-history-toggle"]') as HTMLButtonElement | null
      assert.ok(historyToggle, 'Chat History toggle button should render inside AgentSidebar')

      await act(async () => {
        historyToggle.click()
        await flushMicrotasks()
      })

      // Second conversations.list() must fire, mark conversationsLoaded = true,
      // update summaries, and trigger restoreLastAgentConversation().
      assert.equal(listCalls, 2, 'handleOpenHistory() must retry conversations.list() after cold-start failure')
      assert.equal(useAgentStore.getState().conversationSummaries.length, 1)
      assert.equal(useAgentStore.getState().conversationSummaries[0].id, 'conv-restore')
      assert.equal(getCalls, 1, 'Restoring last conversation must run once conversationsLoaded becomes true')
      assert.equal(
        (useAgentStore.getState().messages[testAgent.id] ?? []).length,
        2,
        'Restored conversation messages must be loaded into agent store',
      )

      // Meanwhile, 1st auto Codex import failed and must have reset codexAutoImportStarted.
      assert.equal(importCodexCalls, 1, 'First history open should attempt auto Codex import once')
      assert.equal(useAgentStore.getState().codexImportResult, null)

      // Close and reopen Chat History:
      // - conversationsLoadedRef is now true, so handleOpenHistory does NOT call list() directly.
      // - codexAutoImportStarted was reset on failure, so auto Codex import retries and succeeds
      //   (which then calls refreshConversations() once -> listCalls becomes 3).
      await act(async () => {
        historyToggle.click() // close
        await flushMicrotasks()
      })
      await act(async () => {
        historyToggle.click() // reopen
        await flushMicrotasks()
      })

      assert.equal(importCodexCalls, 2, 'Auto Codex import must retry after transient failure')
      assert.equal(useAgentStore.getState().codexImportResult?.imported, 2)
      assert.equal(listCalls, 3, 'Successful Codex import refreshes conversations list once')

      // Close and reopen Chat History a 3rd time:
      // Both conversationsLoadedRef and codexAutoImportStarted are now true -> zero extra IPC.
      await act(async () => {
        historyToggle.click() // close
        await flushMicrotasks()
      })
      await act(async () => {
        historyToggle.click() // reopen
        await flushMicrotasks()
      })

      assert.equal(listCalls, 3, 'Already-loaded history must not trigger redundant conversations.list()')
      assert.equal(importCodexCalls, 2, 'Succeeded auto Codex import must not repeat on subsequent opens')

      await act(async () => {
        root.unmount()
      })
      clearLastConversationId(testAgent.id)
      console.log('PASS  cold-start list failure retries via handleOpenHistory, restores last session, and retries failed auto Codex import')
    }

    // -------------------------------------------------------------------------
    // Test 3: Rapid concurrent handleOpenHistory() calls reuse in-flight Promise
    // -------------------------------------------------------------------------
    {
      resetStore()
      clearLastConversationId(testAgent.id)
      const deferredList = createDeferred<ConversationSummary[]>()
      let listCalls = 0
      agentsApi.conversations.list = () => {
        listCalls += 1
        return deferredList.promise
      }

      const root = createRoot(container)
      await act(async () => {
        root.render(
          React.createElement(
            TooltipProvider,
            null,
            React.createElement(AgentSidebar, {}),
          ),
        )
        await flushMicrotasks()
      })

      const historyToggle = container.querySelector('[data-testid="agent-history-toggle"]') as HTMLButtonElement | null
      assert.ok(historyToggle, 'Chat History toggle button should render')

      // Open -> close -> open -> close -> open while conversations.list() is still in flight.
      await act(async () => {
        historyToggle.click() // open #1 -> starts in-flight list()
        historyToggle.click() // close
        historyToggle.click() // open #2 -> must reuse in-flight Promise
        historyToggle.click() // close
        historyToggle.click() // open #3 -> must reuse in-flight Promise
        await flushMicrotasks()
      })

      // Also fire the cold-start idle callback while still in flight.
      await runPendingIdleCallbacks()

      assert.equal(listCalls, 1, 'Concurrent history opens and idle callback must share one in-flight conversations.list() call')

      await act(async () => {
        deferredList.resolve([makeSummary('conv-deduped')])
        await flushMicrotasks()
      })

      assert.equal(listCalls, 1)
      assert.equal(useAgentStore.getState().conversationSummaries.length, 1)
      assert.equal(useAgentStore.getState().conversationSummaries[0].id, 'conv-deduped')

      await act(async () => {
        root.unmount()
      })
      console.log('PASS  rapid concurrent handleOpenHistory() calls reuse in-flight Promise without duplicate IPC')
    }
  } finally {
    console.error = origConsoleError
    configureTauriBindings(undefined)
    providersApi.list = origProvidersList
    providersApi.get = origProvidersGet
    providersApi.detectOllama = origDetectOllama
    providersApi.auth.getAll = origAuthGetAll
    agentsApi.list = origAgentsList
    agentsApi.conversations.list = origConversationsList
    agentsApi.conversations.get = origConversationsGet
    agentsApi.conversations.importCodex = origImportCodex
    idleWindow.requestIdleCallback = origRequestIdleCallback
    idleWindow.cancelIdleCallback = origCancelIdleCallback
    dom.window.close()
  }
}

runTests().catch((error: unknown) => {
  console.error('FAIL', error)
  process.exitCode = 1
})
