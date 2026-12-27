import assert from 'node:assert/strict'
import JSZip from 'jszip'
import type { Sheet } from '@fortune-sheet/core'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
  xlsxBufferToSheetsWithMetadata,
} from '../src/lightweight-office/utils/xlsx-convert'
import { XlsxArchiveSession } from '../src/lightweight-office/utils/xlsx-archive-session'
import { asArrayBuffer } from '../src/lightweight-office/utils/xlsx-coordinates'

function buildFeatureSheets(): Sheet[] {
  const sheet1: Sheet = {
    name: 'Orders',
    id: 'sheet_0',
    order: 0,
    status: 1,
    row: 84,
    column: 60,
    celldata: [
      { r: 0, c: 0, v: { v: 'Status', m: 'Status' } },
      { r: 0, c: 1, v: { v: 'Code', m: 'Code' } },
      {
        r: 1,
        c: 0,
        v: {
          v: 'Open',
          m: 'Open',
          ps: { left: null, top: null, width: null, height: null, value: 'Pinned review note', isShow: true },
        },
      },
      { r: 1, c: 1, v: { v: 'DUP-1', m: 'DUP-1' } },
      {
        r: 2,
        c: 0,
        v: {
          v: 'Closed',
          m: 'Closed',
          ps: { left: null, top: null, width: null, height: null, value: 'Hidden note', isShow: false },
        },
      },
      { r: 2, c: 1, v: { v: 'DUP-1', m: 'DUP-1' } },
      { r: 3, c: 0, v: { v: 'Open', m: 'Open' } },
      { r: 3, c: 1, v: { v: 'UNIQ-2', m: 'UNIQ-2' } },
    ],
    config: {
      rowhidden: { '2': 0 },
    },
    filter_select: {
      row: [0, 3],
      column: [0, 1],
    },
    filter: {
      '0': {
        caljs: {},
        rowhidden: { '2': 0 },
        optionstate: true,
        str: 0,
        edr: 3,
        cindex: 0,
        stc: 0,
        edc: 1,
      },
    },
    dataVerification: {
      '1_0': {
        type: 'dropdown',
        type2: 0,
        value1: 'Open,Closed,Pending',
        value2: '',
        checked: false,
        remote: false,
        prohibitInput: false,
        hintShow: false,
        hintText: '',
      },
    },
    luckysheet_conditionformat_save: [
      {
        type: 'default',
        cellrange: [{ row: [1, 3], column: [1, 1] }],
        format: { textColor: '#9c0006', cellColor: '#ffc7ce' },
        conditionName: 'duplicateValue',
        conditionRange: [],
        conditionValue: ['0'],
      },
      {
        type: 'default',
        cellrange: [{ row: [1, 3], column: [1, 1] }],
        format: { textColor: '#006100', cellColor: '#c6efce' },
        conditionName: 'duplicateValue',
        conditionRange: [],
        conditionValue: ['1'],
      },
    ],
  }

  const sheet2: Sheet = {
    name: 'Summary',
    id: 'sheet_1',
    order: 1,
    status: 0,
    row: 84,
    column: 60,
    celldata: [
      { r: 0, c: 0, v: { v: 'Region', m: 'Region' } },
      { r: 1, c: 0, v: { v: 'North', m: 'North' } },
      { r: 2, c: 0, v: { v: 'South', m: 'South' } },
    ],
    config: {
      rowhidden: { '2': 0 },
    },
    filter_select: {
      row: [0, 2],
      column: [0, 0],
    },
    filter: {
      '0': {
        caljs: {},
        rowhidden: { '2': 0 },
        optionstate: true,
        str: 0,
        edr: 2,
        cindex: 0,
        stc: 0,
        edc: 0,
      },
    },
  }

  return [sheet1, sheet2]
}

function buildPlainSheets(): Sheet[] {
  return [{
    name: 'Plain',
    id: 'sheet_0',
    order: 0,
    status: 1,
    row: 84,
    column: 60,
    celldata: [
      { r: 0, c: 0, v: { v: 'Hello', m: 'Hello' } },
      { r: 0, c: 1, v: { v: 42, m: '42' } },
    ],
  }]
}

/**
 * Injects a whole-column dataValidation (`sqref="A:A"`) and two chart parts
 * (`xl/charts/chart1.xml`, `xl/charts/chart2.xml`, plus ignored `style1.xml`)
 * into an exported XLSX buffer so all four import metadata extractors trigger.
 */
