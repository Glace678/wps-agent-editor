import { expect, test, type Page } from './support/browser-acceptance'
import { createCjkWrappingDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

const docxBytesPromise = createCjkWrappingDocx()

const KINSOKU_NO_START = new Set(Array.from('、。，．：；？！）】〕』」》〉｝］”’'))
const KINSOKU_NO_END = new Set(Array.from('（【〔『「《〈｛［“‘'))

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0
      if (next < 0xDC00 || next > 0xDFFF) return true
      i += 1
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      return true
    }
  }
  return false
}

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
          openFiles: [{ path: '/mock/cjk-wrapping.docx', grantId: 'word-grant' }],
          activeFile: '/mock/cjk-wrapping.docx',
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

test('CJK text wraps at character boundaries, obeys kinsoku rules, and preserves surrogate pairs', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installWordDesktopMock(page)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(600)

  const lines = await page.evaluate(() => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')
    if (!pageEl) return []
    return Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line'))
      .map((el) => (el.textContent ?? '').trim())
      .filter((text) => text.length > 0)
  })

  expect(lines.length).toBeGreaterThanOrEqual(8)

  // 1. Mixed Latin + CJK: the line containing "before" must also carry CJK characters on the same line
  //    rather than leaving a wide ragged gap by pushing the entire CJK phrase onto the next line.
  const beforeLine = lines.find((line) => line.includes('before'))
  expect(beforeLine, `Expected a line containing 'before', got: ${JSON.stringify(lines)}`).toBeTruthy()
  expect(
    /[\u4e00-\u9fff]/.test(beforeLine ?? ''),
    `Expected CJK characters to start on the same line after 'before', got: ${JSON.stringify(beforeLine)}`,
  )

  // The ASCII word 'superdoc' inside the mixed CJK token must not be split mid-word across lines.
  const combinedText = lines.join('\n')
  expect(combinedText).toContain('superdoc')
  const lineWithSuperdoc = lines.find((line) => line.includes('superdoc'))
  expect(lineWithSuperdoc, `Expected 'superdoc' to remain intact on one line, got: ${JSON.stringify(lines)}`).toBeTruthy()

  // 2. Kinsoku paragraph: no line starts with prohibited closing punctuation and no line ends with prohibited opening punctuation.
  const kinsokuStartIdx = lines.findIndex((line) => line.startsWith('禁则测试段落'))
  const noKinsokuStartIdx = lines.findIndex((line) => line.startsWith('关闭禁则测试'))
  expect(kinsokuStartIdx).toBeGreaterThanOrEqual(0)
  expect(noKinsokuStartIdx).toBeGreaterThan(kinsokuStartIdx)

  const kinsokuLines = lines.slice(kinsokuStartIdx, noKinsokuStartIdx)
  expect(kinsokuLines.length).toBeGreaterThanOrEqual(2)
  for (const line of kinsokuLines) {
    const chars = Array.from(line)
    expect(
      KINSOKU_NO_START.has(chars[0]),
      `Kinsoku line-start violation on line: ${JSON.stringify(line)} (all: ${JSON.stringify(kinsokuLines)})`,
    ).toBe(false)
    expect(
      KINSOKU_NO_END.has(chars[chars.length - 1]),
      `Kinsoku line-end violation on line: ${JSON.stringify(line)} (all: ${JSON.stringify(kinsokuLines)})`,
    ).toBe(false)
  }

  // 3. Surrogate pair integrity: no line in the document may contain lone UTF-16 surrogates,
  //    and emoji + CJK Extension B characters must be preserved intact across any wrap boundary.
  for (const line of lines) {
    expect(hasLoneSurrogate(line), `Found lone UTF-16 surrogate in rendered line: ${JSON.stringify(line)}`).toBe(false)
  }
  expect(lines.join('')).toContain('😀🎉🚀𠀀𠀁𠀂')

  if (process.env.WAE_CJK_SCREENSHOT_PATH) {
    await page.locator('.superdoc-page').first().screenshot({
      path: process.env.WAE_CJK_SCREENSHOT_PATH,
    })
  }
})
