import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

async function createEastAsianEmphasisAndLayoutDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  const bodyXml = `
    <w:p>
      <w:r><w:t>中文重点标注：</w:t></w:r>
      <w:r>
        <w:rPr><w:em w:val="dot"/></w:rPr>
        <w:t>实心圆点着重号</w:t>
      </w:r>
      <w:r><w:t>、</w:t></w:r>
      <w:r>
        <w:rPr><w:em w:val="circle"/></w:rPr>
        <w:t>空心圆圈着重</w:t>
      </w:r>
      <w:r><w:t>、</w:t></w:r>
      <w:r>
        <w:rPr><w:em w:val="comma"/></w:rPr>
        <w:t>顿号芝麻着重</w:t>
      </w:r>
      <w:r><w:t>、</w:t></w:r>
      <w:r>
        <w:rPr><w:em w:val="underDot"/></w:rPr>
        <w:t>下方圆点强调</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:r><w:t>字符边框与底纹协同：</w:t></w:r>
      <w:r>
        <w:rPr>
          <w:bdr w:val="single" w:sz="12" w:space="1" w:color="C00000"/>
          <w:shd w:val="clear" w:color="auto" w:fill="D9E1F2"/>
        </w:rPr>
        <w:t>红框蓝底条款</w:t>
      </w:r>
      <w:r><w:t> 以及 </w:t></w:r>
      <w:r>
        <w:rPr>
          <w:bdr w:val="dashed" w:sz="8" w:space="0" w:color="1D4ED8"/>
        </w:rPr>
        <w:t>蓝色虚线边框</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:r><w:t>双行合一示例：</w:t></w:r>
      <w:r>
        <w:rPr>
          <w:eastAsianLayout w:id="1" w:combine="1" w:combineBrackets="round"/>
        </w:rPr>
        <w:t>双行合一</w:t>
      </w:r>
      <w:r><w:t> 与方括号 </w:t></w:r>
      <w:r>
        <w:rPr>
          <w:eastAsianLayout w:id="2" w:combine="1" w:combineBrackets="square"/>
        </w:rPr>
        <w:t>注释文本</w:t>
      </w:r>
      <w:r><w:t> 正常后续正文。</w:t></w:r>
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
      <w:r><w:t>竖排公文日期：</w:t></w:r>
      <w:r>
        <w:rPr>
          <w:eastAsianLayout w:id="3" w:vert="1" w:vertCompress="1"/>
        </w:rPr>
        <w:t>2026</w:t>
      </w:r>
      <w:r><w:t>年</w:t></w:r>
      <w:r>
        <w:rPr>
          <w:em w:val="dot"/>
        </w:rPr>
        <w:t>重点竖排词</w:t>
      </w:r>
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
            <w:sz w:val="24"/>
            <w:szCs w:val="24"/>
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

async function installWordMock(page: Page, docxBytes: Uint8Array): Promise<void> {
  const bytes = Array.from(docxBytes)
  await page.addInitScript((rawBytes: number[]) => {
    const savedWrites: number[][] = []
    Object.assign(window, {
      __WAE_SAVED_WRITES__: savedWrites,
      __WAE_CURRENT_DOCX_BYTES__: rawBytes,
    })

    const getActiveBytes = (): number[] => {
      const current = (window as unknown as { __WAE_CURRENT_DOCX_BYTES__?: number[] }).__WAE_CURRENT_DOCX_BYTES__
      return current ?? rawBytes
    }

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
          openFiles: [{ path: '/mock/cjk-emphasis-ea-layout.docx', grantId: 'word-grant' }],
          activeFile: '/mock/cjk-emphasis-ea-layout.docx',
        }
      }
      if (command === 'files_stat') {
        const active = getActiveBytes()
        return {
          exists: true,
          size: savedWrites.length > 0 ? savedWrites[savedWrites.length - 1].length : active.length,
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
          Uint8Array.from(getActiveBytes()),
        )
      }
      if (command === 'documents_read_file') return Uint8Array.from(getActiveBytes())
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
  }, bytes)
}

async function scrollAndHydratePages(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const scroller = document.querySelector<HTMLElement>('.superdoc-pages-scroll, .superdoc-scroll-container, [data-superdoc-scroll]')
      ?? document.querySelector<HTMLElement>('.superdoc-page')?.parentElement?.parentElement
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

async function inspectRenderedStyles(page: Page) {
  return page.evaluate(() => {
    const runs = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-text-run'))
    const findRun = (needle: string) => runs.find((el) => (el.textContent ?? '').includes(needle)) ?? null

    const inspectRun = (el: HTMLElement | null) => {
      if (!el) return null
      const cs = getComputedStyle(el)
      const rect = el.getBoundingClientRect()
      return {
        text: el.textContent ?? '',
        textEmphasisStyle: cs.textEmphasisStyle,
        textEmphasisPosition: cs.textEmphasisPosition,
        textCombineUpright: cs.textCombineUpright,
        writingMode: cs.writingMode,
        display: cs.display,
        fontSize: parseFloat(cs.fontSize),
        borderTopWidth: cs.borderTopWidth,
        borderTopStyle: cs.borderTopStyle,
        borderTopColor: cs.borderTopColor,
        boxSizing: cs.boxSizing,
        backgroundColor: cs.backgroundColor,
        dataset: { ...el.dataset },
        width: Math.round(rect.width * 10) / 10,
        height: Math.round(rect.height * 10) / 10,
      }
    }

    const combineRoundEl = runs.find((el) => el.dataset.eastAsianCombine === 'true' && el.dataset.eastAsianCombineBrackets === 'round') ?? null
    const combineSquareEl = runs.find((el) => el.dataset.eastAsianCombine === 'true' && el.dataset.eastAsianCombineBrackets === 'square') ?? null

    const inspectCombine = (el: HTMLElement | null) => {
      if (!el) return null
      const linesWrap = el.querySelector<HTMLElement>('.superdoc-east-asian-combine-lines')
      const lines = Array.from(el.querySelectorAll<HTMLElement>('.superdoc-east-asian-combine-line')).map((n) => n.textContent ?? '')
      const openBracket = el.querySelector<HTMLElement>('[data-combine-bracket="open"]')?.textContent ?? null
      const closeBracket = el.querySelector<HTMLElement>('[data-combine-bracket="close"]')?.textContent ?? null
      return {
        base: inspectRun(el),
        hasLinesWrap: Boolean(linesWrap),
        linesWrapDisplay: linesWrap ? getComputedStyle(linesWrap).display : null,
        linesWrapFlexDirection: linesWrap ? getComputedStyle(linesWrap).flexDirection : null,
        linesWrapFontSize: linesWrap ? parseFloat(getComputedStyle(linesWrap).fontSize) : null,
        lines,
        openBracket,
        closeBracket,
      }
    }

    return {
      pageCount: document.querySelectorAll('.superdoc-page').length,
      emDot: inspectRun(findRun('实心圆点着重号')),
      emCircle: inspectRun(findRun('空心圆圈着重')),
      emComma: inspectRun(findRun('顿号芝麻着重')),
      emUnderDot: inspectRun(findRun('下方圆点强调')),
      borderAndShading: inspectRun(findRun('红框蓝底条款')),
      borderDashed: inspectRun(findRun('蓝色虚线边框')),
      combineRound: inspectCombine(combineRoundEl),
      combineSquare: inspectCombine(combineSquareEl),
      vertTateChuYoko: inspectRun(findRun('2026')),
      vertEmDot: inspectRun(findRun('重点竖排词')),
    }
  })
}

function assertRenderedStyles(inspection: Awaited<ReturnType<typeof inspectRenderedStyles>>): void {
  expect(inspection.pageCount).toBe(2)

  // Emphasis marks (w:em)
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

  // Character border (w:bdr) + character shading (w:shd) together
  expect(inspection.borderAndShading).not.toBeNull()
  expect(parseFloat(inspection.borderAndShading!.borderTopWidth)).toBeGreaterThanOrEqual(1.5)
  expect(inspection.borderAndShading!.borderTopStyle).toBe('solid')
  expect(inspection.borderAndShading!.borderTopColor).toBe('rgb(192, 0, 0)')
  expect(inspection.borderAndShading!.boxSizing).toBe('border-box')
  expect(inspection.borderAndShading!.backgroundColor).toBe('rgb(217, 225, 242)')

  // Dashed character border
  expect(inspection.borderDashed).not.toBeNull()
  expect(parseFloat(inspection.borderDashed!.borderTopWidth)).toBeGreaterThanOrEqual(1)
  expect(inspection.borderDashed!.borderTopStyle).toBe('dashed')
  expect(inspection.borderDashed!.borderTopColor).toBe('rgb(29, 78, 216)')

  // Two-lines-in-one (w:eastAsianLayout w:combine="1" w:combineBrackets="round" / "square")
  expect(inspection.combineRound).not.toBeNull()
  expect(inspection.combineRound!.base!.display).toBe('inline-flex')
  expect(inspection.combineRound!.hasLinesWrap).toBe(true)
  expect(inspection.combineRound!.linesWrapDisplay).toBe('flex')
  expect(inspection.combineRound!.linesWrapFlexDirection).toBe('column')
  expect(inspection.combineRound!.linesWrapFontSize!).toBeLessThan(inspection.combineRound!.base!.fontSize * 0.65)
  expect(inspection.combineRound!.lines).toEqual(['双行', '合一'])
  expect(inspection.combineRound!.openBracket).toBe('(')
  expect(inspection.combineRound!.closeBracket).toBe(')')

  expect(inspection.combineSquare).not.toBeNull()
  expect(inspection.combineSquare!.lines).toEqual(['注释', '文本'])
  expect(inspection.combineSquare!.openBracket).toBe('[')
  expect(inspection.combineSquare!.closeBracket).toBe(']')

  // Vertical tate-chu-yoko (w:eastAsianLayout w:vert="1") and vertical emphasis mark
  expect(inspection.vertTateChuYoko).not.toBeNull()
  expect(inspection.vertTateChuYoko!.writingMode).toBe('vertical-rl')
  expect(inspection.vertTateChuYoko!.textCombineUpright).toBe('all')

  expect(inspection.vertEmDot).not.toBeNull()
  expect(inspection.vertEmDot!.writingMode).toBe('vertical-rl')
  expect(inspection.vertEmDot!.textEmphasisStyle).toContain('dot')
  expect(inspection.vertEmDot!.textEmphasisPosition).toMatch(/under|right/)
}

test('renders East Asian emphasis marks, tate-chu-yoko, warichu combine, and character borders with shading, print fidelity, and save/reopen round-trip', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(120_000))
  const docxBytes = await createEastAsianEmphasisAndLayoutDocx()
  await installWordMock(page, docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(800)
  await scrollAndHydratePages(page)

  // 1. Verify screen rendering
  const screenInspection = await inspectRenderedStyles(page)
  assertRenderedStyles(screenInspection)

  if (process.env.WAE_CJK_EA_SCREENSHOT_DIR) {
    const dir = process.env.WAE_CJK_EA_SCREENSHOT_DIR
    await page.locator('.superdoc-page').nth(0).screenshot({ path: `${dir}/cjk-ea-layout-page1.png` })
    await page.evaluate(() => {
      document.querySelectorAll<HTMLElement>('.superdoc-page')[1]?.scrollIntoView({ block: 'start' })
    })
    await page.waitForTimeout(300)
    await page.locator('.superdoc-page').nth(1).screenshot({ path: `${dir}/cjk-ea-layout-page2.png` })
  }

  // 2. Verify print media emulation preserves all emphasis, layout, and border styles
  await page.emulateMedia({ media: 'print' })
  await page.waitForTimeout(300)
  const printInspection = await inspectRenderedStyles(page)
  assertRenderedStyles(printInspection)
  await page.emulateMedia({ media: 'screen' })
  await page.waitForTimeout(200)

  // 3. Verify save (Ctrl+S) preserves OOXML w:em, w:eastAsianLayout, w:bdr, and w:shd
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
  expect(savedDocXml).toMatch(/<w:eastAsianLayout\b[^>]*w:combine="1"[^>]*w:combineBrackets="round"/)
  expect(savedDocXml).toMatch(/<w:eastAsianLayout\b[^>]*w:combine="1"[^>]*w:combineBrackets="square"/)
  expect(savedDocXml).toMatch(/<w:eastAsianLayout\b[^>]*w:vert="1"/)
  expect(savedDocXml).toMatch(/<w:bdr\b[^>]*w:val="single"[^>]*w:color="C00000"/)
  expect(savedDocXml).toMatch(/<w:bdr\b[^>]*w:val="dashed"[^>]*w:color="1D4ED8"/)
  expect(savedDocXml).toMatch(/<w:shd\b[^>]*w:fill="D9E1F2"/)

  // 4. Verify reopen round-trip with the saved DOCX bytes
  const reopenPage = await page.context().newPage()
  await installWordMock(reopenPage, savedBytes)
  await reopenPage.setViewportSize({ width: 1366, height: 900 })
  await reopenPage.goto('/')
  await reopenPage.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await reopenPage.waitForTimeout(800)
  await scrollAndHydratePages(reopenPage)

  const reopenedInspection = await inspectRenderedStyles(reopenPage)
  assertRenderedStyles(reopenedInspection)
  await reopenPage.close()
})
