import path from 'node:path'
import { expect, test, type Page } from './support/browser-acceptance'
import { createOutlineNavigationDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

const docxBytesPromise = createOutlineNavigationDocx(20)

async function installWordDesktopMock(page: Page): Promise<void> {
  const bytes = Array.from(await docxBytesPromise)
  await page.addInitScript((rawBytes: number[]) => {
    const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }
    const invoke = async (command: string): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/status-bar-20-pages.docx', grantId: 'word-grant' }],
          activeFile: '/mock/status-bar-20-pages.docx',
        }
      }
      if (command === 'files_stat') {
        return {
          exists: true,
          size: rawBytes.length,
          modifiedAt: 1_788_825_600_000,
          createdAt: 1_788_825_600_000,
          extension: 'docx',
        }
      }
      if (command === 'documents_prepare_word') {
        return encodeWae1(
          {
            convertedFromLegacy: false,
            converter: null,
            nativeConversionFailed: false,
            normalizedLegacyImageCount: 0,
            normalizedTableCount: 0,
            removedUnderlineRunCount: 0,
          },
          Uint8Array.from(rawBytes),
        )
      }
      if (command === 'documents_read_file') return Uint8Array.from(rawBytes)
      if (command === 'providers_auth_status') return {}
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }
      if ([
        'files_list', 'files_search', 'files_get_recent', 'agents_list',
        'agents_conversations_list', 'providers_list', 'documents_list_fonts',
        'app_take_startup_files', 'app_take_recovery_notices',
      ].includes(command)) return []
      return { success: true }
    }
    Object.assign(window, {
      __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback() {} },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  }, bytes)
}

async function readZoomPercent(page: Page): Promise<number> {
  const text = (await page.getByTestId('word-zoom-trigger').innerText()).trim()
  const match = text.match(/(\d+)%/)
  if (!match) throw new Error(`Unable to parse zoom percent from "${text}"`)
  return Number.parseInt(match[1], 10)
}

async function triggerExternalZoomPercent(page: Page, targetPercent: number): Promise<void> {
  const invoked = await page.evaluate((nextPercent: number) => {
    const statusBar = document.querySelector('[data-testid="word-status-bar"]')
    if (!statusBar) return false
    const fiberKey = Object.keys(statusBar).find((key) => key.startsWith('__reactFiber$'))
    if (!fiberKey) return false
    let fiber = (statusBar as unknown as Record<string, unknown>)[fiberKey] as {
      return?: unknown
      memoizedProps?: Record<string, unknown>
    } | null
    while (fiber) {
      const value = fiber.memoizedProps?.value as { setZoomPercent?: (percent: number) => void } | undefined
      if (typeof value?.setZoomPercent === 'function') {
        value.setZoomPercent(nextPercent)
        return true
      }
      fiber = (fiber.return as typeof fiber) ?? null
    }
    return false
  }, targetPercent)
  expect(invoked).toBe(true)
}

