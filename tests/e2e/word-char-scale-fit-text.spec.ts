import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { createCharScaleFitTextDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

async function installWordDesktopMock(page: Page, docxBytes: Uint8Array): Promise<void> {
  const bytes = Array.from(docxBytes)
  await page.addInitScript((rawBytes: number[]) => {
    const savedWrites: number[][] = []
    ;(window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__ = savedWrites

    const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }
    const invoke = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/char-scale-fit-text.docx', grantId: 'word-grant' }],
          activeFile: '/mock/char-scale-fit-text.docx',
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
        const u8 =
          args instanceof Uint8Array
            ? args
            : ArrayBuffer.isView(args)
              ? new Uint8Array(args.buffer, args.byteOffset, args.byteLength)
              : new Uint8Array(args as unknown as ArrayBuffer)
        savedWrites.push(Array.from(u8))
        return { success: true }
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

test('w:w charScale and w:fitText synchronize layout width, DOM geometry, caret hit-testing, print, and DOCX roundtrip', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createCharScaleFitTextDocx()
  await installWordDesktopMock(page, docxBytes)
  await page.setViewportSize({ width: 1366, height: 960 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(800)

  const metrics = await page.evaluate(() => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')
    if (!pageEl) return null

    const allSpans = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-text-run'))
    const findSpanByText = (needle: string, extraPredicate?: (el: HTMLElement) => boolean) => {
      return allSpans.find((el) => {
        const text = el.textContent ?? ''
        if (text !== needle) return false
        return extraPredicate ? extraPredicate(el) : true
      }) ?? null
    }

    const getRunInfo = (el: HTMLElement | null) => {
      if (!el) return null
      const rect = el.getBoundingClientRect()
      const style = window.getComputedStyle(el)
      return {
        text: el.textContent ?? '',
        left: rect.left,
        right: rect.right,
        width: rect.width,
        height: rect.height,
        display: style.display,
        transform: style.transform,
        letterSpacing: style.letterSpacing,
        charScaleAttr: el.dataset.charScale ?? null,
        fitTextAttr: el.dataset.fitTextTargetPx ?? null,
      }
    }

    const p1End = findSpanByText('[END100]')
    const p2End = findSpanByText('[END200]')
    const p3End = findSpanByText('[END50]')
    const span100 = p1End?.previousElementSibling as HTMLElement | null
    const span200 = p2End?.previousElementSibling as HTMLElement | null
    const span50 = p3End?.previousElementSibling as HTMLElement | null

    const lines = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line'))
    const normalLongLines = lines.filter((l) => (l.textContent ?? '').includes('Alpha Beta Gamma') && !l.querySelector('[data-char-scale="200"]'))
    const scaledLongLines = lines.filter((l) => Boolean(l.querySelector('[data-char-scale="200"]')) && (l.textContent ?? '').includes('Alpha'))
    const allScaled200LongLines = lines.filter((l) => {
      const s = l.querySelector<HTMLElement>('[data-char-scale="200"]')
      return Boolean(s) && !(l.textContent ?? '').includes('[END200]')
    })

    const fitName = findSpanByText('姓名')
    const fitPhone = findSpanByText('联系电话')
    const fitSingle = findSpanByText('注')
    const fitCompressed = findSpanByText('超长中文审批表栏位名称压缩测试文本')
    const fitGroupA = findSpanByText('审批')
    const fitGroupB = findSpanByText('意见')

    const fitNameCell = fitName?.closest<HTMLElement>('td, .superdoc-table-cell')
    const fitCompressedCell = fitCompressed?.closest<HTMLElement>('td, .superdoc-table-cell')

    const groupLeft = fitGroupA ? fitGroupA.getBoundingClientRect().left : null
    const groupRight = fitGroupB ? fitGroupB.getBoundingClientRect().right : null

    return {
      pageCount: document.querySelectorAll('.superdoc-page').length,
      run100: getRunInfo(span100),
      end100: getRunInfo(p1End),
      run200: getRunInfo(span200),
      end200: getRunInfo(p2End),
      run50: getRunInfo(span50),
      end50: getRunInfo(p3End),
      normalLongLineCount: normalLongLines.length,
      scaledLongLineCount: allScaled200LongLines.length,
      scaledLongFirstLinePresent: scaledLongLines.length > 0,
      fitName: getRunInfo(fitName),
      fitPhone: getRunInfo(fitPhone),
      fitSingle: getRunInfo(fitSingle),
      fitCompressed: getRunInfo(fitCompressed),
      fitGroupA: getRunInfo(fitGroupA),
      fitGroupB: getRunInfo(fitGroupB),
      fitGroupTotalWidth: groupLeft != null && groupRight != null ? groupRight - groupLeft : null,
      fitNameCellRight: fitNameCell ? fitNameCell.getBoundingClientRect().right : null,
      fitCompressedCellRight: fitCompressedCell ? fitCompressedCell.getBoundingClientRect().right : null,
    }
  })

  expect(metrics).not.toBeNull()
  expect(metrics!.run100).not.toBeNull()
  expect(metrics!.run200).not.toBeNull()
  expect(metrics!.run50).not.toBeNull()

  // 1. Default unscaled run keeps native inline rendering (no inline-block, no transform)
  expect(metrics!.run100!.transform).toBe('none')
  expect(metrics!.run100!.display).toBe('inline')

  // 2. w:w="200" and w:w="50" scale box width to ~2.0x and ~0.5x (<= 3% error)
  const w100 = metrics!.run100!.width
  const w200 = metrics!.run200!.width
  const w50 = metrics!.run50!.width
  expect(w100).toBeGreaterThan(50)
  expect(metrics!.run200!.transform).not.toBe('none')
  expect(metrics!.run50!.transform).not.toBe('none')
  expect(Math.abs(w200 / w100 - 2.0)).toBeLessThanOrEqual(0.06)
  expect(Math.abs(w50 / w100 - 0.5)).toBeLessThanOrEqual(0.03)

  // 3. Following sibling text sits flush without overlap or gap
  expect(metrics!.end200!.left).toBeGreaterThanOrEqual(metrics!.run200!.right - 2)
  expect(metrics!.end200!.left - metrics!.run200!.right).toBeLessThanOrEqual(4)
  expect(metrics!.end50!.left).toBeGreaterThanOrEqual(metrics!.run50!.right - 2)
  expect(metrics!.end50!.left - metrics!.run50!.right).toBeLessThanOrEqual(4)

  // 4. Long w:w="200" paragraph wraps onto more lines than unscaled 100% paragraph
  expect(metrics!.normalLongLineCount).toBe(1)
  expect(metrics!.scaledLongLineCount).toBeGreaterThanOrEqual(2)

  // 5. w:fitText w:val="2880" (192px) on 2-char, 4-char, 1-char, compressed, and multi-run same-id
  expect(metrics!.fitName).not.toBeNull()
  expect(metrics!.fitPhone).not.toBeNull()
  expect(metrics!.fitSingle).not.toBeNull()
  expect(metrics!.fitCompressed).not.toBeNull()
  expect(Math.abs(metrics!.fitName!.width - 192)).toBeLessThanOrEqual(2)
  expect(Math.abs(metrics!.fitPhone!.width - 192)).toBeLessThanOrEqual(2)
  expect(Math.abs(metrics!.fitSingle!.width - 192)).toBeLessThanOrEqual(2)
  expect(Math.abs(metrics!.fitCompressed!.width - 192)).toBeLessThanOrEqual(2)
  expect(metrics!.fitCompressed!.transform).not.toBe('none')
  expect(metrics!.fitGroupTotalWidth).not.toBeNull()
  expect(Math.abs(metrics!.fitGroupTotalWidth! - 192)).toBeLessThanOrEqual(3)

  // Cell boundaries respected
  if (metrics!.fitNameCellRight != null) {
    expect(metrics!.fitName!.right).toBeLessThanOrEqual(metrics!.fitNameCellRight + 1)
  }
  if (metrics!.fitCompressedCellRight != null) {
    expect(metrics!.fitCompressed!.right).toBeLessThanOrEqual(metrics!.fitCompressedCellRight + 1)
  }

  // 6. Caret click hit-testing on w:w="200" run (click near 75% width, verify caret X is near click X)
  const clickTargetX = metrics!.run200!.left + metrics!.run200!.width * 0.75
  const clickTargetY = metrics!.run200!.height / 2 + (await page.evaluate(() => {
    const end = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-text-run')).find((el) => el.textContent === '[END200]')
    const span = end?.previousElementSibling as HTMLElement | null
    return span ? span.getBoundingClientRect().top : 0
  }))
  await page.mouse.click(clickTargetX, clickTargetY)
  await page.waitForTimeout(250)
  const caretRect = await page.evaluate(() => {
    const caret = document.querySelector<HTMLElement>('.superdoc-caret, .ProseMirror-caret, [data-superdoc-caret]')
    if (!caret) return null
    const r = caret.getBoundingClientRect()
    return { left: r.left, width: r.width, height: r.height }
  })
  if (caretRect && caretRect.height > 0) {
    expect(Math.abs(caretRect.left - clickTargetX)).toBeLessThanOrEqual(24)
  }

  // Capture screenshot for visual verification
  await page.screenshot({ path: '/tmp/word-char-scale-fit-text.png' })

  // 7. Print media page count consistency
  await page.emulateMedia({ media: 'print' })
  await page.waitForTimeout(200)
  const printPageCount = await page.evaluate(() => document.querySelectorAll('.superdoc-page').length)
  expect(printPageCount).toBe(metrics!.pageCount)
  await page.emulateMedia({ media: 'screen' })

  // 8. Edit + Save (Ctrl+S) and verify w:w and w:fitText XML attributes are preserved
  const markerSpan = page.locator('.superdoc-text-run', { hasText: 'Roundtrip marker' }).first()
  await markerSpan.click()
  await page.keyboard.type(' OK')
  await page.waitForTimeout(250)
  await page.keyboard.press('Control+s')
  await page.waitForFunction(() => {
    const writes = (window as unknown as { __WAE_SAVED_WRITES__?: number[][] }).__WAE_SAVED_WRITES__
    return Array.isArray(writes) && writes.length > 0
  }, { timeout: 15_000 })

  const savedBytes = await page.evaluate(() => {
    const writes = (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__
    return writes[writes.length - 1]
  })
  const savedZip = await JSZip.loadAsync(Uint8Array.from(savedBytes))
  const savedDocXml = await savedZip.file('word/document.xml')?.async('string')
  expect(savedDocXml).toBeTruthy()
  expect(savedDocXml!).toContain('<w:w w:val="200"')
  expect(savedDocXml!).toContain('<w:w w:val="50"')
  expect(savedDocXml!).toContain('<w:fitText w:val="2880"')
})
