import { expect, test, type Page } from './support/browser-acceptance'
import {
  createDisplayNumberParityDocx,
  createMultiSectionBreakAndParityDocx,
} from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

async function installWordDocxMock(page: Page, filePath: string, docxBytes: Uint8Array): Promise<void> {
  const bytes = Array.from(docxBytes)
  await page.addInitScript(({ rawBytes, path }: { rawBytes: number[]; path: string }) => {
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
          openFiles: [{ path, grantId: 'word-grant' }],
          activeFile: path,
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
  }, { rawBytes: bytes, path: filePath })
}

async function readRenderedPages(page: Page) {
  return page.evaluate(() => {
    const pages = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page'))
    return pages.map((pageEl, index) => {
      const rect = pageEl.getBoundingClientRect()
      const text = (pageEl.textContent ?? '').replace(/\s+/g, ' ').trim()
      return {
        index,
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        isLandscape: rect.width > rect.height,
        text,
      }
    })
  })
}

test('continuous section stays on page 1 and landscape oddPage enforces parity with intact w:start and w:titlePg', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const docxBytes = await createMultiSectionBreakAndParityDocx()
  await installWordDocxMock(page, '/mock/multi-section-parity.docx', docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(800)

  // Scroll through pages so virtualized pages hydrate if needed
  await page.evaluate(async () => {
    const scroller = document.querySelector<HTMLElement>('.superdoc-pages-scroll, .superdoc-scroll-container, [data-superdoc-scroll]')
      ?? document.querySelector<HTMLElement>('.superdoc-page')?.parentElement?.parentElement
    if (scroller) {
      for (let y = 0; y <= scroller.scrollHeight; y += 600) {
        scroller.scrollTop = y
        await new Promise((r) => setTimeout(r, 120))
      }
      scroller.scrollTop = 0
    }
  })
  await page.waitForTimeout(400)

  const pages = await readRenderedPages(page)
  expect(pages.length).toBe(4)

  // Page 1 (portrait): Section 0 cover + Section 1 continuous both on page 1 without extra page break
  expect(pages[0].isLandscape).toBe(false)
  expect(pages[0].text).toContain('SECTION-0-COVER')
  expect(pages[0].text).toContain('SECTION-1-CONTINUOUS')

  // Page 2 (portrait): blank parity page preserves outgoing portrait state and has no incoming section content or header
  expect(pages[1].isLandscape).toBe(false)
  expect(pages[1].text).not.toContain('SECTION-2-LANDSCAPE-ODD')
  expect(pages[1].text).not.toContain('CHAPTER-FIRST-HEADER')
  expect(pages[1].text).not.toContain('CHAPTER-DEFAULT-HEADER')

  // Page 3 (landscape): first content page of Section 2 gets w:start="1" and w:titlePg first-page header
  expect(pages[2].isLandscape).toBe(true)
  expect(pages[2].text).toContain('SECTION-2-LANDSCAPE-ODD: Chapter 1 Page 1')
  expect(pages[2].text).toContain('CHAPTER-FIRST-HEADER')
  expect(pages[2].text).toContain('FIRST-PAGE-NUM:1')

  // Page 4 (landscape): second content page of Section 2 gets default header and page number 2
  expect(pages[3].isLandscape).toBe(true)
  expect(pages[3].text).toContain('SECTION-2-LANDSCAPE-ODD: Chapter 1 Page 2')
  expect(pages[3].text).toContain('CHAPTER-DEFAULT-HEADER')
  expect(pages[3].text).toContain('DEFAULT-PAGE-NUM:2')

  if (process.env.WAE_E2E_CAPTURE_DIR) {
    await page.screenshot({ path: `${process.env.WAE_E2E_CAPTURE_DIR}/section-break-parity-page1.png` })
    const thirdPage = page.locator('.superdoc-page').nth(2)
    await thirdPage.scrollIntoViewIfNeeded()
    await page.waitForTimeout(300)
    await page.screenshot({ path: `${process.env.WAE_E2E_CAPTURE_DIR}/section-break-parity-page3-landscape.png` })
  }
})

test('oddPage parity checks effective displayNumber rather than physical page number', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const docxBytes = await createDisplayNumberParityDocx()
  await installWordDocxMock(page, '/mock/display-number-parity.docx', docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(800)

  const pages = await readRenderedPages(page)
  // Section 0 starts at displayNumber=2 (even), so next displayNumber is 3 (odd) -> no blank parity page inserted!
  expect(pages.length).toBe(2)
  expect(pages[0].isLandscape).toBe(false)
  expect(pages[0].text).toContain('DISPLAY-PARITY-S0')
  expect(pages[1].isLandscape).toBe(true)
  expect(pages[1].text).toContain('DISPLAY-PARITY-S1')
})
