import { expect, test, type Page } from './support/browser-acceptance'
import { createCjkTextAlignmentDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

async function installWordDesktopMock(page: Page, docxBytes: Uint8Array): Promise<void> {
  const bytes = Array.from(docxBytes)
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
      if (command === 'plugin:event|listen') {
        return 1
      }
      if (command === 'plugin:event|unlisten') {
        return null
      }
      if (command === 'files_get_home') {
        return { path: '/mock/home', grantId: 'home-grant' }
      }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/cjk-text-alignment.docx', grantId: 'word-grant' }],
          activeFile: '/mock/cjk-text-alignment.docx',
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
      if (command === 'documents_read_file') {
        return Uint8Array.from(rawBytes)
      }
      if (command === 'providers_auth_status') {
        return {}
      }
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }
      if ([
        'files_list', 'files_search', 'files_get_recent', 'agents_list',
        'agents_conversations_list', 'providers_list', 'documents_list_fonts',
        'app_take_startup_files', 'app_take_recovery_notices',
      ].includes(command)) {
        return []
      }
      return { success: true }
    }
    Object.assign(window, {
      __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback() {} },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  }, bytes)
}

interface SpanMeasure {
  text: string
  top: number
  bottom: number
  height: number
  verticalAlign: string
  inlineVerticalAlign: string
  position: string
}

test('段落 w:textAlignment 在混排字号行内渲染与显式上下标优先级正确映射', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createCjkTextAlignmentDocx()
  await installWordDesktopMock(page, docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(800)

  const measures = await page.evaluate(() => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')
    if (!pageEl) {
      return null
    }
    const spans = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-text-run'))
    const byText: Record<string, SpanMeasure> = {}
    for (const span of spans) {
      const text = (span.textContent ?? '').trim()
      if (!text) {
        continue
      }
      const rect = span.getBoundingClientRect()
      const computed = window.getComputedStyle(span)
      byText[text] = {
        text,
        top: rect.top,
        bottom: rect.bottom,
        height: rect.height,
        verticalAlign: computed.verticalAlign,
        inlineVerticalAlign: span.style.verticalAlign,
        position: computed.position,
      }
    }
    return byText
  })

  expect(measures).not.toBeNull()
  if (!measures) {
    return
  }

  const getOffset = (bigTag: string, smallTag: string) => {
    const big = measures[bigTag]
    const small = measures[smallTag]
    expect(big, `Missing span ${bigTag} in ${Object.keys(measures).join(', ')}`).toBeDefined()
    expect(small, `Missing span ${smallTag} in ${Object.keys(measures).join(', ')}`).toBeDefined()
    return {
      topOffset: small.top - big.top,
      bottomOffset: small.bottom - big.bottom,
      verticalAlign: small.verticalAlign,
      inlineVerticalAlign: small.inlineVerticalAlign,
      position: small.position,
    }
  }

  const topMetric = getOffset('大字TOP', '小字TOP')
  const centerMetric = getOffset('大字CENTER', '小字CENTER')
  const baselineMetric = getOffset('大字BASELINE', '小字BASELINE')
  const bottomMetric = getOffset('大字BOTTOM', '小字BOTTOM')

  // 1. 4 个段落内小字 span 的计算样式 verticalAlign 分别为 top、middle、baseline、bottom
  expect(topMetric.verticalAlign).toBe('top')
  expect(centerMetric.verticalAlign).toBe('middle')
  expect(baselineMetric.verticalAlign).toBe('baseline')
  expect(bottomMetric.verticalAlign).toBe('bottom')

  // 2. 相对同行大字 span 的顶部偏移严格递增: top < center < baseline < bottom
  expect(topMetric.topOffset).toBeLessThan(centerMetric.topOffset)
  expect(centerMetric.topOffset).toBeLessThan(baselineMetric.topOffset)
  expect(baselineMetric.topOffset).toBeLessThan(bottomMetric.topOffset)

  // 3. 对照段落（w:textAlignment="top"）内显式上标/下标保持像素级垂直偏移，不被段落 top 对齐覆写
  const ctrlNormal = getOffset('大字CTRL', '普通CTRL')
  const ctrlSup = getOffset('大字CTRL', '上标CTRL')
  const ctrlSub = getOffset('大字CTRL', '下标CTRL')

  expect(ctrlNormal.verticalAlign).toBe('top')
  expect(ctrlSup.inlineVerticalAlign).toMatch(/px$/)
  expect(parseFloat(ctrlSup.inlineVerticalAlign)).toBeGreaterThan(0)
  expect(ctrlSub.inlineVerticalAlign).toMatch(/^-?\d+(\.\d+)?px$/)
  expect(parseFloat(ctrlSub.inlineVerticalAlign)).toBeLessThan(0)
  expect(ctrlSup.topOffset).toBeLessThan(ctrlSub.topOffset)

  // 4. 制表位绝对定位行（renderExplicitlyPositionedRuns）下 top 与 bottom 的纵坐标正确拉开
  const tabTopMetric = getOffset('大字TABTOP', '小字TABTOP')
  const tabBotMetric = getOffset('大字TABBOT', '小字TABBOT')
  expect(tabTopMetric.position).toBe('absolute')
  expect(tabBotMetric.position).toBe('absolute')
  expect(tabTopMetric.topOffset).toBeLessThan(tabBotMetric.topOffset - 15)

  const screenshotPath = process.env.WAE_TEXT_ALIGNMENT_SCREENSHOT
  if (screenshotPath) {
    await page.locator('.superdoc-page').first().screenshot({ path: screenshotPath })
    console.log(JSON.stringify({
      topMetric,
      centerMetric,
      baselineMetric,
      bottomMetric,
      ctrlNormal,
      ctrlSup,
      ctrlSub,
      tabTopMetric,
      tabBotMetric,
    }, null, 2))
  }
})
