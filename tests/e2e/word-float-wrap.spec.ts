import { expect, test, type Page } from './support/browser-acceptance'
import { createRightAlignedFloatDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

const docxBytesPromise = createRightAlignedFloatDocx()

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
          openFiles: [{ path: '/mock/right-float-wrap.docx', grantId: 'word-grant' }],
          activeFile: '/mock/right-float-wrap.docx',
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

test('body text wrapping around a right-aligned floating image has zero horizontal overlap', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installWordDesktopMock(page)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.locator('.superdoc-page img').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(500)

  const layout = await page.evaluate(() => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')
    const floatImg = pageEl?.querySelector<HTMLImageElement>('img')
    if (!pageEl || !floatImg) return null
    const pageRect = pageEl.getBoundingClientRect()
    const floatRect = floatImg.getBoundingClientRect()

    const lines = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line'))
      .filter((el) => (el.textContent ?? '').trim().length > 0)
      .map((el) => {
        const range = document.createRange()
        range.selectNodeContents(el)
        const textRect = range.getBoundingClientRect()
        const boxRect = el.getBoundingClientRect()
        const right = Math.max(textRect.right, boxRect.right)
        const left = Math.min(textRect.left, boxRect.left)
        return {
          text: (el.textContent ?? '').trim().slice(0, 48),
          top: boxRect.top,
          bottom: boxRect.bottom,
          left,
          right,
          textRight: textRect.right,
          width: boxRect.width,
          textWidth: textRect.width,
        }
      })

    const adjacentLines = lines.filter(
      (line) => line.bottom > floatRect.top + 1 && line.top < floatRect.bottom - 1,
    )
    const overlaps = adjacentLines
      .filter((line) => line.textRight > floatRect.left + 1)
      .map((line) => ({
        text: line.text,
        textRight: Math.round(line.textRight * 10) / 10,
        floatLeft: Math.round(floatRect.left * 10) / 10,
        overlapPx: Math.round((line.textRight - floatRect.left) * 10) / 10,
      }))

    return {
      pageWidth: Math.round(pageRect.width),
      floatLeft: Math.round(floatRect.left * 10) / 10,
      floatRight: Math.round(floatRect.right * 10) / 10,
      floatWidth: Math.round(floatRect.width * 10) / 10,
      floatHeight: Math.round(floatRect.height * 10) / 10,
      totalLines: lines.length,
      adjacentLineCount: adjacentLines.length,
      maxAdjacentTextWidth: Math.round(Math.max(0, ...adjacentLines.map((l) => l.textWidth)) * 10) / 10,
      overlaps,
    }
  })

  expect(layout).not.toBeNull()
  if (!layout) return

  expect(layout.floatWidth).toBeGreaterThanOrEqual(190)
  expect(layout.adjacentLineCount).toBeGreaterThanOrEqual(3)
  expect(layout.overlaps, `Expected zero overlap with right-aligned float, got: ${JSON.stringify(layout)}`).toEqual([])

  if (process.env.WAE_FLOAT_SCREENSHOT_PATH) {
    await page.locator('.superdoc-page').first().screenshot({
      path: process.env.WAE_FLOAT_SCREENSHOT_PATH,
    })
  }
})
