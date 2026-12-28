import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import type { Cell, Sheet } from '@fortune-sheet/core'
import {
  DEFAULT_SPREADSHEET_FONT,
  DEFAULT_SPREADSHEET_FONT_SIZE,
  applyFortuneCellStyle,
  hasVisibleExplicitStyle,
} from '../src/lightweight-office/utils/xlsx-cell-formats'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../src/lightweight-office/utils/xlsx-convert'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function read(relPath: string): string {
  return readFileSync(path.join(root, relPath), 'utf8')
}

async function verifyUnstyledCellFastPath(): Promise<void> {
  // hasVisibleExplicitStyle stays consistent with the unstyled fast-path predicate.
  assert.equal(hasVisibleExplicitStyle({ v: 'plain' }), false)
  assert.equal(
    hasVisibleExplicitStyle({
      v: 42,
      ff: DEFAULT_SPREADSHEET_FONT,
      fs: DEFAULT_SPREADSHEET_FONT_SIZE,
      ct: { fa: 'General', t: 'n' },
    }),
    false,
  )
  assert.equal(hasVisibleExplicitStyle({ ct: { fa: '  general  ', t: 'g' } }), false)
  assert.equal(hasVisibleExplicitStyle({ ct: { fa: '', t: 'g' } }), false)
  assert.equal(hasVisibleExplicitStyle({ ct: { fa: '0.00', t: 'n' } }), true)
  assert.equal(hasVisibleExplicitStyle({ bl: 1 }), true)
  assert.equal(hasVisibleExplicitStyle({ fc: '#FF0000' }), true)
  assert.equal(hasVisibleExplicitStyle({ bg: '#EEEEEE' }), true)
  assert.equal(hasVisibleExplicitStyle({ ht: 0 }), true)
  assert.equal(hasVisibleExplicitStyle({ ff: 'Arial' }), true)
  assert.equal(hasVisibleExplicitStyle({ fs: 14 }), true)

  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('FastPath')

  const plainA = ws.getCell('A1')
  plainA.value = 'alpha'
  applyFortuneCellStyle(plainA, { v: 'alpha', m: 'alpha', ct: { fa: 'General', t: 'g' } })

  const plainB = ws.getCell('A2')
  plainB.value = 123
  applyFortuneCellStyle(plainB, {
    v: 123,
    m: '123',
    ff: DEFAULT_SPREADSHEET_FONT,
    fs: DEFAULT_SPREADSHEET_FONT_SIZE,
    ct: { fa: 'General', t: 'n' },
  })

  // Slow-path cell that resolves to identical default style shares the same cached style object.
  const defaultViaSlowPath = ws.getCell('A3')
  defaultViaSlowPath.value = 'gamma'
  applyFortuneCellStyle(defaultViaSlowPath, {
    v: 'gamma',
    bl: '0' as unknown as number,
    ct: { fa: 'general', t: 'g' },
  })

  assert.equal(plainA.style, plainB.style, 'unstyled cells must share the single per-workbook defaultStyle')
  assert.equal(plainA.font, plainB.font, 'unstyled cells must share the single per-workbook defaultFont')
  assert.equal(plainA.style, defaultViaSlowPath.style, 'slow-path default cell should share the seeded defaultStyle')
  assert.equal(plainA.font?.name, DEFAULT_SPREADSHEET_FONT)
  assert.equal(plainA.font?.size, DEFAULT_SPREADSHEET_FONT_SIZE)
  assert.equal(plainA.font?.bold, false)

  // Unstyled Date cell must NOT share defaultStyle with non-Date cells so ExcelJS
  // date numFmt mutation during serialization never leaks to plain cells.
  const dateCell = ws.getCell('B1')
  dateCell.value = new Date('2026-04-01T00:00:00.000Z')
  applyFortuneCellStyle(dateCell, { v: 46113, ct: { fa: 'General', t: 'd' } })
  assert.notEqual(dateCell.style, plainA.style, 'Date cells must not share defaultStyle with non-Date cells')
  assert.equal(dateCell.font, plainA.font, 'Date cell still shares defaultFont')

  // Styled cell must not share defaultStyle.
  const styledCell = ws.getCell('C1')
  styledCell.value = 'bold'
  applyFortuneCellStyle(styledCell, { v: 'bold', bl: 1, bg: '#E8EEF5' })
  assert.notEqual(styledCell.style, plainA.style)
  assert.equal(styledCell.font?.bold, true)

  // Pre-bordered unstyled cell keeps its border and gets defaultFont without mutating defaultStyle.
  const borderedCell = ws.getCell('D1')
  borderedCell.value = 'boxed'
  borderedCell.border = { top: { style: 'thin', color: { argb: 'FF000000' } } }
  applyFortuneCellStyle(borderedCell, { v: 'boxed' })
  assert.ok(borderedCell.border?.top, 'existing border must be preserved')
  assert.equal(borderedCell.font, plainA.font)
  assert.equal(plainA.border, undefined, 'defaultStyle must not be mutated by bordered cell')

  // Separate workbook gets its own independent defaultStyle instance.
  const wb2 = new ExcelJS.Workbook()
  const ws2 = wb2.addWorksheet('Other')
  const otherPlain = ws2.getCell('A1')
  otherPlain.value = 'other'
  applyFortuneCellStyle(otherPlain, { v: 'other' })
  assert.notEqual(otherPlain.style, plainA.style)

  // Standalone mock cell without a workbook falls back cleanly to a fresh font object.
  const mockCellA = { value: 'm1' } as ExcelJS.Cell
  const mockCellB = { value: 'm2' } as ExcelJS.Cell
  applyFortuneCellStyle(mockCellA, { v: 'm1' })
  applyFortuneCellStyle(mockCellB, { v: 'm2' })
  assert.equal(mockCellA.font?.name, DEFAULT_SPREADSHEET_FONT)
  assert.equal(mockCellA.font?.size, DEFAULT_SPREADSHEET_FONT_SIZE)
  assert.notEqual(mockCellA.font, mockCellB.font)
}

