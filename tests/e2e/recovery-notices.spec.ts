import { expect, test, type Page } from './support/browser-acceptance'

interface MockRecoveryNotice {
  resource: string
  action:
    | 'restored-backup'
    | 'quarantined'
    | 'rebuilt-index'
    | 'record-corrupt'
    | 'skipped-invalid-url'
    | 'read-only-downgrade'
  path: string
  message: string
}

declare global {
  interface Window {
    __WAE_PUSH_RECOVERY_NOTICES__?: (notices: MockRecoveryNotice[]) => void
    __WAE_PUSH_STARTUP_FILE__?: (path: string, grantId: string) => void
    __WAE_TRIGGER_SAVE_WARNING__?: (warning: string) => void
    __WAE_COPIED_TEXTS__?: string[]
    __WAE_OPENED_FILES__?: string[]
    __WAE_SESSION_SAVE_CALLS__?: number
  }
}

interface RecoveryMockOptions {
  failSessionLoadWithUnsupportedVersion?: boolean
}

async function installRecoveryDesktopMock(
  page: Page,
  options: RecoveryMockOptions = {},
): Promise<void> {
  await page.addInitScript((mockOptions: RecoveryMockOptions) => {
    const callbacks = new Map<number, (payload: unknown) => void>()
    const eventListeners = new Map<string, Array<{ eventId: number; handlerId: number }>>()
    let nextCallbackId = 1
    let nextEventId = 1

    const recoveryQueue: MockRecoveryNotice[] = []
    const startupQueue: Array<{ path: string; grantId: string }> = []
    const copiedTexts: string[] = []
    const openedFiles: string[] = []
    window.__WAE_SESSION_SAVE_CALLS__ = 0

    const emitEvent = (eventName: string, payload: unknown): void => {
      const listeners = eventListeners.get(eventName) ?? []
      for (const listener of listeners) {
        const cb = callbacks.get(listener.handlerId)
        if (cb) {
          cb({ event: eventName, id: listener.eventId, payload })
        }
      }
    }

    // Intercept navigator.clipboard.writeText so we can assert copied paths deterministically.
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copiedTexts.push(text)
        },
        readText: async () => copiedTexts[copiedTexts.length - 1] ?? '',
      },
    })

    window.__WAE_COPIED_TEXTS__ = copiedTexts
    window.__WAE_OPENED_FILES__ = openedFiles
    window.__WAE_PUSH_RECOVERY_NOTICES__ = (notices: MockRecoveryNotice[]) => {
      recoveryQueue.push(...notices)
      emitEvent('app:recovery-notices', null)
    }
    window.__WAE_PUSH_STARTUP_FILE__ = (path: string, grantId: string) => {
      startupQueue.push({ path, grantId })
      emitEvent('app:open-file', null)
    }

    const handleInvoke = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
      if (command === 'plugin:event|listen') {
        const eventName = String(args?.event ?? '')
        const handlerId = Number(args?.handler ?? 0)
        const eventId = nextEventId++
        const list = eventListeners.get(eventName) ?? []
        list.push({ eventId, handlerId })
        eventListeners.set(eventName, list)
        return eventId
      }
      if (command === 'plugin:event|unlisten') {
        const eventName = String(args?.event ?? '')
        const eventId = Number(args?.eventId ?? 0)
        const list = eventListeners.get(eventName)
        if (list) {
          eventListeners.set(
            eventName,
            list.filter((entry) => entry.eventId !== eventId),
          )
        }
        return null
      }
      if (command === 'app_take_recovery_notices') {
        return recoveryQueue.splice(0, recoveryQueue.length)
      }
      if (command === 'app_take_startup_files') {
        return startupQueue.splice(0, startupQueue.length)
      }
      if (command === 'files_open') {
        const filePath = String(args?.path ?? '')
        openedFiles.push(filePath)
        return {
          path: filePath,
          grantId: String(args?.grantId ?? 'open-grant'),
          recent: [],
        }
      }
      if (command === 'documents_read_file') {
        return Array.from(new TextEncoder().encode('hello recovery test'))
      }
      if (
        command === 'app_i18n_set_language'
        || command === 'app_theme_set'
        || command === 'app_startup_healthy'
        || command === 'app_dialog_alert'
        || command === 'app_menu_perform'
        || command === 'documents_set_current_file'
        || command === 'documents_set_open_files'
      ) {
        return { success: true }
      }
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        if (mockOptions.failSessionLoadWithUnsupportedVersion) {
          throw JSON.stringify({
            code: 'unsupported-data-version',
            message: 'Unsupported file session data version 2; expected 1',
            details: { resource: 'file session', actual: 2, expected: 1 },
          })
        }
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [],
          activeFile: null,
        }
      }
      if (command === 'files_session_save') {
        window.__WAE_SESSION_SAVE_CALLS__ = (window.__WAE_SESSION_SAVE_CALLS__ ?? 0) + 1
        return null
      }
      if (
        command === 'files_list'
        || command === 'files_search'
        || command === 'files_get_recent'
        || command === 'agents_list'
        || command === 'agents_conversations_list'
        || command === 'providers_list'
        || command === 'documents_list_fonts'
      ) {
        return []
      }
      if (command === 'providers_auth_status') return {}
      return null
    }

    Object.defineProperty(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', {
      configurable: true,
      value: {
        unregisterListener: (eventName: string, eventId: number) => {
          const list = eventListeners.get(eventName)
          if (list) {
            eventListeners.set(
              eventName,
              list.filter((entry) => entry.eventId !== eventId),
            )
          }
        },
      },
    })

    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {
        invoke: handleInvoke,
        transformCallback: (callback: (payload: unknown) => void) => {
          const id = nextCallbackId++
          callbacks.set(id, callback)
          return id
        },
        unregisterCallback: (id: number) => {
          callbacks.delete(id)
        },
        metadata: {
          currentWindow: { label: 'main' },
          currentWebview: { label: 'main' },
        },
      },
    })
  }, options)
}

