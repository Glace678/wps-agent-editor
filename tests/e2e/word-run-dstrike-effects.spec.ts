import { expect, test, type Page } from './support/browser-acceptance'
import { createRunDstrikeAndEffectsDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

const docxBytesPromise = createRunDstrikeAndEffectsDocx()

interface RunComputedStyleSnapshot {
  text: string
  textDecorationLine: string
  textDecorationStyle: string
  textShadow: string
  webkitTextStrokeWidth: string
  webkitTextFillColor: string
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
          openFiles: [{ path: '/mock/dstrike-effects.docx', grantId: 'word-grant' }],
          activeFile: '/mock/dstrike-effects.docx',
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

test('双删除线与四种文字效果在 Word 编辑器中正确透传并渲染', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installWordDesktopMock(page)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(600)

  const snapshots = await page.evaluate((): RunComputedStyleSnapshot[] => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')
    if (!pageEl) {
      return []
    }
    const spans = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line span'))
    return spans
      .map((el) => {
        const style = window.getComputedStyle(el)
        return {
          text: (el.textContent ?? '').trim(),
          textDecorationLine: style.textDecorationLine,
          textDecorationStyle: style.textDecorationStyle,
          textShadow: style.textShadow,
          webkitTextStrokeWidth: style.webkitTextStrokeWidth,
          webkitTextFillColor: style.webkitTextFillColor,
        }
      })
      .filter((item) => item.text.length > 0)
  })

  const findByMarker = (marker: string): RunComputedStyleSnapshot => {
    const found = snapshots.find((item) => item.text.includes(marker))
    expect(found, `未在渲染 DOM 中找到标记 ${marker}，已采集: ${JSON.stringify(snapshots)}`).toBeTruthy()
    return found!
  }

  // 1. 普通对照文本：无删除线、无阴影、无描边
  const plain = findByMarker('PLAIN_CONTROL')
  expect(plain.textDecorationLine).toBe('none')
  expect(plain.textShadow).toBe('none')
  expect(plain.webkitTextStrokeWidth).toBe('0px')

  // 2. 单删除线对照：line-through + solid
  const singleStrike = findByMarker('SINGLE_STRIKE')
  expect(singleStrike.textDecorationLine).toContain('line-through')
  expect(singleStrike.textDecorationStyle).toBe('solid')

  // 3. 双删除线：line-through + double
  const doubleStrike = findByMarker('DOUBLE_STRIKE')
  expect(doubleStrike.textDecorationLine).toContain('line-through')
  expect(doubleStrike.textDecorationStyle).toBe('double')

  // 4. strike=0 + dstrike=1：显式关闭单删除线时仍须保留双删除线
  const strikeOffDstrikeOn = findByMarker('STRIKE_OFF_DSTRIKE_ON')
  expect(strikeOffDstrikeOn.textDecorationLine).toContain('line-through')
  expect(strikeOffDstrikeOn.textDecorationStyle).toBe('double')

  // 5. dstrike + underline 共存：同时含 underline 与 line-through 且线型为 double
  const dstrikeWithUnderline = findByMarker('DSTRIKE_WITH_UNDERLINE')
  expect(dstrikeWithUnderline.textDecorationLine).toContain('underline')
  expect(dstrikeWithUnderline.textDecorationLine).toContain('line-through')
  expect(dstrikeWithUnderline.textDecorationStyle).toBe('double')

  // 6. 轮廓效果：描边宽度非 0 且填充色透明
  const outline = findByMarker('EFFECT_OUTLINE')
  expect(outline.webkitTextStrokeWidth).not.toBe('0px')
  expect(outline.webkitTextFillColor).toBe('rgba(0, 0, 0, 0)')

  // 7. 阴影、阳文、阴文：textShadow 均非 none
  const shadow = findByMarker('EFFECT_SHADOW')
  expect(shadow.textShadow).not.toBe('none')

  const emboss = findByMarker('EFFECT_EMBOSS')
  expect(emboss.textShadow).not.toBe('none')

  const imprint = findByMarker('EFFECT_IMPRINT')
  expect(imprint.textShadow).not.toBe('none')

  // 8. 轮廓与阴影叠加：同时具备描边与阴影
  const outlineShadow = findByMarker('EFFECT_OUTLINE_SHADOW')
  expect(outlineShadow.webkitTextStrokeWidth).not.toBe('0px')
  expect(outlineShadow.webkitTextFillColor).toBe('rgba(0, 0, 0, 0)')
  expect(outlineShadow.textShadow).not.toBe('none')

  // 9. 同段落相邻不同特效 run 不得被 mergeAdjacentRuns 错误合并串染
  const adjPlain = findByMarker('ADJ_PLAIN_LEFT')
  const adjShadow = findByMarker('ADJ_SHADOW_MID')
  const adjDstrike = findByMarker('ADJ_DSTRIKE_RIGHT')
  expect(adjPlain.textShadow).toBe('none')
  expect(adjPlain.textDecorationLine).toBe('none')
  expect(adjShadow.textShadow).not.toBe('none')
  expect(adjShadow.textDecorationLine).toBe('none')
  expect(adjDstrike.textDecorationLine).toContain('line-through')
  expect(adjDstrike.textDecorationStyle).toBe('double')
  expect(adjDstrike.textShadow).toBe('none')

  if (process.env.WAE_DSTRIKE_SCREENSHOT_PATH) {
    await page.locator('.superdoc-page').first().screenshot({
      path: process.env.WAE_DSTRIKE_SCREENSHOT_PATH,
    })
  }
})