test('status-bar fit-zoom idempotence, stale expectedPercentRef, outline ResizeObserver scope, and alternate-view sanitize cache', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  await installWordDesktopMock(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await expect(page.locator('.superdoc-page').first()).toBeVisible({ timeout: 45_000 })
  await expect(page.locator('.word-document-layout')).toHaveAttribute('data-word-page-count', '20', { timeout: 30_000 })

  // 1. Page Width clicked/triggered 4 times at fixed 1440x900 must yield the exact same zoom percentage.
  await page.getByTestId('word-zoom-trigger').click()
  await expect(page.getByTestId('word-zoom-popup')).toBeVisible()

  const pageWidthReadings: number[] = []
  await page.getByTestId('word-zoom-option-page-width').click()
  await page.waitForTimeout(150)
  pageWidthReadings.push(await readZoomPercent(page))

  for (let i = 0; i < 3; i += 1) {
    await page.keyboard.press('p')
    await page.waitForTimeout(150)
    pageWidthReadings.push(await readZoomPercent(page))
  }
  expect(pageWidthReadings[0]).toBeGreaterThanOrEqual(80)
  expect(pageWidthReadings).toEqual([
    pageWidthReadings[0],
    pageWidthReadings[0],
    pageWidthReadings[0],
    pageWidthReadings[0],
  ])

  // 2. Clicking 100% while already at 100% must not leave a stale expectedPercentRef
  // that swallows a subsequent external +1% zoom to 101%.
  await page.getByTestId('word-zoom-option-100').click()
  await expect.poll(() => readZoomPercent(page)).toBe(100)
  await page.getByTestId('word-zoom-custom-input').focus()
  await page.getByTestId('word-zoom-option-100').click()
  await expect(page.getByTestId('word-zoom-option-100')).toBeChecked()

  await triggerExternalZoomPercent(page, 101)
  await expect.poll(() => readZoomPercent(page)).toBe(101)
  await expect(page.getByTestId('word-zoom-option-100')).not.toBeChecked()

  // 3. ResizeObserver must disconnect in outline mode (0 getBoundingClientRect calls from WordViewStatusBar).
  await page.getByTestId('word-zoom-option-page-width').click()
  await page.waitForTimeout(150)
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('word-zoom-popup')).toHaveCount(0)

  await page.getByTestId('word-view-outline').click()
  await expect(page.getByTestId('word-outline-view')).toBeVisible()

  await page.evaluate(() => {
    const win = window as unknown as {
      __waeStatusBarRectCalls?: number
      __waeOrigGetBcr?: typeof Element.prototype.getBoundingClientRect
    }
    win.__waeStatusBarRectCalls = 0
    if (!win.__waeOrigGetBcr) {
      win.__waeOrigGetBcr = Element.prototype.getBoundingClientRect
      Element.prototype.getBoundingClientRect = function patchedGetBoundingClientRect(this: Element) {
        const stack = new Error().stack ?? ''
        if (stack.includes('WordViewStatusBar')) {
          win.__waeStatusBarRectCalls = (win.__waeStatusBarRectCalls ?? 0) + 1
        }
        return win.__waeOrigGetBcr!.call(this)
      }
    }
  })

  await page.setViewportSize({ width: 1220, height: 860 })
  await page.waitForTimeout(250)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.waitForTimeout(250)

  const outlineRectCalls = await page.evaluate(() => {
    const win = window as unknown as { __waeStatusBarRectCalls?: number }
    return win.__waeStatusBarRectCalls ?? 0
  })
  expect(outlineRectCalls).toBe(0)

  // 4. Switching reading -> web -> reading and reading -> page -> reading on an unchanged
  // snapshot must trigger 0 repeat DOMPurify.sanitize calls inside WordAlternateView.
  await page.evaluate(() => {
    const win = window as unknown as {
      __waeStatusBarSanitizeCalls?: number
      __waeOrigParseFromString?: typeof DOMParser.prototype.parseFromString
    }
    win.__waeStatusBarSanitizeCalls = 0
    if (!win.__waeOrigParseFromString) {
      win.__waeOrigParseFromString = DOMParser.prototype.parseFromString
      DOMParser.prototype.parseFromString = function patchedParseFromString(
        this: DOMParser,
        str: string,
        type: DOMParserSupportedType,
      ) {
        const stack = new Error().stack ?? ''
        if (stack.includes('WordViewStatusBar')) {
          win.__waeStatusBarSanitizeCalls = (win.__waeStatusBarSanitizeCalls ?? 0) + 1
        }
        return win.__waeOrigParseFromString!.call(this, str, type)
      }
    }
  })

  await page.getByTestId('word-view-reading').click()
  await expect(page.getByTestId('word-reading-view')).toBeVisible()
  const initialReadingSanitizes = await page.evaluate(() => {
    const win = window as unknown as { __waeStatusBarSanitizeCalls?: number }
    const count = win.__waeStatusBarSanitizeCalls ?? 0
    win.__waeStatusBarSanitizeCalls = 0
    return count
  })
  expect(initialReadingSanitizes).toBeGreaterThanOrEqual(1)

  await page.getByTestId('word-view-web').click()
  await expect(page.getByTestId('word-web-view')).toBeVisible()
  await page.getByTestId('word-view-reading').click()
  await expect(page.getByTestId('word-reading-view')).toBeVisible()
  await page.getByTestId('word-view-page').click()
  await expect(page.getByTestId('word-reading-view')).toHaveCount(0)
  await page.getByTestId('word-view-reading').click()
  await expect(page.getByTestId('word-reading-view')).toBeVisible()

  const repeatSanitizeCalls = await page.evaluate(() => {
    const win = window as unknown as { __waeStatusBarSanitizeCalls?: number }
    return win.__waeStatusBarSanitizeCalls ?? 0
  })
  expect(repeatSanitizeCalls).toBe(0)

  // 5. Sidebar drag ([data-panel-resizing="true"]) must suppress ResizeObserver fit reflows
  // while dragging and re-fit once after the attribute is cleared.
  await page.getByTestId('word-view-page').click()
  await expect(page.getByTestId('word-reading-view')).toHaveCount(0)
  await page.getByTestId('word-zoom-trigger').click()
  await expect(page.getByTestId('word-zoom-popup')).toBeVisible()
  await page.getByTestId('word-zoom-option-text-width').click()
  await page.waitForTimeout(150)
  await page.keyboard.press('Escape')

  await page.evaluate(() => {
    const win = window as unknown as { __waeStatusBarRectCalls?: number }
    win.__waeStatusBarRectCalls = 0
    const host = document.querySelector('[data-panel="document-editor"]')?.parentElement
    host?.setAttribute('data-panel-resizing', 'true')
  })
  await page.setViewportSize({ width: 1180, height: 860 })
  await page.waitForTimeout(200)
  const dragRectCalls = await page.evaluate(() => {
    const win = window as unknown as { __waeStatusBarRectCalls?: number }
    return win.__waeStatusBarRectCalls ?? 0
  })
  expect(dragRectCalls).toBe(0)

  await page.evaluate(() => {
    const host = document.querySelector('[data-panel="document-editor"]')?.parentElement
    host?.removeAttribute('data-panel-resizing')
  })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.waitForTimeout(200)

  // 6. New untrusted HTML passed to WordAlternateView must still be sanitized
  // (forbidden tags/attributes stripped) while preserving safe document content
  // and hitting the cache on exact repeat calls.
  const statusBarModuleUrl = `/@fs/${path
    .resolve('src/lightweight-office/components/WordViewStatusBar.tsx')
    .replaceAll('\\', '/')}`
  const sanitizeCheck = await page.evaluate(async (modulePath: string) => {
    const win = window as unknown as { __waeStatusBarSanitizeCalls?: number }
    const mod = (await import(modulePath)) as {
      sanitizeWordAlternateViewHtml: (rawHtml: string) => string
    }
    const untrustedHtml =
      '<p>Safe paragraph</p><script>window.__waeXss=1</script>' +
      '<iframe src="https://example.invalid"></iframe>' +
      '<img src="x" onerror="window.__waeXss=2" alt="pic" />' +
      '<a href="https://example.com" onclick="window.__waeXss=3">Link</a>'

    win.__waeStatusBarSanitizeCalls = 0
    const cleanFirst = mod.sanitizeWordAlternateViewHtml(untrustedHtml)
    const callsOnFirst = win.__waeStatusBarSanitizeCalls ?? 0

    win.__waeStatusBarSanitizeCalls = 0
    const cleanSecond = mod.sanitizeWordAlternateViewHtml(untrustedHtml)
    const callsOnSecond = win.__waeStatusBarSanitizeCalls ?? 0

    const host = document.createElement('div')
    host.innerHTML = cleanFirst
    return {
      sameOutput: cleanFirst === cleanSecond,
      callsOnFirst,
      callsOnSecond,
      text: host.textContent ?? '',
      hasScript: Boolean(host.querySelector('script')),
      hasIframe: Boolean(host.querySelector('iframe')),
      hasOnerror: Boolean(host.querySelector('[onerror]')),
      hasOnclick: Boolean(host.querySelector('[onclick]')),
    }
  }, statusBarModuleUrl)
  expect(sanitizeCheck).toEqual({
    sameOutput: true,
    callsOnFirst: 1,
    callsOnSecond: 0,
    text: 'Safe paragraphLink',
    hasScript: false,
    hasIframe: false,
    hasOnerror: false,
    hasOnclick: false,
  })
})