test('receives late recovery notices via push event, expands details, copies path, deduplicates, and handles dismiss', async ({ page }) => {
  await installRecoveryDesktopMock(page)
  await page.goto('/')

  // Initial mount drain returned empty: banner should not be visible.
  const banner = page.getByTestId('recovery-notice')
  await expect(banner).toHaveCount(0)

  // 1. Push a late `file session` quarantine notice after mount.
  const lateNotice: MockRecoveryNotice = {
    resource: 'file session',
    action: 'quarantined',
    path: '/mock/app-data/office-agentic/v2/file-session.json.corrupt.1788825600000.abcdef0123456789',
    message: 'Isolated damaged file session: expected value at line 1 column 1',
  }
  await page.evaluate((notice) => {
    window.__WAE_PUSH_RECOVERY_NOTICES__?.([notice])
  }, lateNotice)

  await expect(banner).toBeVisible()
  await expect(banner).toContainText('1')

  if (process.env.WAE_CAPTURE_RECOVERY_SCREENSHOTS === '1') {
    await page.screenshot({ path: '/tmp/recovery-notice-collapsed.png' })
  }

  // 2. Expand details and verify verbatim resource, action, message, path, and copy button.
  const toggleButton = page.getByTestId('recovery-notice-toggle')
  await expect(toggleButton).toHaveAttribute('aria-expanded', 'false')
  await toggleButton.click()
  await expect(toggleButton).toHaveAttribute('aria-expanded', 'true')

  const detailsList = page.getByTestId('recovery-notice-details')
  await expect(detailsList).toBeVisible()
  await expect(page.getByTestId('recovery-notice-item')).toHaveCount(1)
  await expect(page.getByTestId('recovery-notice-resource')).toHaveText(lateNotice.resource)
  await expect(page.getByTestId('recovery-notice-action')).toHaveText(lateNotice.action)
  await expect(page.getByTestId('recovery-notice-message')).toHaveText(lateNotice.message)
  await expect(page.getByTestId('recovery-notice-path')).toHaveText(lateNotice.path)

  if (process.env.WAE_CAPTURE_RECOVERY_SCREENSHOTS === '1') {
    await page.screenshot({ path: '/tmp/recovery-notice-expanded.png' })
  }

  // Copy path button copies the exact path.
  await page.getByTestId('recovery-notice-copy-path').click()
  const copied = await page.evaluate(() => window.__WAE_COPIED_TEXTS__ ?? [])
  expect(copied).toEqual([lateNotice.path])

  // 3. Sending a duplicate (resource, action, path) keeps count at 1.
  await page.evaluate((notice) => {
    window.__WAE_PUSH_RECOVERY_NOTICES__?.([
      { ...notice, message: 'Duplicate event with different message' },
    ])
  }, lateNotice)
  await expect(page.getByTestId('recovery-notice-item')).toHaveCount(1)
  await expect(banner).toContainText('1')

  // 4. Clicking close hides the banner; re-pushing the dismissed notice stays hidden;
  //    pushing a new notice with a distinct path shows the banner again.
  await page.getByTestId('recovery-notice-close').click()
  await expect(banner).toHaveCount(0)

  await page.evaluate((notice) => {
    window.__WAE_PUSH_RECOVERY_NOTICES__?.([notice])
  }, lateNotice)
  await expect(banner).toHaveCount(0)

  const secondNotice: MockRecoveryNotice = {
    resource: 'conversations index',
    action: 'rebuilt-index',
    path: '/mock/app-data/office-agentic/v2/conversations/index.json.corrupt.2',
    message: 'Rebuilt damaged conversation index from individual records',
  }
  await page.evaluate((notice) => {
    window.__WAE_PUSH_RECOVERY_NOTICES__?.([notice])
  }, secondNotice)

  await expect(banner).toBeVisible()
  await expect(banner).toContainText('1')
  await page.getByTestId('recovery-notice-toggle').click()
  await expect(page.getByTestId('recovery-notice-item')).toHaveCount(1)
  await expect(page.getByTestId('recovery-notice-resource')).toHaveText(secondNotice.resource)
  await expect(page.getByTestId('recovery-notice-path')).toHaveText(secondNotice.path)

  // 5. Regression check: app:open-file startup file queue still works alongside recovery notices.
  await page.evaluate(() => {
    window.__WAE_PUSH_STARTUP_FILE__?.('/mock/regression.txt', 'regression-grant')
  })
  await expect.poll(async () => (
    page.evaluate(() => window.__WAE_OPENED_FILES__ ?? [])
  )).toContain('/mock/regression.txt')
})

