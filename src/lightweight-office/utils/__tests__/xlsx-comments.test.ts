import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import type { Cell, Sheet } from '@fortune-sheet/core'

type TestPs = NonNullable<Cell['ps']> & {
  author?: string
  richText?: ExcelJS.RichText[]
}
import {
  applyCommentsToCelldata,
  applyFortuneCellComment,
  extractFortuneCommentExportPatch,
  extractXlsxCommentMetadata,
  patchCommentsInXlsxBuffer,
} from '../xlsx-comments'
import { sheetsToXlsxBuffer, xlsxBufferToSheets } from '../xlsx-convert'

type TestCommentSpec = {
  ref: string
  author?: string
  visible?: boolean
  runs?: Array<{
    text: string
    rPr?: string
  }>
  plainText?: string
}

type TestSheetSpec =
  | { kind: 'chartsheet'; name: string }
  | {
      kind: 'worksheet'
      name: string
      cells?: Record<string, string | number>
      comments?: TestCommentSpec[]
    }

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function refToRowCol(ref: string): { r: number; c: number } {
  const match = /^([A-Z]+)(\d+)$/i.exec(ref)
  assert.ok(match, `Invalid cell ref: ${ref}`)
  let col = 0
  for (const ch of match[1].toUpperCase()) {
    col = col * 26 + (ch.charCodeAt(0) - 64)
  }
  return { r: Number.parseInt(match[2], 10) - 1, c: col - 1 }
}

/**
 * Build a minimal valid OOXML .xlsx buffer with optional chartsheets,
 * worksheets, comments XML (with authors and rich-text <rPr>), and VML drawing.
 */
