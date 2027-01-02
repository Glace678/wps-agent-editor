import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

async function createDocGridLayoutDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  const longCjkText = '中华人民共和国国家标准公文格式排布一致性测试文档网格字符间距每行字数验证示例段落内容继续延伸以确保自动换行准确无误'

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
        <w:p>
          <w:pPr><w:spacing w:line="240" w:lineRule="auto"/></w:pPr>
          <w:r>
            <w:rPr><w:sz w:val="56"/><w:szCs w:val="56"/></w:rPr>
            <w:t>GRID28PT显式单倍行距大号字吸附</w:t>
          </w:r>
        </w:p>
        <w:p>
          <w:pPr><w:snapToGrid w:val="0"/><w:spacing w:line="240" w:lineRule="auto"/></w:pPr>
          <w:r>
            <w:rPr><w:sz w:val="56"/><w:szCs w:val="56"/></w:rPr>
            <w:t>NOGRID28PT禁用网格吸附对照</w:t>
          </w:r>
        </w:p>
        <w:p>
          <w:pPr><w:spacing w:line="240" w:lineRule="auto"/></w:pPr>
          <w:r><w:t>CHARGRID_ON:${longCjkText}</w:t></w:r>
        </w:p>
        <w:p>
          <w:pPr><w:snapToGrid w:val="0"/><w:spacing w:line="240" w:lineRule="auto"/></w:pPr>
          <w:r><w:t>CHARGRID_OFF:${longCjkText}</w:t></w:r>
        </w:p>
        <w:sectPr>
          <w:pgSz w:w="11906" w:h="16838"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
          <w:docGrid w:type="linesAndChars" w:linePitch="560" w:charSpace="12288"/>
        </w:sectPr>
      </w:body>
    </w:document>`)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr>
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
          openFiles: [{ path: '/mock/docgrid-layout.docx', grantId: 'word-grant' }],
          activeFile: '/mock/docgrid-layout.docx',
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

test('document grid snaps explicit auto 240 large-font line height and applies charSpace to CJK runs', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await createDocGridLayoutDocx()
  await installWordDesktopMock(page, docxBytes)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(800)

  const metrics = await page.evaluate(() => {
    const pageEl = document.querySelector<HTMLElement>('.superdoc-page')
    if (!pageEl) return null

    const lines = Array.from(pageEl.querySelectorAll<HTMLElement>('.superdoc-line')).map((lineEl) => {
      const rect = lineEl.getBoundingClientRect()
      const text = (lineEl.textContent ?? '').trim()
      const spans = Array.from(lineEl.querySelectorAll<HTMLElement>('span')).map((s) => ({
        text: s.textContent ?? '',
        letterSpacing: s.style.letterSpacing || '',
      }))
      return {
        text,
        height: rect.height,
        styleHeight: Number.parseFloat(lineEl.style.height || '0'),
        spans,
      }
    })
    return { lines }
  })

  expect(metrics).not.toBeNull()
  const lines = metrics!.lines

  const grid28Line = lines.find((l) => l.text.includes('GRID28PT'))
  const noGrid28Line = lines.find((l) => l.text.includes('NOGRID28PT'))
  expect(grid28Line).toBeTruthy()
  expect(noGrid28Line).toBeTruthy()

  // linePitch = 560 twips = 37.333px -> 28pt (37.333px * 1.15 = 42.93px) snaps to 2 * linePitch = 74.67px
  const gridHeight = grid28Line!.styleHeight || grid28Line!.height
  const noGridHeight = noGrid28Line!.styleHeight || noGrid28Line!.height
  expect(gridHeight).toBeGreaterThan(70)
  expect(gridHeight).toBeLessThan(80)
  // snapToGrid="0" must stay at normal ~42.9px (not snapped to 74.7px)
  expect(noGridHeight).toBeGreaterThan(38)
  expect(noGridHeight).toBeLessThan(55)
  expect(gridHeight - noGridHeight).toBeGreaterThan(20)

  // charSpace = 12288 / 4096 pt = 3pt = 4px on CJK spans, while Latin prefix has no letterSpacing
  const charGridOnLine = lines.find((l) => l.text.startsWith('CHARGRID_ON:'))
  const charGridOffLine = lines.find((l) => l.text.startsWith('CHARGRID_OFF:'))
  expect(charGridOnLine).toBeTruthy()
  expect(charGridOffLine).toBeTruthy()

  const onLatinSpan = charGridOnLine!.spans.find((s) => s.text.includes('CHARGRID_ON:'))
  const onCjkSpan = charGridOnLine!.spans.find((s) => /[\u4E00-\u9FFF]/.test(s.text))
  expect(onLatinSpan?.letterSpacing ?? '').toBe('')
  expect(Number.parseFloat(onCjkSpan?.letterSpacing || '0')).toBeCloseTo(4, 1)

  const offCjkSpan = charGridOffLine!.spans.find((s) => /[\u4E00-\u9FFF]/.test(s.text))
  expect(offCjkSpan?.letterSpacing ?? '').toBe('')

  // With +4px charSpace per CJK glyph, fewer CJK characters fit on the first line than with snapToGrid="0"
  const countCjk = (str: string) => (str.match(/[\u4E00-\u9FFF]/g) ?? []).length
  const onFirstLineCjk = countCjk(charGridOnLine!.text)
  const offFirstLineCjk = countCjk(charGridOffLine!.text)
  expect(onFirstLineCjk).toBeGreaterThan(5)
  expect(offFirstLineCjk).toBeGreaterThan(onFirstLineCjk)
})
