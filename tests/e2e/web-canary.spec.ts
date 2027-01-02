import { expect, test, type Page } from './support/browser-acceptance'
import ExcelJS from 'exceljs'
import { selfValidateMockPayloads, validateMockResponses } from './support/mock-payloads'

declare global {
  interface Window {
    __WAE_TOUCH_TEST_WORKBOOK__: () => void
    __WAE_WORKBOOK_READ_COUNT__: () => number
    __WAE_SAVED_WORKBOOK_BYTES__: () => number[]
  }
}

async function createExcelFixtureBytes(): Promise<number[]> {
  const workbook = new ExcelJS.Workbook()
  const worksheet = workbook.addWorksheet('Tooltip test')
  worksheet.getCell('A1').value = 'Border tooltip'
  return Array.from(new Uint8Array(await workbook.xlsx.writeBuffer()))
}

const excelFixtureBytesPromise = createExcelFixtureBytes()

async function installDesktopMock(
  page: Page,
  excelFixtureBytes: number[],
): Promise<void> {
  await page.addInitScript((fixtureBytes) => {
    const callbacks = new Map<number, (payload: unknown) => void>()
    let callbackId = 0
    let workbookModifiedAt = 1_788_825_600_000
    let workbookReadCount = 0
    let confirmCount = 0
    let savedWorkbookBytes: number[] = []
    let startupDrained = false
    let saveAttempts = 0
    let completedTextWrites = 0
    const invokedCommands: string[] = []
    const invokedMenuActions: string[] = []
    // D1: commands not whitelisted by this mock are recorded so tests can
    // fail when the app starts calling a command nobody stubbed (instead of
    // silently getting {success:true}).
    const unknownCommands: string[] = []
    // D2: record every mock response for runtime contract validation.
    const mockResponses: Array<{ command: string; result: unknown }> = []
    const providers = [{
      id: 'ollama',
      name: 'Ollama',
      api: 'http://127.0.0.1:11434/v1',
      npm: '',
      env: [],
      protocol: 'openaiCompatible',
      models: [],
      isCustom: false,
      isLocal: true,
    }]
    const handleInvoke = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
      invokedCommands.push(command)
      if (command === 'app_menu_perform' && typeof args?.action === 'string') {
        invokedMenuActions.push(args.action)
      }
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'app_i18n_set_language'
        || command === 'app_theme_set'
        || command === 'app_startup_healthy'
        || command === 'graphics_mark_renderer_ready'
        || command === 'app_dialog_alert'
        || command === 'documents_set_current_file'
        || command === 'documents_set_open_files') {
        return { success: true }
      }
      if (command === 'app_dialog_confirm') {
        confirmCount += 1
        return true
      }
      if (command === 'agents_conversations_list') return []
      if (command === 'agents_conversations_import_codex') {
        return {
          discovered: 0, imported: 0, updated: 0, skipped: 0,
          failed: 0, messages: 0, failures: [],
        }
      }
      if (command === 'app_take_recovery_notices') return []
      if (command === 'app_menu_perform') return { success: true }
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_list' || command === 'files_search') return []
      if (command === 'files_get_recent') {
        if (new URL(window.location.href).searchParams.get('session') === 'text') {
          return [{ path: '/mock/first.txt', grantId: 'first-grant', name: 'first.txt', openedAt: 1_788_825_600_000 }]
        }
        return []
      }
      if (command === 'files_session_load') {
        if (new URL(window.location.href).searchParams.get('session') === 'excel') {
          return {
            mainDirectory: null,
            currentDirectory: null,
            recentDirectories: [],
            openFiles: [{ path: '/mock/tooltip.xlsx', grantId: 'excel-grant' }],
            activeFile: '/mock/tooltip.xlsx',
          }
        }
        if (new URL(window.location.href).searchParams.get('session') === 'text') {
          return {
            mainDirectory: { path: '/mock/workspace', grantId: 'workspace-main-grant' },
            currentDirectory: { path: '/mock/workspace', grantId: 'workspace-current-grant' },
            recentDirectories: [
              { path: '/mock/workspace', grantId: 'workspace-recent-grant' },
            ],
            openFiles: [
              { path: '/mock/first.txt', grantId: 'first-grant' },
              { path: '/mock/notes.txt', grantId: 'notes-grant' },
            ],
            activeFile: '/mock/notes.txt',
          }
        }
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [],
          activeFile: null,
        }
      }
      if (command === 'files_session_save') return null
      if (command === 'agents_list') return []
      if (command === 'providers_list') return providers
      if (command === 'providers_get') return providers.find((provider) => provider.id === args?.providerId) ?? null
      if (command === 'providers_auth_status') return {}
      if (command === 'documents_list_fonts') return []
      if (command === 'app_take_startup_files') {
        if (!startupDrained && new URL(window.location.href).searchParams.get('startup') === 'text') {
          startupDrained = true
          return [{ path: '/mock/notes.txt', grantId: 'notes-grant' }]
        }
        return []
      }
      if (command === 'files_open') {
        if (mockResponses.some(({ command }) => command === 'documents_save_text')) {
          Object.assign(window, { __WAE_TEXT_SAVE_SETTLED__: true })
        }
        return { path: '/mock/notes.txt', grantId: 'notes-grant', recent: [] }
      }
      if (command === 'files_stat') {
        return {
          exists: true,
          size: fixtureBytes.length,
          modifiedAt: workbookModifiedAt,
          createdAt: 1_788_825_600_000,
          extension: 'xlsx',
        }
      }
      if (command === 'documents_read_file' || command === 'documents_prepare_spreadsheet') {
        if (new URL(window.location.href).searchParams.get('session') === 'excel') {
          workbookReadCount++
          return Uint8Array.from(fixtureBytes)
        }
        return new TextEncoder().encode('typed desktop bridge\n')
      }
      if (command === 'documents_save_binary' && args instanceof Uint8Array) {
        savedWorkbookBytes = Array.from(args)
        return null
      }
      if (command === 'documents_save_text') {
        saveAttempts += 1
        if (saveAttempts === 1 && new URL(window.location.href).searchParams.get('saveFailure') === 'once') {
          throw { code: 'io-error', message: 'Simulated disk write failure' }
        }
        // Record the exact save payload (target path + content + encoding) so the
        // test can verify what the editor actually wrote, not just that it saved.
        (window as unknown as Record<string, unknown>).__WAE_SAVE_TEXT_CALL__ = args
        if (new URL(window.location.href).searchParams.has('holdTextSave')) {
          await new Promise<void>((resolve) => {
            Object.assign(window, { __WAE_RELEASE_TEXT_SAVE__: resolve })
          })
        }
        Object.assign(window, { __WAE_COMPLETED_TEXT_WRITES__: ++completedTextWrites })
        if (new URL(window.location.href).searchParams.get('historyWarning') === 'once' && saveAttempts === 1) {
          return {
            success: true,
            historyWarning: 'Local version history could not be saved: Permission denied',
          }
        }
        return { success: true }
      }
      unknownCommands.push(command)
      return { success: true }
    }
    const invoke = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
      const result = await handleInvoke(command, args)
      mockResponses.push({ command, result })
      return result
    }
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback(callback: (payload: unknown) => void) {
          callbackId += 1
          callbacks.set(callbackId, callback)
          return callbackId
        },
        unregisterCallback(id: number) {
          callbacks.delete(id)
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener() {},
      },
      __WAE_TOUCH_TEST_WORKBOOK__: () => { workbookModifiedAt++ },
      __WAE_WORKBOOK_READ_COUNT__: () => workbookReadCount,
      __WAE_CONFIRM_COUNT__: () => confirmCount,
      __WAE_SAVED_WORKBOOK_BYTES__: () => savedWorkbookBytes,
      __WAE_TEST_COMMANDS__: invokedCommands,
      __WAE_TEST_MENU_ACTIONS__: invokedMenuActions,
      __WAE_UNKNOWN_COMMANDS__: unknownCommands,
      __WAE_MOCK_RESPONSES__: mockResponses,
    })
  }, excelFixtureBytes)
}