async function buildCustomXlsxBuffer(sheets: TestSheetSpec[]): Promise<ArrayBuffer> {
  const zip = new JSZip()

  const contentTypesOverrides: string[] = [
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
  ]
  const workbookSheetsXml: string[] = []
  const workbookRelsXml: string[] = [
    '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
  ]

  let sheetId = 1
  let chartsheetNum = 0
  let worksheetNum = 0
  let commentPartNum = 0

  for (const spec of sheets) {
    const rId = `rId${sheetId}`
    workbookSheetsXml.push(
      `<sheet name="${escapeXml(spec.name)}" sheetId="${sheetId}" r:id="${rId}"/>`,
    )
    sheetId += 1

    if (spec.kind === 'chartsheet') {
      chartsheetNum += 1
      const target = `chartsheets/sheet${chartsheetNum}.xml`
      workbookRelsXml.push(
        `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chartsheet" Target="${target}"/>`,
      )
      contentTypesOverrides.push(
        `<Override PartName="/xl/${target}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.chartsheet+xml"/>`,
      )
      zip.file(
        `xl/${target}`,
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
          + '<chartsheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>',
      )
      continue
    }

    worksheetNum += 1
    const target = `worksheets/sheet${worksheetNum}.xml`
    workbookRelsXml.push(
      `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${target}"/>`,
    )
    contentTypesOverrides.push(
      `<Override PartName="/xl/${target}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    )

    // Group cells by row number for <sheetData>
    const rowsMap = new Map<number, Array<{ ref: string; value: string | number }>>()
    for (const [ref, value] of Object.entries(spec.cells ?? {})) {
      const { r } = refToRowCol(ref)
      const rowNum = r + 1
      const rowCells = rowsMap.get(rowNum) ?? []
      rowCells.push({ ref: ref.toUpperCase(), value })
      rowsMap.set(rowNum, rowCells)
    }
    const rowsXml = Array.from(rowsMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([rowNum, cells]) => {
        const cellsXml = cells.map(({ ref, value }) => {
          if (typeof value === 'number') {
            return `<c r="${ref}"><v>${value}</v></c>`
          }
          return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(value)}</t></is></c>`
        }).join('')
        return `<row r="${rowNum}">${cellsXml}</row>`
      })
      .join('')

    const comments = spec.comments ?? []
    let legacyDrawingXml = ''
    if (comments.length > 0) {
      commentPartNum += 1
      const commentsTarget = `../comments${commentPartNum}.xml`
      const vmlTarget = `../drawings/vmlDrawing${commentPartNum}.vml`
      legacyDrawingXml = '<legacyDrawing r:id="rIdVml"/>'

      contentTypesOverrides.push(
        `<Override PartName="/xl/comments${commentPartNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml"/>`,
      )

      zip.file(
        `xl/worksheets/_rels/sheet${worksheetNum}.xml.rels`,
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
          + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
          + `<Relationship Id="rIdComments" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="${commentsTarget}"/>`
          + `<Relationship Id="rIdVml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/vmlDrawing" Target="${vmlTarget}"/>`
          + '</Relationships>',
      )

      const authors: string[] = []
      const authorIndex = new Map<string, number>()
      const getAuthorId = (name: string): number => {
        const existing = authorIndex.get(name)
        if (existing !== undefined) return existing
        const id = authors.length
        authors.push(name)
        authorIndex.set(name, id)
        return id
      }

      const commentXmlItems = comments.map((comment) => {
        const authorId = getAuthorId(comment.author ?? 'Author')
        let textInner: string
        if (comment.runs && comment.runs.length > 0) {
          textInner = comment.runs.map((run) => {
            const rPrXml = run.rPr ? `<rPr>${run.rPr}</rPr>` : ''
            return `<r>${rPrXml}<t xml:space="preserve">${escapeXml(run.text)}</t></r>`
          }).join('')
        } else {
          textInner = `<t>${escapeXml(comment.plainText ?? '')}</t>`
        }
        return `<comment ref="${comment.ref.toUpperCase()}" authorId="${authorId}"><text>${textInner}</text></comment>`
      }).join('')

      const authorsXml = authors.map((a) => `<author>${escapeXml(a)}</author>`).join('')
      zip.file(
        `xl/comments${commentPartNum}.xml`,
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
          + '<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
          + `<authors>${authorsXml}</authors>`
          + `<commentList>${commentXmlItems}</commentList>`
          + '</comments>',
      )

      const vmlShapes = comments.map((comment, idx) => {
        const { r, c } = refToRowCol(comment.ref)
        const visStyle = comment.visible ? 'visibility:visible' : 'visibility:hidden'
        const visTag = comment.visible ? '<x:Visible/>' : ''
        return (
          `<v:shape id="_x0000_s${1025 + idx}" style="position:absolute;${visStyle}">`
          + `<x:ClientData ObjectType="Note"><x:Row>${r}</x:Row><x:Column>${c}</x:Column>${visTag}</x:ClientData>`
          + '</v:shape>'
        )
      }).join('')

      zip.file(
        `xl/drawings/vmlDrawing${commentPartNum}.vml`,
        '<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel">'
          + vmlShapes
          + '</xml>',
      )
    }

    zip.file(
      `xl/${target}`,
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
        + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        + `<sheetData>${rowsXml}</sheetData>`
        + legacyDrawingXml
        + '</worksheet>',
    )
  }

  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Default Extension="vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing"/>'
      + contentTypesOverrides.join('')
      + '</Types>',
  )

  zip.file(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
      + '</Relationships>',
  )

  zip.file(
    'xl/workbook.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
      + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
      + `<sheets>${workbookSheetsXml.join('')}</sheets>`
      + '</workbook>',
  )

  zip.file(
    'xl/_rels/workbook.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + workbookRelsXml.join('')
      + '</Relationships>',
  )

  zip.file(
    'xl/styles.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>'
      + '<fills count="1"><fill><patternFill patternType="none"/></fill></fills>'
      + '<borders count="1"><border/></borders>'
      + '<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellXfs>'
      + '</styleSheet>',
  )

  return zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
}

