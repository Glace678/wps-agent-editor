import { expect, test, type Page } from './support/browser-acceptance'
import { createOutlineNavigationDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

const docxBytesPromise = createOutlineNavigationDocx(5)

async function buildMinimalPdfBytes(): Promise<number[]> {
  const { default: mupdf } = await import('mupdf')
  const outBuf = new mupdf.Buffer()
  const writer = new mupdf.DocumentWriter(outBuf, 'pdf', 'compress')
  const helv = new mupdf.Font('Helvetica')
  const dev = writer.beginPage([0, 0, 595, 842])
  const text = new mupdf.Text()
  text.showString(helv, [16, 0, 0, -16, 72, 100], 'Keyboard Accessibility PDF Test')
  dev.fillText(text, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, [0, 0, 0], 1)
  text.destroy()
  writer.endPage()
  writer.close()
  return Array.from(outBuf.asUint8Array())
}

const pdfBytesPromise = buildMinimalPdfBytes()

interface BaseMockOptions {
  activeFile?: string | null
  openFiles?: Array<{ path: string; grantId: string }>
  recentFiles?: Array<{ path: string; grantId: string; name: string; openedAt: number }>
  dirEntries?: Array<{ name: string; path: string; isDirectory: boolean; size: number; modifiedAt: number; grantId?: string }>
  fileContents?: Record<string, string>
  binaryBytes?: number[]
  failAgentUpdate?: boolean
  failRename?: boolean
  failCustomProviderTest?: boolean
  failAuthSet?: boolean
  includeRemoteProvider?: boolean
  agents?: Array<{
    id: string
    name: string
    role: string
    systemPrompt: string
    providerId: string
    model: string
    reasoning: null
    color: string
    enabled: boolean
    description: null
  }>
}

async function installA11yDesktopMock(page: Page, options: BaseMockOptions = {}): Promise<void> {
  await page.addInitScript((opts: BaseMockOptions) => {
    let callbackId = 0
    const openedDirs: string[] = []
    const openedFiles: string[] = []
    Object.assign(window, {
      __A11Y_OPENED_DIRS__: openedDirs,
      __A11Y_OPENED_FILES__: openedFiles,
    })

    const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }

    const providers = [
      ...(opts.includeRemoteProvider
        ? [{
            id: 'openai',
            name: 'OpenAI',
            api: 'https://api.openai.com/v1',
            defaultApi: 'https://api.openai.com/v1',
            npm: '@ai-sdk/openai',
            env: ['OPENAI_API_KEY'],
            protocol: 'openai',
            defaultModel: 'gpt-4o',
            models: [{ id: 'gpt-4o', name: 'GPT-4o' }],
            isCustom: false,
            isLocal: false,
          }]
        : []),
      {
        id: 'ollama',
        name: 'Ollama',
        api: 'http://127.0.0.1:11434/v1',
        npm: '',
        env: [],
        protocol: 'openaiCompatible',
        defaultModel: 'llama3.2',
        models: [
          { id: 'llama3.2', name: 'Llama 3.2' },
          { id: 'qwen2.5', name: 'Qwen 2.5' },
          { id: 'deepseek-r1', name: 'DeepSeek R1' },
        ],
        isCustom: false,
        isLocal: true,
      },
    ]

    const agents = opts.agents ?? [
      {
        id: 'writer',
        name: 'Writer',
        role: 'Assistant',
        systemPrompt: 'Help edit documents.',
        providerId: 'ollama',
        model: 'llama3.2',
        reasoning: null,
        color: '#2563eb',
        enabled: true,
        description: null,
      },
      {
        id: 'reviewer',
        name: 'Reviewer',
        role: 'Critic',
        systemPrompt: 'Review carefully.',
        providerId: 'ollama',
        model: 'qwen2.5',
        reasoning: null,
        color: '#16a34a',
        enabled: true,
        description: null,
      },
    ]

    const invoke = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
      switch (command) {
        case 'plugin:event|listen':
          return ++callbackId
        case 'plugin:event|unlisten':
          return null
        case 'app_i18n_set_language':
        case 'app_theme_set':
        case 'app_startup_healthy':
        case 'app_menu_perform':
          return { success: true }
        case 'documents_set_current_file':
          if (typeof args?.path === 'string') openedFiles.push(args.path)
          return { success: true }
        case 'documents_set_open_files':
          if (Array.isArray(args?.files)) {
            for (const entry of args.files) {
              if (entry && typeof entry === 'object' && typeof (entry as { path?: unknown }).path === 'string') {
                openedFiles.push((entry as { path: string }).path)
              }
            }
          }
          return { success: true }
        case 'files_get_home':
          return { path: '/mock/workspace', grantId: 'home-grant' }
        case 'files_session_load':
          return {
            mainDirectory: { path: '/mock/workspace', grantId: 'ws-grant' },
            currentDirectory: { path: '/mock/workspace', grantId: 'ws-grant' },
            recentDirectories: [{ path: '/mock/workspace', grantId: 'ws-grant' }],
            openFiles: opts.openFiles ?? [],
            activeFile: opts.activeFile ?? null,
          }
        case 'files_session_save':
          return null
        case 'files_get_recent':
          return opts.recentFiles ?? []
        case 'files_list': {
          const dirPath = typeof args?.dirPath === 'string' ? args.dirPath : (typeof args?.path === 'string' ? args.path : '')
          if (dirPath) openedDirs.push(dirPath)
          if (dirPath && dirPath !== '/mock/workspace') {
            return [
              { name: 'inside.txt', path: `${dirPath}/inside.txt`, isDirectory: false, size: 42, modifiedAt: 1_788_825_600_000, grantId: 'ws-grant' },
            ]
          }
          return (opts.dirEntries ?? []).map((entry) => ({
            ...entry,
            grantId: entry.grantId ?? 'ws-grant',
          }))
        }
        case 'files_search':
          return []
        case 'files_stat':
          return {
            exists: true,
            size: opts.binaryBytes?.length ?? 128,
            modifiedAt: 1_788_825_600_000,
            createdAt: 1_788_825_600_000,
            extension: 'txt',
          }
        case 'files_rename':
          if (opts.failRename) return { success: false, errorCode: 'name-exists' }
          return { success: true, recent: opts.recentFiles ?? [] }
        case 'files_history_list':
          return []
        case 'documents_read_text': {
          const path = typeof args?.path === 'string' ? args.path : ''
          return opts.fileContents?.[path] ?? 'Hello world\nHello keyboard accessibility\n'
        }
        case 'documents_read_file': {
          const path = typeof args?.path === 'string' ? args.path : ''
          if (typeof opts.fileContents?.[path] === 'string') {
            return new TextEncoder().encode(opts.fileContents[path])
          }
          return Uint8Array.from(opts.binaryBytes ?? [])
        }
        case 'documents_prepare_word':
          return encodeWae1(
            {
              convertedFromLegacy: false,
              converter: null,
              nativeConversionFailed: false,
              normalizedLegacyImageCount: 0,
              normalizedTableCount: 0,
              removedUnderlineRunCount: 0,
            },
            Uint8Array.from(opts.binaryBytes ?? []),
          )
        case 'documents_list_fonts':
          return [
            {
              fontId: 'font-helvetica',
              familyName: 'Helvetica',
              displayName: 'Helvetica',
              faceName: 'Regular',
              faceIndex: 0,
              weight: 400,
              style: 'normal',
              stretch: 5,
              embedding: 'installable',
              subsetAllowed: true,
              outlineEmbeddingAllowed: true,
            },
            {
              fontId: 'font-arial',
              familyName: 'Arial',
              displayName: 'Arial',
              faceName: 'Regular',
              faceIndex: 0,
              weight: 400,
              style: 'normal',
              stretch: 5,
              embedding: 'installable',
              subsetAllowed: true,
              outlineEmbeddingAllowed: true,
            },
            {
              fontId: 'font-times',
              familyName: 'Times New Roman',
              displayName: 'Times New Roman',
              faceName: 'Regular',
              faceIndex: 0,
              weight: 400,
              style: 'normal',
              stretch: 5,
              embedding: 'installable',
              subsetAllowed: true,
              outlineEmbeddingAllowed: true,
            },
          ]
        case 'agents_list':
          return agents
        case 'agents_save':
          if (opts.failAgentUpdate) throw new Error('Simulated save failure')
          return args?.agent ?? agents[0]
        case 'agents_conversations_list':
        case 'app_take_startup_files':
        case 'app_take_recovery_notices':
          return []
        case 'agents_conversations_import_codex':
          return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
        case 'providers_list':
          return providers
        case 'providers_get': {
          const targetId = typeof args?.id === 'string' ? args.id : ''
          return providers.find((item) => item.id === targetId) ?? providers[0]
        }
        case 'providers_set_base_url': {
          const nextUrl = typeof args?.baseUrl === 'string'
            ? args.baseUrl
            : (typeof args?.baseURL === 'string' ? args.baseURL : '')
          if (!/^https?:\/\//.test(nextUrl)) {
            return { success: false, error: 'Invalid base URL' }
          }
          return { success: true }
        }
        case 'providers_auth_set':
          if (opts.failAuthSet) throw new Error('Simulated key save failure')
          return { success: true }
        case 'providers_auth_status':
          return {}
        case 'providers_custom_test':
          if (opts.failCustomProviderTest) {
            return { success: false, error: 'Connection refused', models: [] }
          }
          return { success: true, models: [{ id: 'custom-1', name: 'Custom 1' }] }
        default:
          return { success: true }
      }
    }

    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback: () => ++callbackId,
        unregisterCallback() {},
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener() {},
      },
    })
  }, options)
}