test.beforeEach(async ({ page }) => {
  await installDesktopMock(page, await excelFixtureBytesPromise)
})

// D1: no test may leave the app calling commands this mock never whitelisted.
// D2: mock responses are validated at runtime against the contract mirrors of
// the generated TS interfaces.
test.afterEach(async ({ page }) => {
  selfValidateMockPayloads()
  const [unknown, responses] = await page.evaluate(() => [
    (window as unknown as { __WAE_UNKNOWN_COMMANDS__?: string[] }).__WAE_UNKNOWN_COMMANDS__ ?? [],
    (window as unknown as {
      __WAE_MOCK_RESPONSES__?: Array<{ command: string; result: unknown }>
    }).__WAE_MOCK_RESPONSES__ ?? [],
  ])
  expect(unknown, `unmocked invoke commands: ${unknown.join(', ')}`).toEqual([])
  const contractErrors = validateMockResponses(responses)
  expect(contractErrors, `mock payload contract violations:\n${contractErrors.join('\n')}`).toEqual([])
})

test('starts with the typed desktop bridge and renders the workspace', async ({ page }) => {
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  await page.goto('/')

  await expect(page).toHaveTitle('Office Agentic')
  await expect(page.getByTestId('file-manager-home-button')).toBeVisible()
  await expect(page.getByTestId('theme-toggle')).toBeVisible()
  await expect(page.getByTestId('agent-new')).toBeVisible()
  await expect.poll(() => page.evaluate(() => (
    (window as unknown as { __WAE_TEST_COMMANDS__: string[] }).__WAE_TEST_COMMANDS__
      .includes('app_startup_healthy')
  ))).toBe(true)
  expect(pageErrors).toEqual([])
})

