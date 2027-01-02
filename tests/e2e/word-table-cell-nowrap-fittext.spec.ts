import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

async function createTableCellNoWrapFitTextDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  // 1200 dxa = 80px (at 96 DPI: 1200 / 20 * 96 / 72 = 80px)
  // 2400 dxa = 160px
  const bodyXml = `
    <w:p>
      <w:r><w:t>表格单元格 w:noWrap 与 w:tcFitText 排版验证</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tblPr>
        <w:tblW w:w="7200" w:type="dxa"/>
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
        <w:gridCol w:w="1200"/>
        <w:gridCol w:w="2400"/>
        <w:gridCol w:w="1200"/>
        <w:gridCol w:w="1200"/>
        <w:gridCol w:w="1200"/>
      </w:tblGrid>
      <w:tr>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="1200" w:type="dxa"/>
            <w:noWrap/>
          </w:tcPr>
          <w:p>
            <w:r><w:t>NOWRAP-2026年度财务审批编号超长文本不折行测试</w:t></w:r>
          </w:p>
        </w:tc>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="2400" w:type="dxa"/>
            <w:tcFitText/>
          </w:tcPr>
          <w:p>
            <w:r><w:t>姓名</w:t></w:r>
          </w:p>
        </w:tc>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="1200" w:type="dxa"/>
            <w:tcFitText/>
          </w:tcPr>
          <w:p>
            <w:r><w:t>财政预算执行审批单长标题压缩测试</w:t></w:r>
          </w:p>
        </w:tc>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="1200" w:type="dxa"/>
            <w:tcFitText/>
          </w:tcPr>
          <w:p>
            <w:pPr><w:jc w:val="center"/></w:pPr>
            <w:r><w:t>居中适应文字超宽压缩校验</w:t></w:r>
          </w:p>
        </w:tc>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="1200" w:type="dxa"/>
          </w:tcPr>
          <w:p>
            <w:r><w:t>普通单元格自动折行对照长文本内容用于确认无回归</w:t></w:r>
          </w:p>
        </w:tc>
      </w:tr>
      <w:tr>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="1200" w:type="dxa"/>
            <w:noWrap/>
          </w:tcPr>
          <w:p>
            <w:r><w:t>单行行高验证NO-WRAP-LONG-TEXT-CLIP</w:t></w:r>
          </w:p>
        </w:tc>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="2400" w:type="dxa"/>
            <w:tcFitText/>
          </w:tcPr>
          <w:p>
            <w:r><w:t>部门</w:t></w:r>
          </w:p>
        </w:tc>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="1200" w:type="dxa"/>
            <w:tcFitText/>
          </w:tcPr>
          <w:p>
            <w:r><w:t>单行行高验证长标题适应压缩</w:t></w:r>
          </w:p>
        </w:tc>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="1200" w:type="dxa"/>
          </w:tcPr>
          <w:p>
            <w:r><w:t>正常短词</w:t></w:r>
          </w:p>
        </w:tc>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="1200" w:type="dxa"/>
          </w:tcPr>
          <w:p>
            <w:r><w:t>单行对照</w:t></w:r>
          </w:p>
        </w:tc>
      </w:tr>
    </w:tbl>
    <w:p>
      <w:r><w:t>自动列宽表格（AutoFit + w:noWrap 列宽协商）</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tblPr>
        <w:tblW w:w="0" w:type="auto"/>
        <w:tblLayout w:type="autofit"/>
        <w:tblBorders>
          <w:top w:val="single" w:sz="6" w:space="0" w:color="334155"/>
          <w:left w:val="single" w:sz="6" w:space="0" w:color="334155"/>
          <w:bottom w:val="single" w:sz="6" w:space="0" w:color="334155"/>
          <w:right w:val="single" w:sz="6" w:space="0" w:color="334155"/>
          <w:insideH w:val="single" w:sz="4" w:space="0" w:color="94A3B8"/>
          <w:insideV w:val="single" w:sz="4" w:space="0" w:color="94A3B8"/>
        </w:tblBorders>
      </w:tblPr>
      <w:tr>
        <w:tc>
          <w:tcPr>
            <w:noWrap/>
          </w:tcPr>
          <w:p>
            <w:r><w:t>AUTOFIT-NOWRAP-20260101-编号列</w:t></w:r>
          </w:p>
        </w:tc>
        <w:tc>
          <w:tcPr/>
          <w:p>
            <w:r><w:t>常规说明列文本内容用于配合自动列宽表格进行列宽协商测试</w:t></w:r>
          </w:p>
        </w:tc>
      </w:tr>
    </w:tbl>
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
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
  zip.folder('_rels')?.file(
    '.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`,
  )
  zip.folder('word')?.folder('_rels')?.file(
    'document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
    </Relationships>`,
  )
  zip.folder('word')?.file(
    'document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>${bodyXml}</w:body>
    </w:document>`,
  )
  zip.folder('word')?.file(
    'styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr>
      </w:style>
    </w:styles>`,
  )

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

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
          openFiles: [{ path: '/mock/table-nowrap-fittext.docx', grantId: 'word-grant' }],
          activeFile: '/mock/table-nowrap-fittext.docx',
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

test('table cell w:noWrap and w:tcFitText measure, render, and round-trip accurately', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createTableCellNoWrapFitTextDocx()
  await installWordDesktopMock(page, docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(800)

  if (process.env.WAE_TABLE_NOWRAP_FITTEXT_SCREENSHOT_PATH) {
    await page.locator('.superdoc-page').first().screenshot({
      path: process.env.WAE_TABLE_NOWRAP_FITTEXT_SCREENSHOT_PATH,
    })
  }

  const cellMetrics = await page.evaluate(() => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')
    if (!pageEl) return null

    const findCellByText = (needle: string) => {
      const lines = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line'))
      const matchingLine = lines.find((el) => (el.textContent ?? '').includes(needle))
      if (!matchingLine) return null
      // Walk up to the absolute-positioned cell element (direct child with overflow: hidden & border-box)
      let cellEl: HTMLElement | null = matchingLine.parentElement
      while (cellEl && cellEl !== pageEl) {
        const cs = getComputedStyle(cellEl)
        if (cs.position === 'absolute' && cs.boxSizing === 'border-box' && cellEl.style.width && cellEl.style.height) {
          break
        }
        cellEl = cellEl.parentElement
      }
      if (!cellEl || cellEl === pageEl) return null

      const cellRect = cellEl.getBoundingClientRect()
      const cellCs = getComputedStyle(cellEl)
      const paddingLeft = Number.parseFloat(cellCs.paddingLeft) || 0
      const paddingRight = Number.parseFloat(cellCs.paddingRight) || 0
      const contentWidth = Math.max(0, cellRect.width - paddingLeft - paddingRight)
      const contentLeft = cellRect.left + paddingLeft
      const contentRight = cellRect.right - paddingRight

      const cellLines = Array.from(cellEl.querySelectorAll<HTMLElement>('.superdoc-line'))
      const firstLine = cellLines[0]
      const firstLineCs = firstLine ? getComputedStyle(firstLine) : null
      const fitInner = firstLine?.querySelector<HTMLElement>('.superdoc-tc-fit-text-inner') ?? null
      const fitInnerRect = fitInner ? fitInner.getBoundingClientRect() : null
      const fitInnerCs = fitInner ? getComputedStyle(fitInner) : null

      let firstGlyphLeft: number | null = null
      let lastGlyphRight: number | null = null
      if (firstLine) {
        const textNodes: Text[] = []
        const walker = document.createTreeWalker(firstLine, NodeFilter.SHOW_TEXT)
        let node: Node | null
        while ((node = walker.nextNode())) {
          if (node.nodeValue && node.nodeValue.length > 0) textNodes.push(node as Text)
        }
        if (textNodes.length > 0) {
          const firstNode = textNodes[0]
          const r1 = document.createRange()
          r1.setStart(firstNode, 0)
          r1.setEnd(firstNode, 1)
          firstGlyphLeft = r1.getBoundingClientRect().left

          const lastNode = textNodes[textNodes.length - 1]
          const lastLen = lastNode.nodeValue!.length
          const r2 = document.createRange()
          r2.setStart(lastNode, Math.max(0, lastLen - 1))
          r2.setEnd(lastNode, lastLen)
          lastGlyphRight = r2.getBoundingClientRect().right
        }
      }

      return {
        text: (cellEl.textContent ?? '').trim(),
        lineCount: cellLines.length,
        cellWidth: cellRect.width,
        cellHeight: cellRect.height,
        contentWidth,
        contentLeft,
        contentRight,
        overflow: cellCs.overflow,
        lineWhiteSpace: firstLineCs?.whiteSpace ?? '',
        lineLetterSpacing: firstLine?.style.letterSpacing ?? '',
        lineDatasetNoWrap: firstLine?.dataset.superdocNoWrap ?? null,
        lineDatasetTcFitText: firstLine?.dataset.superdocTcFitText ?? null,
        hasJustifyTail: Boolean(firstLine?.querySelector('[data-superdoc-justify-tail="true"]')),
        firstGlyphLeft,
        lastGlyphRight,
        glyphSpanWidth: firstGlyphLeft != null && lastGlyphRight != null ? lastGlyphRight - firstGlyphLeft : null,
        fitInnerTransform: fitInnerCs?.transform ?? null,
        fitInnerOrigin: fitInner?.style.transformOrigin ?? null,
        fitInnerVisualLeft: fitInnerRect?.left ?? null,
        fitInnerVisualRight: fitInnerRect?.right ?? null,
        fitInnerVisualWidth: fitInnerRect?.width ?? null,
      }
    }

    return {
      row1NoWrap: findCellByText('NOWRAP-2026'),
      row1FitShort: findCellByText('姓名'),
      row1FitLong: findCellByText('财政预算执行审批单'),
      row1FitCenter: findCellByText('居中适应文字'),
      row1Control: findCellByText('普通单'),
      row2NoWrap: findCellByText('NO-WRAP-LONG-TEXT-CLIP'),
      row2FitShort: findCellByText('部门'),
      row2FitLong: findCellByText('单行行高验证长标题适应压缩'),
      autoFitNoWrap: findCellByText('AUTOFIT-NOWRAP-20260101'),
    }
  })

  expect(cellMetrics).not.toBeNull()
  if (!cellMetrics) return

  // 1. Fixed 80px column + w:noWrap: single line, overflow: hidden, single-line height on row 2 (no wrapping control cell in row 2).
  expect(cellMetrics.row1NoWrap).not.toBeNull()
  expect(cellMetrics.row1NoWrap!.lineCount).toBe(1)
  expect(cellMetrics.row1NoWrap!.overflow).toBe('hidden')
  expect(cellMetrics.row1NoWrap!.lineWhiteSpace).toBe('nowrap')
  expect(cellMetrics.row1NoWrap!.lineDatasetNoWrap).toBe('true')
  expect(cellMetrics.row1NoWrap!.cellWidth).toBeLessThanOrEqual(85)

  expect(cellMetrics.row2NoWrap).not.toBeNull()
  expect(cellMetrics.row2NoWrap!.lineCount).toBe(1)
  expect(cellMetrics.row2NoWrap!.cellHeight).toBeLessThan(40)

  // 2. Fixed 160px column + w:tcFitText short label ("姓名"): single line, stretched across available cell content width.
  expect(cellMetrics.row1FitShort).not.toBeNull()
  expect(cellMetrics.row1FitShort!.lineCount).toBe(1)
  expect(cellMetrics.row1FitShort!.lineDatasetTcFitText).toBe('expand')
  expect(cellMetrics.row1FitShort!.hasJustifyTail).toBe(true)
  expect(parseFloat(cellMetrics.row1FitShort!.lineLetterSpacing)).toBeGreaterThan(50)
  expect(cellMetrics.row1FitShort!.glyphSpanWidth!).toBeGreaterThan(100)
  expect(Math.abs(cellMetrics.row1FitShort!.glyphSpanWidth! - cellMetrics.row1FitShort!.contentWidth)).toBeLessThanOrEqual(4)
  expect(cellMetrics.row1FitShort!.lastGlyphRight!).toBeLessThanOrEqual(cellMetrics.row1FitShort!.contentRight + 2)

  // 3. Fixed 80px column + w:tcFitText long title: single line, single-line row height, horizontal scaleX fits inside content width.
  expect(cellMetrics.row1FitLong).not.toBeNull()
  expect(cellMetrics.row1FitLong!.lineCount).toBe(1)
  expect(cellMetrics.row1FitLong!.lineDatasetTcFitText).toBe('compress')
  expect(cellMetrics.row1FitLong!.fitInnerTransform).toContain('matrix(')
  expect(cellMetrics.row1FitLong!.fitInnerOrigin).toBe('left center')
  expect(cellMetrics.row1FitLong!.fitInnerVisualWidth!).toBeLessThanOrEqual(cellMetrics.row1FitLong!.contentWidth + 2)

  expect(cellMetrics.row2FitLong).not.toBeNull()
  expect(cellMetrics.row2FitLong!.lineCount).toBe(1)
  expect(cellMetrics.row2FitLong!.cellHeight).toBeLessThan(40)

  // 3b. Centered w:tcFitText over-wide text stays within cell horizontal bounds without clipping.
  expect(cellMetrics.row1FitCenter).not.toBeNull()
  expect(cellMetrics.row1FitCenter!.lineCount).toBe(1)
  expect(cellMetrics.row1FitCenter!.fitInnerOrigin).toBe('center center')
  expect(cellMetrics.row1FitCenter!.fitInnerVisualLeft!).toBeGreaterThanOrEqual(cellMetrics.row1FitCenter!.contentLeft - 2)
  expect(cellMetrics.row1FitCenter!.fitInnerVisualRight!).toBeLessThanOrEqual(cellMetrics.row1FitCenter!.contentRight + 2)

  // 4. Control cell (80px fixed column, normal wrapping): wraps into multiple lines and is taller than row 2.
  expect(cellMetrics.row1Control).not.toBeNull()
  expect(cellMetrics.row1Control!.lineCount).toBeGreaterThan(1)
  expect(cellMetrics.row1Control!.cellHeight).toBeGreaterThan(cellMetrics.row2NoWrap!.cellHeight + 15)

  // 5. AutoFit table with w:noWrap cell: negotiates wider column width and stays single-line.
  expect(cellMetrics.autoFitNoWrap).not.toBeNull()
  expect(cellMetrics.autoFitNoWrap!.lineCount).toBe(1)
  expect(cellMetrics.autoFitNoWrap!.cellWidth).toBeGreaterThan(120)
  expect(cellMetrics.autoFitNoWrap!.cellHeight).toBeLessThan(40)

  // 6. Save/export round-trip preserves w:noWrap and w:tcFitText in word/document.xml.
  await page.keyboard.press('Control+s')
  await page.waitForTimeout(1500)

  const savedWrites = await page.evaluate(() => {
    return (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__
  })
  expect(savedWrites.length).toBeGreaterThanOrEqual(1)
  const savedZip = await JSZip.loadAsync(Uint8Array.from(savedWrites[savedWrites.length - 1]))
  const savedDocXml = await savedZip.file('word/document.xml')?.async('string')
  expect(savedDocXml).toBeTruthy()
  expect(savedDocXml).toContain('<w:noWrap')
  expect(savedDocXml).toContain('<w:tcFitText')
})
