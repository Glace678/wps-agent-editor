import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

async function createDocxWithBody(bodyXml: string): Promise<Uint8Array> {
  const zip = new JSZip()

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
    'styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
      </w:style>
    </w:styles>`,
  )
  zip.folder('word')?.file(
    'document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>${bodyXml}</w:body>
    </w:document>`,
  )

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

const TABLE_BORDERS_XML = `
  <w:tblBorders>
    <w:top w:val="single" w:sz="4" w:space="0" w:color="000000"/>
    <w:left w:val="single" w:sz="4" w:space="0" w:color="000000"/>
    <w:bottom w:val="single" w:sz="4" w:space="0" w:color="000000"/>
    <w:right w:val="single" w:sz="4" w:space="0" w:color="000000"/>
    <w:insideH w:val="single" w:sz="4" w:space="0" w:color="000000"/>
    <w:insideV w:val="single" w:sz="4" w:space="0" w:color="000000"/>
  </w:tblBorders>
`

const SECT_PR_XML = `
  <w:sectPr>
    <w:pgSz w:w="12240" w:h="15840"/>
    <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
  </w:sectPr>
`

function createMissingCellTableDocx(): Promise<Uint8Array> {
  // Single gridCol prevents SuperConverter from synthesizing a gridAfter placeholder
  // on import, so ProseMirror genuinely opens with row 1 = 2 cells and row 2 = 1 cell.
  return createDocxWithBody(`
    <w:tbl>
      <w:tblPr>
        <w:tblW w:w="8000" w:type="dxa"/>
        ${TABLE_BORDERS_XML}
      </w:tblPr>
      <w:tblGrid>
        <w:gridCol w:w="4000"/>
      </w:tblGrid>
      <w:tr>
        <w:tc><w:p><w:r><w:t>R1C1</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>R1C2</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>R2C1</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p><w:r><w:t>AfterTable</w:t></w:r></w:p>
    ${SECT_PR_XML}
  `)
}

function createColwidthMismatchTableDocx(): Promise<Uint8Array> {
  // 2-column tblGrid with mismatched row cell widths (row 1: 3000/5000 dxa, row 2: 4500/3500 dxa)
  // so prosemirror-tables fixTables aligns row 2 widths to row 1 and persists cleanly in OOXML.
  return createDocxWithBody(`
    <w:tbl>
      <w:tblPr>
        <w:tblW w:w="8000" w:type="dxa"/>
        ${TABLE_BORDERS_XML}
      </w:tblPr>
      <w:tblGrid>
        <w:gridCol w:w="4000"/>
        <w:gridCol w:w="4000"/>
      </w:tblGrid>
      <w:tr>
        <w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>R1C1</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="5000" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>R1C2</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:tcPr><w:tcW w:w="4500" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>R2C1</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="3500" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>R2C2</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p><w:r><w:t>AfterTable</w:t></w:r></w:p>
    ${SECT_PR_XML}
  `)
}