test('RecentFiles, RecentFileDialogs, FileSearch, and FileTree keyboard navigation & ARIA', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installA11yDesktopMock(page, {
    recentFiles: [
      { path: '/mock/workspace/alpha.txt', grantId: 'g1', name: 'alpha.txt', openedAt: 1_788_825_600_000 },
      { path: '/mock/workspace/beta.txt', grantId: 'g2', name: 'beta.txt', openedAt: 1_788_825_500_000 },
      { path: '/mock/workspace/gamma.txt', grantId: 'g3', name: 'gamma.txt', openedAt: 1_788_825_400_000 },
    ],
    dirEntries: [
      { name: 'docs', path: '/mock/workspace/docs', isDirectory: true, size: 0, modifiedAt: 1_788_825_600_000 },
      { name: 'readme.md', path: '/mock/workspace/readme.md', isDirectory: false, size: 120, modifiedAt: 1_788_825_600_000 },
      { name: 'notes.txt', path: '/mock/workspace/notes.txt', isDirectory: false, size: 64, modifiedAt: 1_788_825_500_000 },
    ],
    failRename: true,
  })
  await page.setViewportSize({ width: 1366, height: 820 })
  await page.goto('/')

  // 1. Switch to Recent tab and verify RecentFiles checkbox Space toggles selection without opening the file.
  await page.getByRole('tab').nth(1).click()
  const firstRow = page.locator('[data-recent-file-index="0"]')
  await expect(firstRow).toBeVisible()
  const firstCheckbox = firstRow.locator('[data-recent-file-select]')
  await firstCheckbox.focus()
  await page.keyboard.press('Space')
  await expect(firstCheckbox).toHaveAttribute('aria-checked', 'true')
  const openedAfterCheckbox = await page.evaluate(() => (window as unknown as { __A11Y_OPENED_FILES__: string[] }).__A11Y_OPENED_FILES__.length)
  expect(openedAfterCheckbox).toBe(0)

  // 2. RecentFiles listbox roving tabIndex and arrow navigation.
  await firstRow.focus()
  await expect(firstRow).toHaveAttribute('tabindex', '0')
  await page.keyboard.press('ArrowDown')
  const secondRow = page.locator('[data-recent-file-index="1"]')
  await expect(secondRow).toBeFocused()
  await expect(secondRow).toHaveAttribute('tabindex', '0')
  await expect(firstRow).toHaveAttribute('tabindex', '-1')
  await page.keyboard.press('End')
  await expect(page.locator('[data-recent-file-index="2"]')).toBeFocused()
  await page.keyboard.press('Home')
  await expect(firstRow).toBeFocused()

  // 3. Shift+F10 opens RecentFileContextMenu and focuses first menuitem.
  await page.keyboard.press('Shift+F10')
  const contextMenu = page.getByTestId('recent-file-context-menu')
  await expect(contextMenu).toBeVisible()
  const focusedRole = await page.evaluate(() => document.activeElement?.getAttribute('role'))
  expect(focusedRole).toBe('menuitem')

  // 4. Open RenameDialog via keyboard from context menu, verify accessible name and role="alert".
  await page.getByTestId('recent-menu-rename').focus()
  await page.keyboard.press('Enter')
  const renameDialog = page.getByTestId('rename-dialog')
  await expect(renameDialog).toBeVisible()
  const renameInput = renameDialog.locator('input')
  const renameAriaLabel = await renameInput.getAttribute('aria-label')
  expect((renameAriaLabel ?? '').trim().length).toBeGreaterThan(0)
  await page.keyboard.press('Enter')
  await expect(renameDialog.locator('[role="alert"]')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(renameDialog).toBeHidden()

  // 5. FileSearch live region status.
  const searchInput = page.locator('input[placeholder]').first()
  await searchInput.focus()
  await searchInput.fill('nonexistent-file-xyz')
  const fileSearchStatus = page.locator('[role="status"][aria-live="polite"]').first()
  await expect(fileSearchStatus).toBeVisible()
  await searchInput.fill('')

  // 6. FileTree role="tree", role="treeitem", roving tabIndex, ArrowDown/Up/End/Home, ArrowRight on directory.
  await page.getByRole('tab').nth(0).click()
  const fileTree = page.locator('[role="tree"]').first()
  await expect(fileTree).toBeVisible()
  const treeItems = fileTree.locator('[role="treeitem"]')
  await expect(treeItems).toHaveCount(3)
  await treeItems.nth(0).focus()
  await expect(treeItems.nth(0)).toHaveAttribute('tabindex', '0')
  await expect(treeItems.nth(1)).toHaveAttribute('tabindex', '-1')
  await page.keyboard.press('ArrowDown')
  await expect(treeItems.nth(1)).toBeFocused()
  await page.keyboard.press('End')
  await expect(treeItems.nth(2)).toBeFocused()
  await page.keyboard.press('Home')
  await expect(treeItems.nth(0)).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect.poll(async () => page.evaluate(() => (window as unknown as { __A11Y_OPENED_DIRS__: string[] }).__A11Y_OPENED_DIRS__)).toContain('/mock/workspace/docs')
})

