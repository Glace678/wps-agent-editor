import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

async function createStyleInheritedListDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
      <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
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
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>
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
      <w:style w:type="paragraph" w:styleId="ListStyled">
        <w:name w:val="List Styled"/>
        <w:basedOn w:val="Normal"/>
        <w:pPr>
          <w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>
        </w:pPr>
        <w:rPr>
          <w:color w:val="1D4ED8"/>
        </w:rPr>
      </w:style>
      <w:style w:type="paragraph" w:styleId="ListStyledChild">
        <w:name w:val="List Styled Child"/>
        <w:basedOn w:val="ListStyled"/>
        <w:rPr>
          <w:i/>
        </w:rPr>
      </w:style>
    </w:styles>`,
  )

  zip.folder('word')?.file(
    'numbering.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:abstractNum w:abstractNumId="1">
        <w:lvl w:ilvl="0">
          <w:start w:val="1"/>
          <w:numFmt w:val="decimal"/>
          <w:lvlText w:val="%1."/>
          <w:lvlJc w:val="left"/>
          <w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr>
        </w:lvl>
      </w:abstractNum>
      <w:abstractNum w:abstractNumId="2">
        <w:lvl w:ilvl="0">
          <w:start w:val="1"/>
          <w:numFmt w:val="lowerLetter"/>
          <w:lvlText w:val="%1)"/>
          <w:lvlJc w:val="left"/>
          <w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr>
        </w:lvl>
      </w:abstractNum>
      <w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>
      <w:num w:numId="2"><w:abstractNumId w:val="2"/></w:num>
    </w:numbering>`,
  )

  const bodyXml = `
    <w:p>
      <w:r><w:t>Style Inherited List Roundtrip Fixture</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r><w:t>F2_BACKSPACE_DIRECT_CONTROL item</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="ListStyled"/></w:pPr>
      <w:r><w:t>F1_SINGLE_HOP_LISTSTYLED item</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="ListStyledChild"/></w:pPr>
      <w:r><w:t>F3_TWO_HOP_BASEDON_CHILD item</w:t></w:r>
    </w:p>
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
    </w:sectPr>
  `

  zip.folder('word')?.file(
    'document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>${bodyXml}</w:body>
    </w:document>`,
  )

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

async function installWordMock(page: Page, docxBytes: Uint8Array): Promise<void> {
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
    const invoke = async (command: string, args?: unknown): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/style-list-numid-zero.docx', grantId: 'word-grant' }],
          activeFile: '/mock/style-list-numid-zero.docx',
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
  }, bytes)
}

async function readVisibleLines(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const lines = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page .superdoc-line'))
    return lines
      .map((line) => (line.textContent ?? '').replace(/\u200B/g, '').trim())
      .filter((text) => text.length > 0)
  })
}

async function readDocumentBlocks(page: Page) {
  const bridgeUrl = await page.evaluate(() => {
    const names = performance.getEntriesByType('resource').map((entry) => entry.name)
    const found = names.find((name) => name.includes('lightweight-office/agent/document-bridge.ts'))
    if (!found) {
      throw new Error('Could not resolve document-bridge.ts module URL')
    }
    return found
  })

  await expect
    .poll(() =>
      page.evaluate(async (url) => {
        const { documentBridge } = (await import(url)) as typeof import('../../src/lightweight-office/agent/document-bridge')
        return documentBridge.getState().kind
      }, bridgeUrl),
    )
    .toBe('word')

  return page.evaluate(async (url) => {
    const { documentBridge } = (await import(url)) as typeof import('../../src/lightweight-office/agent/document-bridge')
    const runId = `style-list-read-${Date.now()}`
    documentBridge.beginRun(runId, '/mock/style-list-numid-zero.docx')
    try {
      const read = (await documentBridge.execute({
        action: 'readDocument',
        includeBlocksMetadata: true,
        runId,
      })) as {
        blocks: Array<{
          blockIndex: number
          kind: string
          listMarker?: string
          text: string
        }>
      }
      return read.blocks
    } finally {
      documentBridge.endRun(runId)
    }
  }, bridgeUrl)
}

async function backspaceAtStartOfLine(page: Page, text: string): Promise<void> {
  const line = page.locator('.superdoc-line', { hasText: text }).first()
  await line.waitFor({ timeout: 15_000 })
  await line.click()
  await page.waitForTimeout(150)
  await page.keyboard.press('Home')
  await page.waitForTimeout(100)
  await page.keyboard.press('Backspace')
  await page.waitForTimeout(250)
}

function findParagraphXml(docXml: string, needle: string): string {
  const paragraphs = docXml.match(/<w:p\b[\s\S]*?<\/w:p>/g) ?? []
  const found = paragraphs.find((p) => p.includes(needle))
  if (!found) {
    throw new Error(`Paragraph containing "${needle}" not found in word/document.xml`)
  }
  return found
}

test('Backspace on single-hop and two-hop style-inherited lists writes numId=0, preserves pStyle, does not resurrect on reopen, and keeps direct-numbered control clean', async ({
  page,
  browser,
}) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createStyleInheritedListDocx()
  await installWordMock(page, docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.locator('.superdoc-line', { hasText: 'F3_TWO_HOP_BASEDON_CHILD' }).first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(600)

  // Verify initial state: all three list paragraphs have active list markers.
  const initialBlocks = await readDocumentBlocks(page)
  expect(initialBlocks[1]?.kind).toBe('listItem')
  expect(initialBlocks[1]?.listMarker).toBe('1.')
  expect(initialBlocks[2]?.kind).toBe('listItem')
  expect(initialBlocks[2]?.listMarker).toBe('a)')
  expect(initialBlocks[3]?.kind).toBe('listItem')
  expect(initialBlocks[3]?.listMarker).toBe('b)')

  // Cancel numbering via Backspace at start of each of the 3 list paragraphs.
  await backspaceAtStartOfLine(page, 'F2_BACKSPACE_DIRECT_CONTROL')
  await backspaceAtStartOfLine(page, 'F1_SINGLE_HOP_LISTSTYLED')
  await backspaceAtStartOfLine(page, 'F3_TWO_HOP_BASEDON_CHILD')

  // Verify editing UI immediately treats all 3 as non-list paragraphs.
  const afterBackspaceBlocks = await readDocumentBlocks(page)
  expect(afterBackspaceBlocks[1]?.kind).toBe('paragraph')
  expect(afterBackspaceBlocks[1]?.listMarker).toBeUndefined()
  expect(afterBackspaceBlocks[2]?.kind).toBe('paragraph')
  expect(afterBackspaceBlocks[2]?.listMarker).toBeUndefined()
  expect(afterBackspaceBlocks[3]?.kind).toBe('paragraph')
  expect(afterBackspaceBlocks[3]?.listMarker).toBeUndefined()

  // Save via Ctrl+S and verify exported word/document.xml.
  await page.keyboard.press('Control+s')
  await page.waitForTimeout(1500)

  const savedWrites = await page.evaluate(() => {
    return (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__
  })
  expect(savedWrites.length).toBeGreaterThanOrEqual(1)

  const savedBytes = Uint8Array.from(savedWrites[savedWrites.length - 1])
  const savedZip = await JSZip.loadAsync(savedBytes)
  const docXml = await savedZip.file('word/document.xml')?.async('string')
  expect(docXml).toBeTruthy()

  // F2 direct control: must omit <w:numPr> completely (no redundant numId="0").
  const directPara = findParagraphXml(docXml!, 'F2_BACKSPACE_DIRECT_CONTROL')
  expect(directPara).not.toContain('<w:numPr')
  expect(directPara).not.toContain('w:numId')

  // F1 single-hop ListStyled: must preserve w:pStyle="ListStyled" and write explicit numId="0".
  const singleHopPara = findParagraphXml(docXml!, 'F1_SINGLE_HOP_LISTSTYLED')
  expect(singleHopPara).toMatch(/<w:pStyle\b[^>]*\bw:val="ListStyled"/)
  expect(singleHopPara).toContain('<w:numPr')
  expect(singleHopPara).toMatch(/<w:numId\b[^>]*\bw:val="0"/)

  // F3 two-hop basedOn ListStyledChild: must preserve w:pStyle="ListStyledChild" and write explicit numId="0".
  const twoHopPara = findParagraphXml(docXml!, 'F3_TWO_HOP_BASEDON_CHILD')
  expect(twoHopPara).toMatch(/<w:pStyle\b[^>]*\bw:val="ListStyledChild"/)
  expect(twoHopPara).toContain('<w:numPr')
  expect(twoHopPara).toMatch(/<w:numId\b[^>]*\bw:val="0"/)

  // Reopen the saved DOCX in a fresh browser context and verify NO numbering resurrects.
  const freshContext = await browser.newContext({ viewport: { width: 1366, height: 900 } })
  try {
    const freshPage = await freshContext.newPage()
    await installWordMock(freshPage, savedBytes)
    await freshPage.goto('/')
    await freshPage.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
    await freshPage.locator('.superdoc-line', { hasText: 'F3_TWO_HOP_BASEDON_CHILD' }).first().waitFor({ timeout: 30_000 })
    await freshPage.waitForTimeout(600)

    const reopenedBlocks = await readDocumentBlocks(freshPage)
    expect(reopenedBlocks[1]?.kind).toBe('paragraph')
    expect(reopenedBlocks[1]?.listMarker).toBeUndefined()
    expect(reopenedBlocks[2]?.kind).toBe('paragraph')
    expect(reopenedBlocks[2]?.listMarker).toBeUndefined()
    expect(reopenedBlocks[3]?.kind).toBe('paragraph')
    expect(reopenedBlocks[3]?.listMarker).toBeUndefined()

    const reopenedLines = await readVisibleLines(freshPage)
    expect(reopenedLines.join('\n')).not.toMatch(/\b1\.\s*F2_BACKSPACE_DIRECT_CONTROL/)
    expect(reopenedLines.join('\n')).not.toMatch(/\ba\)\s*F1_SINGLE_HOP_LISTSTYLED/)
    expect(reopenedLines.join('\n')).not.toMatch(/\bb\)\s*F3_TWO_HOP_BASEDON_CHILD/)

    if (process.env.WAE_STYLE_LIST_SCREENSHOT_PATH) {
      await freshPage.locator('.superdoc-page').first().screenshot({
        path: process.env.WAE_STYLE_LIST_SCREENSHOT_PATH,
      })
    }
  } finally {
    await freshContext.close()
  }
})

test('Ctrl+Z restores style-inherited numbering and re-applying bullet list overrides numId=0 across save/reopen', async ({
  page,
  browser,
}) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createStyleInheritedListDocx()
  await installWordMock(page, docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.locator('.superdoc-line', { hasText: 'F1_SINGLE_HOP_LISTSTYLED' }).first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(600)

  // 1. Cancel ListStyled via Backspace at paragraph start.
  await backspaceAtStartOfLine(page, 'F1_SINGLE_HOP_LISTSTYLED')
  const afterCancel = await readDocumentBlocks(page)
  expect(afterCancel[2]?.kind).toBe('paragraph')
  expect(afterCancel[2]?.listMarker).toBeUndefined()

  // 2. Undo via Ctrl+Z -> original a) numbering must be fully restored.
  await page.keyboard.press('Control+z')
  await page.waitForTimeout(300)
  const afterUndo = await readDocumentBlocks(page)
  expect(afterUndo[2]?.kind).toBe('listItem')
  expect(afterUndo[2]?.listMarker).toBe('a)')

  // 3. Cancel again, then re-apply bullet list via Ctrl+Shift+8.
  await backspaceAtStartOfLine(page, 'F1_SINGLE_HOP_LISTSTYLED')
  const afterSecondCancel = await readDocumentBlocks(page)
  expect(afterSecondCancel[2]?.kind).toBe('paragraph')
  expect(afterSecondCancel[2]?.listMarker).toBeUndefined()

  await page.keyboard.press('Control+Shift+8')
  await page.waitForTimeout(350)
  const afterReapply = await readDocumentBlocks(page)
  expect(afterReapply[2]?.kind).toBe('listItem')
  expect(afterReapply[2]?.listMarker).toBeTruthy()
  expect(afterReapply[2]?.listMarker).not.toBe('a)')

  // 4. Save and verify exported XML has a non-zero numId, and reopens with the new list marker.
  await page.keyboard.press('Control+s')
  await page.waitForTimeout(1500)

  const savedWrites = await page.evaluate(() => {
    return (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__
  })
  expect(savedWrites.length).toBeGreaterThanOrEqual(1)

  const savedBytes = Uint8Array.from(savedWrites[savedWrites.length - 1])
  const savedZip = await JSZip.loadAsync(savedBytes)
  const docXml = await savedZip.file('word/document.xml')?.async('string')
  expect(docXml).toBeTruthy()

  const reappliedPara = findParagraphXml(docXml!, 'F1_SINGLE_HOP_LISTSTYLED')
  const numIdMatch = reappliedPara.match(/<w:numId\b[^>]*\bw:val="([^"]+)"/)
  expect(numIdMatch).not.toBeNull()
  expect(numIdMatch![1]).not.toBe('0')

  const freshContext = await browser.newContext({ viewport: { width: 1366, height: 900 } })
  try {
    const freshPage = await freshContext.newPage()
    await installWordMock(freshPage, savedBytes)
    await freshPage.goto('/')
    await freshPage.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
    await freshPage.locator('.superdoc-line', { hasText: 'F1_SINGLE_HOP_LISTSTYLED' }).first().waitFor({ timeout: 30_000 })
    await freshPage.waitForTimeout(600)

    const reopenedBlocks = await readDocumentBlocks(freshPage)
    expect(reopenedBlocks[2]?.kind).toBe('listItem')
    expect(reopenedBlocks[2]?.listMarker).toBeTruthy()
    expect(reopenedBlocks[2]?.listMarker).not.toBe('a)')
  } finally {
    await freshContext.close()
  }
})
