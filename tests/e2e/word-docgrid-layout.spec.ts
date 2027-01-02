import { expect, test, type Page } from './support/browser-acceptance'
import { createDocGridLayoutDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

const docxBytesPromise = createDocGridLayoutDocx()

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
          openFiles: [{ path: '/mock/docgrid-layout.docx', grantId: 'word-grant' }],
          activeFile: '/mock/docgrid-layout.docx',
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

test('文档网格显式单倍行距大号字吸附、snapToGrid 开关与 linesAndChars charSpace 每行字数验证', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installWordDesktopMock(page)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(600)

  const layoutSnapshot = await page.evaluate(() => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')
    if (!pageEl) {
      return null
    }
    const lineEls = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line'))
    const lines = lineEls.map((el) => {
      const rect = el.getBoundingClientRect()
      const style = window.getComputedStyle(el)
      const spans = Array.from(el.querySelectorAll<HTMLElement>('span')).map((span) => ({
        text: span.textContent ?? '',
        letterSpacing: span.style.letterSpacing || '',
      }))
      return {
        text: (el.textContent ?? '').trim(),
        height: rect.height,
        inlineHeight: Number.parseFloat(el.style.height || style.height || '0'),
        spans,
      }
    }).filter((entry) => entry.text.length > 0)
    return { lines }
  })

  expect(layoutSnapshot).not.toBeNull()
  const lines = layoutSnapshot?.lines ?? []

  // 1. 显式 w:line="240" w:lineRule="auto" 含 28pt 大号字应吸附至 2 * linePitch (74.67px)
  const snappedLargeLine = lines.find((line) => line.text.includes('显式单倍行距大号字吸附验证'))
  expect(snappedLargeLine, `未找到显式单倍行距大号字行: ${JSON.stringify(lines)}`).toBeTruthy()
  expect(snappedLargeLine?.height ?? 0).toBeGreaterThan(70)
  expect(snappedLargeLine?.height ?? 0).toBeLessThan(80)

  // 2. w:snapToGrid w:val="0" 段落禁用网格吸附，行高应回落至 ~42.9px
  const unsnappedLargeLine = lines.find((line) => line.text.includes('禁用网格吸附大号字对照'))
  expect(unsnappedLargeLine, `未找到禁用网格吸附对照行: ${JSON.stringify(lines)}`).toBeTruthy()
  expect(unsnappedLargeLine?.height ?? 0).toBeGreaterThan(38)
  expect(unsnappedLargeLine?.height ?? 0).toBeLessThan(55)
  expect((snappedLargeLine?.height ?? 0) - (unsnappedLargeLine?.height ?? 0)).toBeGreaterThan(20)

  // 3. linesAndChars + w:charSpace="8192" (2.67px) 使开启网格吸附段落每行汉字数少于关闭吸附对照段落
  const gridCjkFirstLine = lines.find((line) => line.text.startsWith('网格字距'))
  const noSnapCjkFirstLine = lines.find((line) => line.text.startsWith('关闭字距'))
  expect(gridCjkFirstLine, `未找到网格字距首行: ${JSON.stringify(lines)}`).toBeTruthy()
  expect(noSnapCjkFirstLine, `未找到关闭字距首行: ${JSON.stringify(lines)}`).toBeTruthy()
  const gridFirstLineChars = Array.from(gridCjkFirstLine?.text ?? '').length
  const noSnapFirstLineChars = Array.from(noSnapCjkFirstLine?.text ?? '').length
  expect(
    gridFirstLineChars,
    `期望开启 charSpace 后每行字数 (${gridFirstLineChars}) 少于关闭 snapToGrid 的每行字数 (${noSnapFirstLineChars})`,
  ).toBeLessThan(noSnapFirstLineChars)

  // 4. 混排段落中拉丁字母 span 不应被施加 charSpace letterSpacing，而 CJK span 应携带 letterSpacing
  const mixedLine = lines.find((line) => line.text.includes('HelloWorld'))
  expect(mixedLine, `未找到中英混排行: ${JSON.stringify(lines)}`).toBeTruthy()
  const latinSpan = mixedLine?.spans.find((s) => s.text === 'HelloWorld')
  const cjkSpan = mixedLine?.spans.find((s) => s.text.includes('混排中文'))
  expect(latinSpan, `未找到独立拉丁 span: ${JSON.stringify(mixedLine?.spans)}`).toBeTruthy()
  expect(latinSpan?.letterSpacing).toBe('')
  expect(cjkSpan, `未找到 CJK span: ${JSON.stringify(mixedLine?.spans)}`).toBeTruthy()
  expect(Number.parseFloat(cjkSpan?.letterSpacing ?? '0')).toBeGreaterThan(2)

  if (process.env.WAE_DOCGRID_SCREENSHOT_PATH) {
    await page.locator('.superdoc-page').first().screenshot({
      path: process.env.WAE_DOCGRID_SCREENSHOT_PATH,
    })
  }
})
