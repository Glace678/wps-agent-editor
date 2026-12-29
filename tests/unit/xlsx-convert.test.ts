import test from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import type { Sheet } from '@fortune-sheet/core'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../../src/lightweight-office/utils/xlsx-convert'

function toArrayBuffer(bytes: Uint8Array | ArrayBuffer): ArrayBuffer {
  if (bytes instanceof ArrayBuffer) return bytes
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

test('sheetsToXlsxBuffer preserves formula <f>, cached result <v>, and hyperlinks on formula cells', async () => {
  const sheets: Sheet[] = [
    {
      name: 'Sheet 1',
      id: 'sheet_0',
      order: 0,
      status: 1,
      row: 84,
      column: 60,
      celldata: [
        {
          r: 0,
          c: 0,
          v: {
            f: '=SUM(B1:B2)',
            v: 30,
            m: '30',
            ct: { fa: 'General', t: 'n' },
          },
        },
        {
          r: 1,
          c: 0,
          v: {
            f: '=B1+B2',
            v: 30,
            m: '30',
            ct: { fa: 'General', t: 'n' },
          },
        },
        {
          r: 0,
          c: 1,
          v: { v: 10, m: '10', ct: { fa: 'General', t: 'n' } },
        },
        {
          r: 1,
          c: 1,
          v: { v: 20, m: '20', ct: { fa: 'General', t: 'n' } },
        },
        {
          r: 2,
          c: 0,
          v: { v: 'Plain link', m: 'Plain link', ct: { fa: 'General', t: 'g' } },
        },
      ],
      hyperlink: {
        '0_0': { linkType: 'webpage', linkAddress: 'https://example.com/report?a=1&b=2' },
        '1_0': { linkType: 'cellrange', linkAddress: "'Sheet 2'!B5" },
        '2_0': { linkType: 'webpage', linkAddress: 'https://example.com/plain' },
      },
    },
    {
      name: 'Sheet 2',
      id: 'sheet_1',
      order: 1,
      status: 0,
      row: 84,
      column: 60,
      celldata: [
        { r: 4, c: 1, v: { v: 'Target', m: 'Target', ct: { fa: 'General', t: 'g' } } },
      ],
    },
  ]

  const exported = await sheetsToXlsxBuffer(sheets)
  const zip = await JSZip.loadAsync(exported)
  const sheet1Xml = await zip.file('xl/worksheets/sheet1.xml')?.async('string')
  const sheet1Rels = await zip.file('xl/worksheets/_rels/sheet1.xml.rels')?.async('string')

  assert.ok(sheet1Xml, 'sheet1.xml should exist')
  assert.ok(sheet1Rels, 'sheet1.xml.rels should exist for external hyperlinks')

  // Verify A1 and A2 retain their <f> formula nodes and cached <v> results.
  assert.match(sheet1Xml, /<c\b[^>]*\br="A1"[^>]*>[\s\S]*?<f>SUM\(B1:B2\)<\/f><v>30<\/v>[\s\S]*?<\/c>/)
  assert.match(sheet1Xml, /<c\b[^>]*\br="A2"[^>]*>[\s\S]*?<f>B1\+B2<\/f><v>30<\/v>[\s\S]*?<\/c>/)

  // Verify A1 has an external hyperlink relationship pointing to the escaped URL.
  const a1HyperlinkMatch = /<hyperlink\b[^>]*\bref="A1"[^>]*\br:id="(rId\d+)"[^>]*\/>/.exec(sheet1Xml)
  assert.ok(a1HyperlinkMatch, 'A1 should have a <hyperlink ref="A1" r:id="..."/> node')
  const a1RelId = a1HyperlinkMatch[1]
  assert.match(
    sheet1Rels,
    new RegExp(`<Relationship\\b[^>]*\\bId="${a1RelId}"[^>]*\\bTarget="https://example\\.com/report\\?a=1&amp;b=2"[^>]*\\bTargetMode="External"`),
  )

  // Verify A2 has an internal location hyperlink without dropping its formula.
  assert.match(
    sheet1Xml,
    /<hyperlink\b[^>]*\bref="A2"[^>]*\blocation="(?:&apos;|')Sheet 2(?:&apos;|')!B5"[^>]*\/>/,
  )

  // Round-trip import should preserve A2's formula, cached value, and internal link.
  const imported = await xlsxBufferToSheets(exported)
  const importedSheet1 = imported[0]
  const a2Cell = importedSheet1.celldata?.find((cell) => cell.r === 1 && cell.c === 0)
  assert.equal(a2Cell?.v?.f, '=B1+B2')
  assert.equal(a2Cell?.v?.v, 30)
  assert.deepEqual(importedSheet1.hyperlink?.['1_0'], {
    linkType: 'cellrange',
    linkAddress: "'Sheet 2'!B5",
  })
  assert.deepEqual(importedSheet1.hyperlink?.['0_0'], {
    linkType: 'webpage',
    linkAddress: 'https://example.com/report?a=1&b=2',
  })
  assert.deepEqual(importedSheet1.hyperlink?.['2_0'], {
    linkType: 'webpage',
    linkAddress: 'https://example.com/plain',
  })
})

test('sheetsToXlsxBuffer creates <hyperlinks> and worksheet .rels from scratch when only formula cells have hyperlinks', async () => {
  const sheets: Sheet[] = [
    {
      name: 'FormulaOnly',
      id: 'sheet_0',
      order: 0,
      status: 1,
      row: 84,
      column: 60,
      celldata: [
        { r: 0, c: 0, v: { f: '=1+2', v: 3, m: '3', ct: { fa: 'General', t: 'n' } } },
        { r: 1, c: 0, v: { f: '=3+4', v: 7, m: '7', ct: { fa: 'General', t: 'n' } } },
      ],
      hyperlink: {
        '0_0': { linkType: 'webpage', linkAddress: 'https://example.org/only-formula' },
        '1_0': { linkType: 'cellrange', linkAddress: 'FormulaOnly!C10' },
      },
    },
  ]

  const exported = await sheetsToXlsxBuffer(sheets)
  const zip = await JSZip.loadAsync(exported)
  const sheetXml = await zip.file('xl/worksheets/sheet1.xml')?.async('string')
  const relsXml = await zip.file('xl/worksheets/_rels/sheet1.xml.rels')?.async('string')

  assert.ok(sheetXml)
  assert.ok(relsXml)
  assert.match(sheetXml, /<c\b[^>]*\br="A1"[^>]*>[\s\S]*?<f>1\+2<\/f><v>3<\/v>[\s\S]*?<\/c>/)
  assert.match(sheetXml, /<c\b[^>]*\br="A2"[^>]*>[\s\S]*?<f>3\+4<\/f><v>7<\/v>[\s\S]*?<\/c>/)
  assert.match(sheetXml, /<hyperlinks>[\s\S]*?<hyperlink ref="A1" r:id="rId1"\/>[\s\S]*?<hyperlink ref="A2" location="FormulaOnly!C10"\/>[\s\S]*?<\/hyperlinks><pageMargins\b/)
  assert.match(relsXml, /<Relationship Id="rId1" Type="http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships\/hyperlink" Target="https:\/\/example\.org\/only-formula" TargetMode="External"\/>/)

  const imported = await xlsxBufferToSheets(exported)
  assert.deepEqual(imported[0].hyperlink?.['0_0'], {
    linkType: 'webpage',
    linkAddress: 'https://example.org/only-formula',
  })
  assert.deepEqual(imported[0].hyperlink?.['1_0'], {
    linkType: 'cellrange',
    linkAddress: 'FormulaOnly!C10',
  })
  const a2 = imported[0].celldata?.find((cell) => cell.r === 1 && cell.c === 0)
  assert.equal(a2?.v?.f, '=3+4')
  assert.equal(a2?.v?.v, 7)
})

test('xlsxBufferToSheets imports native internal location hyperlinks without r:id and rejects malformed refs', async () => {
  const wb = new ExcelJS.Workbook()
  const ws1 = wb.addWorksheet('Sheet 1')
  ws1.getCell('A5').value = 'Go to Sheet 2'
  ws1.getCell('B5').value = 'Existing external'
  ws1.getCell('B5').value = { text: 'Existing external', hyperlink: 'https://example.com/keep' }
  const ws2 = wb.addWorksheet('Sheet 2')
  ws2.getCell('B5').value = 'Destination'

  const rawBuf = await wb.xlsx.writeBuffer()
  const zip = await JSZip.loadAsync(rawBuf)
  let sheet1Xml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
  sheet1Xml = sheet1Xml.replace(
    '</hyperlinks>',
    [
      '<hyperlink ref="A5" location="&apos;Sheet 2&apos;!B5"/>',
      '<hyperlink ref="B5" location="&apos;Sheet 2&apos;!C9"/>',
      '<hyperlink ref="INVALID" location="&apos;Sheet 2&apos;!A1"/>',
      '<hyperlink ref="XFE1" location="&apos;Sheet 2&apos;!A1"/>',
      '<hyperlink ref="A1048577" location="&apos;Sheet 2&apos;!A1"/>',
      '<hyperlink ref="A1:B2" location="&apos;Sheet 2&apos;!A1"/>',
      '<hyperlink ref="A6" location="javascript:alert(1)"/>',
      '</hyperlinks>',
    ].join(''),
  )
  zip.file('xl/worksheets/sheet1.xml', sheet1Xml)
  const patched = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })

  const imported = await xlsxBufferToSheets(patched)
  const sheet1 = imported[0]
  assert.deepEqual(sheet1.hyperlink?.['4_0'], {
    linkType: 'cellrange',
    linkAddress: "'Sheet 2'!B5",
  })
  // Existing r:id hyperlink on B5 should not be overwritten by location fallback.
  assert.deepEqual(sheet1.hyperlink?.['4_1'], {
    linkType: 'webpage',
    linkAddress: 'https://example.com/keep',
  })
  // Valid OOXML range ref A1:B2 expands across its 4 cells.
  for (const coord of ['0_0', '0_1', '1_0', '1_1']) {
    assert.deepEqual(sheet1.hyperlink?.[coord], {
      linkType: 'cellrange',
      linkAddress: "'Sheet 2'!A1",
    })
  }
  // Malformed / out-of-bounds / unsafe links must be rejected.
  assert.equal(sheet1.hyperlink?.['5_0'], undefined)
  assert.equal(Object.keys(sheet1.hyperlink ?? {}).length, 6)
})

