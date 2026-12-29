import type { Sheet } from '@fortune-sheet/core'
import { isSamePath } from '@/lib/path'
import { authoredCells } from './excel-cell-data'

export interface LoadedExcelWorkbook {
  path: string
  reloadToken: number
  sheets: Sheet[]
}

/**
 * Verifies that a loaded workbook state belongs to the currently rendered
 * `(filePath, reloadToken)` identity so a file switch or reload never mounts a
 * `<Workbook>` with stale sheets during the render phase before effects run.
 */
export function isLoadedExcelWorkbookCurrent(
  loadedWorkbook: LoadedExcelWorkbook | null,
  filePath: string,
  reloadToken: number,
): loadedWorkbook is LoadedExcelWorkbook {
  return Boolean(
    loadedWorkbook
    && isSamePath(loadedWorkbook.path, filePath)
    && loadedWorkbook.reloadToken === reloadToken,
  )
}

export interface ResolveExcelWorkbookDataOptions {
  loadedWorkbook: LoadedExcelWorkbook | null
  filePath: string
  reloadToken: number
  ready: boolean
  liveSheets: readonly Sheet[] | null | undefined
}

/**
 * Resolves the `data` prop passed to Fortune `<Workbook>`.
 *
 * - Returns `null` immediately during render whenever `loadedWorkbook` does not
 *   match `(filePath, reloadToken)`, blocking cross-document mounting.
 * - Preserves live unsaved edits across a `workbookLanguage` remount on the
 *   same `(filePath, reloadToken)` by projecting `liveSheets` back to `celldata`
 *   with `data` stripped.
 */
export function resolveExcelWorkbookData(
  options: ResolveExcelWorkbookDataOptions,
): Sheet[] | null {
  const { loadedWorkbook, filePath, reloadToken, ready, liveSheets } = options
  if (!isLoadedExcelWorkbookCurrent(loadedWorkbook, filePath, reloadToken)) {
    return null
  }
  if (!ready) return loadedWorkbook.sheets
  if (!liveSheets?.length) return loadedWorkbook.sheets
  return liveSheets.map((sheet) => {
    const rest: Sheet = { ...sheet, celldata: authoredCells(sheet) }
    delete rest.data
    const sel = rest.luckysheet_select_save
    const hasValidFocus = Array.isArray(sel)
      && sel.length > 0
      && sel.every((entry) => entry && entry.row_focus != null && entry.column_focus != null)
    if (!hasValidFocus) delete rest.luckysheet_select_save
    return rest
  })
}
