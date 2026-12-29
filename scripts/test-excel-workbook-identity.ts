/**
 * Regression tests for ExcelEditor render-phase workbook identity guard:
 * binding loaded sheets to `{ path, reloadToken }` so switching Excel tabs or
 * incrementing `reloadToken` immediately returns `null` for `workbookData`
 * instead of mounting `<Workbook>` with stale sheets from the previous file,
 * while preserving live unsaved edits across `workbookLanguage` remounts.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Sheet } from '@fortune-sheet/core'
import {
  isLoadedExcelWorkbookCurrent,
  resolveExcelWorkbookData,
  type LoadedExcelWorkbook,
} from '../src/lightweight-office/utils/excel-workbook-identity'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeSheet(name: string, cellValue: string): Sheet {
  return {
    id: `sheet-${name}`,
    name,
    status: 1,
    celldata: [{ r: 0, c: 0, v: { v: cellValue, m: cellValue } }],
  }
}

function makeLiveEditedSheet(name: string, editedValue: string, validSelection = true): Sheet {
  return {
    id: `sheet-${name}`,
    name,
    status: 1,
    data: [[{ v: editedValue, m: editedValue }]],
    luckysheet_select_save: validSelection
      ? [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]
      : [{ row: [0, 0], column: [0, 0] }],
  }
}

// 1. Switching from /dirA/report.xlsx to /dirB/report.xlsx immediately returns null during render.
{
  const sheetA = makeSheet('SheetA', 'from-A')
  const loadedA: LoadedExcelWorkbook = {
    path: '/dirA/report.xlsx',
    reloadToken: 0,
    sheets: [sheetA],
  }

  // While on /dirA/report.xlsx (reloadToken 0), workbookData resolves to A's sheets.
  assert.equal(isLoadedExcelWorkbookCurrent(loadedA, '/dirA/report.xlsx', 0), true)
  const dataOnA = resolveExcelWorkbookData({
    loadedWorkbook: loadedA,
    filePath: '/dirA/report.xlsx',
    reloadToken: 0,
    ready: false,
    liveSheets: [],
  })
  assert.deepEqual(dataOnA, [sheetA])

  // Render immediately after switching to /dirB/report.xlsx (before useEffect clears state):
  // must return null so <Workbook> for B never mounts with SheetA.
  assert.equal(isLoadedExcelWorkbookCurrent(loadedA, '/dirB/report.xlsx', 0), false)
  const dataOnSwitchToB = resolveExcelWorkbookData({
    loadedWorkbook: loadedA,
    filePath: '/dirB/report.xlsx',
    reloadToken: 0,
    ready: true,
    liveSheets: [makeLiveEditedSheet('SheetA', 'unsaved-A')],
  })
  assert.equal(
    dataOnSwitchToB,
    null,
    'switching from /dirA/report.xlsx to /dirB/report.xlsx must immediately return null during render',
  )
}

// 2. Incrementing reloadToken on the same file immediately returns null during render.
{
  const sheetA = makeSheet('SheetA', 'v1')
  const loadedV1: LoadedExcelWorkbook = {
    path: '/dirA/report.xlsx',
    reloadToken: 0,
    sheets: [sheetA],
  }

  assert.equal(isLoadedExcelWorkbookCurrent(loadedV1, '/dirA/report.xlsx', 1), false)
  const dataAfterReloadIncrement = resolveExcelWorkbookData({
    loadedWorkbook: loadedV1,
    filePath: '/dirA/report.xlsx',
    reloadToken: 1,
    ready: true,
    liveSheets: [makeLiveEditedSheet('SheetA', 'unsaved-v1')],
  })
  assert.equal(
    dataAfterReloadIncrement,
    null,
    'incrementing reloadToken must immediately return null during render',
  )
}

// 3. Same file + same reloadToken switching workbookLanguage preserves projected live unsaved edits.
{
  const sheetA = makeSheet('SheetA', 'disk-value')
  const loadedA: LoadedExcelWorkbook = {
    path: '/dirA/report.xlsx',
    reloadToken: 0,
    sheets: [sheetA],
  }
  const liveEdited = makeLiveEditedSheet('SheetA', 'unsaved-edit', true)

  const projected = resolveExcelWorkbookData({
    loadedWorkbook: loadedA,
    filePath: '/dirA/report.xlsx',
    reloadToken: 0,
    ready: true,
    liveSheets: [liveEdited],
  })
  assert.ok(projected, 'same path + reloadToken must remain mounted across language switch')
  assert.equal(projected.length, 1)
  assert.equal(projected[0].name, 'SheetA')
  assert.equal('data' in projected[0], false, 'projected sheet must omit live `data` matrix')
  assert.deepEqual(projected[0].celldata, [{ r: 0, c: 0, v: { v: 'unsaved-edit', m: 'unsaved-edit' } }])
  assert.deepEqual(projected[0].luckysheet_select_save, [
    { row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 },
  ])

  // Invalid selection focus entries are stripped while preserving cell edits.
  const projectedInvalidSel = resolveExcelWorkbookData({
    loadedWorkbook: loadedA,
    filePath: '/dirA/report.xlsx',
    reloadToken: 0,
    ready: true,
    liveSheets: [makeLiveEditedSheet('SheetA', 'unsaved-edit-2', false)],
  })
  assert.ok(projectedInvalidSel)
  assert.equal('luckysheet_select_save' in projectedInvalidSel[0], false)
  assert.deepEqual(projectedInvalidSel[0].celldata, [
    { r: 0, c: 0, v: { v: 'unsaved-edit-2', m: 'unsaved-edit-2' } },
  ])
}

// 4. Path equivalence via isSamePath (normalized slashes) is respected; null loadedWorkbook returns null.
{
  const sheetA = makeSheet('SheetA', 'ok')
  const loadedA: LoadedExcelWorkbook = {
    path: '/dirA//report.xlsx',
    reloadToken: 2,
    sheets: [sheetA],
  }
  assert.equal(isLoadedExcelWorkbookCurrent(loadedA, '/dirA/report.xlsx', 2), true)
  assert.equal(isLoadedExcelWorkbookCurrent(null, '/dirA/report.xlsx', 0), false)
  assert.equal(
    resolveExcelWorkbookData({
      loadedWorkbook: null,
      filePath: '/dirA/report.xlsx',
      reloadToken: 0,
      ready: false,
      liveSheets: [sheetA],
    }),
    null,
  )
}

// 5. Structural wiring contract in ExcelEditor.tsx.
{
  const excelEditorSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/ExcelEditor.tsx'),
    'utf8',
  )
  assert.match(
    excelEditorSrc,
    /const \[loadedWorkbook, setLoadedWorkbook\] = useState<LoadedExcelWorkbook \| null>\(null\)/,
    'ExcelEditor must store loadedWorkbook bound to { path, reloadToken, sheets }',
  )
  assert.match(
    excelEditorSrc,
    /const workbookData = useMemo\(\(\) => resolveExcelWorkbookData\(\{[\s\S]*?loadedWorkbook,[\s\S]*?filePath,[\s\S]*?reloadToken,[\s\S]*?\}\), \[loadedWorkbook, filePath, reloadToken, workbookLanguage\]\)/,
    'workbookData useMemo must guard via resolveExcelWorkbookData with [loadedWorkbook, filePath, reloadToken, workbookLanguage]',
  )
  assert.match(
    excelEditorSrc,
    /const handleWorkbookRef = useCallback\([\s\S]*?isLoadedExcelWorkbookCurrent\(loadedWorkbookRef\.current, filePath, reloadToken\)[\s\S]*?documentBridge\.setExcel\(api, filePath\)/,
    'handleWorkbookRef must verify loadedWorkbook identity before registering documentBridge.setExcel',
  )
  assert.match(
    excelEditorSrc,
    /const handleChange = useCallback\(\(data: Sheet\[\]\) => \{[\s\S]*?isLoadedExcelWorkbookCurrent\(loadedWorkbookRef\.current, filePath, reloadToken\)/,
    'handleChange must verify loadedWorkbook identity before updating sheetsRef or marking dirty',
  )
}

console.log('test-excel-workbook-identity: all assertions passed')
