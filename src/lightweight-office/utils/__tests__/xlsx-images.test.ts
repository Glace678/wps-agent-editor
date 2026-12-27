import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import type { Sheet } from '@fortune-sheet/core'
import { applyFortuneImages, collectFortuneImages } from '../xlsx-images'

// Minimal valid 1x1 transparent PNG.
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const SAMPLE_PNG_DATA_URI = `data:image/png;base64,${SAMPLE_PNG_BASE64}`
const EMU_PER_PIXEL = 9525

function makeHiddenMap(count: number): Record<string, number> {
  const hidden: Record<string, number> = {}
  for (let i = 0; i < count; i += 1) {
    hidden[String(i)] = 1
  }
  return hidden
}

function createWorkbookWithImage(range: Parameters<ExcelJS.Worksheet['addImage']>[1]) {
  const workbook = new ExcelJS.Workbook()
  const worksheet = workbook.addWorksheet('Sheet1')
  const imageId = workbook.addImage({
    extension: 'png',
    base64: SAMPLE_PNG_BASE64,
  })
  worksheet.addImage(imageId, range)
  return { workbook, worksheet }
}

// CASE_07 (1): Import at (col 5, row 10) with first 5 columns and 10 rows hidden yields visual (0, 0).
{
  const { workbook, worksheet } = createWorkbookWithImage({
    tl: { nativeCol: 5, nativeColOff: 0, nativeRow: 10, nativeRowOff: 0 } as ExcelJS.Anchor,
    br: { nativeCol: 7, nativeColOff: 0, nativeRow: 12, nativeRowOff: 0 } as ExcelJS.Anchor,
    editAs: 'oneCell',
  })
  const config: Sheet['config'] = {
    colhidden: makeHiddenMap(5),
    rowhidden: makeHiddenMap(10),
  }

  const images = collectFortuneImages(workbook, worksheet, config)
  assert.ok(images && images.length === 1, 'Expected 1 imported image')
  assert.equal(images[0].left, 0, 'Import at (col 5, row 10) should yield left=0')
  assert.equal(images[0].top, 0, 'Import at (col 5, row 10) should yield top=0')
  assert.equal(images[0].width, 146, 'Two visible default columns should have width=146')
  assert.equal(images[0].height, 38, 'Two visible default rows should have height=38')
}

// CASE_07 (2): Span over hidden rows 0..9 and visible rows 10..11 yields height=38,
// even when hidden anchor cells carry non-zero EMU offsets and stored positive rowlen/columnlen.
{
  const { workbook, worksheet } = createWorkbookWithImage({
    tl: {
      nativeCol: 0,
      nativeColOff: 15 * EMU_PER_PIXEL,
      nativeRow: 0,
      nativeRowOff: 10 * EMU_PER_PIXEL,
    } as ExcelJS.Anchor,
    br: {
      nativeCol: 7,
      nativeColOff: 0,
      nativeRow: 12,
      nativeRowOff: 0,
    } as ExcelJS.Anchor,
    editAs: 'oneCell',
  })
  const config: Sheet['config'] = {
    colhidden: makeHiddenMap(5),
    rowhidden: makeHiddenMap(10),
    columnlen: { '0': 120, '2': 95 },
    rowlen: { '0': 40, '5': 60 },
  }

  const images = collectFortuneImages(workbook, worksheet, config)
  assert.ok(images && images.length === 1, 'Expected 1 imported image spanning hidden rows')
  assert.equal(images[0].left, 0, 'Hidden tl column offset must be clamped to 0')
  assert.equal(images[0].top, 0, 'Hidden tl row offset must be clamped to 0')
  assert.equal(images[0].width, 146, 'Only visible columns 5..6 should contribute to width')
  assert.equal(images[0].height, 38, 'Only visible rows 10..11 should contribute to height')
}

