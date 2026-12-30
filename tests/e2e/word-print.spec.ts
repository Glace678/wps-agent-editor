import fs from 'node:fs'
import { expect, test, type Page } from './support/browser-acceptance'
import { createMinimalPagedDocx, createMultiSectionA4Docx } from './support/minimal-docx'
import { selfValidateMockPayloads, validateMockResponses } from './support/mock-payloads'
import { e2eTestTimeout } from './support/timeouts'

const TOTAL_PAGES = 20
const MULTI_SECTION_TOTAL_PAGES = 22
const docxBytesPromise = createMinimalPagedDocx(TOTAL_PAGES)
const multiSectionDocxBytesPromise = createMultiSectionA4Docx()

async function installDesktopMock(
  page: Page,
  bytesPromise: Promise<Uint8Array> = docxBytesPromise,
  filePath = '/mock/print-20-pages.docx',
): Promise<void> {
  const docxBytes = await bytesPromise
  await page.addInitScript(({ bytes, mockPath }) => {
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
          openFiles: [{ path: mockPath, grantId: 'word-grant' }],
          activeFile: mockPath,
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
  }, { bytes: Array.from(docxBytes), mockPath: filePath })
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

    const initialMounted = await page.locator('.superdoc-page').count()
    expect(initialMounted).toBeGreaterThan(0)
    expect(initialMounted).toBeLessThan(TOTAL_PAGES)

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

    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
    await page.emulateMedia({ media: 'screen' })

    await expect.poll(async () => page.locator('.superdoc-page').count(), { timeout: 10_000 }).toBeLessThan(TOTAL_PAGES)
    const restoredMounted = await page.locator('.superdoc-page').count()
    expect(restoredMounted).toBeGreaterThan(0)
    expect(restoredMounted).toBeLessThan(TOTAL_PAGES)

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

    // Non-blocking window.print() must NOT prematurely re-virtualize pages after 1000ms.
    await page.waitForTimeout(1_300)
    await expect(page.locator('.superdoc-page')).toHaveCount(TOTAL_PAGES)
    await expect(page.locator('style[data-word-print-page-rules="true"]')).toHaveCount(1)

    // Restores cleanly when afterprint fires after the dialog completes.
    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
    await expect.poll(async () => page.locator('.superdoc-page').count(), { timeout: 5_000 }).toBeLessThan(TOTAL_PAGES)
    await expect(page.locator('style[data-word-print-page-rules="true"]')).toHaveCount(0)

    // Also restores cleanly via post-dialog focus recovery when a dialog cancels silently.
    await page.keyboard.press('Control+p')
    await expect.poll(async () => {
      return page.evaluate(
        () => (window as unknown as { __WAE_PRINT_RECORD__?: { called: number } }).__WAE_PRINT_RECORD__?.called ?? 0,
      )
    }, { timeout: 5_000 }).toBe(2)
    await expect(page.locator('.superdoc-page')).toHaveCount(TOTAL_PAGES)
    // Transient focus jitter during the 1500ms async-print grace window must NOT tear down print state.
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(page.locator('.superdoc-page')).toHaveCount(TOTAL_PAGES)
    await expect(page.locator('style[data-word-print-page-rules="true"]')).toHaveCount(1)
    // Once the 1500ms focus grace window elapses, window focus restores virtualization and cleans up @page rules.
    await page.waitForTimeout(1_600)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect.poll(async () => page.locator('.superdoc-page').count(), { timeout: 5_000 }).toBeLessThan(TOTAL_PAGES)
    await expect(page.locator('style[data-word-print-page-rules="true"]')).toHaveCount(0)
  })

  test('prints 22-page multi-section A4 DOCX with exact page count and unclipped landscape sections', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(120_000))
    await page.setViewportSize({ width: 1280, height: 800 })
    await installDesktopMock(page, multiSectionDocxBytesPromise, '/mock/multi-section-a4-22-pages.docx')
    await page.goto('/')

    const layout = page.locator('.word-document-layout')
    await expect(layout).toBeVisible({ timeout: 30_000 })
    await expect(layout).toHaveAttribute('data-word-page-count', String(MULTI_SECTION_TOTAL_PAGES), { timeout: 30_000 })
    await expect(page.locator('.superdoc-page').first()).toBeVisible({ timeout: 30_000 })

    await page.emulateMedia({ media: 'print' })
    await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')))
    await expect(page.locator('.superdoc-page')).toHaveCount(MULTI_SECTION_TOTAL_PAGES, { timeout: 15_000 })

    const pageRulesAudit = await page.evaluate(() => {
      const styleEl = document.querySelector<HTMLStyleElement>('style[data-word-print-page-rules="true"]')
      const pages = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page'))
      const assignedPages = pages.map((p, idx) => ({
        index: idx + 1,
        width: Number.parseFloat(p.style.width || '0'),
        height: Number.parseFloat(p.style.height || '0'),
        pageRule: p.style.getPropertyValue('page'),
      }))
      return {
        css: styleEl?.textContent ?? '',
        assignedPages,
      }
    })

    expect(pageRulesAudit.css).toContain('@page {')
    expect(pageRulesAudit.css).toContain('margin: 0;')
    expect(pageRulesAudit.css).toContain('@page wae-word-page-1 {')

    const landscapeDomPages = pageRulesAudit.assignedPages.filter((p) => p.width > p.height)
    const portraitDomPages = pageRulesAudit.assignedPages.filter((p) => p.height > p.width)
    expect(portraitDomPages.length).toBe(16)
    expect(landscapeDomPages.length).toBe(6)
    expect(landscapeDomPages.every((p) => p.pageRule === 'wae-word-page-1')).toBe(true)
    expect(portraitDomPages.every((p) => p.pageRule === '')).toBe(true)

    const pdfBuffer = await page.pdf({
      preferCSSPageSize: true,
      printBackground: true,
    })

    const mupdf = await import('mupdf')
    const pdfDoc = mupdf.Document.openDocument(pdfBuffer, 'application/pdf')
    try {
      expect(pdfDoc.countPages()).toBe(MULTI_SECTION_TOTAL_PAGES)

      for (let i = 0; i < MULTI_SECTION_TOTAL_PAGES; i += 1) {
        const pdfPage = pdfDoc.loadPage(i)
        const [x0, y0, x1, y1] = pdfPage.getBounds()
        const widthPt = x1 - x0
        const heightPt = y1 - y0
        const pageNum = i + 1
        const text = pdfPage.toStructuredText('').asText()

        if (pageNum >= 9 && pageNum <= 14) {
          // A4 landscape: ~841.89pt x 595.28pt
          expect(widthPt, `page ${pageNum} should be A4 landscape width`).toBeGreaterThan(835)
          expect(widthPt, `page ${pageNum} should be A4 landscape width`).toBeLessThan(850)
          expect(heightPt, `page ${pageNum} should be A4 landscape height`).toBeGreaterThan(590)
          expect(heightPt, `page ${pageNum} should be A4 landscape height`).toBeLessThan(602)
          expect(text).toContain(`Landscape A4 page ${pageNum} left`)
          expect(text).toContain(`RIGHT-EDGE-${pageNum}`)
        } else {
          // A4 portrait: ~595.28pt x 841.89pt
          expect(widthPt, `page ${pageNum} should be A4 portrait width`).toBeGreaterThan(590)
          expect(widthPt, `page ${pageNum} should be A4 portrait width`).toBeLessThan(602)
          expect(heightPt, `page ${pageNum} should be A4 portrait height`).toBeGreaterThan(835)
          expect(heightPt, `page ${pageNum} should be A4 portrait height`).toBeLessThan(850)
          expect(text).toContain(`Portrait A4 page ${pageNum} marker`)
        }
      }

      if (process.env.WAE_PRINT_PDF_RENDER_DIR) {
        const outDir = process.env.WAE_PRINT_PDF_RENDER_DIR
        fs.mkdirSync(outDir, { recursive: true })
        for (const pageNum of [1, 9, 15]) {
          const pixmap = pdfDoc.loadPage(pageNum - 1).toPixmap(
            mupdf.Matrix.scale(1.5, 1.5),
            mupdf.ColorSpace.DeviceRGB,
            false,
            true,
          )
          fs.writeFileSync(`${outDir}/multi-section-page-${pageNum}.png`, pixmap.asPNG())
        }
      }
    } finally {
      pdfDoc.destroy()
    }

    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
    await page.emulateMedia({ media: 'screen' })

    await expect.poll(async () => page.locator('.superdoc-page').count(), { timeout: 10_000 }).toBeLessThan(MULTI_SECTION_TOTAL_PAGES)
    await expect(page.locator('style[data-word-print-page-rules="true"]')).toHaveCount(0)
    const remainingInlinePage = await page.evaluate(() => {
      return Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page'))
        .some((p) => p.style.getPropertyValue('page') !== '')
    })
    expect(remainingInlinePage).toBe(false)
  })

  test('prints white paper and transparent containers when eye-care mode is active', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(90_000))
    await page.setViewportSize({ width: 1280, height: 800 })
    await installDesktopMock(page)
    await page.goto('/')

    const layout = page.locator('.word-document-layout')
    await expect(layout).toBeVisible({ timeout: 30_000 })
    await expect(page.locator('.superdoc-page').first()).toBeVisible({ timeout: 30_000 })

    const eyeCareBtn = page.getByTestId('word-eye-care')
    await expect(eyeCareBtn).toBeVisible({ timeout: 10_000 })
    await eyeCareBtn.click()
    await expect(page.locator('.word-editor-panel')).toHaveAttribute('data-word-eye-care', 'true')

    // Confirm green eye-care tint is active on screen before printing.
    const screenColors = await page.evaluate(() => {
      const container = document.querySelector<HTMLElement>('.superdoc-editor-container')
      const firstPage = document.querySelector<HTMLElement>('.superdoc-page')
      return {
        containerBg: container ? window.getComputedStyle(container).backgroundColor : null,
        pageBg: firstPage ? window.getComputedStyle(firstPage).backgroundColor : null,
      }
    })
    expect(screenColors.containerBg).toBe('rgb(185, 215, 189)') // #b9d7bd
    expect(screenColors.pageBg).toBe('rgb(207, 232, 210)') // #cfe8d2

    await page.emulateMedia({ media: 'print' })
    await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')))
    await expect(page.locator('.superdoc-page')).toHaveCount(TOTAL_PAGES, { timeout: 10_000 })

    const printColors = await page.evaluate(() => {
      const container = document.querySelector<HTMLElement>('.superdoc-editor-container')
      const subDoc = document.querySelector<HTMLElement>('.superdoc__sub-document')
      const pages = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page'))
      return {
        containerBg: container ? window.getComputedStyle(container).backgroundColor : null,
        subDocBg: subDoc ? window.getComputedStyle(subDoc).backgroundColor : null,
        allPagesWhite: pages.length > 0 && pages.every((p) => window.getComputedStyle(p).backgroundColor === 'rgb(255, 255, 255)'),
        firstPageBg: pages[0] ? window.getComputedStyle(pages[0]).backgroundColor : null,
      }
    })
    expect(printColors.containerBg).toBe('rgba(0, 0, 0, 0)')
    expect(printColors.subDocBg).toBe('rgba(0, 0, 0, 0)')
    expect(printColors.firstPageBg).toBe('rgb(255, 255, 255)')
    expect(printColors.allPagesWhite).toBe(true)

    const pdfBuffer = await page.pdf({
      preferCSSPageSize: true,
      printBackground: true,
    })
    const mupdf = await import('mupdf')
    const pdfDoc = mupdf.Document.openDocument(pdfBuffer, 'application/pdf')
    try {
      expect(pdfDoc.countPages()).toBe(TOTAL_PAGES)
      const pixmap = pdfDoc.loadPage(0).toPixmap(
        mupdf.Matrix.scale(1.5, 1.5),
        mupdf.ColorSpace.DeviceRGB,
        false,
        true,
      )
      const samples = pixmap.getPixels()
      const width = pixmap.getWidth()
      const height = pixmap.getHeight()
      // Sample paper margins and background areas (top-left, top-right, bottom-center): must be pure white, no green tint.
      const samplePoints = [
        [Math.floor(width * 0.05), Math.floor(height * 0.05)],
        [Math.floor(width * 0.95), Math.floor(height * 0.05)],
        [Math.floor(width * 0.5), Math.floor(height * 0.9)],
      ]
      for (const [x, y] of samplePoints) {
        const offset = (y * width + x) * 3
        expect([samples[offset], samples[offset + 1], samples[offset + 2]]).toEqual([255, 255, 255])
      }

      if (process.env.WAE_PRINT_PDF_RENDER_DIR) {
        const outDir = process.env.WAE_PRINT_PDF_RENDER_DIR
        fs.mkdirSync(outDir, { recursive: true })
        fs.writeFileSync(`${outDir}/eye-care-print-page-1.png`, pixmap.asPNG())
      }
    } finally {
      pdfDoc.destroy()
    }

    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
    await page.emulateMedia({ media: 'screen' })

    // Screen retains eye-care green tint after print finishes.
    const restoredScreenPageBg = await page.evaluate(() => {
      const firstPage = document.querySelector<HTMLElement>('.superdoc-page')
      return firstPage ? window.getComputedStyle(firstPage).backgroundColor : null
    })
    expect(restoredScreenPageBg).toBe('rgb(207, 232, 210)')
  })
})
