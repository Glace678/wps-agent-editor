import test from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import {
  FormulaCache,
  clearMeasureTextCache,
  defaultContext,
  execFunctionGroup,
  getCellTextInfo,
  groupValuesRefresh,
  handlePaste,
  selectionCache,
  setFormulaCellInfoMap,
  sortDataRange,
} from '@fortune-sheet/core'

function createSheetContext(sheetId: string, name: string, data: any[][], calcChain: any[] = []) {
  const ctx: any = defaultContext()
  ctx.currentSheetId = sheetId
  ctx.allowEdit = true
  ctx.formulaCache = new FormulaCache()
  ctx.groupValuesRefreshData = []
  ctx.luckysheetCellUpdate = []
  ctx.luckysheet_select_save = [{ row: [0, 0], column: [0, 0] }]
  ctx.luckysheetfile = [
    {
      id: sheetId,
      name,
      index: sheetId,
      order: 0,
      status: 1,
      row: data.length,
      column: data[0]?.length ?? 0,
      data,
      config: {},
      calcChain,
    },
  ]
  ctx.config = ctx.luckysheetfile[0].config
  return ctx
}

function createMockRenderCtx() {
  return {
    font: '10pt Arial',
    textAlign: 'start',
    measureText(text: string) {
      const s = String(text ?? '')
      return {
        width: s.length * 8,
        actualBoundingBoxAscent: 8,
        actualBoundingBoxDescent: 2,
      }
    },
  }
}

