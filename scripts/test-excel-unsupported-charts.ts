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
  sheetsToXlsxBufferWithReport,
  xlsxBufferToSheetsWithMetadata,
} from '../src/lightweight-office/utils/xlsx-convert'
import { applyPreservedPartsPatchesToZip } from '../src/lightweight-office/utils/xlsx-preserved-parts'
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

  // 8. Dual-sheet mixed workbook (Sheet1: Image1 + Chart1, Sheet2: Image2 + Chart2)
  //    must merge non-picture anchors into each sheet's single ExcelJS drawing without
  //    colliding drawing paths or emitting duplicate <drawing> tags.
  const png1Base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6x8AAAAASUVORK5CYII='
  const png2Base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  const mixedWb = new ExcelJS.Workbook()
  const mixedSheet1 = mixedWb.addWorksheet('Sheet1')
  mixedSheet1.getCell('A1').value = 'Sales'
  mixedSheet1.getCell('B1').value = 100
  const mixedSheet2 = mixedWb.addWorksheet('Sheet2')
  mixedSheet2.getCell('A1').value = 'Costs'
  mixedSheet2.getCell('B1').value = 42
  const img1Id = mixedWb.addImage({ base64: png1Base64, extension: 'png' })
  const img2Id = mixedWb.addImage({ base64: png2Base64, extension: 'png' })
  mixedSheet1.addImage(img1Id, 'C2:E6')
  mixedSheet2.addImage(img2Id, 'C2:E6')
  const mixedBaseRaw = await mixedWb.xlsx.writeBuffer()
  const mixedBaseBytes = new Uint8Array(mixedBaseRaw)
  const mixedZip = await JSZip.loadAsync(
    mixedBaseBytes.buffer.slice(mixedBaseBytes.byteOffset, mixedBaseBytes.byteOffset + mixedBaseBytes.byteLength),
  )

  const chart1Xml = '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart><c:title><c:tx><c:rich><a:p xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:r><a:t>Chart 1</a:t></a:r></a:p></c:rich></c:tx></c:title></c:chart></c:chartSpace>'
  const chart2Xml = '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart><c:title><c:tx><c:rich><a:p xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:r><a:t>Chart 2</a:t></a:r></a:p></c:rich></c:tx></c:title></c:chart></c:chartSpace>'
  mixedZip.file('xl/charts/chart1.xml', chart1Xml)
  mixedZip.file('xl/charts/chart2.xml', chart2Xml)

  const injectChartIntoDrawing = async (
    drawingPath: string,
    drawingRelsPath: string,
    chartRelId: string,
    chartTarget: string,
    chartName: string,
    extraAnchorXml = '',
    extraRelXml = '',
    extraWsDrAttrs = '',
  ): Promise<void> => {
    let drawingXml = await mixedZip.file(drawingPath)!.async('string')
    if (extraWsDrAttrs) {
      drawingXml = drawingXml.replace(/<xdr:wsDr\b([^>]*)>/, `<xdr:wsDr$1 ${extraWsDrAttrs}>`)
    }
    const chartAnchor = `<xdr:twoCellAnchor><xdr:from><xdr:col>6</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:to><xdr:col>12</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>10</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to><xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="10" name="${chartName}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="${chartRelId}"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>`
    drawingXml = drawingXml.replace('</xdr:wsDr>', `${chartAnchor}${extraAnchorXml}</xdr:wsDr>`)
    mixedZip.file(drawingPath, drawingXml)

    let relsXml = await mixedZip.file(drawingRelsPath)!.async('string')
    relsXml = relsXml.replace(
      '</Relationships>',
      `<Relationship Id="${chartRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="${chartTarget}"/>${extraRelXml}</Relationships>`,
    )
    mixedZip.file(drawingRelsPath, relsXml)
  }

  // Also include a compound grpSp with embedded pic (r:embed) and extra xmlns:mc on Sheet1.
  mixedZip.file('xl/media/group_icon.png', Buffer.from(png2Base64, 'base64'))
  const grpSpAnchor = '<xdr:oneCellAnchor><xdr:from><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>8</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:ext cx="100000" cy="100000"/><xdr:grpSp><xdr:nvGrpSpPr><xdr:cNvPr id="20" name="Group 1"/><xdr:cNvGrpSpPr/></xdr:nvGrpSpPr><xdr:grpSpPr/><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="21" name="GroupedPic"/><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rId98"/></xdr:blipFill><xdr:spPr/></xdr:pic></xdr:grpSp><xdr:clientData/></xdr:oneCellAnchor>'
  const grpSpRel = '<Relationship Id="rId98" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/group_icon.png"/>'
  await injectChartIntoDrawing(
    'xl/drawings/drawing1.xml',
    'xl/drawings/_rels/drawing1.xml.rels',
    'rId99',
    '../charts/chart1.xml',
    'Chart 1',
    grpSpAnchor,
    grpSpRel,
    'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"',
  )
  await injectChartIntoDrawing(
    'xl/drawings/drawing2.xml',
    'xl/drawings/_rels/drawing2.xml.rels',
    'rId99',
    '../charts/chart2.xml',
    'Chart 2',
  )

  let mixedContentTypes = await mixedZip.file('[Content_Types].xml')!.async('string')
  mixedContentTypes = mixedContentTypes.replace(
    '</Types>',
    '<Override PartName="/xl/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>'
      + '<Override PartName="/xl/charts/chart2.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>'
      + '</Types>',
  )
  mixedZip.file('[Content_Types].xml', mixedContentTypes)

  const mixedInputBuf = await mixedZip.generateAsync({ type: 'arraybuffer' })
  const mixedImport = await xlsxBufferToSheetsWithMetadata(mixedInputBuf)
  assert.equal(mixedImport.hasUnmodeledParts, true)
  assert.equal(mixedImport.counts.embeddedCharts, 2)
  assert.equal(mixedImport.counts.drawings, 2)

  const { buffer: mixedExportBuf, preservationReport: mixedReport } = await sheetsToXlsxBufferWithReport(
    mixedImport.sheets,
    { workbookMetadata: mixedImport.workbookMetadata },
  )
  assert.equal(mixedReport.canPreserveLosslessly, true)
  assert.deepEqual(mixedReport.degradedReasons, [])

  const exportedMixedZip = await JSZip.loadAsync(mixedExportBuf)
  const exportedSheet1Xml = await exportedMixedZip.file('xl/worksheets/sheet1.xml')!.async('string')
  const exportedSheet2Xml = await exportedMixedZip.file('xl/worksheets/sheet2.xml')!.async('string')
  const sheet1DrawingTags = exportedSheet1Xml.match(/<(?:[A-Za-z_][\w.-]*:)?drawing\b[^>]*\/?>/gi) ?? []
  const sheet2DrawingTags = exportedSheet2Xml.match(/<(?:[A-Za-z_][\w.-]*:)?drawing\b[^>]*\/?>/gi) ?? []
  assert.equal(sheet1DrawingTags.length, 1, 'sheet1.xml must contain strictly 1 <drawing> tag')
  assert.equal(sheet2DrawingTags.length, 1, 'sheet2.xml must contain strictly 1 <drawing> tag')

  // No redundant orphaned drawing3.xml / drawing4.xml should be created when drawings were merged.
  assert.equal(exportedMixedZip.file('xl/drawings/drawing3.xml'), null, 'merged drawings must not leave orphaned drawing3.xml')
  assert.equal(exportedMixedZip.file('xl/drawings/drawing4.xml'), null, 'merged drawings must not leave orphaned drawing4.xml')

  const verifySheetDrawing = async (
    sheetRelsPath: string,
    expectedChartName: string,
    expectedChartPart: string,
    expectGroupShape: boolean,
  ): Promise<void> => {
    const sheetRelsXml = await exportedMixedZip.file(sheetRelsPath)!.async('string')
    const drawingRelMatch = /Target="([^"]*drawings\/[^"]+)"/i.exec(sheetRelsXml)
    assert.ok(drawingRelMatch, `${sheetRelsPath} must reference a drawing part`)
    const drawingPartPath = `xl/${drawingRelMatch[1].replace(/^\.\.\//, '')}`
    const drawingRelsPath = drawingPartPath.replace(/\/([^/]+)$/, '/_rels/$1.rels')
    const drawingXml = await exportedMixedZip.file(drawingPartPath)!.async('string')
    const drawingRelsXml = await exportedMixedZip.file(drawingRelsPath)!.async('string')

    // Exactly one pure picture anchor from ExcelJS plus the merged chart anchor (and grpSp on Sheet1).
    const picCount = (drawingXml.match(/<(?:[A-Za-z_][\w.-]*:)?pic\b/gi) ?? []).length
    assert.equal(
      picCount,
      expectGroupShape ? 2 : 1,
      `${drawingPartPath} must retain modeled pic without duplicating pure xdr:pic anchors`,
    )
    assert.ok(drawingXml.includes(expectedChartName), `${drawingPartPath} must contain ${expectedChartName}`)
    assert.match(drawingXml, /<(?:[A-Za-z_][\w.-]*:)?graphicFrame\b/i)

    // Verify chart r:id resolves to an existing xl/charts/* part.
    const chartRefMatch = /<c:chart\b[^>]*r:id="(rId\d+)"/i.exec(drawingXml)
    assert.ok(chartRefMatch, `${drawingPartPath} must contain c:chart with r:id`)
    const chartRelRe = new RegExp(`Id="${chartRefMatch[1]}"[^>]*Target="([^"]+)"`, 'i')
    const chartRelMatch = chartRelRe.exec(drawingRelsXml)
    assert.ok(chartRelMatch, `${drawingRelsPath} must contain relationship for ${chartRefMatch[1]}`)
    const resolvedChartPath = `xl/${chartRelMatch[1].replace(/^\.\.\//, '')}`
    assert.equal(resolvedChartPath, expectedChartPart)
    assert.ok(exportedMixedZip.file(resolvedChartPath), `${resolvedChartPath} must exist in exported ZIP`)

    // Verify image r:embed resolves to an existing xl/media/* part.
    const embedMatches = [...drawingXml.matchAll(/<a:blip\b[^>]*r:embed="(rId\d+)"/gi)]
    assert.ok(embedMatches.length >= 1, `${drawingPartPath} must contain at least one a:blip r:embed`)
    for (const embedMatch of embedMatches) {
      const imgRelRe = new RegExp(`Id="${embedMatch[1]}"[^>]*Target="([^"]+)"`, 'i')
      const imgRelMatch = imgRelRe.exec(drawingRelsXml)
      assert.ok(imgRelMatch, `${drawingRelsPath} must contain relationship for ${embedMatch[1]}`)
      const resolvedMediaPath = `xl/${imgRelMatch[1].replace(/^\.\.\//, '')}`
      assert.ok(exportedMixedZip.file(resolvedMediaPath), `${resolvedMediaPath} must exist in exported ZIP`)
    }

    if (expectGroupShape) {
      assert.match(drawingXml, /<xdr:wsDr\b[^>]*xmlns:mc="http:\/\/schemas\.openxmlformats\.org\/markup-compatibility\/2006"/i)
      assert.match(drawingXml, /<xdr:grpSp\b/i)
      assert.match(drawingRelsXml, /Target="\.\.\/media\/group_icon\.png"/i)
      assert.ok(exportedMixedZip.file('xl/media/group_icon.png'))
    }
  }

  await verifySheetDrawing('xl/worksheets/_rels/sheet1.xml.rels', 'Chart 1', 'xl/charts/chart1.xml', true)
  await verifySheetDrawing('xl/worksheets/_rels/sheet2.xml.rels', 'Chart 2', 'xl/charts/chart2.xml', false)

  // Re-import exported mixed workbook to verify images and charts both survive a second roundtrip.
  const mixedReimport = await xlsxBufferToSheetsWithMetadata(mixedExportBuf)
  assert.equal(mixedReimport.counts.embeddedCharts, 2)
  assert.equal(mixedReimport.counts.drawings, 2)
  const reimportSheet1 = mixedReimport.sheets.find((sheet) => sheet.name === 'Sheet1')
  const reimportSheet2 = mixedReimport.sheets.find((sheet) => sheet.name === 'Sheet2')
  assert.ok(reimportSheet1)
  assert.ok(reimportSheet2)
  assert.equal(Object.keys(reimportSheet1.images ?? {}).length, 1, 'Sheet1 must retain exactly 1 modeled image on re-import')
  assert.equal(Object.keys(reimportSheet2.images ?? {}).length, 1, 'Sheet2 must retain exactly 1 modeled image on re-import')

  // 9. Multi-sheet standalone drawing collision allocation:
  //    ImgSheet and ChartSheetA export drawing1.xml and drawing2.xml via ExcelJS,
  //    while ChartSheetB and ChartSheetC have standalone chart drawings whose preserved
  //    paths collide with drawing1.xml and drawing2.xml.
  const collisionWb = new ExcelJS.Workbook()
  const colSheet1 = collisionWb.addWorksheet('ImgSheet')
  colSheet1.getCell('A1').value = 'Img'
  const colSheet2 = collisionWb.addWorksheet('ChartSheetA')
  colSheet2.getCell('A1').value = 'A'
  const colSheet3 = collisionWb.addWorksheet('ChartSheetB')
  colSheet3.getCell('A1').value = 'B'
  const colSheet4 = collisionWb.addWorksheet('ChartSheetC')
  colSheet4.getCell('A1').value = 'C'
  const colImgId = collisionWb.addImage({ base64: png1Base64, extension: 'png' })
  colSheet1.addImage(colImgId, 'B2:D4')
  colSheet2.addImage(colImgId, 'B2:D4')
  const col4Raw = await collisionWb.xlsx.writeBuffer()
  const col4Bytes = new Uint8Array(col4Raw)
  const col4Zip = await JSZip.loadAsync(
    col4Bytes.buffer.slice(col4Bytes.byteOffset, col4Bytes.byteOffset + col4Bytes.byteLength),
  )
  // col4Zip now has drawing1.xml (ImgSheet) and drawing2.xml (ChartSheetA).
  // Attach chart-only drawings to ChartSheetB (sheet3) and ChartSheetC (sheet4) with paths drawing3.xml & drawing4.xml,
  // then verify remapping when drawing1.xml and drawing2.xml collide via applyPreservedPartsPatchesToZip directly.
  const colImported = await xlsxBufferToSheetsWithMetadata(
    await col4Zip.generateAsync({ type: 'arraybuffer' }),
  )
  const syntheticSnapshot = {
    counts: {
      pivotTables: 0,
      tables: 0,
      dynamicArrayMetadata: 0,
      embeddedCharts: 2,
      chartSheets: 0,
      drawings: 2,
    },
    preservationTruncated: false,
    totalBytes: 1024,
    parts: {
      'xl/drawings/drawing1.xml': {
        path: 'xl/drawings/drawing1.xml',
        content: '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"><xdr:twoCellAnchor><xdr:graphicFrame><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId1"/></xdr:graphicFrame></xdr:twoCellAnchor></xdr:wsDr>',
        isBinary: false,
        byteLength: 256,
      },
      'xl/drawings/_rels/drawing1.xml.rels': {
        path: 'xl/drawings/_rels/drawing1.xml.rels',
        content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chartA.xml"/></Relationships>',
        isBinary: false,
        byteLength: 256,
      },
      'xl/drawings/drawing2.xml': {
        path: 'xl/drawings/drawing2.xml',
        content: '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"><xdr:twoCellAnchor><xdr:graphicFrame><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId1"/></xdr:graphicFrame></xdr:twoCellAnchor></xdr:wsDr>',
        isBinary: false,
        byteLength: 256,
      },
      'xl/drawings/_rels/drawing2.xml.rels': {
        path: 'xl/drawings/_rels/drawing2.xml.rels',
        content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chartB.xml"/></Relationships>',
        isBinary: false,
        byteLength: 256,
      },
      'xl/charts/chartA.xml': {
        path: 'xl/charts/chartA.xml',
        content: chart1Xml,
        isBinary: false,
        byteLength: 128,
      },
      'xl/charts/chartB.xml': {
        path: 'xl/charts/chartB.xml',
        content: chart2Xml,
        isBinary: false,
        byteLength: 128,
      },
    },
    contentTypeOverrides: [
      { partName: '/xl/drawings/drawing1.xml', contentType: 'application/vnd.openxmlformats-officedocument.drawing+xml' },
      { partName: '/xl/drawings/drawing2.xml', contentType: 'application/vnd.openxmlformats-officedocument.drawing+xml' },
      { partName: '/xl/charts/chartA.xml', contentType: 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml' },
      { partName: '/xl/charts/chartB.xml', contentType: 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml' },
    ],
    contentTypeDefaults: [],
    workbookRelationships: [],
    chartsheets: [],
    sheets: [
      {
        sheetId: colImported.sheets[2].id!,
        originalSheetName: 'ChartSheetB',
        originalSheetPath: 'xl/worksheets/sheet3.xml',
        relationships: [{
          id: 'rId1',
          type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing',
          target: '../drawings/drawing1.xml',
        }],
        drawingTagsXml: ['<drawing r:id="rId1"/>'],
        categories: ['drawings' as const, 'embeddedCharts' as const],
        categoryCounts: {
          pivotTables: 0,
          tables: 0,
          dynamicArrayMetadata: 0,
          embeddedCharts: 1,
          chartSheets: 0,
          drawings: 1,
        },
      },
      {
        sheetId: colImported.sheets[3].id!,
        originalSheetName: 'ChartSheetC',
        originalSheetPath: 'xl/worksheets/sheet4.xml',
        relationships: [{
          id: 'rId1',
          type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing',
          target: '../drawings/drawing2.xml',
        }],
        drawingTagsXml: ['<drawing r:id="rId1"/>'],
        categories: ['drawings' as const, 'embeddedCharts' as const],
        categoryCounts: {
          pivotTables: 0,
          tables: 0,
          dynamicArrayMetadata: 0,
          embeddedCharts: 1,
          chartSheets: 0,
          drawings: 1,
        },
      },
    ],
  }
  const colApplyResult = await applyPreservedPartsPatchesToZip(
    col4Zip,
    colImported.sheets,
    { preservedParts: syntheticSnapshot },
  )
  assert.equal(colApplyResult.modified, true)
  assert.equal(colApplyResult.assessment.canPreserveLosslessly, true)
  assert.ok(col4Zip.file('xl/drawings/drawing3.xml'), 'first colliding standalone drawing must be allocated to drawing3.xml')
  assert.ok(col4Zip.file('xl/drawings/drawing4.xml'), 'second colliding standalone drawing must be allocated to drawing4.xml')
  const colDrawing3Rels = await col4Zip.file('xl/drawings/_rels/drawing3.xml.rels')!.async('string')
  const colDrawing4Rels = await col4Zip.file('xl/drawings/_rels/drawing4.xml.rels')!.async('string')
  assert.match(colDrawing3Rels, /chartA\.xml/, 'drawing3.xml.rels must point to chartA.xml without being overwritten')
  assert.match(colDrawing4Rels, /chartB\.xml/, 'drawing4.xml.rels must point to chartB.xml')

  // 10. Malformed target drawing XML degrades explicitly instead of inserting a second <drawing> tag.
  const malformedZip = await JSZip.loadAsync(
    mixedBaseBytes.buffer.slice(mixedBaseBytes.byteOffset, mixedBaseBytes.byteOffset + mixedBaseBytes.byteLength),
  )
  malformedZip.file('xl/drawings/drawing1.xml', '<notWsDr/>')
  const malformedResult = await applyPreservedPartsPatchesToZip(
    malformedZip,
    mixedImport.sheets,
    mixedImport.workbookMetadata,
  )
  assert.equal(malformedResult.assessment.canPreserveLosslessly, false)
  assert.ok(malformedResult.assessment.degradedReasons.includes('drawing-merge-failed'))
  const malformedSheet1Xml = await malformedZip.file('xl/worksheets/sheet1.xml')!.async('string')
  const malformedSheet1DrawingTags = malformedSheet1Xml.match(/<(?:[A-Za-z_][\w.-]*:)?drawing\b[^>]*\/?>/gi) ?? []
  assert.equal(malformedSheet1DrawingTags.length, 1, 'malformed target drawing must not cause a second <drawing> tag')
}

run().then(() => {
  console.log('test-excel-unsupported-charts: OK')
}).catch((err) => {
  console.error(err)
  process.exit(1)
})