async function installWordFixTablesMock(page: Page, docxBytes: Uint8Array): Promise<void> {
  const bytes = Array.from(docxBytes)
  await page.addInitScript((rawBytes: number[]) => {
    const savedWrites: number[][] = []
    let currentDocx = Uint8Array.from(rawBytes)
    let modifiedAt = 1_788_825_600_000
    ;(window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__ = savedWrites

    const binaryBytes = (value: unknown): Uint8Array | null => {
      if (value instanceof Uint8Array) return value
      if (value instanceof ArrayBuffer) return new Uint8Array(value)
      if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      }
      if (Array.isArray(value) && value.every((item) => Number.isInteger(item))) {
        return Uint8Array.from(value as number[])
      }
      return null
    }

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
      if (command === 'files_get_home') return { path: '/mock/workspace', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/malformed-table.docx', grantId: 'word-grant' }],
          activeFile: '/mock/malformed-table.docx',
        }
      }
      if (command === 'files_stat') {
        return {
          exists: true,
          size: currentDocx.byteLength,
          modifiedAt,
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
          currentDocx.slice(),
        )
      }
      if (command === 'documents_read_file') return currentDocx.slice()
      if (command === 'documents_save_binary') {
        const saved = binaryBytes(args)
        if (!saved) throw new Error('Word save did not use the binary desktop channel')
        currentDocx = new Uint8Array(saved.byteLength)
        currentDocx.set(saved)
        modifiedAt += 1_000
        savedWrites.push(Array.from(currentDocx))
        return { success: true }
      }
      if (command === 'files_session_save') return null
      if (command === 'providers_auth_status') return {}
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }
      if (
        [
          'files_list',
          'files_search',
          'files_get_recent',
          'agents_list',
          'agents_conversations_list',
          'providers_list',
          'documents_list_fonts',
          'app_take_startup_files',
          'app_take_recovery_notices',
        ].includes(command)
      ) {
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

function getTableRowCellCounts(documentXml: string): number[] {
  const tableMatch = documentXml.match(/<w:tbl\b[\s\S]*?<\/w:tbl>/)
  if (!tableMatch) return []
  const rows = tableMatch[0].match(/<w:tr\b[\s\S]*?<\/w:tr>/g) ?? []
  return rows.map((row) => (row.match(/<w:tc\b[\s\S]*?<\/w:tc>/g) ?? []).length)
}

function getTableRowCellWidths(documentXml: string): number[][] {
  const tableMatch = documentXml.match(/<w:tbl\b[\s\S]*?<\/w:tbl>/)
  if (!tableMatch) return []
  const rows = tableMatch[0].match(/<w:tr\b[\s\S]*?<\/w:tr>/g) ?? []
  return rows.map((row) => {
    const cells = row.match(/<w:tc\b[\s\S]*?<\/w:tc>/g) ?? []
    return cells.map((cell) => {
      const m = cell.match(/<w:tcW\b[^>]*\bw:w="(\d+)"/)
      return m ? Number(m[1]) : 0
    })
  })
}

async function getProseMirrorTableRowCellCounts(page: Page): Promise<number[]> {
  return page.evaluate(() => {
    const table = document.querySelector('.ProseMirror table')
    if (!table) return []
    return Array.from(table.querySelectorAll('tr')).map(
      (row) => row.querySelectorAll('td, th').length,
    )
  })
}

async function clickFixTablesToolbarAction(page: Page): Promise<void> {
  let tableActionsTrigger = page.locator(".word-editor-panel [data-item='btn-tableActions']").first()
  if (!(await tableActionsTrigger.isVisible())) {
    const overflowTrigger = page.locator(".word-editor-panel [data-item='btn-overflow']").first()
    if (await overflowTrigger.isVisible()) {
      await overflowTrigger.click()
      await page.waitForTimeout(150)
    }
    tableActionsTrigger = page.locator("[data-item='btn-tableActions']").first()
  }
  await expect(tableActionsTrigger).toBeVisible({ timeout: 10_000 })
  await expect(tableActionsTrigger).toBeEnabled({ timeout: 10_000 })
  await tableActionsTrigger.click()

  const fixTablesOption = page
    .locator(
      "[data-item='btn-tableActions-option'][arialabel='Fix tables'], [data-item='btn-tableActions-option'][aria-label='Fix tables'], [data-item='btn-tableActions-option']:has-text('Fix tables'), [data-item='btn-tableActions-option']:has-text('修复表格')",
    )
    .first()
  await expect(fixTablesOption).toBeVisible({ timeout: 10_000 })
  await fixTablesOption.click()
}

test('Table actions -> Fix tables dispatches prosemirror-tables fix transaction to repair missing cells in a malformed [2, 1] table', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const docxBytes = await createMissingCellTableDocx()
  await installWordFixTablesMock(page, docxBytes)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.locator('.superdoc-line', { hasText: 'R1C1' }).first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(400)

  // Confirm the table opens with row 1 = 2 cells and row 2 = 1 cell
  expect(await getProseMirrorTableRowCellCounts(page)).toEqual([2, 1])

  // Place caret inside the first cell so Table actions becomes enabled
  await page.locator('.superdoc-line', { hasText: 'R1C1' }).first().click()
  await page.waitForTimeout(250)

  // Trigger Table actions -> Fix tables from the toolbar
  await clickFixTablesToolbarAction(page)
  await page.waitForTimeout(300)

  // Verify the repair transaction was dispatched and row 2 now has 2 cells
  expect(await getProseMirrorTableRowCellCounts(page)).toEqual([2, 2])
  await expect(page.locator('.superdoc-line', { hasText: 'R1C1' }).first()).toBeVisible()
  await expect(page.locator('.superdoc-line', { hasText: 'R1C2' }).first()).toBeVisible()
  await expect(page.locator('.superdoc-line', { hasText: 'R2C1' }).first()).toBeVisible()
})

test('Table actions -> Fix tables repairs mismatched column widths, persists valid OOXML in saved DOCX, and preserves structure on reopen', async ({ page, browser }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createColwidthMismatchTableDocx()
  await installWordFixTablesMock(page, docxBytes)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.locator('.superdoc-line', { hasText: 'R1C1' }).first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(400)

  // Place caret inside the first table cell so Table actions is enabled
  await page.locator('.superdoc-line', { hasText: 'R1C1' }).first().click()
  await page.waitForTimeout(250)

  // Trigger Table actions -> Fix tables from the toolbar
  await clickFixTablesToolbarAction(page)
  await page.waitForTimeout(300)

  // Save with Ctrl+S and wait for documents_save_binary
  await page.keyboard.press('Control+s')
  await page.waitForFunction(
    () => ((window as unknown as { __WAE_SAVED_WRITES__?: number[][] }).__WAE_SAVED_WRITES__?.length ?? 0) >= 1,
    { timeout: 15_000 },
  )

  const savedWrites = await page.evaluate(
    () => (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__,
  )
  expect(savedWrites.length).toBeGreaterThanOrEqual(1)

  const savedBytes = Uint8Array.from(savedWrites[savedWrites.length - 1])
  const savedZip = await JSZip.loadAsync(savedBytes)
  const documentXml = await savedZip.file('word/document.xml')?.async('string')
  expect(documentXml).toBeDefined()
  expect(getTableRowCellCounts(documentXml!)).toEqual([2, 2])
  // Row 1 (3000/5000) and Row 2 (4500/3500) must now share aligned column widths
  const rowWidths = getTableRowCellWidths(documentXml!)
  expect(rowWidths.length).toBe(2)
  expect(rowWidths[0]).toEqual(rowWidths[1])
  expect(rowWidths[0]).toEqual([4500, 3500])
  expect(documentXml).toContain('R1C1')
  expect(documentXml).toContain('R1C2')
  expect(documentXml).toContain('R2C1')
  expect(documentXml).toContain('R2C2')

  // Reopen the saved DOCX in a fresh browser context and verify the repaired table renders cleanly
  const freshContext = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  try {
    const freshPage = await freshContext.newPage()
    await installWordFixTablesMock(freshPage, savedBytes)
    await freshPage.goto('/')
    await freshPage.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
    await freshPage.locator('.superdoc-line', { hasText: 'R1C1' }).first().waitFor({ timeout: 30_000 })
    await expect(freshPage.locator('.superdoc-line', { hasText: 'R1C2' }).first()).toBeVisible({ timeout: 10_000 })
    await expect(freshPage.locator('.superdoc-line', { hasText: 'R2C1' }).first()).toBeVisible({ timeout: 10_000 })
    await expect(freshPage.locator('.superdoc-line', { hasText: 'R2C2' }).first()).toBeVisible({ timeout: 10_000 })
    await freshPage.waitForTimeout(300)
    expect(await getProseMirrorTableRowCellCounts(freshPage)).toEqual([2, 2])

    if (process.env.WAE_FIX_TABLES_SCREENSHOT) {
      await freshPage.screenshot({ path: process.env.WAE_FIX_TABLES_SCREENSHOT })
    }

    // Edge case: invoking Fix tables on an already-valid table should be a clean no-op
    await freshPage.locator('.superdoc-line', { hasText: 'R1C1' }).first().click()
    await freshPage.waitForTimeout(250)
    await clickFixTablesToolbarAction(freshPage)
    await freshPage.waitForTimeout(250)
    expect(await getProseMirrorTableRowCellCounts(freshPage)).toEqual([2, 2])
    await expect(freshPage.locator('.superdoc-line', { hasText: 'R1C1' }).first()).toBeVisible()
    await expect(freshPage.locator('.superdoc-line', { hasText: 'R2C2' }).first()).toBeVisible()
  } finally {
    await freshContext.close()
  }
})
