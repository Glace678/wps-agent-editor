import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

interface RtlGutterSectionSpec {
  pages: string[]
  rtlGutter?: boolean | '0' | 'false'
  leftTwips?: number
  rightTwips?: number
  topTwips?: number
  bottomTwips?: number
  gutterTwips?: number
}

interface RtlGutterDocxOptions {
  sections: RtlGutterSectionSpec[]
  mirrorMargins?: boolean
  gutterAtTop?: boolean
}

function buildSectPrXml(section: RtlGutterSectionSpec, isNextPageSection: boolean): string {
  const left = section.leftTwips ?? 1440
  const right = section.rightTwips ?? 1440
  const top = section.topTwips ?? 1440
  const bottom = section.bottomTwips ?? 1440
  const gutter = section.gutterTwips ?? 1440
  let rtlGutterXml = ''
  if (section.rtlGutter === true) {
    rtlGutterXml = '<w:rtlGutter/>'
  } else if (section.rtlGutter === '0' || section.rtlGutter === 'false') {
    rtlGutterXml = `<w:rtlGutter w:val="${section.rtlGutter}"/>`
  }
  const typeXml = isNextPageSection ? '<w:type w:val="nextPage"/>' : ''
  return `<w:sectPr>${typeXml}<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="${top}" w:right="${right}" w:bottom="${bottom}" w:left="${left}" w:header="720" w:footer="720" w:gutter="${gutter}"/>${rtlGutterXml}</w:sectPr>`
}

