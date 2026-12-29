import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { defaultSettings } from '@fortune-sheet/core'
import {
  detectUnmodeledXlsxParts,
  detectUnsupportedXlsxCharts,
  xlsxBufferToSheetsWithMetadata,
} from '../src/lightweight-office/utils/xlsx-convert'
import {
  clearWorkbookSheetsCache,
  estimateWorkbookSheetsBytes,
  getCachedWorkbookEntry,
  setCachedWorkbookSheets,
} from '../src/lightweight-office/utils/xlsx-workbook-cache'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function buildBaseXlsxBuffer(): Promise<ArrayBuffer> {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Report')
  sheet.getCell('A1').value = 'Revenue'
  sheet.getCell('B1').value = 1200
  const raw = await workbook.xlsx.writeBuffer()
  const bytes = new Uint8Array(raw)
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

async function addZipEntries(
  baseBuffer: ArrayBuffer,
  entries: Record<string, string>,
): Promise<ArrayBuffer> {
  const zip = await JSZip.loadAsync(baseBuffer)
  for (const [name, content] of Object.entries(entries)) {
    zip.file(name, content)
  }
  return zip.generateAsync({ type: 'arraybuffer' })
}

async function run() {
  const plainXlsx = await buildBaseXlsxBuffer()

  // 1. Plain XLSX without charts returns false / 0.
  const plainDetection = await detectUnsupportedXlsxCharts(plainXlsx)
  assert.equal(plainDetection.hasUnsupportedCharts, false)
  assert.equal(plainDetection.unsupportedChartCount, 0)

  const plainImport = await xlsxBufferToSheetsWithMetadata(plainXlsx)
  assert.equal(plainImport.hasUnsupportedCharts, false)
  assert.equal(plainImport.unsupportedChartCount, 0)
  assert.ok(plainImport.sheets.length >= 1)

  // 2. XLSX containing xl/charts/chart1.xml returns true / 1.
  const singleChartXlsx = await addZipEntries(plainXlsx, {
    'xl/charts/chart1.xml': '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/>',
  })
  const singleDetection = await detectUnsupportedXlsxCharts(singleChartXlsx)
  assert.equal(singleDetection.hasUnsupportedCharts, true)
  assert.equal(singleDetection.unsupportedChartCount, 1)

  const singleImport = await xlsxBufferToSheetsWithMetadata(singleChartXlsx)
  assert.equal(singleImport.hasUnsupportedCharts, true)
  assert.equal(singleImport.unsupportedChartCount, 1)
  assert.ok(singleImport.sheets.length >= 1)

  // 3. Companion style/colors/rels parts under xl/charts/ do not inflate chart count.
  const multiChartXlsx = await addZipEntries(plainXlsx, {
    'xl/charts/chart1.xml': '<not-parsed-xml>',
    'xl/charts/chart2.xml': '<not-parsed-xml>',
    'xl/charts/style1.xml': '<cs:chartStyle/>',
    'xl/charts/colors1.xml': '<cs:colorStyle/>',
    'xl/charts/_rels/chart1.xml.rels': '<Relationships/>',
  })
  const multiDetection = await detectUnsupportedXlsxCharts(multiChartXlsx)
  assert.equal(multiDetection.hasUnsupportedCharts, true)
  assert.equal(multiDetection.unsupportedChartCount, 2)

  // 3b. Standalone chart sheet (xl/chartsheets/*.xml without xl/charts/*.xml) is detected,
  //     while its _rels companion is not double-counted.
  const chartSheetOnlyXlsx = await addZipEntries(plainXlsx, {
    'xl/chartsheets/sheet1.xml': '<chartsheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>',
    'xl/chartsheets/_rels/sheet1.xml.rels': '<Relationships/>',
  })
  const chartSheetDetection = await detectUnsupportedXlsxCharts(chartSheetOnlyXlsx)
  assert.equal(chartSheetDetection.hasUnsupportedCharts, true)
  assert.equal(chartSheetDetection.unsupportedChartCount, 1)

  const chartSheetImport = await xlsxBufferToSheetsWithMetadata(chartSheetOnlyXlsx)
  assert.equal(chartSheetImport.hasUnsupportedCharts, true)
  assert.equal(chartSheetImport.unsupportedChartCount, 1)
  assert.ok(chartSheetImport.sheets.length >= 1)

  // 4. Corrupt / non-ZIP buffers containing "charts" text fail safely.
  const corruptBytes = new TextEncoder().encode('not-a-zip-but-mentions-xl/charts/chart1.xml')
  const corruptDetection = await detectUnsupportedXlsxCharts(
    corruptBytes.buffer.slice(corruptBytes.byteOffset, corruptBytes.byteOffset + corruptBytes.byteLength),
  )
  assert.equal(corruptDetection.hasUnsupportedCharts, false)
  assert.equal(corruptDetection.unsupportedChartCount, 0)

  // 4b. Pre-decompression ZIP validation rejects oversized/bomb archives BEFORE chart JSZip scanning runs.
  const bombZip = await JSZip.loadAsync(plainXlsx)
  bombZip.file('xl/charts/chart1.xml', '<c:chartSpace/>')
  bombZip.file('xl/bomb.bin', new Uint8Array(2 * 1024 * 1024), {
    compression: 'DEFLATE',
    compressionOptions: { level: 9 },
  })
  const bombBuf = await bombZip.generateAsync({ type: 'arraybuffer' })
  const origLoadAsync = JSZip.loadAsync
  let jsZipCalls = 0
  JSZip.loadAsync = ((...args: Parameters<typeof JSZip.loadAsync>) => {
    jsZipCalls += 1
    return origLoadAsync.apply(JSZip, args)
  }) as typeof JSZip.loadAsync
  try {
    await assert.rejects(
      () => xlsxBufferToSheetsWithMetadata(bombBuf),
      /ratio|compression/i,
      'xlsxBufferToSheetsWithMetadata must reject high-ratio ZIP bomb before JSZip chart scan',
    )
    assert.equal(jsZipCalls, 0, 'JSZip.loadAsync must not be invoked when validateXlsxZipArchive rejects')
  } finally {
    JSZip.loadAsync = origLoadAsync
  }

  // 5. Workbook cache preserves unsupported chart metadata across tab switches.
  clearWorkbookSheetsCache()
  const stat = { size: singleChartXlsx.byteLength, modifiedAt: 1700000000000 }
  setCachedWorkbookSheets('/tmp/charts.xlsx', stat, singleImport.sheets, 'fp-1', {
    hasUnsupportedCharts: true,
    unsupportedChartCount: 1,
  })
  const cached = getCachedWorkbookEntry('/tmp/charts.xlsx', stat)
  assert.ok(cached)
  assert.equal(cached.hasUnsupportedCharts, true)
  assert.equal(cached.unsupportedChartCount, 1)
  clearWorkbookSheetsCache()

  // 6. ExcelEditor omits "chart" from cellContextMenu and wires warning banner + save confirm.
  assert.ok(
    Array.isArray(defaultSettings.cellContextMenu)
      && defaultSettings.cellContextMenu.includes('chart'),
    'expected Fortune Sheet core default cellContextMenu to contain "chart"',
  )
  const editorSource = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/ExcelEditor.tsx'),
    'utf8',
  )
  assert.match(
    editorSource,
    /EXCEL_CELL_CONTEXT_MENU\s*=\s*\(defaultSettings\.cellContextMenu\s*\?\?\s*\[\]\)\.filter\(\s*\(item\)\s*=>\s*item\s*!==\s*['"]chart['"]/,
    'ExcelEditor should filter "chart" out of defaultSettings.cellContextMenu',
  )
  assert.match(
    editorSource,
    /cellContextMenu=\{EXCEL_CELL_CONTEXT_MENU\}/,
    'ExcelEditor should pass explicit cellContextMenu prop to Workbook',
  )
  assert.match(
    editorSource,
    /data-testid="excel-unsupported-charts-banner"/,
    'ExcelEditor should render the unsupported-chart warning banner',
  )
  assert.match(
    editorSource,
    /data-testid="excel-unsupported-charts-dismiss"/,
    'ExcelEditor should render a dismiss button for the unsupported-chart warning banner',
  )
  assert.match(
    editorSource,
    /t\('excelEditor\.unmodeledPartsSaveConfirm'/,
    'ExcelEditor should prompt confirmation using unmodeledPartsSaveConfirm on degraded Save / Save As',
  )
  assert.doesNotMatch(
    editorSource,
    /if\s*\(\s*hasUnsupportedChartsRef\.current\s*&&\s*overwritesOriginal\s*\)/,
    'ExcelEditor must not restrict unmodeled parts confirmation to overwritesOriginal only',
  )

  // 7. Unified detection covers pivotTables, pivotCache, tables, dynamic array metadata,
  //    embedded charts, unmodeled drawings, and chartsheets.
  const complexUnmodeledXlsx = await addZipEntries(plainXlsx, {
    'xl/pivotTables/pivotTable1.xml': '<pivotTableDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>',
    'xl/pivotCache/pivotCacheDefinition1.xml': '<pivotCacheDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>',
    'xl/tables/table1.xml': '<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="SalesTable" displayName="SalesTable" ref="A1:B2"><tableColumns count="1"><tableColumn id="1" name="Revenue"/></tableColumns></table>',
    'xl/metadata.xml': '<metadata xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>',
    'xl/charts/chart1.xml': '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/>',
    'xl/drawings/drawing1.xml': '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"><xdr:twoCellAnchor><xdr:graphicFrame/></xdr:twoCellAnchor></xdr:wsDr>',
    'xl/chartsheets/sheet1.xml': '<chartsheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>',
  })
  const complexDetection = await detectUnmodeledXlsxParts(complexUnmodeledXlsx)
  assert.equal(complexDetection.hasUnmodeledParts, true)
  assert.equal(complexDetection.counts.pivotTables, 1)
  assert.equal(complexDetection.counts.tables, 1)
  assert.equal(complexDetection.counts.dynamicArrayMetadata, 1)
  assert.equal(complexDetection.counts.embeddedCharts, 1)
  assert.equal(complexDetection.counts.drawings, 1)
  assert.equal(complexDetection.counts.chartSheets, 1)
  assert.equal(complexDetection.unsupportedChartCount, 2)

  // 7b. Pure raster image drawing (<xdr:pic> only) is NOT flagged as unmodeled.
  const pureImageDrawingXlsx = await addZipEntries(plainXlsx, {
    'xl/drawings/drawing1.xml': '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"><xdr:twoCellAnchor><xdr:pic><xdr:nvPicPr/></xdr:pic></xdr:twoCellAnchor></xdr:wsDr>',
  })
  const pureImageDetection = await detectUnmodeledXlsxParts(pureImageDrawingXlsx)
  assert.equal(pureImageDetection.hasUnmodeledParts, false)
  assert.equal(pureImageDetection.counts.drawings, 0)

  // 7c. Standalone detectUnmodeledXlsxParts rejects ZIP bombs before JSZip.loadAsync.
  let standaloneBombJsZipCalls = 0
  JSZip.loadAsync = ((...args: Parameters<typeof JSZip.loadAsync>) => {
    standaloneBombJsZipCalls += 1
    return origLoadAsync.apply(JSZip, args)
  }) as typeof JSZip.loadAsync
  try {
    await assert.rejects(
      () => detectUnmodeledXlsxParts(bombBuf),
      /ratio|compression/i,
      'detectUnmodeledXlsxParts must reject high-ratio ZIP bomb before JSZip.loadAsync',
    )
    assert.equal(standaloneBombJsZipCalls, 0)
  } finally {
    JSZip.loadAsync = origLoadAsync
  }

  // 7d. Workbook memory estimator accounts for preservedParts byte size.
  const complexImport = await xlsxBufferToSheetsWithMetadata(complexUnmodeledXlsx)
  assert.ok(complexImport.workbookMetadata?.preservedParts)
  const preservedBytes = complexImport.workbookMetadata.preservedParts.totalBytes
  assert.ok(preservedBytes > 0)
  const withoutPreserved = estimateWorkbookSheetsBytes(plainImport.sheets)
  const withPreserved = estimateWorkbookSheetsBytes(
    complexImport.sheets,
    complexImport.workbookMetadata,
  )
  assert.ok(
    withPreserved >= withoutPreserved + preservedBytes - 1024,
    'estimateWorkbookSheetsBytes must include preservedParts.totalBytes',
  )
}

run().then(() => {
  console.log('test-excel-unsupported-charts: OK')
}).catch((err) => {
  console.error(err)
  process.exit(1)
})
