import { expect, test, type Page } from './support/browser-acceptance'

interface RecordedDocumentEvent {
  type?: string
  operationId?: string
  phase?: string
  action?: string
}

interface RecordedDocumentResult {
  requestId: string
  result: {
    success?: boolean
    changed?: boolean
    rejectedByUser?: boolean
    operationId?: string
  }
}

async function installEditApprovalMock(page: Page, initialText: string): Promise<void> {
  await page.addInitScript((text) => {
    let callbackId = 0
    const callbacks = new Map<number, (payload: unknown) => void>()
    const eventListeners = new Map<string, Array<{ id: number; handlerId: number }>>()
    const documentEvents: RecordedDocumentEvent[] = []
    const documentResults: RecordedDocumentResult[] = []
    const unknownCommands: string[] = []
    const filePath = '/mock/workspace/notes.txt'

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
      __WAE_UNKNOWN_COMMANDS__: unknownCommands,
      __WAE_TEST_BRIDGE__: {
        emitDesktopEvent(eventName: string, payload: unknown) {
          const listeners = eventListeners.get(eventName) ?? []
          for (const listener of listeners) {
            const fn = callbacks.get(listener.handlerId)
            fn?.({ event: eventName, id: listener.id, payload })
          }
        },
        getDocumentEvents() {
          return documentEvents
        },
        getDocumentResults() {
          return documentResults
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener(eventName: string, eventId: number) {
          const list = eventListeners.get(eventName)
          if (!list) return
          eventListeners.set(
            eventName,
            list.filter((entry) => entry.id !== eventId),
          )
        },
      },
      __TAURI_INTERNALS__: {
        transformCallback(callback: (payload: unknown) => void) {
          callbackId += 1
          callbacks.set(callbackId, callback)
          return callbackId
        },
        unregisterCallback(id: number) {
          callbacks.delete(id)
        },
        invoke: async (command: string, args?: Record<string, unknown>) => {
          switch (command) {
            case 'plugin:event|listen': {
              const eventName = String(args?.event ?? '')
              const handlerId = Number(args?.handler ?? 0)
              const id = ++callbackId
              const list = eventListeners.get(eventName) ?? []
              list.push({ id, handlerId })
              eventListeners.set(eventName, list)
              return id
            }
            case 'plugin:event|unlisten':
              return null
            case 'files_get_home':
              return { path: '/mock/workspace', grantId: 'home-grant' }
            case 'files_list':
            case 'files_search':
            case 'files_get_recent':
            case 'documents_list_fonts':
            case 'app_take_startup_files':
            case 'app_take_recovery_notices':
            case 'agents_conversations_list':
              return []
            case 'files_session_load':
              return {
                mainDirectory: { path: '/mock/workspace', grantId: 'home-grant' },
                currentDirectory: { path: '/mock/workspace', grantId: 'home-grant' },
                recentDirectories: [{ path: '/mock/workspace', grantId: 'home-grant' }],
                openFiles: [{ path: filePath, grantId: 'notes-grant' }],
                activeFile: filePath,
              }
            case 'files_session_save':
              return null
            case 'documents_read_file':
              return new TextEncoder().encode(text)
            case 'files_stat':
              return {
                name: 'notes.txt',
                path: filePath,
                grantId: 'notes-grant',
                isDirectory: false,
                size: text.length,
                modifiedAt: 1_788_825_600_000,
                createdAt: 1_788_825_600_000,
                extension: 'txt',
              }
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
            case 'agents_document_event': {
              const event = (args?.event ?? {}) as RecordedDocumentEvent
              documentEvents.push(event)
              return { success: true }
            }
            case 'agents_document_result': {
              const envelope = (args?.result ?? {}) as {
                requestId?: unknown
                result?: RecordedDocumentResult['result']
              }
              documentResults.push({
                requestId: String(envelope.requestId ?? ''),
                result: envelope.result ?? {},
              })
              return { success: true }
            }
            default:
              unknownCommands.push(command)
              return null
          }
        },
      },
    })
  }, initialText)
}

