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

async function readCaretRect(page: Page): Promise<{ left: number; top: number } | null> {
  return page.evaluate(() => {
    const caret = document.querySelector<HTMLElement>('.presentation-editor__selection-caret')
    if (!caret) return null
    const rect = caret.getBoundingClientRect()
    if (rect.height <= 0) return null
    return { left: rect.left, top: rect.top }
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
  const targetBox = await targetLine.boundingBox()
  expect(targetBox).not.toBeNull()
  await targetLine.click()
  await page.locator('.presentation-editor__selection-caret').first().waitFor({ state: 'visible', timeout: 10_000 })
  await page.keyboard.press('Home')
  // Wait for ProseMirror selection & presentation caret to sync to the start of the first line.
  await expect
    .poll(
      async () => {
        const rect = await readCaretRect(page)
        return rect !== null && rect.left <= targetBox!.x + 8
      },
      { timeout: 10_000 },
    )
    .toBe(true)

  // Step ArrowRight one character at a time and wait for the presentation caret to advance each step.
  // Under heavy CI load, rapid native ArrowRight keypresses can outpace Chromium's async selectionchange
  // before ProseMirror reads the updated DOM selection, causing Delete to run from stale offset 0.
  let prevCaretLeft = (await readCaretRect(page))!.left
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press('ArrowRight')
    await expect
      .poll(
        async () => {
          const rect = await readCaretRect(page)
          return rect !== null && rect.left > prevCaretLeft + 0.5
        },
        { timeout: 10_000 },
      )
      .toBe(true)
    prevCaretLeft = (await readCaretRect(page))!.left
  }
  // Delete "n", "d" (inside bookmark), cross bookmarkEnd, then delete "B", "e", "t" (after bookmarkEnd)
  for (let i = 0; i < 5; i += 1) {
    await page.keyboard.press('Delete')
    await page.waitForTimeout(80)
  }

  await expect
    .poll(() => readVisibleLines(page), { timeout: 10_000 })
    .toEqual([
      'AlphaEaTail',
      'SiblingControlParagraph',
      'TailMark',
      'MergeTarget',
    ])

  await page.keyboard.press('Control+s')
  await expect
    .poll(
      async () =>
        page.evaluate(() => (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__.length),
      { timeout: 15_000 },
    )
    .toBeGreaterThanOrEqual(1)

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
  const tailBox = await tailLine.boundingBox()
  expect(tailBox).not.toBeNull()
  await tailLine.click()
  await expect
    .poll(
      async () => {
        const rect = await readCaretRect(page)
        return rect !== null && rect.top >= tailBox!.y - 8 && rect.top <= tailBox!.y + tailBox!.height + 8
      },
      { timeout: 10_000 },
    )
    .toBe(true)
  await page.keyboard.press('End')
  await page.keyboard.press('Delete')

  await expect
    .poll(() => readVisibleLines(page), { timeout: 10_000 })
    .toEqual([
      'AlphaEaTail',
      'SiblingControlParagraph',
      'TailMarkMergeTarget',
    ])
})