async function buildRtlGutterDocx(options: RtlGutterDocxOptions): Promise<Uint8Array> {
  const zip = new JSZip()
  const bodyParts: string[] = []
  const lastSectionIndex = options.sections.length - 1

  for (let sIdx = 0; sIdx < options.sections.length; sIdx += 1) {
    const section = options.sections[sIdx]
    const isLastSection = sIdx === lastSectionIndex
    const sectPrXml = buildSectPrXml(section, sIdx > 0)

    for (let pIdx = 0; pIdx < section.pages.length; pIdx += 1) {
      const isLastPageInSection = pIdx === section.pages.length - 1
      const pageText = section.pages[pIdx]
      const breakXml = !isLastPageInSection ? '<w:r><w:br w:type="page"/></w:r>' : ''
      if (!isLastSection && isLastPageInSection) {
        bodyParts.push(
          `<w:p><w:pPr>${sectPrXml}</w:pPr><w:r><w:t xml:space="preserve">${pageText}</w:t></w:r></w:p>`,
        )
      } else {
        bodyParts.push(
          `<w:p><w:r><w:t xml:space="preserve">${pageText}</w:t></w:r>${breakXml}</w:p>`,
        )
      }
    }

    if (isLastSection) {
      bodyParts.push(sectPrXml)
    }
  }

  const settingsChildren: string[] = []
  if (options.mirrorMargins) {
    settingsChildren.push('<w:mirrorMargins/>')
  }
  if (options.gutterAtTop) {
    settingsChildren.push('<w:gutterAtTop/>')
  }

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
      <Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>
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
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>
    </Relationships>`,
  )
  zip.folder('word')?.file(
    'document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>${bodyParts.join('')}</w:body>
    </w:document>`,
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
    'settings.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      ${settingsChildren.join('')}
    </w:settings>`,
  )

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

async function installWordDocxMock(page: Page, filePath: string, docxBytes: Uint8Array): Promise<void> {
  const bytes = Array.from(docxBytes)
  await page.addInitScript(({ rawBytes, path }: { rawBytes: number[]; path: string }) => {
    const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }
    const invoke = async (command: string): Promise<unknown> => {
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
      if (command === 'providers_auth_status') return {}
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }
      if ([
        'files_list', 'files_search', 'files_get_recent', 'agents_list',
        'agents_conversations_list', 'providers_list', 'documents_list_fonts',
        'app_take_startup_files', 'app_take_recovery_notices',
      ].includes(command)) {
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

interface PageMarginMeasurement {
  index: number
  pageWidth: number
  leftOffset: number
  rightMargin: number
  topOffset: number
  text: string
}

async function hydrateAndMeasurePages(page: Page): Promise<PageMarginMeasurement[]> {
  await page.evaluate(async () => {
    const scroller = document.querySelector<HTMLElement>(
      '.superdoc-pages-scroll, .superdoc-scroll-container, [data-superdoc-scroll]',
    ) ?? document.querySelector<HTMLElement>('.superdoc-page')?.parentElement?.parentElement
    if (scroller) {
      for (let y = 0; y <= scroller.scrollHeight; y += 500) {
        scroller.scrollTop = y
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      scroller.scrollTop = 0
    }
  })
  await page.waitForTimeout(300)

  return page.evaluate(() => {
    const pages = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page'))
    return pages.map((pageEl, index) => {
      const pageRect = pageEl.getBoundingClientRect()
      const scale = pageRect.width > 0 ? 816 / pageRect.width : 1
      const runs = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-text-run, span'))
        .filter((el) => (el.textContent ?? '').trim().length > 0)
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.height > 0)
      const minLeft = runs.length > 0 ? Math.min(...runs.map((r) => r.left)) : pageRect.left
      const maxRight = runs.length > 0 ? Math.max(...runs.map((r) => r.right)) : pageRect.right
      const minTop = runs.length > 0 ? Math.min(...runs.map((r) => r.top)) : pageRect.top
      return {
        index,
        pageWidth: Math.round(pageRect.width * scale),
        leftOffset: Math.round((minLeft - pageRect.left) * scale),
        rightMargin: Math.round((pageRect.right - maxRight) * scale),
        topOffset: Math.round((minTop - pageRect.top) * scale),
        text: (pageEl.textContent ?? '').replace(/\s+/g, ' ').trim(),
      }
    })
  })
}

const FILLER_SENTENCE = 'RTL gutter margin placement verification paragraph filling the entire line width so the right edge reaches the active content boundary cleanly without wrapping early.'

test.describe('Word w:rtlGutter margin placement and print parity', () => {
  test('places horizontal gutter on the right for single-sided w:rtlGutter and matches print output', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(60_000))
    const docxBytes = await buildRtlGutterDocx({
      sections: [
        {
          rtlGutter: true,
          pages: [
            `RTL-SINGLE-P1 ${FILLER_SENTENCE}`,
            `RTL-SINGLE-P2 ${FILLER_SENTENCE}`,
          ],
        },
      ],
    })
    await installWordDocxMock(page, '/mock/rtl-gutter-single.docx', docxBytes)
    await page.setViewportSize({ width: 1366, height: 900 })
    await page.goto('/')
    await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
    await page.waitForTimeout(800)

    const screenPages = await hydrateAndMeasurePages(page)
    expect(screenPages.length).toBe(2)

    for (const p of screenPages) {
      // left=1440 twips (96px), right=1440 + gutter=1440 (192px)
      expect(p.leftOffset).toBeGreaterThanOrEqual(88)
      expect(p.leftOffset).toBeLessThanOrEqual(106)
      expect(p.rightMargin).toBeGreaterThanOrEqual(184)
    }

    if (process.env.WAE_E2E_CAPTURE_DIR) {
      await page.screenshot({ path: `${process.env.WAE_E2E_CAPTURE_DIR}/rtl-gutter-single.png` })
    }

    await page.emulateMedia({ media: 'print' })
    await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')))
    await page.waitForTimeout(400)

    const printPages = await hydrateAndMeasurePages(page)
    expect(printPages.length).toBe(screenPages.length)
    for (let i = 0; i < screenPages.length; i += 1) {
      expect(Math.abs(printPages[i].leftOffset - screenPages[i].leftOffset)).toBeLessThanOrEqual(4)
      expect(Math.abs(printPages[i].rightMargin - screenPages[i].rightMargin)).toBeLessThanOrEqual(4)
    }
  })

  test('alternates odd-right / even-left gutter for w:rtlGutter + w:mirrorMargins and matches print output', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(60_000))
    const docxBytes = await buildRtlGutterDocx({
      mirrorMargins: true,
      sections: [
        {
          rtlGutter: true,
          pages: [
            `RTL-MIRROR-ODD-P1 ${FILLER_SENTENCE}`,
            `RTL-MIRROR-EVEN-P2 ${FILLER_SENTENCE}`,
          ],
        },
      ],
    })
    await installWordDocxMock(page, '/mock/rtl-gutter-mirror.docx', docxBytes)
    await page.setViewportSize({ width: 1366, height: 900 })
    await page.goto('/')
    await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
    await page.waitForTimeout(800)

    const screenPages = await hydrateAndMeasurePages(page)
    expect(screenPages.length).toBe(2)

    // Page 1 (odd): gutter on right -> left ~96px, right >= 184px
    expect(screenPages[0].leftOffset).toBeGreaterThanOrEqual(88)
    expect(screenPages[0].leftOffset).toBeLessThanOrEqual(106)
    expect(screenPages[0].rightMargin).toBeGreaterThanOrEqual(184)

    // Page 2 (even): gutter on left -> left ~192px, right ~96px (smaller than right gutter)
    expect(screenPages[1].leftOffset).toBeGreaterThanOrEqual(184)
    expect(screenPages[1].leftOffset).toBeLessThanOrEqual(202)
    expect(screenPages[1].rightMargin).toBeGreaterThanOrEqual(88)
    expect(screenPages[1].rightMargin).toBeLessThan(180)

    if (process.env.WAE_E2E_CAPTURE_DIR) {
      await page.screenshot({ path: `${process.env.WAE_E2E_CAPTURE_DIR}/rtl-gutter-mirror-odd.png` })
      await page.evaluate(() => {
        const secondPage = document.querySelectorAll<HTMLElement>('.superdoc-page')[1]
        secondPage?.scrollIntoView({ block: 'start' })
      })
      await page.waitForTimeout(300)
      await page.screenshot({ path: `${process.env.WAE_E2E_CAPTURE_DIR}/rtl-gutter-mirror-even.png` })
    }

    await page.emulateMedia({ media: 'print' })
    await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')))
    await page.waitForTimeout(400)

    const printPages = await hydrateAndMeasurePages(page)
    expect(printPages.length).toBe(2)
    expect(Math.abs(printPages[0].leftOffset - screenPages[0].leftOffset)).toBeLessThanOrEqual(4)
    expect(Math.abs(printPages[1].leftOffset - screenPages[1].leftOffset)).toBeLessThanOrEqual(4)
  })

  test('switches gutter side independently across sections and honors w:gutterAtTop precedence', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(60_000))
    const multiSectionBytes = await buildRtlGutterDocx({
      sections: [
        {
          rtlGutter: true,
          pages: [`SECTION-0-RTL-GUTTER ${FILLER_SENTENCE}`],
        },
        {
          rtlGutter: '0',
          pages: [`SECTION-1-LTR-GUTTER ${FILLER_SENTENCE}`],
        },
      ],
    })
    await installWordDocxMock(page, '/mock/rtl-gutter-multisection.docx', multiSectionBytes)
    await page.setViewportSize({ width: 1366, height: 900 })
    await page.goto('/')
    await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
    await page.waitForTimeout(800)

    const multiPages = await hydrateAndMeasurePages(page)
    expect(multiPages.length).toBe(2)
    // Section 0 (rtlGutter=true): left ~96px
    expect(multiPages[0].leftOffset).toBeGreaterThanOrEqual(88)
    expect(multiPages[0].leftOffset).toBeLessThanOrEqual(106)
    // Section 1 (rtlGutter="0"): left ~192px
    expect(multiPages[1].leftOffset).toBeGreaterThanOrEqual(184)
    expect(multiPages[1].leftOffset).toBeLessThanOrEqual(202)

    // Verify w:gutterAtTop overrides w:rtlGutter (top ~192px, left ~96px)
    const topGutterBytes = await buildRtlGutterDocx({
      gutterAtTop: true,
      sections: [
        {
          rtlGutter: true,
          pages: [`TOP-GUTTER-PRECEDENCE ${FILLER_SENTENCE}`],
        },
      ],
    })
    await installWordDocxMock(page, '/mock/rtl-gutter-top.docx', topGutterBytes)
    await page.goto('/')
    await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
    await page.waitForTimeout(800)

    const topPages = await hydrateAndMeasurePages(page)
    expect(topPages.length).toBe(1)
    expect(topPages[0].leftOffset).toBeGreaterThanOrEqual(88)
    expect(topPages[0].leftOffset).toBeLessThanOrEqual(106)
    expect(topPages[0].topOffset).toBeGreaterThanOrEqual(184)
    expect(topPages[0].topOffset).toBeLessThanOrEqual(206)
  })
})