async function enrichFixtureWithChartsAndWholeColumnDv(buffer: ArrayBuffer): Promise<ArrayBuffer> {
  const zip = await JSZip.loadAsync(buffer)
  const sheet1File = zip.file('xl/worksheets/sheet1.xml')
  assert.ok(sheet1File, 'fixture must contain xl/worksheets/sheet1.xml')
  const sheet1Xml = await sheet1File.async('string')
  const wholeColDvXml = '<dataValidations count="1"><dataValidation type="list" allowBlank="1" sqref="A:A"><formula1>"Open,Closed,Pending"</formula1></dataValidation></dataValidations>'
  const patchedSheet1Xml = /<dataValidations\b[^>]*>[\s\S]*?<\/dataValidations>/.test(sheet1Xml)
    ? sheet1Xml.replace(/<dataValidations\b[^>]*>[\s\S]*?<\/dataValidations>/, wholeColDvXml)
    : sheet1Xml.replace('</worksheet>', `${wholeColDvXml}</worksheet>`)
  zip.file('xl/worksheets/sheet1.xml', patchedSheet1Xml)
  zip.file('xl/charts/chart1.xml', '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/>')
  zip.file('xl/charts/chart2.xml', '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/>')
  zip.file('xl/charts/style1.xml', '<cs:chartStyle/>')
  return zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
}

type JSZipSpyStats = {
  loadAsyncCalls: number
  generateAsyncCalls: number
  entryStringReads: Map<string, number>
}

async function withJSZipSpy<T>(fn: (stats: JSZipSpyStats) => Promise<T>): Promise<T> {
  const stats: JSZipSpyStats = {
    loadAsyncCalls: 0,
    generateAsyncCalls: 0,
    entryStringReads: new Map<string, number>(),
  }

  const origLoadAsync = JSZip.loadAsync
  const origGenerateAsync = JSZip.prototype.generateAsync

  const isFromExcelJs = (): boolean => {
    const stack = new Error().stack ?? ''
    return /[/\\]node_modules[/\\]exceljs[/\\]/i.test(stack)
  }

  ;(JSZip as unknown as { loadAsync: typeof JSZip.loadAsync }).loadAsync = (async function (
    this: unknown,
    ...args: Parameters<typeof JSZip.loadAsync>
  ) {
    const isExternal = !isFromExcelJs()
    if (isExternal) stats.loadAsyncCalls += 1
    const zip = await origLoadAsync.apply(this, args)
    if (isExternal) {
      for (const [entryName, entry] of Object.entries(zip.files)) {
        if (entry.dir) continue
        const origAsync = entry.async.bind(entry)
        entry.async = (function (type: Parameters<typeof entry.async>[0], onUpdate?: Parameters<typeof entry.async>[1]) {
          if (type === 'string') {
            stats.entryStringReads.set(entryName, (stats.entryStringReads.get(entryName) ?? 0) + 1)
          }
          return origAsync(type, onUpdate)
        }) as typeof entry.async
      }
    }
    return zip
  }) as typeof JSZip.loadAsync

  JSZip.prototype.generateAsync = (function (
    this: JSZip,
    ...args: Parameters<JSZip['generateAsync']>
  ) {
    if (!isFromExcelJs()) stats.generateAsyncCalls += 1
    return origGenerateAsync.apply(this, args)
  }) as typeof JSZip.prototype.generateAsync

  try {
    return await fn(stats)
  } finally {
    ;(JSZip as unknown as { loadAsync: typeof JSZip.loadAsync }).loadAsync = origLoadAsync
    JSZip.prototype.generateAsync = origGenerateAsync
  }
}