test('streamed chat follows the bottom without stealing a reader’s place or draft', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('agent-new')).toBeVisible()
  // Seed only this synthetic desktop fixture; the store, rendering, focus and scrolling are real.
  const moduleUrl = await page.evaluate(() => performance.getEntriesByType('resource')
    .map((entry) => entry.name).find((url) => new URL(url).pathname.endsWith('/stores/agent.store.ts')))
  if (!moduleUrl) throw new Error('The production agent store did not load')
  await page.evaluate(async (url) => {
    const { useAgentStore }: typeof import('../../src/stores/agent.store') = await import(url)
    const state = useAgentStore.getState()
    state.setAgents([{ id: 'scroll-fixture', name: 'Fixture', role: '', systemPrompt: '',
      providerId: 'ollama', model: 'fixture', color: '#234abc', enabled: true }])
    state.setActiveAgentId('scroll-fixture')
    for (let index = 0; index < 60; index++) {
      state.addMessage('scroll-fixture', { id: String(index), role: 'user', content: 'Synthetic history ' + index })
    }
  }, moduleUrl)
  const viewport = page.getByTestId('agent-transcript').locator('[data-radix-scroll-area-viewport]')
  const gap = () => viewport.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)
  await expect.poll(() => viewport.evaluate((el) => el.scrollHeight / el.clientHeight)).toBeGreaterThan(2)
  await expect.poll(gap).toBeLessThanOrEqual(1)
  const composer = page.getByTestId('agent-message-input')
  await composer.fill('draft kept while reading')
  await viewport.hover()
  await page.mouse.wheel(0, -1200)
  await expect.poll(gap).toBeGreaterThan(100)
  // Wait for smooth-wheel deceleration to settle before capturing the reader's scroll position.
  await expect.poll(async () => viewport.evaluate(async (el) => {
    const a = el.scrollTop
    await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))
    return el.scrollTop === a
  })).toBe(true)
  await composer.focus()
  const before = await viewport.evaluate((el) => el.scrollTop)
  const append = (suffix: string) => page.evaluate(async ({ url, suffix }) => {
    const { useAgentStore }: typeof import('../../src/stores/agent.store') = await import(url)
    useAgentStore.getState().appendAssistantStream('scroll-fixture', 'stream', 'test-run', suffix)
  }, { url: moduleUrl, suffix })
  await append('first synthetic answer')
  await expect(viewport.getByText('first synthetic answer')).toBeAttached()
  await viewport.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  expect(await viewport.evaluate((el) => el.scrollTop)).toBeCloseTo(before, 0)
  await expect(composer).toBeFocused()
  await expect(composer).toHaveValue('draft kept while reading')
  // The next token can render before the browser dispatches the scroll event.
  const gapBeforeToken = await viewport.evaluate(async (el, url) => {
    const { useAgentStore }: typeof import('../../src/stores/agent.store') = await import(url)
    el.scrollTop = el.scrollHeight
    const remaining = el.scrollHeight - el.clientHeight - el.scrollTop
    useAgentStore.getState().appendAssistantStream(
      'scroll-fixture', 'stream', 'test-run', ' ' + 'second synthetic answer '.repeat(40),
    )
    return remaining
  }, moduleUrl)
  expect(gapBeforeToken).toBeLessThanOrEqual(1)
  await expect(viewport.getByText(/second synthetic answer/).first()).toBeAttached()
  await expect.poll(gap).toBeLessThanOrEqual(1)
})

test('switches language and theme without loading an editor eagerly', async ({ page }) => {
  const editorChunks: string[] = []
  page.on('response', (response) => {
    if (/WordEditor|ExcelEditor|PresentationViewer|PdfViewer|CodeEditor/.test(response.url())) {
      editorChunks.push(response.url())
    }
  })
  await page.goto('/')

  await page.getByTestId('language-menu-trigger').click()
  await page.getByTestId('language-option-en').click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')

  const before = await page.locator('html').getAttribute('class')
  await page.getByTestId('theme-toggle').click()
  await expect.poll(async () => page.locator('html').getAttribute('class')).not.toBe(before)
  expect(editorChunks).toEqual([])
})

test('opens every application menu in every supported language', async ({ page }) => {
  const menuLabels = {
    'zh-CN': ['文件', '编辑', '查看', 'Agent', '帮助'],
    en: ['File', 'Edit', 'View', 'Agent', 'Help'],
    ja: ['ファイル', '編集', '表示', 'Agent', 'ヘルプ'],
    es: ['Archivo', 'Edición', 'Ver', 'Agent', 'Ayuda'],
    pt: ['Arquivo', 'Editar', 'Visualizar', 'Agent', 'Ajuda'],
    de: ['Datei', 'Bearbeiten', 'Ansicht', 'Agent', 'Hilfe'],
    fr: ['Fichier', 'Édition', 'Affichage', 'Agent', 'Aide'],
    ru: ['Файл', 'Правка', 'Вид', 'Agent', 'Справка'],
    ar: ['ملف', 'تحرير', 'عرض', 'Agent', 'مساعدة'],
  } as const
  const menuTops = ['file', 'edit', 'view', 'agent', 'help'] as const

  const browserErrors: string[] = []
  page.on('console', (entry) => { if (entry.type() === 'error') browserErrors.push(entry.text()) })
  page.on('pageerror', (error) => browserErrors.push(error.message))
  page.on('requestfailed', (request) => browserErrors.push(request.method() + ' ' + new URL(request.url()).pathname))
  await page.goto('/')

  for (const [language, expectedLabels] of Object.entries(menuLabels)) {
    await test.step(language, async () => {
      await page.getByTestId('language-menu-trigger').click()
      await page.getByTestId(`language-option-${language}`).click()
      await expect(page.locator('html')).toHaveAttribute('lang', language)
      await expect(page.locator('html')).toHaveAttribute('dir', language === 'ar' ? 'rtl' : 'ltr')

      for (const [index, top] of menuTops.entries()) {
        const trigger = page.getByTestId(`app-menu-${top}`)
        const content = page.getByTestId(`app-menu-content-${top}`)
        await expect(trigger).toHaveText(expectedLabels[index])
        await trigger.click()
        await expect(content).toBeVisible()
        await trigger.click()
        await expect(content).toBeHidden()
      }

      const fileTrigger = page.getByTestId('app-menu-file')
      const editTrigger = page.getByTestId('app-menu-edit')
      await fileTrigger.click()
      await expect(page.getByTestId('app-menu-content-file')).toBeVisible()
      await editTrigger.click()
      await expect(page.getByTestId('app-menu-content-file')).toBeHidden()
      await expect(page.getByTestId('app-menu-content-edit')).toBeVisible()
      await editTrigger.click()
      await expect(page.getByTestId('app-menu-content-edit')).toBeHidden()
    })
  }
  expect(browserErrors).toEqual([])
})

