import { expect, test, type Page } from './support/browser-acceptance'

interface MockAgentRecord {
  id: string
  name: string
  role: string
  systemPrompt: string
  providerId: string
  model: string
  reasoning: { kind: string } | null
  color: string
  enabled: boolean
  description?: string | null
}

interface MockOptions {
  withConfiguredProvider?: boolean
  storageKey?: string
  initialRightCollapsed?: boolean
  modelDisplayName?: string
}

async function installCollapsedSidebarMock(
  page: Page,
  options: MockOptions = {},
): Promise<void> {
  const {
    withConfiguredProvider = true,
    storageKey = 'wae:test:collapsed-sidebar-agents',
    initialRightCollapsed = false,
    modelDisplayName = 'test-model',
  } = options

  await page.addInitScript(({ configured, key, startRightCollapsed, displayModelName }) => {
    if (startRightCollapsed) {
      try {
        window.localStorage.setItem(
          'officeagentic-panel-collapsed',
          JSON.stringify({ left: false, right: true }),
        )
      } catch {
        // Ignore storage write errors in test mock.
      }
    }
    let callbackId = 0
    const channelCallbacks = new Map<number, (message: unknown) => void>()

    const defaultAgents: MockAgentRecord[] = [
      {
        id: 'director',
        name: 'Director',
        role: 'Coordinator',
        systemPrompt: 'Coordinate tasks.',
        providerId: 'ollama',
        model: 'test-model',
        reasoning: null,
        color: '#2563eb',
        enabled: true,
        description: null,
      },
      {
        id: 'peer',
        name: 'Peer',
        role: 'Reviewer',
        systemPrompt: 'Review work.',
        providerId: 'ollama',
        model: 'test-model',
        reasoning: null,
        color: '#10b981',
        enabled: true,
        description: null,
      },
    ]

    const loadAgents = (): MockAgentRecord[] => {
      try {
        const raw = window.localStorage.getItem(key)
        if (raw) {
          const parsed = JSON.parse(raw)
          if (Array.isArray(parsed)) return parsed
        }
      } catch {
        // Ignore storage read errors in test mock.
      }
      return defaultAgents.map((agent) => ({ ...agent }))
    }

    const persistAgents = (next: MockAgentRecord[]) => {
      try {
        window.localStorage.setItem(key, JSON.stringify(next))
      } catch {
        // Ignore storage write errors in test mock.
      }
    }

    let agents = loadAgents()
    const savedCalls: MockAgentRecord[] = []
    const runTaskCalls: Array<Record<string, unknown>> = []
    let providersListCalls = 0

    const providers = configured
      ? [{
          id: 'ollama',
          name: 'Ollama',
          api: 'http://127.0.0.1:11434/v1',
          npm: '',
          env: [],
          protocol: 'openaiCompatible',
          defaultModel: 'test-model',
          models: [{ id: 'test-model', name: displayModelName }],
          isCustom: false,
          isLocal: true,
        }]
      : [{
          id: 'deepseek',
          name: 'DeepSeek',
          api: 'https://api.deepseek.com/v1',
          npm: '',
          env: ['DEEPSEEK_API_KEY'],
          protocol: 'openaiCompatible',
          defaultModel: 'deepseek-chat',
          models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
          isCustom: false,
          isLocal: false,
        }]

    Object.assign(window, {
      __WAE_COLLAPSED_MODAL_MOCK__: {
        getSavedCalls: () => savedCalls,
        getRunTaskCalls: () => runTaskCalls,
        getAgents: () => agents,
        getProvidersListCalls: () => providersListCalls,
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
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
            case 'agents_conversations_list':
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
            case 'graphics_mark_renderer_ready':
            case 'documents_set_current_file':
            case 'documents_set_open_files':
              return { success: true }
            case 'agents_list':
              return agents
            case 'agents_save': {
              const config = args?.config as MockAgentRecord | undefined
              if (!config) throw new Error('Missing agent config')
              savedCalls.push(config)
              const existingIndex = agents.findIndex((item) => item.id === config.id)
              if (existingIndex >= 0) {
                agents = agents.map((item) => (item.id === config.id ? config : item))
              } else {
                agents = [...agents, config]
              }
              persistAgents(agents)
              return config
            }
            case 'agents_run_task': {
              runTaskCalls.push(args ?? {})
              return []
            }
            case 'providers_list':
              providersListCalls += 1
              return providers
            case 'providers_auth_status':
              return {}
            case 'providers_detect_ollama':
              return { available: false, models: [] }
            default:
              return null
          }
        },
      },
    })
  }, {
    configured: withConfiguredProvider,
    key: storageKey,
    startRightCollapsed: initialRightCollapsed,
    displayModelName: modelDisplayName,
  })
}

