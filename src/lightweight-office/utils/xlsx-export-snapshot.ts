import type { Sheet } from '@fortune-sheet/core'
import { authoredCells } from './excel-cell-data'
import type { XlsxWorkbookMetadata } from './xlsx-defined-names'

interface ExportableSheet extends Sheet {
  pageSetup?: unknown
  headerFooter?: unknown
  __waeWorkbookMetadata?: XlsxWorkbookMetadata
}

export type XlsxExportWorkerErrorCode =
  | 'export-failed'
  | 'worker-error'
  | 'worker-timeout'

export interface XlsxExportWorkerRequest {
  type: 'export-xlsx'
  requestId: number
  sheets: Sheet[]
  workbookMetadata?: XlsxWorkbookMetadata
  allowDegradedPreservation?: boolean
}

export type XlsxExportWorkerResponse =
  | {
      type: 'export-xlsx-result'
      requestId: number
      ok: true
      buffer: ArrayBuffer
    }
  | {
      type: 'export-xlsx-result'
      requestId: number
      ok: false
      error: {
        code: 'export-failed'
        message: string
      }
    }

/**
 * Extracts a pruned, sparse snapshot of Fortune Sheet workbooks containing only
 * the authored cells and sheet metadata required by `sheetsToXlsxBuffer`.
 * Dense `data` matrices and volatile UI/viewport fields (selection, scroll,
 * visibledatarow, ch_width, etc.) are omitted so worker transfer stays minimal.
 */
export interface ExtractXlsxExportSnapshotOptions {
  /**
   * When true, the caller transmits workbook metadata at the top level of the
   * export payload, so `__waeWorkbookMetadata` is omitted from all sheets.
   * When false (default), at most one sheet retains `__waeWorkbookMetadata`
   * to avoid N-way structured-clone duplication of binary `preservedParts`.
   */
  omitWorkbookMetadataCarrier?: boolean
}

export function extractXlsxExportSnapshot(
  sheets: readonly Sheet[],
  options?: ExtractXlsxExportSnapshotOptions,
): Sheet[] {
  const snapshot: Sheet[] = []
  const omitCarrier = options?.omitWorkbookMetadataCarrier === true
  let copiedWorkbookMetadata = false

  for (let index = 0; index < sheets.length; index += 1) {
    const source: ExportableSheet = sheets[index]
    const pruned: ExportableSheet = {
      name: source.name,
      celldata: authoredCells(source),
    }

    if (source.id !== undefined) {
      pruned.id = source.id
    }
    if (source.order !== undefined) {
      pruned.order = source.order
    }
    if (source.status !== undefined) {
      pruned.status = source.status
    }
    if (source.hide !== undefined) {
      pruned.hide = source.hide
    }
    if (source.row !== undefined) {
      pruned.row = source.row
    }
    if (source.column !== undefined) {
      pruned.column = source.column
    }
    if (source.color !== undefined) {
      pruned.color = source.color
    }
    if (source.showGridLines !== undefined) {
      pruned.showGridLines = source.showGridLines
    }
    if (source.defaultRowHeight !== undefined) {
      pruned.defaultRowHeight = source.defaultRowHeight
    }
    if (source.defaultColWidth !== undefined) {
      pruned.defaultColWidth = source.defaultColWidth
    }
    if (source.config !== undefined) {
      pruned.config = source.config
    }
    if (source.frozen !== undefined) {
      pruned.frozen = source.frozen
    }
    if (source.filter !== undefined) {
      pruned.filter = source.filter
    }
    if (source.filter_select !== undefined) {
      pruned.filter_select = source.filter_select
    }
    if (source.hyperlink !== undefined) {
      pruned.hyperlink = source.hyperlink
    }
    if (source.images !== undefined) {
      pruned.images = source.images
    }
    if (source.dataVerification !== undefined) {
      pruned.dataVerification = source.dataVerification
    }
    if (source.luckysheet_conditionformat_save !== undefined) {
      pruned.luckysheet_conditionformat_save = source.luckysheet_conditionformat_save
    }
    if (source.pageSetup !== undefined) {
      pruned.pageSetup = source.pageSetup
    }
    if (source.headerFooter !== undefined) {
      pruned.headerFooter = source.headerFooter
    }
    if (!omitCarrier && !copiedWorkbookMetadata && source.__waeWorkbookMetadata !== undefined) {
      pruned.__waeWorkbookMetadata = source.__waeWorkbookMetadata
      copiedWorkbookMetadata = true
    }

    snapshot.push(pruned)
  }

  return snapshot
}
