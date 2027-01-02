import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

async function buildDocx(bodyXml: string): Promise<Uint8Array> {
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
      <w:style w:type="table" w:styleId="TableGrid">
        <w:name w:val="Table Grid"/>
        <w:tblPr>
          <w:tblBorders>
            <w:top w:val="single" w:sz="4" w:space="0" w:color="000000"/>
            <w:left w:val="single" w:sz="4" w:space="0" w:color="000000"/>
            <w:bottom w:val="single" w:sz="4" w:space="0" w:color="000000"/>
            <w:right w:val="single" w:sz="4" w:space="0" w:color="000000"/>
            <w:insideH w:val="single" w:sz="4" w:space="0" w:color="000000"/>
            <w:insideV w:val="single" w:sz="4" w:space="0" w:color="000000"/>
          </w:tblBorders>
        </w:tblPr>
      </w:style>
    </w:styles>`,
  )
  zip.folder('word')?.file(
    'document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        ${bodyXml}
        <w:sectPr>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
        </w:sectPr>
      </w:body>
    </w:document>`,
  )

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

async function createSplitVerticalMergeDocx(): Promise<Uint8Array> {
  return buildDocx(`
    <w:tbl>
      <w:tblPr>
        <w:tblStyle w:val="TableGrid"/>
        <w:tblW w:w="9000" w:type="dxa"/>
      </w:tblPr>
      <w:tblGrid>
        <w:gridCol w:w="4500"/>
        <w:gridCol w:w="4500"/>
      </w:tblGrid>
      <w:tr>
        <w:tc>
          <w:tcPr><w:tcW w:w="4500" w:type="dxa"/></w:tcPr>
          <w:p><w:r><w:t>TOP_LEFT</w:t></w:r></w:p>
        </w:tc>
        <w:tc>
          <w:tcPr><w:tcW w:w="4500" w:type="dxa"/></w:tcPr>
          <w:p><w:r><w:t>TOP_RIGHT</w:t></w:r></w:p>
        </w:tc>
      </w:tr>
      <w:tr>
        <w:tc>
          <w:tcPr><w:tcW w:w="4500" w:type="dxa"/><w:vMerge w:val="restart"/></w:tcPr>
          <w:p><w:r><w:t>MERGED_V</w:t></w:r></w:p>
        </w:tc>
        <w:tc>
          <w:tcPr><w:tcW w:w="4500" w:type="dxa"/></w:tcPr>
          <w:p><w:r><w:t>MID_RIGHT</w:t></w:r></w:p>
        </w:tc>
      </w:tr>
      <w:tr>
        <w:tc>
          <w:tcPr><w:tcW w:w="4500" w:type="dxa"/><w:vMerge/></w:tcPr>
          <w:p/>
        </w:tc>
        <w:tc>
          <w:tcPr><w:tcW w:w="4500" w:type="dxa"/></w:tcPr>
          <w:p><w:r><w:t>BOT_RIGHT</w:t></w:r></w:p>
        </w:tc>
      </w:tr>
    </w:tbl>
  `)
}

async function createAddColumnAfterMergedDocx(): Promise<Uint8Array> {
  return buildDocx(`
    <w:tbl>
      <w:tblPr>
        <w:tblStyle w:val="TableGrid"/>
        <w:tblW w:w="9000" w:type="dxa"/>
      </w:tblPr>
      <w:tblGrid>
        <w:gridCol w:w="3000"/>
        <w:gridCol w:w="3000"/>
        <w:gridCol w:w="3000"/>
      </w:tblGrid>
      <w:tr>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="6000" w:type="dxa"/>
            <w:gridSpan w:val="2"/>
            <w:shd w:val="clear" w:color="auto" w:fill="FF0000"/>
          </w:tcPr>
          <w:p><w:r><w:t>MERGED_RED</w:t></w:r></w:p>
        </w:tc>
        <w:tc>
          <w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr>
          <w:p><w:r><w:t>R0C2_PLAIN</w:t></w:r></w:p>
        </w:tc>
      </w:tr>
      <w:tr>
        <w:tc>
          <w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr>
          <w:p><w:r><w:t>R1C0_PLAIN</w:t></w:r></w:p>
        </w:tc>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="3000" w:type="dxa"/>
            <w:shd w:val="clear" w:color="auto" w:fill="00FF00"/>
          </w:tcPr>
          <w:p><w:r><w:t>R1C1_GREEN</w:t></w:r></w:p>
        </w:tc>
        <w:tc>
          <w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr>
          <w:p><w:r><w:t>R1C2_PLAIN</w:t></w:r></w:p>
        </w:tc>
      </w:tr>
    </w:tbl>
  `)
}

