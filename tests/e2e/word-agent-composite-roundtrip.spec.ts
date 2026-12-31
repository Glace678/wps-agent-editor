import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

// 1x1 solid blue PNG (valid minimal PNG bytes)
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

async function createCompositeRoundtripDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Default Extension="png" ContentType="image/png"/>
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
      <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/pixel.png"/>
      <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/spec" TargetMode="External"/>
    </Relationships>`,
  )

  zip.folder('word')?.folder('media')?.file('pixel.png', Buffer.from(TINY_PNG_BASE64, 'base64'))

  zip.folder('word')?.file(
    'styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
      </w:style>
      <w:style w:type="paragraph" w:styleId="Heading1">
        <w:name w:val="heading 1"/>
        <w:basedOn w:val="Normal"/>
        <w:pPr><w:outlineLvl w:val="0"/></w:pPr>
        <w:rPr><w:b/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr>
      </w:style>
      <w:style w:type="paragraph" w:styleId="ListStyled">
        <w:name w:val="List Styled"/>
        <w:basedOn w:val="Normal"/>
        <w:pPr>
          <w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>
        </w:pPr>
      </w:style>
      <w:style w:type="character" w:styleId="AccentChar">
        <w:name w:val="Accent Char"/>
        <w:rPr><w:b/><w:color w:val="1D4ED8"/></w:rPr>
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
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>Composite Roundtrip Specification</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r><w:t>Direct numbered item</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="ListStyled"/></w:pPr>
      <w:r><w:t>Style inherited numbered item</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:rPr><w:rStyle w:val="AccentChar"/></w:rPr><w:t xml:space="preserve">LeadToken </w:t></w:r>
      <w:r>
        <w:drawing>
          <wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
            <wp:extent cx="381000" cy="381000"/>
            <wp:docPr id="1" name="InlineBadge"/>
            <a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
              <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
                <pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
                  <pic:nvPicPr>
                    <pic:cNvPr id="1" name="pixel.png"/>
                    <pic:cNvPicPr/>
                  </pic:nvPicPr>
                  <pic:blipFill>
                    <a:blip r:embed="rId3" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/>
                    <a:stretch><a:fillRect/></a:stretch>
                  </pic:blipFill>
                  <pic:spPr>
                    <a:xfrm><a:off x="0" y="0"/><a:ext cx="381000" cy="381000"/></a:xfrm>
                    <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
                  </pic:spPr>
                </pic:pic>
              </a:graphicData>
            </a:graphic>
          </wp:inline>
        </w:drawing>
      </w:r>
      <w:r><w:t xml:space="preserve"> TailToken </w:t></w:r>
      <w:hyperlink r:id="rId4" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <w:r><w:t>SpecLink</w:t></w:r>
      </w:hyperlink>
    </w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">Reference prefix </w:t></w:r>
      <w:r><w:fldChar w:fldCharType="begin"/></w:r>
      <w:r><w:instrText xml:space="preserve"> REF TargetClause \\h </w:instrText></w:r>
      <w:r><w:fldChar w:fldCharType="separate"/></w:r>
      <w:r><w:t>ClauseAlphaRef</w:t></w:r>
      <w:r><w:fldChar w:fldCharType="end"/></w:r>
      <w:r><w:t xml:space="preserve"> reference suffix.</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">AnchorBefore </w:t></w:r>
      <w:bookmarkStart w:id="7" w:name="TargetClause"/>
      <w:r><w:t>ClauseAlphaBody</w:t></w:r>
      <w:bookmarkEnd w:id="7"/>
      <w:r><w:t xml:space="preserve"> AnchorAfter</w:t></w:r>
    </w:p>
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
    </w:sectPr>
  `

  zip.folder('word')?.file(
    'document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document
      xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
      xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
      <w:body>${bodyXml}</w:body>
    </w:document>`,
  )

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

async function installCompositeWordMock(page: Page, docxBytes: Uint8Array): Promise<void> {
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
          openFiles: [{ path: '/mock/composite-roundtrip.docx', grantId: 'word-grant' }],
          activeFile: '/mock/composite-roundtrip.docx',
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

test('Word agent ops protect atom/inline obstacles, detect SuperDoc headings/lists, and preserve OOXML on roundtrip', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createCompositeRoundtripDocx()
  await installCompositeWordMock(page, docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(800)

  const bridgeUrl = await page.evaluate(() => {
    const names = performance.getEntriesByType('resource').map((entry) => entry.name)
    const found = names.find((name) => name.includes('lightweight-office/agent/document-bridge.ts'))
    if (!found) {
      throw new Error('Could not resolve document-bridge.ts module URL')
    }
    return found
  })

  await expect.poll(() => page.evaluate(async (url) => {
    const { documentBridge } = await import(url) as typeof import('../../src/lightweight-office/agent/document-bridge')
    return documentBridge.getState().kind
  }, bridgeUrl)).toBe('word')

  const result = await page.evaluate(async (url) => {
    const { documentBridge } = await import(url) as typeof import('../../src/lightweight-office/agent/document-bridge')
    const runId = 'composite-roundtrip-run'
    documentBridge.beginRun(runId, '/mock/composite-roundtrip.docx')
    try {
      const initialRead = await documentBridge.execute({
        action: 'readDocument',
        includeBlocksMetadata: true,
        runId,
      }) as Record<string, unknown>

      // 1. REF field display text inside crossReference atom must not cause out-of-bounds edit on next paragraph.
      const refReplace = await documentBridge.execute({
        action: 'replaceText',
        runId,
        search: 'ClauseAlphaRef',
        replace: 'SHOULD_NOT_CORRUPT_NEXT_PARA',
      }) as Record<string, unknown>

      // 2. Both-side replace across inline image must be explicitly rejected.
      const crossImageReplace = await documentBridge.execute({
        action: 'replaceText',
        runId,
        search: 'LeadToken  TailToken',
        replace: 'BrokenLead  BrokenTail',
      }) as Record<string, unknown>

      // 3. Both-side format across inline image must be explicitly rejected.
      const crossImageFormat = await documentBridge.execute({
        action: 'formatText',
        runId,
        search: 'LeadToken  TailToken',
        bold: true,
      }) as Record<string, unknown>

      // 4. Both-side replace across bookmarkStart must be explicitly rejected.
      const crossBookmarkReplace = await documentBridge.execute({
        action: 'replaceText',
        runId,
        search: 'AnchorBefore ClauseAlphaBody',
        replace: 'BrokenBefore BrokenBody',
      }) as Record<string, unknown>

      // 5. Single-side replace matching across inline image (only modifying left side) must succeed.
      const singleSideImageReplace = await documentBridge.execute({
        action: 'replaceText',
        runId,
        search: 'LeadToken  TailToken',
        replace: 'UpdatedLead  TailToken',
      }) as Record<string, unknown>

      // 6. Single-run replace inside hyperlink must succeed.
      const hyperlinkReplace = await documentBridge.execute({
        action: 'replaceText',
        runId,
        search: 'SpecLink',
        replace: 'SpecLinkUpdated',
      }) as Record<string, unknown>

      // 7. Single-run replace inside bookmark must succeed.
      const insideBookmarkReplace = await documentBridge.execute({
        action: 'replaceText',
        runId,
        search: 'ClauseAlphaBody',
        replace: 'ClauseAlphaEdited',
      }) as Record<string, unknown>

      const afterRead = await documentBridge.execute({
        action: 'readDocument',
        runId,
      }) as Record<string, unknown>

      return {
        initialRead,
        refReplace,
        crossImageReplace,
        crossImageFormat,
        crossBookmarkReplace,
        singleSideImageReplace,
        hyperlinkReplace,
        insideBookmarkReplace,
        afterRead,
      }
    } finally {
      documentBridge.endRun(runId)
    }
  }, bridgeUrl)

  // Verify Heading1, direct w:numPr, and style-inherited ListStyled detection.
  const initialOutline = result.initialRead.outline as Array<{ blockIndex: number; level: number; text: string }>
  expect(initialOutline).toEqual([
    { blockIndex: 1, level: 1, text: 'Composite Roundtrip Specification' },
  ])
  const initialBlocks = result.initialRead.blocks as Array<{
    blockIndex: number
    kind: string
    headingLevel?: number
    listMarker?: string
    text: string
  }>
  expect(initialBlocks[0]?.kind).toBe('heading')
  expect(initialBlocks[0]?.headingLevel).toBe(1)
  expect(initialBlocks[1]?.kind).toBe('listItem')
  expect(initialBlocks[1]?.listMarker).toBeTruthy()
  expect(initialBlocks[2]?.kind).toBe('listItem')
  expect(initialBlocks[2]?.listMarker).toBeTruthy()

  // Verify REF atom protection and obstacle rejections.
  expect(result.refReplace.success).toBe(false)
  expect(result.crossImageReplace.success).toBe(false)
  expect(String(result.crossImageReplace.error ?? '')).toMatch(/^INLINE_NODE_OBSTACLE:/)
  expect(result.crossImageFormat.success).toBe(false)
  expect(String(result.crossImageFormat.error ?? '')).toMatch(/^INLINE_NODE_OBSTACLE:/)
  expect(result.crossBookmarkReplace.success).toBe(false)
  expect(String(result.crossBookmarkReplace.error ?? '')).toMatch(/^INLINE_NODE_OBSTACLE:/)

  // Verify safe single-side, hyperlink, and inside-bookmark edits succeeded.
  expect(result.singleSideImageReplace.success).toBe(true)
  expect(result.hyperlinkReplace.success).toBe(true)
  expect(result.insideBookmarkReplace.success).toBe(true)

  // Verify block count stayed identical (no cross-paragraph swallowing).
  expect(result.afterRead.totalBlocks).toBe(result.initialRead.totalBlocks)
  expect(String(result.afterRead.content ?? '')).toContain('UpdatedLead')
  expect(String(result.afterRead.content ?? '')).toContain('SpecLinkUpdated')
  expect(String(result.afterRead.content ?? '')).toContain('ClauseAlphaEdited')
  expect(String(result.afterRead.content ?? '')).not.toContain('SHOULD_NOT_CORRUPT_NEXT_PARA')

  if (process.env.WAE_COMPOSITE_SCREENSHOT_PATH) {
    await page.locator('.superdoc-page').first().screenshot({
      path: process.env.WAE_COMPOSITE_SCREENSHOT_PATH,
    })
  }

  // Export via Ctrl+S and verify OOXML integrity in word/document.xml.
  await page.keyboard.press('Control+s')
  await page.waitForTimeout(1500)

  const savedWrites = await page.evaluate(() => {
    return (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__
  })
  expect(savedWrites.length).toBeGreaterThanOrEqual(1)

  const savedZip = await JSZip.loadAsync(Uint8Array.from(savedWrites[savedWrites.length - 1]))
  const docXml = await savedZip.file('word/document.xml')?.async('string')
  expect(docXml).toBeTruthy()

  // Zero orphan bookmarks: every bookmarkStart id must pair with a bookmarkEnd id.
  const startIds = [...(docXml ?? '').matchAll(/<w:bookmarkStart\b[^>]*\bw:id="([^"]+)"/g)].map((m) => m[1]).sort()
  const endIds = [...(docXml ?? '').matchAll(/<w:bookmarkEnd\b[^>]*\bw:id="([^"]+)"/g)].map((m) => m[1]).sort()
  expect(startIds.length).toBeGreaterThanOrEqual(1)
  expect(startIds).toEqual(endIds)

  // Preserve inline image, REF field, hyperlink, rStyle, and edited text.
  expect(docXml).toContain('wp:inline')
  expect(docXml).toContain('REF TargetClause')
  expect(docXml).toContain('w:hyperlink')
  expect(docXml).toContain('AccentChar')
  expect(docXml).toContain('UpdatedLead')
  expect(docXml).toContain('SpecLinkUpdated')
  expect(docXml).toContain('ClauseAlphaEdited')
  expect(docXml).toContain('AnchorBefore')
  expect(docXml).toContain('AnchorAfter')
})

async function createDocxFromBodyXml(bodyXml: string): Promise<Uint8Array> {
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
      <w:style w:type="paragraph" w:styleId="Heading1">
        <w:name w:val="heading 1"/>
        <w:basedOn w:val="Normal"/>
        <w:pPr><w:outlineLvl w:val="0"/></w:pPr>
        <w:rPr><w:b/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr>
      </w:style>
      <w:style w:type="paragraph" w:styleId="ListStyled">
        <w:name w:val="List Styled"/>
        <w:basedOn w:val="Normal"/>
        <w:pPr>
          <w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>
        </w:pPr>
      </w:style>
      <w:style w:type="character" w:styleId="AccentChar">
        <w:name w:val="Accent Char"/>
        <w:rPr><w:b/><w:color w:val="1D4ED8"/></w:rPr>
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

  zip.folder('word')?.file(
    'document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document
      xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
      xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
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

async function resolveBridgeUrl(page: Page): Promise<string> {
  return page.evaluate(() => {
    const names = performance.getEntriesByType('resource').map((entry) => entry.name)
    const found = names.find((name) => name.includes('lightweight-office/agent/document-bridge.ts'))
    if (!found) {
      throw new Error('Could not resolve document-bridge.ts module URL')
    }
    return found
  })
}

test('Word agent replaceText with newline splits SuperDoc paragraphs, preserves list/character styles, and reopens cleanly', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createDocxFromBodyXml(`
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>Newline Split Regression</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r><w:t>DirectItemAlpha</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="ListStyled"/></w:pPr>
      <w:r><w:t>StyledListAlpha</w:t></w:r>
    </w:p>
    <w:p>
      <w:bookmarkStart w:id="11" w:name="AccentClause"/>
      <w:r><w:rPr><w:rStyle w:val="AccentChar"/></w:rPr><w:t>AccentBookmarkAlpha</w:t></w:r>
      <w:bookmarkEnd w:id="11"/>
    </w:p>
    <w:p>
      <w:r><w:t>PlainBodyAlpha</w:t></w:r>
    </w:p>
  `)

  await installCompositeWordMock(page, docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(800)

  const bridgeUrl = await resolveBridgeUrl(page)
  await expect.poll(() => page.evaluate(async (url) => {
    const { documentBridge } = await import(url) as typeof import('../../src/lightweight-office/agent/document-bridge')
    return documentBridge.getState().kind
  }, bridgeUrl)).toBe('word')

  const result = await page.evaluate(async (url) => {
    const { documentBridge } = await import(url) as typeof import('../../src/lightweight-office/agent/document-bridge')
    const runId = 'newline-split-run'
    documentBridge.beginRun(runId, '/mock/composite-roundtrip.docx')
    try {
      const beforeRead = await documentBridge.execute({ action: 'readDocument', runId }) as Record<string, unknown>
      const directRes = await documentBridge.execute({
        action: 'replaceText',
        runId,
        search: 'DirectItemAlpha',
        replace: 'DirectItemPart1\nDirectItemPart2',
      }) as Record<string, unknown>
      const styledRes = await documentBridge.execute({
        action: 'replaceText',
        runId,
        search: 'StyledListAlpha',
        replace: 'StyledListPart1\nStyledListPart2',
      }) as Record<string, unknown>
      const accentRes = await documentBridge.execute({
        action: 'replaceText',
        runId,
        search: 'AccentBookmarkAlpha',
        replace: 'AccentPart1\nAccentPart2',
      }) as Record<string, unknown>
      const plainRes = await documentBridge.execute({
        action: 'replaceText',
        runId,
        search: 'PlainBodyAlpha',
        replace: 'PlainPart1\nPlainPart2',
      }) as Record<string, unknown>
      const afterRead = await documentBridge.execute({
        action: 'readDocument',
        includeBlocksMetadata: true,
        runId,
      }) as Record<string, unknown>
      return { beforeRead, directRes, styledRes, accentRes, plainRes, afterRead }
    } finally {
      documentBridge.endRun(runId)
    }
  }, bridgeUrl)

  expect(result.beforeRead.totalBlocks).toBe(5)
  expect(result.directRes.success).toBe(true)
  expect(result.styledRes.success).toBe(true)
  expect(result.accentRes.success).toBe(true)
  expect(result.plainRes.success).toBe(true)
  expect(result.afterRead.totalBlocks).toBe(9)

  await page.keyboard.press('Control+s')
  await page.waitForTimeout(1500)

  const savedWrites = await page.evaluate(() => {
    return (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__
  })
  expect(savedWrites.length).toBeGreaterThanOrEqual(1)

  const exportedBytes = Uint8Array.from(savedWrites[savedWrites.length - 1])
  const savedZip = await JSZip.loadAsync(exportedBytes)
  const docXml = await savedZip.file('word/document.xml')?.async('string')
  expect(docXml).toBeTruthy()

  const paragraphs = [...(docXml ?? '').matchAll(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g)].map((m) => m[0])
  expect(paragraphs.length).toBe(9)

  const findPara = (token: string) => paragraphs.find((p) => p.includes(token))
  const directP1 = findPara('DirectItemPart1')
  const directP2 = findPara('DirectItemPart2')
  expect(directP1).toBeTruthy()
  expect(directP2).toBeTruthy()
  expect(directP1).not.toBe(directP2)
  expect(directP1).toContain('<w:numPr')
  expect(directP2).toContain('<w:numPr')

  const styledP1 = findPara('StyledListPart1')
  const styledP2 = findPara('StyledListPart2')
  expect(styledP1).toBeTruthy()
  expect(styledP2).toBeTruthy()
  expect(styledP1).not.toBe(styledP2)
  expect(styledP1).toContain('ListStyled')
  expect(styledP2).toContain('ListStyled')

  const accentP1 = findPara('AccentPart1')
  const accentP2 = findPara('AccentPart2')
  expect(accentP1).toBeTruthy()
  expect(accentP2).toBeTruthy()
  expect(accentP1).not.toBe(accentP2)
  expect(accentP1).toContain('AccentChar')
  expect(accentP2).toContain('AccentChar')

  const plainP1 = findPara('PlainPart1')
  const plainP2 = findPara('PlainPart2')
  expect(plainP1).toBeTruthy()
  expect(plainP2).toBeTruthy()
  expect(plainP1).not.toBe(plainP2)

  // Bookmark around AccentBookmarkAlpha must remain paired after split.
  const startIds = [...(docXml ?? '').matchAll(/<w:bookmarkStart\b[^>]*\bw:id="([^"]+)"/g)].map((m) => m[1]).sort()
  const endIds = [...(docXml ?? '').matchAll(/<w:bookmarkEnd\b[^>]*\bw:id="([^"]+)"/g)].map((m) => m[1]).sort()
  expect(startIds).toEqual(['11'])
  expect(endIds).toEqual(['11'])

  // Reopen the exported DOCX in a fresh page context and verify separate blocks without text gluing.
  await installCompositeWordMock(page, exportedBytes)
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(800)

  const reopenedBridgeUrl = await resolveBridgeUrl(page)
  await expect.poll(() => page.evaluate(async (url) => {
    const { documentBridge } = await import(url) as typeof import('../../src/lightweight-office/agent/document-bridge')
    return documentBridge.getState().kind
  }, reopenedBridgeUrl)).toBe('word')

  const reopenedRead = await page.evaluate(async (url) => {
    const { documentBridge } = await import(url) as typeof import('../../src/lightweight-office/agent/document-bridge')
    const runId = 'reopen-check'
    documentBridge.beginRun(runId, '/mock/composite-roundtrip.docx')
    try {
      return await documentBridge.execute({ action: 'readDocument', runId }) as Record<string, unknown>
    } finally {
      documentBridge.endRun(runId)
    }
  }, reopenedBridgeUrl)

  expect(reopenedRead.totalBlocks).toBe(9)
  const reopenedContent = String(reopenedRead.content ?? '')
  expect(reopenedContent).not.toContain('DirectItemPart1DirectItemPart2')
  expect(reopenedContent).not.toContain('StyledListPart1StyledListPart2')
  expect(reopenedContent).not.toContain('AccentPart1AccentPart2')
  expect(reopenedContent).not.toContain('PlainPart1PlainPart2')
  expect(reopenedContent).toContain('DirectItemPart1')
  expect(reopenedContent).toContain('DirectItemPart2')
  expect(reopenedContent).toContain('StyledListPart1')
  expect(reopenedContent).toContain('StyledListPart2')
  expect(reopenedContent).toContain('AccentPart1')
  expect(reopenedContent).toContain('AccentPart2')
  expect(reopenedContent).toContain('PlainPart1')
  expect(reopenedContent).toContain('PlainPart2')

  if (process.env.WAE_SPLIT_SCREENSHOT_PATH) {
    await page.locator('.superdoc-page').first().screenshot({
      path: process.env.WAE_SPLIT_SCREENSHOT_PATH,
    })
  }
})

test('Word agent deleteBlock preserves bookmarkStart/bookmarkEnd pairing when deleting cross-paragraph bookmark endpoints', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createDocxFromBodyXml(`
    <w:p>
      <w:r><w:t>IntroSiblingParagraph</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">CrossAStart </w:t></w:r>
      <w:bookmarkStart w:id="21" w:name="CrossSpanA"/>
      <w:r><w:t>AlphaStartBody</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>AlphaEndBody</w:t></w:r>
      <w:bookmarkEnd w:id="21"/>
      <w:r><w:t xml:space="preserve"> CrossAEnd</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">CrossBStart </w:t></w:r>
      <w:bookmarkStart w:id="22" w:name="CrossSpanB"/>
      <w:r><w:t>BetaStartBody</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>BetaEndBody</w:t></w:r>
      <w:bookmarkEnd w:id="22"/>
      <w:r><w:t xml:space="preserve"> CrossBEnd</w:t></w:r>
    </w:p>
    <w:p>
      <w:bookmarkStart w:id="23" w:name="UntouchedIntra"/>
      <w:r><w:t>UntouchedSiblingParagraph</w:t></w:r>
      <w:bookmarkEnd w:id="23"/>
    </w:p>
  `)

  await installCompositeWordMock(page, docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(800)

  const bridgeUrl = await resolveBridgeUrl(page)
  await expect.poll(() => page.evaluate(async (url) => {
    const { documentBridge } = await import(url) as typeof import('../../src/lightweight-office/agent/document-bridge')
    return documentBridge.getState().kind
  }, bridgeUrl)).toBe('word')

  const result = await page.evaluate(async (url) => {
    const { documentBridge } = await import(url) as typeof import('../../src/lightweight-office/agent/document-bridge')
    const runId = 'cross-bookmark-delete-run'
    documentBridge.beginRun(runId, '/mock/composite-roundtrip.docx')
    try {
      const beforeRead = await documentBridge.execute({ action: 'readDocument', runId }) as Record<string, unknown>
      // Delete P2 (contains bookmarkStart id="21" whose bookmarkEnd is in P3).
      const delStartPara = await documentBridge.execute({
        action: 'deleteBlock',
        runId,
        blockIndex: 2,
      }) as Record<string, unknown>
      // Delete P5 (now blockIndex 4 after P2 removal; contains bookmarkEnd id="22" whose bookmarkStart is in P4).
      const delEndPara = await documentBridge.execute({
        action: 'deleteBlock',
        runId,
        blockIndex: 4,
      }) as Record<string, unknown>
      const afterRead = await documentBridge.execute({ action: 'readDocument', runId }) as Record<string, unknown>
      return { beforeRead, delStartPara, delEndPara, afterRead }
    } finally {
      documentBridge.endRun(runId)
    }
  }, bridgeUrl)

  expect(result.beforeRead.totalBlocks).toBe(6)
  expect(result.delStartPara.success).toBe(true)
  expect(result.delEndPara.success).toBe(true)
  expect(result.afterRead.totalBlocks).toBe(4)

  await page.keyboard.press('Control+s')
  await page.waitForTimeout(1500)

  const savedWrites = await page.evaluate(() => {
    return (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__
  })
  expect(savedWrites.length).toBeGreaterThanOrEqual(1)

  const exportedBytes = Uint8Array.from(savedWrites[savedWrites.length - 1])
  const savedZip = await JSZip.loadAsync(exportedBytes)
  const docXml = await savedZip.file('word/document.xml')?.async('string')
  expect(docXml).toBeTruthy()

  // Orphaned cross-paragraph bookmarks (21, 22) must be cleaned up; untouched intra-paragraph bookmark (23) must remain paired.
  const startIds = [...(docXml ?? '').matchAll(/<w:bookmarkStart\b[^>]*\bw:id="([^"]+)"/g)].map((m) => m[1]).sort()
  const endIds = [...(docXml ?? '').matchAll(/<w:bookmarkEnd\b[^>]*\bw:id="([^"]+)"/g)].map((m) => m[1]).sort()
  expect(startIds).toEqual(endIds)
  expect(startIds).toEqual(['23'])

  // Untouched sibling paragraphs and surviving text must remain intact.
  expect(docXml).toContain('IntroSiblingParagraph')
  expect(docXml).toContain('AlphaEndBody')
  expect(docXml).toContain('CrossAEnd')
  expect(docXml).toContain('CrossBStart')
  expect(docXml).toContain('BetaStartBody')
  expect(docXml).toContain('UntouchedSiblingParagraph')
  expect(docXml).not.toContain('AlphaStartBody')
  expect(docXml).not.toContain('BetaEndBody')
})
