import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { createCharScaleAndFitTextDocx } from './support/minimal-docx'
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

test('w:w charScale and w:fitText measurement, DOM rendering, caret hit-testing, and DOCX round-trip', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createCharScaleAndFitTextDocx()
  await installWordDesktopMock(page, docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(800)

  const report = await page.evaluate(() => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')
    if (!pageEl) return null

    const allRuns = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-text-run'))
    const findRun = (text: string, inTable = false) =>
      allRuns.find((el) => (el.textContent ?? '') === text && Boolean(el.closest('table, .superdoc-table-fragment')) === inTable)

    const inspectRun = (el: HTMLElement | undefined) => {
      if (!el) return null
      const rect = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      const inner = el.querySelector<HTMLElement>('[data-superdoc-scale-inner="true"]')
      const innerStyle = inner ? getComputedStyle(inner) : null
      const innerRect = inner ? inner.getBoundingClientRect() : null
      return {
        text: el.textContent ?? '',
        width: rect.width,
        left: rect.left,
        right: rect.right,
        top: rect.top,
        height: rect.height,
        display: style.display,
        transform: style.transform,
        innerTransform: innerStyle?.transform ?? null,
        innerWidth: innerRect?.width ?? null,
      }
    }

    const r100 = inspectRun(findRun('SCALE_SAMPLE_100'))
    const t100 = inspectRun(findRun('|TAIL100'))
    const r200 = inspectRun(findRun('SCALE_SAMPLE_200'))
    const t200 = inspectRun(findRun('|TAIL200'))
    const r050 = inspectRun(findRun('SCALE_SAMPLE_050'))
    const t050 = inspectRun(findRun('|TAIL050'))

    const wrapLines = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line')).filter((el) =>
      (el.textContent ?? '').includes('ABCDEFGH_WRAP') || (el.textContent ?? '').includes('SHOULD_WRAP') || (el.textContent ?? '').includes('HORIZONTAL_SCALE'),
    )

    const ftName = inspectRun(findRun('姓名', false))
    const ftPhone = inspectRun(findRun('联系电话', false))
    const ftSingle = inspectRun(findRun('男', false))
    const ftCompress = inspectRun(findRun('这是一段超宽需要横向压缩适配的中文表单标签文本', false))
    const ftGroup1 = inspectRun(findRun('部', false))
    const ftGroup2 = inspectRun(findRun('门', false))
    const ftTableName = inspectRun(findRun('姓名', true))
    const ftTablePhone = inspectRun(findRun('联系电话', true))

    // Measure first/last glyph bounds for "姓名" fitText expand verification
    const getGlyphSpan = (el: HTMLElement | undefined) => {
      if (!el) return null
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      const nodes: Text[] = []
      let n: Node | null
      while ((n = walker.nextNode())) {
        if (n.nodeValue && n.nodeValue.length > 0) nodes.push(n as Text)
      }
      if (!nodes.length) return null
      const firstRange = document.createRange()
      firstRange.setStart(nodes[0], 0)
      firstRange.setEnd(nodes[0], 1)
      const lastNode = nodes[nodes.length - 1]
      const lastRange = document.createRange()
      lastRange.setStart(lastNode, Math.max(0, lastNode.nodeValue!.length - 1))
      lastRange.setEnd(lastNode, lastNode.nodeValue!.length)
      return {
        firstLeft: firstRange.getBoundingClientRect().left,
        lastRight: lastRange.getBoundingClientRect().right,
        visualSpan: lastRange.getBoundingClientRect().right - firstRange.getBoundingClientRect().left,
      }
    }

    return {
      pageCount: document.querySelectorAll('.superdoc-page').length,
      r100, t100,
      r200, t200,
      r050, t050,
      wrapLineCount: wrapLines.length,
      ftName,
      ftNameGlyphs: getGlyphSpan(findRun('姓名', false)),
      ftPhone,
      ftPhoneGlyphs: getGlyphSpan(findRun('联系电话', false)),
      ftSingle,
      ftSingleGlyphs: getGlyphSpan(findRun('男', false)),
      ftCompress,
      ftGroup1,
      ftGroup2,
      ftTableName,
      ftTablePhone,
    }
  })

  expect(report).toBeTruthy()
  expect(report!.r100).toBeTruthy()
  expect(report!.r200).toBeTruthy()
  expect(report!.r050).toBeTruthy()

  // 1. Default run has zero extra inline-block / transform overhead
  expect(report!.r100!.display).toBe('inline')
  expect(report!.r100!.transform).toBe('none')
  expect(report!.r100!.innerTransform).toBeNull()

  // 2. w:w="200" and w:w="50" rendered widths are ~2.0x and ~0.5x of default (<= 3% error)
  const ratio200 = report!.r200!.width / report!.r100!.width
  const ratio050 = report!.r050!.width / report!.r100!.width
  expect(Math.abs(ratio200 - 2.0)).toBeLessThanOrEqual(0.06)
  expect(Math.abs(ratio050 - 0.5)).toBeLessThanOrEqual(0.03)
  expect(report!.r200!.innerTransform).not.toBe('none')
  expect(report!.r050!.innerTransform).not.toBe('none')

  // Trailing text immediately follows scaled run without overlap or excessive gap
  expect(Math.abs(report!.t200!.left - report!.r200!.right)).toBeLessThanOrEqual(3)
  expect(Math.abs(report!.t050!.left - report!.r050!.right)).toBeLessThanOrEqual(3)

  // Long 200%-scaled text wraps across multiple lines
  expect(report!.wrapLineCount).toBeGreaterThanOrEqual(2)

  // 3. w:fitText w:val="2880" (192px) for 2-char "姓名" and 4-char "联系电话"
  expect(Math.abs(report!.ftName!.width - 192)).toBeLessThanOrEqual(2)
  expect(Math.abs(report!.ftPhone!.width - 192)).toBeLessThanOrEqual(2)
  expect(Math.abs(report!.ftNameGlyphs!.visualSpan - 192)).toBeLessThanOrEqual(4)
  expect(Math.abs(report!.ftPhoneGlyphs!.visualSpan - 192)).toBeLessThanOrEqual(4)

  // Table cell fitText labels also converge to 192px
  expect(Math.abs(report!.ftTableName!.width - 192)).toBeLessThanOrEqual(2)
  expect(Math.abs(report!.ftTablePhone!.width - 192)).toBeLessThanOrEqual(2)

  // Single-character fitText centers inside 192px box
  expect(Math.abs(report!.ftSingle!.width - 192)).toBeLessThanOrEqual(2)
  const singleCenter = (report!.ftSingleGlyphs!.firstLeft + report!.ftSingleGlyphs!.lastRight) / 2
  const boxCenter = (report!.ftSingle!.left + report!.ftSingle!.right) / 2
  expect(Math.abs(singleCenter - boxCenter)).toBeLessThanOrEqual(4)

  // Over-wide fitText compresses to 192px via scaleX
  expect(Math.abs(report!.ftCompress!.width - 192)).toBeLessThanOrEqual(2)
  expect(report!.ftCompress!.innerTransform).toMatch(/^matrix\(/)

  // Same w:id="9001" adjacent runs ("部" bold + "门" normal) sum to 192px
  expect(report!.ftGroup1).toBeTruthy()
  expect(report!.ftGroup2).toBeTruthy()
  const groupTotalWidth = report!.ftGroup1!.width + report!.ftGroup2!.width
  expect(Math.abs(groupTotalWidth - 192)).toBeLessThanOrEqual(2)

  // Capture screenshot for visual verification
  await page.screenshot({ path: '/tmp/word-char-scale-fit-text.png', fullPage: false })

  // 4. Caret hit-testing in w:w="200" run: click near the middle of SCALE_SAMPLE_200 and type 'Z'
  const clickX = report!.r200!.left + report!.r200!.width * 0.5
  const clickY = report!.r200!.top + report!.r200!.height / 2
  await page.mouse.click(clickX, clickY)
  await page.waitForTimeout(250)
  await page.keyboard.type('Z')
  await page.waitForTimeout(300)

  const editedScaledText = await page.evaluate(() => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')!
    const lineEl = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line')).find((el) =>
      (el.textContent ?? '').includes('TAIL200'),
    )
    return lineEl ? (lineEl.textContent ?? '').trim() : ''
  })
  // 'Z' should land near the middle of SCALE_SAMPLE_200 (not at the end after 200!)
  const zIndex = editedScaledText.indexOf('Z')
  expect(zIndex).toBeGreaterThanOrEqual(5)
  expect(zIndex).toBeLessThanOrEqual(11)

  // 5. Save and verify w:w and w:fitText round-trip in word/document.xml
  await page.keyboard.press('Control+s')
  await page.waitForTimeout(1500)

  const savedWrites = await page.evaluate(() => {
    return (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__
  })
  expect(savedWrites.length).toBeGreaterThanOrEqual(1)
  const savedZip = await JSZip.loadAsync(Uint8Array.from(savedWrites[savedWrites.length - 1]))
  const savedDocXml = await savedZip.file('word/document.xml')?.async('string')
  expect(savedDocXml).toBeTruthy()
  expect(savedDocXml).toContain('w:val="200"')
  expect(savedDocXml).toContain('w:val="50"')
  expect(savedDocXml).toContain('<w:fitText')
  expect(savedDocXml).toContain('w:val="2880"')
  expect(savedDocXml).toContain('w:id="9001"')
})
