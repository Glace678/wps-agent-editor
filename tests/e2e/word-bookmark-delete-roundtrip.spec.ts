import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

async function createBookmarkDeleteTestDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  const bodyXml = `
    <w:p>
      <w:bookmarkStart w:id="1" w:name="_BmCompound"/>
      <w:r><w:t>AlphaEnd</w:t></w:r>
      <w:bookmarkEnd w:id="1"/>
      <w:r><w:t>BetaTail</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>SiblingControlParagraph</w:t></w:r>
    </w:p>
    <w:p>
      <w:bookmarkStart w:id="2" w:name="_BmTail"/>
      <w:r><w:t>TailMark</w:t></w:r>
      <w:bookmarkEnd w:id="2"/>
    </w:p>
    <w:p>
      <w:r><w:t>MergeTarget</w:t></w:r>
    </w:p>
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

async function installBookmarkWordMock(page: Page, docxBytes: Uint8Array): Promise<void> {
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
      if (command === 'files_get_home') return { path: '/mock/workspace', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/bookmark-delete.docx', grantId: 'word-grant' }],
          activeFile: '/mock/bookmark-delete.docx',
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

function extractBookmarkIds(xml: string, tagName: 'bookmarkStart' | 'bookmarkEnd'): string[] {
  const re = new RegExp(`<w:${tagName}\\b[^>]*\\bw:id="([^"]+)"`, 'g')
  const ids: string[] = []
  let match: RegExpExecArray | null = re.exec(xml)
  while (match) {
    ids.push(match[1])
    match = re.exec(xml)
  }
  return ids.sort()
}

async function readVisibleLines(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const lines = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page .superdoc-line'))
    return lines
      .map((line) => (line.textContent ?? '').replace(/\u200B/g, '').trim())
      .filter((text) => text.length > 0)
  })
}

test('continuous Delete across bookmarkEnd keeps paragraph intact, preserves paired bookmarks in exported XML, and reopens cleanly', async ({ page, browser }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createBookmarkDeleteTestDocx()
  await installBookmarkWordMock(page, docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.locator('.superdoc-line', { hasText: 'AlphaEndBetaTail' }).first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(500)

  const initialLines = await readVisibleLines(page)
  expect(initialLines).toEqual([
    'AlphaEndBetaTail',
    'SiblingControlParagraph',
    'TailMark',
    'MergeTarget',
  ])

  const targetLine = page.locator('.superdoc-line', { hasText: 'AlphaEndBetaTail' }).first()
  await targetLine.click()
  await page.waitForTimeout(200)
  await page.keyboard.press('Home')
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press('ArrowRight')
  }
  // Delete "n", "d" (inside bookmark), cross bookmarkEnd, then delete "B", "e", "t" (after bookmarkEnd)
  for (let i = 0; i < 5; i += 1) {
    await page.keyboard.press('Delete')
    await page.waitForTimeout(80)
  }
  await page.waitForTimeout(300)

  const afterDeleteLines = await readVisibleLines(page)
  expect(afterDeleteLines).toEqual([
    'AlphaEaTail',
    'SiblingControlParagraph',
    'TailMark',
    'MergeTarget',
  ])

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

  const startIds = extractBookmarkIds(docXml!, 'bookmarkStart')
  const endIds = extractBookmarkIds(docXml!, 'bookmarkEnd')
  expect(startIds).toEqual(endIds)
  expect(startIds.length).toBeGreaterThanOrEqual(2)

  const paragraphs = docXml!.match(/<w:p\b[\s\S]*?<\/w:p>/g) ?? []
  expect(paragraphs.length).toBe(4)
  const firstPara = paragraphs[0] ?? ''
  const secondPara = paragraphs[1] ?? ''
  const firstParaText = firstPara.replace(/<[^>]+>/g, '')
  expect(firstParaText).toBe('AlphaEaTail')
  expect(firstPara).toContain('<w:bookmarkStart')
  expect(firstPara).toContain('<w:bookmarkEnd')
  expect(secondPara.replace(/<[^>]+>/g, '')).toBe('SiblingControlParagraph')

  // Reopen the exported DOCX in a fresh browser context to verify roundtrip fidelity
  const freshContext = await browser.newContext({ viewport: { width: 1366, height: 900 } })
  try {
    const freshPage = await freshContext.newPage()
    await installBookmarkWordMock(freshPage, savedBytes)
    await freshPage.goto('/')
    await freshPage.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
    await freshPage.locator('.superdoc-line', { hasText: 'AlphaEaTail' }).first().waitFor({ timeout: 30_000 })
    await freshPage.waitForTimeout(500)

    const reopenedLines = await readVisibleLines(freshPage)
    expect(reopenedLines).toEqual([
      'AlphaEaTail',
      'SiblingControlParagraph',
      'TailMark',
      'MergeTarget',
    ])

    if (process.env.WAE_BOOKMARK_SCREENSHOT_PATH) {
      await freshPage.locator('.superdoc-page').first().screenshot({
        path: process.env.WAE_BOOKMARK_SCREENSHOT_PATH,
      })
    }
  } finally {
    await freshContext.close()
  }

  // Paragraph-end bookmarkEnd with no following run still hands off to joinForward
  const tailLine = page.locator('.superdoc-line', { hasText: 'TailMark' }).first()
  await tailLine.click()
  await page.waitForTimeout(200)
  await page.keyboard.press('End')
  await page.keyboard.press('Delete')
  await page.waitForTimeout(300)

  const afterJoinLines = await readVisibleLines(page)
  expect(afterJoinLines).toEqual([
    'AlphaEaTail',
    'SiblingControlParagraph',
    'TailMarkMergeTarget',
  ])
})

async function createStyledBookmarkSelectionTestDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  const bodyXml = `
    <w:p>
      <w:r><w:t>Lead</w:t></w:r>
      <w:bookmarkStart w:id="1" w:name="_BmStyled"/>
      <w:r><w:rPr><w:rStyle w:val="AccentChar"/><w:b/><w:color w:val="1D4ED8"/></w:rPr><w:t>AlphaEnd</w:t></w:r>
      <w:bookmarkEnd w:id="1"/>
      <w:r><w:t>BetaTail</w:t></w:r>
    </w:p>
    <w:p>
      <w:bookmarkStart w:id="2" w:name="_BmControl"/>
      <w:r><w:t>ControlBookmark</w:t></w:r>
      <w:bookmarkEnd w:id="2"/>
    </w:p>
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
  zip.folder('word')?.file(
    'document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>${bodyXml}</w:body>
    </w:document>`,
  )

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

async function saveAndReadDocumentXml(page: Page): Promise<{ bytes: Uint8Array; docXml: string }> {
  const prevCount = await page.evaluate(() => {
    return (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__.length
  })
  await page.keyboard.press('Control+s')
  await page.waitForFunction(
    (expectedMin) => {
      const writes = (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__
      return writes.length >= expectedMin
    },
    prevCount + 1,
    { timeout: 15_000 },
  )
  await page.waitForTimeout(250)
  const latestWrite = await page.evaluate(() => {
    const writes = (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__
    return writes[writes.length - 1]
  })
  const bytes = Uint8Array.from(latestWrite)
  const savedZip = await JSZip.loadAsync(bytes)
  const docXml = await savedZip.file('word/document.xml')?.async('string')
  expect(docXml).toBeDefined()
  return { bytes, docXml: docXml! }
}

function assertValidBookmarkPairing(docXml: string): { startIds: string[]; endIds: string[] } {
  const startIds = extractBookmarkIds(docXml, 'bookmarkStart')
  const endIds = extractBookmarkIds(docXml, 'bookmarkEnd')
  expect(startIds).toEqual(endIds)
  // Bookmarks must never be nested inside <w:r>
  expect(docXml).not.toMatch(/<w:r\b[^>]*>(?:(?!<\/w:r>)[\s\S])*<w:bookmark(?:Start|End)\b/)
  return { startIds, endIds }
}

async function selectRangeOnLine(page: Page, lineText: string, startOffset: number, count: number): Promise<void> {
  const targetLine = page.locator('.superdoc-line', { hasText: lineText }).first()
  await targetLine.click()
  await page.waitForTimeout(150)
  await page.keyboard.press('Home')
  for (let i = 0; i < startOffset; i += 1) {
    await page.keyboard.press('ArrowRight')
  }
  await page.keyboard.down('Shift')
  for (let i = 0; i < count; i += 1) {
    await page.keyboard.press('ArrowRight')
  }
  await page.keyboard.up('Shift')
  await page.waitForTimeout(100)
}

test('non-empty selection crossing bookmarkStart/bookmarkEnd preserves paired bookmarks, styles, and single-step Undo (D1, D2, Case 4, whole-pair)', async ({ page, browser }) => {
  test.setTimeout(e2eTestTimeout(120_000))
  const docxBytes = await createStyledBookmarkSelectionTestDocx()
  await installBookmarkWordMock(page, docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.locator('.superdoc-line', { hasText: 'LeadAlphaEndBetaTail' }).first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(500)

  // D1: Select "ad" + bookmarkStart + "Alpha" (2 chars + 1 bookmarkStart step + 5 chars = 8 steps) and press Backspace
  await selectRangeOnLine(page, 'LeadAlphaEndBetaTail', 2, 8)
  await page.keyboard.press('Backspace')
  await page.waitForTimeout(300)

  expect(await readVisibleLines(page)).toEqual(['LeEndBetaTail', 'ControlBookmark'])
  const d1Saved = await saveAndReadDocumentXml(page)
  const d1Ids = assertValidBookmarkPairing(d1Saved.docXml)
  expect(d1Ids.startIds).toContain('1')
  expect(d1Ids.startIds).toContain('2')
  const d1FirstPara = (d1Saved.docXml.match(/<w:p\b[\s\S]*?<\/w:p>/g) ?? [])[0] ?? ''
  expect(d1FirstPara.replace(/<[^>]+>/g, '')).toBe('LeEndBetaTail')
  expect(d1FirstPara).toMatch(/<w:bookmarkStart[^>]*w:name="_BmStyled"/)
  // Unstyled "Le" must not receive AccentChar/bold overflow; "End" must keep AccentChar/bold
  expect(d1FirstPara).toMatch(/<w:r\b[^>]*>(?:<w:rPr>(?:(?!AccentChar|w:b\b)[\s\S])*<\/w:rPr>)?<w:t[^>]*>Le<\/w:t><\/w:r>/)
  expect(d1FirstPara).toMatch(/<w:r\b[^>]*><w:rPr>[\s\S]*(?:AccentChar|w:b\b)[\s\S]*<\/w:rPr><w:t[^>]*>End<\/w:t><\/w:r>/)

  // Reopen D1 exported DOCX in fresh context to verify roundtrip fidelity
  const d1Context = await browser.newContext({ viewport: { width: 1366, height: 900 } })
  try {
    const freshPage = await d1Context.newPage()
    await installBookmarkWordMock(freshPage, d1Saved.bytes)
    await freshPage.goto('/')
    await freshPage.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
    await freshPage.locator('.superdoc-line', { hasText: 'LeEndBetaTail' }).first().waitFor({ timeout: 30_000 })
    await freshPage.waitForTimeout(400)
    expect(await readVisibleLines(freshPage)).toEqual(['LeEndBetaTail', 'ControlBookmark'])
    if (process.env.WAE_BOOKMARK_SELECTION_SCREENSHOT_PATH) {
      await freshPage.locator('.superdoc-page').first().screenshot({
        path: process.env.WAE_BOOKMARK_SELECTION_SCREENSHOT_PATH,
      })
    }
  } finally {
    await d1Context.close()
  }

  // Single-step Undo restores original text and paired bookmarks
  await page.keyboard.press('Control+z')
  await page.waitForTimeout(300)
  expect(await readVisibleLines(page)).toEqual(['LeadAlphaEndBetaTail', 'ControlBookmark'])
  const undoD1Saved = await saveAndReadDocumentXml(page)
  const undoD1Ids = assertValidBookmarkPairing(undoD1Saved.docXml)
  expect(undoD1Ids.startIds).toContain('1')
  expect(undoD1Ids.startIds).toContain('2')

  // D2: Select "nd" + bookmarkEnd + "Bet" (start after "Lead"(4) + bookmarkStart(1) + "AlphaE"(6) = 11, select "nd"(2) + "Bet"(3) = 5) and press Delete
  await selectRangeOnLine(page, 'LeadAlphaEndBetaTail', 11, 5)
  await page.keyboard.press('Delete')
  await page.waitForTimeout(300)

  expect(await readVisibleLines(page)).toEqual(['LeadAlphaEaTail', 'ControlBookmark'])
  const d2Saved = await saveAndReadDocumentXml(page)
  const d2Ids = assertValidBookmarkPairing(d2Saved.docXml)
  expect(d2Ids.startIds).toContain('1')
  expect(d2Ids.startIds).toContain('2')
  const d2FirstPara = (d2Saved.docXml.match(/<w:p\b[\s\S]*?<\/w:p>/g) ?? [])[0] ?? ''
  expect(d2FirstPara.replace(/<[^>]+>/g, '')).toBe('LeadAlphaEaTail')
  // Unstyled "aTail" must not receive AccentChar/bold overflow from "AlphaE"
  expect(d2FirstPara).toMatch(/<w:r\b[^>]*>(?:<w:rPr>(?:(?!AccentChar|w:b\b)[\s\S])*<\/w:rPr>)?<w:t[^>]*>aTail<\/w:t><\/w:r>/)

  // Single-step Undo restores original text
  await page.keyboard.press('Control+z')
  await page.waitForTimeout(300)
  expect(await readVisibleLines(page)).toEqual(['LeadAlphaEndBetaTail', 'ControlBookmark'])

  // Case 4: Select "ad" + bookmarkStart + "Alpha" (8 steps) and type 'Z'
  await selectRangeOnLine(page, 'LeadAlphaEndBetaTail', 2, 8)
  await page.keyboard.type('Z')
  await page.waitForTimeout(300)

  expect(await readVisibleLines(page)).toEqual(['LeZEndBetaTail', 'ControlBookmark'])
  const case4Saved = await saveAndReadDocumentXml(page)
  const case4Ids = assertValidBookmarkPairing(case4Saved.docXml)
  expect(case4Ids.startIds).toContain('1')
  expect(case4Ids.startIds).toContain('2')

  // Reopen Case 4 exported DOCX in fresh context
  const case4Context = await browser.newContext({ viewport: { width: 1366, height: 900 } })
  try {
    const freshPage = await case4Context.newPage()
    await installBookmarkWordMock(freshPage, case4Saved.bytes)
    await freshPage.goto('/')
    await freshPage.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
    await freshPage.locator('.superdoc-line', { hasText: 'LeZEndBetaTail' }).first().waitFor({ timeout: 30_000 })
    await freshPage.waitForTimeout(400)
    expect(await readVisibleLines(freshPage)).toEqual(['LeZEndBetaTail', 'ControlBookmark'])
  } finally {
    await case4Context.close()
  }

  // Single-step Undo restores original text
  await page.keyboard.press('Control+z')
  await page.waitForTimeout(300)
  expect(await readVisibleLines(page)).toEqual(['LeadAlphaEndBetaTail', 'ControlBookmark'])

  // Whole-pair deletion control: select from "ad" across both bookmarkStart(1) and bookmarkEnd to "Bet" (2 + 1 + 8 + 3 = 14 steps) and press Backspace
  await selectRangeOnLine(page, 'LeadAlphaEndBetaTail', 2, 14)
  await page.keyboard.press('Backspace')
  await page.waitForTimeout(300)

  expect(await readVisibleLines(page)).toEqual(['LeaTail', 'ControlBookmark'])
  const wholePairSaved = await saveAndReadDocumentXml(page)
  const wholePairIds = assertValidBookmarkPairing(wholePairSaved.docXml)
  expect(wholePairIds.startIds).not.toContain('1')
  expect(wholePairIds.endIds).not.toContain('1')
  expect(wholePairIds.startIds).toContain('2')
  expect(wholePairIds.endIds).toContain('2')
})

