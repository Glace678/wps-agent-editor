import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

async function createDiagonalBordersTableDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>斜线表头回归验证文档</w:t></w:r></w:p>
    <w:tbl>
      <w:tblPr>
        <w:tblW w:w="9000" w:type="dxa"/>
        <w:tblBorders>
          <w:top w:val="single" w:sz="4" w:space="0" w:color="000000"/>
          <w:left w:val="single" w:sz="4" w:space="0" w:color="000000"/>
          <w:bottom w:val="single" w:sz="4" w:space="0" w:color="000000"/>
          <w:right w:val="single" w:sz="4" w:space="0" w:color="000000"/>
          <w:insideH w:val="single" w:sz="4" w:space="0" w:color="000000"/>
          <w:insideV w:val="single" w:sz="4" w:space="0" w:color="000000"/>
        </w:tblBorders>
      </w:tblPr>
      <w:tblGrid>
        <w:gridCol w:w="4500"/>
        <w:gridCol w:w="4500"/>
      </w:tblGrid>
      <w:tr>
        <w:trPr><w:trHeight w:val="1200" w:hRule="atLeast"/></w:trPr>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="4500" w:type="dxa"/>
            <w:tcBorders>
              <w:tl2br w:val="single" w:sz="8" w:space="0" w:color="FF0000"/>
            </w:tcBorders>
          </w:tcPr>
          <w:p><w:r><w:t>项目\\月份</w:t></w:r></w:p>
        </w:tc>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="4500" w:type="dxa"/>
            <w:tcBorders>
              <w:tr2bl w:val="dashed" w:sz="8" w:space="0" w:color="0000FF"/>
            </w:tcBorders>
          </w:tcPr>
          <w:p><w:r><w:t>一月</w:t></w:r></w:p>
        </w:tc>
      </w:tr>
      <w:tr>
        <w:trPr><w:trHeight w:val="1200" w:hRule="atLeast"/></w:trPr>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="4500" w:type="dxa"/>
            <w:tcBorders>
              <w:tl2br w:val="double" w:sz="6" w:space="0" w:color="008000"/>
              <w:tr2bl w:val="single" w:sz="6" w:space="0" w:color="800080"/>
            </w:tcBorders>
          </w:tcPr>
          <w:p><w:r><w:t>双斜线</w:t></w:r></w:p>
        </w:tc>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="4500" w:type="dxa"/>
          </w:tcPr>
          <w:p><w:r><w:t>普通对照</w:t></w:r></w:p>
        </w:tc>
      </w:tr>
    </w:tbl>
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
    </w:sectPr>
  </w:body>
</w:document>`

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`)
  zip.folder('word')?.file('document.xml', documentXml)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
  </w:style>
