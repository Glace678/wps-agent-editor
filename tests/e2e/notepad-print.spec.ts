import fs from 'node:fs'
import { expect, test, type Page } from './support/browser-acceptance'
import { selfValidateMockPayloads, validateMockResponses } from './support/mock-payloads'
import { e2eTestTimeout } from './support/timeouts'

async function installTextDesktopMock(page: Page, initialText: string, filePath = '/mock/notepad-print-140.txt'): Promise<void> {
  await page.addInitScript(({ text, mockPath }) => {
    const callbacks = new Map<number, (payload: unknown) => void>()
    let callbackId = 0
    const unknownCommands: string[] = []
    const mockResponses: Array<{ command: string; result: unknown }> = []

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
          openFiles: [{ path: mockPath, grantId: 'text-grant' }],
          activeFile: mockPath,
        }
      }
      if (command === 'files_session_save') return null
      if (command === 'agents_list') return []
      if (command === 'providers_list') return []
      if (command === 'providers_auth_status') return {}
      if (command === 'documents_list_fonts') return []
      if (command === 'app_take_startup_files' || command === 'app_take_recovery_notices') return []
      if (command === 'files_stat') {
        return {
          exists: true,
          size: new TextEncoder().encode(text).length,
          modifiedAt: 1_788_825_600_000,
          createdAt: 1_788_825_600_000,
          extension: 'txt',
        }
      }
      if (command === 'app_i18n_set_language'
        || command === 'app_theme_set'
        || command === 'app_startup_healthy'
        || command === 'graphics_mark_renderer_ready'
        || command === 'documents_set_current_file'
        || command === 'documents_set_open_files') {
        return { success: true }
      }
      if (command === 'agents_conversations_list') return []
      if (command === 'agents_conversations_import_codex') {
        return {
          discovered: 0, imported: 0, updated: 0, skipped: 0,
          failed: 0, messages: 0, failures: [],
        }
      }
      if (command === 'documents_read_file') {
        return new TextEncoder().encode(text)
      }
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
  }, { text: initialText, mockPath: filePath })
}