test('dispatches every visible application menu action', async ({ page }) => {
  const isProdServer = process.env.WAE_E2E_PROD_SERVER === '1'
  const viewActions = isProdServer
    ? [
      'reload',
      'force-reload',
      'reset-zoom',
      'zoom-in',
      'zoom-out',
      'toggle-fullscreen',
    ]
    : [
      'reload',
      'force-reload',
      'toggle-dev-tools',
      'reset-zoom',
      'zoom-in',
      'zoom-out',
      'toggle-fullscreen',
    ]
  const menuActions = {
    file: ['open-file', 'open-folder', 'save', 'print', 'quit'],
    edit: ['undo', 'redo', 'cut', 'copy', 'paste', 'select-all'],
    view: viewActions,
    agent: ['new-agent'],
    help: ['show-about'],
  } as const

  await page.goto('/')

  if (isProdServer) {
    await page.getByTestId('app-menu-view').click()
    await expect(page.getByTestId('app-menu-action-toggle-dev-tools')).toHaveCount(0)
    await page.getByTestId('app-menu-view').click()
  }

  for (const [top, actions] of Object.entries(menuActions)) {
    for (const action of actions) {
      await page.getByTestId(`app-menu-${top}`).click()
      await page.getByTestId(`app-menu-action-${action}`).click()
      await expect.poll(() => page.evaluate((expectedAction) => (
        (window as unknown as { __WAE_TEST_MENU_ACTIONS__: string[] })
          .__WAE_TEST_MENU_ACTIONS__.includes(expectedAction)
      ), action)).toBe(true)
    }
  }
})

test('opens, edits, and saves a granted text startup file through typed commands', async ({ page }) => {
  await page.goto('/?startup=text')

  const editor = page.getByTestId('text-editor-input')
  await expect(editor).toBeVisible()
  await expect(editor).toHaveValue('typed desktop bridge\n')
  await editor.fill('changed through Tauri')
  const print = page.locator('pre.notepad-print-document')
  await expect(print).toHaveCount(0)
  await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')))
  await expect(print).toHaveText('changed through Tauri')
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
  await expect(print).toHaveCount(0)
  await editor.press(process.platform === 'darwin' ? 'Meta+s' : 'Control+s')

  await expect.poll(() => page.evaluate(() => (
    (window as unknown as { __WAE_TEST_COMMANDS__: string[] }).__WAE_TEST_COMMANDS__
      .includes('documents_save_text')
  ))).toBe(true)

  // Verify the save actually targeted the granted file and wrote the edited
  // content (not merely that a save command fired somewhere).
  const saveCall = await page.evaluate(() => (
    window as unknown as Record<string, unknown>
  ).__WAE_SAVE_TEXT_CALL__) as { path: string; text: string; encoding: string }
  expect(saveCall.path).toBe('/mock/notes.txt')
  expect(saveCall.text).toBe('changed through Tauri')
  expect(typeof saveCall.encoding).toBe('string')
  expect(saveCall.encoding.length).toBeGreaterThan(0)
})

test('surfaces a non-blocking history warning notice when snapshot fails while marking the document saved', async ({ page }) => {
  await page.goto('/?startup=text&historyWarning=once')

  const editor = page.getByTestId('text-editor-input')
  const dirty = page.getByTestId('shell-document-tab-bar').locator('button[title^="Unsaved"]')
  const warning = page.getByTestId('save-history-warning')
  const shortcut = process.platform === 'darwin' ? 'Meta+s' : 'Control+s'

  await expect(editor).toBeVisible()
  await editor.fill('saved despite read-only history store')
  await expect(dirty).toHaveCount(1)

  await editor.press(shortcut)
  await expect(dirty).toHaveCount(0)
  await expect(warning).toBeVisible()
  await expect(warning).toContainText('Local version history could not be saved: Permission denied')

  // Dismissing the notice does not disturb the saved editor state.
  await warning.locator('button').click()
  await expect(warning).toHaveCount(0)
  await expect(editor).toHaveValue('saved despite read-only history store')
  await expect(dirty).toHaveCount(0)
})

