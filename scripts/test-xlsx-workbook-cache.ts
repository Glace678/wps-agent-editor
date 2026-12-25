import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ExcelJS from 'exceljs'
import type { Cell, Sheet } from '@fortune-sheet/core'
import { invalidatePreparedFileCache } from '../src/lightweight-office/utils/file-io'
import {
  clearWorkbookSheetsCache,
  estimateWorkbookSheetsBytes,
  getCachedWorkbookEntry,
  getWorkbookSheetsCacheStats,
  hasCachedWorkbookSheets,
  setCachedWorkbookSheets,
} from '../src/lightweight-office/utils/xlsx-workbook-cache'
import { sheetsToXlsxBuffer, xlsxBufferToSheets } from '../src/lightweight-office/utils/xlsx-convert'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MIB = 1024 * 1024
const SINGLE_CAP = 15 * MIB
const TOTAL_CAP = 30 * MIB

// 1x1 transparent PNG
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function makeStringHeavySheet(cellCount: number, charsPerField: number): Sheet {
  const celldata: NonNullable<Sheet['celldata']> = []
  const text = 'x'.repeat(charsPerField)
  for (let i = 0; i < cellCount; i += 1) {
    celldata.push({
      r: Math.floor(i / 10),
      c: i % 10,
      v: {
        v: text,
        m: text,
        ps: {
          left: null,
          top: null,
          width: null,
          height: null,
          value: text,
          isShow: false,
        },
      },
    })
  }
  return {
    name: 'StringHeavy',
    id: 'sheet_string_heavy',
    row: 200,
    column: 20,
    status: 1,
    celldata,
  }
}