test('AgentList, AgentConfigDialog, AgentModelPicker, CustomProviderWizard, and CollaborationConfigDialog keyboard & ARIA', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installA11yDesktopMock(page, {
    failAgentUpdate: true,
    failCustomProviderTest: true,
  })
  await page.setViewportSize({ width: 1366, height: 820 })
  await page.goto('/')

  // 1. Open AgentList, check no nested interactive elements inside <button>, verify opacity=1 on focus, press Enter to open AgentConfigDialog.
  const agentTrigger = page.getByTestId('agent-selector-trigger')
  await expect(agentTrigger).toBeVisible()
  await agentTrigger.focus()
  await page.keyboard.press('Enter')
  const agentList = page.getByTestId('agent-selector-list')
  await expect(agentList).toBeVisible()

  const nestedInteractiveCount = await agentList.evaluate((root) => {
    const buttons = Array.from(root.querySelectorAll('button'))
    return buttons.filter((btn) => btn.querySelector('button, [role="button"], a, input, select, textarea') !== null).length
  })
  expect(nestedInteractiveCount).toBe(0)

  const editButton = page.getByTestId('agent-edit-writer')
  await editButton.focus()
  await expect(editButton).toHaveCSS('opacity', '1')
  await page.keyboard.press('Enter')

  // 2. AgentConfigDialog: all 5 fields resolve via getByLabel, save error has role="alert", Escape closes dialog.
  const dialogBody = page.getByTestId('agent-config-dialog-body')
  await expect(dialogBody).toBeVisible()
  const configDialog = page.locator('[role="dialog"]').last()
  const labelTexts = await configDialog.locator('label[for]').allInnerTexts()
  expect(labelTexts.length).toBe(5)
  for (const labelText of labelTexts) {
    await expect(configDialog.getByLabel(labelText.trim())).toBeVisible()
  }

  // Trigger save error (mocked to fail).
  const saveButton = configDialog.locator('button').last()
  await saveButton.click()
  await expect(configDialog.locator('[role="alert"]')).toBeVisible()

  // Press Escape to close AgentConfigDialog.
  await page.keyboard.press('Escape')
  await expect(dialogBody).toBeHidden()

  // Select an agent so AgentChat (with AgentModelPicker) renders.
  await agentTrigger.click()
  await page.getByTestId('agent-option-writer').click()

  // 3. AgentModelPicker: ArrowDown from search into listbox, ArrowDown/End/Home across options, Escape restores focus to trigger.
  const modelTrigger = page.getByTestId('agent-model-picker-trigger')
  await expect(modelTrigger).toBeVisible()
  await modelTrigger.focus()
  await page.keyboard.press('Enter')
  const modelPicker = page.getByTestId('agent-model-picker')
  await expect(modelPicker).toBeVisible()
  await expect(page.getByTestId('agent-model-search')).toBeFocused()
  await page.keyboard.press('ArrowDown')
  const modelOptions = modelPicker.locator('[role="option"]')
  await expect(modelOptions.nth(0)).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(modelOptions.nth(1)).toBeFocused()
  await page.keyboard.press('End')
  await expect(modelOptions.last()).toBeFocused()
  await page.keyboard.press('Home')
  await expect(modelOptions.nth(0)).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(modelPicker).toBeHidden()
  await expect(modelTrigger).toBeFocused()

  // 4. CustomProviderWizard: all 4 inputs have non-empty accessible names and test error uses role="alert".
  await modelTrigger.click()
  await expect(modelPicker).toBeVisible()
  // Click "+" button in model picker to open ProviderSettings.
  await modelPicker.locator('button').nth(0).click()
  const addCustomBtn = page.getByTestId('add-custom-provider')
  await expect(addCustomBtn).toBeVisible()
  await addCustomBtn.click()
  const wizardInputs = page.locator('[data-testid="custom-provider-base-url"]').locator('..').locator('input')
  await expect(wizardInputs).toHaveCount(4)
  for (let i = 0; i < 4; i++) {
    const label = await wizardInputs.nth(i).getAttribute('aria-label')
    expect((label ?? '').trim().length).toBeGreaterThan(0)
  }
  await page.getByTestId('custom-provider-base-url').fill('http://127.0.0.1:9999/v1')
  await page.getByTestId('custom-provider-api-key').fill('sk-test')
  await page.getByTestId('custom-provider-test-connection').click()
  await expect(page.getByTestId('custom-provider-test-error')).toHaveAttribute('role', 'alert')
  await page.locator('[role="dialog"]').last().locator('button').first().click()
  await expect(page.locator('[role="dialog"]')).toHaveCount(0)

  // 5. CollaborationConfigDialog: validation error has role="alert".
  await page.getByRole('button', { name: /Collaborate|协作/i }).click()
  const collabDialog = page.locator('[role="dialog"]').last()
  await expect(collabDialog).toBeVisible()
  // Uncheck agents so selectedIds.length < 2 triggers validation alert.
  const checkboxes = collabDialog.locator('input[type="checkbox"]')
  const count = await checkboxes.count()
  for (let i = 0; i < count; i++) {
    if (await checkboxes.nth(i).isChecked()) {
      await checkboxes.nth(i).uncheck()
    }
  }
  await expect(collabDialog.locator('[role="alert"]').first()).toBeVisible()
})

