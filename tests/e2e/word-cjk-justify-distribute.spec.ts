import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { createCjkJustifyDistributeDocx } from './support/minimal-docx'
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
          openFiles: [{ path: '/mock/cjk-justify-distribute.docx', grantId: 'word-grant' }],
          activeFile: '/mock/cjk-justify-distribute.docx',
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

test('CJK justify, distribute alignment, caret hit-testing, and DOCX round-trip preserve fidelity', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createCjkJustifyDistributeDocx()
  await installWordDesktopMock(page, docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(800)

  const metrics = await page.evaluate(() => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')
    if (!pageEl) return null

    const getLineMetrics = (lineEl: HTMLElement) => {
      const lineRect = lineEl.getBoundingClientRect()
      const text = (lineEl.textContent ?? '').trim()
      const textNodes: Text[] = []
      const walker = document.createTreeWalker(lineEl, NodeFilter.SHOW_TEXT)
      let node: Node | null
      while ((node = walker.nextNode())) {
        if (node.nodeValue && node.nodeValue.length > 0) textNodes.push(node as Text)
      }
      let firstGlyphLeft: number | null = null
      let lastGlyphRight: number | null = null
      const spaceWidths: number[] = []
      if (textNodes.length > 0) {
        const firstNode = textNodes[0]
        const firstRange = document.createRange()
        firstRange.setStart(firstNode, 0)
        firstRange.setEnd(firstNode, 1)
        firstGlyphLeft = firstRange.getBoundingClientRect().left

        const lastNode = textNodes[textNodes.length - 1]
        const lastLen = lastNode.nodeValue!.length
        const lastRange = document.createRange()
        lastRange.setStart(lastNode, Math.max(0, lastLen - 1))
        lastRange.setEnd(lastNode, lastLen)
        lastGlyphRight = lastRange.getBoundingClientRect().right

        for (const tn of textNodes) {
          const val = tn.nodeValue!
          for (let i = 0; i < val.length; i += 1) {
            if (val[i] === ' ') {
              const r = document.createRange()
              r.setStart(tn, i)
              r.setEnd(tn, i + 1)
              spaceWidths.push(r.getBoundingClientRect().width)
            }
          }
        }
      }
      const maxSpanRight = Array.from(lineEl.querySelectorAll<HTMLElement>('span')).reduce((max, s) => {
        const r = s.getBoundingClientRect()
        return Math.max(max, r.right)
      }, lineRect.left)

      return {
        text,
        lineLeft: lineRect.left,
        lineRight: lineRect.right,
        lineWidth: lineRect.width,
        firstGlyphLeft,
        lastGlyphRight,
        rightSlack: lastGlyphRight != null ? lineRect.right - lastGlyphRight : null,
        leftGap: firstGlyphLeft != null ? firstGlyphLeft - lineRect.left : null,
        maxSpanRight,
        overflowRight: maxSpanRight - lineRect.right,
        wordSpacing: lineEl.style.wordSpacing,
        letterSpacing: lineEl.style.letterSpacing,
        spaceWidths,
        inTable: Boolean(lineEl.closest('table, .superdoc-table-fragment')),
      }
    }

    const lines = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line')).map(getLineMetrics)
    return { lines }
  })

  expect(metrics).not.toBeNull()
  if (!metrics) return

  // 1. Pure Chinese w:jc="both": non-last lines fill availableWidth within 1px; last line stays left-aligned.
  const pureCjkFirstLine = metrics.lines.find((l) => l.text.startsWith('中文公文与报告正文'))
  expect(pureCjkFirstLine, `Expected pure Chinese justified first line in ${JSON.stringify(metrics.lines.map((l) => l.text))}`).toBeDefined()
  expect(Math.abs(pureCjkFirstLine!.rightSlack!)).toBeLessThanOrEqual(1.0)
  expect(pureCjkFirstLine!.overflowRight).toBeLessThanOrEqual(1.5)
  expect(parseFloat(pureCjkFirstLine!.letterSpacing)).toBeGreaterThan(0)

  const pureCjkLastLine = metrics.lines.find((l) => l.text.endsWith('放置输入光标。'))
  expect(pureCjkLastLine).toBeDefined()
  expect(pureCjkLastLine!.letterSpacing).toBe('')
  expect(pureCjkLastLine!.rightSlack!).toBeGreaterThan(20)

  // 2. Mixed CJK-English w:jc="both": fills width within 1px AND avoids oversized ASCII spaces.
  const mixedFirstLine = metrics.lines.find((l) => l.text.includes('SuperDoc'))
  expect(mixedFirstLine, 'Expected mixed CJK-English justified line').toBeDefined()
  expect(Math.abs(mixedFirstLine!.rightSlack!)).toBeLessThanOrEqual(1.0)
  expect(mixedFirstLine!.overflowRight).toBeLessThanOrEqual(1.5)
  expect(parseFloat(mixedFirstLine!.letterSpacing)).toBeGreaterThan(0)
  for (const sw of mixedFirstLine!.spaceWidths) {
    // Normal ASCII space + small balanced expansion should stay well under 10px (no 8.87px+ dump).
    expect(sw, `Mixed line ASCII space width ${sw}px is too wide`).toBeLessThan(10)
  }

  // 3. Single-line body w:jc="distribute" label ("姓名") stretches flush from left to right without overflow.
  const bodyDistributeLine = metrics.lines.find((l) => l.text === '姓名' && !l.inTable)
  expect(bodyDistributeLine, 'Expected single-line body distribute label "姓名"').toBeDefined()
  expect(Math.abs(bodyDistributeLine!.leftGap!)).toBeLessThanOrEqual(1.5)
  expect(Math.abs(bodyDistributeLine!.rightSlack!)).toBeLessThanOrEqual(1.5)
  expect(bodyDistributeLine!.overflowRight).toBeLessThanOrEqual(1.5)
  expect(parseFloat(bodyDistributeLine!.letterSpacing)).toBeGreaterThan(100)

  // 4. Multi-line w:jc="distribute": final line also stretches flush to right margin.
  const multiDistributeLastLine = metrics.lines.find((l) => l.text.endsWith('撑满可用行宽。'))
  expect(multiDistributeLastLine, 'Expected multi-line distribute last line').toBeDefined()
  expect(Math.abs(multiDistributeLastLine!.rightSlack!)).toBeLessThanOrEqual(1.5)
  expect(parseFloat(multiDistributeLastLine!.letterSpacing)).toBeGreaterThan(0)

  // 5. Table cell single-line w:jc="distribute" label ("部门") stretches across cell width without overflow.
  const tableDistributeLine = metrics.lines.find((l) => l.text === '部门' && l.inTable)
  expect(tableDistributeLine, 'Expected table cell distribute label "部门"').toBeDefined()
  expect(Math.abs(tableDistributeLine!.leftGap!)).toBeLessThanOrEqual(1.5)
  expect(Math.abs(tableDistributeLine!.rightSlack!)).toBeLessThanOrEqual(1.5)
  expect(tableDistributeLine!.overflowRight).toBeLessThanOrEqual(1.5)
  expect(parseFloat(tableDistributeLine!.letterSpacing)).toBeGreaterThan(20)

  // 6. Latin-only w:jc="both": preserves wordSpacing-only behavior (no letterSpacing).
  const latinFirstLine = metrics.lines.find((l) => l.text.startsWith('Standard Latin justified'))
  expect(latinFirstLine, 'Expected Latin-only justified line').toBeDefined()
  expect(latinFirstLine!.letterSpacing).toBe('')
  expect(parseFloat(latinFirstLine!.wordSpacing)).not.toBe(0)

  if (process.env.WAE_CJK_JUSTIFY_SCREENSHOT_PATH) {
    await page.locator('.superdoc-page').first().screenshot({
      path: process.env.WAE_CJK_JUSTIFY_SCREENSHOT_PATH,
    })
  }

  // 7. Caret hit-testing on single-line distribute label ("姓名"): clicking the left edge of "名"
  //    places the caret right before "名", and typing inserts between "姓" and "名".
  const nameCharRect = await page.evaluate(() => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')!
    const lineEl = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line')).find(
      (el) => (el.textContent ?? '').trim() === '姓名' && !el.closest('table, .superdoc-table-fragment'),
    )!
    const tailSpan = lineEl.querySelector<HTMLElement>('[data-superdoc-justify-tail="true"]')!
    const rect = tailSpan.getBoundingClientRect()
    return { left: rect.left, right: rect.right, top: rect.top, height: rect.height }
  })
  await page.mouse.click(nameCharRect.left + 2, nameCharRect.top + nameCharRect.height / 2)
  await page.waitForTimeout(250)

  const caretXOnDistribute = await page.evaluate(() => {
    const caret = document.querySelector<HTMLElement>('.superdoc-caret, .superdoc-cursor, [data-superdoc-caret]')
    return caret ? caret.getBoundingClientRect().left : null
  })
  if (caretXOnDistribute != null) {
    expect(Math.abs(caretXOnDistribute - nameCharRect.left)).toBeLessThanOrEqual(2.5)
  }

  await page.keyboard.type('X')
  await page.waitForTimeout(300)

  const updatedDistributeText = await page.evaluate(() => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')!
    const lineEl = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line')).find(
      (el) => (el.textContent ?? '').includes('姓') && (el.textContent ?? '').includes('名') && !el.closest('table, .superdoc-table-fragment'),
    )
    return lineEl ? (lineEl.textContent ?? '').trim() : ''
  })
  expect(updatedDistributeText).toBe('姓X名')

  // 7b. Caret hit-testing on pure Chinese w:jc="both" line: clicking the left edge of the 12th character
  //     places the caret at that exact character boundary.
  const justifiedCharTarget = await page.evaluate(() => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')!
    const lineEl = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line')).find(
      (el) => (el.textContent ?? '').trim().startsWith('中文公文与报告正文'),
    )!
    const walker = document.createTreeWalker(lineEl, NodeFilter.SHOW_TEXT)
    const firstTextNode = walker.nextNode() as Text
    const fullText = firstTextNode.nodeValue ?? ''
    const targetIdx = Math.min(12, fullText.length - 1)
    const r = document.createRange()
    r.setStart(firstTextNode, targetIdx)
    r.setEnd(firstTextNode, targetIdx + 1)
    const rect = r.getBoundingClientRect()
    return {
      left: rect.left,
      top: rect.top,
      height: rect.height,
      expectedPrefix: fullText.slice(0, targetIdx),
      expectedChar: fullText[targetIdx],
    }
  })
  await page.mouse.click(justifiedCharTarget.left + 2, justifiedCharTarget.top + justifiedCharTarget.height / 2)
  await page.waitForTimeout(250)
  await page.keyboard.type('Y')
  await page.waitForTimeout(300)

  const updatedJustifyText = await page.evaluate(() => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')!
    const lineEl = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line')).find(
      (el) => (el.textContent ?? '').trim().startsWith('中文公文与报告正文'),
    )
    return lineEl ? (lineEl.textContent ?? '').trim() : ''
  })
  expect(updatedJustifyText).toContain(`${justifiedCharTarget.expectedPrefix}Y${justifiedCharTarget.expectedChar}`)

  // 8. Round-trip DOCX save preserves w:jc="distribute" and w:jc="both" in word/document.xml.
  await page.keyboard.press('Control+s')
  await page.waitForTimeout(1500)

  const savedWrites = await page.evaluate(() => {
    return (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__
  })
  expect(savedWrites.length).toBeGreaterThanOrEqual(1)
  const savedZip = await JSZip.loadAsync(Uint8Array.from(savedWrites[savedWrites.length - 1]))
  const savedDocXml = await savedZip.file('word/document.xml')?.async('string')
  expect(savedDocXml).toBeTruthy()
  expect(savedDocXml).toContain('w:val="distribute"')
  expect(savedDocXml).toContain('w:val="both"')
  expect(savedDocXml).toContain('姓X名')
})
