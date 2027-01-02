import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

interface StyleRefDocxOptions {
  headerInstruction: string
  headerPrefix?: string
  cachedHeaderText?: string
  pages: Array<{
    heading?: string
    body: string
  }>
}

async function createStyleRefDocx(options: StyleRefDocxOptions): Promise<Uint8Array> {
  const zip = new JSZip()
  const prefixRun = options.headerPrefix
    ? `<w:r><w:t xml:space="preserve">${options.headerPrefix}</w:t></w:r>`
    : ''
  const cachedRun = options.cachedHeaderText
    ? `<w:r><w:t>${options.cachedHeaderText}</w:t></w:r>`
    : ''

  const headerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:p>
        <w:pPr><w:pStyle w:val="Header"/></w:pPr>
        ${prefixRun}
        <w:r><w:fldChar w:fldCharType="begin"/></w:r>
        <w:r><w:instrText xml:space="preserve"> ${options.headerInstruction} </w:instrText></w:r>
        <w:r><w:fldChar w:fldCharType="separate"/></w:r>
        ${cachedRun}
        <w:r><w:fldChar w:fldCharType="end"/></w:r>
      </w:p>
    </w:hdr>`

  const bodyParts: string[] = []
  options.pages.forEach((p, idx) => {
    if (idx > 0) {
      bodyParts.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>')
    }
    if (p.heading) {
      bodyParts.push(`
        <w:p>
          <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
          <w:r><w:t>${p.heading}</w:t></w:r>
        </w:p>
      `)
    }
    bodyParts.push(`
      <w:p>
        <w:r><w:t>${p.body}</w:t></w:r>
      </w:p>
    `)
  })

  const bodyXml = `
    ${bodyParts.join('\n')}
    <w:sectPr>
      <w:headerReference w:type="default" r:id="rId2"/>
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
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>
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
      <w:style w:type="paragraph" w:styleId="Header">
        <w:name w:val="header"/>
        <w:basedOn w:val="Normal"/>
        <w:rPr><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr>
      </w:style>
      <w:style w:type="paragraph" w:styleId="Heading1">
        <w:name w:val="heading 1"/>
        <w:basedOn w:val="Normal"/>
        <w:pPr><w:outlineLvl w:val="0"/></w:pPr>
        <w:rPr><w:b/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr>
      </w:style>
    </w:styles>`,
  )
  zip.folder('word')?.file('header1.xml', headerXml)
  zip.folder('word')?.file(
    'document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
      <w:body>${bodyXml}</w:body>
    </w:document>`,
  )

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