test('BottomPanel, AppMenuBar, NotepadCommandBar, TableInsertGrid, and FindBar keyboard & ARIA', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installA11yDesktopMock(page, {
    openFiles: [{ path: '/mock/workspace/notes.md', grantId: 'md-grant' }],
    activeFile: '/mock/workspace/notes.md',
    fileContents: {
      '/mock/workspace/notes.md': '# Title\n\nAlpha beta alpha\n',
    },
  })
  await page.setViewportSize({ width: 1366, height: 820 })
  await page.goto('/')

  // 1. AppMenuBar ArrowRight / ArrowLeft switching + Escape focus restoration.
  const appMenuFile = page.getByTestId('app-menu-file')
  await expect(appMenuFile).toBeVisible()
  await appMenuFile.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('app-menu-content-file')).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await expect(page.getByTestId('app-menu-content-edit')).toBeVisible()
  await page.keyboard.press('ArrowLeft')
  await expect(page.getByTestId('app-menu-content-file')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('app-menu-content-file')).toBeHidden()
  await expect(appMenuFile).toBeFocused()

  // 2. BottomPanel tablist, tab, aria-selected, tabpanel, and ArrowRight / ArrowLeft switching.
  await page.getByTestId('app-menu-view').click()
  await page.getByTestId('app-menu-action-open-terminal').click()
  const bottomPanel = page.getByTestId('bottom-panel')
  await expect(bottomPanel).toBeVisible()
  const tablist = bottomPanel.locator('[role="tablist"]').first()
  await expect(tablist).toBeVisible()
  await expect(bottomPanel.locator('#bottom-panel-tabpanel-terminal[role="tabpanel"]')).toBeVisible()
  const terminalTab = page.getByTestId('bottom-tab-terminal')
  await expect(terminalTab).toHaveAttribute('role', 'tab')
  await expect(terminalTab).toHaveAttribute('aria-selected', 'true')
  const debugTab = page.getByTestId('bottom-tab-debug-console')
  await debugTab.click()
  await expect(debugTab).toBeFocused()
  await expect(debugTab).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('ArrowLeft')
  const outputTab = page.getByTestId('bottom-tab-output')
  await expect(outputTab).toBeFocused()
  await expect(outputTab).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('ArrowRight')
  await expect(debugTab).toBeFocused()
  await expect(debugTab).toHaveAttribute('aria-selected', 'true')

  // 3. NotepadCommandBar ArrowRight / ArrowLeft switching + Escape focus restoration.
  const notepadFile = page.getByTestId('notepad-menu-file')
  await expect(notepadFile).toBeVisible()
  await notepadFile.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('notepad-menu-content-file')).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await expect(page.getByTestId('notepad-menu-content-edit')).toBeVisible()
  await page.keyboard.press('ArrowLeft')
  await expect(page.getByTestId('notepad-menu-content-file')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('notepad-menu-content-file')).toBeHidden()
  await expect(notepadFile).toBeFocused()

  // 4. TableInsertGrid 2D gridcell arrow navigation.
  const tableMenuBtn = page.getByTestId('notepad-table-menu')
  await expect(tableMenuBtn).toBeVisible()
  await tableMenuBtn.click()
  const grid = page.locator('[role="grid"]')
  await expect(grid).toBeVisible()
  await expect(grid.locator('[role="row"]')).toHaveCount(5)
  const cells = grid.locator('[role="gridcell"]')
  await expect(cells).toHaveCount(25)
  await cells.nth(0).focus()
  await page.keyboard.press('ArrowRight')
  await expect(cells.nth(1)).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(cells.nth(6)).toBeFocused()
  await page.keyboard.press('End')
  await expect(cells.nth(9)).toBeFocused()
  await page.keyboard.press('Home')
  await expect(cells.nth(5)).toBeFocused()
  await page.keyboard.press('Escape')

  // 5. FindBar live region match counter.
  await page.keyboard.press('Control+f')
  const findInput = page.getByTestId('text-find-input')
  await expect(findInput).toBeVisible()
  const matchStatus = findInput.locator('..').locator('[role="status"][aria-live="polite"]')
  await expect(matchStatus).toBeVisible()
})

test('WordViewStatusBar outline tree arrow navigation and WordInsertTableDialog accessible labels', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(75_000))
  const docxBytes = Array.from(await docxBytesPromise)
  await installA11yDesktopMock(page, {
    openFiles: [{ path: '/mock/outline.docx', grantId: 'word-grant' }],
    activeFile: '/mock/outline.docx',
    binaryBytes: docxBytes,
  })
  await page.setViewportSize({ width: 1366, height: 820 })
  await page.goto('/')
  await expect(page.locator('.superdoc-page').first()).toBeVisible({ timeout: 45_000 })

  // 1. WordViewStatusBar outline tree roving tabIndex + arrow navigation.
  await page.getByTestId('word-view-outline').click()
  const outlineView = page.getByTestId('word-outline-view')
  await expect(outlineView).toBeVisible()
  const outlineItems = outlineView.locator('[role="treeitem"]')
  await expect.poll(() => outlineItems.count()).toBeGreaterThanOrEqual(5)
  await outlineItems.nth(0).focus()
  await expect(outlineItems.nth(0)).toHaveAttribute('tabindex', '0')
  await expect(outlineItems.nth(1)).toHaveAttribute('tabindex', '-1')
  await page.keyboard.press('ArrowDown')
  await expect(outlineItems.nth(1)).toBeFocused()
  await page.keyboard.press('End')
  await expect(outlineItems.last()).toBeFocused()
  await page.keyboard.press('Home')
  await expect(outlineItems.nth(0)).toBeFocused()

  // 2. WordInsertTableDialog accessible names on all 6 stepper buttons and fixed-width input.
  await page.getByTestId('word-view-page').click()
  const insertTableBtn = page.locator('[data-testid="word-insert-table"], button[aria-label*="Table"], button[aria-label*="表格"]').first()
  if (await insertTableBtn.isVisible()) {
    await insertTableBtn.click()
    const tableDialog = page.locator('[role="dialog"][aria-labelledby="word-insert-table-title"]')
    if (await tableDialog.isVisible()) {
      const fixedWidthInput = tableDialog.locator('input[type="text"]')
      expect(((await fixedWidthInput.getAttribute('aria-label')) ?? '').trim().length).toBeGreaterThan(0)
      const stepperButtons = tableDialog.locator('button:has(svg.lucide-chevron-up), button:has(svg.lucide-chevron-down)')
      await expect(stepperButtons).toHaveCount(6)
      for (let i = 0; i < 6; i++) {
        expect(((await stepperButtons.nth(i).getAttribute('aria-label')) ?? '').trim().length).toBeGreaterThan(0)
      }
      await page.keyboard.press('Escape')
    }
  }
})

