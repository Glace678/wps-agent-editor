import { expect, test, type Page } from './support/browser-acceptance'
import { createRtlAlignmentAndTabsDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

const docxBytesPromise = createRtlAlignmentAndTabsDocx()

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
          openFiles: [{ path: '/mock/rtl-alignment-and-tabs.docx', grantId: 'word-grant' }],
          activeFile: '/mock/rtl-alignment-and-tabs.docx',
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

test('RTL visual alignment stays unflipped and RTL tab-stop columns and leaders mirror from the right edge', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installWordDesktopMock(page)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.locator('.superdoc-line').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(500)

  const report = await page.evaluate(() => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')
    if (!pageEl) return null
    const pageRect = pageEl.getBoundingClientRect()
    const lines = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line'))
    const findLine = (needle: string) => lines.find((el) => (el.textContent ?? '').includes(needle))

    const inspectAlignment = (needle: string) => {
      const el = findLine(needle)
      if (!el) return null
      const style = window.getComputedStyle(el)
      return {
        textAlign: style.textAlign,
        direction: style.direction,
        dir: el.getAttribute('dir'),
      }
    }

    const inspectTabLine = (needle: string, secondToken: string) => {
      const el = findLine(needle)
      if (!el) return null
      const lineRect = el.getBoundingClientRect()
      const spans = Array.from(el.querySelectorAll<HTMLElement>('span')).filter(
        (span) => (span.textContent ?? '').trim().length > 0,
      )
      const col1 = spans.find((span) => (span.textContent ?? '').includes(needle))
      const col2 = spans.find((span) => (span.textContent ?? '').includes(secondToken))
      const leader = el.querySelector<HTMLElement>('.superdoc-leader')
      if (!col1 || !col2 || !leader) {
        return {
          foundCol1: Boolean(col1),
          foundCol2: Boolean(col2),
          foundLeader: Boolean(leader),
        }
      }
      const r1 = col1.getBoundingClientRect()
      const r2 = col2.getBoundingClientRect()
      const rl = leader.getBoundingClientRect()
      return {
        foundCol1: true,
        foundCol2: true,
        foundLeader: true,
        lineLeft: Math.round(lineRect.left * 10) / 10,
        lineRight: Math.round(lineRect.right * 10) / 10,
        col1InlineRight: col1.style.right,
        col1InlineLeft: col1.style.left,
        col2InlineRight: col2.style.right,
        col2InlineLeft: col2.style.left,
        leaderInlineRight: leader.style.right,
        leaderInlineLeft: leader.style.left,
        col1Left: Math.round(r1.left * 10) / 10,
        col1Right: Math.round(r1.right * 10) / 10,
        col2Left: Math.round(r2.left * 10) / 10,
        col2Right: Math.round(r2.right * 10) / 10,
        leaderLeft: Math.round(rl.left * 10) / 10,
        leaderRight: Math.round(rl.right * 10) / 10,
        leaderWidth: Math.round(rl.width * 10) / 10,
      }
    }

    return {
      pageLeft: Math.round(pageRect.left * 10) / 10,
      pageRight: Math.round(pageRect.right * 10) / 10,
      arabicRight: inspectAlignment('ARABIC_EXPLICIT_RIGHT'),
      arabicLeft: inspectAlignment('ARABIC_EXPLICIT_LEFT'),
      hebrewDefault: inspectAlignment('HEBREW_DEFAULT_RTL'),
      ltrLeft: inspectAlignment('LTR_EXPLICIT_LEFT'),
      ltrRight: inspectAlignment('LTR_EXPLICIT_RIGHT'),
      rtlTab: inspectTabLine('RTL_TAB_COL1', '123.45'),
      rtlIndentTab: inspectTabLine('RTL_INDENT_TAB', '9876.50'),
    }
  })

  expect(report).not.toBeNull()
  if (!report) return

  // 1. Visual alignment assertions
  expect(report.arabicRight).toEqual({ textAlign: 'right', direction: 'rtl', dir: 'rtl' })
  expect(report.arabicLeft).toEqual({ textAlign: 'left', direction: 'rtl', dir: 'rtl' })
  expect(report.hebrewDefault).toEqual({ textAlign: 'right', direction: 'rtl', dir: 'rtl' })
  expect(report.ltrLeft?.textAlign).toBe('left')
  expect(report.ltrRight?.textAlign).toBe('right')

  // 2. Mirrored RTL tab-stop columns and leaders
  expect(report.rtlTab?.foundCol1).toBe(true)
  expect(report.rtlTab?.foundCol2).toBe(true)
  expect(report.rtlTab?.foundLeader).toBe(true)
  if (report.rtlTab && 'col1Left' in report.rtlTab && report.rtlTab.col1Left !== undefined) {
    expect(report.rtlTab.col1InlineRight).not.toBe('')
    expect(report.rtlTab.col1InlineLeft).toBe('')
    expect(report.rtlTab.col2InlineRight).not.toBe('')
    expect(report.rtlTab.col2InlineLeft).toBe('')
    expect(report.rtlTab.leaderInlineRight).not.toBe('')
    expect(report.rtlTab.leaderInlineLeft).toBe('')
    // In RTL, column 1 starts at the right edge and sits strictly to the right of column 2.
    expect(report.rtlTab.col1Left).toBeGreaterThan(report.rtlTab.col2Right)
    // Leader spans between column 2 and column 1.
    expect(report.rtlTab.leaderWidth).toBeGreaterThan(20)
    expect(report.rtlTab.leaderRight).toBeLessThanOrEqual(report.rtlTab.col1Left + 2)
    expect(report.rtlTab.leaderLeft).toBeGreaterThanOrEqual(report.rtlTab.col2Right - 2)
    // Neither column overflows the line margins.
    expect(report.rtlTab.col2Left).toBeGreaterThanOrEqual(report.rtlTab.lineLeft - 1)
    expect(report.rtlTab.col1Right).toBeLessThanOrEqual(report.rtlTab.lineRight + 1)
  }

  // 3. RTL paragraph with right/start indent + hanging indent + mixed LTR numbers
  expect(report.rtlIndentTab?.foundCol1).toBe(true)
  expect(report.rtlIndentTab?.foundCol2).toBe(true)
  expect(report.rtlIndentTab?.foundLeader).toBe(true)
  if (report.rtlIndentTab && 'col1Left' in report.rtlIndentTab && report.rtlIndentTab.col1Left !== undefined) {
    expect(report.rtlIndentTab.col1Left).toBeGreaterThan(report.rtlIndentTab.col2Right)
    expect(report.rtlIndentTab.col2Left).toBeGreaterThanOrEqual(report.rtlIndentTab.lineLeft - 1)
    expect(report.rtlIndentTab.col1Right).toBeLessThanOrEqual(report.rtlIndentTab.lineRight + 1)
  }

  if (process.env.WAE_RTL_SCREENSHOT_PATH) {
    await page.locator('.superdoc-page').first().screenshot({
      path: process.env.WAE_RTL_SCREENSHOT_PATH,
    })
  }
})