test('Save all preserves typing during the write and clears the tab only after a matching save', async ({ page }) => {
  await page.goto('/?startup=text&holdTextSave')
  const editor = page.getByTestId('text-editor-input')
  const dirty = page.getByTestId('shell-document-tab-bar').locator('button[title^="Unsaved"]')
  const shortcut = process.platform === 'darwin' ? 'Meta+Alt+s' : 'Control+Alt+s'
  const releaseWrite = async (expected: number) => {
    await page.evaluate(() => Reflect.get(window, '__WAE_RELEASE_TEXT_SAVE__')())
    await expect.poll(() => page.evaluate(() => Reflect.get(window, '__WAE_COMPLETED_TEXT_WRITES__'))).toBe(expected)
    // Let the host response and the component commit land before interacting again.
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  }
  await editor.fill('first visible snapshot')
  await editor.press(shortcut)
  await expect.poll(() => page.evaluate(() => Reflect.get(window, '__WAE_SAVE_TEXT_CALL__')?.text)).toBe('first visible snapshot')
  await editor.fill('newer typing must still be dirty')
  await releaseWrite(1)
  await expect(editor).toHaveValue('newer typing must still be dirty')
  await expect(dirty).toHaveCount(1)
  await editor.press(shortcut)
  await expect.poll(() => page.evaluate(() => Reflect.get(window, '__WAE_SAVE_TEXT_CALL__')?.text)).toBe('newer typing must still be dirty')
  await releaseWrite(2)
  await expect(dirty).toHaveCount(0)
})

test('keyboard save reports a disk failure and retries the same dirty draft', async ({ page }) => {
  await page.goto('/?startup=text&saveFailure=once')
  const editor = page.getByTestId('text-editor-input')
  const save = process.platform === 'darwin' ? 'Meta+s' : 'Control+s'
  await editor.fill('preserve this draft')
  await editor.press(save)
  const issue = page.getByRole('alert').filter({ hasText: 'Simulated disk write failure' })
  await expect(issue).toBeVisible()
  await expect(editor).toHaveValue('preserve this draft')
  expect(await page.evaluate(() => Reflect.has(window, '__WAE_SAVE_TEXT_CALL__'))).toBe(false)
  await editor.press(save)
  await expect(issue).toBeHidden()
  await expect.poll(() => page.evaluate(() => {
    const call = Reflect.get(window, '__WAE_SAVE_TEXT_CALL__')
    return call?.text
  })).toBe('preserve this draft')
})

test('does not rename or delete a recent file still open in a background tab', async ({ page }) => {
  await page.goto('/?session=text')
  const tabs = page.getByTestId('shell-document-tab-bar')
  await expect(tabs.getByRole('tab').filter({ hasText: 'notes.txt' })).toHaveAttribute('aria-selected', 'true')
  await page.getByRole('tab', { name: 'Recent', exact: true }).click()
  const recent = page.getByRole('option').filter({ hasText: 'first.txt' })
  for (const operation of ['rename', 'delete']) {
    await recent.click({ button: 'right' })
    await page.getByTestId(`recent-menu-${operation}`).click()
    const notice = page.getByRole('dialog')
    await expect(notice).toContainText('currently open in the editor')
    await page.keyboard.press('Escape')
    await expect(notice).toBeHidden()
  }
  await expect(tabs.getByRole('tab').filter({ hasText: 'first.txt' })).toHaveCount(1)
})

test('protects an unsaved draft when switching to another document tab', async ({ page }) => {
  await page.goto('/?session=text')
  const editor = page.getByTestId('text-editor-input')
  const target = page.getByTestId('shell-document-tab-bar').getByRole('tab').filter({ hasText: 'first.txt' })
  await expect(editor).toHaveValue('typed desktop bridge\n')
  await editor.fill('original unsaved notes')
  await target.click()
  const prompt = page.getByRole('dialog')
  await expect(prompt).toContainText('notes.txt')
  await page.keyboard.press('Escape')
  await expect(prompt).toBeHidden()
  await expect(editor).toHaveValue('original unsaved notes')
  await expect(target).toHaveAttribute('aria-selected', 'false')

  await target.click()
  await expect(prompt).toBeVisible()
  await page.keyboard.press('s')
  await expect(prompt).toBeHidden()
  await expect(target).toHaveAttribute('aria-selected', 'true')
  await expect(editor).toHaveValue('typed desktop bridge\n')
  const saveCall = await page.evaluate(() => Reflect.get(window, '__WAE_SAVE_TEXT_CALL__'))
  expect(saveCall).toMatchObject({ path: '/mock/notes.txt', text: 'original unsaved notes' })
})

test('keeps a dirty tab open if its close-save fails and closes after a successful retry', async ({ page }) => {
  await page.goto('/?session=text&saveFailure=once')
  const editor = page.getByTestId('text-editor-input')
  await expect(editor).toHaveValue('typed desktop bridge\n')
  await editor.fill('draft that must survive a failed save')
  await editor.press(process.platform === 'darwin' ? 'Meta+w' : 'Control+w')
  const prompt = page.getByRole('dialog')
  await expect(prompt).toBeVisible()
  await page.keyboard.press('s')
  await expect(prompt.getByRole('alert')).toBeVisible()
  await expect(editor).toHaveValue('draft that must survive a failed save')
  await expect(page.getByTestId('shell-document-tab-bar')).toContainText('notes.txt')

  await page.keyboard.press('s')
  await expect(prompt).toBeHidden()
  await expect(page.getByTestId('shell-document-tab-bar')).not.toContainText('notes.txt')
  const saveCall = await page.evaluate(() => Reflect.get(window, '__WAE_SAVE_TEXT_CALL__'))
  expect(saveCall).toMatchObject({ path: '/mock/notes.txt', text: 'draft that must survive a failed save' })
})

