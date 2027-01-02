import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

async function buildDocxFromBody(bodyXml: string): Promise<Uint8Array> {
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

async function createSingleSectionLineNumberDocx(): Promise<Uint8Array> {
  const bodyXml = `
    <w:p><w:r><w:t>Clause One: First numbered body line for contract review.</w:t></w:r></w:p>
    <w:p>
      <w:pPr><w:suppressLineNumbers/></w:pPr>
      <w:r><w:rPr><w:b/></w:rPr><w:t>Suppressed Heading: Must not display a line number.</w:t></w:r>
    </w:p>
    <w:p><w:r><w:t>Clause Two: Second numbered body line immediately after suppression.</w:t></w:r></w:p>
    <w:p><w:r><w:t>Clause Three: Third numbered body line for baseline alignment.</w:t></w:r></w:p>
    <w:p><w:r><w:t>Clause Four: Fourth numbered body line for clipboard isolation.</w:t></w:r></w:p>
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
      <w:lnNumType w:countBy="1" w:start="1" w:distance="360" w:restart="newPage"/>
    </w:sectPr>
  `
  return buildDocxFromBody(bodyXml)
}

async function createMultiSectionLineNumberDocx(): Promise<Uint8Array> {
  // Section 0 (Pages 1-2): restart="newPage", countBy=1, start=1
  const s0Page1 = [1, 2, 3].map((i) =>
    `<w:p><w:r><w:t>S0-P1 line ${i}</w:t></w:r>${i === 3 ? '<w:r><w:br w:type="page"/></w:r>' : ''}</w:p>`,
  ).join('')
  const s0Page2 = [1, 2, 3, 4].map((i) => `<w:p><w:r><w:t>S0-P2 line ${i}</w:t></w:r></w:p>`).join('')
  const s0SectEnd = `
    <w:p>
      <w:pPr>
        <w:suppressLineNumbers/>
        <w:sectPr>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
          <w:lnNumType w:countBy="1" w:start="1" w:distance="360" w:restart="newPage"/>
        </w:sectPr>
      </w:pPr>
    </w:p>
  `

  // Section 1 (Pages 3-4): restart="continuous", countBy=1
  const s1Page1 = [1, 2].map((i) =>
    `<w:p><w:r><w:t>S1-P1 continuous line ${i}</w:t></w:r>${i === 2 ? '<w:r><w:br w:type="page"/></w:r>' : ''}</w:p>`,
  ).join('')
  const s1Page2 = [1, 2].map((i) => `<w:p><w:r><w:t>S1-P2 continuous line ${i}</w:t></w:r></w:p>`).join('')
  const s1SectEnd = `
    <w:p>
      <w:pPr>
        <w:suppressLineNumbers/>
        <w:sectPr>
          <w:type w:val="nextPage"/>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
          <w:lnNumType w:countBy="1" w:start="1" w:distance="360" w:restart="continuous"/>
        </w:sectPr>
      </w:pPr>
    </w:p>
  `

  // Section 2 (Pages 5-6): restart="newSection", countBy=5, start=1
  const s2Page1 = Array.from({ length: 7 }, (_, i) =>
    `<w:p><w:r><w:t>S2-P1 countBy5 line ${i + 1}</w:t></w:r>${i === 6 ? '<w:r><w:br w:type="page"/></w:r>' : ''}</w:p>`,
  ).join('')
  const s2Page2 = Array.from({ length: 8 }, (_, i) => `<w:p><w:r><w:t>S2-P2 countBy5 line ${i + 1}</w:t></w:r></w:p>`).join('')
  const s2SectEnd = `
    <w:p>
      <w:pPr>
        <w:suppressLineNumbers/>
        <w:sectPr>
          <w:type w:val="nextPage"/>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
          <w:lnNumType w:countBy="5" w:start="1" w:distance="360" w:restart="newSection"/>
        </w:sectPr>
      </w:pPr>
    </w:p>
  `

  // Section 3 (Page 7): line numbering disabled
  const s3Page = [1, 2].map((i) => `<w:p><w:r><w:t>S3 unnumbered line ${i}</w:t></w:r></w:p>`).join('')
  const s3SectEnd = `
    <w:sectPr>
      <w:type w:val="nextPage"/>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
    </w:sectPr>
  `

  return buildDocxFromBody(
    s0Page1 + s0Page2 + s0SectEnd
    + s1Page1 + s1Page2 + s1SectEnd
    + s2Page1 + s2Page2 + s2SectEnd
    + s3Page + s3SectEnd,
  )
}

async function createMultiColumnLineNumberDocx(): Promise<Uint8Array> {
  const col1 = Array.from({ length: 4 }, (_, i) =>
    `<w:p><w:r><w:t>Col1 line ${i + 1}</w:t></w:r>${i === 3 ? '<w:r><w:br w:type="column"/></w:r>' : ''}</w:p>`,
  ).join('')
  const col2 = Array.from({ length: 4 }, (_, i) => `<w:p><w:r><w:t>Col2 line ${i + 1}</w:t></w:r></w:p>`).join('')
  const bodyXml = `
    ${col1}
    ${col2}
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
      <w:cols w:num="2" w:space="720"/>
      <w:lnNumType w:countBy="1" w:start="1" w:distance="360" w:restart="newPage"/>
    </w:sectPr>
  `
  return buildDocxFromBody(bodyXml)
}

async function installWordDocxMock(page: Page, filePath: string, docxBytes: Uint8Array): Promise<void> {
  const bytes = Array.from(docxBytes)
  await page.addInitScript(({ rawBytes, path }: { rawBytes: number[]; path: string }) => {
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
          openFiles: [{ path, grantId: 'word-grant' }],
          activeFile: path,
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
  }, { rawBytes: bytes, path: filePath })
}

async function scrollThroughAllPages(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const scroller =
      document.querySelector<HTMLElement>('.superdoc-pages-scroll, .superdoc-scroll-container, [data-superdoc-scroll]')
      ?? document.querySelector<HTMLElement>('.superdoc-page')?.parentElement?.parentElement
    if (scroller) {
      for (let y = 0; y <= scroller.scrollHeight; y += 600) {
        scroller.scrollTop = y
        await new Promise((r) => setTimeout(r, 120))
      }
      scroller.scrollTop = 0
    }
  })
  await page.waitForTimeout(400)
}

