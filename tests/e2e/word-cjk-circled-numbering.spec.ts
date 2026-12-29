import path from 'node:path'
import { expect, test, type Page } from './support/browser-acceptance'
import { createCjkCircledNumberingDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

async function installWordDesktopMock(page: Page, docxBytes: Uint8Array, filePath: string): Promise<void> {
  const bytes = Array.from(docxBytes)
  await page.addInitScript(({ rawBytes, docPath }: { rawBytes: number[]; docPath: string }) => {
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
          openFiles: [{ path: docPath, grantId: 'word-grant' }],
          activeFile: docPath,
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
  }, { rawBytes: bytes, docPath: filePath })
}

test('East Asian and circled ordered lists, circled footnotes, and Chinese page numbers render accurately', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const docxBytes = await createCjkCircledNumberingDocx({
    footnoteNumFmt: 'decimalEnclosedCircle',
    pageNumFmt: 'chineseCounting',
  })
  await installWordDesktopMock(page, docxBytes, '/mock/cjk-circled-numbering.docx')
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForFunction(() => {
    const pages = document.querySelectorAll('.superdoc-page')
    return pages.length >= 2 && (pages[0]?.textContent ?? '').includes('第一条脚注说明文本')
  }, { timeout: 30_000 })
  await page.waitForTimeout(500)

  // Ensure page 2 is materialized in virtualized view
  await page.locator('.superdoc-page').nth(1).scrollIntoViewIfNeeded()
  await page.waitForFunction(() => {
    const p2 = document.querySelectorAll('.superdoc-page')[1]
    return Boolean(p2 && (p2.textContent ?? '').includes('第二页正文内容'))
  }, { timeout: 30_000 })
  await page.waitForTimeout(300)

  const page2FooterText = await page.evaluate(() => {
    const p2 = document.querySelectorAll<HTMLElement>('.superdoc-page')[1]
    return (p2?.textContent ?? '').replace(/\s+/g, ' ').trim()
  })

  // Scroll back to page 1 to inspect lists, footnotes, and page 1 footer
  await page.locator('.superdoc-page').first().scrollIntoViewIfNeeded()
  await page.waitForTimeout(300)

  const page1Snapshot = await page.evaluate(() => {
    const p1 = document.querySelector<HTMLElement>('.superdoc-page')
    if (!p1) return null
    const lines = Array.from(p1.querySelectorAll<HTMLElement>('.superdoc-line'))
      .map((el) => (el.textContent ?? '').trim())
      .filter((t) => t.length > 0)
    const listItems = Array.from(p1.querySelectorAll<HTMLElement>('.superdoc-list-item, [data-list-marker], .superdoc-line'))
      .map((el) => (el.textContent ?? '').trim())
      .filter((t) => t.length > 0)
    const fullText = (p1.textContent ?? '').replace(/\s+/g, ' ').trim()
    return { lines, listItems, fullText }
  })

  expect(page1Snapshot).not.toBeNull()
  if (!page1Snapshot) return

  const { fullText, lines } = page1Snapshot

  // 1. Verify all East Asian & circled ordered list markers, unknown fallback, none, and decimal control
  const expectedListMarkers: Array<[string, string]> = [
    ['一、', '中文计数项A'],
    ['二、', '中文计数项B'],
    ['（一）', '千位计数项A'],
    ['（二）', '千位计数项B'],
    ['壹、', '中文大写项A'],
    ['贰、', '中文大写项B'],
    ['甲、', '天干编号项A'],
    ['乙、', '天干编号项B'],
    ['子、', '地支编号项A'],
    ['丑、', '地支编号项B'],
    ['①', '带圈数字项A'],
    ['②', '带圈数字项B'],
    ['１、', '全角数字项A'],
    ['２、', '全角数字项B'],
    ['1.', '未知格式项A'],
    ['2.', '未知格式项B'],
    ['1.', '对照数字项A'],
    ['2.', '对照数字项B'],
  ]

  for (const [marker, label] of expectedListMarkers) {
    const matchingLine = lines.find((line) => line.includes(label))
    expect(
      matchingLine,
      `Expected a rendered line for ${label} with marker ${JSON.stringify(marker)}, got lines: ${JSON.stringify(lines)}`,
    ).toBeTruthy()
    expect(
      matchingLine?.includes(marker) || fullText.includes(`${marker} ${label}`) || fullText.includes(`${marker}${label}`),
      `Expected marker ${JSON.stringify(marker)} for ${label}, got line: ${JSON.stringify(matchingLine)}, fullText: ${JSON.stringify(fullText)}`,
    ).toBe(true)
  }

  // Verify w:numFmt="none" renders empty marker (no leading "1." or "2.")
  const noneLineA = lines.find((line) => line.includes('无编号格式项A'))
  expect(noneLineA).toBeTruthy()
  expect(noneLineA).toBe('无编号格式项A')

  // 2. Verify circled footnotes in both body reference area and page-bottom footnote area
  expect(fullText).toContain('正文引注甲①与正文引注乙②')
  const footnoteLine1 = lines.find((line) => line.includes('第一条脚注说明文本'))
  const footnoteLine2 = lines.find((line) => line.includes('第二条脚注说明文本'))
  expect(footnoteLine1, `Expected footnote 1 line with ①, got: ${JSON.stringify(lines)}`).toContain('①')
  expect(footnoteLine2, `Expected footnote 2 line with ②, got: ${JSON.stringify(lines)}`).toContain('②')

  // 3. Verify Chinese page numbers in footer across pages 1 and 2
  expect(fullText, `Expected page 1 footer to render Chinese page number '第 一 页', got: ${JSON.stringify(fullText)}`).toContain('第 一 页')
  expect(page2FooterText, `Expected page 2 footer to render Chinese page number '第 二 页', got: ${JSON.stringify(page2FooterText)}`).toContain('第 二 页')

  if (process.env.WAE_NUMBERING_SCREENSHOT_DIR) {
    await page.setViewportSize({ width: 1366, height: 1300 })
    await page.locator('.superdoc-page').first().scrollIntoViewIfNeeded()
    await page.waitForTimeout(250)
    await page.locator('.superdoc-page').first().screenshot({
      path: path.join(process.env.WAE_NUMBERING_SCREENSHOT_DIR, 'cjk-circled-numbering-page1.png'),
    })
    await page.locator('.superdoc-page').nth(1).scrollIntoViewIfNeeded()
    await page.waitForTimeout(250)
    await page.locator('.superdoc-page').nth(1).screenshot({
      path: path.join(process.env.WAE_NUMBERING_SCREENSHOT_DIR, 'cjk-circled-numbering-page2.png'),
    })
  }
})