test('PdfToolbar listbox arrow navigation, Escape focus restoration, and font-color aria-label', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const pdfBytes = await pdfBytesPromise
  await installA11yDesktopMock(page, {
    openFiles: [{ path: '/mock/test.pdf', grantId: 'pdf-grant' }],
    activeFile: '/mock/test.pdf',
    binaryBytes: pdfBytes,
  })
  await page.setViewportSize({ width: 1366, height: 820 })
  await page.goto('/')

  const editModeBtn = page.getByTestId('pdf-edit-mode')
  await expect(editModeBtn).toBeVisible({ timeout: 30_000 })
  await editModeBtn.click()

  // 1. Font-family listbox trigger ARIA + arrow navigation + Escape focus restore.
  const fontTrigger = page.getByTestId('pdf-font-family')
  await expect(fontTrigger).toBeVisible()
  await expect(fontTrigger).toHaveAttribute('aria-haspopup', 'listbox')
  await expect(fontTrigger).toHaveAttribute('aria-expanded', 'false')
  expect(((await fontTrigger.getAttribute('aria-label')) ?? '').trim().length).toBeGreaterThan(0)
  await fontTrigger.focus()
  await page.keyboard.press('ArrowDown')
  const fontMenu = page.getByTestId('pdf-font-family-menu')
  await expect(fontMenu).toBeVisible()
  await expect(fontTrigger).toHaveAttribute('aria-expanded', 'true')
  await expect(fontMenu.locator('[role="option"]:focus')).toHaveCount(1)
  const initialFontText = await page.evaluate(() => document.activeElement?.textContent ?? '')
  await page.keyboard.press('ArrowDown')
  const nextFontText = await page.evaluate(() => document.activeElement?.textContent ?? '')
  expect(nextFontText).not.toBe(initialFontText)
  await page.keyboard.press('Escape')
  await expect(fontMenu).toBeHidden()
  await expect(fontTrigger).toHaveAttribute('aria-expanded', 'false')
  await expect(fontTrigger).toBeFocused()

  // 2. Font-size listbox trigger ARIA + arrow navigation + Escape focus restore.
  const sizeTrigger = page.getByTestId('pdf-font-size')
  await expect(sizeTrigger).toHaveAttribute('aria-haspopup', 'listbox')
  await expect(sizeTrigger).toHaveAttribute('aria-expanded', 'false')
  expect(((await sizeTrigger.getAttribute('aria-label')) ?? '').trim().length).toBeGreaterThan(0)
  await sizeTrigger.focus()
  await page.keyboard.press('ArrowDown')
  const sizeMenu = page.getByTestId('pdf-font-size-menu')
  await expect(sizeMenu).toBeVisible()
  await expect(sizeTrigger).toHaveAttribute('aria-expanded', 'true')
  await expect(sizeMenu.locator('[role="option"]:focus')).toHaveCount(1)
  const initialSizeText = await page.evaluate(() => document.activeElement?.textContent ?? '')
  await page.keyboard.press('ArrowDown')
  const nextSizeText = await page.evaluate(() => document.activeElement?.textContent ?? '')
  expect(nextSizeText).not.toBe(initialSizeText)
  await page.keyboard.press('Escape')
  await expect(sizeMenu).toBeHidden()
  await expect(sizeTrigger).toHaveAttribute('aria-expanded', 'false')
  await expect(sizeTrigger).toBeFocused()

  // 3. Font-color trigger ARIA + 2D grid arrow navigation + Escape focus restore.
  const colorTrigger = page.getByTestId('pdf-font-color')
  await expect(colorTrigger).toHaveAttribute('aria-haspopup', 'listbox')
  await expect(colorTrigger).toHaveAttribute('aria-expanded', 'false')
  const colorLabel = await colorTrigger.getAttribute('aria-label')
  expect((colorLabel ?? '').trim().length).toBeGreaterThan(0)
  await colorTrigger.focus()
  await page.keyboard.press('ArrowDown')
  const colorMenu = page.getByTestId('pdf-font-color-menu')
  await expect(colorMenu).toBeVisible()
  await expect(colorTrigger).toHaveAttribute('aria-expanded', 'true')
  await expect(colorMenu.locator('[role="option"]:focus')).toHaveCount(1)
  const initialColor = await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? '')
  await page.keyboard.press('ArrowRight')
  const rightColor = await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? '')
  expect(rightColor).not.toBe(initialColor)
  await page.keyboard.press('ArrowDown')
  const downColor = await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? '')
  expect(downColor).not.toBe(rightColor)
  await page.keyboard.press('Escape')
  await expect(colorMenu).toBeHidden()
  await expect(colorTrigger).toHaveAttribute('aria-expanded', 'false')
  await expect(colorTrigger).toBeFocused()

  // 4. Export trigger ARIA + listbox opening + Escape focus restore.
  const exportTrigger = page.getByTestId('pdf-export')
  await expect(exportTrigger).toBeVisible()
  await expect(exportTrigger).toHaveAttribute('aria-haspopup', 'listbox')
  await expect(exportTrigger).toHaveAttribute('aria-expanded', 'false')
  expect(((await exportTrigger.getAttribute('aria-label')) ?? '').trim().length).toBeGreaterThan(0)
  await exportTrigger.focus()
  await page.keyboard.press('ArrowDown')
  const exportMenu = page.getByTestId('pdf-export-menu')
  await expect(exportMenu).toBeVisible()
  await expect(exportTrigger).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('Escape')
  await expect(exportMenu).toBeHidden()
  await expect(exportTrigger).toHaveAttribute('aria-expanded', 'false')
  await expect(exportTrigger).toBeFocused()
})