async function testCase08ChartsheetAuthorAndRichTextRoundTrip(): Promise<void> {
  const inputBuffer = await buildCustomXlsxBuffer([
    { kind: 'chartsheet', name: 'Chart1' },
    {
      kind: 'worksheet',
      name: 'Data',
      cells: { A1: 'Header' },
      comments: [
        {
          ref: 'B2',
          author: 'Alice',
          visible: true,
          runs: [
            { text: 'Alert: ', rPr: '<b/><color rgb="FFFF0000"/><sz val="11"/><rFont val="Calibri"/>' },
            { text: 'Check B2', rPr: '<i/><sz val="10"/>' },
          ],
        },
      ],
    },
  ])

  // 1. Metadata extraction must skip Chart1 and index Data at 0.
  const metadata = await extractXlsxCommentMetadata(inputBuffer)
  assert.equal(metadata.visibleCommentsBySheet.has(1), false, 'Chartsheet must not shift visible comment index to 1')
  assert.equal(metadata.visibleCommentsBySheet.get(0)?.has('1_1'), true, 'Data B2 must be visible at worksheet index 0')
  const fallback0 = metadata.fallbackCommentsBySheet.get(0)
  assert.ok(fallback0 && fallback0.length === 1, 'Data B2 fallback comment must map to worksheet index 0')
  assert.equal(fallback0[0].r, 1)
  assert.equal(fallback0[0].c, 1)
  assert.equal(fallback0[0].value, 'Alert: Check B2')
  assert.equal(fallback0[0].isShow, true)
  assert.equal(fallback0[0].author, 'Alice')
  assert.equal(fallback0[0].richText?.length, 2)
  assert.equal(fallback0[0].richText?.[0].font?.bold, true)
  assert.equal(fallback0[0].richText?.[0].font?.color?.argb, 'FFFF0000')
  assert.equal(fallback0[0].richText?.[1].font?.italic, true)

  // 2. Full import via xlsxBufferToSheets must preserve B2 comment on Data with isShow, author, and richText.
  const sheets = await xlsxBufferToSheets(inputBuffer)
  assert.equal(sheets.length, 1)
  assert.equal(sheets[0].name, 'Data')
  const b2 = sheets[0].celldata?.find((cell) => cell.r === 1 && cell.c === 1)
  assert.ok(b2?.v?.ps, 'B2 comment must be preserved on Data sheet')
  assert.equal(b2.v.ps.value, 'Alert: Check B2')
  assert.equal(b2.v.ps.isShow, true)
  const psExt = b2.v.ps as TestPs
  assert.equal(psExt.author, 'Alice')
  assert.equal(psExt.richText?.length, 2)

  // 3. Round-trip export must preserve <author>Alice</author>, <b/>, <color rgb="FFFF0000"/>, and VML visibility.
  const exportedBuffer = await sheetsToXlsxBuffer(sheets)
  const exportedZip = await JSZip.loadAsync(exportedBuffer)
  const commentsXml = await exportedZip.file('xl/comments1.xml')?.async('string')
  assert.ok(commentsXml, 'Exported workbook must contain xl/comments1.xml')
  assert.match(commentsXml, /<author>Alice<\/author>/, 'Exported comments XML must preserve author Alice')
  assert.doesNotMatch(commentsXml, /<author>Author<\/author>/, 'Exported comments XML must not retain unused default Author')
  assert.match(commentsXml, /<b\s*\/>/, 'Exported comments XML must preserve bold <b/>')
  assert.match(commentsXml, /<color\s+rgb="FFFF0000"\s*\/>/, 'Exported comments XML must preserve red color')
  assert.match(commentsXml, /<i\s*\/>/, 'Exported comments XML must preserve italic <i/>')

  const vmlXml = await exportedZip.file('xl/drawings/vmlDrawing1.vml')?.async('string')
  assert.ok(vmlXml, 'Exported workbook must contain VML drawing')
  assert.match(vmlXml, /<x:Visible\/>/, 'Exported VML must keep B2 comment visible')
  assert.match(vmlXml, /visibility:visible/i, 'Exported VML style must be visibility:visible')
}

async function testMultipleChartsheetsBeforeAndBetweenWorksheets(): Promise<void> {
  const inputBuffer = await buildCustomXlsxBuffer([
    { kind: 'chartsheet', name: 'Chart1' },
    { kind: 'chartsheet', name: 'Chart2' },
    {
      kind: 'worksheet',
      name: 'FirstData',
      cells: { A1: 'One' },
      comments: [{ ref: 'A1', author: 'Carol', visible: true, plainText: 'Note on FirstData' }],
    },
    { kind: 'chartsheet', name: 'Chart3' },
    {
      kind: 'worksheet',
      name: 'SecondData',
      cells: { C3: 'Two' },
      comments: [{ ref: 'C3', author: 'Dave', visible: false, plainText: 'Note on SecondData' }],
    },
  ])

  const metadata = await extractXlsxCommentMetadata(inputBuffer)
  assert.equal(metadata.fallbackCommentsBySheet.get(0)?.[0]?.value, 'Note on FirstData')
  assert.equal(metadata.fallbackCommentsBySheet.get(0)?.[0]?.author, 'Carol')
  assert.equal(metadata.visibleCommentsBySheet.get(0)?.has('0_0'), true)
  assert.equal(metadata.fallbackCommentsBySheet.get(1)?.[0]?.value, 'Note on SecondData')
  assert.equal(metadata.fallbackCommentsBySheet.get(1)?.[0]?.author, 'Dave')
  assert.equal(metadata.fallbackCommentsBySheet.has(2), false)
  assert.equal(metadata.fallbackCommentsBySheet.has(3), false)

  const sheets = await xlsxBufferToSheets(inputBuffer)
  assert.equal(sheets.length, 2)
  assert.equal(sheets[0].celldata?.find((c) => c.r === 0 && c.c === 0)?.v?.ps?.isShow, true)
  assert.equal(sheets[1].celldata?.find((c) => c.r === 2 && c.c === 2)?.v?.ps?.value, 'Note on SecondData')
}

