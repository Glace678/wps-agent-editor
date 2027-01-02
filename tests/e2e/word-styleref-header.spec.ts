import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

interface StyleRefDocxOptions {
  instruction: string
  cachedText?: string
  includeSeparate?: boolean
  chapters?: [string, string, string]
}

async function createStyleRefThreeChapterDocx(options: StyleRefDocxOptions): Promise<Uint8Array> {
  const zip = new JSZip()
  const chapters = options.chapters ?? ['第一章 绪论', '第二章 系统设计', '第三章 实验评估']
  const includeSeparate = options.includeSeparate ?? true
  const cachedRun = options.cachedText
    ? `<w:r><w:t>${options.cachedText}</w:t></w:r>`
    : ''
  const separateRun = includeSeparate
    ? '<w:r><w:fldChar w:fldCharType="separate"/></w:r>'
    : ''

  const headerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
  <w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
    <w:p>
      <w:r><w:t xml:space="preserve">HDR_CHAPTER:</w:t></w:r>
      <w:r><w:fldChar w:fldCharType="begin"/></w:r>
      <w:r><w:instrText xml:space="preserve"> ${options.instruction} </w:instrText></w:r>
      ${separateRun}
      ${cachedRun}
      <w:r><w:fldChar w:fldCharType="end"/></w:r>
    </w:p>
  </w:hdr>`

  const bodyXml = `
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>${chapters[0]}</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Body text on page 1 for chapter 1.</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:br w:type="page"/></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>${chapters[1]}</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Body text on page 2 for chapter 2.</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:br w:type="page"/></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>${chapters[2]}</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Body text on page 3 for chapter 3.</w:t></w:r>
    </w:p>
    <w:sectPr>
      <w:headerReference w:type="default" r:id="rIdHeader1"/>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>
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
      <Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>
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
      <Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
      <Relationship Id="rIdHeader1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>
    </Relationships>`,
  )

  zip.file(
    'word/styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="24"/></w:rPr>
      </w:style>
      <w:style w:type="paragraph" w:styleId="Heading1">
        <w:name w:val="heading 1"/>
        <w:basedOn w:val="Normal"/>
        <w:pPr><w:outlineLvl w:val="0"/></w:pPr>
        <w:rPr><w:b/><w:sz w:val="32"/></w:rPr>
      </w:style>
    </w:styles>`,
  )

  zip.file('word/header1.xml', headerXml)

  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document
      xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
      xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
      <w:body>${bodyXml}</w:body>
    </w:document>`,
  )

  return zip.generateAsync({ type: 'uint8array' })
}

async function installStyleRefWordMock(page: Page, docxBytes: Uint8Array, mockPath = '/mock/styleref-3ch.docx'): Promise<void> {
  const bytes = Array.from(docxBytes)
  await page.addInitScript(({ rawBytes, filePath }) => {
    const savedWrites: number[][] = []
    Object.assign(window, { __savedDocxWrites: savedWrites })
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
          openFiles: [{ path: filePath, grantId: 'word-grant' }],
          activeFile: filePath,
        }
      }
      if (command === 'files_session_save') return null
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
  }, { rawBytes: bytes, filePath: mockPath })
}

async function readPageHeaders(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const pages = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page'))
    return pages.map((pageEl) => {
      const headerEl = pageEl.querySelector<HTMLElement>('.superdoc-page-header')
      return (headerEl?.textContent ?? '').replace(/\s+/g, ' ').trim()
    })
  })
}

test('STYLEREF "Heading 1" evaluates dynamically per page, matches print preview, and preserves field instruction on round-trip', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createStyleRefThreeChapterDocx({
    instruction: 'STYLEREF "Heading 1" \\* MERGEFORMAT',
    cachedText: '第一章 绪论',
  })
  await installStyleRefWordMock(page, docxBytes, '/mock/styleref-heading1.docx')
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').nth(2).waitFor({ timeout: 30_000 })
  await page.waitForTimeout(800)

  const screenHeaders = await readPageHeaders(page)
  expect(screenHeaders).toHaveLength(3)
  expect(screenHeaders[0]).toContain('HDR_CHAPTER:第一章 绪论')
  expect(screenHeaders[1]).toContain('HDR_CHAPTER:第二章 系统设计')
  expect(screenHeaders[2]).toContain('HDR_CHAPTER:第三章 实验评估')

  // Verify print media emulation produces identical per-page headers
  await page.emulateMedia({ media: 'print' })
  await page.waitForTimeout(500)
  const printHeaders = await readPageHeaders(page)
  expect(printHeaders).toEqual(screenHeaders)
  await page.emulateMedia({ media: 'screen' })
  await page.waitForTimeout(300)

  // Verify live editing a Heading 1 updates that page's STYLEREF header dynamically
  const firstHeadingLine = page.locator('.superdoc-page').first().locator('.superdoc-line').filter({ hasText: '第一章 绪论' }).first()
  await firstHeadingLine.click()
  await page.keyboard.press('End')
  await page.keyboard.type('修订')
  await expect.poll(async () => (await readPageHeaders(page))[0], { timeout: 10_000 }).toContain('HDR_CHAPTER:第一章 绪论修订')

  // Save after edit and verify header1.xml preserves STYLEREF instruction
  await page.keyboard.press('Control+s')

  await page.waitForFunction(
    () => Array.isArray((window as unknown as { __savedDocxWrites?: unknown[] }).__savedDocxWrites)
      && ((window as unknown as { __savedDocxWrites?: unknown[] }).__savedDocxWrites?.length ?? 0) > 0,
    undefined,
    { timeout: 20_000 },
  )

  const savedBytes = await page.evaluate(() => {
    const writes = (window as unknown as { __savedDocxWrites?: number[][] }).__savedDocxWrites ?? []
    return writes[writes.length - 1] ?? null
  })
  expect(savedBytes).not.toBeNull()
  const savedZip = await JSZip.loadAsync(Uint8Array.from(savedBytes!))
  const savedHeaderXml = await savedZip.file('word/header1.xml')?.async('string')
  expect(savedHeaderXml).toBeTruthy()
  expect(savedHeaderXml).toContain('w:fldChar')
  expect(savedHeaderXml).toContain('w:instrText')
  expect(savedHeaderXml).toContain('STYLEREF')
  expect(savedHeaderXml).toContain('Heading 1')
})

test('STYLEREF evaluates dynamically without cached text and with localized Chinese "标题 1" target', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createStyleRefThreeChapterDocx({
    instruction: 'STYLEREF "标题 1"',
    cachedText: '',
    includeSeparate: false,
    chapters: ['第一章 引言', '第二章 架构设计', '第三章 总结展望'],
  })
  await installStyleRefWordMock(page, docxBytes, '/mock/styleref-zh-uncached.docx')
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').nth(2).waitFor({ timeout: 30_000 })
  await page.waitForTimeout(800)

  const headers = await readPageHeaders(page)
  expect(headers).toHaveLength(3)
  expect(headers[0]).toContain('HDR_CHAPTER:第一章 引言')
  expect(headers[1]).toContain('HDR_CHAPTER:第二章 架构设计')
  expect(headers[2]).toContain('HDR_CHAPTER:第三章 总结展望')
})
