import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import { xlsxBufferToSheets } from '../src/lightweight-office/utils/xlsx-convert'
import { asArrayBuffer, excelColumnWidthToPixels } from '../src/lightweight-office/utils/xlsx-coordinates'

// 1x1 transparent PNG for image-only worksheet regression coverage.
const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

async function writeWorkbookBuffer(workbook: ExcelJS.Workbook): Promise<ArrayBuffer> {
  const raw = await workbook.xlsx.writeBuffer()
  return asArrayBuffer(raw as ArrayBuffer | Uint8Array)
}

async function testSingleBlankSheet(): Promise<void> {
  const workbook = new ExcelJS.Workbook()
  workbook.addWorksheet('Blank')
  const buffer = await writeWorkbookBuffer(workbook)

  const sheets = await xlsxBufferToSheets(buffer)
  assert.equal(sheets.length, 1)
  assert.equal(sheets[0].name, 'Blank')
  assert.equal(sheets[0].celldata?.length, 0)
  assert.equal(sheets[0].config, undefined)
}

async function testImageOnlySheet(): Promise<void> {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('ImageOnly')
  const imageId = workbook.addImage({
    extension: 'png',
    base64: PNG_1X1_BASE64,
  })
  sheet.addImage(imageId, {
    tl: { col: 1, row: 1 },
    ext: { width: 64, height: 32 },
  })
  const buffer = await writeWorkbookBuffer(workbook)

  const sheets = await xlsxBufferToSheets(buffer)
  assert.equal(sheets.length, 1)
  assert.equal(sheets[0].name, 'ImageOnly')
  assert.equal(sheets[0].celldata?.length, 0)
  assert.equal(sheets[0].config, undefined)
  assert.ok(Array.isArray(sheets[0].images), 'image-only sheet should preserve images')
  assert.equal(sheets[0].images.length, 1)
  assert.ok(
    sheets[0].images[0].src.startsWith('data:image/png;base64,'),
    'embedded image should retain PNG data URI',
  )
  assert.ok(sheets[0].images[0].width > 0, 'embedded image width should be positive')
  assert.ok(sheets[0].images[0].height > 0, 'embedded image height should be positive')
}

async function testMultiSheetMixedPopulatedAndBlank(): Promise<void> {
  const workbook = new ExcelJS.Workbook()
  const populated = workbook.addWorksheet('Data')
  populated.getCell('A1').value = 'Header'
  populated.getCell('B2').value = 42
  workbook.addWorksheet('EmptyTab')
  const imageTab = workbook.addWorksheet('MediaTab')
  const imageId = workbook.addImage({
    extension: 'png',
    base64: PNG_1X1_BASE64,
  })
  imageTab.addImage(imageId, {
    tl: { col: 0, row: 0 },
    ext: { width: 48, height: 24 },
  })
  const buffer = await writeWorkbookBuffer(workbook)

  const sheets = await xlsxBufferToSheets(buffer)
  assert.equal(sheets.length, 3)
  assert.deepEqual(
    sheets.map((s) => s.name),
    ['Data', 'EmptyTab', 'MediaTab'],
  )

  const dataA1 = sheets[0].celldata?.find((cell) => cell.r === 0 && cell.c === 0)
  const dataB2 = sheets[0].celldata?.find((cell) => cell.r === 1 && cell.c === 1)
  assert.equal(dataA1?.v?.v, 'Header')
  assert.equal(dataB2?.v?.v, 42)

  assert.equal(sheets[1].celldata?.length, 0)
  assert.equal(sheets[1].config, undefined)

  assert.equal(sheets[2].celldata?.length, 0)
  assert.equal(sheets[2].images?.length, 1)
}

async function testPopulatedSheetWithColumnWidthsAndHiddenColumns(): Promise<void> {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('StyledColumns')
  sheet.getCell('A1').value = 'VisibleWide'
  sheet.getCell('B1').value = 'HiddenCol'
  sheet.getCell('C1').value = 'NarrowCol'
  sheet.getColumn(1).width = 24
  sheet.getColumn(2).hidden = true
  sheet.getColumn(3).width = 10
  const buffer = await writeWorkbookBuffer(workbook)

  const sheets = await xlsxBufferToSheets(buffer)
  assert.equal(sheets.length, 1)
  assert.equal(sheets[0].name, 'StyledColumns')
  assert.equal(sheets[0].config?.columnlen?.['0'], excelColumnWidthToPixels(24))
  assert.equal(sheets[0].config?.columnlen?.['2'], excelColumnWidthToPixels(10))
  assert.equal(sheets[0].config?.colhidden?.['1'], 1)
  assert.equal(sheets[0].config?.colhidden?.['0'], undefined)
}

async function main(): Promise<void> {
  await testSingleBlankSheet()
  await testImageOnlySheet()
  await testMultiSheetMixedPopulatedAndBlank()
  await testPopulatedSheetWithColumnWidthsAndHiddenColumns()
  console.log('test-excel-empty-sheet-import: OK')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