async function testMultipleAuthorsDeduplicationAndXmlEscaping(): Promise<void> {
  const inputBuffer = await buildCustomXlsxBuffer([
    {
      kind: 'worksheet',
      name: 'MultiAuthor',
      cells: { A1: 'v1', B1: 'v2', C1: 'v3' },
      comments: [
        { ref: 'A1', author: 'Alice & Co', plainText: 'First' },
        { ref: 'B1', author: 'Bob <QA>', plainText: 'Second' },
        { ref: 'C1', author: 'Alice & Co', plainText: 'Third' },
      ],
    },
  ])

  const sheets = await xlsxBufferToSheets(inputBuffer)
  // Also add a brand new comment with no explicit author to ensure default Author is preserved alongside explicit ones.
  sheets[0].celldata?.push({
    r: 3,
    c: 0,
    v: {
      v: 'v4',
      m: 'v4',
      ps: {
        left: null,
        top: null,
        width: null,
        height: null,
        value: 'Fourth (no author)',
        isShow: false,
      },
    },
  })

  const exportedBuffer = await sheetsToXlsxBuffer(sheets)
  const reimportedMeta = await extractXlsxCommentMetadata(exportedBuffer)
  const comments = reimportedMeta.fallbackCommentsBySheet.get(0) ?? []
  const byCoord = new Map(comments.map((c) => [`${c.r}_${c.c}`, c]))

  assert.equal(byCoord.get('0_0')?.author, 'Alice & Co')
  assert.equal(byCoord.get('0_1')?.author, 'Bob <QA>')
  assert.equal(byCoord.get('0_2')?.author, 'Alice & Co')
  assert.equal(byCoord.get('3_0')?.author, 'Author')

  // Ensure <authors> deduplicated 'Alice & Co' (3 unique authors total: Alice & Co, Bob <QA>, Author).
  const exportedZip = await JSZip.loadAsync(exportedBuffer)
  const commentsXml = await exportedZip.file('xl/comments1.xml')?.async('string')
  assert.ok(commentsXml)
  const authorMatches = commentsXml.match(/<author>[\s\S]*?<\/author>/g) ?? []
  assert.equal(authorMatches.length, 3, `Expected 3 deduplicated <author> entries, got ${authorMatches.length}`)
  assert.ok(commentsXml.includes('<author>Alice &amp; Co</author>'))
  assert.ok(commentsXml.includes('<author>Bob &lt;QA&gt;</author>'))
}

async function testRichTextFormattingAndPlainTextFallbackAfterEdit(): Promise<void> {
  const inputBuffer = await buildCustomXlsxBuffer([
    {
      kind: 'worksheet',
      name: 'RichSheet',
      cells: { A1: 'Styled', A2: 'Edited' },
      comments: [
        {
          ref: 'A1',
          author: 'Eve',
          runs: [
            {
              text: 'All styles',
              rPr: '<b/><i/><u val="double"/><strike/><sz val="14"/><rFont val="Arial"/><color rgb="FF00AA00"/>',
            },
          ],
        },
        {
          ref: 'A2',
          author: 'Eve',
          runs: [
            { text: 'Original bold', rPr: '<b/><color rgb="FFFF0000"/>' },
          ],
        },
      ],
    },
  ])

  const sheets = await xlsxBufferToSheets(inputBuffer)
  // Simulate user editing A2's comment text in FortuneSheet.
  const a2 = sheets[0].celldata?.find((c) => c.r === 1 && c.c === 0)
  assert.ok(a2?.v?.ps)
  a2.v.ps.value = 'User edited plain text'

  const exportedBuffer = await sheetsToXlsxBuffer(sheets)
  const exportedZip = await JSZip.loadAsync(exportedBuffer)
  const commentsXml = await exportedZip.file('xl/comments1.xml')?.async('string')
  assert.ok(commentsXml)

  // A1 keeps all rich-text formatting.
  const a1Match = /<comment\b[^>]*ref="A1"[^>]*>([\s\S]*?)<\/comment>/.exec(commentsXml)
  assert.ok(a1Match, 'A1 comment must exist in exported XML')
  assert.match(a1Match[1], /<b\s*\/>/)
  assert.match(a1Match[1], /<i\s*\/>/)
  assert.match(a1Match[1], /<u\s+val="double"\s*\/>/)
  assert.match(a1Match[1], /<strike\s*\/>/)
  assert.match(a1Match[1], /<sz\s+val="14"\s*\/>/)
  assert.match(a1Match[1], /<rFont\s+val="Arial"\s*\/>/)
  assert.match(a1Match[1], /<color\s+rgb="FF00AA00"\s*\/>/)

  // A2 falls back to the edited plain text without stale bold/red formatting.
  const a2Match = /<comment\b[^>]*ref="A2"[^>]*>([\s\S]*?)<\/comment>/.exec(commentsXml)
  assert.ok(a2Match, 'A2 comment must exist in exported XML')
  assert.ok(a2Match[1].includes('User edited plain text'))
  assert.doesNotMatch(a2Match[1], /Original bold/)
  assert.doesNotMatch(a2Match[1], /<b\s*\/>/)
  assert.doesNotMatch(a2Match[1], /FFFF0000/)
}

