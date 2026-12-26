import { expect, test, type Page } from './support/browser-acceptance'

interface MockConversationRecord {
  summary: {
    id: string
    source: 'app' | 'codex'
    title: string
    createdAt: number
    updatedAt: number
    messageCount: number
    archived: boolean
    projectPath: string | null
    originalProvider: string | null
    originalModel: string | null
  }
  messages: Array<{
    role: 'user' | 'assistant'
    content: string
    timestamp: number
    attachments?: Array<{ name: string; path: string }>
  }>
}

interface MockScenarioOptions {
  conversations?: MockConversationRecord[]
  /** When true, `agents_conversations_get` holds specified ids on a manual gate. */
  gatedGetIds?: string[]
  /** When true, `agents_chat` holds until released via `__WAE_CHAT_GATE__.resolve(...)`. */
  gateChat?: boolean
  /** Streamed chunks emitted immediately when `agents_chat` starts. */
  streamChunks?: string[]
  /** Return value for `agents_cancel`. */
  cancelResponse?: { success: boolean; alreadyFinished?: boolean }
  /** Reject the Nth (1-based) `agents_conversations_save` call. */
  failSaveOnCall?: number
}

async function installAgentSidebarMock(
  page: Page,
  options: MockScenarioOptions = {},
): Promise<void> {
  await page.addInitScript((opts) => {
    let callbackId = 0
    let messageIndex = 0
    const channelCallbacks = new Map<number, (message: unknown) => void>()

    const store = new Map<string, MockConversationRecord>()
    for (const record of opts.conversations ?? []) {
      store.set(record.summary.id, record)
    }

    const deleteCalls: string[] = []
    const saveCalls: Array<{
      id: string
      messages: Array<{ role: string; content: string }>
    }> = []
    const cancelCalls: string[] = []
    let saveCallCount = 0

    const getGates = new Map<string, () => void>()
    const gatedGetSet = new Set(opts.gatedGetIds ?? [])

    let chatResolver: ((value: unknown) => void) | null = null
    let chatRejecter: ((error: unknown) => void) | null = null
    let activeChatMeta: {
      runId: string
      agentId: string
      channelCallback?: (message: unknown) => void
    } | null = null

    const agents = [
      {
        id: 'writer',
        name: 'Writer',
        role: 'Assistant',
        systemPrompt: '',
        providerId: 'ollama',
        model: 'test-model',
        reasoning: null,
        color: '#2563eb',
        enabled: true,
        description: null,
      },
    ]

    Object.assign(window, {
      __TAURI_INTERNALS__: {
        transformCallback(callback: (message: unknown) => void) {
          callbackId += 1
          channelCallbacks.set(callbackId, callback)
          return callbackId
        },
        unregisterCallback(id: number) {
          channelCallbacks.delete(id)
        },
        invoke: async (command: string, args?: Record<string, unknown>) => {
          switch (command) {
            case 'plugin:event|listen':
              return ++callbackId
            case 'plugin:event|unlisten':
              return null
            case 'files_get_home':
              return { path: '/mock/home', grantId: 'home-grant' }
            case 'files_list':
            case 'files_search':
            case 'files_get_recent':
            case 'documents_list_fonts':
            case 'app_take_startup_files':
            case 'app_take_recovery_notices':
              return []
            case 'files_session_load':
              return {
                mainDirectory: null,
                currentDirectory: null,
                recentDirectories: [],
                openFiles: [],
                activeFile: null,
              }
            case 'files_session_save':
              return null
            case 'app_i18n_set_language':
            case 'app_theme_set':
            case 'app_startup_healthy':
            case 'documents_set_current_file':
              return { success: true }
            case 'agents_list':
              return agents
            case 'providers_list':
              return [
                {
                  id: 'ollama',
                  name: 'Ollama',
                  api: 'http://127.0.0.1:11434/v1',
                  npm: '',
                  env: [],
                  protocol: 'openaiCompatible',
                  models: [{ id: 'test-model', name: 'Test Model' }],
                  isCustom: false,
                  isLocal: true,
                },
              ]
            case 'providers_auth_status':
              return {}
            case 'agents_conversations_import_codex':
              return {
                discovered: 0,
                imported: 0,
                updated: 0,
                skipped: 0,
                failed: 0,
                messages: 0,
                failures: [],
              }
            case 'agents_conversations_list':
              return [...store.values()]
                .map((record) => record.summary)
                .sort((a, b) => b.updatedAt - a.updatedAt)
            case 'agents_conversations_get': {
              const id = String(args?.id ?? '')
              if (gatedGetSet.has(id)) {
                await new Promise<void>((resolve) => {
                  getGates.set(id, resolve)
                })
              }
              const record = store.get(id)
              if (!record) throw new Error(`Conversation ${id} not found`)
              return record
            }
            case 'agents_conversations_delete': {
              const id = String(args?.id ?? '')
              deleteCalls.push(id)
              store.delete(id)
              return true
            }
            case 'agents_conversations_save': {
              saveCallCount += 1
              const req = args?.request as {
                id: string
                messages: Array<{
                  role: 'user' | 'assistant'
                  content: string
                  timestamp: number
                }>
              }
              saveCalls.push({
                id: req.id,
                messages: req.messages.map((m) => ({
                  role: m.role,
                  content: m.content,
                })),
              })
              if (opts.failSaveOnCall && saveCallCount === opts.failSaveOnCall) {
                throw new Error('Simulated disk write failure')
              }
              const now = Date.now()
              const record: MockConversationRecord = {
                summary: {
                  id: req.id,
                  source: 'app',
                  title: req.messages[0]?.content.slice(0, 40) || 'Untitled',
                  createdAt: store.get(req.id)?.summary.createdAt ?? now,
                  updatedAt: now,
                  messageCount: req.messages.length,
                  archived: false,
                  projectPath: null,
                  originalProvider: 'ollama',
                  originalModel: 'test-model',
                },
                messages: req.messages,
              }
              store.set(req.id, record)
              return record
            }
            case 'agents_chat': {
              const req = args?.request as {
                agentId: string
                runId: string
              }
              const channel = args?.onEvent
              const channelId =
                typeof channel === 'object' && channel !== null
                  ? Number((channel as { id?: unknown }).id)
                  : Number(channel)
              const callback = channelCallbacks.get(channelId)
              activeChatMeta = {
                runId: req.runId,
                agentId: req.agentId,
                channelCallback: callback,
              }
              for (const chunk of opts.streamChunks ?? []) {
                callback?.({
                  index: messageIndex++,
                  message: {
                    type: 'agent-stream',
                    timestamp: Date.now(),
                    runId: req.runId,
                    agentId: req.agentId,
                    content: chunk,
                  },
                })
              }
              if (opts.gateChat) {
                return await new Promise((resolve, reject) => {
                  chatResolver = resolve
                  chatRejecter = reject
                })
              }
              return {
                agentId: req.agentId,
                agentName: 'Writer',
                providerId: 'ollama',
                model: 'test-model',
                response: 'Completed assistant reply',
                toolCalls: [],
                cacheUsage: null,
              }
            }
            case 'agents_cancel': {
              const runId = String(args?.runId ?? '')
              cancelCalls.push(runId)
              return opts.cancelResponse ?? { success: true }
            }
            default:
              return { success: true }
          }
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __WAE_TEST_STATE__: {
        getDeleteCalls: () => [...deleteCalls],
        getSaveCalls: () => saveCalls.map((call) => ({ ...call, messages: [...call.messages] })),
        getCancelCalls: () => [...cancelCalls],
        hasGetGate: (id: string) => getGates.has(id),
        releaseGetGate: (id: string) => {
          const resolve = getGates.get(id)
          if (resolve) {
            getGates.delete(id)
            resolve()
            return true
          }
          return false
        },
        isChatPending: () => chatResolver !== null,
        resolveChat: (result: unknown) => {
          const resolve = chatResolver
          chatResolver = null
          chatRejecter = null
          resolve?.(result)
        },
        rejectChat: (message: string) => {
          const reject = chatRejecter
          chatResolver = null
          chatRejecter = null
          reject?.(new Error(message))
        },
        emitStreamChunk: (content: string) => {
          if (!activeChatMeta?.channelCallback) return false
          activeChatMeta.channelCallback({
            index: messageIndex++,
            message: {
              type: 'agent-stream',
              timestamp: Date.now(),
              runId: activeChatMeta.runId,
              agentId: activeChatMeta.agentId,
              content,
            },
          })
          return true
        },
      },
    })
  }, options)
}

async function selectWriterAgent(page: Page): Promise<void> {
  await page.goto('/')
  const trigger = page.getByTestId('agent-selector-trigger')
  await expect(trigger).toBeVisible()
  await trigger.click()
  await page.getByTestId('agent-option-writer').click()
  await expect(page.getByTestId('agent-message-input')).toBeVisible()
}

function makeConversation(id: string, title: string, messageText: string, updatedAt: number): MockConversationRecord {
  return {
    summary: {
      id,
      source: 'app',
      title,
      createdAt: updatedAt - 1000,
      updatedAt,
      messageCount: 2,
      archived: false,
      projectPath: null,
      originalProvider: 'ollama',
      originalModel: 'test-model',
    },
    messages: [
      { role: 'user', content: `Prompt for ${title}`, timestamp: updatedAt - 500 },
      { role: 'assistant', content: messageText, timestamp: updatedAt },
    ],
  }
}

test('onClearHistory persistently deletes the active conversation and refreshes summaries', async ({ page }) => {
  await installAgentSidebarMock(page, {
    conversations: [
      makeConversation('conv-delete-me', 'Saved To Delete', 'Persisted reply to delete', Date.now()),
    ],
  })

  await selectWriterAgent(page)

  // Open history and load the saved conversation.
  await page.getByTestId('agent-history-toggle').click()
  await expect(page.getByTestId('agent-history-conversation')).toHaveCount(1)
  await page.getByTestId('agent-history-conversation').first().click()
  await expect(page.getByText('Persisted reply to delete')).toBeVisible()

  // Reopen history and perform the two-step clear/delete confirmation.
  await page.getByTestId('agent-history-toggle').click()
  const clearBtn = page.getByTestId('agent-history-clear')
  await expect(clearBtn).toBeVisible()
  await clearBtn.click()
  await clearBtn.click()

  // Verify persistent delete IPC was called, summary was removed, and messages cleared.
  await expect.poll(async () => page.evaluate(() => (window as unknown as {
    __WAE_TEST_STATE__: { getDeleteCalls: () => string[] }
  }).__WAE_TEST_STATE__.getDeleteCalls())).toEqual(['conv-delete-me'])
  await expect(page.getByTestId('agent-history-conversation')).toHaveCount(0)
  await page.getByTestId('agent-history-close').click()
  await expect(page.getByText('Persisted reply to delete')).toHaveCount(0)
})

test('alreadyFinished cancel response commits and persists the completed turn', async ({ page }) => {
  await installAgentSidebarMock(page, {
    gateChat: true,
    cancelResponse: { success: false, alreadyFinished: true },
  })

  await selectWriterAgent(page)
  await page.getByTestId('agent-message-input').fill('Finish before cancel')
  await page.getByTestId('agent-send').click()

  // Wait until chat IPC is in flight and Stop button is shown.
  await expect(page.getByTestId('agent-stop')).toBeVisible()
  await expect.poll(async () => page.evaluate(() => (window as unknown as {
    __WAE_TEST_STATE__: { isChatPending: () => boolean }
  }).__WAE_TEST_STATE__.isChatPending())).toBe(true)

  // Click Stop — cancel returns { success: false, alreadyFinished: true }.
  await page.getByTestId('agent-stop').click()
  await expect.poll(async () => page.evaluate(() => (window as unknown as {
    __WAE_TEST_STATE__: { getCancelCalls: () => string[] }
  }).__WAE_TEST_STATE__.getCancelCalls().length)).toBe(1)

  // Now the completed backend turn resolves.
  await page.evaluate(() => {
    (window as unknown as {
      __WAE_TEST_STATE__: { resolveChat: (v: unknown) => void }
    }).__WAE_TEST_STATE__.resolveChat({
      agentId: 'writer',
      agentName: 'Writer',
      providerId: 'ollama',
      model: 'test-model',
      response: 'Completed right before stop',
      toolCalls: [],
      cacheUsage: null,
    })
  })

  // The completed reply must be committed to the transcript and persisted to disk.
  await expect(page.getByText('Completed right before stop')).toBeVisible()
  await expect.poll(async () => page.evaluate(() => {
    const calls = (window as unknown as {
      __WAE_TEST_STATE__: { getSaveCalls: () => Array<{ messages: Array<{ role: string; content: string }> }> }
    }).__WAE_TEST_STATE__.getSaveCalls()
    return calls.some((c) => c.messages.some((m) => m.role === 'assistant' && m.content === 'Completed right before stop'))
  })).toBe(true)
})

test('stopping a run persists settled partial assistant output', async ({ page }) => {
  await installAgentSidebarMock(page, {
    gateChat: true,
    streamChunks: ['Partial streamed answer'],
    cancelResponse: { success: true },
  })

  await selectWriterAgent(page)
  await page.getByTestId('agent-message-input').fill('Stream then stop')
  await page.getByTestId('agent-send').click()

  await expect(page.getByText('Partial streamed answer')).toBeVisible()
  await page.getByTestId('agent-stop').click()
  await expect.poll(async () => page.evaluate(() => (window as unknown as {
    __WAE_TEST_STATE__: { getCancelCalls: () => string[] }
  }).__WAE_TEST_STATE__.getCancelCalls().length)).toBe(1)

  // Backend rejects with cancelled error after stop (matching Rust AppResult<AgentTaskResult>).
  await page.evaluate(() => {
    (window as unknown as {
      __WAE_TEST_STATE__: { rejectChat: (message: string) => void }
    }).__WAE_TEST_STATE__.rejectChat('cancelled')
  })

  // Settled partial assistant reply must be persisted via conversations.save.
  await expect.poll(async () => page.evaluate(() => {
    const calls = (window as unknown as {
      __WAE_TEST_STATE__: { getSaveCalls: () => Array<{ messages: Array<{ role: string; content: string }> }> }
    }).__WAE_TEST_STATE__.getSaveCalls()
    return calls.some((c) => c.messages.some((m) => m.role === 'assistant' && m.content === 'Partial streamed answer'))
  })).toBe(true)
  await expect(page.getByText('Partial streamed answer')).toBeVisible()
})

test('persistConversation failure after turn completion does not mark turn as failed', async ({ page }) => {
  await installAgentSidebarMock(page, {
    // Call 1 is initialPersist (user turn), call 2 is completed-turn persist.
    failSaveOnCall: 2,
  })

  await selectWriterAgent(page)
  await page.getByTestId('agent-message-input').fill('Complete despite save error')
  await page.getByTestId('agent-send').click()

  await expect(page.getByText('Completed assistant reply')).toBeVisible()
  // TaskStatus must show Completed (not Failed).
  await expect(page.getByText(/^(Completed|已完成)$/)).toBeVisible()
  await expect(page.getByText(/^(Failed|失败)$/)).toHaveCount(0)
})

test('overlapping handleLoadConversation ignores stale out-of-order response', async ({ page }) => {
  const now = Date.now()
  await installAgentSidebarMock(page, {
    conversations: [
      makeConversation('conv-slow', 'Slow Conversation', 'Stale slow reply', now - 1000),
      makeConversation('conv-fast', 'Fast Conversation', 'Fresh fast reply', now),
    ],
    gatedGetIds: ['conv-slow'],
  })

  await selectWriterAgent(page)

  // Start loading the slow conversation.
  await page.getByTestId('agent-history-toggle').click()
  await page.getByRole('button', { name: /Slow Conversation/ }).click()
  await expect.poll(async () => page.evaluate(() => (window as unknown as {
    __WAE_TEST_STATE__: { hasGetGate: (id: string) => boolean }
  }).__WAE_TEST_STATE__.hasGetGate('conv-slow'))).toBe(true)

  // Close and reopen history to trigger a newer load for the fast conversation.
  await page.getByTestId('agent-history-close').click()
  await page.getByTestId('agent-history-toggle').click()
  await page.getByRole('button', { name: /Fast Conversation/ }).click()
  await expect(page.getByText('Fresh fast reply')).toBeVisible()

  // Now release the stale slow conversation IPC response.
  await page.evaluate(() => {
    (window as unknown as {
      __WAE_TEST_STATE__: { releaseGetGate: (id: string) => boolean }
    }).__WAE_TEST_STATE__.releaseGetGate('conv-slow')
  })

  // Give React a moment to process any state updates and assert fast conversation remains loaded.
  await page.waitForTimeout(200)
  await expect(page.getByText('Fresh fast reply')).toBeVisible()
  await expect(page.getByText('Stale slow reply')).toHaveCount(0)
})
