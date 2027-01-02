import fs from 'node:fs'
import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { selfValidateMockPayloads, validateMockResponses } from './support/mock-payloads'
import { e2eTestTimeout } from './support/timeouts'

async function buildDocxFromBodyXml(bodyXml: string): Promise<Uint8Array> {
  const zip = new JSZip()
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
    </Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
    </Relationships>`)
  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>${bodyXml}</w:body>
    </w:document>`)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
      </w:style>
    </w:styles>`)
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

async function createDoubleAllPagesBorderDocx(): Promise<Uint8Array> {
  return buildDocxFromBodyXml(`
    <w:p>
      <w:r><w:t>Framed Certificate Cover Page 1</w:t></w:r>
      <w:r><w:br w:type="page"/></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Framed Document Body Page 2</w:t></w:r>
    </w:p>
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
      <w:pgBorders w:offsetFrom="page" w:display="allPages" w:zOrder="front">
        <w:top w:val="double" w:sz="24" w:space="24" w:color="1D4ED8"/>
        <w:right w:val="double" w:sz="24" w:space="24" w:color="1D4ED8"/>
        <w:bottom w:val="double" w:sz="24" w:space="24" w:color="1D4ED8"/>
        <w:left w:val="double" w:sz="24" w:space="24" w:color="1D4ED8"/>
      </w:pgBorders>
    </w:sectPr>
  `)
}

async function createMultiSectionDisplayModesDocx(): Promise<Uint8Array> {
  return buildDocxFromBodyXml(`
    <w:p>
      <w:r><w:t>Section 1 Page 1 (firstPage border ON)</w:t></w:r>
      <w:r><w:br w:type="page"/></w:r>
    </w:p>
    <w:p>
      <w:pPr>
        <w:sectPr>
          <w:type w:val="nextPage"/>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
          <w:pgBorders w:offsetFrom="page" w:display="firstPage">
            <w:top w:val="single" w:sz="18" w:space="24" w:color="DC2626"/>
            <w:right w:val="single" w:sz="18" w:space="24" w:color="DC2626"/>
            <w:bottom w:val="single" w:sz="18" w:space="24" w:color="DC2626"/>
            <w:left w:val="single" w:sz="18" w:space="24" w:color="DC2626"/>
          </w:pgBorders>
        </w:sectPr>
      </w:pPr>
      <w:r><w:t>Section 1 Page 2 (firstPage border OFF)</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr>
        <w:sectPr>
          <w:type w:val="nextPage"/>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
        </w:sectPr>
      </w:pPr>
      <w:r><w:t>Section 2 Page 3 (no pgBorders)</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Section 3 Page 4 (notFirstPage border OFF)</w:t></w:r>
      <w:r><w:br w:type="page"/></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Section 3 Page 5 (notFirstPage border ON)</w:t></w:r>
    </w:p>
    <w:sectPr>
      <w:type w:val="nextPage"/>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
      <w:pgBorders w:offsetFrom="page" w:display="notFirstPage">
        <w:top w:val="dashed" w:sz="12" w:space="24" w:color="15803D"/>
        <w:right w:val="dashed" w:sz="12" w:space="24" w:color="15803D"/>
        <w:bottom w:val="dashed" w:sz="12" w:space="24" w:color="15803D"/>
        <w:left w:val="dashed" w:sz="12" w:space="24" w:color="15803D"/>
      </w:pgBorders>
    </w:sectPr>
  `)
}

async function createTextOffsetMixedStylesDocx(): Promise<Uint8Array> {
  return buildDocxFromBodyXml(`
    <w:p>
      <w:r><w:t>Text-relative page borders with mixed styles and art fallback</w:t></w:r>
    </w:p>
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
      <w:pgBorders w:offsetFrom="text" w:zOrder="back">
        <w:top w:val="single" w:sz="12" w:space="12" w:color="111827"/>
        <w:right w:val="dashed" w:sz="12" w:space="12" w:color="0F766E"/>
        <w:bottom w:val="dotted" w:sz="12" w:space="12" w:color="7C3AED"/>
        <w:left w:val="apples" w:sz="12" w:space="12" w:color="B45309"/>
      </w:pgBorders>
    </w:sectPr>
  `)
}

async function installDesktopMock(
  page: Page,
  docxBytes: Uint8Array,
  filePath: string,
): Promise<void> {
  await page.addInitScript(({ bytes, mockPath }) => {
    const callbacks = new Map<number, (payload: unknown) => void>()
    let callbackId = 0
    const unknownCommands: string[] = []
    const mockResponses: Array<{ command: string; result: unknown }> = []
    const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }
    const handleInvoke = async (command: string): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_list' || command === 'files_search') return []
      if (command === 'files_get_recent') return []
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: mockPath, grantId: 'word-grant' }],
          activeFile: mockPath,
        }
      }
      if (command === 'files_session_save') return null
      if (command === 'agents_list') return []
      if (command === 'providers_list') return []
      if (command === 'providers_auth_status') return {}
      if (command === 'documents_list_fonts') return []
      if (command === 'app_take_startup_files'
        || command === 'app_take_recovery_notices') return []
      if (command === 'files_stat') {
        return {
          exists: true,
          size: bytes.length,
          modifiedAt: 1_788_825_600_000,
          createdAt: 1_788_825_600_000,
          extension: 'docx',
        }
      }
      if (command === 'app_i18n_set_language'
        || command === 'app_theme_set'
        || command === 'app_startup_healthy'
        || command === 'documents_set_current_file'
        || command === 'documents_set_open_files') {
        return { success: true }
      }
      if (command === 'agents_conversations_list') return []
      if (command === 'agents_conversations_import_codex') {
        return {
          discovered: 0, imported: 0, updated: 0, skipped: 0,
          failed: 0, messages: 0, failures: [],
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
          Uint8Array.from(bytes),
        )
      }
      if (command === 'documents_read_file') return Uint8Array.from(bytes)
      unknownCommands.push(command)
      return { success: true }
    }
    const invoke = async (command: string): Promise<unknown> => {
      const result = await handleInvoke(command)
      mockResponses.push({ command, result })
      return result
    }
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback(callback: (payload: unknown) => void) {
          callbackId += 1
          callbacks.set(callbackId, callback)
          return callbackId
        },
        unregisterCallback(id: number) {
          callbacks.delete(id)
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener() {},
      },
      __WAE_UNKNOWN_COMMANDS__: unknownCommands,
      __WAE_MOCK_RESPONSES__: mockResponses,
    })
  }, { bytes: Array.from(docxBytes), mockPath: filePath })
}

test.describe('Word section-level page borders (w:pgBorders)', () => {
  test.beforeAll(() => {
    selfValidateMockPayloads()
  })

  test.afterEach(async ({ page }) => {
    const unknown = await page.evaluate(
      () => (window as unknown as { __WAE_UNKNOWN_COMMANDS__?: string[] }).__WAE_UNKNOWN_COMMANDS__ ?? [],
    )
    expect(unknown, `Unexpected Tauri commands: ${unknown.join(', ')}`).toEqual([])

    const responses = await page.evaluate(
      () => (window as unknown as {
        __WAE_MOCK_RESPONSES__?: Array<{ command: string; result: unknown }>
      }).__WAE_MOCK_RESPONSES__ ?? [],
    )
    validateMockResponses(responses)
  })

  test('renders offsetFrom="page" display="allPages" double 4-sided borders on screen and in print/PDF without changing page count', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(90_000))
    await page.setViewportSize({ width: 1280, height: 900 })
    const docxBytes = await createDoubleAllPagesBorderDocx()
    await installDesktopMock(page, docxBytes, '/mock/page-borders-double-all.docx')
    await page.goto('/')

    const layout = page.locator('.word-document-layout')
    await expect(layout).toBeVisible({ timeout: 30_000 })
    await expect(layout).toHaveAttribute('data-word-page-count', '2', { timeout: 30_000 })
    await expect(page.locator('.superdoc-page')).toHaveCount(2, { timeout: 15_000 })

    const screenAudit = await page.evaluate(() => {
      const pages = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page'))
      return pages.map((pageEl) => {
        const borderEl = pageEl.querySelector<HTMLElement>('.superdoc-page-borders')
        const style = borderEl ? window.getComputedStyle(borderEl) : null
        const firstText = pageEl.querySelector<HTMLElement>('.superdoc-text-run, span')
        const textRect = firstText ? firstText.getBoundingClientRect() : null
        const hitEls = textRect && textRect.width > 0 && textRect.height > 0
          ? document.elementsFromPoint(textRect.left + textRect.width / 2, textRect.top + textRect.height / 2)
          : []
        return {
          pageWidth: Number.parseFloat(pageEl.style.width || '0'),
          pageHeight: Number.parseFloat(pageEl.style.height || '0'),
          borderCount: pageEl.querySelectorAll('.superdoc-page-borders').length,
          offsetFrom: borderEl?.dataset.offsetFrom ?? null,
          display: borderEl?.dataset.display ?? null,
          pointerEvents: style?.pointerEvents ?? null,
          boxSizing: style?.boxSizing ?? null,
          zIndex: style?.zIndex ?? null,
          left: borderEl ? Number.parseFloat(borderEl.style.left || '0') : null,
          top: borderEl ? Number.parseFloat(borderEl.style.top || '0') : null,
          width: borderEl ? Number.parseFloat(borderEl.style.width || '0') : null,
          height: borderEl ? Number.parseFloat(borderEl.style.height || '0') : null,
          borderTopStyle: style?.borderTopStyle ?? null,
          borderRightStyle: style?.borderRightStyle ?? null,
          borderBottomStyle: style?.borderBottomStyle ?? null,
          borderLeftStyle: style?.borderLeftStyle ?? null,
          borderTopWidth: style ? Number.parseFloat(style.borderTopWidth) : 0,
          borderTopColor: style?.borderTopColor ?? null,
          borderNotBlockingHitTest: !hitEls.some((el) => el.classList.contains('superdoc-page-borders')),
        }
      })
    })

    expect(screenAudit).toHaveLength(2)
    for (const item of screenAudit) {
      expect(item.pageWidth).toBeCloseTo(816, 0)
      expect(item.pageHeight).toBeCloseTo(1056, 0)
      expect(item.borderCount).toBe(1)
      expect(item.offsetFrom).toBe('page')
      expect(item.display).toBe('allPages')
      expect(item.pointerEvents).toBe('none')
      expect(item.boxSizing).toBe('border-box')
      expect(item.zIndex).toBe('5')
      // 24pt = 32px inset from page edges
      expect(item.left).toBeCloseTo(32, 1)
      expect(item.top).toBeCloseTo(32, 1)
      expect(item.width).toBeCloseTo(item.pageWidth - 64, 1)
      expect(item.height).toBeCloseTo(item.pageHeight - 64, 1)
      expect(item.borderTopStyle).toBe('double')
      expect(item.borderRightStyle).toBe('double')
      expect(item.borderBottomStyle).toBe('double')
      expect(item.borderLeftStyle).toBe('double')
      expect(item.borderTopWidth).toBeGreaterThanOrEqual(3)
      expect(item.borderTopColor).toBe('rgb(29, 78, 216)')
      expect(item.borderNotBlockingHitTest).toBe(true)
    }

    if (process.env.WAE_PAGE_BORDERS_SCREENSHOT_DIR) {
      const outDir = process.env.WAE_PAGE_BORDERS_SCREENSHOT_DIR
      fs.mkdirSync(outDir, { recursive: true })
      await page.screenshot({ path: `${outDir}/double-all-pages-screen.png`, fullPage: false })
    }

    // Verify print media visibility and PDF export page count & border pixels
    await page.emulateMedia({ media: 'print' })
    await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')))
    await expect(page.locator('.superdoc-page')).toHaveCount(2, { timeout: 10_000 })

    const printVisible = await page.evaluate(() => {
      const borders = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page-borders'))
      return borders.length === 2 && borders.every((el) => {
        const style = window.getComputedStyle(el)
        return style.visibility === 'visible' && style.display !== 'none' && style.borderTopStyle === 'double'
      })
    })
    expect(printVisible).toBe(true)

    const pdfBuffer = await page.pdf({
      preferCSSPageSize: true,
      printBackground: true,
    })
    const mupdf = await import('mupdf')
    const pdfDoc = mupdf.Document.openDocument(pdfBuffer, 'application/pdf')
    try {
      expect(pdfDoc.countPages()).toBe(2)
      const pixmap = pdfDoc.loadPage(0).toPixmap(
        mupdf.Matrix.scale(2, 2),
        mupdf.ColorSpace.DeviceRGB,
        false,
        true,
      )
      const width = pixmap.getWidth()
      const height = pixmap.getHeight()
      const samples = pixmap.getPixels()
      // Scan vertical slice at horizontal midpoint near the top border (24pt * 2 = 48px from top)
      const midX = Math.floor(width / 2)
      let foundBlueBorderPixel = false
      for (let y = 36; y <= 64 && y < height; y += 1) {
        const offset = (y * width + midX) * 3
        const r = samples[offset]
        const g = samples[offset + 1]
        const b = samples[offset + 2]
        if (b > 150 && b > r + 80 && g < 160) {
          foundBlueBorderPixel = true
          break
        }
      }
      expect(foundBlueBorderPixel).toBe(true)

      if (process.env.WAE_PAGE_BORDERS_SCREENSHOT_DIR) {
        const outDir = process.env.WAE_PAGE_BORDERS_SCREENSHOT_DIR
        fs.mkdirSync(outDir, { recursive: true })
        fs.writeFileSync(`${outDir}/double-all-pages-print-page1.png`, pixmap.asPNG())
      }
    } finally {
      pdfDoc.destroy()
    }

    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
    await page.emulateMedia({ media: 'screen' })
  })

  test('honors display="firstPage", display="notFirstPage", and isolates unbordered sections with zero extra DOM nodes', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(90_000))
    await page.setViewportSize({ width: 1280, height: 900 })
    const docxBytes = await createMultiSectionDisplayModesDocx()
    await installDesktopMock(page, docxBytes, '/mock/page-borders-multi-section.docx')
    await page.goto('/')

    const layout = page.locator('.word-document-layout')
    await expect(layout).toBeVisible({ timeout: 30_000 })
    await expect(layout).toHaveAttribute('data-word-page-count', '5', { timeout: 30_000 })

    // Use print mode to mount all 5 pages simultaneously without scrolling virtualization
    await page.emulateMedia({ media: 'print' })
    await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')))
    await expect(page.locator('.superdoc-page')).toHaveCount(5, { timeout: 10_000 })

    const sectionAudit = await page.evaluate(() => {
      const pages = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page'))
      return pages.map((pageEl) => {
        const borderEl = pageEl.querySelector<HTMLElement>('.superdoc-page-borders')
        const style = borderEl ? window.getComputedStyle(borderEl) : null
        return {
          text: pageEl.textContent?.trim() ?? '',
          hasBorder: Boolean(borderEl),
          borderStyle: style?.borderTopStyle ?? null,
          borderColor: style?.borderTopColor ?? null,
          display: borderEl?.dataset.display ?? null,
        }
      })
    })

    expect(sectionAudit).toHaveLength(5)
    // Section 1 Page 1: firstPage ON -> red solid border
    expect(sectionAudit[0].text).toContain('Section 1 Page 1')
    expect(sectionAudit[0].hasBorder).toBe(true)
    expect(sectionAudit[0].borderStyle).toBe('solid')
    expect(sectionAudit[0].borderColor).toBe('rgb(220, 38, 38)')
    expect(sectionAudit[0].display).toBe('firstPage')

    // Section 1 Page 2: firstPage OFF -> zero border DOM nodes
    expect(sectionAudit[1].text).toContain('Section 1 Page 2')
    expect(sectionAudit[1].hasBorder).toBe(false)

    // Section 2 Page 3: no pgBorders -> zero border DOM nodes
    expect(sectionAudit[2].text).toContain('Section 2 Page 3')
    expect(sectionAudit[2].hasBorder).toBe(false)

    // Section 3 Page 4: notFirstPage OFF -> zero border DOM nodes
    expect(sectionAudit[3].text).toContain('Section 3 Page 4')
    expect(sectionAudit[3].hasBorder).toBe(false)

    // Section 3 Page 5: notFirstPage ON -> green dashed border
    expect(sectionAudit[4].text).toContain('Section 3 Page 5')
    expect(sectionAudit[4].hasBorder).toBe(true)
    expect(sectionAudit[4].borderStyle).toBe('dashed')
    expect(sectionAudit[4].borderColor).toBe('rgb(21, 128, 61)')
    expect(sectionAudit[4].display).toBe('notFirstPage')

    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
    await page.emulateMedia({ media: 'screen' })
  })

  test('positions offsetFrom="text" relative to page margins with mixed styles, zOrder="back", and art fallback', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(90_000))
    await page.setViewportSize({ width: 1280, height: 900 })
    const docxBytes = await createTextOffsetMixedStylesDocx()
    await installDesktopMock(page, docxBytes, '/mock/page-borders-text-offset.docx')
    await page.goto('/')

    const layout = page.locator('.word-document-layout')
    await expect(layout).toBeVisible({ timeout: 30_000 })
    await expect(layout).toHaveAttribute('data-word-page-count', '1', { timeout: 30_000 })
    await expect(page.locator('.superdoc-page')).toHaveCount(1, { timeout: 15_000 })

    const audit = await page.evaluate(() => {
      const pageEl = document.querySelector<HTMLElement>('.superdoc-page')
      const borderEl = pageEl?.querySelector<HTMLElement>('.superdoc-page-borders') ?? null
      const style = borderEl ? window.getComputedStyle(borderEl) : null
      return {
        pageWidth: pageEl ? Number.parseFloat(pageEl.style.width || '0') : 0,
        pageHeight: pageEl ? Number.parseFloat(pageEl.style.height || '0') : 0,
        isFirstChild: Boolean(pageEl && borderEl && pageEl.firstElementChild === borderEl),
        offsetFrom: borderEl?.dataset.offsetFrom ?? null,
        zOrder: borderEl?.dataset.zOrder ?? null,
        zIndex: style?.zIndex ?? null,
        left: borderEl ? Number.parseFloat(borderEl.style.left || '0') : null,
        top: borderEl ? Number.parseFloat(borderEl.style.top || '0') : null,
        width: borderEl ? Number.parseFloat(borderEl.style.width || '0') : null,
        height: borderEl ? Number.parseFloat(borderEl.style.height || '0') : null,
        topStyle: style?.borderTopStyle ?? null,
        rightStyle: style?.borderRightStyle ?? null,
        bottomStyle: style?.borderBottomStyle ?? null,
        leftStyle: style?.borderLeftStyle ?? null,
        topColor: style?.borderTopColor ?? null,
        rightColor: style?.borderRightColor ?? null,
        bottomColor: style?.borderBottomColor ?? null,
        leftColor: style?.borderLeftColor ?? null,
      }
    })

    expect(audit.offsetFrom).toBe('text')
    expect(audit.zOrder).toBe('back')
    expect(audit.zIndex).toBe('0')
    expect(audit.isFirstChild).toBe(true)
    // 1in margins (96px) expanded outward by 12pt (16px) => inset 80px from each page edge
    expect(audit.left).toBeCloseTo(80, 1)
    expect(audit.top).toBeCloseTo(80, 1)
    expect(audit.width).toBeCloseTo(audit.pageWidth - 160, 1)
    expect(audit.height).toBeCloseTo(audit.pageHeight - 160, 1)
    expect(audit.topStyle).toBe('solid')
    expect(audit.rightStyle).toBe('dashed')
    expect(audit.bottomStyle).toBe('dotted')
    // Art border ("apples") gracefully falls back to solid
    expect(audit.leftStyle).toBe('solid')
    expect(audit.topColor).toBe('rgb(17, 24, 39)')
    expect(audit.rightColor).toBe('rgb(15, 118, 110)')
    expect(audit.bottomColor).toBe('rgb(124, 58, 237)')
    expect(audit.leftColor).toBe('rgb(180, 83, 9)')

    if (process.env.WAE_PAGE_BORDERS_SCREENSHOT_DIR) {
      const outDir = process.env.WAE_PAGE_BORDERS_SCREENSHOT_DIR
      fs.mkdirSync(outDir, { recursive: true })
      await page.screenshot({ path: `${outDir}/text-offset-mixed-screen.png`, fullPage: false })
    }
  })
})