function extractRenderedText(textInfo: any): string {
  if (!textInfo || !Array.isArray(textInfo.values)) return ''
  return textInfo.values.map((item: any) => String(item?.content ?? '')).join('')
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

test('plain text and TSV paste over inlineStr cells clears ct.s, resets ct.t, preserves styles, and renders new text', () => {
  clearMeasureTextCache()
  const data: any[][] = [
    [
      {
        v: 'Old Rich Text',
        m: 'Old Rich Text',
        bg: '#ffeeaa',
        fc: '#222222',
        ct: {
          fa: 'General',
          t: 'inlineStr',
          s: [
            { v: 'Old ', bl: 1 },
            { v: 'Rich Text', it: 1 },
          ],
        },
      },
      {
        v: 'Old Text Format',
        m: 'Old Text Format',
        bg: '#ddeeff',
        ct: {
          fa: '@',
          t: 'inlineStr',
          s: [{ v: 'Old Text Format', bl: 1 }],
        },
      },
    ],
  ]

  const ctx = createSheetContext('sheet-paste', 'Sheet1', data)
  const renderCtx = createMockRenderCtx()

  const beforeInfo = getCellTextInfo(data[0][0], renderCtx as any, ctx, { cellWidth: 160, cellHeight: 24, r: 0, c: 0 }, ctx)
  assert.equal(extractRenderedText(beforeInfo), 'Old Rich Text')

  const pasteEvent: any = {
    preventDefault() {},
    clipboardData: {
      files: [],
      getData(type: string) {
        if (type === 'text/plain') return 'NewPlain\t00123'
        return ''
      },
    },
  }

  selectionCache.isPasteAction = true
  handlePaste(ctx, pasteEvent)
  clearMeasureTextCache()

  const cellA1 = data[0][0]
  assert.equal(cellA1.v, 'NewPlain')
  assert.equal(cellA1.m, 'NewPlain')
  assert.equal(cellA1.bg, '#ffeeaa')
  assert.equal(cellA1.fc, '#222222')
  assert.equal(cellA1.ct.s, undefined)
  assert.equal(cellA1.ct.t, 'g')

  const afterInfo = getCellTextInfo(cellA1, renderCtx as any, ctx, { cellWidth: 160, cellHeight: 24, r: 0, c: 0 }, ctx)
  assert.equal(extractRenderedText(afterInfo), 'NewPlain')

  const cellB1 = data[0][1]
  assert.equal(cellB1.v, '00123')
  assert.equal(cellB1.m, '00123')
  assert.equal(cellB1.bg, '#ddeeff')
  assert.equal(cellB1.ct.fa, '@')
  assert.equal(cellB1.ct.s, undefined)
  assert.equal(cellB1.ct.t, 's')
})

test('sortDataRange recalculates in-range formulas, external dependent E5, and refreshes calcChain entries', () => {
  const sheetId = 'sheet-sort'
  const data: any[][] = Array.from({ length: 6 }, () => Array.from({ length: 6 }, () => null))

  // A1:B3 unsorted data with row-relative formulas in column B
  data[0][0] = { v: 30, m: '30', ct: { fa: 'General', t: 'n' } }
  data[0][1] = { v: 60, m: '60', f: '=A1*2', ct: { fa: 'General', t: 'n' } }
  data[1][0] = { v: 10, m: '10', ct: { fa: 'General', t: 'n' } }
  data[1][1] = { v: 20, m: '20', f: '=A2*2', ct: { fa: 'General', t: 'n' } }
  data[2][0] = { v: 20, m: '20', ct: { fa: 'General', t: 'n' } }
  data[2][1] = { v: 40, m: '40', f: '=A3*2', ct: { fa: 'General', t: 'n' } }

  // External dependent formula E5 = =A1*100
  data[4][4] = { v: 3000, m: '3000', f: '=A1*100', ct: { fa: 'General', t: 'n' } }

  const calcChain = [
    { r: 0, c: 1, id: sheetId, func: [true, 60, '=A1*2'] },
    { r: 1, c: 1, id: sheetId, func: [true, 20, '=A2*2'] },
    { r: 2, c: 1, id: sheetId, func: [true, 40, '=A3*2'] },
    { r: 4, c: 4, id: sheetId, func: [true, 3000, '=A1*100'] },
  ]

  const ctx = createSheetContext(sheetId, 'Sheet1', data, calcChain)
  const dataRange = [
    [data[0][0], data[0][1]],
    [data[1][0], data[1][1]],
    [data[2][0], data[2][1]],
  ]

  sortDataRange(ctx, data, dataRange, 0, true, 0, 2, 0, 1)

  assert.equal(data[0][0].v, 10)
  assert.equal(data[0][1].f, '=A1*2')
  assert.equal(data[0][1].v, 20)
  assert.equal(data[1][0].v, 20)
  assert.equal(data[1][1].v, 40)
  assert.equal(data[2][0].v, 30)
  assert.equal(data[2][1].v, 60)

  // External dependent formula E5 must recompute from A1 = 10 -> 1000
  assert.equal(data[4][4].v, 1000)

  const sheetCalcChain = ctx.luckysheetfile[0].calcChain
  const b1Chain = sheetCalcChain.find((entry: any) => entry.r === 0 && entry.c === 1 && entry.id === sheetId)
  const e5Chain = sheetCalcChain.find((entry: any) => entry.r === 4 && entry.c === 4 && entry.id === sheetId)

  assert.ok(b1Chain, 'calcChain should contain B1')
  assert.deepEqual(b1Chain.func, [true, 20, '=A1*2'])
  assert.ok(e5Chain, 'calcChain should contain E5')
  assert.deepEqual(e5Chain.func, [true, 1000, '=A1*100'])
})

test('4000-row D{r}=SUM(A{r}:C{r}) single-cell edit recalculation is exact and sharply faster than 73.203 ms baseline', () => {
  const sheetId = 'sheet-perf'
  const rowCount = 4000
  const data: any[][] = new Array(rowCount)
  const calcChain: any[] = new Array(rowCount)

  for (let r = 0; r < rowCount; r += 1) {
    const rowNum = r + 1
    data[r] = [
      { v: 1, m: '1', ct: { fa: 'General', t: 'n' } },
      { v: 2, m: '2', ct: { fa: 'General', t: 'n' } },
      { v: 3, m: '3', ct: { fa: 'General', t: 'n' } },
      { v: 6, m: '6', f: `=SUM(A${rowNum}:C${rowNum})`, ct: { fa: 'General', t: 'n' } },
    ]
    calcChain[r] = { r, c: 3, id: sheetId, func: [true, 6, `=SUM(A${rowNum}:C${rowNum})`] }
  }

  const ctx = createSheetContext(sheetId, 'Sheet1', data, calcChain)
  ctx.formulaCache.formulaCellInfoMap = {}
  setFormulaCellInfoMap(ctx, calcChain, data)

  const iterations = 9
  const samplesMs: number[] = []
  for (let i = 0; i < iterations; i += 1) {
    const nextA1 = i === iterations - 1 ? 100 : 10 + i
    data[0][0].v = nextA1
    data[0][0].m = String(nextA1)
    const t0 = performance.now()
    execFunctionGroup(ctx, 0, 0, nextA1, sheetId, data)
    groupValuesRefresh(ctx)
    const elapsedMs = performance.now() - t0
    samplesMs.push(elapsedMs)
  }

  // Final iteration sets A1 = 100, with B1 = 2 and C1 = 3 -> D1 = 105
  assert.equal(data[0][3].v, 105)
  assert.equal(data[1][3].v, 6)

  const sorted = [...samplesMs].sort((a, b) => a - b)
  const medianMs = percentile(sorted, 50)
  const p95Ms = percentile(sorted, 95)
  console.log(
    `[perf] 4000-row execFunctionGroup (${iterations} iters): median=${medianMs.toFixed(3)}ms p95=${p95Ms.toFixed(3)}ms samples=${samplesMs.map((v) => v.toFixed(2)).join(',')}`,
  )

  // Baseline linear scan is ~73.203 ms median (84.649 ms p95); indexed range lookup should be well under 20 ms median / 35 ms p95
  assert.ok(medianMs < 20, `expected median < 20 ms, got ${medianMs.toFixed(3)} ms`)
  assert.ok(p95Ms < 35, `expected p95 < 35 ms, got ${p95Ms.toFixed(3)} ms`)
})
