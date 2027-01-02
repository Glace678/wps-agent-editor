import { expect, test, type Page } from './support/browser-acceptance'

interface MockFileSpec {
  path: string
  content: string
}

async function installTextTabsDesktopMock(
  page: Page,
  files: MockFileSpec[],
  activePath: string,
): Promise<void> {
  await page.addInitScript(({ files, activePath }) => {
    const callbacks = new Map<number, (payload: unknown) => void>()
    let callbackId = 0
    const fileMap = new Map<string, string>(files.map((f) => [f.path, f.content]))
    const openFiles = files.map((f, index) => ({
      path: f.path,
      grantId: `tab-grant-${index}`,
    }))

    const invoke = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'app_i18n_set_language'
        || command === 'app_theme_set'
        || command === 'app_startup_healthy'
        || command === 'graphics_mark_renderer_ready'
        || command === 'documents_set_current_file'
        || command === 'documents_set_open_files'
        || command === 'app_menu_perform'
        || command === 'documents_save_text') {
        return { success: true }
      }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles,
          activeFile: activePath,
        }
      }
      if (command === 'files_session_save') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_list'
        || command === 'files_search'
        || command === 'files_get_recent'
        || command === 'agents_list'
        || command === 'agents_conversations_list'
        || command === 'providers_list'
        || command === 'documents_list_fonts'
        || command === 'app_take_startup_files'
        || command === 'app_take_recovery_notices') {
        return []
      }
      if (command === 'providers_auth_status') return {}
      if (command === 'agents_conversations_import_codex') {
        return {
          discovered: 0, imported: 0, updated: 0, skipped: 0,
          failed: 0, messages: 0, failures: [],
        }
      }
      if (command === 'files_stat') {
        const target = typeof args?.path === 'string' ? args.path : activePath
        const text = fileMap.get(target) ?? ''
        return {
          exists: true,
          size: text.length,
          modifiedAt: 1_788_825_600_000,
          createdAt: 1_788_825_600_000,
          extension: 'txt',
        }
      }
      if (command === 'documents_read_file') {
        const target = typeof args?.path === 'string' ? args.path : activePath
        const text = fileMap.get(target) ?? ''
        return new TextEncoder().encode(text)
      }
      if (command === 'files_release_grant') return null
      return { success: true }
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
    })
  }, { files, activePath })
}

test('Enter and Space on focused tab close button close the tab and hand focus to an adjacent tab', async ({ page }) => {
  const files: MockFileSpec[] = [
    { path: '/mock/alpha.txt', content: 'alpha' },
    { path: '/mock/beta.txt', content: 'beta' },
    { path: '/mock/gamma.txt', content: 'gamma' },
    { path: '/mock/delta.txt', content: 'delta' },
  ]
  await installTextTabsDesktopMock(page, files, '/mock/alpha.txt')
  await page.goto('/')

  const tabBar = page.getByTestId('shell-document-tab-bar')
  await expect(tabBar.getByRole('tab')).toHaveCount(4)

  // Press Enter on beta.txt's close button -> closes beta.txt, focuses adjacent gamma.txt
  const betaClose = tabBar.getByRole('tab').filter({ hasText: 'beta.txt' }).locator('button')
  await betaClose.focus()
  await page.keyboard.press('Enter')
  await expect(tabBar.getByRole('tab')).toHaveCount(3)
  await expect(tabBar.getByRole('tab').filter({ hasText: 'beta.txt' })).toHaveCount(0)
  await expect(tabBar.getByRole('tab').filter({ hasText: 'gamma.txt' })).toBeFocused()

  // Press Space on delta.txt's close button (last tab) -> closes delta.txt, focuses previous gamma.txt
  const deltaClose = tabBar.getByRole('tab').filter({ hasText: 'delta.txt' }).locator('button')
  await deltaClose.focus()
  await page.keyboard.press('Space')
  await expect(tabBar.getByRole('tab')).toHaveCount(2)
  await expect(tabBar.getByRole('tab').filter({ hasText: 'delta.txt' })).toHaveCount(0)
  await expect(tabBar.getByRole('tab').filter({ hasText: 'gamma.txt' })).toBeFocused()
})