test('Chicago footnotes and PAGE field format switches (CHINESENUM2) render accurately', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const docxBytes = await createCjkCircledNumberingDocx({
    footnoteNumFmt: 'chicago',
    pageNumFmt: 'decimal',
    footerPageInstr: 'PAGE \\* CHINESENUM2',
  })
  await installWordDesktopMock(page, docxBytes, '/mock/chicago-and-field-switch.docx')
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForFunction(() => {
    const pages = document.querySelectorAll('.superdoc-page')
    return pages.length >= 2 && (pages[0]?.textContent ?? '').includes('第一条脚注说明文本')
  }, { timeout: 30_000 })
  await page.waitForTimeout(400)

  const page1Snapshot = await page.evaluate(() => {
    const p1 = document.querySelector<HTMLElement>('.superdoc-page')
    if (!p1) return null
    const lines = Array.from(p1.querySelectorAll<HTMLElement>('.superdoc-line'))
      .map((el) => (el.textContent ?? '').trim())
      .filter((t) => t.length > 0)
    const fullText = (p1.textContent ?? '').replace(/\s+/g, ' ').trim()
    return { lines, fullText }
  })

  expect(page1Snapshot).not.toBeNull()
  if (!page1Snapshot) return

  // Chicago footnote symbols: 1 -> *, 2 -> †
  expect(page1Snapshot.fullText).toContain('正文引注甲*与正文引注乙†')
  const fn1 = page1Snapshot.lines.find((l) => l.includes('第一条脚注说明文本'))
  const fn2 = page1Snapshot.lines.find((l) => l.includes('第二条脚注说明文本'))
  expect(fn1).toContain('*')
  expect(fn2).toContain('†')

  // PAGE \* CHINESENUM2 -> 壹 on page 1
  expect(page1Snapshot.fullText).toContain('第 壹 页')
})