function countPdfPages(pdfBuffer: Buffer): number {
  const matches = pdfBuffer.toString('latin1').match(/\/Type\s*\/Page\b/g)
  return matches ? matches.length : 0
}

test('single-section line numbering with w:suppressLineNumbers, distance offset, non-interactive overlay, and clean copy', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const docxBytes = await createSingleSectionLineNumberDocx()
  await installWordDocxMock(page, '/mock/line-numbering-single.docx', docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(600)

  const inspection = await page.evaluate(() => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')
    if (!pageEl) return null
    const overlay = pageEl.querySelector<HTMLElement>('[data-superdoc-line-numbers="true"]')
    const numberEls = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line-number'))
    const bodyLines = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line')).map((el) => ({
      text: (el.textContent ?? '').trim(),
      rect: el.getBoundingClientRect(),
    }))
    const overlayStyle = overlay ? window.getComputedStyle(overlay) : null
    return {
      overlayPointerEvents: overlayStyle?.pointerEvents ?? null,
      overlayUserSelect: overlayStyle?.userSelect ?? null,
      numbers: numberEls.map((el) => ({
        text: (el.textContent ?? '').trim(),
        rect: el.getBoundingClientRect(),
        pointerEvents: window.getComputedStyle(el).pointerEvents,
        userSelect: window.getComputedStyle(el).userSelect,
      })),
      bodyLines,
    }
  })

  expect(inspection).not.toBeNull()
  expect(inspection!.overlayPointerEvents).toBe('none')
  expect(inspection!.overlayUserSelect).toBe('none')
  expect(inspection!.numbers.map((n) => n.text)).toEqual(['1', '2', '3', '4'])

  // Verify suppressed heading has no line number aligned to it, while numbered lines align vertically
  const numberedBodyLines = inspection!.bodyLines.filter((l) => !l.text.includes('Suppressed Heading'))
  expect(numberedBodyLines.length).toBe(4)
  for (let i = 0; i < 4; i += 1) {
    const numRect = inspection!.numbers[i].rect
    const bodyRect = numberedBodyLines[i].rect
    expect(Math.abs(numRect.top - bodyRect.top)).toBeLessThanOrEqual(2)
    // Line number box right edge is placed to the left of body text by distance (360 twips ~= 24px scaled)
    expect(numRect.right).toBeLessThan(bodyRect.left)
  }

  // Verify DOM text selection over body does not capture line numbers
  const selectedText = await page.evaluate(() => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')
    if (!pageEl) return ''
    const range = document.createRange()
    range.selectNodeContents(pageEl)
    const sel = window.getSelection()
    sel?.removeAllRanges()
    sel?.addRange(range)
    const text = sel?.toString() ?? ''
    sel?.removeAllRanges()
    return text
  })
  expect(selectedText).toContain('Clause One')
  expect(selectedText).toContain('Clause Four')
  expect(selectedText).not.toMatch(/^\s*1\s*2\s*3\s*4/m)
})

