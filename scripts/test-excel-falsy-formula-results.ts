import assert from 'node:assert/strict'
import JSZip from 'jszip'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../src/lightweight-office/utils/xlsx-convert'

/**
 * Build a minimal, valid OOXML .xlsx workbook directly with JSZip (independent
 * of ExcelJS's writer) so the exact <c>/<f>/<v> XML is exercised on import.
 */
async function buildOoxmlFixture(): Promise<ArrayBuffer> {
  const zip = new JSZip()

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`,
  )

  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
  )

  zip.file(
    'xl/workbook.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Formulas" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`,
  )

  zip.file(
    'xl/_rels/workbook.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`,
  )

  zip.file(
    'xl/worksheets/sheet1.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1"><v>0</v></c>
      <c r="B1"><f>A1*2</f><v>0</v></c>
    </row>
    <row r="2">
      <c r="A2"><v>40</v></c>
      <c r="B2" t="b"><f>A1&gt;100</f><v>0</v></c>
    </row>
    <row r="3">
      <c r="B3" t="str"><f>IF(A1=0,"","x")</f><v></v></c>
    </row>
    <row r="4">
      <c r="B4"><f>A2+2</f><v>42</v></c>
    </row>
    <row r="5">
      <c r="B5" t="e"><f>1/0</f><v>#DIV/0!</v></c>
    </row>
    <row r="6">
      <c r="B6"><f>A1+1</f></c>
    </row>
  </sheetData>
</worksheet>`,
  )

  return zip.generateAsync({ type: 'arraybuffer' })
}

function getCellXml(sheetXml: string, ref: string): string {
  const match = new RegExp(`<c\\b[^>]*\\br="${ref}"[^>]*>[\\s\\S]*?<\\/c>`).exec(sheetXml)
  assert.ok(match, `expected cell ${ref} in exported sheet1.xml`)
  return match[0]
}

async function main() {
  const fixture = await buildOoxmlFixture()
  const sheets = await xlsxBufferToSheets(fixture)
  assert.equal(sheets.length, 1)
  const celldata = sheets[0].celldata ?? []
  const cellAt = (r: number, c: number) => celldata.find((entry) => entry.r === r && entry.c === c)?.v

  // B1: numeric cached 0
  const b1 = cellAt(0, 1)
  assert.equal(b1?.f, '=A1*2')
  assert.equal(b1?.v, 0)
  assert.equal(b1?.m, '0')
  assert.equal(b1?.ct?.t, 'n')

  // B2: boolean cached false
  const b2 = cellAt(1, 1)
  assert.equal(b2?.f, '=A1>100')
  assert.equal(b2?.v, false)
  assert.equal(b2?.m, 'false')
  assert.equal(b2?.ct?.t, 'b')

  // B3: empty string cached "" — ExcelJS 4.4.0's XML parser drops empty <v></v>
  // so styledCell.result is undefined on load, while formula is still preserved.
  const b3 = cellAt(2, 1)
  assert.equal(b3?.f, '=IF(A1=0,"","x")')
  assert.equal(b3?.v, undefined)

  // B4: positive number cached 42
  const b4 = cellAt(3, 1)
  assert.equal(b4?.f, '=A2+2')
  assert.equal(b4?.v, 42)
  assert.equal(b4?.m, '42')
  assert.equal(b4?.ct?.t, 'n')

  // B5: error cached #DIV/0!
  const b5 = cellAt(4, 1)
  assert.equal(b5?.f, '=1/0')
  assert.equal(b5?.v, '#DIV/0!')
  assert.equal(b5?.m, '#DIV/0!')
  assert.equal(b5?.ct?.t, 'e')

  // B6: uncached formula with no <v>
  const b6 = cellAt(5, 1)
  assert.equal(b6?.f, '=A1+1')
  assert.equal(b6?.v, undefined)
  assert.equal(b6?.m, undefined)

  // Round-trip export and inspect raw OOXML <v> elements in sheet1.xml.
  // Also verify that an in-memory empty-string cached formula result writes <v></v>.
  const b3Entry = celldata.find((entry) => entry.r === 2 && entry.c === 1)
  assert.ok(b3Entry?.v)
  b3Entry.v.v = ''
  b3Entry.v.m = ''

  const exported = await sheetsToXlsxBuffer(sheets)
  const exportedZip = await JSZip.loadAsync(exported)
  const sheetXml = await exportedZip.file('xl/worksheets/sheet1.xml')?.async('string')
  assert.ok(sheetXml, 'exported workbook must contain xl/worksheets/sheet1.xml')

  const b1Xml = getCellXml(sheetXml, 'B1')
  assert.match(b1Xml, /<f>A1\*2<\/f>/)
  assert.match(b1Xml, /<v>0<\/v>/)

  const b2Xml = getCellXml(sheetXml, 'B2')
  assert.match(b2Xml, /\bt="b"/)
  assert.match(b2Xml, /<f>A1&gt;100<\/f>/)
  assert.match(b2Xml, /<v>0<\/v>/)

  const b3Xml = getCellXml(sheetXml, 'B3')
  assert.match(b3Xml, /\bt="str"/)
  assert.match(b3Xml, /<f>IF\(A1=0,&quot;&quot;,&quot;x&quot;\)<\/f>/)
  assert.match(b3Xml, /<v(?:\/>|><\/v>)/)

  const b4Xml = getCellXml(sheetXml, 'B4')
  assert.match(b4Xml, /<f>A2\+2<\/f>/)
  assert.match(b4Xml, /<v>42<\/v>/)

  const b5Xml = getCellXml(sheetXml, 'B5')
  assert.match(b5Xml, /\bt="e"/)
  assert.match(b5Xml, /<f>1\/0<\/f>/)
  assert.match(b5Xml, /<v>#DIV\/0!<\/v>/)

  const b6Xml = getCellXml(sheetXml, 'B6')
  assert.match(b6Xml, /<f>A1\+1<\/f>/)
  assert.doesNotMatch(b6Xml, /<v\b/)

  // Second round-trip import confirms exported falsy cached results survive re-import.
  const reimported = await xlsxBufferToSheets(exported)
  const reimportedCells = reimported[0].celldata ?? []
  const reimportedAt = (r: number, c: number) =>
    reimportedCells.find((entry) => entry.r === r && entry.c === c)?.v
  assert.equal(reimportedAt(0, 1)?.v, 0)
  assert.equal(reimportedAt(0, 1)?.m, '0')
  assert.equal(reimportedAt(1, 1)?.v, false)
  assert.equal(reimportedAt(1, 1)?.m, 'false')
  assert.equal(reimportedAt(3, 1)?.v, 42)
  assert.equal(reimportedAt(4, 1)?.v, '#DIV/0!')
  assert.equal(reimportedAt(5, 1)?.v, undefined)

  console.log('Excel falsy formula results round-trip passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
