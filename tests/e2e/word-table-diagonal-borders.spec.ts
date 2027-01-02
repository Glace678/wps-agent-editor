import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

async function createDiagonalBordersDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  const bodyXml = `
    <w:p>
      <w:r><w:t>中文斜线表头与交叉对角线回归测试</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tblPr>
        <w:tblW w:w="8640" w:type="dxa"/>
        <w:tblLayout w:type="fixed"/>
        <w:tblBorders>
          <w:top w:val="single" w:sz="6" w:space="0" w:color="1E293B"/>
          <w:left w:val="single" w:sz="6" w:space="0" w:color="1E293B"/>
          <w:bottom w:val="single" w:sz="6" w:space="0" w:color="1E293B"/>
          <w:right w:val="single" w:sz="6" w:space="0" w:color="1E293B"/>
          <w:insideH w:val="single" w:sz="4" w:space="0" w:color="475569"/>
          <w:insideV w:val="single" w:sz="4" w:space="0" w:color="475569"/>
        </w:tblBorders>
      </w:tblPr>
      <w:tblGrid>
        <w:gridCol w:w="4320"/>
        <w:gridCol w:w="4320"/>
      </w:tblGrid>
      <w:tr>
        <w:trPr>
          <w:trHeight w:val="1200" w:hRule="atLeast"/>
        </w:trPr>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="4320" w:type="dxa"/>
            <w:shd w:val="clear" w:color="auto" w:fill="FEF2F2"/>
            <w:tcBorders>
              <w:tl2br w:val="single" w:sz="8" w:space="0" w:color="FF0000"/>
            </w:tcBorders>
          </w:tcPr>
          <w:p>
            <w:r><w:t>项目\\月份</w:t></w:r>
          </w:p>
        </w:tc>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="4320" w:type="dxa"/>
            <w:shd w:val="clear" w:color="auto" w:fill="EFF6FF"/>
            <w:tcBorders>
              <w:tr2bl w:val="dashed" w:sz="8" w:space="0" w:color="0000FF"/>
            </w:tcBorders>
          </w:tcPr>
          <w:p>
            <w:r><w:t>蓝虚反斜线</w:t></w:r>
          </w:p>
        </w:tc>
      </w:tr>
      <w:tr>
        <w:trPr>
          <w:trHeight w:val="1200" w:hRule="atLeast"/>
        </w:trPr>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="4320" w:type="dxa"/>
            <w:shd w:val="clear" w:color="auto" w:fill="F0FDF4"/>
            <w:tcBorders>
              <w:tl2br w:val="double" w:sz="6" w:space="0" w:color="15803D"/>
              <w:tr2bl w:val="single" w:sz="6" w:space="0" w:color="7C3AED"/>
            </w:tcBorders>
          </w:tcPr>
          <w:p>
            <w:r><w:t>双线交叉斜线</w:t></w:r>
          </w:p>
        </w:tc>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="4320" w:type="dxa"/>
          </w:tcPr>
          <w:p>
            <w:r><w:t>普通对照单元格</w:t></w:r>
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

async function installDiagonalWordMock(page: Page, docxBytes: Uint8Array): Promise<void> {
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
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/table-diagonal-borders.docx', grantId: 'word-grant' }],
          activeFile: '/mock/table-diagonal-borders.docx',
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
    const callbacks = new Map<number, (payload: unknown) => void>()
    let callbackId = 0
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback(callback: (payload: unknown) => void) {
          callbackId += 1
          callbacks.set(callbackId, callback)
          return callbackId
        },
        unregisterCallback(id: number) {
          callbacks.delete(id)
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener() {},
      },
    })
  }, bytes)
}

test.describe('Word table cell diagonal borders (w:tl2br & w:tr2bl) SVG rendering', () => {
  test('renders tl2br, tr2bl, crossed double diagonals, preserves orthogonal borders, supports editing and print', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(90_000))
    const docxBytes = await createDiagonalBordersDocx()
    await installDiagonalWordMock(page, docxBytes)

    await page.setViewportSize({ width: 1280, height: 900 })
    await page.goto('/')

    const tableFragment = page.locator('.superdoc-table-fragment').first()
    await expect(tableFragment).toBeVisible({ timeout: 30_000 })

    // Wait for diagonal border SVGs to be mounted
    const diagonalSvgs = tableFragment.locator('svg[data-superdoc-diagonal-border="true"]')
    await expect(diagonalSvgs).toHaveCount(3, { timeout: 15_000 })

    const cellReport = await tableFragment.evaluate((tableEl) => {
      const cellEls = Array.from(tableEl.children).filter(
        (el): el is HTMLElement => el.tagName === 'DIV' && !el.classList.contains('superdoc-compound-border-rect') && !el.classList.contains('superdoc-compound-border-mid'),
      )
      return cellEls.map((cell) => {
        const svg = cell.querySelector('svg[data-superdoc-diagonal-border="true"]')
        const computedSvg = svg ? window.getComputedStyle(svg) : null
        const computedCell = window.getComputedStyle(cell)
        const lines = svg
          ? Array.from(svg.querySelectorAll('line')).map((line) => ({
            direction: line.getAttribute('data-diagonal-direction'),
            x1: Number(line.getAttribute('x1')),
            y1: Number(line.getAttribute('y1')),
            x2: Number(line.getAttribute('x2')),
            y2: Number(line.getAttribute('y2')),
            stroke: line.getAttribute('stroke'),
            strokeWidth: Number(line.getAttribute('stroke-width')),
            dashArray: line.getAttribute('stroke-dasharray'),
          }))
          : []
        const firstChildTag = cell.firstElementChild?.tagName.toLowerCase() ?? null
        return {
          text: (cell.textContent ?? '').trim(),
          hasSvg: Boolean(svg),
          ariaHidden: svg?.getAttribute('aria-hidden') ?? null,
          pointerEvents: computedSvg?.pointerEvents ?? null,
          viewBox: svg?.getAttribute('viewBox') ?? null,
          firstChildTag,
          borderTopWidth: parseFloat(computedCell.borderTopWidth),
          borderLeftWidth: parseFloat(computedCell.borderLeftWidth),
          lines,
        }
      })
    })

    expect(cellReport).toHaveLength(4)

    // Cell 1: tl2br red solid + inherited table orthogonal borders (top & left boundary)
    const cell1 = cellReport[0]
    expect(cell1.text).toContain('项目\\月份')
    expect(cell1.hasSvg).toBe(true)
    expect(cell1.ariaHidden).toBe('true')
    expect(cell1.pointerEvents).toBe('none')
    expect(cell1.firstChildTag).toBe('svg')
    expect(cell1.borderTopWidth).toBeGreaterThan(0)
    expect(cell1.borderLeftWidth).toBeGreaterThan(0)
    expect(cell1.lines).toHaveLength(1)
    expect(cell1.lines[0].direction).toBe('tl2br')
    expect(cell1.lines[0].stroke?.toUpperCase()).toBe('#FF0000')
    expect(cell1.lines[0].x1).toBe(0)
    expect(cell1.lines[0].y1).toBe(0)
    expect(cell1.lines[0].x2).toBeGreaterThan(0)
    expect(cell1.lines[0].y2).toBeGreaterThan(0)
    expect(cell1.lines[0].dashArray).toBeNull()

    // Cell 2: tr2bl blue dashed
    const cell2 = cellReport[1]
    expect(cell2.text).toContain('蓝虚反斜线')
    expect(cell2.hasSvg).toBe(true)
    expect(cell2.ariaHidden).toBe('true')
    expect(cell2.pointerEvents).toBe('none')
    expect(cell2.lines).toHaveLength(1)
    expect(cell2.lines[0].direction).toBe('tr2bl')
    expect(cell2.lines[0].stroke?.toUpperCase()).toBe('#0000FF')
    expect(cell2.lines[0].x1).toBeGreaterThan(0)
    expect(cell2.lines[0].y1).toBe(0)
    expect(cell2.lines[0].x2).toBe(0)
    expect(cell2.lines[0].y2).toBeGreaterThan(0)
    expect(cell2.lines[0].dashArray).toBeTruthy()

    // Cell 3: crossed diagonals — tl2br double (2 parallel lines) + tr2bl single (1 line)
    const cell3 = cellReport[2]
    expect(cell3.text).toContain('双线交叉斜线')
    expect(cell3.hasSvg).toBe(true)
    expect(cell3.ariaHidden).toBe('true')
    expect(cell3.pointerEvents).toBe('none')
    const tl2brLines = cell3.lines.filter((l) => l.direction === 'tl2br')
    const tr2blLines = cell3.lines.filter((l) => l.direction === 'tr2bl')
    expect(tl2brLines).toHaveLength(2)
    expect(tr2blLines).toHaveLength(1)
    expect(tl2brLines[0].stroke?.toUpperCase()).toBe('#15803D')
    expect(tl2brLines[1].stroke?.toUpperCase()).toBe('#15803D')
    // Verify the two double lines are parallel and offset from each other
    expect(tl2brLines[0].x1).not.toBe(tl2brLines[1].x1)
    expect(tr2blLines[0].stroke?.toUpperCase()).toBe('#7C3AED')

    // Cell 4: control cell — no diagonal SVG
    const cell4 = cellReport[3]
    expect(cell4.text).toContain('普通对照单元格')
    expect(cell4.hasSvg).toBe(false)

    // Verify editing inside a diagonal cell works and diagonal SVG remains intact
    const firstCellText = tableFragment.getByText('项目\\月份').first()
    await firstCellText.click()
    await page.keyboard.type('2027')
    await expect(tableFragment).toContainText('2027', { timeout: 10_000 })
    await expect(tableFragment.locator('svg[data-superdoc-diagonal-border="true"]')).toHaveCount(3)

    // Verify diagonal SVGs remain visible under print media emulation
    await page.emulateMedia({ media: 'print' })
    const printVisibility = await diagonalSvgs.evaluateAll((svgs) =>
      svgs.map((svg) => {
        const style = window.getComputedStyle(svg)
        const rect = svg.getBoundingClientRect()
        return {
          display: style.display,
          visibility: style.visibility,
          width: rect.width,
          height: rect.height,
        }
      }),
    )
    expect(printVisibility).toHaveLength(3)
    for (const item of printVisibility) {
      expect(item.display).not.toBe('none')
      expect(item.visibility).toBe('visible')
      expect(item.width).toBeGreaterThan(0)
      expect(item.height).toBeGreaterThan(0)
    }
    await page.emulateMedia({ media: 'screen' })
  })
})