// CASE_07 (3): Export at visual (0, 0) with first 5 columns and 10 rows hidden yields (nativeCol=5, nativeRow=10).
{
  const workbook = new ExcelJS.Workbook()
  const worksheet = workbook.addWorksheet('Sheet1')
  const sheet: Sheet = {
    name: 'Sheet1',
    id: 'sheet_0',
    config: {
      colhidden: makeHiddenMap(5),
      rowhidden: makeHiddenMap(10),
    },
    images: [
      {
        id: 'img_0',
        src: SAMPLE_PNG_DATA_URI,
        left: 0,
        top: 0,
        width: 146,
        height: 38,
      },
    ],
  }

  applyFortuneImages(workbook, worksheet, sheet)
  const exported = worksheet.getImages()
  assert.equal(exported.length, 1, 'Expected 1 exported image')
  const { tl, br } = exported[0].range
  assert.equal(tl.nativeCol, 5, 'Export at visual x=0 should anchor to nativeCol=5')
  assert.equal(tl.nativeRow, 10, 'Export at visual y=0 should anchor to nativeRow=10')
  assert.equal(tl.nativeColOff ?? 0, 0, 'Export at visual x=0 should have nativeColOff=0')
  assert.equal(tl.nativeRowOff ?? 0, 0, 'Export at visual y=0 should have nativeRowOff=0')
  assert.equal(br?.nativeCol, 7, 'Export width=146 should end at nativeCol=7')
  assert.equal(br?.nativeRow, 12, 'Export height=38 should end at nativeRow=12')
}

// Edge case: Image completely inside hidden range (even with non-zero EMU offsets) is safely skipped.
{
  const { workbook, worksheet } = createWorkbookWithImage({
    tl: {
      nativeCol: 1,
      nativeColOff: 5 * EMU_PER_PIXEL,
      nativeRow: 2,
      nativeRowOff: 5 * EMU_PER_PIXEL,
    } as ExcelJS.Anchor,
    br: {
      nativeCol: 4,
      nativeColOff: 12 * EMU_PER_PIXEL,
      nativeRow: 8,
      nativeRowOff: 12 * EMU_PER_PIXEL,
    } as ExcelJS.Anchor,
    editAs: 'oneCell',
  })
  const config: Sheet['config'] = {
    colhidden: makeHiddenMap(5),
    rowhidden: makeHiddenMap(10),
  }

  const images = collectFortuneImages(workbook, worksheet, config)
  assert.equal(images, undefined, 'Image wholly inside hidden rows/cols should be skipped')
}

// Edge case: Image spanning hidden middle rows/cols omits hidden sizes, and hidden br offset is clamped.
{
  const { workbook, worksheet } = createWorkbookWithImage({
    tl: { nativeCol: 1, nativeColOff: 0, nativeRow: 1, nativeRowOff: 0 } as ExcelJS.Anchor,
    br: {
      nativeCol: 3,
      nativeColOff: 20 * EMU_PER_PIXEL,
      nativeRow: 3,
      nativeRowOff: 10 * EMU_PER_PIXEL,
    } as ExcelJS.Anchor,
    editAs: 'oneCell',
  })
  const config: Sheet['config'] = {
    colhidden: { '2': 1, '3': 1 },
    rowhidden: { '2': 1, '3': 1 },
    columnlen: { '1': 100, '2': 80 },
    rowlen: { '1': 30, '2': 50 },
  }

  const images = collectFortuneImages(workbook, worksheet, config)
  assert.ok(images && images.length === 1, 'Expected 1 image spanning visible + hidden middle cells')
  assert.equal(images[0].left, 73, 'Column 0 is visible default width 73')
  assert.equal(images[0].top, 19, 'Row 0 is visible default height 19')
  assert.equal(images[0].width, 100, 'Only visible col 1 (100px) should contribute; hidden col 2 and br offset ignored')
  assert.equal(images[0].height, 30, 'Only visible row 1 (30px) should contribute; hidden row 2 and br offset ignored')
}

// Normal unhidden round-trip with custom columnlen and rowlen remains exact.
{
  const config: Sheet['config'] = {
    columnlen: { '0': 100, '2': 50 },
    rowlen: { '0': 30, '1': 25 },
  }
  const sourceSheet: Sheet = {
    name: 'Sheet1',
    id: 'sheet_0',
    config,
    images: [
      {
        id: 'img_normal',
        src: SAMPLE_PNG_DATA_URI,
        left: 110,
        top: 40,
        width: 120,
        height: 45,
      },
    ],
  }

  const workbook = new ExcelJS.Workbook()
  const worksheet = workbook.addWorksheet('Sheet1')
  applyFortuneImages(workbook, worksheet, sourceSheet)

  const roundTripped = collectFortuneImages(workbook, worksheet, config)
  assert.ok(roundTripped && roundTripped.length === 1, 'Expected 1 round-tripped image')
  assert.equal(roundTripped[0].left, 110)
  assert.equal(roundTripped[0].top, 40)
  assert.equal(roundTripped[0].width, 120)
  assert.equal(roundTripped[0].height, 45)
}

console.log('xlsx-images.test.ts: all assertions passed')
