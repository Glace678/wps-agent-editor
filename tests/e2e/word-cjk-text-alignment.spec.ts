import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

async function createCjkTextAlignmentDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  const makeMixedParagraph = (align: string, label: string) => `
    <w:p>
      <w:pPr><w:textAlignment w:val="${align}"/></w:pPr>
      <w:r><w:rPr><w:sz w:val="72"/><w:szCs w:val="72"/></w:rPr><w:t>大字${label}</w:t></w:r>
      <w:r><w:rPr><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>小字${label}</w:t></w:r>
    </w:p>`

  const controlTopWithVertAlignParagraph = `
    <w:p>
      <w:pPr><w:textAlignment w:val="top"/></w:pPr>
      <w:r><w:rPr><w:sz w:val="72"/><w:szCs w:val="72"/></w:rPr><w:t>大字CTRL</w:t></w:r>
      <w:r><w:rPr><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>普通CTRL</w:t></w:r>
      <w:r><w:rPr><w:sz w:val="20"/><w:szCs w:val="20"/><w:vertAlign w:val="superscript"/></w:rPr><w:t>上标CTRL</w:t></w:r>
      <w:r><w:rPr><w:sz w:val="20"/><w:szCs w:val="20"/><w:vertAlign w:val="subscript"/></w:rPr><w:t>下标CTRL</w:t></w:r>
    </w:p>`

  const makeTabParagraph = (align: string, label: string) => `
    <w:p>
      <w:pPr>
        <w:textAlignment w:val="${align}"/>
        <w:tabs><w:tab w:val="left" w:pos="4320"/></w:tabs>
      </w:pPr>
      <w:r><w:rPr><w:sz w:val="72"/><w:szCs w:val="72"/></w:rPr><w:t>制表大${label}</w:t></w:r>
      <w:r><w:tab/></w:r>
      <w:r><w:rPr><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>制表小${label}</w:t></w:r>
    </w:p>`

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
      <w:body>
        ${makeMixedParagraph('top', 'TOP')}
        ${makeMixedParagraph('center', 'CENTER')}
        ${makeMixedParagraph('baseline', 'BASELINE')}
        ${makeMixedParagraph('bottom', 'BOTTOM')}
        ${controlTopWithVertAlignParagraph}
        ${makeTabParagraph('top', 'TABTOP')}
        ${makeTabParagraph('bottom', 'TABBOTTOM')}
        <w:sectPr>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
        </w:sectPr>
      </w:body>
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

async function installWordDesktopMock(page: Page, docxBytes: Uint8Array): Promise<void> {
  const bytes = Array.from(docxBytes)
  await page.addInitScript((rawBytes: number[]) => {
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
          openFiles: [{ path: '/mock/cjk-text-alignment.docx', grantId: 'word-grant' }],
          activeFile: '/mock/cjk-text-alignment.docx',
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
      ].includes(command)) return []
      return { success: true }
    }
    Object.assign(window, {
      __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback() {} },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  }, bytes)
}

test('Paragraph w:textAlignment maps to CSS vertical-align while preserving explicit run vertAlign', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createCjkTextAlignmentDocx()
  await installWordDesktopMock(page, docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(800)

  const metrics = await page.evaluate(() => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')
    if (!pageEl) return null

    const findSpan = (text: string) => {
      const spans = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line span'))
      const el = spans.find((s) => (s.textContent ?? '').trim() === text)
      if (!el) return null
      const rect = el.getBoundingClientRect()
      const cs = getComputedStyle(el)
      return {
        text,
        top: rect.top,
        bottom: rect.bottom,
        height: rect.height,
        verticalAlign: cs.verticalAlign,
        inlineVerticalAlign: el.style.verticalAlign,
        position: cs.position,
      }
    }

    const measurePair = (largeText: string, smallText: string) => {
      const large = findSpan(largeText)
      const small = findSpan(smallText)
      if (!large || !small) return null
      return {
        large,
        small,
        topOffset: small.top - large.top,
        bottomOffset: small.bottom - large.bottom,
      }
    }

    return {
      top: measurePair('大字TOP', '小字TOP'),
      center: measurePair('大字CENTER', '小字CENTER'),
      baseline: measurePair('大字BASELINE', '小字BASELINE'),
      bottom: measurePair('大字BOTTOM', '小字BOTTOM'),
      ctrlLarge: findSpan('大字CTRL'),
      ctrlNormal: findSpan('普通CTRL'),
      ctrlSuper: findSpan('上标CTRL'),
      ctrlSub: findSpan('下标CTRL'),
      tabTop: measurePair('制表大TABTOP', '制表小TABTOP'),
      tabBottom: measurePair('制表大TABBOTTOM', '制表小TABBOTTOM'),
    }
  })

  expect(metrics).not.toBeNull()
  if (!metrics) return

  expect(metrics.top).not.toBeNull()
  expect(metrics.center).not.toBeNull()
  expect(metrics.baseline).not.toBeNull()
  expect(metrics.bottom).not.toBeNull()

  // 1. Computed verticalAlign matches OOXML w:textAlignment mapping.
  expect(metrics.top!.small.verticalAlign).toBe('top')
  expect(metrics.center!.small.verticalAlign).toBe('middle')
  expect(metrics.baseline!.small.verticalAlign).toBe('baseline')
  expect(metrics.bottom!.small.verticalAlign).toBe('bottom')

  // 2. Measured vertical offsets strictly follow top < center < baseline < bottom.
  expect(metrics.top!.topOffset).toBeLessThan(metrics.center!.topOffset)
  expect(metrics.center!.topOffset).toBeLessThan(metrics.baseline!.topOffset)
  expect(metrics.baseline!.topOffset).toBeLessThan(metrics.bottom!.topOffset)

  // 3. Explicit run-level superscript / subscript in a w:textAlignment="top" paragraph
  //    keep pixel-level verticalAlign rather than being overwritten by paragraph "top".
  expect(metrics.ctrlNormal).not.toBeNull()
  expect(metrics.ctrlSuper).not.toBeNull()
  expect(metrics.ctrlSub).not.toBeNull()
  expect(metrics.ctrlNormal!.verticalAlign).toBe('top')
  expect(metrics.ctrlSuper!.verticalAlign).toMatch(/px$/)
  expect(metrics.ctrlSub!.verticalAlign).toMatch(/px$/)
  expect(parseFloat(metrics.ctrlSuper!.verticalAlign)).toBeGreaterThan(0)
  expect(parseFloat(metrics.ctrlSub!.verticalAlign)).toBeLessThan(0)
  expect(metrics.ctrlSuper!.top).toBeLessThan(metrics.ctrlSub!.top)

  // 4. Explicitly positioned tab-stop lines also honor w:textAlignment="top" vs "bottom".
  expect(metrics.tabTop).not.toBeNull()
  expect(metrics.tabBottom).not.toBeNull()
  expect(metrics.tabTop!.small.position).toBe('absolute')
  expect(metrics.tabBottom!.small.position).toBe('absolute')
  expect(metrics.tabTop!.topOffset).toBeLessThan(metrics.tabBottom!.topOffset)

  if (process.env.WAE_CJK_TEXT_ALIGNMENT_SCREENSHOT_PATH) {
    await page.locator('.superdoc-page').first().screenshot({
      path: process.env.WAE_CJK_TEXT_ALIGNMENT_SCREENSHOT_PATH,
    })
  }
})