test('keeps newer Notepad edits dirty when a previous save finishes', async ({ page }) => {
  await page.goto('/?startup=text&holdTextSave')
  const editor = page.getByTestId('text-editor-input')
  const tabBar = page.getByTestId('shell-document-tab-bar')
  await expect(editor).toHaveValue('typed desktop bridge\n')
  await editor.fill('First draft')
  await editor.press(process.platform === 'darwin' ? 'Meta+s' : 'Control+s')
  await expect.poll(() => page.evaluate(() =>
    '__WAE_RELEASE_TEXT_SAVE__' in window)).toBe(true)
  await editor.fill('New unsaved draft')
  await page.evaluate(() => {
    const windowWithSave = window as Window & { __WAE_RELEASE_TEXT_SAVE__?: () => void }
    windowWithSave.__WAE_RELEASE_TEXT_SAVE__?.()
  })
  // Wait for the application to process the successful write and continue.
  await expect.poll(() => page.evaluate(() =>
    Reflect.get(window, '__WAE_TEXT_SAVE_SETTLED__'))).toBe(true)
  await expect(editor).toHaveValue('New unsaved draft')
  await expect(tabBar.locator('button[title^="Unsaved"]')).toHaveCount(1)
})

test('restores persisted folders and all document tabs through granted session paths', async ({ page }) => {
  await page.goto('/?session=text')

  const tabBar = page.getByTestId('shell-document-tab-bar')
  await expect(tabBar).toContainText('first.txt')
  await expect(tabBar).toContainText('notes.txt')
  await expect(page.getByTestId('text-editor-input')).toHaveValue('typed desktop bridge\n')
  await expect(page.getByRole('button', { name: '/mock/workspace', exact: true })).toBeVisible()
  // Initial hydration must not immediately write back to disk before any user mutation.
  const commandsAfterHydration = await page.evaluate(() => (
    (window as unknown as { __WAE_TEST_COMMANDS__: string[] }).__WAE_TEST_COMMANDS__.slice()
  ))
  expect(commandsAfterHydration).not.toContain('files_session_save')

  // Switching tabs after hydration mutates the session and triggers persistence.
  await tabBar.getByText('first.txt').click()
  await expect.poll(() => page.evaluate(() => (
    (window as unknown as { __WAE_TEST_COMMANDS__: string[] }).__WAE_TEST_COMMANDS__
      .includes('files_session_save')
  ))).toBe(true)
})