test('ProviderDetailPanel, AgentChatHistory, and CodeEditor ARIA live regions & accessible labels', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installA11yDesktopMock(page, {
    includeRemoteProvider: true,
    failAuthSet: true,
    openFiles: [
      { path: '/mock/workspace/sample.ts', grantId: 'code-grant' },
    ],
    activeFile: '/mock/workspace/sample.ts',
    fileContents: {
      '/mock/workspace/sample.ts': 'export const greeting = "hello"\n',
    },
  })
  await page.setViewportSize({ width: 1366, height: 820 })
  await page.goto('/')

  // 1. CodeEditor inline chat textarea accessible label.
  await expect(page.getByTestId('monaco-editor-host')).toBeVisible({ timeout: 30_000 })
  await page.getByTestId('monaco-editor-host').click()
  await page.keyboard.press('Control+i')
  const inlineChat = page.getByTestId('code-inline-chat')
  await expect(inlineChat).toBeVisible()
  const inlineTextarea = inlineChat.locator('textarea')
  expect(((await inlineTextarea.getAttribute('aria-label')) ?? '').trim().length).toBeGreaterThan(0)
  await page.keyboard.press('Escape')
  await expect(inlineChat).toBeHidden()

  // 2. Select an agent -> open AgentChatHistory -> verify search aria-label.
  await page.getByTestId('agent-selector-trigger').click()
  await page.getByTestId('agent-option-writer').click()
  await page.getByTestId('agent-history-toggle').click()
  const historySearch = page.getByTestId('agent-history-search')
  await expect(historySearch).toBeVisible()
  expect(((await historySearch.getAttribute('aria-label')) ?? '').trim().length).toBeGreaterThan(0)
  await page.getByTestId('agent-history-close').click()

  // 3. Open ProviderSettings -> verify ProviderDetailPanel label binding and live-region alerts/status.
  await page.getByTestId('agent-model-picker-trigger').click()
  const modelPicker = page.getByTestId('agent-model-picker')
  await expect(modelPicker).toBeVisible()
  await modelPicker.locator('button').nth(0).click()
  await page.getByRole('button', { name: /OpenAI/i }).first().click()
  const apiKeyInput = page.getByTestId('provider-api-key')
  await expect(apiKeyInput).toBeVisible()
  await expect(apiKeyInput).toHaveAttribute('id', 'provider-api-key')
  const apiKeyLabel = page.locator('label[for="provider-api-key"]')
  await expect(apiKeyLabel).toBeVisible()

  // Trigger invalid base URL error -> role="alert" + aria-describedby.
  const baseUrlInput = page.getByTestId('provider-base-url')
  await baseUrlInput.fill('not-a-valid-url')
  await page.getByTestId('provider-save-base-url').click()
  const baseUrlErr = page.locator('#provider-base-url-error')
  await expect(baseUrlErr).toBeVisible()
  await expect(baseUrlErr).toHaveAttribute('role', 'alert')
  await expect(baseUrlInput).toHaveAttribute('aria-invalid', 'true')
  await expect(baseUrlInput).toHaveAttribute('aria-describedby', 'provider-base-url-error')

  // Trigger valid base URL save -> role="status" + aria-live="polite".
  await baseUrlInput.fill('https://api.example.com/v1')
  await page.getByTestId('provider-save-base-url').click()
  const baseUrlSaved = page.getByTestId('provider-base-url-saved')
  await expect(baseUrlSaved).toBeVisible()
  await expect(baseUrlSaved).toHaveAttribute('role', 'status')
  await expect(baseUrlSaved).toHaveAttribute('aria-live', 'polite')

  // Trigger API key save error -> role="alert" + aria-invalid + aria-describedby.
  await apiKeyInput.fill('test-key')
  await page.getByTestId('provider-save-key').click()
  const apiKeyErr = page.getByTestId('provider-save-key-error')
  await expect(apiKeyErr).toBeVisible()
  await expect(apiKeyErr).toHaveAttribute('role', 'alert')
  await expect(apiKeyInput).toHaveAttribute('aria-invalid', 'true')
  await expect(apiKeyInput).toHaveAttribute('aria-describedby', 'provider-api-key-error')
  await page.keyboard.press('Escape')
})

test('AgentList listbox keyboard navigation, Tab to edit button, Enter/Space selection, Escape focus restore, and empty list', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installA11yDesktopMock(page, {
    agents: [
      {
        id: 'writer',
        name: 'Writer',
        role: 'Assistant',
        systemPrompt: 'Help edit documents.',
        providerId: 'ollama',
        model: 'llama3.2',
        reasoning: null,
        color: '#2563eb',
        enabled: true,
        description: null,
      },
      {
        id: 'reviewer',
        name: 'Reviewer',
        role: 'Critic',
        systemPrompt: 'Review carefully.',
        providerId: 'ollama',
        model: 'qwen2.5',
        reasoning: null,
        color: '#16a34a',
        enabled: true,
        description: null,
      },
      {
        id: 'planner',
        name: 'Planner',
        role: 'Architect',
        systemPrompt: 'Plan tasks.',
        providerId: 'ollama',
        model: 'deepseek-r1',
        reasoning: null,
        color: '#9333ea',
        enabled: true,
        description: null,
      },
    ],
  })
  await page.setViewportSize({ width: 1366, height: 820 })
  await page.goto('/')

  const agentTrigger = page.getByTestId('agent-selector-trigger')
  await expect(agentTrigger).toBeVisible()

  await agentTrigger.focus()
  await page.keyboard.press('Enter')
  const agentList = page.getByTestId('agent-selector-list')
  await expect(agentList).toBeVisible()

  const writerOpt = page.getByTestId('agent-option-writer')
  const reviewerOpt = page.getByTestId('agent-option-reviewer')
  const plannerOpt = page.getByTestId('agent-option-planner')
  await expect(writerOpt).toBeFocused()

  await page.keyboard.press('ArrowDown')
  await expect(reviewerOpt).toBeFocused()

  await page.keyboard.press('End')
  await expect(plannerOpt).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(writerOpt).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(plannerOpt).toBeFocused()
  await page.keyboard.press('Home')
  await expect(writerOpt).toBeFocused()

  // 3. Tab reaches per-row edit button, and ArrowDown still moves to next option button
  await page.keyboard.press('Tab')
  await expect(page.getByTestId('agent-edit-writer')).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(reviewerOpt).toBeFocused()

  // 4. Enter selects the focused option, closes menu, and restores focus to trigger
  await page.keyboard.press('Enter')
  await expect(agentList).toBeHidden()
  await expect(agentTrigger).toBeFocused()
  await expect(agentTrigger).toContainText('Reviewer')

  // 5. Reopen -> focus starts on newly active option (Reviewer), Space selects Planner & restores trigger focus
  await page.keyboard.press('ArrowDown')
  await expect(agentList).toBeVisible()
  await expect(reviewerOpt).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(plannerOpt).toBeFocused()
  await page.keyboard.press('Space')
  await expect(agentList).toBeHidden()
  await expect(agentTrigger).toBeFocused()
  await expect(agentTrigger).toContainText('Planner')

  // 6. Escape closes menu and restores focus to trigger
  await page.keyboard.press('Enter')
  await expect(agentList).toBeVisible()
  await expect(plannerOpt).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(agentList).toBeHidden()
  await expect(agentTrigger).toBeFocused()
})