test('14 open tabs scroll horizontally, keep close buttons readable, pin new-tab button, and scroll active tab into view', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  const files: MockFileSpec[] = Array.from({ length: 14 }, (_, i) => ({
    path: `/mock/document-${String(i + 1).padStart(2, '0')}.txt`,
    content: `content ${i + 1}`,
  }))
  await installTextTabsDesktopMock(page, files, files[0].path)
  await page.goto('/')

  const tabBar = page.getByTestId('shell-document-tab-bar')
  const strip = page.getByTestId('shell-document-tab-bar-strip')
  await expect(tabBar.getByRole('tab')).toHaveCount(14)

  const metrics = await page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>('[data-testid="shell-document-tab-bar"]')!
    const stripEl = document.querySelector<HTMLElement>('[data-testid="shell-document-tab-bar-strip"]')!
    const tabs = Array.from(stripEl.querySelectorAll<HTMLElement>('[role="tab"]'))
    const closeButtons = tabs.map((tab) => tab.querySelector<HTMLButtonElement>('button')!)
    const newBtn = bar.querySelector<HTMLButtonElement>(':scope > button')!
    const stripStyle = getComputedStyle(stripEl)
    return {
      overflowX: stripStyle.overflowX,
      scrollWidth: stripEl.scrollWidth,
      clientWidth: stripEl.clientWidth,
      minTabWidth: Math.min(...tabs.map((tab) => tab.getBoundingClientRect().width)),
      minCloseBtnWidth: Math.min(...closeButtons.map((btn) => btn.getBoundingClientRect().width)),
      minCloseBtnHeight: Math.min(...closeButtons.map((btn) => btn.getBoundingClientRect().height)),
      newBtnRight: newBtn.getBoundingClientRect().right,
      barRight: bar.getBoundingClientRect().right,
      newBtnInsideStrip: stripEl.contains(newBtn),
    }
  })

  expect(metrics.overflowX).toBe('auto')
  expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth)
  expect(metrics.minTabWidth).toBeGreaterThanOrEqual(112)
  expect(metrics.minCloseBtnWidth).toBeGreaterThanOrEqual(16)
  expect(metrics.minCloseBtnHeight).toBeGreaterThanOrEqual(16)
  expect(metrics.newBtnInsideStrip).toBe(false)
  expect(metrics.newBtnRight).toBeLessThanOrEqual(metrics.barRight + 1)

  // Switch to the last (off-screen) tab via End key and verify it scrolls into view
  const firstTab = tabBar.getByRole('tab').first()
  await firstTab.focus()
  await page.keyboard.press('End')

  const lastTab = tabBar.getByRole('tab').last()
  await expect(lastTab).toHaveAttribute('aria-selected', 'true')
  await expect.poll(async () => page.evaluate(() => {
    const stripEl = document.querySelector<HTMLElement>('[data-testid="shell-document-tab-bar-strip"]')!
    const tabs = stripEl.querySelectorAll<HTMLElement>('[role="tab"]')
    const last = tabs[tabs.length - 1]
    const stripRect = stripEl.getBoundingClientRect()
    const lastRect = last.getBoundingClientRect()
    return {
      scrollLeft: stripEl.scrollLeft,
      visibleRight: lastRect.right <= stripRect.right + 2,
      visibleLeft: lastRect.left >= stripRect.left - 2,
    }
  })).toMatchObject({ visibleRight: true, visibleLeft: true })

  // Also verify strip actually scrolled from 0
  const scrollLeft = await strip.evaluate((el) => el.scrollLeft)
  expect(scrollLeft).toBeGreaterThan(0)

  if (process.env.WAE_TAB_BAR_SCREENSHOT_PATH) {
    await page.screenshot({ path: process.env.WAE_TAB_BAR_SCREENSHOT_PATH })
  }
})

test('middle-click closes target tab once and Notepad File > Close tab removes the outer shell tab', async ({ page }) => {
  const files: MockFileSpec[] = [
    { path: '/mock/one.txt', content: 'one' },
    { path: '/mock/two.txt', content: 'two' },
    { path: '/mock/three.txt', content: 'three' },
  ]
  await installTextTabsDesktopMock(page, files, '/mock/one.txt')
  await page.goto('/')

  const tabBar = page.getByTestId('shell-document-tab-bar')
  await expect(tabBar.getByRole('tab')).toHaveCount(3)

  // Middle-click on two.txt tab body closes two.txt
  await tabBar.getByRole('tab').filter({ hasText: 'two.txt' }).click({ button: 'middle' })
  await expect(tabBar.getByRole('tab')).toHaveCount(2)
  await expect(tabBar.getByRole('tab').filter({ hasText: 'two.txt' })).toHaveCount(0)

  // Middle-click directly on three.txt's close button closes only three.txt (does not double-close)
  await tabBar.getByRole('tab').filter({ hasText: 'three.txt' }).locator('button').click({ button: 'middle' })
  await expect(tabBar.getByRole('tab')).toHaveCount(1)
  await expect(tabBar.getByRole('tab').filter({ hasText: 'one.txt' })).toHaveCount(1)

  // Notepad File > Close tab removes the outer shell tab (one.txt)
  await expect(page.getByTestId('text-editor-input')).toHaveValue('one')
  await page.getByTestId('notepad-menu-file').click()
  const fileMenu = page.getByTestId('notepad-menu-content-file')
  await expect(fileMenu).toBeVisible()
  await fileMenu.getByRole('menuitem', { name: /Close tab|关闭标签页/i }).click()

  await expect(page.getByTestId('shell-document-tab-bar')).toHaveCount(0)
})

test('closing a dirty tab via keyboard close button waits for SaveConfirmDialog before handing off focus', async ({ page }) => {
  const files: MockFileSpec[] = [
    { path: '/mock/dirty.txt', content: 'initial' },
    { path: '/mock/next.txt', content: 'next' },
  ]
  await installTextTabsDesktopMock(page, files, '/mock/dirty.txt')
  await page.goto('/')

  const tabBar = page.getByTestId('shell-document-tab-bar')
  const editor = page.getByTestId('text-editor-input')
  await expect(editor).toHaveValue('initial')
  await editor.fill('unsaved change')

  const dirtyClose = tabBar.getByRole('tab').filter({ hasText: 'dirty.txt' }).locator('button')
  await dirtyClose.focus()
  await page.keyboard.press('Enter')

  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  // Tab must remain open and focus must not be stolen back to the tab bar
  await expect(tabBar.getByRole('tab')).toHaveCount(2)
  await expect(tabBar.getByRole('tab').filter({ hasText: 'next.txt' })).not.toBeFocused()

  // Discard changes -> dirty.txt leaves tabs -> focus moves to next.txt
  await dialog.getByRole('button', { name: /Don't Save|不保存/i }).click()
  await expect(dialog).toBeHidden()
  await expect(tabBar.getByRole('tab')).toHaveCount(1)
  await expect(tabBar.getByRole('tab').filter({ hasText: 'next.txt' })).toBeFocused()
})
