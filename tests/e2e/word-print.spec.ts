import { expect, test, type Page } from './support/browser-acceptance'
import { createMinimalPagedDocx } from './support/minimal-docx'
import { selfValidateMockPayloads, validateMockResponses } from './support/mock-payloads'
import { e2eTestTimeout } from './support/timeouts'

const TOTAL_PAGES = 20
const docxBytesPromise = createMinimalPagedDocx(TOTAL_PAGES)

async function installDesktopMock(page: Page): Promise<void> {
  const docxBytes = await docxBytesPromise
  await page.addInitScript((bytes) => {
    const callbacks = new Map<number, (payload: unknown) => void>()
    let callbackId = 0
    const unknownCommands: string[] = []
    const mockResponses: Array<{ command: string; result: unknown }> = []
    const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }
    const handleInvoke = async (command: string): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_list' || command === 'files_search') return []
      if (command === 'files_get_recent') return []
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/print-20-pages.docx', grantId: 'word-grant' }],
          activeFile: '/mock/print-20-pages.docx',
        }
      }
      if (command === 'files_session_save') return null
      if (command === 'agents_list') return []
      if (command === 'providers_list') return []
      if (command === 'providers_auth_status') return {}
      if (command === 'documents_list_fonts') return []
      if (command === 'app_take_startup_files'
        || command === 'app_take_recovery_notices') return []
      if (command === 'files_stat') {
        return {
          exists: true,
          size: bytes.length,
          modifiedAt: 1_788_825_600_000,
          createdAt: 1_788_825_600_000,
          extension: 'docx',
        }
      }
      if (command === 'app_i18n_set_language'
        || command === 'app_theme_set'
        || command === 'app_startup_healthy'
        || command === 'documents_set_current_file') {
        return { success: true }
      }
      if (command === 'agents_conversations_list') return []
      if (command === 'agents_conversations_import_codex') {
        return {
          discovered: 0, imported: 0, updated: 0, skipped: 0,
          failed: 0, messages: 0, failures: [],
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
          Uint8Array.from(bytes),
        )
      }
      if (command === 'documents_read_file') return Uint8Array.from(bytes)
      unknownCommands.push(command)
      return { success: true }
    }
    const invoke = async (command: string): Promise<unknown> => {
      const result = await handleInvoke(command)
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
      __WAE_UNKNOWN_COMMANDS__: unknownCommands,
      __WAE_MOCK_RESPONSES__: mockResponses,
    })
  }, Array.from(docxBytes))
}

