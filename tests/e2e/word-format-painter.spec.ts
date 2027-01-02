import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

async function createFormatPainterTestDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  const bodyXml = `
    <w:p>
      <w:r>
        <w:rPr>
          <w:b/>
          <w:strike/>
          <w:highlight w:val="yellow"/>
          <w:color w:val="FF0000"/>
          <w:sz w:val="32"/>
          <w:szCs w:val="32"/>
        </w:rPr>
        <w:t>RichSourceText</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:t>PlainTargetText</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:rPr>
          <w:b/>
        </w:rPr>
        <w:t>BoldOnlySource</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:rPr>
          <w:strike/>
          <w:highlight w:val="cyan"/>
          <w:color w:val="0000FF"/>
        </w:rPr>
        <w:t>StyledClearTarget</w:t>
      </w:r>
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

async function installFormatPainterWordMock(page: Page, docxBytes: Uint8Array): Promise<void> {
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
          openFiles: [{ path: '/mock/format-painter.docx', grantId: 'word-grant' }],
          activeFile: '/mock/format-painter.docx',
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

async function selectEntireLine(page: Page, lineText: string): Promise<void> {
  const line = page.locator('.superdoc-page .superdoc-line', { hasText: lineText }).first()
  await line.waitFor({ state: 'visible', timeout: 15_000 })
  await line.click()
  await page.waitForTimeout(150)
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  await page.waitForTimeout(200)
}

async function clickFormatPainterButton(page: Page): Promise<void> {
  const directBtn = page.getByRole('button', { name: /Copy formatting|Format painter|格式刷/i }).first()
  if (await directBtn.isVisible().catch(() => false)) {
    await directBtn.click()
    await page.waitForTimeout(150)
    return
  }
  const overflowBtn = page.getByRole('button', { name: /Overflow items|更多/i }).first()
  await overflowBtn.waitFor({ state: 'visible', timeout: 15_000 })
  await overflowBtn.click()
  await page.waitForTimeout(150)
  const overflowPainterItem = page.locator('[role="menuitem"], button').filter({
    hasText: /Copy formatting|Format painter|格式刷/i,
  }).first()
  await overflowPainterItem.waitFor({ state: 'visible', timeout: 15_000 })
  await overflowPainterItem.click()
  await page.waitForTimeout(150)
}

async function readLineStyleInfo(page: Page, lineText: string) {
  return page.evaluate((targetText) => {
    const lines = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page .superdoc-line'))
    const line = lines.find((el) => (el.textContent ?? '').replace(/\u200B/g, '').includes(targetText))
    if (!line) return null
    const spans = Array.from(line.querySelectorAll<HTMLElement>('span, s, strong, mark'))
      .filter((el) => (el.textContent ?? '').replace(/\u200B/g, '').trim().length > 0)
    const styles = spans.map((el) => {
      const cs = window.getComputedStyle(el)
      return {
        tag: el.tagName.toLowerCase(),
        text: (el.textContent ?? '').replace(/\u200B/g, ''),
        fontWeight: cs.fontWeight,
        textDecorationLine: cs.textDecorationLine,
        color: cs.color,
        backgroundColor: cs.backgroundColor,
        fontSize: cs.fontSize,
      }
    })
    return {
      text: (line.textContent ?? '').replace(/\u200B/g, '').trim(),
      styles,
    }
  }, lineText)
}

test('format painter copies and clears strikethrough, highlight, and text color with OOXML roundtrip fidelity', async ({ page, browser }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createFormatPainterTestDocx()
  await installFormatPainterWordMock(page, docxBytes)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.locator('.superdoc-line', { hasText: 'RichSourceText' }).first().waitFor({ timeout: 30_000 })
  await page.locator('.superdoc-toolbar').waitFor({ state: 'visible', timeout: 30_000 })
  await page.waitForTimeout(500)

  // 1. Copy bold + strike + highlight + color + fontSize from RichSourceText onto PlainTargetText
  await selectEntireLine(page, 'RichSourceText')
  await clickFormatPainterButton(page)
  await selectEntireLine(page, 'PlainTargetText')
  await page.waitForTimeout(300)

  // 2. Copy bold-only from BoldOnlySource onto StyledClearTarget (which has strike + highlight + color)
  await selectEntireLine(page, 'BoldOnlySource')
  await clickFormatPainterButton(page)
  await selectEntireLine(page, 'StyledClearTarget')
  await page.waitForTimeout(300)

  // 3. Save document and inspect exported word/document.xml
  await page.keyboard.press('Control+s')
  await expect.poll(async () => {
    return page.evaluate(() => {
      return (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__.length
    })
  }, { timeout: 15_000 }).toBeGreaterThanOrEqual(1)

  const savedWrites = await page.evaluate(() => {
    return (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__
  })
  const savedBytes = Uint8Array.from(savedWrites[savedWrites.length - 1])
  const savedZip = await JSZip.loadAsync(savedBytes)
  const docXml = await savedZip.file('word/document.xml')?.async('string')
  expect(docXml).toBeDefined()

  const paragraphs = docXml!.match(/<w:p\b[\s\S]*?<\/w:p>/g) ?? []
  expect(paragraphs.length).toBe(4)

  const plainTargetPara = paragraphs[1] ?? ''
  expect(plainTargetPara.replace(/<[^>]+>/g, '')).toBe('PlainTargetText')
  expect(plainTargetPara).toMatch(/<w:b(?:\s*\/|\s+w:val="(?:1|true)")/)
  expect(plainTargetPara).toMatch(/<w:strike(?:\s*\/|\s+w:val="(?:1|true)")/)
  expect(plainTargetPara).toMatch(/<w:highlight\b[^>]*w:val="yellow"/i)
  expect(plainTargetPara).toMatch(/<w:color\b[^>]*w:val="FF0000"/i)
  expect(plainTargetPara).toMatch(/<w:sz\b[^>]*w:val="32"/)

  const styledClearTargetPara = paragraphs[3] ?? ''
  expect(styledClearTargetPara.replace(/<[^>]+>/g, '')).toBe('StyledClearTarget')
  expect(styledClearTargetPara).toMatch(/<w:b(?:\s*\/|\s+w:val="(?:1|true)")/)
  expect(styledClearTargetPara).not.toMatch(/<w:strike\b/)
  expect(styledClearTargetPara).not.toMatch(/<w:highlight\b/)
  expect(styledClearTargetPara).not.toMatch(/<w:color\b/)

  // 4. Reopen the saved DOCX in a fresh browser context to verify visual persistence
  const freshContext = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  try {
    const freshPage = await freshContext.newPage()
    await installFormatPainterWordMock(freshPage, savedBytes)
    await freshPage.goto('/')
    await freshPage.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
    await freshPage.locator('.superdoc-line', { hasText: 'PlainTargetText' }).first().waitFor({ timeout: 30_000 })
    await freshPage.waitForTimeout(500)

    const plainTargetInfo = await readLineStyleInfo(freshPage, 'PlainTargetText')
    expect(plainTargetInfo).not.toBeNull()
    expect(plainTargetInfo!.styles.some((s) => s.textDecorationLine.includes('line-through'))).toBe(true)
    expect(plainTargetInfo!.styles.some((s) => s.backgroundColor !== 'rgba(0, 0, 0, 0)' && s.backgroundColor !== 'transparent')).toBe(true)
    expect(plainTargetInfo!.styles.some((s) => s.color === 'rgb(255, 0, 0)')).toBe(true)

    const clearTargetInfo = await readLineStyleInfo(freshPage, 'StyledClearTarget')
    expect(clearTargetInfo).not.toBeNull()
    expect(clearTargetInfo!.styles.some((s) => s.textDecorationLine.includes('line-through'))).toBe(false)
    expect(clearTargetInfo!.styles.some((s) => s.backgroundColor !== 'rgba(0, 0, 0, 0)' && s.backgroundColor !== 'transparent')).toBe(false)
    expect(clearTargetInfo!.styles.some((s) => s.color === 'rgb(0, 0, 255)')).toBe(false)

    if (process.env.WAE_FORMAT_PAINTER_SCREENSHOT_PATH) {
      await freshPage.locator('.superdoc-page').first().screenshot({
        path: process.env.WAE_FORMAT_PAINTER_SCREENSHOT_PATH,
      })
    }
  } finally {
    await freshContext.close()
  }
})