test.describe('Notepad isolated print controller and multi-page pagination', () => {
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

  test('paginates a 140-line document cleanly under emulateMedia("print") without beforeprint and cleans up on exit', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(90_000))
    const totalLines = 140
    const lines = Array.from(
      { length: totalLines },
      (_, idx) => `LINE-${String(idx + 1).padStart(3, '0')}: Multi-page notepad print verification payload.`,
    )
    const content = lines.join('\n')

    await page.setViewportSize({ width: 1280, height: 800 })
    await installTextDesktopMock(page, content)
    await page.goto('/')

    const editor = page.getByTestId('text-editor-input')
    await expect(editor).toBeVisible({ timeout: 30_000 })
    await expect(editor).toHaveValue(content)

    // Idle state: no print container or @page style mounted on document.body / document.head.
    await expect(page.locator('[data-notepad-print-container="true"]')).toHaveCount(0)
    await expect(page.locator('style[data-notepad-print-page-rules="true"]')).toHaveCount(0)

    // Enter print media WITHOUT manually dispatching beforeprint.
    await page.emulateMedia({ media: 'print' })

    const printContainer = page.locator('body > .notepad-print-root[data-notepad-print-container="true"]')
    const printPre = printContainer.locator('pre.notepad-print-document')
    await expect(printContainer).toHaveCount(1)
    await expect(printPre).toHaveText(content)
    await expect(page.locator('style[data-notepad-print-page-rules="true"]')).toHaveCount(1)

    const layoutAudit = await page.evaluate(() => {
      const rootEl = document.getElementById('root')
      const printRoot = document.querySelector<HTMLElement>('.notepad-print-root')
      const printDoc = document.querySelector<HTMLElement>('.notepad-print-document')
      const htmlStyle = window.getComputedStyle(document.documentElement)
      const bodyStyle = window.getComputedStyle(document.body)
      return {
        rootDisplay: rootEl ? window.getComputedStyle(rootEl).display : null,
        htmlOverflow: htmlStyle.overflow,
        bodyOverflow: bodyStyle.overflow,
        printRootPosition: printRoot ? window.getComputedStyle(printRoot).position : null,
        printDocPosition: printDoc ? window.getComputedStyle(printDoc).position : null,
        headerText: document.querySelector('.notepad-print-header')?.textContent ?? '',
        footerText: document.querySelector('.notepad-print-footer')?.textContent ?? '',
      }
    })

    expect(layoutAudit.rootDisplay).toBe('none')
    expect(layoutAudit.htmlOverflow).toBe('visible')
    expect(layoutAudit.bodyOverflow).toBe('visible')
    expect(layoutAudit.printRootPosition).toBe('static')
    expect(layoutAudit.printDocPosition).toBe('static')
    expect(layoutAudit.headerText).toContain('notepad-print-140.txt')
    expect(layoutAudit.footerText.length).toBeGreaterThan(0)

    const pdfBuffer = await page.pdf({
      preferCSSPageSize: true,
      printBackground: true,
    })

    const mupdf = await import('mupdf')
    const pdfDoc = mupdf.Document.openDocument(pdfBuffer, 'application/pdf')
    try {
      const pageCount = pdfDoc.countPages()
      expect(pageCount).toBeGreaterThanOrEqual(3)

      const pageTexts: string[] = []
      const seenLinePages = new Map<number, number[]>()

      for (let i = 0; i < pageCount; i += 1) {
        const pdfPage = pdfDoc.loadPage(i)
        const text = pdfPage.toStructuredText('').asText()
        pageTexts.push(text)
        expect(text, `page ${i + 1} should include repeating header`).toContain('notepad-print-140.txt')

        for (let lineNum = 1; lineNum <= totalLines; lineNum += 1) {
          const marker = `LINE-${String(lineNum).padStart(3, '0')}:`
          if (text.includes(marker)) {
            const pages = seenLinePages.get(lineNum) ?? []
            pages.push(i + 1)
            seenLinePages.set(lineNum, pages)
          }
        }
      }

      const fullText = pageTexts.join('\n')
      expect(fullText).toContain('LINE-001:')
      expect(fullText).toContain('LINE-140:')

      // Every single line 1..140 must appear once and only once (no truncation, no double-printing).
      for (let lineNum = 1; lineNum <= totalLines; lineNum += 1) {
        const pages = seenLinePages.get(lineNum) ?? []
        expect(pages.length, `LINE-${String(lineNum).padStart(3, '0')} should appear on exactly 1 page`).toBe(1)
      }

      if (process.env.WAE_NOTEPAD_PRINT_RENDER_DIR) {
        const outDir = process.env.WAE_NOTEPAD_PRINT_RENDER_DIR
        fs.mkdirSync(outDir, { recursive: true })
        for (let i = 0; i < Math.min(pageCount, 3); i += 1) {
          const pixmap = pdfDoc.loadPage(i).toPixmap(
            mupdf.Matrix.scale(1.5, 1.5),
            mupdf.ColorSpace.DeviceRGB,
            false,
            true,
          )
          fs.writeFileSync(`${outDir}/notepad-print-page-${i + 1}.png`, pixmap.asPNG())
        }
      }
    } finally {
      pdfDoc.destroy()
    }

    // Exit print media: container and @page style must be removed.
    await page.emulateMedia({ media: 'screen' })
    await expect(page.locator('[data-notepad-print-container="true"]')).toHaveCount(0)
    await expect(page.locator('style[data-notepad-print-page-rules="true"]')).toHaveCount(0)
  })

  test('synchronously prepares snapshot before window.print() on Ctrl+P and cleans up via afterprint or fallback timer', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(60_000))
    await page.setViewportSize({ width: 1280, height: 800 })
    await installTextDesktopMock(page, 'Initial text', '/mock/shortcut-print.txt')
    await page.goto('/')

    const editor = page.getByTestId('text-editor-input')
    await expect(editor).toBeVisible({ timeout: 30_000 })
    await editor.fill('Updated via keyboard before Ctrl+P')

    await page.evaluate(() => {
      const record = { called: 0, textAtPrint: '', styleCountAtPrint: 0 }
      ;(window as unknown as { __WAE_NOTEPAD_PRINT_RECORD__?: typeof record }).__WAE_NOTEPAD_PRINT_RECORD__ = record
      window.print = () => {
        record.called += 1
        record.textAtPrint = document.querySelector('pre.notepad-print-document')?.textContent ?? ''
        record.styleCountAtPrint = document.querySelectorAll('style[data-notepad-print-page-rules="true"]').length
      }
    })

    await page.keyboard.press('Control+p')

    await expect.poll(async () => page.evaluate(
      () => (window as unknown as { __WAE_NOTEPAD_PRINT_RECORD__?: { called: number } }).__WAE_NOTEPAD_PRINT_RECORD__?.called ?? 0,
    ), { timeout: 5_000 }).toBe(1)

    const record = await page.evaluate(
      () => (window as unknown as { __WAE_NOTEPAD_PRINT_RECORD__?: { called: number; textAtPrint: string; styleCountAtPrint: number } }).__WAE_NOTEPAD_PRINT_RECORD__,
    )
    expect(record?.textAtPrint).toBe('Updated via keyboard before Ctrl+P')
    expect(record?.styleCountAtPrint).toBe(1)

    // afterprint removes immediately.
    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
    await expect(page.locator('[data-notepad-print-container="true"]')).toHaveCount(0)
    await expect(page.locator('style[data-notepad-print-page-rules="true"]')).toHaveCount(0)

    // Silent dialog cancel (no afterprint): print DOM stays mounted during the
    // 1.5s WebView focus-grace window and cleans up when window focus returns.
    await page.keyboard.press('Control+p')
    await expect.poll(async () => page.evaluate(
      () => (window as unknown as { __WAE_NOTEPAD_PRINT_RECORD__?: { called: number } }).__WAE_NOTEPAD_PRINT_RECORD__?.called ?? 0,
    ), { timeout: 5_000 }).toBe(2)

    await expect(page.locator('[data-notepad-print-container="true"]')).toHaveCount(1)
    await page.waitForTimeout(1_650)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(page.locator('[data-notepad-print-container="true"]')).toHaveCount(0, { timeout: 5_000 })
    await expect(page.locator('style[data-notepad-print-page-rules="true"]')).toHaveCount(0, { timeout: 5_000 })
  })
})
