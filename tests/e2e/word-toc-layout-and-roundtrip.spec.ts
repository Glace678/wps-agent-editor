import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

async function createTocTestDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  const longTitle =
    '1.1 Comprehensive Enterprise Architecture Specification and Multi-Region Disaster Recovery Implementation Guidelines for Distributed Systems'
  const shortTitle = '2.1 Executive Summary and Financial Overview'

  const tocSdt = `
    <w:sdt>
      <w:sdtPr>
        <w:id w:val="901234"/>
        <w:docPartObj>
          <w:docPartGallery w:val="Table of Contents"/>
          <w:docPartUnique/>
        </w:docPartObj>
      </w:sdtPr>
      <w:sdtContent>
        <w:p>
          <w:pPr><w:pStyle w:val="TOCHeading"/></w:pPr>
          <w:r><w:t>Table of Contents</w:t></w:r>
        </w:p>
        <w:p>
          <w:pPr>
            <w:pStyle w:val="TOC1"/>
            <w:tabs><w:tab w:val="right" w:leader="dot" w:pos="9360"/></w:tabs>
          </w:pPr>
          <w:r><w:fldChar w:fldCharType="begin"/></w:r>
          <w:r><w:instrText xml:space="preserve"> TOC \\o "1-3" \\h \\z \\u </w:instrText></w:r>
          <w:r><w:fldChar w:fldCharType="separate"/></w:r>
          <w:hyperlink w:anchor="_TocLongHeading" w:history="1">
            <w:r><w:t>${longTitle}</w:t></w:r>
            <w:r><w:tab/></w:r>
            <w:r><w:fldChar w:fldCharType="begin"/></w:r>
            <w:r><w:instrText xml:space="preserve"> PAGEREF _TocLongHeading \\h </w:instrText></w:r>
            <w:r><w:fldChar w:fldCharType="separate"/></w:r>
            <w:r><w:t>1</w:t></w:r>
            <w:r><w:fldChar w:fldCharType="end"/></w:r>
          </w:hyperlink>
        </w:p>
        <w:p>
          <w:pPr>
            <w:pStyle w:val="TOC1"/>
            <w:tabs><w:tab w:val="right" w:leader="dot" w:pos="9360"/></w:tabs>
          </w:pPr>
          <w:hyperlink w:anchor="_TocPage100" w:history="1">
            <w:r><w:t>${shortTitle}</w:t></w:r>
            <w:r><w:tab/></w:r>
            <w:r><w:fldChar w:fldCharType="begin"/></w:r>
            <w:r><w:instrText xml:space="preserve"> PAGEREF _TocPage100 \\h </w:instrText></w:r>
            <w:r><w:fldChar w:fldCharType="separate"/></w:r>
            <w:r><w:t>1</w:t></w:r>
            <w:r><w:fldChar w:fldCharType="end"/></w:r>
          </w:hyperlink>
        </w:p>
        <w:p>
          <w:r><w:fldChar w:fldCharType="end"/></w:r>
        </w:p>
      </w:sdtContent>
    </w:sdt>
  `

  const bodyXml = `
    <w:p>
      <w:r><w:t>Page 1 intro paragraph for live edit.</w:t></w:r>
    </w:p>
    ${tocSdt}
    <w:p>
      <w:pPr>
        <w:sectPr>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
        </w:sectPr>
      </w:pPr>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:bookmarkStart w:id="1" w:name="_TocLongHeading"/>
      <w:r><w:t>${longTitle}</w:t></w:r>
      <w:bookmarkEnd w:id="1"/>
    </w:p>
    <w:p>
      <w:r><w:t>Body text on section 2 page.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr>
        <w:sectPr>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
        </w:sectPr>
      </w:pPr>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:bookmarkStart w:id="2" w:name="_TocPage100"/>
      <w:r><w:t>${shortTitle}</w:t></w:r>
      <w:bookmarkEnd w:id="2"/>
    </w:p>
    <w:p>
      <w:r><w:t>Body text on page 100.</w:t></w:r>
    </w:p>
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
      <w:pgNumType w:start="100"/>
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
      <w:style w:type="paragraph" w:styleId="TOCHeading">
        <w:name w:val="TOC Heading"/>
        <w:basedOn w:val="Normal"/>
        <w:rPr><w:b/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr>
      </w:style>
      <w:style w:type="paragraph" w:styleId="TOC1">
        <w:name w:val="toc 1"/>
        <w:basedOn w:val="Normal"/>
        <w:pPr><w:tabs><w:tab w:val="right" w:leader="dot" w:pos="9360"/></w:tabs></w:pPr>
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

async function installTocWordMock(page: Page, docxBytes: Uint8Array): Promise<void> {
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
          openFiles: [{ path: '/mock/toc-report.docx', grantId: 'word-grant' }],
          activeFile: '/mock/toc-report.docx',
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

test('TOC entries wrap cleanly, resolved PAGEREFs stay right-aligned, and dirty Ctrl+S preserves TOC field instruction', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createTocTestDocx()
  await installTocWordMock(page, docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.locator('.superdoc-toc-entry').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(800)

  const tocMetrics = await page.evaluate(() => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')
    if (!pageEl) return null
    const pageRect = pageEl.getBoundingClientRect()
    const entries = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-toc-entry'))
    return {
      pageLeft: Math.round(pageRect.left * 10) / 10,
      pageRight: Math.round(pageRect.right * 10) / 10,
      pageWidth: Math.round(pageRect.width * 10) / 10,
      entries: entries.map((entry) => {
        const entryRect = entry.getBoundingClientRect()
        const lines = Array.from(entry.querySelectorAll<HTMLElement>('.superdoc-line'))
        return {
          text: (entry.textContent ?? '').trim(),
          whiteSpace: getComputedStyle(entry).whiteSpace,
          entryLeft: Math.round(entryRect.left * 10) / 10,
          entryRight: Math.round(entryRect.right * 10) / 10,
          entryWidth: Math.round(entryRect.width * 10) / 10,
          lineCount: lines.length,
          lines: lines.map((line) => {
            const lineRect = line.getBoundingClientRect()
            const leader = line.querySelector<HTMLElement>('.superdoc-leader')
            const leaderRect = leader ? leader.getBoundingClientRect() : null
            const spans = Array.from(line.querySelectorAll<HTMLElement>('span, a'))
              .filter((el) => (el.textContent ?? '').trim().length > 0 && el.children.length === 0)
              .map((el) => {
                const r = el.getBoundingClientRect()
                return {
                  text: (el.textContent ?? '').trim(),
                  left: Math.round(r.left * 10) / 10,
                  right: Math.round(r.right * 10) / 10,
                  width: Math.round(r.width * 10) / 10,
                }
              })
            return {
              text: (line.textContent ?? '').trim(),
              lineRight: Math.round(lineRect.right * 10) / 10,
              leaderLeft: leaderRect ? Math.round(leaderRect.left * 10) / 10 : null,
              leaderRight: leaderRect ? Math.round(leaderRect.right * 10) / 10 : null,
              spans,
            }
          }),
        }
      }),
    }
  })

  const tocStyleChecks = await page.evaluate(() => {
    const firstEntry = document.querySelector<HTMLElement>('.superdoc-toc-entry')
    const firstLink = document.querySelector<HTMLElement>('.superdoc-toc-entry .superdoc-link')
    if (!firstEntry) return null
    firstEntry.classList.add('toc-group-hover')
    const hoverBg = getComputedStyle(firstEntry).backgroundColor
    firstEntry.classList.remove('toc-group-hover')
    const linkDrag = firstLink ? getComputedStyle(firstLink).getPropertyValue('-webkit-user-drag') : null
    return { hoverBg, linkDrag }
  })

  expect(tocMetrics).not.toBeNull()
  if (!tocMetrics) return

  // 1. Long TOC entry wraps onto >= 2 lines without overflowing the right margin or colliding with page number
  const longEntry = tocMetrics.entries.find((e) => e.text.includes('Comprehensive Enterprise Architecture'))
  expect(longEntry, 'Expected long TOC entry to render').toBeDefined()
  expect(longEntry!.whiteSpace).not.toBe('nowrap')
  expect(longEntry!.lineCount).toBeGreaterThanOrEqual(2)
  for (const line of longEntry!.lines) {
    for (const span of line.spans) {
      expect(
        span.right,
        `TOC line span "${span.text}" must not overflow right margin (${longEntry!.entryRight})`,
      ).toBeLessThanOrEqual(longEntry!.entryRight + 1.5)
    }
  }
  const longLastLine = longEntry!.lines[longEntry!.lines.length - 1]
  expect(longLastLine.leaderLeft).not.toBeNull()
  expect(longLastLine.leaderRight).not.toBeNull()
  const longPageSpan = longLastLine.spans[longLastLine.spans.length - 1]
  const longTextSpan = longLastLine.spans[0]
  expect(longTextSpan.right).toBeLessThanOrEqual(longPageSpan.left + 1)
  expect(longLastLine.leaderRight!).toBeLessThanOrEqual(longPageSpan.left + 1.5)

  // 2. Resolved 3-digit PAGEREF ("100") stays flush with the right tab stop and does not overlap leader
  const page100Entry = tocMetrics.entries.find((e) => e.text.includes('Executive Summary'))
  expect(page100Entry, 'Expected page 100 TOC entry to render').toBeDefined()
  const page100Line = page100Entry!.lines[page100Entry!.lines.length - 1]
  const page100Span = page100Line.spans.find((s) => s.text === '100')
  expect(page100Span, `Expected PAGEREF to resolve to "100", got spans: ${JSON.stringify(page100Line.spans)}`).toBeDefined()
  expect(
    page100Span!.right,
    `3-digit PAGEREF "100" must stay flush at right margin (${page100Entry!.entryRight})`,
  ).toBeLessThanOrEqual(page100Entry!.entryRight + 1.5)
  expect(Math.abs(page100Span!.right - page100Entry!.entryRight)).toBeLessThanOrEqual(2.5)
  expect(page100Line.leaderRight).not.toBeNull()
  expect(page100Line.leaderRight!).toBeLessThanOrEqual(page100Span!.left + 1.5)

  // 3. Existing .superdoc-toc-entry hover styling and link drag prevention remain intact
  expect(tocStyleChecks).not.toBeNull()
  expect(tocStyleChecks!.hoverBg).not.toBe('rgba(0, 0, 0, 0)')
  if (tocStyleChecks!.linkDrag) {
    expect(tocStyleChecks!.linkDrag).toBe('none')
  }

  if (process.env.WAE_TOC_SCREENSHOT_PATH) {
    await page.locator('.superdoc-page').first().screenshot({
      path: process.env.WAE_TOC_SCREENSHOT_PATH,
    })
  }

  // 4. Clean Ctrl+S preserves <w:sdt> and TOC \o
  await page.keyboard.press('Control+s')
  await page.waitForTimeout(1000)

  // 5. Dirty edit on Page 1 + Ctrl+S preserves EDITED-BY-USER, <w:sdt>, and TOC \o
  const introLine = page.locator('.superdoc-page').first().locator('.superdoc-line', { hasText: 'Page 1 intro paragraph' }).first()
  await introLine.click()
  await page.waitForTimeout(200)
  await page.keyboard.type('EDITED-BY-USER ')
  await page.waitForTimeout(300)
  await page.keyboard.press('Control+s')
  await page.waitForTimeout(1500)

  const savedWrites = await page.evaluate(() => {
    return (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__
  })
  expect(savedWrites.length).toBeGreaterThanOrEqual(2)

  const cleanZip = await JSZip.loadAsync(Uint8Array.from(savedWrites[0]))
  const cleanDocXml = await cleanZip.file('word/document.xml')?.async('string')
  expect(cleanDocXml).toContain('<w:sdt')
  expect(cleanDocXml).toContain('TOC \\o')

  const dirtyZip = await JSZip.loadAsync(Uint8Array.from(savedWrites[savedWrites.length - 1]))
  const dirtyDocXml = await dirtyZip.file('word/document.xml')?.async('string')
  expect(dirtyDocXml).toContain('EDITED-BY-USER')
  expect(dirtyDocXml).toContain('<w:sdt')
  expect(dirtyDocXml).toContain('TOC \\o')
})