async function testApplyCommentsToCelldataMergesExistingPs(): Promise<void> {
  const celldata: NonNullable<Sheet['celldata']> = [
    {
      r: 0,
      c: 0,
      v: {
        v: 'val',
        m: 'val',
        ps: {
          left: null,
          top: null,
          width: null,
          height: null,
          value: 'Hello',
          isShow: true,
        },
      },
    },
  ]

  applyCommentsToCelldata(celldata, [
    {
      r: 0,
      c: 0,
      value: 'Hello',
      author: 'Alice',
      richText: [{ text: 'Hello', font: { bold: true } }],
    },
  ])

  const ps = celldata[0].v?.ps as TestPs | undefined
  assert.equal(ps?.author, 'Alice')
  assert.equal(ps?.richText?.length, 1)
  assert.equal(ps?.richText?.[0]?.font?.bold, true)
  assert.equal(ps?.isShow, true)
}

async function testPendingAuthorsClearedOnError(): Promise<void> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Sheet1')
  const cell = ws.getCell('A1')
  const tempPs: TestPs = {
    left: null,
    top: null,
    width: null,
    height: null,
    value: 'Temp note',
    isShow: false,
    author: 'LeakedAuthor',
  }
  const tempCell: Cell = {
    v: 'x',
    ps: tempPs,
  }
  applyFortuneCellComment(cell, tempCell)
  const patch = extractFortuneCommentExportPatch(tempCell)
  assert.ok(patch && patch.author === 'LeakedAuthor')

  // Force patchCommentsInXlsxBuffer to fail on a corrupt buffer.
  const corruptBuffer = new Uint8Array([1, 2, 3, 4]).buffer
  const patchesBySheetId = new Map([[ws.id, new Map([['0_0', patch]])]])
  await assert.rejects(
    () => patchCommentsInXlsxBuffer(patchesBySheetId, corruptBuffer),
  )

  // Next export with plain comment (no author) must NOT inherit LeakedAuthor.
  const cleanSheet: Sheet = {
    name: 'Clean',
    id: 'sheet_0',
    row: 84,
    column: 60,
    status: 1,
    celldata: [
      {
        r: 0,
        c: 0,
        v: {
          v: 'ok',
          m: 'ok',
          ps: {
            left: null,
            top: null,
            width: null,
            height: null,
            value: 'Plain note',
            isShow: false,
          },
        },
      },
    ],
  }
  const cleanBuffer = await sheetsToXlsxBuffer([cleanSheet])
  const cleanZip = await JSZip.loadAsync(cleanBuffer)
  const commentsXml = await cleanZip.file('xl/comments1.xml')?.async('string')
  assert.ok(commentsXml)
  assert.doesNotMatch(commentsXml, /LeakedAuthor/)
  assert.match(commentsXml, /<author>Author<\/author>/)
}

async function main(): Promise<void> {
  await testCase08ChartsheetAuthorAndRichTextRoundTrip()
  await testMultipleChartsheetsBeforeAndBetweenWorksheets()
  await testMultipleAuthorsDeduplicationAndXmlEscaping()
  await testRichTextFormattingAndPlainTextFallbackAfterEdit()
  await testApplyCommentsToCelldataMergesExistingPs()
  await testPendingAuthorsClearedOnError()
  console.log('xlsx-comments.test.ts: all tests passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
