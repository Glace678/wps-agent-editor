import { expect, test, type Page } from './support/browser-acceptance'

interface CapturedResult {
  requestId: string
  result: Record<string, unknown>
}

interface CapturedDocumentEvent {
  type: string
  phase?: string
  operationId?: string
  runId?: string
}

async function installConfirmGateMock(page: Page, initialText: string): Promise<void> {
  await page.addInitScript((textContent) => {
    let callbackId = 0
    const callbacks = new Map<number, (message: unknown) => void>()
    const eventListeners = new Map<string, Set<number>>()
    const documentResults: CapturedResult[] = []
    const documentEvents: CapturedDocumentEvent[] = []
    const encoder = new TextEncoder()
    const fileBytes = Array.from(encoder.encode(textContent))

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
      __WAE_CONFIRM_GATE_TEST__: {
        emitTauriEvent(event: string, payload: unknown) {
          const ids = eventListeners.get(event)
          if (!ids) return
          for (const id of ids) {
            const cb = callbacks.get(id)
            cb?.({ event, id, payload })
          }
        },
        getDocumentResults: () => documentResults,
        getDocumentEvents: () => documentEvents,
      },
      __TAURI_INTERNALS__: {
        transformCallback(callback: (message: unknown) => void) {
          callbackId += 1
          callbacks.set(callbackId, callback)
          return callbackId
        },
        unregisterCallback(id: number) {
          callbacks.delete(id)
          for (const ids of eventListeners.values()) {
            ids.delete(id)
          }
        },
        invoke: async (command: string, args?: Record<string, unknown>) => {
          switch (command) {
            case 'plugin:event|listen': {
              const eventName = String(args?.event ?? '')
              const handlerId = Number(args?.handler ?? 0)
              if (eventName && handlerId) {
                if (!eventListeners.has(eventName)) {
                  eventListeners.set(eventName, new Set())
                }
                eventListeners.get(eventName)!.add(handlerId)
              }
              return handlerId || ++callbackId
            }
            case 'plugin:event|unlisten': {
              const eventName = String(args?.event ?? '')
              const eventId = Number(args?.eventId ?? 0)
              eventListeners.get(eventName)?.delete(eventId)
              return null
            }
            case 'files_get_home':
              return { path: '/mock/workspace', grantId: 'home-grant' }
            case 'files_list':
              return [
                {
                  name: 'notes.txt',
                  path: '/mock/workspace/notes.txt',
                  grantId: 'notes-grant',
                  isDirectory: false,
                  size: fileBytes.length,
                  modifiedAt: Date.now(),
                },
              ]
            case 'documents_read_file':
            case 'files_read_binary':
              return new Uint8Array(fileBytes)
            case 'files_read_text':
              return textContent
            case 'files_stat': {
              const now = Date.now()
              return {
                exists: true,
                size: fileBytes.length,
                modifiedAt: now,
                createdAt: now,
                extension: 'txt',
              }
            }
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
                openFiles: [{ path: '/mock/workspace/notes.txt', grantId: 'notes-grant' }],
                activeFile: '/mock/workspace/notes.txt',
              }
            case 'files_session_save':
              return null
            case 'app_i18n_set_language':
            case 'app_theme_set':
            case 'app_startup_healthy':
            case 'graphics_mark_renderer_ready':
            case 'documents_set_current_file':
            case 'documents_set_open_files':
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
            case 'agents_document_result': {
              const payload = (args?.result as { requestId?: string; result?: Record<string, unknown> }) ?? {}
              documentResults.push({
                requestId: String(payload.requestId ?? ''),
                result: payload.result ?? {},
              })
              return { success: true }
            }
            case 'agents_document_event': {
              const event = (args?.event as CapturedDocumentEvent) ?? { type: '' }
              documentEvents.push(event)
              return { success: true }
            }
            default:
              return null
          }
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener(event: string, eventId: number) {
          eventListeners.get(event)?.delete(eventId)
        },
      },
    })
  }, initialText)
}

async function selectWriterAgent(page: Page): Promise<void> {
  const trigger = page.getByTestId('agent-selector-trigger')
  await expect(trigger).toBeVisible({ timeout: 15_000 })
  await trigger.click()
  await page.getByTestId('agent-option-writer').click()
  await expect(page.getByTestId('agent-message-input')).toBeVisible({ timeout: 10_000 })
}