test.describe('Word print CSS visibility and virtualization lifecycle', () => {
  test.beforeAll(() => {
    selfValidateMockPayloads()
  })

  test.afterEach(async ({ page }) => {
    const unknown = await page.evaluate(
      () => (window as unknown as { __WAE_UNKNOWN_COMMANDS__?: string[] }).__WAE_UNKNOWN_COMMANDS__ ?? [],
    )
    expect(unknown, `Unexpected Tauri commands: ${unknown.join(', ')}`).toEqual([])

    const responses = await page.evaluate(
      () => (window as unknown as {
        __WAE_MOCK_RESPONSES__?: Array<{ command: string; result: unknown }>
      }).__WAE_MOCK_RESPONSES__ ?? [],
    )
    validateMockResponses(responses)
  })

  test('mounts all 20 pages and unhides Word canvas in print media, then restores virtualization on afterprint', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(90_000))
    await page.setViewportSize({ width: 1280, height: 800 })
    await installDesktopMock(page)
    await page.goto('/')

    const layout = page.locator('.word-document-layout')
    await expect(layout).toBeVisible({ timeout: 30_000 })
    await expect(layout).toHaveAttribute('data-word-page-count', String(TOTAL_PAGES), { timeout: 30_000 })
    await expect(page.locator('.superdoc-page').first()).toBeVisible({ timeout: 30_000 })

    // Initial screen state should be virtualized (fewer than 20 mounted pages).
    const initialMounted = await page.locator('.superdoc-page').count()
    expect(initialMounted).toBeGreaterThan(0)
    expect(initialMounted).toBeLessThan(TOTAL_PAGES)

    // Switch to print media emulation (triggers matchMedia('print') change + print CSS).
    await page.emulateMedia({ media: 'print' })
    await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')))

    await expect(page.locator('.superdoc-page')).toHaveCount(TOTAL_PAGES, { timeout: 10_000 })

    const printAudit = await page.evaluate(() => {
      const panel = document.querySelector<HTMLElement>('.word-editor-panel')
      const docLayout = document.querySelector<HTMLElement>('.word-document-layout')
      const pages = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page'))
      const toolbar = document.querySelector<HTMLElement>('.superdoc-toolbar')
      const statusBar = document.querySelector<HTMLElement>('.word-status-bar')
      const shortcutFloat = document.querySelector<HTMLElement>('[data-testid="open-shortcut-settings"]')
      const sidebar = document.querySelector<HTMLElement>('aside, [data-panel="file-explorer"]')

      const isHiddenInPrint = (el: HTMLElement | null) => {
        if (!el) return true
        const style = window.getComputedStyle(el)
        return style.display === 'none' || style.visibility === 'hidden'
      }

      const firstSpan = pages[0]?.querySelector<HTMLElement>('.superdoc-text-run, span') ?? null
      const firstSpanRect = firstSpan ? firstSpan.getBoundingClientRect() : null
      const hitAtFirstText = firstSpanRect && firstSpanRect.width > 0 && firstSpanRect.height > 0
        ? document.elementsFromPoint(
            firstSpanRect.left + firstSpanRect.width / 2,
            firstSpanRect.top + firstSpanRect.height / 2,
          ).some((el) => pages[0]?.contains(el))
        : false

      return {
        panelVisibility: panel ? window.getComputedStyle(panel).visibility : null,
        panelHeight: panel ? panel.getBoundingClientRect().height : 0,
        layoutVisibility: docLayout ? window.getComputedStyle(docLayout).visibility : null,
        mountedPages: pages.length,
        allPagesVisible: pages.length > 0 && pages.every((p) => window.getComputedStyle(p).visibility === 'visible'),
        allPagesNoShadow: pages.length > 0 && pages.every((p) => window.getComputedStyle(p).boxShadow === 'none'),
        hitAtFirstText,
        firstPageText: pages[0]?.textContent?.trim() ?? '',
        lastPageText: pages[pages.length - 1]?.textContent?.trim() ?? '',
        toolbarHidden: isHiddenInPrint(toolbar),
        statusBarHidden: isHiddenInPrint(statusBar),
        shortcutFloatHidden: isHiddenInPrint(shortcutFloat),
        sidebarHidden: isHiddenInPrint(sidebar),
      }
    })

    expect(printAudit.panelVisibility).toBe('visible')
    expect(printAudit.panelHeight).toBeGreaterThan(0)
    expect(printAudit.layoutVisibility).toBe('visible')
    expect(printAudit.mountedPages).toBe(TOTAL_PAGES)
    expect(printAudit.allPagesVisible).toBe(true)
    expect(printAudit.allPagesNoShadow).toBe(true)
    expect(printAudit.hitAtFirstText).toBe(true)
    expect(printAudit.firstPageText).toContain('WPS Agent Editor test page 1')
    expect(printAudit.lastPageText).toContain(`WPS Agent Editor test page ${TOTAL_PAGES}`)
    expect(printAudit.toolbarHidden).toBe(true)
    expect(printAudit.statusBarHidden).toBe(true)
    expect(printAudit.shortcutFloatHidden).toBe(true)
    expect(printAudit.sidebarHidden).toBe(true)

    if (process.env.WAE_PRINT_SCREENSHOT_PATH) {
      await page.screenshot({ path: process.env.WAE_PRINT_SCREENSHOT_PATH, fullPage: false })
    }
    if (process.env.WAE_PRINT_PDF_PATH) {
      await page.pdf({ path: process.env.WAE_PRINT_PDF_PATH, printBackground: true })
    }

    // Dispatch afterprint and return to screen media -> virtualization must be restored.
    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
    await page.emulateMedia({ media: 'screen' })

    await expect.poll(async () => page.locator('.superdoc-page').count(), { timeout: 10_000 }).toBeLessThan(TOTAL_PAGES)
    const restoredMounted = await page.locator('.superdoc-page').count()
    expect(restoredMounted).toBeGreaterThan(0)
    expect(restoredMounted).toBeLessThan(TOTAL_PAGES)

    // Verify Ctrl+P shortcut mounts all 20 pages before calling window.print(),
    // and fallback timeout restores virtualization if afterprint does not fire.
    await page.evaluate(() => {
      const record = { called: 0, mountedAtPrint: 0 }
      ;(window as unknown as { __WAE_PRINT_RECORD__?: typeof record }).__WAE_PRINT_RECORD__ = record
      window.print = () => {
        record.called += 1
        record.mountedAtPrint = document.querySelectorAll('.superdoc-page').length
      }
    })

    await page.keyboard.press('Control+p')

    await expect.poll(async () => {
      return page.evaluate(
        () => (window as unknown as { __WAE_PRINT_RECORD__?: { called: number; mountedAtPrint: number } }).__WAE_PRINT_RECORD__?.called ?? 0,
      )
    }, { timeout: 5_000 }).toBe(1)

    const printRecord = await page.evaluate(
      () => (window as unknown as { __WAE_PRINT_RECORD__?: { called: number; mountedAtPrint: number } }).__WAE_PRINT_RECORD__,
    )
    expect(printRecord?.mountedAtPrint).toBe(TOTAL_PAGES)

    // Fallback timeout (1000ms) should restore virtualization even without afterprint.
    await expect.poll(async () => page.locator('.superdoc-page').count(), { timeout: 5_000 }).toBeLessThan(TOTAL_PAGES)
  })
})
