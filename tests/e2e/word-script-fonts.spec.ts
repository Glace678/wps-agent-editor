import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { createMultilingualScriptFontsDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

const docxBytesPromise = createMultilingualScriptFontsDocx()

async function installWordDesktopMock(page: Page): Promise<void> {
  const bytes = Array.from(await docxBytesPromise)
  await page.addInitScript((rawBytes: number[]) => {
    const win = window as unknown as {
      __CAPTURED_SAVED_DOCX__?: number[] | null
      __TAURI_INTERNALS__?: unknown
      __TAURI_EVENT_PLUGIN_INTERNALS__?: unknown
    }
    win.__CAPTURED_SAVED_DOCX__ = null

    const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }
    const invoke = async (command: string, args?: unknown): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/multilingual-script-fonts.docx', grantId: 'word-grant' }],
          activeFile: '/mock/multilingual-script-fonts.docx',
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
      if (command === 'documents_save_binary') {
        if (args instanceof Uint8Array) {
          win.__CAPTURED_SAVED_DOCX__ = Array.from(args)
        } else if (args instanceof ArrayBuffer) {
          win.__CAPTURED_SAVED_DOCX__ = Array.from(new Uint8Array(args))
        } else if (Array.isArray(args)) {
          win.__CAPTURED_SAVED_DOCX__ = args.map(Number)
        }
        return null
      }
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

test('multilingual CJK and RTL runs compute script-specific font stacks and preserve distinct w:rFonts on export', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installWordDesktopMock(page)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.locator('.superdoc-text-run').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(600)

  const runs = await page.evaluate(() => {
    return Array.from(document.querySelectorAll<HTMLElement>('.superdoc-text-run')).map((el) => ({
      text: (el.textContent ?? '').trim(),
      computedFontFamily: getComputedStyle(el).fontFamily,
      inlineFontFamily: el.style.fontFamily,
    }))
  })

  const findRun = (needle: string) => runs.find((r) => r.text.includes(needle))

  // 1. Mixed Latin + Chinese + CJK punctuation: Latin first, SimSun East Asian fallback, Arial CS fallback
  const mixedRun = findRun('Bilingual Latin')
  expect(mixedRun, `Missing mixed bilingual run in: ${JSON.stringify(runs)}`).toBeTruthy()
  expect(mixedRun!.computedFontFamily).toContain('Times New Roman')
  expect(mixedRun!.computedFontFamily).toContain('SimSun')
  expect(mixedRun!.computedFontFamily).toContain('Arial')
  expect(mixedRun!.computedFontFamily.indexOf('Times New Roman')).toBeLessThan(
    mixedRun!.computedFontFamily.indexOf('SimSun'),
  )

  // 2. Pure CJK + CJK punctuation: SimSun leads the computed font-family stack
  const pureCjkRun = findRun('纯中文段落')
  expect(pureCjkRun, `Missing pure CJK run in: ${JSON.stringify(runs)}`).toBeTruthy()
  expect(pureCjkRun!.computedFontFamily).toContain('SimSun')
  expect(pureCjkRun!.computedFontFamily.indexOf('SimSun')).toBeLessThan(
    pureCjkRun!.computedFontFamily.indexOf('Times New Roman'),
  )

  // 3. Theme-based CJK run: resolves minorHAnsi -> Calibri and minorEastAsia -> <a:font script="Hans"> KaiTi
  const themeCjkRun = findRun('Theme CJK')
  expect(themeCjkRun, `Missing theme CJK run in: ${JSON.stringify(runs)}`).toBeTruthy()
  expect(themeCjkRun!.computedFontFamily).toContain('Calibri')
  expect(themeCjkRun!.computedFontFamily).toContain('KaiTi')
  expect(themeCjkRun!.computedFontFamily).toContain('Tahoma')

  // 4. Arabic RTL run: declares w:cs="Arial" and computes Arial ahead of Times New Roman
  const arabicRun = findRun('مرحبا')
  expect(arabicRun, `Missing Arabic run in: ${JSON.stringify(runs)}`).toBeTruthy()
  expect(arabicRun!.computedFontFamily).toContain('Arial')
  expect(arabicRun!.computedFontFamily.indexOf('Arial')).toBeLessThan(
    arabicRun!.computedFontFamily.indexOf('Times New Roman'),
  )

  // 5. Hebrew RTL run with w:cstheme="minorBidi": resolves theme CS font (Tahoma) ahead of Calibri
  const hebrewRun = findRun('שלום')
  expect(hebrewRun, `Missing Hebrew run in: ${JSON.stringify(runs)}`).toBeTruthy()
  expect(hebrewRun!.computedFontFamily).toContain('Tahoma')
  expect(hebrewRun!.computedFontFamily.indexOf('Tahoma')).toBeLessThan(
    hebrewRun!.computedFontFamily.indexOf('Calibri'),
  )

  if (process.env.WAE_SCRIPT_FONTS_SCREENSHOT_PATH) {
    await page.locator('.superdoc-page').first().screenshot({
      path: process.env.WAE_SCRIPT_FONTS_SCREENSHOT_PATH,
    })
  }

  // 6. Trigger save (Ctrl+S) and inspect exported DOCX word/document.xml for distinct w:rFonts slots
  await page.locator('.superdoc-text-run').first().click()
  await page.keyboard.press('Control+s')

  await expect.poll(
    async () => page.evaluate(() => {
      const saved = (window as unknown as { __CAPTURED_SAVED_DOCX__?: number[] | null }).__CAPTURED_SAVED_DOCX__
      return saved ? saved.length : 0
    }),
    { timeout: 15_000, message: 'Expected Ctrl+S to invoke documents_save_binary with exported DOCX bytes' },
  ).toBeGreaterThan(0)

  const savedBytes = await page.evaluate(() => {
    return (window as unknown as { __CAPTURED_SAVED_DOCX__: number[] }).__CAPTURED_SAVED_DOCX__
  })
  const exportedZip = await JSZip.loadAsync(Uint8Array.from(savedBytes))
  const exportedDocXml = await exportedZip.file('word/document.xml')?.async('string')
  expect(exportedDocXml).toBeTruthy()

  // Extract the exported <w:r> containing "Bilingual Latin" and verify all 4 w:rFonts slots remain distinct
  const mixedRunMatch = exportedDocXml!.match(/<w:r\b[^>]*>[\s\S]*?Bilingual Latin[\s\S]*?<\/w:r>/)
  expect(mixedRunMatch, `Expected Bilingual Latin run in exported document.xml: ${exportedDocXml}`).toBeTruthy()
  const rFontsMatch = mixedRunMatch![0].match(/<w:rFonts\b[^>]*\/>/)
  expect(rFontsMatch, `Expected <w:rFonts> in exported bilingual run: ${mixedRunMatch![0]}`).toBeTruthy()
  const rFontsTag = rFontsMatch![0]
  expect(rFontsTag).toContain('w:ascii="Times New Roman"')
  expect(rFontsTag).toContain('w:hAnsi="Times New Roman"')
  expect(rFontsTag).toContain('w:eastAsia="SimSun"')
  expect(rFontsTag).toContain('w:cs="Arial"')
})