test('pre-apply confirmation gate: auto-apply default, persisted toggle, Locate, Reject, and Approve', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const initialText = 'Line 1: Quarterly Report\nLine 2: Draft budget target is 100k.\nLine 3: End of memo.'
  await installConfirmGateMock(page, initialText)

  await page.goto('/', { waitUntil: 'domcontentloaded' })

  // Wait for editor textarea and agent sidebar editPolicy toggle to mount
  const textarea = page.locator('textarea').first()
  await expect(textarea).toBeVisible({ timeout: 20_000 })
  await expect(textarea).toHaveValue(initialText, { timeout: 15_000 })
  await selectWriterAgent(page)

  const policyToggle = page.getByTestId('agent-edit-policy-toggle')
  await expect(policyToggle).toBeVisible({ timeout: 15_000 })
  // 1. Default editPolicy must be 'auto-apply'
  await expect(policyToggle).toHaveAttribute('data-edit-policy', 'auto-apply')

  // 2. Auto-apply mode: command applies immediately and shows compact summary card with Locate
  await page.evaluate(() => {
    const api = (window as unknown as {
      __WAE_CONFIRM_GATE_TEST__: { emitTauriEvent: (event: string, payload: unknown) => void }
    }).__WAE_CONFIRM_GATE_TEST__
    api.emitTauriEvent('lw:agent-command', {
      requestId: 'req-e2e-auto',
      command: {
        action: 'replaceText',
        search: '100k',
        replace: '120k',
        operationId: 'op-e2e-auto',
        agentId: 'writer',
        agentName: 'Writer',
      },
    })
  })

  await expect(textarea).toHaveValue(
    'Line 1: Quarterly Report\nLine 2: Draft budget target is 120k.\nLine 3: End of memo.',
  )
  const autoCard = page.locator('[data-testid="document-proposal-card"][data-proposal-id="op-e2e-auto"]')
  await expect(autoCard).toBeVisible()
  await expect(autoCard).toHaveAttribute('data-proposal-status', 'applied')
  await expect(autoCard.getByTestId('proposal-locate-btn')).toBeVisible()

  // 3. Toggle to 'confirm' and verify persistence across reload
  await policyToggle.click()
  await expect(policyToggle).toHaveAttribute('data-edit-policy', 'confirm')
  const storedPolicy = await page.evaluate(() => localStorage.getItem('wae:agent-edit-policy'))
  expect(storedPolicy).toBe('confirm')

  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(textarea).toBeVisible({ timeout: 20_000 })
  await expect(textarea).toHaveValue(initialText, { timeout: 15_000 })
  await selectWriterAgent(page)
  await expect(page.getByTestId('agent-edit-policy-toggle')).toHaveAttribute('data-edit-policy', 'confirm')

  // 4. Confirm mode: command pauses with structured diff preview card (Reject flow)
  await page.evaluate(() => {
    const api = (window as unknown as {
      __WAE_CONFIRM_GATE_TEST__: { emitTauriEvent: (event: string, payload: unknown) => void }
    }).__WAE_CONFIRM_GATE_TEST__
    api.emitTauriEvent('lw:agent-command', {
      requestId: 'req-e2e-reject',
      command: {
        action: 'replaceText',
        search: 'Draft budget target is 100k.',
        replace: 'Final budget target is 250k.',
        operationId: 'op-e2e-reject',
        agentId: 'writer',
        agentName: 'Writer',
      },
    })
  })

  const rejectCard = page.locator('[data-testid="document-proposal-card"][data-proposal-id="op-e2e-reject"]')
  await expect(rejectCard).toBeVisible()
  await expect(rejectCard).toHaveAttribute('data-proposal-status', 'pending')
  await expect(rejectCard.getByTestId('proposal-diff-before')).toContainText('Draft budget target is 100k.')
  await expect(rejectCard.getByTestId('proposal-diff-after')).toContainText('Final budget target is 250k.')
  // Document must remain untouched while pending
  await expect(textarea).toHaveValue(initialText)

  // Capture screenshot of pending diff preview card for PR visual verification
  await page.screenshot({ path: testInfo.outputPath('confirm-gate-pending-diff-card.png') })

  // Click Locate and ensure it does not mutate the document
  await rejectCard.getByTestId('proposal-locate-btn').click()
  await expect(textarea).toHaveValue(initialText)

  // Click Reject and verify rejectedByUser: true and untouched document
  await rejectCard.getByTestId('proposal-reject-btn').click()
  await expect(rejectCard).toHaveAttribute('data-proposal-status', 'rejected')
  await expect(textarea).toHaveValue(initialText)

  await expect.poll(async () => {
    return page.evaluate(() => {
      const api = (window as unknown as {
        __WAE_CONFIRM_GATE_TEST__: { getDocumentResults: () => CapturedResult[] }
      }).__WAE_CONFIRM_GATE_TEST__
      return api.getDocumentResults().find((r) => r.requestId === 'req-e2e-reject')?.result
    })
  }).toMatchObject({
    success: false,
    changed: false,
    rejectedByUser: true,
    operationId: 'op-e2e-reject',
  })

  // 5. Confirm mode: Approve flow applies edit and transitions card to applied
  await page.evaluate(() => {
    const api = (window as unknown as {
      __WAE_CONFIRM_GATE_TEST__: { emitTauriEvent: (event: string, payload: unknown) => void }
    }).__WAE_CONFIRM_GATE_TEST__
    api.emitTauriEvent('lw:agent-command', {
      requestId: 'req-e2e-approve',
      command: {
        action: 'replaceText',
        search: '100k',
        replace: '180k',
        operationId: 'op-e2e-approve',
        agentId: 'writer',
        agentName: 'Writer',
      },
    })
  })

  const approveCard = page.locator('[data-testid="document-proposal-card"][data-proposal-id="op-e2e-approve"]')
  await expect(approveCard).toBeVisible()
  await expect(approveCard).toHaveAttribute('data-proposal-status', 'pending')
  await approveCard.getByTestId('proposal-approve-btn').click()
  await expect(approveCard).toHaveAttribute('data-proposal-status', 'applied')
  await expect(textarea).toHaveValue(
    'Line 1: Quarterly Report\nLine 2: Draft budget target is 180k.\nLine 3: End of memo.',
  )

  // Capture screenshot showing rejected + applied proposal cards in sidebar
  await page.screenshot({ path: testInfo.outputPath('confirm-gate-approved-and-rejected.png') })
})