test('shows one tooltip and usable color/style controls for the Excel border combo', async ({ page }, testInfo) => {
  await page.goto('/?session=excel')
  await page.getByTestId('language-menu-trigger').click()
  await page.getByTestId('language-option-zh-CN').click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveClass(/dark/)
  await page.getByRole('button', { name: /^(更多|More)$/ }).click()

  const borderButton = page.locator(
    '.fortune-toolbar-combo-button[data-excel-shortcut-chord="Ctrl+Shift+&"]',
  )
  const borderCombo = borderButton.locator('..')
  const sharedTooltip = borderCombo.locator(':scope > .fortune-tooltip')

  await expect(borderCombo).toHaveCount(1)
  await expect(sharedTooltip).toHaveText('边框 (Ctrl+Shift+&)')
  await expect(borderCombo.locator(':scope > .fortune-toolbar-combo-button > .fortune-tooltip')).toHaveCount(0)
  await expect(borderCombo.locator(':scope > .fortune-toolbar-combo-arrow > .fortune-tooltip')).toHaveCount(0)

  await borderCombo.hover()
  await expect(sharedTooltip).toBeVisible()
  await borderCombo.locator('.fortune-toolbar-combo-arrow').click()

  const borderPopup = borderCombo.locator('..').locator(':scope > .fortune-toolbar-combo-popup')
  const borderRows = borderPopup.locator('.fortune-border-select-option')
  const colorRow = borderRows.nth(0)
  const styleRow = borderRows.nth(1)
  const diagonalRow = borderPopup
    .locator('.fortune-toolbar-select-option')
    .filter({ hasText: '边框斜线' })
  const colorSubmenu = colorRow.locator(':scope > .fortune-border-select-menu')
  const styleSubmenu = styleRow.locator(':scope > .fortune-border-select-menu')

  await expect(borderPopup).toBeVisible()
  await expect(borderRows).toHaveCount(2)
  await expect(colorRow.locator(':scope > .fortune-border-color-preview')).toHaveCSS('width', '32px')
  await expect(styleRow.locator(':scope > .fortune-border-style-preview')).toHaveCSS('width', '32px')

  await colorRow.locator(':scope > .fortune-toolbar-menu-line').click()
  await expect(colorSubmenu).toBeVisible()
  await expect(colorSubmenu).toHaveAttribute('data-excel-popup-boundary', 'true')
  const colorRowBox = await colorRow.boundingBox()
  const colorSubmenuBox = await colorSubmenu.boundingBox()
  expect(colorRowBox).not.toBeNull()
  expect(colorSubmenuBox).not.toBeNull()
  expect(colorSubmenuBox!.x + colorSubmenuBox!.width).toBeLessThanOrEqual(colorRowBox!.x + 1)

  const colorDisplayAfterDiagonalHover = await diagonalRow.evaluate((row) => {
    row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    const popup = row.closest('.fortune-toolbar-combo-popup')
    const submenu = popup?.querySelector<HTMLElement>(
      '.fortune-border-select-option > .fortune-border-select-menu',
    )
    return submenu ? getComputedStyle(submenu).display : null
  })
  expect(colorDisplayAfterDiagonalHover).toBe('none')
  await colorRow.locator(':scope > .fortune-toolbar-menu-line').click()
  await expect(colorSubmenu).toBeVisible()

  const colorHexInput = colorSubmenu.getByLabel('Hex 颜色代码')
  const colorHexInputBox = await colorHexInput.boundingBox()
  expect(colorHexInputBox).not.toBeNull()
  await page.mouse.move(
    colorRowBox!.x + colorRowBox!.width / 2,
    colorRowBox!.y + colorRowBox!.height / 2,
  )
  await page.mouse.move(
    colorHexInputBox!.x + colorHexInputBox!.width / 2,
    colorHexInputBox!.y + colorHexInputBox!.height / 2,
    { steps: 12 },
  )
  // No fixed sleep: expect() auto-retries, and a delayed hover-close would
  // fail the following click instead of producing a timing-based flake (C1).
  await expect(colorSubmenu).toBeVisible()
  await colorHexInput.click()
  await colorHexInput.fill('#336699')
  await expect(colorHexInput).toHaveValue('#336699')
  // The hex value must be committed into the picker's selected-color state
  // (data-selected-color), not merely echoed back into the input field.
  await expect(colorSubmenu.locator('.excel-circular-color-picker'))
    .toHaveAttribute('data-selected-color', '#336699')
  await expect(colorSubmenu).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('excel-border-color-submenu.png') })

  await styleRow.locator(':scope > .fortune-toolbar-menu-line').click()
  await expect(styleSubmenu).toBeVisible()
  await expect(colorSubmenu).toBeHidden()
  await expect(styleSubmenu).toHaveAttribute('data-excel-popup-boundary', 'true')
  const styleRowBox = await styleRow.boundingBox()
  const styleSubmenuBox = await styleSubmenu.boundingBox()
  expect(styleRowBox).not.toBeNull()
  expect(styleSubmenuBox).not.toBeNull()
  expect(styleSubmenuBox!.x + styleSubmenuBox!.width).toBeLessThanOrEqual(styleRowBox!.x + 1)

  const styleOptionTops = await styleSubmenu
    .locator('.fortune-border-style-picker-menu')
    .evaluateAll((options) => options.map((option) => option.getBoundingClientRect().top))
  const styleOptionSteps = styleOptionTops
    .slice(1)
    .map((top, index) => top - styleOptionTops[index])
  expect(Math.min(...styleOptionSteps)).toBeGreaterThanOrEqual(28)

  // Select the border style by its line semantics (the "Dashed" option renders
  // its sample SVG with stroke-dasharray="5,5"), not by its menu position.
  const styleChoice = styleSubmenu.locator(
    '.fortune-border-style-picker-menu:has(svg path[stroke-dasharray="5,5"])',
  )
  const styleChoiceBox = await styleChoice.boundingBox()
  expect(styleChoiceBox).not.toBeNull()
  await page.mouse.move(
    styleRowBox!.x + styleRowBox!.width / 2,
    styleRowBox!.y + styleRowBox!.height / 2,
  )
  await page.mouse.move(
    styleChoiceBox!.x + styleChoiceBox!.width / 2,
    styleChoiceBox!.y + styleChoiceBox!.height / 2,
    { steps: 12 },
  )
  // C1: auto-retry visibility instead of a bare sleep.
  await expect(styleSubmenu).toBeVisible()
  await styleChoice.click()
  await expect(styleSubmenu).toBeVisible()
  // The chosen style must be committed into the border row's style preview swatch.
  await expect(styleRow.locator(':scope > .fortune-border-style-preview path'))
    .toHaveAttribute('stroke-dasharray', '5,5')

  const styleSubmenuIsBounded = await styleSubmenu.evaluate((submenu) => {
    const shell = submenu.closest('.excel-editor-shell')
    if (!shell) return false
    const submenuRect = submenu.getBoundingClientRect()
    const shellRect = shell.getBoundingClientRect()
    return submenuRect.left >= shellRect.left
      && submenuRect.right <= shellRect.right
      && submenuRect.top >= shellRect.top
      && submenuRect.bottom <= shellRect.bottom
  })
  expect(styleSubmenuIsBounded).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('excel-border-style-submenu.png') })

  await page.mouse.move(0, 0)
  // toBeHidden() retries until the hover-out settles; no fixed sleep (C1).
  await expect(styleSubmenu).toBeHidden()
  await page.screenshot({ path: testInfo.outputPath('excel-border-controls.png') })
})

