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

async function createMarkBoundaryGuardDocx(): Promise<Uint8Array> {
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
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/clause-a" TargetMode="External"/>
      <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/clause-b" TargetMode="External"/>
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
      <w:style w:type="character" w:styleId="AccentChar">
        <w:name w:val="Accent Char"/>
        <w:rPr><w:b/><w:color w:val="1D4ED8"/></w:rPr>
      </w:style>
    </w:styles>`,
  )

  const bodyXml = `
    <w:p>
      <w:r><w:t xml:space="preserve">PlainPrefix </w:t></w:r>
      <w:hyperlink r:id="rId2" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <w:r><w:t>HyperlinkRight</w:t></w:r>
      </w:hyperlink>
    </w:p>
    <w:p>
      <w:hyperlink r:id="rId3" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <w:r><w:t>HyperlinkLeft</w:t></w:r>
      </w:hyperlink>
      <w:r><w:t xml:space="preserve"> PlainSuffix</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">PlainBeforeAccent </w:t></w:r>
      <w:r><w:rPr><w:rStyle w:val="AccentChar"/></w:rPr><w:t>AccentRight</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:rPr><w:rStyle w:val="AccentChar"/></w:rPr><w:t>AccentLeft</w:t></w:r>
      <w:r><w:t xml:space="preserve"> PlainAfterAccent</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>SiblingControlParagraph Unchanged</w:t></w:r>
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

test('Word replaceText rejects bidirectional hyperlink/rStyle cross-mark edits and preserves OOXML on split edits and reopen', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createMarkBoundaryGuardDocx()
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

  // Phase 1: All 4 bidirectional cross-mark edits must be rejected with zero mutation.
  const crossResults = await page.evaluate(async (url) => {
    const { documentBridge } = await import(url) as typeof import('../../src/lightweight-office/agent/document-bridge')
    const runId = 'mark-boundary-guard-phase1'
    documentBridge.beginRun(runId, '/mock/composite-roundtrip.docx')
    try {
      const beforeRead = await documentBridge.execute({ action: 'readDocument', runId }) as Record<string, unknown>

      const plainToLink = await documentBridge.execute({
        action: 'replaceText',
        runId,
        search: 'PlainPrefix HyperlinkRight',
        replace: 'BrokenPrefix BrokenLinkRight',
      }) as Record<string, unknown>

      const linkToPlain = await documentBridge.execute({
        action: 'replaceText',
        runId,
        search: 'HyperlinkLeft PlainSuffix',
        replace: 'BrokenLinkLeft BrokenSuffix',
      }) as Record<string, unknown>

      const plainToAccent = await documentBridge.execute({
        action: 'replaceText',
        runId,
        search: 'PlainBeforeAccent AccentRight',
        replace: 'BrokenBeforeAccent BrokenStyleRight',
      }) as Record<string, unknown>

      const accentToPlain = await documentBridge.execute({
        action: 'replaceText',
        runId,
        search: 'AccentLeft PlainAfterAccent',
        replace: 'BrokenStyleLeft BrokenAfterAccent',
      }) as Record<string, unknown>

      const afterRejectedRead = await documentBridge.execute({ action: 'readDocument', runId }) as Record<string, unknown>

      return {
        beforeRead,
        plainToLink,
        linkToPlain,
        plainToAccent,
        accentToPlain,
        afterRejectedRead,
      }
    } finally {
      documentBridge.endRun(runId)
    }
  }, bridgeUrl)

  for (const res of [
    crossResults.plainToLink,
    crossResults.linkToPlain,
    crossResults.plainToAccent,
    crossResults.accentToPlain,
  ]) {
    expect(res.success).toBe(false)
    expect(res.changed).toBe(false)
    expect(res.replaced).toBe(0)
    expect(res.errorCode).toBe('CROSS_MARK_BOUNDARY')
    expect(String(res.error ?? '')).toMatch(/^CROSS_MARK_BOUNDARY:/)
    expect(Array.isArray(res.boundarySegments)).toBe(true)
  }
  // Document text must remain 100% identical after all 4 rejected cross-boundary calls.
  expect(crossResults.afterRejectedRead.content).toBe(crossResults.beforeRead.content)

  // Export before split edits and verify OOXML is untouched.
  await page.keyboard.press('Control+s')
  await page.waitForTimeout(1200)
  const writesAfterReject = await page.evaluate(() => {
    return (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__
  })
  expect(writesAfterReject.length).toBeGreaterThanOrEqual(1)
  const rejectZip = await JSZip.loadAsync(Uint8Array.from(writesAfterReject[writesAfterReject.length - 1]))
  const rejectDocXml = await rejectZip.file('word/document.xml')?.async('string') ?? ''
  expect(rejectDocXml).toContain('w:hyperlink')
  expect(rejectDocXml).toContain('HyperlinkRight')
  expect(rejectDocXml).toContain('HyperlinkLeft')
  expect(rejectDocXml).toContain('AccentChar')
  expect(rejectDocXml).toContain('AccentRight')
  expect(rejectDocXml).toContain('AccentLeft')
  expect(rejectDocXml).toContain('SiblingControlParagraph Unchanged')
  expect(rejectDocXml).not.toContain('BrokenPrefix')
  expect(rejectDocXml).not.toContain('BrokenAccentRight')

  // Phase 2: Split into single-side edits (with opposite-side unchanged context) -> must succeed and preserve OOXML.
  const splitResults = await page.evaluate(async (url) => {
    const { documentBridge } = await import(url) as typeof import('../../src/lightweight-office/agent/document-bridge')
    const runId = 'mark-boundary-guard-phase2'
    documentBridge.beginRun(runId, '/mock/composite-roundtrip.docx')
    try {
      const editPlainSide = await documentBridge.execute({
        action: 'replaceText',
        runId,
        search: 'PlainPrefix HyperlinkRight',
        replace: 'CleanPrefix HyperlinkRight',
      }) as Record<string, unknown>

      const editLinkSide = await documentBridge.execute({
        action: 'replaceText',
        runId,
        search: 'CleanPrefix HyperlinkRight',
        replace: 'CleanPrefix HyperlinkRightV2',
      }) as Record<string, unknown>

      const editAccentSide = await documentBridge.execute({
        action: 'replaceText',
        runId,
        search: 'PlainBeforeAccent AccentRight',
        replace: 'PlainBeforeAccent AccentRightV2',
      }) as Record<string, unknown>

      return { editPlainSide, editLinkSide, editAccentSide }
    } finally {
      documentBridge.endRun(runId)
    }
  }, bridgeUrl)

  expect(splitResults.editPlainSide.success).toBe(true)
  expect(splitResults.editLinkSide.success).toBe(true)
  expect(splitResults.editAccentSide.success).toBe(true)

  if (process.env.WAE_MARK_BOUNDARY_SCREENSHOT_PATH) {
    await page.locator('.superdoc-page').first().screenshot({
      path: process.env.WAE_MARK_BOUNDARY_SCREENSHOT_PATH,
    })
  }

  // Save after split edits and verify OOXML structure + reopen in a fresh page.
  const prevWriteCount = writesAfterReject.length
  await page.keyboard.press('Control+s')
  await expect.poll(async () => {
    const writes = await page.evaluate(() => {
      return (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__.length
    })
    return writes
  }, { timeout: 10_000 }).toBeGreaterThan(prevWriteCount)

  const savedAfterSplit = await page.evaluate(() => {
    const writes = (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__
    return writes[writes.length - 1]
  })
  const savedBytes = Uint8Array.from(savedAfterSplit)
  const splitZip = await JSZip.loadAsync(savedBytes)
  const splitDocXml = await splitZip.file('word/document.xml')?.async('string') ?? ''
  expect(splitDocXml).toMatch(/<w:hyperlink\b[^>]*>[\s\S]*?HyperlinkRightV2[\s\S]*?<\/w:hyperlink>/)
  expect(splitDocXml).toMatch(/<w:hyperlink\b[^>]*>[\s\S]*?HyperlinkLeft[\s\S]*?<\/w:hyperlink>/)
  expect(splitDocXml).toContain('CleanPrefix')
  expect(splitDocXml).toContain('AccentChar')
  expect(splitDocXml).toContain('AccentRightV2')
  expect(splitDocXml).toContain('SiblingControlParagraph Unchanged')

  // Reopen the exported DOCX in a fresh page to verify full roundtrip fidelity.
  const reopenPage = await page.context().newPage()
  try {
    await installCompositeWordMock(reopenPage, savedBytes)
    await reopenPage.setViewportSize({ width: 1366, height: 900 })
    await reopenPage.goto('/')
    await reopenPage.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
    await reopenPage.waitForTimeout(800)

    const reopenBridgeUrl = await reopenPage.evaluate(() => {
      const names = performance.getEntriesByType('resource').map((entry) => entry.name)
      const found = names.find((name) => name.includes('lightweight-office/agent/document-bridge.ts'))
      if (!found) {
        throw new Error('Could not resolve document-bridge.ts module URL on reopen')
      }
      return found
    })

    await expect.poll(() => reopenPage.evaluate(async (url) => {
      const { documentBridge } = await import(url) as typeof import('../../src/lightweight-office/agent/document-bridge')
      return documentBridge.getState().kind
    }, reopenBridgeUrl)).toBe('word')

    const reopenedRead = await reopenPage.evaluate(async (url) => {
      const { documentBridge } = await import(url) as typeof import('../../src/lightweight-office/agent/document-bridge')
      const runId = 'mark-boundary-guard-reopen'
      documentBridge.beginRun(runId, '/mock/composite-roundtrip.docx')
      try {
        return await documentBridge.execute({ action: 'readDocument', runId }) as Record<string, unknown>
      } finally {
        documentBridge.endRun(runId)
      }
    }, reopenBridgeUrl)

    const reopenedContent = String(reopenedRead.content ?? '')
    expect(reopenedContent).toContain('CleanPrefix HyperlinkRightV2')
    expect(reopenedContent).toContain('HyperlinkLeft PlainSuffix')
    expect(reopenedContent).toContain('PlainBeforeAccent AccentRightV2')
    expect(reopenedContent).toContain('AccentLeft PlainAfterAccent')
    expect(reopenedContent).toContain('SiblingControlParagraph Unchanged')
  } finally {
    await reopenPage.close()
  }
})