async function verifyFusedPostExportZipPatchesAndSharedImport(): Promise<void> {
  // 1. Plain sheet with zero post-export patches round-trips cleanly.
  const plainSheet: Sheet = {
    name: 'Plain',
    id: 'plain_0',
    order: 0,
    status: 1,
    row: 100,
    column: 20,
    celldata: [
      { r: 0, c: 0, v: { v: 'Header', m: 'Header', bl: 1, bg: '#DDEEFF' } },
      { r: 0, c: 1, v: { v: 'Amount', m: 'Amount', bl: 1, bg: '#DDEEFF' } },
      { r: 1, c: 0, v: { v: 'Item A', m: 'Item A', ct: { fa: 'General', t: 'g' } } },
      { r: 1, c: 1, v: { v: 123.45, m: '123.45', ct: { fa: 'General', t: 'n' } } },
    ],
  }
  const plainBuf = await sheetsToXlsxBuffer([plainSheet])
  const importedPlain = await xlsxBufferToSheets(plainBuf)
  assert.equal(importedPlain.length, 1)
  assert.equal(importedPlain[0].celldata?.find((c) => c.r === 1 && c.c === 0)?.v?.v, 'Item A')
  assert.equal(importedPlain[0].celldata?.find((c) => c.r === 1 && c.c === 1)?.v?.v, 123.45)

  // 2. Combined sheet requiring ALL THREE post-export ZIP patches (duplicateValues CF,
  // visible comment, active AutoFilter criteria) + data validation (for shared import JSZip).
  const combinedSheet: Sheet = {
    name: 'Combined',
    id: 'combined_0',
    order: 0,
    status: 1,
    row: 84,
    column: 60,
    celldata: [
      { r: 0, c: 0, v: { v: 'Category', m: 'Category', bl: 1 } },
      { r: 0, c: 1, v: { v: 'Score', m: 'Score', bl: 1 } },
      {
        r: 1,
        c: 0,
        v: {
          v: 'Alpha',
          m: 'Alpha',
          ps: { left: null, top: null, width: null, height: null, value: 'Pinned note', isShow: true },
        },
      },
      { r: 1, c: 1, v: { v: 10, m: '10' } },
      { r: 2, c: 0, v: { v: 'Beta', m: 'Beta' } },
      { r: 2, c: 1, v: { v: 10, m: '10' } },
      { r: 3, c: 0, v: { v: 'Alpha', m: 'Alpha' } },
      { r: 3, c: 1, v: { v: 20, m: '20' } },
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
      '1_1': {
        type: 'number_integer',
        type2: 'between',
        value1: '0',
        value2: '100',
        prohibitInput: true,
        hintShow: false,
      },
    } as Sheet['dataVerification'],
    luckysheet_conditionformat_save: [
      {
        type: 'default',
        conditionName: 'duplicateValue',
        conditionValue: ['0'],
        cellrange: [{ row: [1, 3], column: [1, 1] }],
        format: { textColor: '#9C0006', cellColor: '#FFC7CE' },
      },
    ],
  }

  const combinedBuf = await sheetsToXlsxBuffer([combinedSheet])

  // Verify raw OOXML inside the single-pass patched archive.
  const zip = await JSZip.loadAsync(combinedBuf)
  const sheetXml = await zip.file('xl/worksheets/sheet1.xml')?.async('string')
  assert.ok(sheetXml, 'sheet1.xml must exist')
  assert.match(sheetXml, /<cfRule\b[^>]*type="duplicateValues"/, 'duplicateValues CF rule must be patched')
  assert.match(sheetXml, /<filterColumn\b[^>]*colId="0"/, 'AutoFilter criteria must be patched')
  const vmlXml = await zip.file('xl/drawings/vmlDrawing1.vml')?.async('string')
  assert.ok(vmlXml, 'vmlDrawing1.vml must exist')
  assert.match(vmlXml, /<x:Visible\/>/, 'visible comment VML marker must be patched')

  // Round-trip import verifies shared JSZip path restores comments, autofilter, DV, and CF.
  const reimported = await xlsxBufferToSheets(combinedBuf)
  assert.equal(reimported.length, 1)
  const reSheet = reimported[0]
  const commentCell = reSheet.celldata?.find((c) => c.r === 1 && c.c === 0)?.v as Cell | undefined
  assert.equal(commentCell?.ps?.value, 'Pinned note')
  assert.equal(commentCell?.ps?.isShow, true)
  assert.ok(reSheet.filter && reSheet.filter['0'], 'AutoFilter criteria must round-trip')
  assert.ok(reSheet.dataVerification && (reSheet.dataVerification as Record<string, unknown>)['1_1'], 'dataVerification must round-trip')
  assert.ok(
    reSheet.luckysheet_conditionformat_save?.some((rule) => rule.conditionName === 'duplicateValue'),
    'duplicateValue conditional format must round-trip',
  )
}