async function installWordMock(page: Page, docxBytes: Uint8Array, mockFilePath: string): Promise<void> {
  const bytes = Array.from(docxBytes)
  await page.addInitScript(
    ({ rawBytes, filePath }: { rawBytes: number[]; filePath: string }) => {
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
      const invoke = async (command: string, args?: unknown): Promise<unknown> => {
        if (command === 'plugin:event|listen') return 1
        if (command === 'plugin:event|unlisten') return null
        if (command === 'files_get_home') return { path: '/mock/workspace', grantId: 'home-grant' }
        if (command === 'files_session_load') {
          return {
            mainDirectory: null,
            currentDirectory: null,
            recentDirectories: [],
            openFiles: [{ path: filePath, grantId: 'word-grant' }],
            activeFile: filePath,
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
    },
    { rawBytes: bytes, filePath: mockFilePath },
  )
}

function parseTableRows(docXml: string): string[][] {
  const rows = docXml.match(/<w:tr\b[\s\S]*?<\/w:tr>/g) ?? []
  return rows.map((rowXml) => rowXml.match(/<w:tc\b[\s\S]*?<\/w:tc>/g) ?? [])
}

function extractCellText(tcXml: string): string {
  return tcXml.replace(/<[^>]+>/g, '').trim()
}

function extractGridSpan(tcXml: string): number {
  const match = tcXml.match(/<w:gridSpan\b[^>]*\bw:val="(\d+)"/)
  return match ? Number(match[1]) : 1
}

function extractFillColor(tcXml: string): string | null {
  const match = tcXml.match(/<w:shd\b[^>]*\bw:fill="([^"]+)"/)
  return match ? match[1].replace(/^#/, '').toUpperCase() : null
}

async function clickTableAction(page: Page, optionAriaLabel: string): Promise<void> {
  const tableActionsTrigger = page.locator('[aria-label="Table actions"]').first()
  await expect(tableActionsTrigger).toBeVisible({ timeout: 10_000 })
  await expect(tableActionsTrigger).toBeEnabled({ timeout: 10_000 })
  await tableActionsTrigger.click()
  const option = page.locator(`[data-item="btn-tableActions-option"][aria-label="${optionAriaLabel}"]`).first()
  await expect(option).toBeVisible({ timeout: 10_000 })
  await option.click()
  await page.waitForTimeout(400)
}

test('splitSingleCell deduplicates vertically merged cells across rows and preserves gridSpan=2 on export and reopen', async ({
  page,
  browser,
}) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createSplitVerticalMergeDocx()
  await installWordMock(page, docxBytes, '/mock/table-split-vmerge.docx')
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.locator('.superdoc-line', { hasText: 'TOP_LEFT' }).first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(400)

  // Place caret inside (0,0) cell and run Split cell
  await page.locator('.superdoc-line', { hasText: 'TOP_LEFT' }).first().click()
  await page.waitForTimeout(250)
  await clickTableAction(page, 'Split cells')

  // Save DOCX and inspect exported word/document.xml
  await page.keyboard.press('Control+s')
  await page.waitForTimeout(1500)

  const savedWrites = await page.evaluate(() => {
    return (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__
  })
  expect(savedWrites.length).toBeGreaterThanOrEqual(1)

  const savedBytes = Uint8Array.from(savedWrites[savedWrites.length - 1])
  const savedZip = await JSZip.loadAsync(savedBytes)
  const docXml = await savedZip.file('word/document.xml')?.async('string')
  expect(docXml).toBeDefined()

  const rows = parseTableRows(docXml!)
  expect(rows.length).toBe(3)
  // Row 0: (0,0) split into two cells + (0,1) TOP_RIGHT = 3 cells
  expect(rows[0].length).toBe(3)
  expect(extractCellText(rows[0][0])).toBe('TOP_LEFT')
  expect(extractCellText(rows[0][2])).toBe('TOP_RIGHT')

  // Row 1: MERGED_V must have gridSpan=2 (not 3) and MID_RIGHT next to it
  expect(rows[1].length).toBe(2)
  expect(extractCellText(rows[1][0])).toBe('MERGED_V')
  expect(extractGridSpan(rows[1][0])).toBe(2)
  expect(rows[1][0]).toMatch(/<w:gridSpan\b[^>]*\bw:val="2"\s*\/>/)
  expect(extractCellText(rows[1][1])).toBe('MID_RIGHT')

  // Row 2: vMerge continuation cell must also have gridSpan=2 (not 3) and BOT_RIGHT next to it
  expect(rows[2].length).toBe(2)
  expect(extractGridSpan(rows[2][0])).toBe(2)
  expect(extractCellText(rows[2][1])).toBe('BOT_RIGHT')

  if (process.env.WAE_TABLE_SPLIT_SCREENSHOT_PATH) {
    await page.locator('.superdoc-page').first().screenshot({
      path: process.env.WAE_TABLE_SPLIT_SCREENSHOT_PATH,
    })
  }

  // Reopen the exported DOCX in a fresh browser context and confirm no column is dropped
  const freshContext = await browser.newContext({ viewport: { width: 1366, height: 900 } })
  try {
    const freshPage = await freshContext.newPage()
    await installWordMock(freshPage, savedBytes, '/mock/table-split-vmerge.docx')
    await freshPage.goto('/')
    await freshPage.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
    for (const label of ['TOP_LEFT', 'TOP_RIGHT', 'MERGED_V', 'MID_RIGHT', 'BOT_RIGHT']) {
      await expect(freshPage.locator('.superdoc-line', { hasText: label }).first()).toBeVisible({
        timeout: 15_000,
      })
    }
  } finally {
    await freshContext.close()
  }
})

test('addColumnAfter on colspan>1 cell styles new column at rect.right without overwriting existing cell shading', async ({
  page,
}) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createAddColumnAfterMergedDocx()
  await installWordMock(page, docxBytes, '/mock/table-add-column-after.docx')
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.locator('.superdoc-line', { hasText: 'MERGED_RED' }).first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(400)

  // Place caret inside MERGED_RED (colspan=2, fill=FF0000) and run Add column after
  await page.locator('.superdoc-line', { hasText: 'MERGED_RED' }).first().click()
  await page.waitForTimeout(250)
  await clickTableAction(page, 'Add column after')

  // Save DOCX and inspect exported word/document.xml
  await page.keyboard.press('Control+s')
  await page.waitForTimeout(1500)

  const savedWrites = await page.evaluate(() => {
    return (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__
  })
  expect(savedWrites.length).toBeGreaterThanOrEqual(1)

  const savedBytes = Uint8Array.from(savedWrites[savedWrites.length - 1])
  const savedZip = await JSZip.loadAsync(savedBytes)
  const docXml = await savedZip.file('word/document.xml')?.async('string')
  expect(docXml).toBeDefined()

  const rows = parseTableRows(docXml!)
  expect(rows.length).toBe(2)

  // Row 0: [MERGED_RED (colspan=2, FF0000), NEW_COL (colspan=1, FF0000), R0C2_PLAIN]
  expect(rows[0].length).toBe(3)
  expect(extractCellText(rows[0][0])).toBe('MERGED_RED')
  expect(extractGridSpan(rows[0][0])).toBe(2)
  expect(extractFillColor(rows[0][0])).toBe('FF0000')
  expect(extractCellText(rows[0][1])).toBe('')
  expect(extractFillColor(rows[0][1])).toBe('FF0000')
  expect(extractCellText(rows[0][2])).toBe('R0C2_PLAIN')

  // Row 1: [R1C0_PLAIN, R1C1_GREEN (MUST STAY 00FF00), NEW_COL (FF0000), R1C2_PLAIN]
  expect(rows[1].length).toBe(4)
  expect(extractCellText(rows[1][0])).toBe('R1C0_PLAIN')
  expect(extractCellText(rows[1][1])).toBe('R1C1_GREEN')
  expect(extractFillColor(rows[1][1])).toBe('00FF00')
  expect(extractCellText(rows[1][2])).toBe('')
  expect(extractFillColor(rows[1][2])).toBe('FF0000')
  expect(extractCellText(rows[1][3])).toBe('R1C2_PLAIN')

  if (process.env.WAE_TABLE_ADD_COL_SCREENSHOT_PATH) {
    await page.locator('.superdoc-page').first().screenshot({
      path: process.env.WAE_TABLE_ADD_COL_SCREENSHOT_PATH,
    })
  }
})