</w:styles>`)

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

const docxBytesPromise = createDiagonalBordersTableDocx()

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
          openFiles: [{ path: '/mock/diagonal-borders.docx', grantId: 'word-grant' }],
          activeFile: '/mock/diagonal-borders.docx',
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

interface DiagonalLineInfo {
  direction: string | null
  x1: number
  y1: number
  x2: number
  y2: number
  stroke: string | null
  strokeWidth: number
  strokeDasharray: string | null
}

interface CellAuditInfo {
  text: string
  svgCount: number
  ariaHidden: string | null
  pointerEvents: string | null
  viewBox: string | null
  svgBeforeContent: boolean
  borderTopWidth: number
  borderLeftWidth: number
  lines: DiagonalLineInfo[]
}

test('Word table diagonal borders render as non-interactive vector SVG in screen and print media without blocking edits', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installWordDesktopMock(page)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')

  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  const diagonalSvgs = page.locator('.superdoc-page svg[data-superdoc-diagonal-border="true"]')
  await expect(diagonalSvgs).toHaveCount(3, { timeout: 15_000 })

  const cells = await page.evaluate((): CellAuditInfo[] => {
    const tableFragment = document.querySelector<HTMLElement>('.superdoc-page .superdoc-table-fragment')
    if (!tableFragment) {
      return []
    }
    const cellEls = Array.from(tableFragment.children).filter(
      (el): el is HTMLElement => el instanceof HTMLElement && el.tagName === 'DIV' && !el.className.includes('compound-border'),
    )
    return cellEls.map((cellEl) => {
      const svgs = Array.from(cellEl.querySelectorAll<SVGSVGElement>('svg[data-superdoc-diagonal-border="true"]'))
      const firstSvg = svgs[0] ?? null
      const computedCell = window.getComputedStyle(cellEl)
      const computedSvg = firstSvg ? window.getComputedStyle(firstSvg) : null
      const contentChild = Array.from(cellEl.children).find(
        (child): child is HTMLElement => child instanceof HTMLElement && child.tagName === 'DIV',
      ) ?? null
      const svgBeforeContent = Boolean(
        firstSvg
        && contentChild
        && (firstSvg.compareDocumentPosition(contentChild) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      )
      const lines = firstSvg
        ? Array.from(firstSvg.querySelectorAll<SVGLineElement>('line')).map((line) => ({
            direction: line.getAttribute('data-diagonal-direction'),
            x1: Number(line.getAttribute('x1')),
            y1: Number(line.getAttribute('y1')),
            x2: Number(line.getAttribute('x2')),
            y2: Number(line.getAttribute('y2')),
            stroke: line.getAttribute('stroke'),
            strokeWidth: Number(line.getAttribute('stroke-width')),
            strokeDasharray: line.getAttribute('stroke-dasharray'),
          }))
        : []
      return {
        text: (cellEl.textContent ?? '').trim(),
        svgCount: svgs.length,
        ariaHidden: firstSvg?.getAttribute('aria-hidden') ?? null,
        pointerEvents: computedSvg?.pointerEvents ?? null,
        viewBox: firstSvg?.getAttribute('viewBox') ?? null,
        svgBeforeContent,
        borderTopWidth: parseFloat(computedCell.borderTopWidth) || 0,
        borderLeftWidth: parseFloat(computedCell.borderLeftWidth) || 0,
        lines,
      }
    })
  })

  expect(cells.length).toBe(4)

  // Cell 1: red solid tl2br + inherited table orthogonal borders
  const cell1 = cells[0]
  expect(cell1.text).toContain('项目\\月份')
  expect(cell1.svgCount).toBe(1)
  expect(cell1.ariaHidden).toBe('true')
  expect(cell1.pointerEvents).toBe('none')
  expect(cell1.svgBeforeContent).toBe(true)
  expect(cell1.borderTopWidth).toBeGreaterThan(0)
  expect(cell1.borderLeftWidth).toBeGreaterThan(0)
  expect(cell1.lines.length).toBe(1)
  expect(cell1.lines[0].direction).toBe('tl2br')
  expect(cell1.lines[0].stroke).toBe('#FF0000')
  expect(cell1.lines[0].x1).toBe(0)
  expect(cell1.lines[0].y1).toBe(0)
  expect(cell1.lines[0].x2).toBeGreaterThan(0)
  expect(cell1.lines[0].y2).toBeGreaterThan(0)
  expect(cell1.lines[0].strokeDasharray).toBeNull()

  // Cell 2: blue dashed tr2bl
  const cell2 = cells[1]
  expect(cell2.text).toContain('一月')
  expect(cell2.svgCount).toBe(1)
  expect(cell2.ariaHidden).toBe('true')
  expect(cell2.pointerEvents).toBe('none')
  expect(cell2.lines.length).toBe(1)
  expect(cell2.lines[0].direction).toBe('tr2bl')
  expect(cell2.lines[0].stroke).toBe('#0000FF')
  expect(cell2.lines[0].x1).toBeGreaterThan(0)
  expect(cell2.lines[0].y1).toBe(0)
  expect(cell2.lines[0].x2).toBe(0)
  expect(cell2.lines[0].y2).toBeGreaterThan(0)
  expect(cell2.lines[0].strokeDasharray).toBeTruthy()

  // Cell 3: crossing double tl2br (2 parallel lines) + single tr2bl (1 line)
  const cell3 = cells[2]
  expect(cell3.text).toContain('双斜线')
  expect(cell3.svgCount).toBe(1)
  expect(cell3.ariaHidden).toBe('true')
  expect(cell3.pointerEvents).toBe('none')
  const cell3Tl2br = cell3.lines.filter((line) => line.direction === 'tl2br')
  const cell3Tr2bl = cell3.lines.filter((line) => line.direction === 'tr2bl')
  expect(cell3Tl2br.length).toBe(2)
  expect(cell3Tl2br.every((line) => line.stroke === '#008000')).toBe(true)
  expect(Math.abs(cell3Tl2br[0].x1 - cell3Tl2br[1].x1) + Math.abs(cell3Tl2br[0].y1 - cell3Tl2br[1].y1)).toBeGreaterThan(0.5)
  expect(cell3Tr2bl.length).toBe(1)
  expect(cell3Tr2bl[0].stroke).toBe('#800080')

  // Cell 4: control cell with no diagonal borders
  const cell4 = cells[3]
  expect(cell4.text).toContain('普通对照')
  expect(cell4.svgCount).toBe(0)

  if (process.env.WAE_DIAGONAL_SCREENSHOT_PATH) {
    await page.screenshot({ path: process.env.WAE_DIAGONAL_SCREENSHOT_PATH, fullPage: false })
  }

  // Clicking a cell with a diagonal border must allow typing text without removing the SVG
  const cell1Box = await page.evaluate(() => {
    const tableFragment = document.querySelector<HTMLElement>('.superdoc-page .superdoc-table-fragment')
    const firstCell = tableFragment?.querySelector<HTMLElement>(':scope > div')
    const rect = firstCell?.getBoundingClientRect()
    return rect ? { x: rect.left + 16, y: rect.top + 16 } : null
  })
  expect(cell1Box).not.toBeNull()
  if (cell1Box) {
    await page.mouse.click(cell1Box.x, cell1Box.y)
    await page.keyboard.type('OK')
  }
  await expect.poll(async () => {
    return page.evaluate(() => {
      const tableFragment = document.querySelector<HTMLElement>('.superdoc-page .superdoc-table-fragment')
      return tableFragment?.textContent ?? ''
    })
  }, { timeout: 5_000 }).toContain('OK')
  await expect(diagonalSvgs).toHaveCount(3)

  // Print media check: vector SVGs must remain visible in print preview
  await page.emulateMedia({ media: 'print' })
  await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')))
  const printVisibleSvgCount = await page.evaluate(() => {
    const svgs = Array.from(document.querySelectorAll<SVGSVGElement>('.superdoc-page svg[data-superdoc-diagonal-border="true"]'))
    return svgs.filter((svg) => {
      const style = window.getComputedStyle(svg)
      const rect = svg.getBoundingClientRect()
      return style.display !== 'none' && style.visibility === 'visible' && rect.width > 0 && rect.height > 0
    }).length
  })
  expect(printVisibleSvgCount).toBe(3)

  if (process.env.WAE_DIAGONAL_PRINT_SCREENSHOT_PATH) {
    await page.screenshot({ path: process.env.WAE_DIAGONAL_PRINT_SCREENSHOT_PATH, fullPage: false })
  }

  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
  await page.emulateMedia({ media: 'screen' })
})