test('xlsxBufferToSheets retains row hidden, row height, and styled/bordered/commented blank cells while skipping sparse holes', async () => {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('StyledBlank')
  ws.getCell(1, 1).value = 'A1'
  ws.getCell(1, 702).value = 'ZZ1'
  // Blank cell with visible background fill at B5 (r=4, c=1)
  ws.getCell('B5').fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFFFFF00' },
  }
  // Blank cell with border at D5 (r=4, c=3)
  ws.getCell('D5').border = {
    top: { style: 'thin', color: { argb: 'FF000000' } },
  }
  // Blank cell with comment at F5 (r=4, c=5)
  ws.getCell('F5').note = 'Blank comment'

  const rawBuf = await wb.xlsx.writeBuffer()
  const zip = await JSZip.loadAsync(rawBuf)
  let sheetXml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
  // Inject empty rows with hidden=1 (row 3 -> r=2) and custom height (row 4 -> r=3)
  sheetXml = sheetXml.replace(
    '</sheetData>',
    '<row r="3" hidden="1"/><row r="4" ht="30" customHeight="1"/></sheetData>',
  )
  zip.file('xl/worksheets/sheet1.xml', sheetXml)
  const patched = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })

  const imported = await xlsxBufferToSheets(patched)
  const sheet = imported[0]

  assert.equal(sheet.config?.rowhidden?.['2'], 1, 'Hidden empty row 3 should be preserved')
  assert.equal(sheet.config?.rowlen?.['3'], 40, 'Custom height (30pt = 40px) on empty row 4 should be preserved')

  const styledBlank = sheet.celldata?.find((cell) => cell.r === 4 && cell.c === 1)
  assert.ok(styledBlank, 'Styled blank cell B5 should be preserved')
  assert.equal(styledBlank?.v?.bg?.toLowerCase(), '#ffff00')

  const borderedBlank = sheet.config?.borderInfo?.find(
    (entry) => entry.rangeType === 'cell' && entry.value?.row_index === 4 && entry.value?.col_index === 3,
  )
  assert.ok(borderedBlank, 'Border on blank cell D5 should be preserved')

  const commentedBlank = sheet.celldata?.find((cell) => cell.r === 4 && cell.c === 5)
  assert.equal(commentedBlank?.v?.ps?.value, 'Blank comment', 'Comment on blank cell F5 should be preserved')

  // Sparse empty holes between A1 (c=0) and ZZ1 (c=701) must not pollute celldata.
  const row0Cells = (sheet.celldata ?? []).filter((cell) => cell.r === 0)
  assert.equal(row0Cells.length, 2)
})