function verifySourceContracts(): void {
  const formatsSrc = read('src/lightweight-office/utils/xlsx-cell-formats.ts')
  assert.match(
    formatsSrc,
    /if \(!hasVisibleExplicitStyle\(cell\) && !\(excelCell\.value instanceof Date\)\)/,
    'applyFortuneCellStyle must guard the unstyled non-Date fast path with hasVisibleExplicitStyle',
  )

  const convertSrc = read('src/lightweight-office/utils/xlsx-convert.ts')
  assert.match(
    convertSrc,
    /activeRow = worksheet\.getRow\(entry\.r \+ 1\)/,
    'sheetsToXlsxBuffer must cache activeRow per row index',
  )
  assert.match(
    convertSrc,
    /pendingDupCf\.size === 0\s*&& !hasCommentPatches\s*&& pendingAutoFilters\.size === 0\s*&& !hasHyperlinksToPatch\s*&& !hasDefinedNamesToPatch/,
    'sheetsToXlsxBuffer must return rawBuffer directly when no post-export ZIP patches apply',
  )
  assert.doesNotMatch(
    convertSrc,
    /patchDuplicateValueRulesInXlsxBuffer|patchVisibleCommentsInXlsxBuffer|patchCommentsInXlsxBuffer|patchAutoFilterCriteriaInXlsxBuffer|patchHyperlinksInXlsxBuffer|patchDefinedNamesInXlsxBuffer/,
    'sheetsToXlsxBuffer must use fused single-pass ZIP patching instead of sequential buffer patchers',
  )
}

async function main(): Promise<void> {
  await verifyUnstyledCellFastPath()
  await verifyFusedPostExportZipPatchesAndSharedImport()
  verifySourceContracts()
  console.log('xlsx-export-fast-path tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