async function collapseRightSidebar(page: Page): Promise<void> {
  const rightPanel = page.locator('[data-panel="agent-assistant"]')
  await expect(rightPanel).toBeVisible()
  const collapseBtn = rightPanel.locator('button').first()
  await collapseBtn.click()
  await expect(rightPanel).toHaveAttribute('data-collapsed', 'true')

  const panelContent = rightPanel.locator('[data-panel-content]')
  await expect(panelContent).toHaveAttribute('aria-hidden', 'true')
  await expect.poll(async () => panelContent.evaluate((el) => {
    const style = window.getComputedStyle(el)
    return { opacity: style.opacity, pointerEvents: style.pointerEvents }
  })).toEqual({ opacity: '0', pointerEvents: 'none' })
}

async function assertDialogPortaledAndInteractive(page: Page) {
  const dialog = page.locator('[role="dialog"]').last()
  await expect(dialog).toBeVisible()

  const diagnostics = await dialog.evaluate((el) => {
    const style = window.getComputedStyle(el)
    return {
      insidePanelContent: Boolean(el.closest('[data-panel-content]')),
      opacity: style.opacity,
      pointerEvents: style.pointerEvents,
    }
  })

  expect(diagnostics.insidePanelContent).toBe(false)
  expect(diagnostics.opacity).toBe('1')
  expect(diagnostics.pointerEvents).toBe('auto')
  return dialog
}

