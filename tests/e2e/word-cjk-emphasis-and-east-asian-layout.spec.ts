import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

async function createEastAsianEmphasisAndLayoutDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  const bodyXml = `
    <w:p>
      <w:r><w:t>中文着重号示例：</w:t></w:r>
      <w:r>
        <w:rPr><w:em w:val="dot"/></w:rPr>
        <w:t>重点着重号</w:t>
      </w:r>
      <w:r><w:t>、</w:t></w:r>
      <w:r>
        <w:rPr><w:em w:val="circle"/></w:rPr>
        <w:t>空心圆点</w:t>
      </w:r>
      <w:r><w:t>、</w:t></w:r>
      <w:r>
        <w:rPr><w:em w:val="comma"/></w:rPr>
        <w:t>芝麻逗号</w:t>
      </w:r>
      <w:r><w:t>、</w:t></w:r>
      <w:r>
        <w:rPr><w:em w:val="underDot"/></w:rPr>
        <w:t>下置着重</w:t>
      </w:r>
      <w:r><w:t>。</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>字符边框与底纹协同示例：</w:t></w:r>
      <w:r>
        <w:rPr>
          <w:bdr w:val="single" w:sz="12" w:space="0" w:color="DC2626"/>
          <w:shd w:val="clear" w:color="auto" w:fill="D9E1F2"/>
        </w:rPr>
        <w:t>带边框底纹条款</w:t>
      </w:r>
      <w:r><w:t> 以及 </w:t></w:r>
      <w:r>
        <w:rPr>
          <w:bdr w:val="dashed" w:sz="6" w:space="0" w:color="1D4ED8"/>
        </w:rPr>
        <w:t>虚线字符边框</w:t>
      </w:r>
      <w:r><w:t>。</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>双行合一示例：正文前</w:t></w:r>
      <w:r>
        <w:rPr>
          <w:eastAsianLayout w:id="1" w:combine="1" w:combineBrackets="round"/>
        </w:rPr>
        <w:t>并排注释</w:t>
      </w:r>
      <w:r><w:t>正文后与</w:t></w:r>
      <w:r>
        <w:rPr>
          <w:eastAsianLayout w:id="2" w:combine="1" w:combineBrackets="square"/>
        </w:rPr>
        <w:t>方括号注</w:t>
      </w:r>
      <w:r><w:t>结束。</w:t></w:r>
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
      <w:r><w:t>公元</w:t></w:r>
      <w:r>
        <w:rPr>
          <w:eastAsianLayout w:id="3" w:vert="1" w:vertCompress="1"/>
        </w:rPr>
        <w:t>2026</w:t>
      </w:r>
      <w:r><w:t>年</w:t></w:r>
      <w:r>
        <w:rPr><w:em w:val="dot"/></w:rPr>
        <w:t>竖排着重</w:t>
      </w:r>
      <w:r><w:t>公文示例</w:t></w:r>
    </w:p>
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
      <w:textDirection w:val="tbRl"/>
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
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
    </Relationships>`,
  )

  zip.file(
    'word/styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:docDefaults>
        <w:rPrDefault>
          <w:rPr>
            <w:rFonts w:ascii="Noto Sans CJK SC" w:eastAsia="Noto Sans CJK SC" w:hAnsi="Noto Sans CJK SC"/>
            <w:sz w:val="28"/>
            <w:szCs w:val="28"/>
          </w:rPr>
        </w:rPrDefault>
      </w:docDefaults>
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
      </w:style>
    </w:styles>`,
  )

  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>${bodyXml}</w:body>
    </w:document>`,
  )

  return zip.generateAsync({ type: 'uint8array' })
}

async function installWordMock(page: Page, docxBytes: Uint8Array, fileName = 'cjk-emphasis-layout.docx'): Promise<void> {
  const bytes = Array.from(docxBytes)
  await page.addInitScript(
    ({ rawBytes, mockFileName }: { rawBytes: number[]; mockFileName: string }) => {
      const savedWrites: number[][] = []
      Object.assign(window, { __WAE_SAVED_WRITES__: savedWrites })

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
            openFiles: [{ path: `/mock/${mockFileName}`, grantId: 'word-grant' }],
            activeFile: `/mock/${mockFileName}`,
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
    },
    { rawBytes: bytes, mockFileName: fileName },
  )
}

async function hydrateAllPages(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const scroller =
      document.querySelector<HTMLElement>('.superdoc-pages-scroll, .superdoc-scroll-container, [data-superdoc-scroll]') ??
      document.querySelector<HTMLElement>('.superdoc-page')?.parentElement?.parentElement
    if (scroller) {
      for (let y = 0; y <= scroller.scrollHeight; y += 600) {
        scroller.scrollTop = y
        await new Promise((r) => setTimeout(r, 150))
      }
      scroller.scrollTop = 0
    }
  })
  await page.waitForTimeout(400)
}