test('records custom shortcuts and rejects conflicting assignments', async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem('officeagentic-agent-language', 'zh-CN'))
  await page.goto('/')
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveClass(/dark/)
  await page.getByTestId('open-shortcut-settings-empty').click()

  const recorder = page.getByTestId('shortcut-recorder-file.new')
  await expect(recorder).toHaveValue('Ctrl+N')

  await recorder.click()
  await page.keyboard.down('Control')
  await expect(recorder).toHaveValue('Ctrl')
  await page.keyboard.press('n')
  await page.keyboard.up('Control')
  await expect(recorder).toHaveValue('Ctrl+N')

  await recorder.click()
  await page.keyboard.down('Control')
  await expect(recorder).toHaveValue('Ctrl')
  await page.keyboard.press('m')
  await page.keyboard.up('Control')
  await expect(recorder).toHaveValue('Ctrl+M')
  await expect.poll(() => page.evaluate(() => (
    JSON.parse(localStorage.getItem('office-shortcut-overrides') ?? '{}')['file.new']
  ))).toBe('Ctrl+M')

  await recorder.click()
  await page.keyboard.down('Control')
  await expect(recorder).toHaveValue('Ctrl')
  await page.keyboard.press('s')
  await page.keyboard.up('Control')

  await expect(recorder).toHaveValue('Ctrl+S')
  await expect(recorder).toHaveAttribute('aria-invalid', 'true')
  await expect(page.getByRole('alert')).toContainText('保存')
  await expect.poll(() => page.evaluate(() => (
    JSON.parse(localStorage.getItem('office-shortcut-overrides') ?? '{}')['file.new']
  ))).toBe('Ctrl+M')
  await page.screenshot({ path: testInfo.outputPath('shortcut-recorder-conflict.png') })
})

test('keeps the first XLSX paste dirty even before Fortune baseline settlement', async ({ page }) => {
  await page.addInitScript(() => {
    const timers: Window = window
    const nativeSetTimeout = timers.setTimeout.bind(timers)
    const nativeClearTimeout = timers.clearTimeout.bind(timers)
    const held = new Map<number, () => void>()
    let nextId = -1
    timers.setTimeout = (handler, delay, ...args) => {
      // Keep all workbook 500ms settle callbacks pending until the test has
      // delivered its input. Other browser and app timeouts run normally.
      if (delay === 500 && typeof handler === 'function' &&
        document.querySelector('[data-testid="excel-editor-shell"]')) {
        const id = nextId--
        held.set(id, () => handler(...args))
        return id
      }
      return nativeSetTimeout(handler, delay, ...args)
    }
    timers.clearTimeout = (id) => {
      if (id === undefined || !held.delete(id)) nativeClearTimeout(id)
    }
    Object.assign(window, {
      __WAE_HELD_EXCEL_TIMERS__: () => held.size,
      __WAE_RELEASE_EXCEL_TIMERS__: () => {
        for (const callback of held.values()) callback()
        held.clear()
      },
    })
  })
  await page.goto('/?session=excel')

  const tabBar = page.getByTestId('shell-document-tab-bar')
  const dirtyButtons = tabBar.locator('button[title^="Unsaved"]')
  const overlay = page.locator('.fortune-sheet-overlay').first()
  await expect(overlay).toBeVisible()
  await expect.poll(() => page.evaluate(() =>
    Reflect.get(window, '__WAE_HELD_EXCEL_TIMERS__')())).toBeGreaterThan(0)
  await overlay.click({ position: { x: 65, y: 35 } })
  await expect(dirtyButtons).toHaveCount(0)

  await overlay.evaluate((node) => {
    if (!(node instanceof HTMLElement)) throw new Error('Missing workbook keyboard surface')
    node.focus()
    // Fortune arms its paste handler on the platform's keyboard shortcut.
    // Dispatch the key without a native clipboard read so the fixture stays local.
    const mac = navigator.platform.includes('Mac')
    node.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'v', code: 'KeyV', ctrlKey: !mac, metaKey: mac, bubbles: true,
    }))
    const clipboard = new DataTransfer()
    clipboard.setData('text/plain', 'first unsaved spreadsheet edit')
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true }))
  })
  await expect(dirtyButtons).toHaveCount(1)
  await page.evaluate(() => Reflect.get(window, '__WAE_RELEASE_EXCEL_TIMERS__')())
  await expect(dirtyButtons).toHaveCount(1)
})

test('Control+S saves the actual XLSX after accepting an external reload', async ({ page }) => {
  await page.goto('/?session=excel')
  const overlay = page.locator('.fortune-sheet-overlay').first()
  await expect(overlay).toBeVisible()
  const reads = await page.evaluate(() => window.__WAE_WORKBOOK_READ_COUNT__())
  const confirmsBefore = await page.evaluate(() => Reflect.get(window, '__WAE_CONFIRM_COUNT__')())
  await page.evaluate(() => window.__WAE_TOUCH_TEST_WORKBOOK__())
  const save = process.platform === 'darwin' ? 'Meta+s' : 'Control+s'
  await overlay.click({ position: { x: 65, y: 35 } })
  await page.keyboard.press(save)
  await expect.poll(() => page.evaluate(() => Reflect.get(window, '__WAE_CONFIRM_COUNT__')())).toBeGreaterThan(confirmsBefore)
  await expect.poll(() => page.evaluate(() => window.__WAE_WORKBOOK_READ_COUNT__())).toBeGreaterThan(reads)
  await expect(overlay).toBeVisible()
  await overlay.click({ position: { x: 65, y: 35 } })
  await page.keyboard.press(save)
  await expect.poll(() => page.evaluate(() => window.__WAE_SAVED_WORKBOOK_BYTES__().length)).toBeGreaterThan(0)
  const bytes = await page.evaluate(() => window.__WAE_SAVED_WORKBOOK_BYTES__())
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(Uint8Array.from(bytes).buffer)
  expect(workbook.worksheets[0].getCell('A1').value).toBe('Border tooltip')
})