test('multi-section line numbering supports newPage, continuous, newSection with countBy=5, and disabled section', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const docxBytes = await createMultiSectionLineNumberDocx()
  await installWordDocxMock(page, '/mock/line-numbering-multi-section.docx', docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(600)
  await scrollThroughAllPages(page)

  const pageNumbersData = await page.evaluate(() => {
    const pages = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page'))
    return pages.map((pageEl, idx) => ({
      index: idx,
      numbers: Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line-number')).map((el) => (el.textContent ?? '').trim()),
      bodyText: Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line'))
        .map((el) => (el.textContent ?? '').trim())
        .filter(Boolean),
    }))
  })

  expect(pageNumbersData.length).toBeGreaterThanOrEqual(7)

  const findPage = (needle: string) => pageNumbersData.find((p) => p.bodyText.some((t) => t.includes(needle)))
  const s0p1 = findPage('S0-P1 line 1')
  const s0p2 = findPage('S0-P2 line 1')
  const s1p1 = findPage('S1-P1 continuous line 1')
  const s1p2 = findPage('S1-P2 continuous line 1')
  const s2p1 = findPage('S2-P1 countBy5 line 1')
  const s2p2 = findPage('S2-P2 countBy5 line 1')
  const s3 = findPage('S3 unnumbered line 1')

  expect(s0p1?.numbers).toEqual(['1', '2', '3'])
  // restart="newPage": resets to 1 on page 2
  expect(s0p2?.numbers).toEqual(['1', '2', '3', '4'])
  // restart="continuous": continues from 4 -> 5, 6 on S1-P1, then 7, 8 on S1-P2
  expect(s1p1?.numbers).toEqual(['5', '6'])
  expect(s1p2?.numbers).toEqual(['7', '8'])
  // restart="newSection" + countBy=5: 7 lines on S2-P1 -> displays ['5']; 8 lines on S2-P2 (lines 8..15) -> displays ['10', '15']
  expect(s2p1?.numbers).toEqual(['5'])
  expect(s2p2?.numbers).toEqual(['10', '15'])
  // Section 3 has no w:lnNumType -> clean margin
  expect(s3?.numbers).toEqual([])
})