async function inspectRenderedEastAsianStyles(page: Page) {
  return page.evaluate(() => {
    const runs = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page span, .superdoc-page a'))
    const findRunByText = (needle: string) =>
      runs.find((el) => {
        if (!el.classList.contains('superdoc-text-run')) return false
        return (el.textContent ?? '').includes(needle)
      }) ?? null

    const summarize = (el: HTMLElement | null) => {
      if (!el) return null
      const cs = getComputedStyle(el)
      const linesEl = el.querySelector<HTMLElement>('[data-combine-lines="true"]')
      const openBracket = el.querySelector<HTMLElement>('[data-combine-bracket="open"]')
      const closeBracket = el.querySelector<HTMLElement>('[data-combine-bracket="close"]')
      const topLine = el.querySelector<HTMLElement>('[data-combine-line="top"]')
      const bottomLine = el.querySelector<HTMLElement>('[data-combine-line="bottom"]')
      return {
        text: el.textContent ?? '',
        display: cs.display,
        fontSize: cs.fontSize,
        textEmphasisStyle: cs.textEmphasisStyle,
        textEmphasisPosition: cs.textEmphasisPosition,
        textCombineUpright: cs.textCombineUpright,
        writingMode: cs.writingMode,
        borderTopWidth: cs.borderTopWidth,
        borderTopStyle: cs.borderTopStyle,
        borderTopColor: cs.borderTopColor,
        boxSizing: cs.boxSizing,
        backgroundColor: cs.backgroundColor,
        eastAsianCombine: el.dataset.eastAsianCombine ?? null,
        combineBrackets: el.dataset.combineBrackets ?? null,
        combineLinesDisplay: linesEl ? getComputedStyle(linesEl).display : null,
        combineLinesFontSize: linesEl ? getComputedStyle(linesEl).fontSize : null,
        openBracketText: openBracket?.textContent ?? null,
        closeBracketText: closeBracket?.textContent ?? null,
        topLineText: topLine?.textContent ?? null,
        bottomLineText: bottomLine?.textContent ?? null,
      }
    }

    return {
      pageCount: document.querySelectorAll('.superdoc-page').length,
      emDot: summarize(findRunByText('重点着重号')),
      emCircle: summarize(findRunByText('空心圆点')),
      emComma: summarize(findRunByText('芝麻逗号')),
      emUnderDot: summarize(findRunByText('下置着重')),
      borderAndShd: summarize(findRunByText('带边框底纹条款')),
      borderDashed: summarize(findRunByText('虚线字符边框')),
      combineRound: summarize(findRunByText('并排注释')),
      combineSquare: summarize(findRunByText('方括号注')),
      vert2026: summarize(findRunByText('2026')),
      vertEmDot: summarize(findRunByText('竖排着重')),
    }
  })
}

function assertEastAsianStyles(inspection: Awaited<ReturnType<typeof inspectRenderedEastAsianStyles>>) {
  expect(inspection.pageCount).toBe(2)

  // w:em emphasis marks
  expect(inspection.emDot).not.toBeNull()
  expect(inspection.emDot!.textEmphasisStyle).not.toBe('none')
  expect(inspection.emDot!.textEmphasisStyle).toContain('dot')
  expect(inspection.emDot!.textEmphasisPosition).toContain('under')

  expect(inspection.emCircle).not.toBeNull()
  expect(inspection.emCircle!.textEmphasisStyle).toContain('circle')

  expect(inspection.emComma).not.toBeNull()
  expect(inspection.emComma!.textEmphasisStyle).toContain('sesame')

  expect(inspection.emUnderDot).not.toBeNull()
  expect(inspection.emUnderDot!.textEmphasisStyle).toContain('dot')
  expect(inspection.emUnderDot!.textEmphasisPosition).toContain('under')

  // Character border + character shading (w:bdr + w:shd)
  expect(inspection.borderAndShd).not.toBeNull()
  expect(inspection.borderAndShd!.borderTopWidth).toBe('2px')
  expect(inspection.borderAndShd!.borderTopStyle).toBe('solid')
  expect(inspection.borderAndShd!.borderTopColor).toBe('rgb(220, 38, 38)')
  expect(inspection.borderAndShd!.boxSizing).toBe('border-box')
  expect(inspection.borderAndShd!.backgroundColor).toBe('rgb(217, 225, 242)')

  expect(inspection.borderDashed).not.toBeNull()
  expect(inspection.borderDashed!.borderTopWidth).toBe('1px')
  expect(inspection.borderDashed!.borderTopStyle).toBe('dashed')
  expect(inspection.borderDashed!.borderTopColor).toBe('rgb(29, 78, 216)')

  // Warichu / dual-line combine (w:eastAsianLayout w:combine="1")
  expect(inspection.combineRound).not.toBeNull()
  expect(inspection.combineRound!.eastAsianCombine).toBe('true')
  expect(inspection.combineRound!.display).toBe('inline-flex')
  expect(inspection.combineRound!.combineLinesDisplay).toBe('flex')
  expect(inspection.combineRound!.openBracketText).toBe('(')
  expect(inspection.combineRound!.closeBracketText).toBe(')')
  expect(inspection.combineRound!.topLineText).toBe('并排')
  expect(inspection.combineRound!.bottomLineText).toBe('注释')
  expect(parseFloat(inspection.combineRound!.combineLinesFontSize!)).toBeLessThan(
    parseFloat(inspection.combineRound!.fontSize) * 0.7,
  )

  expect(inspection.combineSquare).not.toBeNull()
  expect(inspection.combineSquare!.openBracketText).toBe('[')
  expect(inspection.combineSquare!.closeBracketText).toBe(']')

  // Tate-chu-yoko (w:eastAsianLayout w:vert="1") and emphasis in vertical section
  expect(inspection.vert2026).not.toBeNull()
  expect(inspection.vert2026!.writingMode).toBe('vertical-rl')
  expect(inspection.vert2026!.textCombineUpright).toBe('all')

  expect(inspection.vertEmDot).not.toBeNull()
  expect(inspection.vertEmDot!.writingMode).toBe('vertical-rl')
  expect(inspection.vertEmDot!.textEmphasisStyle).not.toBe('none')
  expect(inspection.vertEmDot!.textEmphasisPosition).toMatch(/under|right/)
}