test('edit policy defaults to auto-apply and confirm mode supports diff card locate, approve, and reject', async ({ page }) => {
  await installEditApprovalMock(page, 'Line one\nOriginal target clause\nLine three')
  await page.goto('/')

  // Wait for Notepad textarea, select Writer agent, and verify edit policy toggle defaults to auto-apply.
  const textarea = page.locator('textarea').first()
  await expect(textarea).toBeVisible({ timeout: 15_000 })
  await expect(textarea).toHaveValue('Line one\nOriginal target clause\nLine three')

  const agentSelector = page.getByTestId('agent-selector-trigger')
  await expect(agentSelector).toBeVisible({ timeout: 15_000 })
  await agentSelector.click()
  await page.getByRole('button', { name: /Writer/ }).first().click()

  const policyToggle = page.getByTestId('agent-edit-policy-toggle')
  await expect(policyToggle).toBeVisible({ timeout: 15_000 })
  await expect(policyToggle).toHaveAttribute('data-edit-policy', 'auto-apply')

  // 1. Default auto-apply mode executes AI edit immediately without blocking.
  await page.evaluate(() => {
    const bridge = (window as unknown as {
      __WAE_TEST_BRIDGE__: { emitDesktopEvent: (name: string, payload: unknown) => void }
    }).__WAE_TEST_BRIDGE__
    bridge.emitDesktopEvent('lw:agent-command', {
      requestId: 'req-e2e-auto',
      command: {
        action: 'replaceText',
        operationId: 'op-e2e-auto',
        agentId: 'writer',
        agentName: 'Writer',
        search: 'Line one',
        replace: 'Line 1',
      },
    })
  })

  await expect(textarea).toHaveValue('Line 1\nOriginal target clause\nLine three')
  await expect(page.getByTestId('document-edit-card').first()).toHaveAttribute('data-edit-status', 'applied')

  // 2. Toggle to confirm mode and verify localStorage persistence.
  await policyToggle.click()
  await expect(policyToggle).toHaveAttribute('data-edit-policy', 'confirm')
  const storedPolicy = await page.evaluate(() => window.localStorage.getItem('wae.agentEditPolicy'))
  expect(storedPolicy).toBe('confirm')

  // 3. In confirm mode, proposed edit pauses before mutating Notepad and renders a pending diff card.
  await page.evaluate(() => {
    const bridge = (window as unknown as {
      __WAE_TEST_BRIDGE__: { emitDesktopEvent: (name: string, payload: unknown) => void }
    }).__WAE_TEST_BRIDGE__
    bridge.emitDesktopEvent('lw:agent-command', {
      requestId: 'req-e2e-approve',
      command: {
        action: 'replaceText',
        operationId: 'op-e2e-approve',
        agentId: 'writer',
        agentName: 'Writer',
        search: 'Original target clause',
        replace: 'Approved target clause',
      },
    })
  })

  const pendingCard = page.locator('[data-testid="document-edit-card"][data-edit-status="pending"]')
  await expect(pendingCard).toBeVisible({ timeout: 10_000 })
  await expect(pendingCard).toContainText('Original target clause')
  await expect(pendingCard).toContainText('Approved target clause')
  // Document must remain untouched while awaiting approval.
  await expect(textarea).toHaveValue('Line 1\nOriginal target clause\nLine three')

  // 4. Locate button selects the target range inside Notepad.
  await pendingCard.getByTestId('document-edit-locate').click()
  await expect.poll(async () => textarea.evaluate((el: HTMLTextAreaElement) => (
    el.value.slice(el.selectionStart, el.selectionEnd)
  ))).toBe('Original target clause')

  // 5. Approve applies the edit, updates card to applied, and returns success result.
  await pendingCard.getByTestId('document-edit-approve').click()
  await expect(textarea).toHaveValue('Line 1\nApproved target clause\nLine three')
  await expect(pendingCard).toHaveCount(0)

  await expect.poll(async () => page.evaluate(() => {
    const bridge = (window as unknown as {
      __WAE_TEST_BRIDGE__: {
        getDocumentResults: () => RecordedDocumentResult[]
      }
    }).__WAE_TEST_BRIDGE__
    const rec = bridge.getDocumentResults().find((r) => r.requestId === 'req-e2e-approve')
    return rec ? { success: rec.result.success, changed: rec.result.changed } : null
  })).toEqual({ success: true, changed: true })

  // 6. Reject leaves Notepad untouched and returns rejectedByUser: true.
  await page.evaluate(() => {
    const bridge = (window as unknown as {
      __WAE_TEST_BRIDGE__: { emitDesktopEvent: (name: string, payload: unknown) => void }
    }).__WAE_TEST_BRIDGE__
    bridge.emitDesktopEvent('lw:agent-command', {
      requestId: 'req-e2e-reject',
      command: {
        action: 'replaceText',
        operationId: 'op-e2e-reject',
        agentId: 'writer',
        agentName: 'Writer',
        search: 'Line three',
        replace: 'Line 3',
      },
    })
  })

  const rejectCard = page.locator('[data-testid="document-edit-card"][data-edit-status="pending"]')
  await expect(rejectCard).toBeVisible({ timeout: 10_000 })
  await rejectCard.getByTestId('document-edit-reject').click()

  await expect(textarea).toHaveValue('Line 1\nApproved target clause\nLine three')
  await expect(page.locator('[data-testid="document-edit-card"][data-edit-status="rejected"]')).toHaveCount(1)

  await expect.poll(async () => page.evaluate(() => {
    const bridge = (window as unknown as {
      __WAE_TEST_BRIDGE__: { getDocumentResults: () => RecordedDocumentResult[] }
    }).__WAE_TEST_BRIDGE__
    const rec = bridge.getDocumentResults().find((r) => r.requestId === 'req-e2e-reject')
    return rec
      ? {
          success: rec.result.success,
          changed: rec.result.changed,
          rejectedByUser: rec.result.rejectedByUser,
        }
      : null
  })).toEqual({ success: false, changed: false, rejectedByUser: true })

  const unknownCommands = await page.evaluate(
    () => (window as unknown as { __WAE_UNKNOWN_COMMANDS__?: string[] }).__WAE_UNKNOWN_COMMANDS__ ?? [],
  )
  expect(unknownCommands).toEqual([])
})