test('multi-column line numbering places numbers beside each column without overlapping adjacent column text', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const docxBytes = await createMultiColumnLineNumberDocx()
  await installWordDocxMock(page, '/mock/line-numbering-multi-column.docx', docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(600)

  const layoutInfo = await page.evaluate(() => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')
    if (!pageEl) return null
    const numbers = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line-number')).map((el) => ({
      text: (el.textContent ?? '').trim(),
      rect: el.getBoundingClientRect(),
    }))
    const col1Lines = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line'))
      .filter((el) => (el.textContent ?? '').includes('Col1'))
      .map((el) => el.getBoundingClientRect())
    const col2Lines = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line'))
      .filter((el) => (el.textContent ?? '').includes('Col2'))
      .map((el) => el.getBoundingClientRect())
    return { numbers, col1Lines, col2Lines }
  })

  expect(layoutInfo).not.toBeNull()
  expect(layoutInfo!.col1Lines.length).toBe(4)
  expect(layoutInfo!.col2Lines.length).toBe(4)
  expect(layoutInfo!.numbers.map((n) => n.text)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8'])

  const col1MaxRight = Math.max(...layoutInfo!.col1Lines.map((r) => r.right))
  const col2MinLeft = Math.min(...layoutInfo!.col2Lines.map((r) => r.left))
  // Column 2 line numbers (5..8) sit in the inter-column gutter, strictly between col1 right and col2 left
  for (const num of layoutInfo!.numbers.slice(4)) {
    expect(num.rect.left).toBeGreaterThanOrEqual(col1MaxRight - 1)
    expect(num.rect.right).toBeLessThanOrEqual(col2MinLeft)
  }
})

test('line numbering preserves XML on edit+save round-trip and matches page count in print PDF export', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createSingleSectionLineNumberDocx()
  await installWordDocxMock(page, '/mock/line-numbering-roundtrip.docx', docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(600)

  const editorPageCount = await page.locator('.superdoc-page').count()
  expect(editorPageCount).toBe(1)

  // Verify print visibility and PDF page count
  await page.emulateMedia({ media: 'print' })
  const printVisibleNumbers = await page.evaluate(() => {
    return Array.from(document.querySelectorAll<HTMLElement>('.superdoc-line-number'))
      .filter((el) => window.getComputedStyle(el).visibility === 'visible')
      .map((el) => (el.textContent ?? '').trim())
  })
  expect(printVisibleNumbers).toEqual(['1', '2', '3', '4'])
  const pdfBuffer = await page.pdf({ preferCSSPageSize: true, printBackground: true })
  expect(countPdfPages(pdfBuffer)).toBe(editorPageCount)
  await page.emulateMedia({ media: 'screen' })

  // Click into first body paragraph, edit text, and trigger Ctrl+S save
  const firstLine = page.locator('.superdoc-page .superdoc-line').first()
  await firstLine.click()
  await page.keyboard.type(' EDITED')
  await page.waitForTimeout(300)
  await page.keyboard.press('Control+s')

  await page.waitForFunction(() => {
    const writes = (window as unknown as { __WAE_SAVED_WRITES__?: number[][] }).__WAE_SAVED_WRITES__
    return Array.isArray(writes) && writes.length > 0
  }, { timeout: 20_000 })

  const savedBytesArray = await page.evaluate(() => {
    const writes = (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__
    return writes[writes.length - 1]
  })
  const savedBytes = Uint8Array.from(savedBytesArray)
  const savedZip = await JSZip.loadAsync(savedBytes)
  const savedDocXml = await savedZip.file('word/document.xml')?.async('string')
  expect(savedDocXml).toBeTruthy()
  expect(savedDocXml).toContain('EDITED')
  expect(savedDocXml).toContain('w:lnNumType')
  expect(savedDocXml).toContain('w:countBy="1"')
  expect(savedDocXml).toContain('w:distance="360"')
  expect(savedDocXml).toContain('w:restart="newPage"')
  expect(savedDocXml).toContain('w:suppressLineNumbers')

  // Re-open the saved DOCX in a fresh page context and verify line numbers still render
  const reopenedPage = await page.context().newPage()
  try {
    await installWordDocxMock(reopenedPage, '/mock/line-numbering-reopened.docx', savedBytes)
    await reopenedPage.setViewportSize({ width: 1366, height: 900 })
    await reopenedPage.goto('/')
    await reopenedPage.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
    await reopenedPage.waitForTimeout(600)

    const reopenedNumbers = await reopenedPage.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page .superdoc-line-number'))
        .map((el) => (el.textContent ?? '').trim()),
    )
    expect(reopenedNumbers).toEqual(['1', '2', '3', '4'])
  } finally {
    await reopenedPage.close()
  }
})