async function installWordMock(page: Page, docxBytes: Uint8Array, mockPath: string): Promise<void> {
  const bytes = Array.from(docxBytes)
  await page.addInitScript(({ rawBytes, filePath }: { rawBytes: number[]; filePath: string }) => {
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

async function readPageHeaders(page: Page): Promise<Array<{ pageNumber: string; headerText: string }>> {
  return page.evaluate(() => {
    const pages = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page'))
    return pages.map((pageEl) => {
      const headerEl = pageEl.querySelector<HTMLElement>('[data-sd-headerfooter-kind="header"], .superdoc-page-header')
      return {
        pageNumber: pageEl.dataset.pageNumber ?? '',
        headerText: (headerEl?.textContent ?? '').replace(/\s+/g, ' ').trim(),
      }
    })
  })
}

test.describe('Word STYLEREF dynamic header evaluation', () => {
  test('evaluates { STYLEREF "Heading 1" } per page in screen and print modes, updates on heading edit, and preserves field instruction on save', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(90_000))
    const docxBytes = await createStyleRefDocx({
      headerInstruction: 'STYLEREF "Heading 1"',
      headerPrefix: 'HDR_CHAPTER:',
      cachedHeaderText: '第一章 绪论',
      pages: [
        { heading: '第一章 绪论', body: '这是第一章的正文内容。' },
        { heading: '第二章 方法与设计', body: '这是第二章的正文内容。' },
        { heading: '第三章 实验与结论', body: '这是第三章的正文内容。' },
      ],
    })

    await installWordMock(page, docxBytes, '/mock/styleref-3-chapters.docx')
    await page.setViewportSize({ width: 1366, height: 900 })
    await page.goto('/')

    const layout = page.locator('.word-document-layout')
    await expect(layout).toBeVisible({ timeout: 30_000 })
    await expect(layout).toHaveAttribute('data-word-page-count', '3', { timeout: 30_000 })
    await expect(page.locator('.superdoc-page')).toHaveCount(3, { timeout: 30_000 })

    // 1. Screen mode: each page header shows its own chapter heading
    await expect.poll(async () => {
      const headers = await readPageHeaders(page)
      return headers.map((h) => h.headerText)
    }, { timeout: 15_000 }).toEqual([
      'HDR_CHAPTER:第一章 绪论',
      'HDR_CHAPTER:第二章 方法与设计',
      'HDR_CHAPTER:第三章 实验与结论',
    ])

    if (process.env.WAE_STYLEREF_SCREENSHOT_PATH) {
      await page.screenshot({ path: process.env.WAE_STYLEREF_SCREENSHOT_PATH })
    }

    // 2. Print mode: all 3 pages mount and match screen headers identically
    await page.emulateMedia({ media: 'print' })
    await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')))
    await expect(page.locator('.superdoc-page')).toHaveCount(3, { timeout: 10_000 })

    const printHeaders = await readPageHeaders(page)
    expect(printHeaders.map((h) => h.headerText)).toEqual([
      'HDR_CHAPTER:第一章 绪论',
      'HDR_CHAPTER:第二章 方法与设计',
      'HDR_CHAPTER:第三章 实验与结论',
    ])

    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
    await page.emulateMedia({ media: 'screen' })

    // 3. Edit Page 1 Heading 1 and verify header updates dynamically
    const page1Heading = page.locator('.superdoc-page').first().locator('.superdoc-line', { hasText: '第一章 绪论' }).first()
    await page1Heading.click()
    await page.waitForTimeout(200)
    await page.keyboard.type('修订版')
    await expect.poll(async () => {
      const headers = await readPageHeaders(page)
      return headers[0]?.headerText ?? ''
    }, { timeout: 15_000 }).toContain('修订版')

    // 4. Save (Ctrl+S) and verify STYLEREF field instruction is preserved in word/header1.xml
    await page.keyboard.press('Control+s')
    await expect.poll(async () => {
      return page.evaluate(() => (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__.length)
    }, { timeout: 15_000 }).toBeGreaterThanOrEqual(1)

    const savedWrites = await page.evaluate(
      () => (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__,
    )
    const savedZip = await JSZip.loadAsync(Uint8Array.from(savedWrites[savedWrites.length - 1]))
    const savedHeaderXml = await savedZip.file('word/header1.xml')?.async('string')
    expect(savedHeaderXml).toBeTruthy()
    expect(savedHeaderXml).toContain('w:fldChar')
    expect(savedHeaderXml).toContain('w:instrText')
    expect(savedHeaderXml).toMatch(/STYLEREF (?:"|&quot;)Heading 1(?:"|&quot;)/)
  })

  test('evaluates uncached { STYLEREF "标题 1" } and backtracks to preceding page heading when current page has no heading', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(90_000))
    const docxBytes = await createStyleRefDocx({
      headerInstruction: 'STYLEREF "标题 1"',
      headerPrefix: 'ZH:',
      cachedHeaderText: '',
      pages: [
        { heading: '第一章 综述', body: '第一页正文。' },
        { body: '第二页无标题，应回溯第一章综述。' },
        { heading: '第二章 总结', body: '第三页正文。' },
      ],
    })

    await installWordMock(page, docxBytes, '/mock/styleref-zh-uncached.docx')
    await page.setViewportSize({ width: 1366, height: 900 })
    await page.goto('/')

    const layout = page.locator('.word-document-layout')
    await expect(layout).toBeVisible({ timeout: 30_000 })
    await expect(layout).toHaveAttribute('data-word-page-count', '3', { timeout: 30_000 })
    await expect(page.locator('.superdoc-page')).toHaveCount(3, { timeout: 30_000 })

    await expect.poll(async () => {
      const headers = await readPageHeaders(page)
      return headers.map((h) => h.headerText)
    }, { timeout: 15_000 }).toEqual([
      'ZH:第一章 综述',
      'ZH:第一章 综述',
      'ZH:第二章 总结',
    ])
  })
})