test('AgentList handles empty agents list safely on open, arrow keys, and Escape', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installA11yDesktopMock(page, { agents: [] })
  await page.setViewportSize({ width: 1366, height: 820 })
  await page.goto('/')

  const agentTrigger = page.getByTestId('agent-selector-trigger')
  await expect(agentTrigger).toBeVisible()
  await agentTrigger.focus()
  await page.keyboard.press('Enter')
  const agentList = page.getByTestId('agent-selector-list')
  await expect(agentList).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Home')
  await page.keyboard.press('Escape')
  await expect(agentList).toBeHidden()
  await expect(agentTrigger).toBeFocused()
})

test('TextEditor FindBar scopes Enter to find/replace inputs, keeps textarea newline & button activation, and renders checkbox indicators', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const initialContent = 'alpha one alpha two alpha three alpha'
  await installA11yDesktopMock(page, {
    openFiles: [{ path: '/mock/workspace/find-regression.txt', grantId: 'txt-grant' }],
    activeFile: '/mock/workspace/find-regression.txt',
    fileContents: {
      '/mock/workspace/find-regression.txt': initialContent,
    },
    binaryBytes: Array.from(Buffer.from(initialContent, 'utf8')),
  })
  await page.setViewportSize({ width: 1366, height: 820 })
  await page.goto('/')

  const textarea = page.getByTestId('text-editor-input')
  await expect(textarea).toBeVisible()
  await expect(textarea).toHaveValue(initialContent)

  // Open non-modal FindBar in replace mode via Ctrl+H.
  await textarea.click()
  await page.keyboard.press('Control+h')
  const findInput = page.getByTestId('text-find-input')
  const replaceInput = page.getByTestId('text-replace-input')
  await expect(findInput).toBeVisible()
  await expect(replaceInput).toBeVisible()

  // 1. Pressing Enter in body textarea while FindBar is open must insert a newline.
  await textarea.evaluate((el) => {
    const input = el as HTMLTextAreaElement
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
  })
  await page.keyboard.press('Enter')
  await expect(textarea).toHaveValue('alpha one alpha two alpha three alpha\n')

  // Reset caret to start for deterministic find/replace assertions.
  await textarea.evaluate((el) => {
    const input = el as HTMLTextAreaElement
    input.setSelectionRange(0, 0)
  })

  // 2. Find input Enter navigates matches; Alt+Enter replaces current match in replace mode.
  await findInput.fill('alpha')
  await replaceInput.fill('omega')
  const matchStatus = findInput.locator('..').locator('[role="status"][aria-live="polite"]')
  await expect(matchStatus).toHaveText('1/4')

  await findInput.focus()
  await page.keyboard.press('Enter')
  await expect.poll(() => textarea.evaluate((el) => {
    const input = el as HTMLTextAreaElement
    return [input.selectionStart, input.selectionEnd]
  })).toEqual([0, 5])

  await findInput.focus()
  await page.keyboard.press('Enter')
  await expect(matchStatus).toHaveText('2/4')
  await expect.poll(() => textarea.evaluate((el) => {
    const input = el as HTMLTextAreaElement
    return [input.selectionStart, input.selectionEnd]
  })).toEqual([10, 15])

  await findInput.focus()
  await page.keyboard.press('Alt+Enter')
  await expect(textarea).toHaveValue('alpha one omega two alpha three alpha\n')
  await expect(matchStatus).toHaveText('2/3')

  // 3. Replace input Shift+Enter navigates backwards without replacing; Enter replaces current match.
  await replaceInput.focus()
  await page.keyboard.press('Shift+Enter')
  await expect(textarea).toHaveValue('alpha one omega two alpha three alpha\n')
  await expect(matchStatus).toHaveText('1/3')

  await replaceInput.focus()
  await page.keyboard.press('Enter')
  await expect(textarea).toHaveValue('omega one omega two alpha three alpha\n')
  await expect(matchStatus).toHaveText('1/2')

  // 4. Focusing FindBar replace button and pressing Enter activates replacement.
  const replaceButton = replaceInput.locator('xpath=following-sibling::button[1]')
  await replaceButton.focus()
  await page.keyboard.press('Enter')
  await expect(textarea).toHaveValue('omega one omega two omega three alpha\n')
  await expect(matchStatus).toHaveText('1/1')

  // 5. FindBar more-options CheckboxItems render visual Check indicators matching checked state.
  const findRow = findInput.locator('xpath=../..')
  const moreOptionsButton = findRow.locator('button[aria-haspopup="menu"]')
  await moreOptionsButton.click()
  const checkboxItems = page.locator('[role="menuitemcheckbox"]')
  await expect(checkboxItems).toHaveCount(2)
  const matchCaseItem = checkboxItems.nth(0)
  const wrapAroundItem = checkboxItems.nth(1)

  await expect(matchCaseItem).toHaveAttribute('aria-checked', 'false')
  await expect(matchCaseItem.locator('svg')).toHaveCount(0)
  await expect(wrapAroundItem).toHaveAttribute('aria-checked', 'true')
  await expect(wrapAroundItem.locator('svg')).toHaveCount(1)
  await expect(wrapAroundItem.locator('svg')).toBeVisible()

  await matchCaseItem.click()
  await moreOptionsButton.click()
  await expect(matchCaseItem).toHaveAttribute('aria-checked', 'true')
  await expect(matchCaseItem.locator('svg')).toHaveCount(1)
  await expect(matchCaseItem.locator('svg')).toBeVisible()
  await expect(wrapAroundItem).toHaveAttribute('aria-checked', 'true')
  await expect(wrapAroundItem.locator('svg')).toHaveCount(1)

  if (process.env.WAE_FINDBAR_E2E_SCREENSHOT) {
    await page.screenshot({ path: process.env.WAE_FINDBAR_E2E_SCREENSHOT })
  }

  await wrapAroundItem.click()
  await moreOptionsButton.click()
  await expect(wrapAroundItem).toHaveAttribute('aria-checked', 'false')
  await expect(wrapAroundItem.locator('svg')).toHaveCount(0)
  await page.keyboard.press('Escape')

  // 6. Focusing FindBar close button and pressing Enter closes FindBar.
  const closeFindButton = findRow.locator('button').last()
  await closeFindButton.focus()
  await page.keyboard.press('Enter')
  await expect(findInput).toBeHidden()
})

