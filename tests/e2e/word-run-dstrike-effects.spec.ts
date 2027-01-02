import { expect, test, type Page } from './support/browser-acceptance'
import { createRunDstrikeAndEffectsDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

const docxBytesPromise = createRunDstrikeAndEffectsDocx()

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
          openFiles: [{ path: '/mock/run-dstrike-effects.docx', grantId: 'word-grant' }],
          activeFile: '/mock/run-dstrike-effects.docx',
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

interface RunStyleSnapshot {
  text: string
  textDecorationLine: string
  textDecorationStyle: string
  textShadow: string
  webkitTextStrokeWidth: string
  webkitTextFillColor: string
}

test('Word renders w:dstrike, strike=0+dstrike=1, dstrike+underline, and text effects (outline/shadow/emboss/imprint)', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installWordDesktopMock(page)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(600)

  const targets = [
    'PLAIN_CONTROL_RUN',
    'SINGLE_STRIKE_RUN',
    'DOUBLE_STRIKE_RUN',
    'STRIKE_OFF_DSTRIKE_ON_RUN',
    'DSTRIKE_UNDERLINE_RUN',
    'OUTLINE_EFFECT_RUN',
    'SHADOW_EFFECT_RUN',
    'EMBOSS_EFFECT_RUN',
    'IMPRINT_EFFECT_RUN',
    'ADJ_PLAIN',
    'ADJ_DSTRIKE',
    'ADJ_SHADOW',
  ]

  const snapshots = await page.evaluate((labels: string[]) => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')
    if (!pageEl) return {} as Record<string, RunStyleSnapshot | null>
    const spans = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line span'))
    const result: Record<string, RunStyleSnapshot | null> = {}
    for (const label of labels) {
      const match = spans.find((span) => (span.textContent ?? '').includes(label))
      if (!match) {
        result[label] = null
        continue
      }
      const style = window.getComputedStyle(match)
      result[label] = {
        text: (match.textContent ?? '').trim(),
        textDecorationLine: style.textDecorationLine,
        textDecorationStyle: style.textDecorationStyle,
        textShadow: style.textShadow,
        webkitTextStrokeWidth: style.webkitTextStrokeWidth,
        webkitTextFillColor: style.webkitTextFillColor,
      }
    }
    return result
  }, targets)

  // Plain control run has no decorations or text effects
  const plain = snapshots.PLAIN_CONTROL_RUN
  expect(plain).not.toBeNull()
  expect(plain!.textDecorationLine).toBe('none')
  expect(plain!.textShadow).toBe('none')
  expect(plain!.webkitTextStrokeWidth).toBe('0px')

  // Single strikethrough control
  const singleStrike = snapshots.SINGLE_STRIKE_RUN
  expect(singleStrike).not.toBeNull()
  expect(singleStrike!.textDecorationLine).toContain('line-through')
  expect(singleStrike!.textDecorationStyle).toBe('solid')

  // Double strikethrough (<w:dstrike/>)
  const doubleStrike = snapshots.DOUBLE_STRIKE_RUN
  expect(doubleStrike).not.toBeNull()
  expect(doubleStrike!.textDecorationLine).toContain('line-through')
  expect(doubleStrike!.textDecorationStyle).toBe('double')

  // Explicit <w:strike w:val="0"/> + <w:dstrike w:val="1"/> must still render double strikethrough
  const strikeOffDstrikeOn = snapshots.STRIKE_OFF_DSTRIKE_ON_RUN
  expect(strikeOffDstrikeOn).not.toBeNull()
  expect(strikeOffDstrikeOn!.textDecorationLine).toContain('line-through')
  expect(strikeOffDstrikeOn!.textDecorationStyle).toBe('double')

  // Coexistence of <w:dstrike/> and <w:u w:val="single"/>
  const dstrikeUnderline = snapshots.DSTRIKE_UNDERLINE_RUN
  expect(dstrikeUnderline).not.toBeNull()
  expect(dstrikeUnderline!.textDecorationLine).toContain('underline')
  expect(dstrikeUnderline!.textDecorationLine).toContain('line-through')
  expect(dstrikeUnderline!.textDecorationStyle).toBe('double')

  // Text effects: outline, shadow, emboss, imprint
  const outline = snapshots.OUTLINE_EFFECT_RUN
  expect(outline).not.toBeNull()
  expect(outline!.webkitTextStrokeWidth).not.toBe('0px')
  expect(outline!.webkitTextFillColor).toBe('rgba(0, 0, 0, 0)')

  const shadow = snapshots.SHADOW_EFFECT_RUN
  expect(shadow).not.toBeNull()
  expect(shadow!.textShadow).not.toBe('none')

  const emboss = snapshots.EMBOSS_EFFECT_RUN
  expect(emboss).not.toBeNull()
  expect(emboss!.textShadow).not.toBe('none')

  const imprint = snapshots.IMPRINT_EFFECT_RUN
  expect(imprint).not.toBeNull()
  expect(imprint!.textShadow).not.toBe('none')

  // Adjacent runs with different dstrike/effect states must not be merged together
  const adjPlain = snapshots.ADJ_PLAIN
  const adjDstrike = snapshots.ADJ_DSTRIKE
  const adjShadow = snapshots.ADJ_SHADOW
  expect(adjPlain).not.toBeNull()
  expect(adjDstrike).not.toBeNull()
  expect(adjShadow).not.toBeNull()
  expect(adjPlain!.text).toBe('ADJ_PLAIN')
  expect(adjPlain!.textDecorationLine).toBe('none')
  expect(adjPlain!.textShadow).toBe('none')
  expect(adjDstrike!.text).toBe('ADJ_DSTRIKE')
  expect(adjDstrike!.textDecorationLine).toContain('line-through')
  expect(adjDstrike!.textDecorationStyle).toBe('double')
  expect(adjShadow!.text).toBe('ADJ_SHADOW')
  expect(adjShadow!.textShadow).not.toBe('none')
  expect(adjShadow!.textDecorationLine).toBe('none')

  if (process.env.WAE_DSTRIKE_SCREENSHOT_PATH) {
    await page.locator('.superdoc-page').first().screenshot({
      path: process.env.WAE_DSTRIKE_SCREENSHOT_PATH,
    })
  }
})
