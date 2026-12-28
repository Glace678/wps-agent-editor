import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

async function createVerticalWritingModeDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  const bodyXml = `
    <w:p>
      <w:r><w:t>第一页横排正文段落（用于验证横排不受影响）</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tblPr>
        <w:tblW w:w="9360" w:type="dxa"/>
        <w:tblLayout w:type="fixed"/>
        <w:tblBorders>
          <w:top w:val="single" w:sz="6" w:space="0" w:color="334155"/>
          <w:left w:val="single" w:sz="6" w:space="0" w:color="334155"/>
          <w:bottom w:val="single" w:sz="6" w:space="0" w:color="334155"/>
          <w:right w:val="single" w:sz="6" w:space="0" w:color="334155"/>
          <w:insideH w:val="single" w:sz="4" w:space="0" w:color="94A3B8"/>
          <w:insideV w:val="single" w:sz="4" w:space="0" w:color="94A3B8"/>
        </w:tblBorders>
      </w:tblPr>
      <w:tblGrid>
        <w:gridCol w:w="600"/>
        <w:gridCol w:w="600"/>
        <w:gridCol w:w="600"/>
        <w:gridCol w:w="600"/>
        <w:gridCol w:w="6960"/>
      </w:tblGrid>
      <w:tr>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="600" w:type="dxa"/>
            <w:textDirection w:val="tbRl"/>
            <w:shd w:val="clear" w:color="auto" w:fill="E2E8F0"/>
            <w:vAlign w:val="center"/>
          </w:tcPr>
          <w:p>
            <w:pPr><w:jc w:val="center"/></w:pPr>
            <w:r><w:t>年度财务指标汇总</w:t></w:r>
          </w:p>
        </w:tc>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="600" w:type="dxa"/>
            <w:textDirection w:val="btLr"/>
            <w:shd w:val="clear" w:color="auto" w:fill="FEF3C7"/>
            <w:vAlign w:val="center"/>
          </w:tcPr>
          <w:p>
            <w:pPr><w:jc w:val="center"/></w:pPr>
            <w:r><w:t>部门审批意见</w:t></w:r>
          </w:p>
        </w:tc>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="600" w:type="dxa"/>
            <w:textDirection w:val="tbRlV"/>
            <w:shd w:val="clear" w:color="auto" w:fill="DCFCE7"/>
            <w:vAlign w:val="center"/>
          </w:tcPr>
          <w:p>
            <w:pPr><w:jc w:val="center"/></w:pPr>
            <w:r><w:t>竖排东亚</w:t></w:r>
          </w:p>
        </w:tc>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="600" w:type="dxa"/>
            <w:textDirection w:val="tbLrV"/>
            <w:shd w:val="clear" w:color="auto" w:fill="DBEAFE"/>
            <w:vAlign w:val="center"/>
          </w:tcPr>
          <w:p>
            <w:pPr><w:jc w:val="center"/></w:pPr>
            <w:r><w:t>左起竖排</w:t></w:r>
          </w:p>
        </w:tc>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="6960" w:type="dxa"/>
            <w:vAlign w:val="center"/>
          </w:tcPr>
          <w:p>
            <w:r><w:t>横排数据单元格内容：2026年度预算执行情况正常。</w:t></w:r>
          </w:p>
        </w:tc>
      </w:tr>
    </w:tbl>
    <w:p>
      <w:pPr>
        <w:sectPr>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
        </w:sectPr>
      </w:pPr>
    </w:p>
    <w:p>
      <w:r><w:t>第二节竖排公文正文第一列内容示例</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>第二节竖排公文正文第二列内容示例</w:t></w:r>
    </w:p>
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
      <w:textDirection w:val="tbRl"/>
    </w:sectPr>
  `

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
    </Types>`,
  )

  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`,
  )

  zip.file(
    'word/_rels/document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
    </Relationships>`,
  )

  zip.file(
    'word/styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:docDefaults>
        <w:rPrDefault>
          <w:rPr>
            <w:rFonts w:ascii="Noto Sans CJK SC" w:eastAsia="Noto Sans CJK SC" w:hAnsi="Noto Sans CJK SC"/>
            <w:sz w:val="24"/>
            <w:szCs w:val="24"/>
          </w:rPr>
        </w:rPrDefault>
      </w:docDefaults>
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
      </w:style>
    </w:styles>`,
  )

  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>${bodyXml}</w:body>
    </w:document>`,
  )

  return zip.generateAsync({ type: 'uint8array' })
}

async function installVerticalWordMock(page: Page, docxBytes: Uint8Array): Promise<void> {
  const bytes = Array.from(docxBytes)
  await page.addInitScript((rawBytes: number[]) => {
    const savedWrites: number[][] = []
    Object.assign(window, { __WAE_SAVED_WRITES__: savedWrites })

    const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }
    const invoke = async (command: string, args?: unknown): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/vertical-writing-mode.docx', grantId: 'word-grant' }],
          activeFile: '/mock/vertical-writing-mode.docx',
        }
      }
      if (command === 'files_stat') {
        return {
          exists: true,
          size: savedWrites.length > 0 ? savedWrites[savedWrites.length - 1].length : rawBytes.length,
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
              : new Uint8Array(args as ArrayBuffer)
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

test('vertical table cells and tbRl section render with vertical writing-mode and preserve w:textDirection on round-trip save', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createVerticalWritingModeDocx()
  await installVerticalWordMock(page, docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(800)

  // Scroll through pages so Page 2 hydrates if virtualized
  await page.evaluate(async () => {
    const scroller = document.querySelector<HTMLElement>('.superdoc-pages-scroll, .superdoc-scroll-container, [data-superdoc-scroll]')
      ?? document.querySelector<HTMLElement>('.superdoc-page')?.parentElement?.parentElement
    if (scroller) {
      for (let y = 0; y <= scroller.scrollHeight; y += 600) {
        scroller.scrollTop = y
        await new Promise((r) => setTimeout(r, 150))
      }
      scroller.scrollTop = 0
    }
  })
  await page.waitForTimeout(400)

  const inspection = await page.evaluate(() => {
    const pages = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page'))
    const findLineInfo = (pageEl: HTMLElement, needle: string) => {
      const lines = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line'))
      const matchingLines = lines.filter((line) => (line.textContent ?? '').includes(needle))
      const firstLine = matchingLines[0]
      if (!firstLine) return null
      const lineStyle = getComputedStyle(firstLine)
      const parentEl = firstLine.parentElement
      const grandParentEl = parentEl?.parentElement
      const parentStyle = parentEl ? getComputedStyle(parentEl) : null
      const grandParentStyle = grandParentEl ? getComputedStyle(grandParentEl) : null
      const lineRect = firstLine.getBoundingClientRect()
      const cellContainer = grandParentEl?.parentElement
      const cellRect = cellContainer ? cellContainer.getBoundingClientRect() : null
      return {
        matchedLineCount: matchingLines.length,
        text: (firstLine.textContent ?? '').trim(),
        lineWritingMode: lineStyle.writingMode,
        lineTextOrientation: lineStyle.textOrientation,
        parentWritingMode: parentStyle?.writingMode ?? null,
        grandParentWritingMode: grandParentStyle?.writingMode ?? null,
        grandParentTextDirection: grandParentEl?.dataset.textDirection ?? null,
        lineRect: {
          left: Math.round(lineRect.left * 10) / 10,
          top: Math.round(lineRect.top * 10) / 10,
          width: Math.round(lineRect.width * 10) / 10,
          height: Math.round(lineRect.height * 10) / 10,
        },
        cellRect: cellRect
          ? {
              width: Math.round(cellRect.width * 10) / 10,
              height: Math.round(cellRect.height * 10) / 10,
            }
          : null,
      }
    }

    const page1 = pages[0]
    const page2 = pages[1]
    return {
      pageCount: pages.length,
      page1WritingMode: page1 ? getComputedStyle(page1).writingMode : null,
      page2WritingMode: page2 ? getComputedStyle(page2).writingMode : null,
      page2TextDirection: page2?.dataset.textDirection ?? null,
      page1Body: page1 ? findLineInfo(page1, '第一页横排正文段落') : null,
      tbRlCell: page1 ? findLineInfo(page1, '年度财务指标汇总') : null,
      btLrCell: page1 ? findLineInfo(page1, '部门审批意见') : null,
      tbRlVCell: page1 ? findLineInfo(page1, '竖排东亚') : null,
      tbLrVCell: page1 ? findLineInfo(page1, '左起竖排') : null,
      horizontalCell: page1 ? findLineInfo(page1, '横排数据单元格内容') : null,
      page2Col1: page2 ? findLineInfo(page2, '第二节竖排公文正文第一列') : null,
      page2Col2: page2 ? findLineInfo(page2, '第二节竖排公文正文第二列') : null,
    }
  })

  expect(inspection.pageCount).toBe(2)

  // Page 1 remains horizontal-tb
  expect(inspection.page1WritingMode).toBe('horizontal-tb')
  expect(inspection.page1Body?.lineWritingMode).toBe('horizontal-tb')
  expect(inspection.horizontalCell?.lineWritingMode).toBe('horizontal-tb')

  // tbRl cell: vertical-rl, single vertical line (no forced 2-char wrapping), height > width
  expect(inspection.tbRlCell).not.toBeNull()
  expect(inspection.tbRlCell!.lineWritingMode).toBe('vertical-rl')
  expect(inspection.tbRlCell!.matchedLineCount).toBe(1)
  expect(inspection.tbRlCell!.cellRect!.height).toBeGreaterThan(inspection.tbRlCell!.cellRect!.width)

  // btLr cell: distinct bottom-to-top writing-mode (sideways-lr), single vertical line, height > width
  expect(inspection.btLrCell).not.toBeNull()
  expect(inspection.btLrCell!.lineWritingMode).not.toBe('horizontal-tb')
  expect(inspection.btLrCell!.lineWritingMode).not.toBe(inspection.tbRlCell!.lineWritingMode)
  expect(inspection.btLrCell!.matchedLineCount).toBe(1)
  expect(inspection.btLrCell!.cellRect!.height).toBeGreaterThan(inspection.btLrCell!.cellRect!.width)

  // tbRlV & tbLrV cells: upright vertical writing modes
  expect(inspection.tbRlVCell).not.toBeNull()
  expect(inspection.tbRlVCell!.lineWritingMode).toBe('vertical-rl')
  expect(inspection.tbRlVCell!.lineTextOrientation).toBe('upright')
  expect(inspection.tbRlVCell!.matchedLineCount).toBe(1)

  expect(inspection.tbLrVCell).not.toBeNull()
  expect(inspection.tbLrVCell!.lineWritingMode).toBe('vertical-lr')
  expect(inspection.tbLrVCell!.lineTextOrientation).toBe('upright')
  expect(inspection.tbLrVCell!.matchedLineCount).toBe(1)

  // Page 2 tbRl section: vertical-rl on page & body paragraphs, col 1 positioned to the right of col 2
  expect(inspection.page2WritingMode).toBe('vertical-rl')
  expect(inspection.page2TextDirection).toBe('tbRl')
  expect(inspection.page2Col1).not.toBeNull()
  expect(inspection.page2Col2).not.toBeNull()
  expect(inspection.page2Col1!.lineWritingMode).toBe('vertical-rl')
  expect(inspection.page2Col2!.lineWritingMode).toBe('vertical-rl')
  expect(inspection.page2Col1!.lineRect.left).toBeGreaterThan(inspection.page2Col2!.lineRect.left)

  if (process.env.WAE_VERTICAL_SCREENSHOT_DIR) {
    const dir = process.env.WAE_VERTICAL_SCREENSHOT_DIR
    await page.locator('.superdoc-page').nth(0).screenshot({ path: `${dir}/vertical-writing-mode-page1.png` })
    await page.evaluate(() => {
      const p2 = document.querySelectorAll<HTMLElement>('.superdoc-page')[1]
      p2?.scrollIntoView({ block: 'start' })
    })
    await page.waitForTimeout(300)
    await page.locator('.superdoc-page').nth(1).screenshot({ path: `${dir}/vertical-writing-mode-page2.png` })
  }

  // Round-trip export check: Ctrl+S preserves w:tcPr/w:textDirection and w:sectPr/w:textDirection
  await page.locator('.superdoc-page').nth(0).scrollIntoViewIfNeeded()
  await page.waitForTimeout(200)
  await page.keyboard.press('Control+s')
  await page.waitForTimeout(1200)

  const savedWrites = await page.evaluate(() => {
    return (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__
  })
  expect(savedWrites.length).toBeGreaterThanOrEqual(1)

  const savedZip = await JSZip.loadAsync(Uint8Array.from(savedWrites[savedWrites.length - 1]))
  const savedDocXml = await savedZip.file('word/document.xml')?.async('string')
  expect(savedDocXml).toBeTruthy()
  expect(savedDocXml).toContain('<w:textDirection w:val="tbRl"')
  expect(savedDocXml).toContain('<w:textDirection w:val="btLr"')
  expect(savedDocXml).toContain('<w:textDirection w:val="tbRlV"')
  expect(savedDocXml).toContain('<w:textDirection w:val="tbLrV"')
  // Verify section-level w:sectPr/w:textDirection is preserved
  expect(savedDocXml).toMatch(/<w:sectPr\b[\s\S]*?<w:textDirection w:val="tbRl"/)
})