test('renders East Asian emphasis marks, tate-chu-yoko, warichu, and character borders with shading in screen, print, and round-trip save/reopen', async ({ page, context }) => {
  test.setTimeout(e2eTestTimeout(120_000))
  const docxBytes = await createEastAsianEmphasisAndLayoutDocx()
  await installWordMock(page, docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(800)
  await hydrateAllPages(page)

  // 1. Screen mode verification
  const screenInspection = await inspectRenderedEastAsianStyles(page)
  assertEastAsianStyles(screenInspection)

  // Optional screenshot capture for PR visual verification
  if (process.env.WAE_CJK_EMPHASIS_SCREENSHOT_DIR) {
    const dir = process.env.WAE_CJK_EMPHASIS_SCREENSHOT_DIR
    await page.locator('.superdoc-page').nth(0).scrollIntoViewIfNeeded()
    await page.waitForTimeout(200)
    await page.locator('.superdoc-page').nth(0).screenshot({ path: `${dir}/cjk-emphasis-page1.png` })
    await page.evaluate(() => {
      const p2 = document.querySelectorAll<HTMLElement>('.superdoc-page')[1]
      p2?.scrollIntoView({ block: 'start' })
    })
    await page.waitForTimeout(300)
    await page.locator('.superdoc-page').nth(1).screenshot({ path: `${dir}/cjk-emphasis-page2.png` })
  }

  // 2. Print media verification
  await page.emulateMedia({ media: 'print' })
  await page.waitForTimeout(200)
  const printInspection = await inspectRenderedEastAsianStyles(page)
  assertEastAsianStyles(printInspection)
  await page.emulateMedia({ media: 'screen' })
  await page.waitForTimeout(200)

  // 3. Round-trip save (Ctrl+S) XML preservation check
  await page.locator('.superdoc-page').nth(0).scrollIntoViewIfNeeded()
  await page.waitForTimeout(200)
  await page.keyboard.press('Control+s')
  await page.waitForTimeout(1200)

  const savedWrites = await page.evaluate(() => {
    return (window as unknown as { __WAE_SAVED_WRITES__: number[][] }).__WAE_SAVED_WRITES__
  })
  expect(savedWrites.length).toBeGreaterThanOrEqual(1)

  const savedBytes = Uint8Array.from(savedWrites[savedWrites.length - 1])
  const savedZip = await JSZip.loadAsync(savedBytes)
  const savedDocXml = await savedZip.file('word/document.xml')?.async('string')
  expect(savedDocXml).toBeTruthy()
  expect(savedDocXml).toContain('<w:em w:val="dot"')
  expect(savedDocXml).toContain('<w:em w:val="circle"')
  expect(savedDocXml).toContain('<w:em w:val="comma"')
  expect(savedDocXml).toContain('<w:em w:val="underDot"')
  expect(savedDocXml).toContain('<w:eastAsianLayout')
  expect(savedDocXml).toContain('w:vert="1"')
  expect(savedDocXml).toContain('w:combine="1"')
  expect(savedDocXml).toContain('w:combineBrackets="round"')
  expect(savedDocXml).toContain('<w:bdr')
  expect(savedDocXml).toContain('DC2626')
  expect(savedDocXml).toContain('D9E1F2')

  // 4. Reopen saved DOCX and verify all computed styles survive round-trip
  const reopenedPage = await context.newPage()
  await installWordMock(reopenedPage, savedBytes, 'cjk-emphasis-layout-reopened.docx')
  await reopenedPage.setViewportSize({ width: 1366, height: 900 })
  await reopenedPage.goto('/')
  await reopenedPage.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await reopenedPage.waitForTimeout(800)
  await hydrateAllPages(reopenedPage)

  const reopenedInspection = await inspectRenderedEastAsianStyles(reopenedPage)
  assertEastAsianStyles(reopenedInspection)
  await reopenedPage.close()
})