async function main(): Promise<void> {
  // 1. Export with all 3 post-patches (duplicate/unique CF, visible comment, auto-filter criteria)
  const featureSheets = buildFeatureSheets()
  const exportedFeatureBuffer = await withJSZipSpy(async (stats) => {
    const out = await sheetsToXlsxBuffer(featureSheets)
    assert.equal(
      stats.loadAsyncCalls,
      1,
      `expected single JSZip.loadAsync on feature export, got ${stats.loadAsyncCalls}`,
    )
    assert.equal(
      stats.generateAsyncCalls,
      1,
      `expected single zip.generateAsync on feature export, got ${stats.generateAsyncCalls}`,
    )
    return out
  })

  // 2. Export with no post-patches skips JSZip completely
  const plainSheets = buildPlainSheets()
  const exportedPlainBuffer = await withJSZipSpy(async (stats) => {
    const out = await sheetsToXlsxBuffer(plainSheets)
    assert.equal(stats.loadAsyncCalls, 0, 'plain export should not call JSZip.loadAsync')
    assert.equal(stats.generateAsyncCalls, 0, 'plain export should not call zip.generateAsync')
    return out
  })

  // 3. Import of plain workbook skips JSZip completely (outside ExcelJS)
  await withJSZipSpy(async (stats) => {
    const result = await xlsxBufferToSheetsWithMetadata(exportedPlainBuffer)
    assert.equal(stats.loadAsyncCalls, 0, 'plain import should not call JSZip.loadAsync outside ExcelJS')
    assert.equal(result.hasUnsupportedCharts, false)
    assert.equal(result.unsupportedChartCount, 0)
    assert.equal(result.sheets.length, 1)
  })

  // 4. Import of full-feature workbook (charts + whole-column DV + auto-filters + visible comments + dup CF)
  const enrichedBuffer = await enrichFixtureWithChartsAndWholeColumnDv(exportedFeatureBuffer)
  await withJSZipSpy(async (stats) => {
    const result = await xlsxBufferToSheetsWithMetadata(enrichedBuffer)

    assert.equal(
      stats.loadAsyncCalls,
      1,
      `expected at most 1 JSZip.loadAsync call during full-feature import, got ${stats.loadAsyncCalls}`,
    )
    assert.equal(
      stats.entryStringReads.get('xl/workbook.xml') ?? 0,
      1,
      'xl/workbook.xml should be read once across all import extractors',
    )
    assert.equal(
      stats.entryStringReads.get('xl/_rels/workbook.xml.rels') ?? 0,
      1,
      'xl/_rels/workbook.xml.rels should be read once across all import extractors',
    )
    for (const [entryName, readCount] of stats.entryStringReads) {
      if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(entryName)) {
        assert.ok(
          readCount <= 1,
          `worksheet XML ${entryName} should be decompressed at most once, got ${readCount}`,
        )
      }
    }

    // Round-trip fidelity assertions
    assert.equal(result.hasUnsupportedCharts, true)
    assert.equal(result.unsupportedChartCount, 2)
    assert.equal(result.sheets.length, 2)

    const importedSheet1 = result.sheets[0]
    // Whole-column A:A validation recovered
    const dvEntries = Object.entries(importedSheet1.dataVerification ?? {})
    assert.ok(dvEntries.length > 10, `expected whole-column validation expansion, got ${dvEntries.length} entries`)
    assert.equal((importedSheet1.dataVerification?.['0_0'] as { value1?: string } | undefined)?.value1, 'Open,Closed,Pending')

    // Visible & hidden comments round-tripped
    const pinnedCell = importedSheet1.celldata?.find((cell) => cell.r === 1 && cell.c === 0)?.v
    assert.equal(pinnedCell?.ps?.value, 'Pinned review note')
    assert.equal(pinnedCell?.ps?.isShow, true)
    const hiddenNoteCell = importedSheet1.celldata?.find((cell) => cell.r === 2 && cell.c === 0)?.v
    assert.equal(hiddenNoteCell?.ps?.value, 'Hidden note')
    assert.equal(hiddenNoteCell?.ps?.isShow, false)

    // Auto-filter criteria round-tripped on both sheets
    assert.ok(importedSheet1.filter?.['0'], 'sheet 1 filter criteria must round-trip')
    assert.deepEqual(importedSheet1.filter?.['0']?.rowhidden, { '2': 0 })
    const importedSheet2 = result.sheets[1]
    assert.ok(importedSheet2.filter?.['0'], 'sheet 2 filter criteria must round-trip')
    assert.deepEqual(importedSheet2.filter?.['0']?.rowhidden, { '2': 0 })

    // Duplicate & unique value conditional formatting round-tripped
    const cfRules = importedSheet1.luckysheet_conditionformat_save ?? []
    const dupRules = cfRules.filter((rule) => rule.conditionName === 'duplicateValue')
    assert.equal(dupRules.length, 2, 'expected both duplicateValues and uniqueValues CF rules to round-trip')
  })

  // 5. XlsxArchiveSession deduplicates concurrent getZip() calls and clears state in dispose()
  await withJSZipSpy(async (stats) => {
    const session = new XlsxArchiveSession(enrichedBuffer)
    assert.equal(session.isDisposed, false)
    const [zipA, zipB] = await Promise.all([session.getZip(), session.getZip()])
    assert.equal(zipA, zipB)
    assert.equal(stats.loadAsyncCalls, 1)
    const [xmlA, xmlB] = await Promise.all([
      session.readWorksheetXml(0),
      session.readWorksheetXml(0),
    ])
    assert.equal(xmlA, xmlB)
    assert.ok(xmlA && xmlA.includes('<worksheet'))
    assert.equal(stats.entryStringReads.get('xl/worksheets/sheet1.xml'), 1)

    session.dispose()
    assert.equal(session.isDisposed, true)
    session.dispose() // idempotent
    await assert.rejects(() => session.getZip(), /disposed/)
    await assert.rejects(() => session.readText('xl/workbook.xml'), /disposed/)
    await assert.rejects(() => session.getWorksheetPaths(), /disposed/)
  })

  // 6. Security boundary: validateXlsxZipArchive rejects invalid payload before JSZip.loadAsync runs
  await withJSZipSpy(async (stats) => {
    const invalidBuf = asArrayBuffer(new TextEncoder().encode('not-a-valid-zip-with-charts-and-comments'))
    await assert.rejects(
      () => xlsxBufferToSheetsWithMetadata(invalidBuf),
      /Invalid XLSX archive/,
    )
    await assert.rejects(
      () => xlsxBufferToSheets(invalidBuf),
      /Invalid XLSX archive/,
    )
    assert.equal(stats.loadAsyncCalls, 0, 'invalid ZIP must be rejected before JSZip.loadAsync')
  })

  console.log('xlsx archive session regression tests passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