test('enters read-only downgrade mode with one-time notice when loadSession rejects with unsupported-data-version', async ({ page }) => {
  await installRecoveryDesktopMock(page, { failSessionLoadWithUnsupportedVersion: true })
  await page.goto('/')

  const banner = page.getByTestId('recovery-notice')
  await expect(banner).toBeVisible()
  await expect(banner).toContainText(/只读保护模式|read-only protection mode/i)

  if (process.env.WAE_CAPTURE_RECOVERY_SCREENSHOTS === '1') {
    await page.screenshot({ path: '/tmp/downgrade-readonly-notice.png' })
  }

  // Opening files in read-only downgrade mode must work normally without overwriting the session file.
  await page.evaluate(() => {
    window.__WAE_PUSH_STARTUP_FILE__?.('/mock/downgrade-doc.txt', 'downgrade-grant')
  })
  await expect.poll(async () => (
    page.evaluate(() => window.__WAE_OPENED_FILES__ ?? [])
  )).toContain('/mock/downgrade-doc.txt')

  // Allow any microtask persistence flushes to settle and verify files_session_save was never invoked.
  await page.waitForTimeout(200)
  const saveCalls = await page.evaluate(() => window.__WAE_SESSION_SAVE_CALLS__ ?? 0)
  expect(saveCalls).toBe(0)

  // Dismissing the one-time notice hides it cleanly.
  await page.getByTestId('recovery-notice-close').click()
  await expect(banner).toHaveCount(0)
})