async function run() {
  clearWorkbookSheetsCache()

  // 1. Tab-close invalidation via invalidatePreparedFileCache(path) and invalidatePreparedFileCache().
  const stat = { size: 4096, modifiedAt: 1700000001000 }
  const smallSheets: Sheet[] = [
    {
      name: 'TabA',
      id: 'tab_a',
      row: 84,
      column: 60,
      status: 1,
      celldata: [{ r: 0, c: 0, v: { v: 'hello', m: 'hello' } }],
    },
  ]
  const otherSheets: Sheet[] = [
    {
      name: 'TabB',
      id: 'tab_b',
      row: 84,
      column: 60,
      status: 1,
      celldata: [{ r: 0, c: 0, v: { v: 'world', m: 'world' } }],
    },
  ]

  setCachedWorkbookSheets('C:\\Docs\\TabA.xlsx', stat, smallSheets, 'fp-a')
  setCachedWorkbookSheets('C:\\Docs\\TabB.xlsx', stat, otherSheets, 'fp-b')
  assert.equal(getWorkbookSheetsCacheStats().entries, 2)
  assert.equal(hasCachedWorkbookSheets('C:/Docs/TabA.xlsx'), true)
  assert.equal(hasCachedWorkbookSheets('C:/Docs/TabB.xlsx'), true)

  // Closing TabA must evict only TabA immediately.
  invalidatePreparedFileCache('C:/Docs/TabA.xlsx')
  assert.equal(hasCachedWorkbookSheets('C:\\Docs\\TabA.xlsx'), false)
  assert.equal(getCachedWorkbookEntry('C:\\Docs\\TabA.xlsx', stat), null)
  assert.equal(hasCachedWorkbookSheets('C:\\Docs\\TabB.xlsx'), true)
  assert.equal(getWorkbookSheetsCacheStats().entries, 1)

  // Clearing prepared file cache with no path must clear all workbookCache entries.
  setCachedWorkbookSheets('C:\\Docs\\TabC.xlsx', stat, smallSheets, 'fp-c')
  assert.equal(getWorkbookSheetsCacheStats().entries, 2)
  invalidatePreparedFileCache()
  assert.deepEqual(getWorkbookSheetsCacheStats(), { entries: 0, estimatedBytes: 0 })
  assert.equal(hasCachedWorkbookSheets('C:\\Docs\\TabB.xlsx'), false)
  assert.equal(hasCachedWorkbookSheets('C:\\Docs\\TabC.xlsx'), false)

  // 2. 1,000-cell benchmark with 2,000-character v, m, and comment strings:
  //    True UTF-16 string bytes = 1,000 * 3 * 2,000 * 2 = 12,000,000 bytes (11.444 MiB).
  const benchmarkSheet = makeStringHeavySheet(1000, 2000)
  const benchmarkActualBytes = 1000 * 3 * 2000 * 2
  const benchmarkEstimated = estimateWorkbookSheetsBytes([benchmarkSheet])
  assert.ok(
    benchmarkEstimated >= 11.44 * MIB,
    `expected >= 11.44 MiB, got ${(benchmarkEstimated / MIB).toFixed(2)} MiB`,
  )
  assert.ok(
    benchmarkEstimated <= benchmarkActualBytes * 1.5,
    `expected within 1.5x of ${benchmarkActualBytes} bytes, got ${benchmarkEstimated} bytes`,
  )

  // 3. Rich-text inline runs (ct.s) byte estimation.
  const runText = 'r'.repeat(1000)
  const richTextSheet: Sheet = {
    name: 'RichText',
    id: 'sheet_rt',
    row: 100,
    column: 20,
    status: 1,
    celldata: Array.from({ length: 500 }, (_, i) => ({
      r: i,
      c: 0,
      v: {
        ct: {
          fa: 'General',
          t: 'inlineStr',
          s: [
            { v: runText, bl: 1 },
            { v: runText, it: 1 },
          ],
        },
      } as unknown as Cell,
    })),
  }
  const richActualBytes = 500 * 2 * 1000 * 2
  const richEstimated = estimateWorkbookSheetsBytes([richTextSheet])
  assert.ok(richEstimated >= richActualBytes, `rich text undercounted: ${richEstimated} < ${richActualBytes}`)
  assert.ok(richEstimated <= richActualBytes * 1.5, `rich text overcounted: ${richEstimated} > ${richActualBytes * 1.5}`)

  // 4. Formula strings (f) byte estimation.
  const formulaText = '=' + 'A'.repeat(2000)
  const formulaSheet: Sheet = {
    name: 'Formulas',
    id: 'sheet_f',
    row: 100,
    column: 20,
    status: 1,
    celldata: Array.from({ length: 500 }, (_, i) => ({
      r: i,
      c: 0,
      v: { f: formulaText },
    })),
  }
  const formulaActualBytes = 500 * formulaText.length * 2
  const formulaEstimated = estimateWorkbookSheetsBytes([formulaSheet])
  assert.ok(formulaEstimated >= formulaActualBytes)
  assert.ok(formulaEstimated <= formulaActualBytes * 1.5)

  // 5. Dense sheet.data matrix byte estimation (and no 2x double-counting when celldata also present).
  const denseText = 'd'.repeat(2000)
  const denseMatrix: Array<Array<Cell | null>> = Array.from({ length: 100 }, () =>
    Array.from({ length: 60 }, () => null),
  )
  for (let i = 0; i < 500; i += 1) {
    denseMatrix[Math.floor(i / 10)][i % 10] = { v: denseText, m: denseText }
  }
  const denseSheet: Sheet = {
    name: 'DenseMatrix',
    id: 'sheet_dense',
    row: 100,
    column: 60,
    status: 1,
    data: denseMatrix,
  }
  const denseActualBytes = 500 * 2 * 2000 * 2
  const denseEstimated = estimateWorkbookSheetsBytes([denseSheet])
  assert.ok(denseEstimated >= denseActualBytes, `dense sheet undercounted: ${denseEstimated} < ${denseActualBytes}`)
  assert.ok(denseEstimated <= denseActualBytes * 1.5, `dense sheet overcounted: ${denseEstimated} > ${denseActualBytes * 1.5}`)

  const bothDataAndCelldata: Sheet = {
    ...denseSheet,
    celldata: Array.from({ length: 500 }, (_, i) => ({
      r: Math.floor(i / 10),
      c: i % 10,
      v: { v: denseText, m: denseText },
    })),
  }
  const bothEstimated = estimateWorkbookSheetsBytes([bothDataAndCelldata])
  assert.equal(bothEstimated, denseEstimated, 'must not double-count celldata when sheet.data is populated')

  // 6. Enforce 15 MiB single-workbook cap and 30 MiB total cache cap.
  clearWorkbookSheetsCache()
  // 1,400 cells * 12,000 UTF-16 bytes = 16.02 MiB > 15 MiB single cap.
  const oversizedSheet = makeStringHeavySheet(1400, 2000)
  assert.ok(estimateWorkbookSheetsBytes([oversizedSheet]) > SINGLE_CAP)

  // First cache a small entry for the path, then attempt to cache the oversized version:
  // the oversized version must not be cached and must evict the stale entry.
  setCachedWorkbookSheets('/work/huge.xlsx', stat, smallSheets)
  assert.equal(hasCachedWorkbookSheets('/work/huge.xlsx'), true)
  setCachedWorkbookSheets('/work/huge.xlsx', stat, [oversizedSheet])
  assert.equal(hasCachedWorkbookSheets('/work/huge.xlsx'), false)
  assert.deepEqual(getWorkbookSheetsCacheStats(), { entries: 0, estimatedBytes: 0 })

  // Three ~11.75 MiB workbooks: each < 15 MiB, combined > 30 MiB -> oldest evicted, total <= 30 MiB.
  const wb1 = [makeStringHeavySheet(1000, 2000)]
  const wb2 = [makeStringHeavySheet(1000, 2000)]
  const wb3 = [makeStringHeavySheet(1000, 2000)]
  setCachedWorkbookSheets('/work/heavy1.xlsx', stat, wb1)
  setCachedWorkbookSheets('/work/heavy2.xlsx', stat, wb2)
  assert.equal(getWorkbookSheetsCacheStats().entries, 2)
  assert.ok(getWorkbookSheetsCacheStats().estimatedBytes <= TOTAL_CAP)

  setCachedWorkbookSheets('/work/heavy3.xlsx', stat, wb3)
  const afterThird = getWorkbookSheetsCacheStats()
  assert.equal(afterThird.entries, 2, '30 MiB total cap must evict oldest 11.75 MiB workbook')
  assert.ok(afterThird.estimatedBytes <= TOTAL_CAP)
  assert.equal(hasCachedWorkbookSheets('/work/heavy1.xlsx'), false)
  assert.equal(hasCachedWorkbookSheets('/work/heavy2.xlsx'), true)
  assert.equal(hasCachedWorkbookSheets('/work/heavy3.xlsx'), true)
  clearWorkbookSheetsCache()

  // 7. Multi-sheet .xlsx open/save round-trip fidelity (formulas, rich text, comments, styles, borders, images).
  const wb = new ExcelJS.Workbook()
  const s1 = wb.addWorksheet('DataSheet')
  s1.getCell('A1').value = 42
  s1.getCell('A2').value = { formula: 'A1*2', result: 84 }
  s1.getCell('B1').value = {
    richText: [
      { text: 'Bold ', font: { bold: true, color: { argb: 'FFFF0000' } } },
      { text: 'Normal', font: { italic: true } },
    ],
  }
  s1.getCell('B1').note = 'Rich text comment'
  s1.getCell('C1').value = 'Styled'
  s1.getCell('C1').fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFFFFF00' },
  }
  s1.getCell('C1').border = {
    top: { style: 'thin', color: { argb: 'FF112233' } },
  }
  const imgId = wb.addImage({ base64: SAMPLE_PNG_BASE64, extension: 'png' })
  s1.addImage(imgId, {
    tl: { col: 1, row: 3 },
    ext: { width: 64, height: 32 },
  })

  const s2 = wb.addWorksheet('SecondSheet')
  s2.getCell('A1').value = 'Second sheet text'
  s2.getCell('A1').note = 'Second sheet note'
  s2.addImage(imgId, {
    tl: { col: 0, row: 2 },
    ext: { width: 48, height: 24 },
  })

  const rawBuf = await wb.xlsx.writeBuffer() as ArrayBuffer | Uint8Array
  const initialBuffer = rawBuf instanceof ArrayBuffer
    ? rawBuf
    : rawBuf.buffer.slice(rawBuf.byteOffset, rawBuf.byteOffset + rawBuf.byteLength) as ArrayBuffer

  const imported = await xlsxBufferToSheets(initialBuffer)
  assert.equal(imported.length, 2)
  const exported = await sheetsToXlsxBuffer(imported)
  const roundTripped = await xlsxBufferToSheets(exported)

  assert.equal(roundTripped.length, 2)
  assert.equal(roundTripped[0].name, 'DataSheet')
  assert.equal(roundTripped[1].name, 'SecondSheet')

  const findCell = (sheet: Sheet, r: number, c: number) =>
    sheet.celldata?.find((entry) => entry.r === r && entry.c === c)?.v

  assert.equal(findCell(roundTripped[0], 0, 0)?.v, 42)
  assert.equal(findCell(roundTripped[0], 1, 0)?.f, '=A1*2')
  const rtCell = findCell(roundTripped[0], 0, 1)
  assert.equal(rtCell?.ct?.t, 'inlineStr')
  assert.equal(rtCell?.ct?.s?.length, 2)
  assert.equal(rtCell?.ct?.s?.[0]?.v, 'Bold ')
  assert.equal(rtCell?.ct?.s?.[1]?.v, 'Normal')
  assert.equal(rtCell?.ps?.value, 'Rich text comment')
  assert.equal(findCell(roundTripped[0], 0, 2)?.bg, '#FFFF00')
  assert.ok((roundTripped[0].config?.borderInfo?.length ?? 0) >= 1)
  assert.equal(roundTripped[0].images?.length, 1)

  const s2Cell = findCell(roundTripped[1], 0, 0)
  assert.equal(s2Cell?.v, 'Second sheet text')
  assert.equal(s2Cell?.ps?.value, 'Second sheet note')
  assert.equal(roundTripped[1].images?.length, 1)

  // 8. Source guards for ExcelEditor.tsx buffer/snapshot release and cache subscription.
  const excelEditorSrc = fs.readFileSync(
    path.join(root, 'src', 'lightweight-office', 'editors', 'ExcelEditor.tsx'),
    'utf8',
  )
  assert.match(excelEditorSrc, /prefetchedBuffer\s*=\s*null/)
  assert.match(excelEditorSrc, /buffer\s*=\s*null/)
  assert.match(excelEditorSrc, /snapshot\s*=\s*null/)

  const cacheSrc = fs.readFileSync(
    path.join(root, 'src', 'lightweight-office', 'utils', 'xlsx-workbook-cache.ts'),
    'utf8',
  )
  assert.match(cacheSrc, /onPreparedFileCacheInvalidate\s*\(/)

  console.log('xlsx-workbook-cache regression tests passed')
}

run().catch((error) => {
  console.error(error)
  process.exit(1)
})