test.describe('Agent modals when right sidebar is collapsed', () => {
  test('portals AgentConfigDialog and CollaborationConfigDialog, expands sidebar on submit, and keeps it collapsed on cancel', async ({ page }) => {
    await installCollapsedSidebarMock(page, { withConfiguredProvider: true })
    await page.goto('/')

    const rightPanel = page.locator('[data-panel="agent-assistant"]')
    await expect(rightPanel).toBeVisible()

    // 1. Collapse the right sidebar.
    await collapseRightSidebar(page)

    // 2. Open AgentConfigDialog via app-menu:new-agent while collapsed.
    await page.evaluate(() => {
      window.dispatchEvent(new Event('app-menu:new-agent'))
    })

    const agentDialog = await assertDialogPortaledAndInteractive(page)

    // 3. Fill and save the new agent.
    const nameInput = agentDialog.locator('input').first()
    await nameInput.fill('Collapsed Sidebar Agent')
    await expect(nameInput).toHaveValue('Collapsed Sidebar Agent')

    const saveButton = agentDialog.locator('button').last()
    await saveButton.click()

    // Dialog closes, mock agents_save succeeds, and right sidebar expands.
    await expect(agentDialog).toHaveCount(0)
    await expect(rightPanel).not.toHaveAttribute('data-collapsed', 'true')

    const savedCalls = await page.evaluate(() => {
      const mock = (window as unknown as {
        __WAE_COLLAPSED_MODAL_MOCK__: { getSavedCalls: () => Array<{ name: string }> }
      }).__WAE_COLLAPSED_MODAL_MOCK__
      return mock.getSavedCalls()
    })
    expect(savedCalls.some((item) => item.name === 'Collapsed Sidebar Agent')).toBe(true)

    // Confirm saved agent is visible in the sidebar and persists across reload.
    await expect(rightPanel).toContainText('Collapsed Sidebar Agent')
    await page.reload()
    await expect(rightPanel).toBeVisible()
    await rightPanel.getByTestId('agent-selector-trigger').click()
    await expect(rightPanel).toContainText('Collapsed Sidebar Agent')
    await rightPanel.getByTestId('agent-selector-trigger').click()

    // 4. Collapse right sidebar again and open CollaborationConfigDialog via app-menu:run-multi-agent.
    await collapseRightSidebar(page)
    await page.evaluate(() => {
      window.dispatchEvent(new Event('app-menu:run-multi-agent'))
    })

    const collabDialog = await assertDialogPortaledAndInteractive(page)
    const taskInput = collabDialog.getByTestId('collaboration-task-input')
    await taskInput.fill('Verify collapsed sidebar cancel behavior')
    await expect(taskInput).toHaveValue('Verify collapsed sidebar cancel behavior')

    // Cancel keeps the right sidebar collapsed.
    const cancelCollabButton = collabDialog.locator('div.border-t button[type="button"]')
    await cancelCollabButton.click()
    await expect(collabDialog).toHaveCount(0)
    await expect(rightPanel).toHaveAttribute('data-collapsed', 'true')

    // 5. Reopen CollaborationConfigDialog and start a run -> expands right sidebar.
    await page.evaluate(() => {
      window.dispatchEvent(new Event('app-menu:run-multi-agent'))
    })
    const collabDialog2 = await assertDialogPortaledAndInteractive(page)
    await collabDialog2.getByTestId('collaboration-task-input').fill('Run collaboration from collapsed sidebar')
    await collabDialog2.getByTestId('collaboration-start').click()

    await expect(collabDialog2).toHaveCount(0)
    await expect(rightPanel).not.toHaveAttribute('data-collapsed', 'true')

    const runTaskCalls = await page.evaluate(() => {
      const mock = (window as unknown as {
        __WAE_COLLAPSED_MODAL_MOCK__: { getRunTaskCalls: () => Array<Record<string, unknown>> }
      }).__WAE_COLLAPSED_MODAL_MOCK__
      return mock.getRunTaskCalls()
    })
    expect(runTaskCalls.length).toBe(1)
  })

  test('portals ProviderSettings handoff from AgentConfigDialog while sidebar stays collapsed', async ({ page }) => {
    await installCollapsedSidebarMock(page, {
      withConfiguredProvider: false,
      storageKey: 'wae:test:collapsed-sidebar-no-provider',
    })
    await page.goto('/')

    const rightPanel = page.locator('[data-panel="agent-assistant"]')
    await collapseRightSidebar(page)

    // Open AgentConfigDialog with no configured provider.
    await page.evaluate(() => {
      window.dispatchEvent(new Event('app-menu:new-agent'))
    })

    const agentDialog = await assertDialogPortaledAndInteractive(page)

    // Click the configure providers button inside AgentConfigDialog body.
    const configureProvidersBtn = agentDialog.getByTestId('agent-config-dialog-body').locator('button[type="button"]').last()
    await configureProvidersBtn.click()

    // ProviderSettings opens portaled outside [data-panel-content] while sidebar stays collapsed.
    const providerDialog = await assertDialogPortaledAndInteractive(page)
    await expect(providerDialog.getByTestId('provider-list-resizer')).toBeVisible()
    await expect(rightPanel).toHaveAttribute('data-collapsed', 'true')

    // Closing ProviderSettings resumes AgentConfigDialog while sidebar remains collapsed.
    const closeProviderBtn = providerDialog.locator('button').first()
    await closeProviderBtn.click()

    const resumedAgentDialog = await assertDialogPortaledAndInteractive(page)
    await expect(resumedAgentDialog.getByTestId('agent-config-dialog-body')).toBeVisible()
    await expect(rightPanel).toHaveAttribute('data-collapsed', 'true')

    // Canceling AgentConfigDialog leaves sidebar collapsed and does not call agents_save.
    const cancelAgentBtn = resumedAgentDialog.locator('div.border-t button').first()
    await cancelAgentBtn.click()
    await expect(resumedAgentDialog).toHaveCount(0)
    await expect(rightPanel).toHaveAttribute('data-collapsed', 'true')

    const savedCalls = await page.evaluate(() => {
      const mock = (window as unknown as {
        __WAE_COLLAPSED_MODAL_MOCK__: { getSavedCalls: () => Array<unknown> }
      }).__WAE_COLLAPSED_MODAL_MOCK__
      return mock.getSavedCalls()
    })
    expect(savedCalls).toHaveLength(0)
  })

  test('does not preload full provider catalog when right sidebar starts collapsed and loads on demand for CollaborationConfigDialog and AgentList', async ({ page }) => {
    const getProvidersListCalls = () => page.evaluate(() => {
      const mock = (window as unknown as {
        __WAE_COLLAPSED_MODAL_MOCK__: { getProvidersListCalls: () => number }
      }).__WAE_COLLAPSED_MODAL_MOCK__
      return mock.getProvidersListCalls()
    })

    await installCollapsedSidebarMock(page, {
      withConfiguredProvider: true,
      storageKey: 'wae:test:collapsed-sidebar-lazy-catalog',
      initialRightCollapsed: true,
      modelDisplayName: 'Ollama Friendly Model',
    })
    await page.goto('/')

    const rightPanel = page.locator('[data-panel="agent-assistant"]')
    await expect(rightPanel).toHaveAttribute('data-collapsed', 'true')

    // Wait beyond the legacy 2.5s-3.5s idle preload window and confirm no catalog IPC ran.
    await page.waitForTimeout(4_000)
    expect(await getProvidersListCalls()).toBe(0)

    // Opening CollaborationConfigDialog while collapsed loads the catalog on demand and renders model/provider names.
    await page.evaluate(() => {
      window.dispatchEvent(new Event('app-menu:run-multi-agent'))
    })
    const collabDialog = await assertDialogPortaledAndInteractive(page)
    await expect.poll(getProvidersListCalls).toBeGreaterThanOrEqual(1)
    await expect(collabDialog).toContainText('Ollama Friendly Model')
    await expect(collabDialog).toContainText('Ollama')

    const cancelCollabButton = collabDialog.locator('div.border-t button[type="button"]')
    await cancelCollabButton.click()
    await expect(collabDialog).toHaveCount(0)

    // Reload with a clean module cache while still collapsed, then expand sidebar and open AgentList dropdown.
    await page.reload()
    await expect(rightPanel).toHaveAttribute('data-collapsed', 'true')
    expect(await getProvidersListCalls()).toBe(0)

    const expandBtn = rightPanel.locator('[data-panel-collapsed-rail] button').first()
    await expandBtn.click()
    await expect(rightPanel).not.toHaveAttribute('data-collapsed', 'true')
    expect(await getProvidersListCalls()).toBe(0)

    await rightPanel.getByTestId('agent-selector-trigger').click()
    const agentList = rightPanel.getByTestId('agent-selector-list')
    await expect(agentList).toBeVisible()
    await expect.poll(getProvidersListCalls).toBeGreaterThanOrEqual(1)
    await expect(agentList).toContainText('Ollama Friendly Model')
    await expect(agentList).toContainText('Ollama')
  })
})