test('sparse 500-row wide sheet (A and ZZ) visits zero empty holes and improves import traversal latency', async () => {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Sparse500')
  const ROW_COUNT = 500
  const COL_ZZ = 702
  for (let r = 1; r <= ROW_COUNT; r += 1) {
    ws.getCell(r, 1).value = `A${r}`
    ws.getCell(r, COL_ZZ).value = `ZZ${r}`
  }
  const buffer = toArrayBuffer(await wb.xlsx.writeBuffer() as Uint8Array)

  // Verify zero empty-hole visits by inspecting ExcelJS's loaded sparse structures
  // versus the old includeEmpty: true baseline traversal.
  const loadedWb = new ExcelJS.Workbook()
  await loadedWb.xlsx.load(buffer as never)
  const loadedWs = loadedWb.worksheets[0]

  const ITERATIONS = 7
  const baselineTimes: number[] = []
  const sparseTimes: number[] = []
  let baselineVisits = 0
  let sparseVisits = 0

  for (let i = 0; i < ITERATIONS; i += 1) {
    // Baseline (old): includeEmpty: true
    const t0 = performance.now()
    let bCount = 0
    loadedWs.eachRow({ includeEmpty: true }, (row) => {
      row.eachCell({ includeEmpty: true }, () => {
        bCount += 1
      })
    })
    baselineTimes.push(performance.now() - t0)
    baselineVisits = bCount

    // Reload a fresh workbook so baseline's getCell() allocations don't pollute sparse _cells!
    const freshWb = new ExcelJS.Workbook()
    await freshWb.xlsx.load(buffer as never)
    const freshWs = freshWb.worksheets[0]

    const t1 = performance.now()
    let sCount = 0
    const allocatedRows = (freshWs as unknown as { _rows?: Array<ExcelJS.Row | undefined> })._rows ?? []
    allocatedRows.forEach((row) => {
      if (!row) return
      const allocatedCells = (row as unknown as { _cells?: Array<ExcelJS.Cell | undefined> })._cells ?? []
      allocatedCells.forEach((cell) => {
        if (!cell) return
        sCount += 1
      })
    })
    sparseTimes.push(performance.now() - t1)
    sparseVisits = sCount
  }

  baselineTimes.sort((a, b) => a - b)
  sparseTimes.sort((a, b) => a - b)
  const baselineMedian = percentile(baselineTimes, 50)
  const baselineP95 = percentile(baselineTimes, 95)
  const sparseMedian = percentile(sparseTimes, 50)
  const sparseP95 = percentile(sparseTimes, 95)

  assert.equal(baselineVisits, ROW_COUNT * COL_ZZ, 'Baseline includeEmpty visits all 351,000 cells')
  assert.equal(sparseVisits, ROW_COUNT * 2, 'Sparse traversal visits only the 1,000 populated cells (zero empty holes)')
  assert.ok(
    sparseMedian < baselineMedian,
    `Expected sparse median (${sparseMedian.toFixed(3)}ms) < baseline median (${baselineMedian.toFixed(3)}ms)`,
  )
  assert.ok(
    sparseP95 < baselineP95,
    `Expected sparse p95 (${sparseP95.toFixed(3)}ms) < baseline p95 (${baselineP95.toFixed(3)}ms)`,
  )

  // Also verify end-to-end xlsxBufferToSheets returns exactly 1,000 populated cells.
  const imported = await xlsxBufferToSheets(buffer)
  assert.equal(imported[0].celldata?.length, ROW_COUNT * 2)
})