test('terminal session tabs expose WAI-ARIA tablist/tab/tabpanel semantics and support keyboard switching without xterm stealing focus', async ({ page }) => {
  await installA11yDesktopMock(page)
  await page.setViewportSize({ width: 1366, height: 820 })
  await page.goto('/')

  await page.getByTestId('app-menu-view').click()
  await page.getByTestId('app-menu-action-open-terminal').click()

  const terminalView = page.getByTestId('terminal-view')
  await expect(terminalView).toBeVisible()

  const sessionTablist = terminalView.locator('[role="tablist"]')
  await expect(sessionTablist).toBeVisible()
  await expect(sessionTablist).toHaveAttribute('aria-label', /\S+/)

  const newTerminalBtn = terminalView.getByTestId('terminal-new')
  await expect(newTerminalBtn).toBeVisible()
  const bottomTerminalTabText = (await page.getByTestId('bottom-tab-terminal').textContent())?.trim()
  const newTerminalLabel = await newTerminalBtn.getAttribute('aria-label')
  expect(newTerminalLabel).toBeTruthy()
  expect(newTerminalLabel).not.toBe(bottomTerminalTabText)

  // Open two additional sessions (total 3).
  await expect(terminalView.getByTestId('terminal-tab-1')).toBeVisible()
  await newTerminalBtn.click()
  await expect(terminalView.getByTestId('terminal-tab-2')).toBeVisible()
  await newTerminalBtn.click()
  await expect(terminalView.getByTestId('terminal-tab-3')).toBeVisible()

  const tab1 = terminalView.getByTestId('terminal-tab-1').getByRole('tab')
  const tab2 = terminalView.getByTestId('terminal-tab-2').getByRole('tab')
  const tab3 = terminalView.getByTestId('terminal-tab-3').getByRole('tab')

  // No nested buttons inside role="tab" and valid aria-controls <-> role="tabpanel" linkage.
  for (const tab of [tab1, tab2, tab3]) {
    await expect(tab.locator('button')).toHaveCount(0)
    const tabId = await tab.getAttribute('id')
    const controlsId = await tab.getAttribute('aria-controls')
    expect(tabId).toBeTruthy()
    expect(controlsId).toBeTruthy()
    const panel = terminalView.locator(`#${controlsId}`)
    await expect(panel).toHaveAttribute('role', 'tabpanel')
    await expect(panel).toHaveAttribute('aria-labelledby', tabId!)
  }

  // Session 3 is active initially.
  await expect(tab3).toHaveAttribute('aria-selected', 'true')
  await expect(tab3).toHaveAttribute('tabindex', '0')
  await expect(tab1).toHaveAttribute('aria-selected', 'false')
  await expect(tab1).toHaveAttribute('tabindex', '-1')
  await expect(tab2).toHaveAttribute('aria-selected', 'false')
  await expect(tab2).toHaveAttribute('tabindex', '-1')

  // ArrowRight wraps from tab 3 -> tab 1 and keeps focus on tab 1 across animation frames.
  await tab3.focus()
  await page.keyboard.press('ArrowRight')
  await expect(tab1).toHaveAttribute('aria-selected', 'true')
  await expect(tab1).toHaveAttribute('tabindex', '0')
  await expect(tab1).toBeFocused()
  await page.waitForTimeout(100)
  await expect(tab1).toBeFocused()

  // End jumps to tab 3; ArrowLeft moves to tab 2; Home jumps to tab 1.
  await page.keyboard.press('End')
  await expect(tab3).toHaveAttribute('aria-selected', 'true')
  await expect(tab3).toBeFocused()

  await page.keyboard.press('ArrowLeft')
  await expect(tab2).toHaveAttribute('aria-selected', 'true')
  await expect(tab2).toBeFocused()

  if (process.env.WAE_TERMINAL_A11Y_SCREENSHOT) {
    await page.screenshot({ path: process.env.WAE_TERMINAL_A11Y_SCREENSHOT })
  }

  await page.keyboard.press('Home')
  await expect(tab1).toHaveAttribute('aria-selected', 'true')
  await expect(tab1).toBeFocused()

  // Keyboard closing tab 1 via its sibling close button hands focus to remaining tab 2.
  const close1 = terminalView.getByTestId('terminal-close-1')
  await close1.focus()
  await page.keyboard.press('Enter')
  await expect(terminalView.getByTestId('terminal-tab-1')).toHaveCount(0)
  await expect(tab2).toHaveAttribute('aria-selected', 'true')
  await expect(tab2).toBeFocused()
  await page.waitForTimeout(100)
  await expect(tab2).toBeFocused()

  // Closing remaining tabs via keyboard moves focus to terminal-new when empty.
  const close2 = terminalView.getByTestId('terminal-close-2')
  await close2.focus()
  await page.keyboard.press('Enter')
  await expect(tab3).toBeFocused()

  const close3 = terminalView.getByTestId('terminal-close-3')
  await close3.focus()
  await page.keyboard.press('Enter')
  await expect(terminalView.locator('[role="tab"]')).toHaveCount(0)
  await expect(newTerminalBtn).toBeFocused()
})

