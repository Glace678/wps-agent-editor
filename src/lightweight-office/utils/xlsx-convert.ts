import { collectFortuneImages, applyFortuneImages } from './xlsx-images'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { update, type Sheet } from '@fortune-sheet/core'
import { authoredCells } from './excel-cell-data'
import {
  EXCEL_MAX_COLUMN,
  EXCEL_MAX_ROW,
  MAX_RENDER_SHEET_CELLS,
  MAX_RENDER_WORKBOOK_CELLS,
  POINT_TO_PIXEL,
  asArrayBuffer,
  checkWorkbookRenderBudget,
  ensureSheetId,
  excelColumnWidthToPixels,
  extractWorkbookWorksheetPaths,
  indexToColumnLetters,
  parseCellAddress,
  uniqueSheetName,
  validCellCoord,
} from './xlsx-coordinates'
import {
  applyFortuneCellStyle,
  createFortuneStyleConverter,
  fortuneColorToArgb,
  parseThemeColors,
  resolveExcelColor,
  toFortuneInlineStringRuns,
  type ExtendedExcelColor,
} from './xlsx-cell-formats'
import {
  applyHyperlinkPatchesToZip,
  exportHyperlink,
  hasPendingHyperlinkPatches,
  importHyperlink,
  installWorksheetHyperlinksTap,
  normalizeHyperlinkTooltip,
  type DeferredWorksheetHyperlink,
  type SheetLink,
  type SheetLinks,
} from './xlsx-hyperlinks'
import {
  applyFortuneCellValue,
  defaultDateNumFmt,
  formatExcelDateSerial,
  normalizeExcelValue,
  utcDateToExcelSerial,
  type CseArrayFormulaMeta,
  type FortuneCellWithCse,
} from './xlsx-values'
import {
  applyDefinedNamesPatchesToZip,
  attachWorkbookMetadataToSheets,
  extractXlsxDefinedNames,
  installWorkbookXmlTap,
  resolveWorkbookMetadata,
  type XlsxDefinedName,
  type XlsxWorkbookMetadata,
} from './xlsx-defined-names'
import {
  applyCommentPatchesToZip,
  applyCommentsToCelldata,
  applyFortuneCellComment,
  extractFortuneCellComment,
  extractFortuneCommentExportPatch,
  extractXlsxCommentMetadata,
  hasPendingCommentPatches,
  type XlsxCommentExportPatch,
  type XlsxCommentMetadata,
} from './xlsx-comments'
import {
  applyAutoFilterPatchesToZip,
  applyFortuneSheetMerges,
  applyMergesToCelldata,
  collectFortuneAutoFilter,
  collectFortuneAutoFilterCriteria,
  collectFortuneColumnConfig,
  collectFortuneFrozen,
  collectFortuneMerges,
  collectPendingAutoFilterPatches,
  exportSheetLayout,
  extractRawWorksheetAutoFilters,
} from './xlsx-layout'
import { applyFortuneBorders, createFortuneBorderConverter, type FortuneBorderInfoEntry } from './xlsx-borders'
import {
  applyFortuneDataValidations,
  collectFortuneDataVerification,
  extractRawWorksheetDataValidations,
} from './xlsx-validation'
import {
  applyDuplicateValuePatchesToZip,
  applyFortuneConditionalFormats,
  collectFortuneConditionalFormats,
  collectPendingDuplicateValuePatches,
  extractRawWorksheetCfMetadata,
} from './xlsx-conditional-format'
import {
  createEmptyUnmodeledPartsDetection,
  detectUnmodeledXlsxPartsFromZip,
  type XlsxUnmodeledPartsDetectionResult,
} from './xlsx-charts'
import {
  applyPreservedPartsPatchesToZip,
  capturePreservedXlsxParts,
  evaluatePreservedPartsForExport,
  type PreservedPartsExportAssessment,
  type XlsxPreservedPartsSnapshot,
} from './xlsx-preserved-parts'
import {
  inspectAndValidateXlsxZipArchive,
  type XlsxArchiveScanInfo,
} from './xlsx-zip-validate'
export { DEFAULT_SPREADSHEET_FONT } from './xlsx-cell-formats'
export { DEFAULT_SPREADSHEET_FONT_SIZE } from './xlsx-cell-formats'
export { csvBufferToSheets } from './xlsx-csv'
export { sheetsToCsvBuffer } from './xlsx-csv'
export {
  detectUnmodeledXlsxParts,
  detectUnsupportedXlsxCharts,
  type UnmodeledXlsxPartCategory,
  type XlsxChartDetectionResult,
  type XlsxUnmodeledPartCounts,
  type XlsxUnmodeledPartsDetectionResult,
} from './xlsx-charts'
export {
  DEFAULT_MAX_PRESERVED_PARTS_BYTES,
  evaluatePreservedPartsForExport,
  type PreservedPartsDegradedReason,
  type PreservedPartsExportAssessment,
  type XlsxPreservedPartsSnapshot,
} from './xlsx-preserved-parts'
export {
  MAX_XLSX_INPUT_BYTES,
  MAX_XLSX_ZIP_ENTRIES,
  MAX_XLSX_ENTRY_BYTES,
  MAX_XLSX_UNCOMPRESSED_BYTES,
  MAX_XLSX_COMPRESSION_RATIO,
  validateXlsxZipArchive,
} from './xlsx-zip-validate'
export type { XlsxCellProtection } from './xlsx-cell-formats'
export type { XlsxDefinedName, XlsxWorkbookMetadata } from './xlsx-defined-names'
export type { CseArrayFormulaMeta } from './xlsx-values'

function formatImportedNumericDisplayText(
  numberFormat: string,
  normalizedValue: unknown,
  fallbackText: string,
): string {
  if (!numberFormat || numberFormat.toLowerCase() === 'general') {
    return fallbackText
  }
  if (typeof normalizedValue !== 'number' || !Number.isFinite(normalizedValue)) {
    return fallbackText
  }
  try {
    const formatted = update(numberFormat, normalizedValue)
    return typeof formatted === 'string' ? formatted : fallbackText
  } catch {
    return fallbackText
  }
}

export interface XlsxPageMargins {
  left?: number
  right?: number
  top?: number
  bottom?: number
  header?: number
  footer?: number
}

export interface XlsxPageSetupMetadata {
  orientation?: 'portrait' | 'landscape'
  paperSize?: number
  fitToPage?: boolean
  fitToWidth?: number
  fitToHeight?: number
  scale?: number
  margins?: XlsxPageMargins
  printArea?: string
  printTitlesRow?: string
  printTitlesColumn?: string
  pageOrder?: 'downThenOver' | 'overThenDown'
  blackAndWhite?: boolean
  draft?: boolean
  cellComments?: 'atEnd' | 'asDisplayed' | 'None'
  errors?: 'dash' | 'blank' | 'NA' | 'displayed'
  showRowColHeaders?: boolean
  showGridLines?: boolean
  firstPageNumber?: number
  useFirstPageNumber?: boolean
  usePrinterDefaults?: boolean
  copies?: number
  horizontalCentered?: boolean
  verticalCentered?: boolean
  horizontalDpi?: number
  verticalDpi?: number
}

export interface XlsxHeaderFooterMetadata {
  differentFirst?: boolean
  differentOddEven?: boolean
  oddHeader?: string
  oddFooter?: string
  evenHeader?: string
  evenFooter?: string
  firstHeader?: string
  firstFooter?: string
}

export type SheetWithPrintMetadata = Sheet & {
  pageSetup?: XlsxPageSetupMetadata
  headerFooter?: XlsxHeaderFooterMetadata
}

const EXCELJS_DEFAULT_DPI_SENTINEL = 4294967295

function sanitizeFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function sanitizeNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return value.length > 0 ? value : undefined
}

function sanitizePageMargins(raw: unknown): XlsxPageMargins | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const src = raw as Record<string, unknown>
  const margins: XlsxPageMargins = {}
  const keys = ['left', 'right', 'top', 'bottom', 'header', 'footer'] as const
  for (const key of keys) {
    const val = sanitizeFiniteNumber(src[key])
    if (val !== undefined && val >= 0) margins[key] = val
  }
  return Object.keys(margins).length > 0 ? margins : undefined
}
function collectWorksheetPageSetup(worksheet: ExcelJS.Worksheet): XlsxPageSetupMetadata | undefined {
  const raw = worksheet.pageSetup as (Partial<ExcelJS.PageSetup> & Record<string, unknown>) | null | undefined
  if (!raw || typeof raw !== 'object') return undefined

  const setup: XlsxPageSetupMetadata = {}
  if (raw.orientation === 'portrait' || raw.orientation === 'landscape') {
    setup.orientation = raw.orientation
  }
  const paperSize = sanitizeFiniteNumber(raw.paperSize)
  if (paperSize !== undefined && Number.isInteger(paperSize) && paperSize > 0) {
    setup.paperSize = paperSize
  }
  if (typeof raw.fitToPage === 'boolean') setup.fitToPage = raw.fitToPage
  const fitToWidth = sanitizeFiniteNumber(raw.fitToWidth)
  if (fitToWidth !== undefined && fitToWidth >= 0) setup.fitToWidth = fitToWidth
  const fitToHeight = sanitizeFiniteNumber(raw.fitToHeight)
  if (fitToHeight !== undefined && fitToHeight >= 0) setup.fitToHeight = fitToHeight
  const scale = sanitizeFiniteNumber(raw.scale)
  if (scale !== undefined && scale > 0) setup.scale = scale

  const margins = sanitizePageMargins(raw.margins)
  if (margins) setup.margins = margins

  const printArea = sanitizeNonEmptyString(raw.printArea)
  if (printArea) setup.printArea = printArea
  const printTitlesRow = sanitizeNonEmptyString(raw.printTitlesRow)
  if (printTitlesRow) setup.printTitlesRow = printTitlesRow
  const printTitlesColumn = sanitizeNonEmptyString(raw.printTitlesColumn)
  if (printTitlesColumn) setup.printTitlesColumn = printTitlesColumn

  if (raw.pageOrder === 'downThenOver' || raw.pageOrder === 'overThenDown') {
    setup.pageOrder = raw.pageOrder
  }
  if (typeof raw.blackAndWhite === 'boolean') setup.blackAndWhite = raw.blackAndWhite
  if (typeof raw.draft === 'boolean') setup.draft = raw.draft
  if (raw.cellComments === 'atEnd' || raw.cellComments === 'asDisplayed' || raw.cellComments === 'None') {
    setup.cellComments = raw.cellComments
  }
  if (raw.errors === 'dash' || raw.errors === 'blank' || raw.errors === 'NA' || raw.errors === 'displayed') {
    setup.errors = raw.errors
  }
  if (typeof raw.showRowColHeaders === 'boolean') setup.showRowColHeaders = raw.showRowColHeaders
  if (typeof raw.showGridLines === 'boolean') setup.showGridLines = raw.showGridLines
  if (raw.useFirstPageNumber === true) {
    setup.useFirstPageNumber = true
    const firstPageNumber = sanitizeFiniteNumber(raw.firstPageNumber)
    if (firstPageNumber !== undefined && Number.isInteger(firstPageNumber)) {
      setup.firstPageNumber = firstPageNumber
    }
  }
  if (typeof raw.usePrinterDefaults === 'boolean') setup.usePrinterDefaults = raw.usePrinterDefaults
  const copies = sanitizeFiniteNumber(raw.copies)
  if (copies !== undefined && Number.isInteger(copies) && copies > 1) setup.copies = copies
  if (typeof raw.horizontalCentered === 'boolean') setup.horizontalCentered = raw.horizontalCentered
  if (typeof raw.verticalCentered === 'boolean') setup.verticalCentered = raw.verticalCentered
  const horizontalDpi = sanitizeFiniteNumber(raw.horizontalDpi)
  if (horizontalDpi !== undefined && horizontalDpi > 0 && horizontalDpi !== EXCELJS_DEFAULT_DPI_SENTINEL) {
    setup.horizontalDpi = horizontalDpi
  }
  const verticalDpi = sanitizeFiniteNumber(raw.verticalDpi)
  if (verticalDpi !== undefined && verticalDpi > 0 && verticalDpi !== EXCELJS_DEFAULT_DPI_SENTINEL) {
    setup.verticalDpi = verticalDpi
  }

  return Object.keys(setup).length > 0 ? setup : undefined
}
function collectWorksheetHeaderFooter(worksheet: ExcelJS.Worksheet): XlsxHeaderFooterMetadata | undefined {
  const raw = worksheet.headerFooter as Partial<ExcelJS.HeaderFooter> | null | undefined
  if (!raw || typeof raw !== 'object') return undefined

  const hf: XlsxHeaderFooterMetadata = {}
  if (typeof raw.differentFirst === 'boolean' && raw.differentFirst) hf.differentFirst = true
  if (typeof raw.differentOddEven === 'boolean' && raw.differentOddEven) hf.differentOddEven = true

  const stringKeys = [
    'oddHeader',
    'oddFooter',
    'evenHeader',
    'evenFooter',
    'firstHeader',
    'firstFooter',
  ] as const
  for (const key of stringKeys) {
    const val = sanitizeNonEmptyString(raw[key])
    if (val !== undefined) hf[key] = val
  }

  return Object.keys(hf).length > 0 ? hf : undefined
}

function applyWorksheetPageSetup(worksheet: ExcelJS.Worksheet, sheet: Sheet): void {
  const raw = (sheet as SheetWithPrintMetadata).pageSetup
  if (!raw || typeof raw !== 'object') return

  const target = {
    ...(worksheet.pageSetup as Partial<ExcelJS.PageSetup> & Record<string, unknown>),
  }
  let changed = false

  if (raw.orientation === 'portrait' || raw.orientation === 'landscape') {
    target.orientation = raw.orientation
    changed = true
  }
  if (typeof raw.paperSize === 'number' && Number.isInteger(raw.paperSize) && raw.paperSize > 0) {
    target.paperSize = raw.paperSize as ExcelJS.PaperSize
    changed = true
  }
  if (typeof raw.fitToPage === 'boolean') {
    target.fitToPage = raw.fitToPage
    changed = true
  }
  if (typeof raw.fitToWidth === 'number' && Number.isFinite(raw.fitToWidth) && raw.fitToWidth >= 0) {
    target.fitToWidth = raw.fitToWidth
    changed = true
  }
  if (typeof raw.fitToHeight === 'number' && Number.isFinite(raw.fitToHeight) && raw.fitToHeight >= 0) {
    target.fitToHeight = raw.fitToHeight
    changed = true
  }
  if (typeof raw.scale === 'number' && Number.isFinite(raw.scale) && raw.scale > 0) {
    target.scale = raw.scale
    changed = true
  }
  const margins = sanitizePageMargins(raw.margins)
  if (margins) {
    target.margins = {
      ...(target.margins ?? {}),
      ...margins,
    } as ExcelJS.Margins
    changed = true
  }
  if (typeof raw.printArea === 'string' && raw.printArea.length > 0) {
    target.printArea = raw.printArea
    changed = true
  }
  if (typeof raw.printTitlesRow === 'string' && raw.printTitlesRow.length > 0) {
    target.printTitlesRow = raw.printTitlesRow
    changed = true
  }
  if (typeof raw.printTitlesColumn === 'string' && raw.printTitlesColumn.length > 0) {
    target.printTitlesColumn = raw.printTitlesColumn
    changed = true
  }
  if (raw.pageOrder === 'downThenOver' || raw.pageOrder === 'overThenDown') {
    target.pageOrder = raw.pageOrder
    changed = true
  }
  if (typeof raw.blackAndWhite === 'boolean') {
    target.blackAndWhite = raw.blackAndWhite
    changed = true
  }
  if (typeof raw.draft === 'boolean') {
    target.draft = raw.draft
    changed = true
  }
  if (raw.cellComments === 'atEnd' || raw.cellComments === 'asDisplayed' || raw.cellComments === 'None') {
    target.cellComments = raw.cellComments
    changed = true
  }
  if (raw.errors === 'dash' || raw.errors === 'blank' || raw.errors === 'NA' || raw.errors === 'displayed') {
    target.errors = raw.errors
    changed = true
  }
  if (typeof raw.showRowColHeaders === 'boolean') {
    target.showRowColHeaders = raw.showRowColHeaders
    changed = true
  }
  if (typeof raw.showGridLines === 'boolean') {
    target.showGridLines = raw.showGridLines
    changed = true
  }
  if (raw.useFirstPageNumber === true) {
    target.useFirstPageNumber = true
    if (typeof raw.firstPageNumber === 'number' && Number.isInteger(raw.firstPageNumber)) {
      target.firstPageNumber = raw.firstPageNumber
    }
    changed = true
  }
  if (typeof raw.usePrinterDefaults === 'boolean') {
    target.usePrinterDefaults = raw.usePrinterDefaults
    changed = true
  }
  if (typeof raw.copies === 'number' && Number.isInteger(raw.copies) && raw.copies > 1) {
    target.copies = raw.copies
    changed = true
  }
  if (typeof raw.horizontalCentered === 'boolean') {
    target.horizontalCentered = raw.horizontalCentered
    changed = true
  }
  if (typeof raw.verticalCentered === 'boolean') {
    target.verticalCentered = raw.verticalCentered
    changed = true
  }
  if (
    typeof raw.horizontalDpi === 'number'
    && Number.isFinite(raw.horizontalDpi)
    && raw.horizontalDpi > 0
    && raw.horizontalDpi !== EXCELJS_DEFAULT_DPI_SENTINEL
  ) {
    target.horizontalDpi = raw.horizontalDpi
    changed = true
  }
  if (
    typeof raw.verticalDpi === 'number'
    && Number.isFinite(raw.verticalDpi)
    && raw.verticalDpi > 0
    && raw.verticalDpi !== EXCELJS_DEFAULT_DPI_SENTINEL
  ) {
    target.verticalDpi = raw.verticalDpi
    changed = true
  }

  if (changed) {
    worksheet.pageSetup = target as Partial<ExcelJS.PageSetup>
  }
}

function applyWorksheetHeaderFooter(worksheet: ExcelJS.Worksheet, sheet: Sheet): void {
  const raw = (sheet as SheetWithPrintMetadata).headerFooter
  if (!raw || typeof raw !== 'object') return

  const target: Partial<ExcelJS.HeaderFooter> = {
    ...(worksheet.headerFooter ?? {}),
  }
  let changed = false

  if (typeof raw.differentFirst === 'boolean') {
    target.differentFirst = raw.differentFirst
    changed = true
  }
  if (typeof raw.differentOddEven === 'boolean') {
    target.differentOddEven = raw.differentOddEven
    changed = true
  }
  const stringKeys = [
    'oddHeader',
    'oddFooter',
    'evenHeader',
    'evenFooter',
    'firstHeader',
    'firstFooter',
  ] as const
  for (const key of stringKeys) {
    if (typeof raw[key] === 'string' && raw[key].length > 0) {
      target[key] = raw[key]
      changed = true
    }
  }

  if (changed) {
    worksheet.headerFooter = target
  }
}

export interface XlsxImportResult extends XlsxUnmodeledPartsDetectionResult {
  sheets: Sheet[]
  definedNames?: XlsxDefinedName[]
  workbookMetadata?: XlsxWorkbookMetadata
}

export interface XlsxImportOptions {
  maxPreservedPartsBytes?: number
}

export interface SheetsToXlsxOptions {
  definedNames?: XlsxDefinedName[]
  workbookMetadata?: XlsxWorkbookMetadata
  allowDegradedPreservation?: boolean
}

export interface SheetsToXlsxWithReportResult {
  buffer: ArrayBuffer
  preservationReport: PreservedPartsExportAssessment
}

export async function xlsxBufferToSheetsWithMetadata(
  buffer: ArrayBuffer,
  options?: XlsxImportOptions,
): Promise<XlsxImportResult> {
  // Enforce pre-decompression ZIP bounds BEFORE ExcelJS or any JSZip scanning runs.
  const archiveInfo = inspectAndValidateXlsxZipArchive(buffer)
  const loaded = await loadValidatedXlsxBufferToSheets(buffer, archiveInfo, options)
  return {
    sheets: loaded.sheets,
    ...(loaded.definedNames.length > 0 ? { definedNames: loaded.definedNames } : {}),
    ...(loaded.workbookMetadata ? { workbookMetadata: loaded.workbookMetadata } : {}),
    ...loaded.unmodeledParts,
  }
}

export async function xlsxBufferToSheets(buffer: ArrayBuffer): Promise<Sheet[]> {
  const archiveInfo = inspectAndValidateXlsxZipArchive(buffer)
  const { sheets } = await loadValidatedXlsxBufferToSheets(buffer, archiveInfo)
  return sheets
}

const CELL_TAG_PATTERN = /<(?:[A-Za-z_][\w.-]*:)?c\b([^>]*)>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?c>/g
const CELL_REF_ATTR_PATTERN = /(?:^|\s)r\s*=\s*(?:"([A-Za-z]+\d+)"|'([A-Za-z]+\d+)')/
const CELL_STR_TYPE_PATTERN = /(?:^|\s)t\s*=\s*(?:"str"|'str')/
const FORMULA_TAG_PATTERN = /<(?:[A-Za-z_][\w.-]*:)?f(?:\s|>|\/)/
const EMPTY_VALUE_TAG_PATTERN = /<(?:[A-Za-z_][\w.-]*:)?v\b[^>]*\/>|<(?:[A-Za-z_][\w.-]*:)?v\b[^>]*><\/(?:[A-Za-z_][\w.-]*:)?v>/
const SHEET_PROTECTION_TAG_PATTERN = /<(?:[A-Za-z_][\w.-]*:)?sheetProtection\b([^>]*?)(?:\/>|>\s*<\/(?:[A-Za-z_][\w.-]*:)?sheetProtection>)/i
// eslint-disable-next-line no-control-regex
const XML_INVALID_CTRL_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g

/**
 * Extract raw `<sheetProtection .../>` tags from each worksheet XML in the
 * source XLSX archive, preserving original password hashes, salt, spinCount,
 * and permission flags verbatim without re-hashing.
 */
async function extractRawWorksheetSheetProtections(
  buffer: ArrayBuffer,
  worksheetCount: number,
  existingZip?: JSZip,
): Promise<Map<number, string>> {
  const result = new Map<number, string>()
  if (worksheetCount <= 0) return result

  let zip: JSZip
  try {
    zip = existingZip ?? await JSZip.loadAsync(buffer)
  } catch {
    return result
  }

  const workbookXml = await zip.file('xl/workbook.xml')?.async('string')
  const relsXml = await zip.file('xl/_rels/workbook.xml.rels')?.async('string')
  const sheetPaths = workbookXml && relsXml
    ? extractWorkbookWorksheetPaths(workbookXml, relsXml)
    : []

  for (let order = 0; order < worksheetCount; order += 1) {
    try {
      const primaryPath = sheetPaths[order]
      const file = (primaryPath ? zip.file(primaryPath) : null)
        ?? zip.file(`xl/worksheets/sheet${order + 1}.xml`)
      if (!file) continue
      const xml = await file.async('string')
      if (!xml.includes('sheetProtection')) continue
      const match = SHEET_PROTECTION_TAG_PATTERN.exec(xml)
      if (!match) continue
      const attrs = (match[1] ?? '').replace(XML_INVALID_CTRL_PATTERN, '').trim()
      result.set(order, attrs ? `<sheetProtection ${attrs}/>` : '<sheetProtection/>')
    } catch {
      // Ignore per-sheet XML scan errors so workbook import never fails.
    }
  }
  return result
}

/**
 * Inject `<sheetProtection .../>` into a worksheet XML in valid ECMA-376
 * CT_Worksheet child order: after `<sheetData>` (and `<sheetCalcPr>` if
 * present) and before `<protectedRanges>`, `<scenarios>`, `<autoFilter>`,
 * `<mergeCells>`, etc.
 */
function injectSheetProtectionIntoWorksheetXml(
  worksheetXml: string,
  sheetProtectionXml: string,
): string {
  const trimmed = sheetProtectionXml.trim()
  if (!SHEET_PROTECTION_TAG_PATTERN.test(trimmed)) {
    return worksheetXml
  }
  if (SHEET_PROTECTION_TAG_PATTERN.test(worksheetXml)) {
    return worksheetXml.replace(SHEET_PROTECTION_TAG_PATTERN, () => trimmed)
  }

  const afterAnchors = [
    /<\/(?:[A-Za-z_][\w.-]*:)?sheetCalcPr>/i,
    /<(?:[A-Za-z_][\w.-]*:)?sheetCalcPr\b[^>]*\/>/i,
    /<\/(?:[A-Za-z_][\w.-]*:)?sheetData>/i,
    /<(?:[A-Za-z_][\w.-]*:)?sheetData\b[^>]*\/>/i,
  ]
  for (const anchor of afterAnchors) {
    const match = anchor.exec(worksheetXml)
    if (match) {
      const insertAt = match.index + match[0].length
      return worksheetXml.slice(0, insertAt) + trimmed + worksheetXml.slice(insertAt)
    }
  }

  const beforeAnchors = [
    /<(?:[A-Za-z_][\w.-]*:)?protectedRanges\b/i,
    /<(?:[A-Za-z_][\w.-]*:)?scenarios\b/i,
    /<(?:[A-Za-z_][\w.-]*:)?autoFilter\b/i,
    /<(?:[A-Za-z_][\w.-]*:)?sortState\b/i,
    /<(?:[A-Za-z_][\w.-]*:)?mergeCells\b/i,
    /<(?:[A-Za-z_][\w.-]*:)?conditionalFormatting\b/i,
    /<(?:[A-Za-z_][\w.-]*:)?dataValidations\b/i,
    /<(?:[A-Za-z_][\w.-]*:)?hyperlinks\b/i,
    /<(?:[A-Za-z_][\w.-]*:)?printOptions\b/i,
    /<(?:[A-Za-z_][\w.-]*:)?pageMargins\b/i,
    /<(?:[A-Za-z_][\w.-]*:)?pageSetup\b/i,
    /<(?:[A-Za-z_][\w.-]*:)?headerFooter\b/i,
    /<\/(?:[A-Za-z_][\w.-]*:)?worksheet>/i,
  ]
  for (const anchor of beforeAnchors) {
    const match = anchor.exec(worksheetXml)
    if (match) {
      return worksheetXml.slice(0, match.index) + trimmed + worksheetXml.slice(match.index)
    }
  }

  return worksheetXml
}

function collectPendingSheetProtectionPatches(
  workbook: ExcelJS.Workbook,
  orderedSheets: readonly Sheet[],
  metadata: XlsxWorkbookMetadata | undefined,
): Map<string, string> {
  const pending = new Map<string, string>()
  const protections = metadata?.sheetProtections
  if (!protections) return pending

  for (let index = 0; index < orderedSheets.length; index += 1) {
    const sheet = orderedSheets[index]
    const worksheet = workbook.worksheets[index]
    if (!sheet?.id || !worksheet) continue
    const rawTag = protections[sheet.id]
    if (typeof rawTag === 'string' && rawTag.length > 0) {
      pending.set(`xl/worksheets/sheet${worksheet.id}.xml`, rawTag)
    }
  }
  return pending
}

async function applySheetProtectionPatchesToZip(
  zip: JSZip,
  pendingBySheetPath: ReadonlyMap<string, string>,
): Promise<boolean> {
  let modified = false
  for (const [sheetPath, rawTag] of pendingBySheetPath) {
    const file = zip.file(sheetPath)
    if (!file) continue
    const xml = await file.async('string')
    const nextXml = injectSheetProtectionIntoWorksheetXml(xml, rawTag)
    if (nextXml !== xml) {
      zip.file(sheetPath, nextXml)
      modified = true
    }
  }
  return modified
}

/**
 * ExcelJS drops empty `<v></v>` / `<v/>` cached values on `<c t="str">` formula
 * cells during `xlsx.load()`. Extract the `(r, c)` coordinates of such cells
 * directly from worksheet XML only for sheets that actually have undefined-result
 * formulas, so normal workbooks pay zero overhead.
 */
async function extractEmptyStringFormulaCells(
  buffer: ArrayBuffer,
  sheetOrders: ReadonlySet<number>,
  existingZip?: JSZip,
): Promise<Map<number, Set<string>>> {
  const result = new Map<number, Set<string>>()
  if (sheetOrders.size === 0) return result

  let zip: JSZip
  try {
    zip = existingZip ?? await JSZip.loadAsync(buffer)
  } catch {
    return result
  }

  const workbookXml = await zip.file('xl/workbook.xml')?.async('string')
  const relsXml = await zip.file('xl/_rels/workbook.xml.rels')?.async('string')
  const sheetPaths = workbookXml && relsXml
    ? extractWorkbookWorksheetPaths(workbookXml, relsXml)
    : []

  for (const order of sheetOrders) {
    try {
      const primaryPath = sheetPaths[order]
      const file = (primaryPath ? zip.file(primaryPath) : null)
        ?? zip.file(`xl/worksheets/sheet${order + 1}.xml`)
      if (!file) continue
      const xml = await file.async('string')
      if (!xml.includes('t="str"') && !xml.includes("t='str'")) continue
      const coords = new Set<string>()
      CELL_TAG_PATTERN.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = CELL_TAG_PATTERN.exec(xml)) !== null) {
        const attrs = match[1] ?? ''
        if (!CELL_STR_TYPE_PATTERN.test(attrs)) continue
        const body = match[2] ?? ''
        if (!FORMULA_TAG_PATTERN.test(body) || !EMPTY_VALUE_TAG_PATTERN.test(body)) continue
        const refMatch = CELL_REF_ATTR_PATTERN.exec(attrs)
        const ref = refMatch?.[1] ?? refMatch?.[2]
        if (!ref) continue
        const parsed = parseCellAddress(ref)
        if (parsed) coords.add(`${parsed.r1}_${parsed.c1}`)
      }
      if (coords.size > 0) result.set(order, coords)
    } catch {
      // Ignore per-sheet XML scan errors so workbook import never fails.
    }
  }
  return result
}

async function loadValidatedXlsxBufferToSheets(
  buffer: ArrayBuffer,
  archiveInfo?: XlsxArchiveScanInfo,
  options?: XlsxImportOptions,
): Promise<{
  sheets: Sheet[]
  definedNames: XlsxDefinedName[]
  workbookMetadata?: XlsxWorkbookMetadata
  unmodeledParts: XlsxUnmodeledPartsDetectionResult
}> {
  const styledWorkbook = new ExcelJS.Workbook()
  const getRawWorkbookXml = installWorkbookXmlTap(styledWorkbook)
  const collectTappedHyperlinks = installWorksheetHyperlinksTap(styledWorkbook)
  await styledWorkbook.xlsx.load(buffer as never)
  if (!styledWorkbook.worksheets.length) {
    throw new Error('The spreadsheet contains no worksheets')
  }
  const rawHyperlinksBySheet = collectTappedHyperlinks()
  checkWorkbookRenderBudget(styledWorkbook.worksheets.map((sheet) => [
    Math.max(sheet.rowCount + 49, 84), Math.max(sheet.columnCount + 9, 60),
  ] as const))

  const hasAnyDataValidation = styledWorkbook.worksheets.some((styledSheet) => {
    const dvModel = (styledSheet as unknown as {
      dataValidations?: { model?: Record<string, unknown> }
    }).dataValidations?.model
    if (!dvModel) {
      return false
    }
    for (const key in dvModel) {
      if (Object.prototype.hasOwnProperty.call(dvModel, key)) {
        return true
      }
    }
    return false
  })
  const hasAnyAutoFilter = styledWorkbook.worksheets.some((styledSheet) => Boolean(styledSheet.autoFilter))
  const hasAnyConditionalFormatting = styledWorkbook.worksheets.some((styledSheet) => {
    const entries = (styledSheet as unknown as {
      conditionalFormattings?: Array<{ rules?: unknown[] }>
    }).conditionalFormattings
    return Boolean(entries && entries.length > 0)
  })
  const hasAnySheetProtection = styledWorkbook.worksheets.some((styledSheet) =>
    Boolean((styledSheet as unknown as { sheetProtection?: unknown }).sheetProtection),
  )
  const shouldScanComments = archiveInfo ? archiveInfo.hasCommentParts : true
  const shouldScanUnmodeledParts = archiveInfo ? archiveInfo.hasUnmodeledPartsCandidate : true

  // Share a single JSZip load when multiple optional import scanners or
  // unmodeled OOXML part preservation are needed, and skip JSZip entirely on
  // plain workbooks.
  const optionalScanCount = (hasAnyDataValidation ? 1 : 0)
    + (hasAnyAutoFilter ? 1 : 0)
    + (hasAnyConditionalFormatting ? 1 : 0)
    + (hasAnySheetProtection ? 1 : 0)
    + (shouldScanComments ? 1 : 0)
    + (shouldScanUnmodeledParts ? 1 : 0)
  let sharedImportZip: JSZip | undefined
  if (optionalScanCount > 1 || shouldScanUnmodeledParts) {
    try {
      sharedImportZip = await JSZip.loadAsync(buffer)
    } catch (err) {
      console.warn('[xlsx-convert] Failed to load shared import ZIP:', err)
      sharedImportZip = undefined
    }
  }

  const unmodeledParts: XlsxUnmodeledPartsDetectionResult = shouldScanUnmodeledParts && sharedImportZip
    ? await detectUnmodeledXlsxPartsFromZip(sharedImportZip)
    : createEmptyUnmodeledPartsDetection()

  const rawValidationOverrides = hasAnyDataValidation
    ? await extractRawWorksheetDataValidations(buffer, sharedImportZip)
    : undefined
  const rawAutoFilters = hasAnyAutoFilter
    ? await extractRawWorksheetAutoFilters(buffer, sharedImportZip)
    : undefined
  const rawCfMetadata = hasAnyConditionalFormatting
    ? await extractRawWorksheetCfMetadata(buffer, sharedImportZip)
    : undefined
  const rawSheetProtections = hasAnySheetProtection
    ? await extractRawWorksheetSheetProtections(buffer, styledWorkbook.worksheets.length, sharedImportZip)
    : undefined

  const themeColors = parseThemeColors(styledWorkbook.model.themes)
  const convertStyle = createFortuneStyleConverter(themeColors)
  const convertBorder = createFortuneBorderConverter(themeColors)
  const {
    fallbackCommentsBySheet,
    visibleCommentsBySheet,
    commentDetailsBySheet,
  }: XlsxCommentMetadata = shouldScanComments
    ? await extractXlsxCommentMetadata(buffer, sharedImportZip)
    : {
        fallbackCommentsBySheet: new Map(),
        visibleCommentsBySheet: new Map(),
        commentDetailsBySheet: new Map(),
      }
  const sheetDimensions: Array<[number, number]> = styledWorkbook.worksheets.map((sheet) => [
    Math.max(sheet.rowCount + 49, 84),
    Math.max(sheet.columnCount + 9, 60),
  ])
  let totalWorkbookRenderCells = sheetDimensions.reduce((sum, [rows, cols]) => sum + rows * cols, 0)
  for (let order = 0; order < sheetDimensions.length; order += 1) {
    const fallbackComments = fallbackCommentsBySheet.get(order)
    if (!fallbackComments || fallbackComments.length === 0) continue
    let [sheetRows, sheetCols] = sheetDimensions[order]
    for (const comment of fallbackComments) {
      if (!validCellCoord(comment.r, comment.c)) continue
      const candidateRows = Math.min(EXCEL_MAX_ROW + 1, Math.max(sheetRows, comment.r + 1))
      const candidateCols = Math.min(EXCEL_MAX_COLUMN + 1, Math.max(sheetCols, comment.c + 1))
      if (candidateRows === sheetRows && candidateCols === sheetCols) continue
      const candidateSheetCells = candidateRows * candidateCols
      const nextTotalCells = totalWorkbookRenderCells - (sheetRows * sheetCols) + candidateSheetCells
      if (
        Number.isFinite(candidateSheetCells)
        && candidateSheetCells <= MAX_RENDER_SHEET_CELLS
        && Number.isFinite(nextTotalCells)
        && nextTotalCells <= MAX_RENDER_WORKBOOK_CELLS
      ) {
        sheetRows = candidateRows
        sheetCols = candidateCols
        totalWorkbookRenderCells = nextTotalCells
      }
    }
    sheetDimensions[order] = [sheetRows, sheetCols]
  }
  checkWorkbookRenderBudget(sheetDimensions)
  // F12: sanitize and de-duplicate sheet names on import too, matching the
  // export side; crafted workbooks can carry duplicate or illegal names.
  const usedSheetNames = new Set<string>()
  const sheetNames = styledWorkbook.worksheets.map((styledSheet, index) =>
    uniqueSheetName(styledSheet.name, index, usedSheetNames))
  const isHiddenWorksheet = (ws: ExcelJS.Worksheet): boolean =>
    ws.state === 'hidden' || ws.state === 'veryHidden'
  const rawActiveTab = styledWorkbook.views?.[0]?.activeTab
  const firstVisibleSheetIndex = styledWorkbook.worksheets.findIndex((ws) => !isHiddenWorksheet(ws))
  const activeSheetIndex = (
    typeof rawActiveTab === 'number'
    && Number.isInteger(rawActiveTab)
    && rawActiveTab >= 0
    && rawActiveTab < styledWorkbook.worksheets.length
    && !isHiddenWorksheet(styledWorkbook.worksheets[rawActiveTab])
  )
    ? rawActiveTab
    : (firstVisibleSheetIndex >= 0 ? firstVisibleSheetIndex : 0)
  const pendingUndefinedFormulas: Array<{
    order: number
    r: number
    c: number
    celldataIndex: number
    calcChainIndex: number
    numberFormat: string
  }> = []
  const sheetIdentities = styledWorkbook.worksheets.map((styledSheet, order) => ({
    id: ensureSheetId(order),
    name: sheetNames[order],
    excelSheetId: styledSheet.id,
    rawName: styledSheet.name,
  }))
  const definedNames = extractXlsxDefinedNames(getRawWorkbookXml(), styledWorkbook, sheetIdentities)
  const sheets = styledWorkbook.worksheets.map((styledSheet, order) => {
    const sheetId = sheetIdentities[order].id
    const celldata: NonNullable<Sheet['celldata']> = []
    const calcChain: NonNullable<Sheet['calcChain']> = []
    const borderInfo: FortuneBorderInfoEntry[] = []
    const hyperlink: SheetLinks = {}
    const visibleCommentCoords = visibleCommentsBySheet.get(order)
    const rawSheetHyperlinks = rawHyperlinksBySheet.get(order)
    const sheetCommentDetails = commentDetailsBySheet.get(order)
    // F2: single-pass traversal over includeEmpty rows/cells collects values,
    // styles, hyperlinks, comments, and borders together without 3x scans.
    const rowlen: Record<string, number> = {}
    const rowhidden: Record<string, number> = {}
    styledSheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
      const r = rowNumber - 1
      if (row.hidden) rowhidden[String(r)] = 1
      const rowHeight = Number(row.height)
      if (Number.isFinite(rowHeight) && rowHeight > 0) {
        rowlen[String(r)] = Math.max(
          Math.round(rowHeight * POINT_TO_PIXEL),
          1,
        )
      }
      row.eachCell({ includeEmpty: true }, (styledCell, columnNumber) => {
        const c = columnNumber - 1
        const borderEntry = convertBorder(
          styledCell.border as Parameters<typeof convertBorder>[0],
          r,
          c,
        )
        if (borderEntry) borderInfo.push(borderEntry)

        const coordKey = `${r}_${c}`
        const rawSheetHyperlink = rawSheetHyperlinks?.get(coordKey)
        const ps = extractFortuneCellComment(
          styledCell,
          sheetCommentDetails?.get(coordKey) ?? (visibleCommentCoords?.has(coordKey) ?? false),
        )
        const rawValue = styledCell.value
        const isObjectValue = rawValue !== null && typeof rawValue === 'object'
        let formula: string | undefined
        let cseArrayFormula: CseArrayFormulaMeta | undefined
        if (isObjectValue) {
          const rawFormula = styledCell.formula
          if (rawFormula) {
            formula = rawFormula.charCodeAt(0) === 61 ? rawFormula : '=' + rawFormula
            const rawFormulaObj = rawValue as { shareType?: unknown; ref?: unknown }
            const modelFormulaObj = styledCell.model as unknown as { shareType?: unknown; ref?: unknown } | undefined
            const shareType = rawFormulaObj.shareType ?? modelFormulaObj?.shareType
            if (shareType === 'array') {
              const rawRef = rawFormulaObj.ref ?? modelFormulaObj?.ref
              const normalizedFormula = formula.replace(/^=/, '')
              cseArrayFormula = typeof rawRef === 'string' && rawRef.trim()
                ? { formula: normalizedFormula, ref: rawRef.trim() }
                : { formula: normalizedFormula }
            }
          }
          if ('hyperlink' in rawValue) {
            const rawHyperlink = (rawValue as { hyperlink?: unknown }).hyperlink
            const rawTooltip = (rawValue as { tooltip?: unknown }).tooltip ?? rawSheetHyperlink?.tooltip
            if (typeof rawHyperlink === 'string') {
              const link = importHyperlink(rawHyperlink, rawTooltip)
              if (link) hyperlink[coordKey] = link
            }
          }
        }
        if (!formula && rawSheetHyperlink?.formula) {
          const rawFormula = rawSheetHyperlink.formula
          formula = rawFormula.charCodeAt(0) === 61 ? rawFormula : '=' + rawFormula
        }
        let cachedValue: unknown = rawValue
        if (formula && isObjectValue) {
          const rawResult = 'result' in rawValue
            ? (rawValue as { result?: unknown }).result
            : ('hyperlink' in rawValue && 'text' in rawValue)
              ? (rawValue as { text?: unknown }).text
              : undefined
          cachedValue = rawResult !== undefined ? rawResult : styledCell.result
        }
        const value = (
          typeof cachedValue === 'string'
          || typeof cachedValue === 'number'
          || typeof cachedValue === 'boolean'
        )
          ? cachedValue
          : normalizeExcelValue(cachedValue)
        const { style, visible } = convertStyle(styledCell)
        if (value === undefined && formula === undefined) {
          // Blank cell: keep it only when its own formatting is visible or it carries a comment.
          if (visible) {
            const blankCell = style.ct
              ? { ...style, ct: { ...style.ct } }
              : { ...style }
            celldata.push({
              r,
              c,
              v: ps ? { ...blankCell, ps } : blankCell,
            })
          } else if (ps) {
            celldata.push({ r, c, v: { ps } })
          }
          return
        }

        const hasRichText = isObjectValue && (
          'richText' in rawValue
          || (
            'text' in rawValue
            && rawValue.text !== null
            && typeof rawValue.text === 'object'
            && 'richText' in rawValue.text
          )
        )
        const richTextRuns = hasRichText
          ? toFortuneInlineStringRuns(styledCell, themeColors, style)
          : undefined
        const richTextValue = richTextRuns?.map((run) => String(run.v ?? '')).join('')
        const normalizedValue = richTextValue ?? value
        const errorValue = cachedValue !== null
          && typeof cachedValue === 'object'
          && 'error' in cachedValue
        const numberFormat = styledCell.numFmt?.trim() || 'General'
        const isDate = normalizedValue instanceof Date
        const cellType = isDate
          ? 'd'
          : errorValue
            ? 'e'
            : typeof normalizedValue === 'number'
              ? 'n'
              : typeof normalizedValue === 'boolean'
                ? 'b'
                : (typeof normalizedValue === 'string' && numberFormat === '@')
                  ? 's'
                  : 'g'

        const dateSerial = isDate ? utcDateToExcelSerial(normalizedValue) : undefined
        const effectiveNumberFormat = isDate && numberFormat.toLowerCase() === 'general'
          ? defaultDateNumFmt(dateSerial!)
          : numberFormat
        const cellValue = isDate
          ? dateSerial
          : normalizedValue
        const displayText = cellValue === undefined
          ? undefined
          : isDate
            ? formatExcelDateSerial(dateSerial!, effectiveNumberFormat)
            : formatImportedNumericDisplayText(
                effectiveNumberFormat,
                normalizedValue,
                errorValue
                  ? String(cellValue)
                  : typeof rawValue === 'string'
                    ? rawValue
                    : (typeof rawValue === 'number' || typeof rawValue === 'boolean')
                      ? String(rawValue)
                      : richTextValue !== undefined
                        ? richTextValue
                        : typeof normalizedValue === 'string'
                          ? normalizedValue
                          : (typeof styledCell.text === 'string' && styledCell.text ? styledCell.text : String(cellValue)),
              )
        const celldataIndex = celldata.length
        const importedCell: FortuneCellWithCse = {
          ...style,
          v: cellValue,
          m: displayText,
          f: formula,
          ct: richTextRuns
            ? { fa: effectiveNumberFormat, t: 'inlineStr', s: richTextRuns }
            : { fa: effectiveNumberFormat, t: cellType },
          ...(ps ? { ps } : {}),
          ...(cseArrayFormula ? { cseArrayFormula } : {}),
        }
        celldata.push({
          r,
          c,
          v: importedCell,
        })
        let calcChainIndex = -1
        if (formula && formula.trim().length > 0) {
          calcChainIndex = calcChain.length
          calcChain.push({
            r,
            c,
            id: sheetId,
            func: [true, cellValue, formula],
          })
          if (cellValue === undefined) {
            pendingUndefinedFormulas.push({
              order,
              r,
              c,
              celldataIndex,
              calcChainIndex,
              numberFormat: effectiveNumberFormat,
            })
          }
        }
      })
    })

    if (rawSheetHyperlinks) {
      for (const [coordKey, rawLink] of rawSheetHyperlinks) {
        const existing = hyperlink[coordKey]
        if (existing) {
          if (!existing.linkTooltip && rawLink.tooltip) {
            const normalizedTooltip = normalizeHyperlinkTooltip(rawLink.tooltip)
            if (normalizedTooltip) {
              hyperlink[coordKey] = { ...existing, linkTooltip: normalizedTooltip }
            }
          }
          continue
        }
        if (rawLink.location) {
          const locationTarget = rawLink.location.startsWith('#')
            ? rawLink.location
            : `#${rawLink.location}`
          const importedLink = importHyperlink(locationTarget, rawLink.tooltip)
          if (importedLink) {
            hyperlink[coordKey] = importedLink
          }
        }
      }
    }

    const [sheetRows, sheetCols] = sheetDimensions[order]
    const fallbackComments = fallbackCommentsBySheet.get(order)
    if (fallbackComments && fallbackComments.length > 0) {
      const boundedFallbackComments = fallbackComments.filter(
        (comment) => validCellCoord(comment.r, comment.c) && comment.r < sheetRows && comment.c < sheetCols,
      )
      if (boundedFallbackComments.length > 0) {
        applyCommentsToCelldata(celldata, boundedFallbackComments)
      }
    }

    const config: NonNullable<Sheet['config']> = {
      ...collectFortuneColumnConfig(styledSheet),
    }
    const merge = collectFortuneMerges(styledSheet)
    if (merge) {
      config.merge = merge
      applyMergesToCelldata(celldata, merge)
    }
    const filterSelect = collectFortuneAutoFilter(styledSheet)
    const filter = collectFortuneAutoFilterCriteria(
      filterSelect,
      celldata,
      rawAutoFilters?.get(order),
      rowhidden,
    )
    if (Object.keys(rowlen).length > 0) config.rowlen = rowlen
    if (Object.keys(rowhidden).length > 0) config.rowhidden = rowhidden
    if (borderInfo.length > 0) config.borderInfo = borderInfo

    const tabColor = resolveExcelColor(
      styledSheet.properties?.tabColor as ExtendedExcelColor | undefined,
      themeColors,
    )
    const hideGridLines = styledSheet.views?.[0]?.showGridLines === false
    const pageSetup = collectWorksheetPageSetup(styledSheet)
    const headerFooter = collectWorksheetHeaderFooter(styledSheet)
    const rawDefaultRowHeight = styledSheet.properties?.defaultRowHeight
    const defaultRowHeight = typeof rawDefaultRowHeight === 'number'
      && Number.isFinite(rawDefaultRowHeight)
      && rawDefaultRowHeight > 0
      && rawDefaultRowHeight !== 15
      ? Math.max(Math.round(rawDefaultRowHeight * POINT_TO_PIXEL), 1)
      : undefined
    const rawDefaultColWidth = styledSheet.properties?.defaultColWidth
    const defaultColWidth = typeof rawDefaultColWidth === 'number'
      && Number.isFinite(rawDefaultColWidth)
      && rawDefaultColWidth > 0
      ? excelColumnWidthToPixels(rawDefaultColWidth)
      : undefined

    return {
      name: sheetNames[order],
      id: sheetId,
      celldata,
      calcChain: calcChain.length > 0 ? calcChain : undefined,
      config: Object.keys(config).length > 0 ? config : undefined,
      frozen: collectFortuneFrozen(styledSheet),
      filter_select: filterSelect,
      ...(filter ? { filter } : {}),
      hyperlink: Object.keys(hyperlink).length ? hyperlink : undefined,
      // wps_04 F2: images, data validation and conditional formatting.
      images: collectFortuneImages(styledWorkbook, styledSheet, config, {
        defaultColWidth,
        defaultRowHeight,
      }),
      dataVerification: collectFortuneDataVerification(
        styledSheet,
        rawValidationOverrides?.get(order),
      ),
      luckysheet_conditionformat_save: collectFortuneConditionalFormats(
        styledSheet,
        themeColors,
        rawCfMetadata?.get(order),
      ),
      ...(tabColor ? { color: tabColor } : {}),
      ...(hideGridLines ? { showGridLines: 0 } : {}),
      ...(pageSetup ? { pageSetup } : {}),
      ...(headerFooter ? { headerFooter } : {}),
      ...(defaultRowHeight !== undefined ? { defaultRowHeight } : {}),
      ...(defaultColWidth !== undefined ? { defaultColWidth } : {}),
      order,
      status: order === activeSheetIndex ? 1 : 0,
      hide: isHiddenWorksheet(styledSheet) ? 1 : 0,
      row: sheetRows,
      column: sheetCols,
    } satisfies SheetWithPrintMetadata
  })

  if (pendingUndefinedFormulas.length > 0) {
    const neededOrders = new Set(pendingUndefinedFormulas.map((entry) => entry.order))
    const emptyStringFormulaCoords = await extractEmptyStringFormulaCells(buffer, neededOrders, sharedImportZip)
    for (const pending of pendingUndefinedFormulas) {
      const sheetCoords = emptyStringFormulaCoords.get(pending.order)
      if (!sheetCoords?.has(`${pending.r}_${pending.c}`)) continue
      const targetSheet = sheets[pending.order]
      const cellEntry = targetSheet?.celldata?.[pending.celldataIndex]
      if (cellEntry?.v) {
        cellEntry.v.v = ''
        cellEntry.v.m = ''
        if (pending.numberFormat === '@' && cellEntry.v.ct && cellEntry.v.ct.t !== 'inlineStr') {
          cellEntry.v.ct = { ...cellEntry.v.ct, t: 's' }
        }
      }
      const calcEntry = targetSheet?.calcChain?.[pending.calcChainIndex]
      if (calcEntry && Array.isArray(calcEntry.func)) {
        calcEntry.func[1] = ''
      }
    }
  }

  let preservedParts: XlsxPreservedPartsSnapshot | undefined
  if (unmodeledParts.hasUnmodeledParts && sharedImportZip) {
    preservedParts = await capturePreservedXlsxParts(
      sharedImportZip,
      sheetIdentities,
      unmodeledParts,
      { maxBytes: options?.maxPreservedPartsBytes },
    )
  }

  let sheetProtections: Record<string, string> | undefined
  if (rawSheetProtections && rawSheetProtections.size > 0) {
    const mapped: Record<string, string> = {}
    for (const [order, rawTag] of rawSheetProtections) {
      const identity = sheetIdentities[order]
      if (identity?.id && rawTag) {
        mapped[identity.id] = rawTag
      }
    }
    if (Object.keys(mapped).length > 0) {
      sheetProtections = mapped
    }
  }

  let workbookMetadata: XlsxWorkbookMetadata | undefined
  if (definedNames.length > 0 || preservedParts || sheetProtections) {
    const importedSheetNames: Record<string, string> = {}
    for (const identity of sheetIdentities) {
      importedSheetNames[identity.id] = identity.name
    }
    workbookMetadata = {
      ...(definedNames.length > 0 ? { definedNames } : {}),
      importedSheetNames,
      ...(preservedParts ? { preservedParts } : {}),
      ...(sheetProtections ? { sheetProtections } : {}),
    }
    attachWorkbookMetadataToSheets(sheets, workbookMetadata)
  }

  return {
    sheets,
    definedNames,
    workbookMetadata,
    unmodeledParts,
  }
}

export async function sheetsToXlsxBufferWithReport(
  sheets: Sheet[],
  options?: SheetsToXlsxOptions,
): Promise<SheetsToXlsxWithReportResult> {
  const workbook = new ExcelJS.Workbook()
  const sourceSheets = sheets.length > 0
    ? sheets
    : [{
        name: 'Sheet1',
        id: 'sheet_0',
        row: 84,
        column: 60,
        status: 1,
        celldata: [],
      } satisfies Sheet]

  const orderedSheets = sourceSheets
    .map((sheet, originalIndex) => ({
      sheet,
      originalIndex,
      sortOrder: typeof sheet.order === 'number' && Number.isFinite(sheet.order)
        ? sheet.order
        : originalIndex,
    }))
    .sort((a, b) => (a.sortOrder - b.sortOrder) || (a.originalIndex - b.originalIndex))
    .map(({ sheet }) => sheet)

  const activeVisibleIndex = orderedSheets.findIndex((sheet) => sheet.status === 1 && sheet.hide !== 1)
  const firstVisibleIndex = orderedSheets.findIndex((sheet) => sheet.hide !== 1)
  const activeTab = activeVisibleIndex >= 0
    ? activeVisibleIndex
    : (firstVisibleIndex >= 0 ? firstVisibleIndex : 0)
  workbook.views = [{
    x: 0,
    y: 0,
    width: 12000,
    height: 24000,
    firstSheet: 0,
    activeTab,
    visibility: 'visible',
  }]

  const usedNames = new Set<string>()
  const exportedSheetNames: string[] = []
  const commentPatchesBySheetId = new Map<number, Map<string, XlsxCommentExportPatch>>()
  const deferredHyperlinksBySheetId = new Map<number, DeferredWorksheetHyperlink[]>()
  const queueDeferredHyperlink = (worksheetId: number, entry: DeferredWorksheetHyperlink): void => {
    let list = deferredHyperlinksBySheetId.get(worksheetId)
    if (!list) {
      list = []
      deferredHyperlinksBySheetId.set(worksheetId, list)
    }
    list.push(entry)
  }
  for (const [index, sheet] of orderedSheets.entries()) {
    const exportedName = uniqueSheetName(sheet.name || `Sheet${index + 1}`, index, usedNames)
    exportedSheetNames.push(exportedName)
    const worksheet = workbook.addWorksheet(exportedName)
    if (sheet.hide === 1) worksheet.state = 'hidden'
    if (typeof sheet.color === 'string') {
      const tabColorArgb = fortuneColorToArgb(sheet.color)
      if (tabColorArgb) {
        worksheet.properties.tabColor = { argb: tabColorArgb }
      }
    }
    exportSheetLayout(worksheet, sheet)
    applyWorksheetPageSetup(worksheet, sheet)
    applyWorksheetHeaderFooter(worksheet, sheet)
    if (sheet.showGridLines === 0 || sheet.showGridLines === false) {
      if (Array.isArray(worksheet.views) && worksheet.views.length > 0) {
        worksheet.views = worksheet.views.map((view, viewIndex) => (
          viewIndex === 0 ? { ...view, showGridLines: false } : view
        ))
      } else {
        worksheet.views = [{ showGridLines: false }]
      }
    }

    const cells = authoredCells(sheet)

    let wroteContent = false
    const hyperlinks = sheet.hyperlink
    const hasHyperlinks = Boolean(hyperlinks && Object.keys(hyperlinks).length > 0)
    const exportedHyperlinkCoords = hasHyperlinks ? new Set<string>() : undefined
    let activeRowIndex = -1
    let activeRow: ExcelJS.Row | undefined
    for (const entry of cells || []) {
      // Skip malformed coordinates rather than letting exceljs misplace or throw.
      if (!validCellCoord(entry.r, entry.c)) continue
      if (entry.r !== activeRowIndex) {
        activeRowIndex = entry.r
        activeRow = worksheet.getRow(entry.r + 1)
      }
      const excelCell = activeRow!.getCell(entry.c + 1)
      const cellValue = entry.v
      if (hasHyperlinks) {
        const coordKey = `${entry.r}_${entry.c}`
        const link = hyperlinks![coordKey] as SheetLink | undefined
        const address = link ? exportHyperlink(link, worksheet.name) : undefined
        const tooltip = normalizeHyperlinkTooltip(link?.linkTooltip)
        const isInternalLink = Boolean(address && address.startsWith('#'))
        const inlineRuns = cellValue?.ct?.t === 'inlineStr' && Array.isArray(cellValue.ct.s)
          ? cellValue.ct.s
          : undefined
        const isRichTextCell = Boolean(
          inlineRuns
          && inlineRuns.length > 0
          && (
            inlineRuns.length > 1
            || inlineRuns.some((run: Record<string, unknown>) =>
              Boolean(run && typeof run === 'object' && (
                run.bl !== undefined
                || run.it !== undefined
                || run.un !== undefined
                || run.cl !== undefined
                || run.fc !== undefined
                || run.ff !== undefined
                || run.fs !== undefined
                || run.xlsxUnderline !== undefined
                || run.xlsxVertAlign !== undefined
              )),
            )
          ),
        )
        if (address && !cellValue?.f && !isInternalLink && !isRichTextCell) {
          const inlineText = inlineRuns
            ? inlineRuns.map((run: { v?: unknown }) => String(run?.v ?? '')).join('')
            : undefined
          const linkText = cellValue?.v !== undefined && cellValue?.v !== null
            ? String(cellValue.v)
            : inlineText || (cellValue?.m !== undefined && cellValue?.m !== null ? String(cellValue.m) : link?.linkAddress || address)
          excelCell.value = tooltip
            ? { text: linkText, hyperlink: address, tooltip }
            : { text: linkText, hyperlink: address }
          exportedHyperlinkCoords!.add(coordKey)
        } else {
          applyFortuneCellValue(excelCell, cellValue)
          if (address) {
            exportedHyperlinkCoords!.add(coordKey)
            queueDeferredHyperlink(worksheet.id, {
              ref: `${indexToColumnLetters(entry.c)}${entry.r + 1}`,
              ...(isInternalLink ? { location: address.slice(1) } : { target: address }),
              ...(tooltip ? { tooltip } : {}),
            })
          }
        }
      } else {
        applyFortuneCellValue(excelCell, cellValue)
      }
      applyFortuneCellStyle(excelCell, cellValue)
      // wps_04 F2: cell comments.
      if (cellValue?.ps && applyFortuneCellComment(excelCell, cellValue)) {
        const commentPatch = extractFortuneCommentExportPatch(cellValue)
        if (commentPatch) {
          let sheetPatches = commentPatchesBySheetId.get(worksheet.id)
          if (!sheetPatches) {
            sheetPatches = new Map<string, XlsxCommentExportPatch>()
            commentPatchesBySheetId.set(worksheet.id, sheetPatches)
          }
          sheetPatches.set(`${entry.r}_${entry.c}`, commentPatch)
        }
      }
      wroteContent = true
    }

    if (hasHyperlinks && hyperlinks) {
      for (const [coordKey, rawLink] of Object.entries(hyperlinks)) {
        if (exportedHyperlinkCoords!.has(coordKey) || !rawLink) continue
        const link = rawLink as SheetLink
        const [rText, cText] = coordKey.split('_')
        const r = Number(rText)
        const c = Number(cText)
        if (!validCellCoord(r, c)) continue
        const address = exportHyperlink(link, worksheet.name)
        if (!address) continue
        const tooltip = normalizeHyperlinkTooltip(link.linkTooltip)
        if (address.startsWith('#')) {
          const location = address.slice(1)
          worksheet.getCell(r + 1, c + 1).value = link.linkAddress || location
          queueDeferredHyperlink(worksheet.id, {
            ref: `${indexToColumnLetters(c)}${r + 1}`,
            location,
            ...(tooltip ? { tooltip } : {}),
          })
        } else {
          worksheet.getCell(r + 1, c + 1).value = tooltip
            ? { text: link.linkAddress || address, hyperlink: address, tooltip }
            : { text: link.linkAddress || address, hyperlink: address }
        }
        wroteContent = true
      }
    }

    applyFortuneSheetMerges(worksheet, sheet)
    // wps_04 F2: borders, images, data validation and conditional formatting.
    applyFortuneBorders(worksheet, sheet)
    applyFortuneImages(workbook, worksheet, sheet)
    applyFortuneDataValidations(worksheet, sheet)
    applyFortuneConditionalFormats(worksheet, sheet)

    if (!wroteContent) {
      worksheet.getCell('A1').value = ''
    }
  }

  const rawBuffer = asArrayBuffer((await workbook.xlsx.writeBuffer()) as ArrayBuffer | Uint8Array)
  const pendingDupCf = collectPendingDuplicateValuePatches(workbook)
  const hasCommentPatches = hasPendingCommentPatches(commentPatchesBySheetId)
  const pendingAutoFilters = collectPendingAutoFilterPatches(workbook, orderedSheets)
  const hasHyperlinksToPatch = hasPendingHyperlinkPatches(deferredHyperlinksBySheetId)
  const workbookMetadata = resolveWorkbookMetadata(
    orderedSheets,
    options?.workbookMetadata,
    options?.definedNames,
  )
  const hasDefinedNamesToPatch = Boolean(workbookMetadata?.definedNames?.length)
  const pendingSheetProtections = collectPendingSheetProtectionPatches(
    workbook,
    orderedSheets,
    workbookMetadata,
  )
  const preservationAssessment = evaluatePreservedPartsForExport(orderedSheets, workbookMetadata)
  const hasPreservedPartsToPatch = Boolean(workbookMetadata?.preservedParts)
  if (
    pendingDupCf.size === 0
    && !hasCommentPatches
    && pendingAutoFilters.size === 0
    && !hasHyperlinksToPatch
    && !hasDefinedNamesToPatch
    && pendingSheetProtections.size === 0
    && !hasPreservedPartsToPatch
  ) {
    return { buffer: rawBuffer, preservationReport: preservationAssessment }
  }

  const zip = await JSZip.loadAsync(rawBuffer)
  let modified = false
  if (pendingDupCf.size > 0 && await applyDuplicateValuePatchesToZip(zip, pendingDupCf)) {
    modified = true
  }
  if (
    hasCommentPatches
    && await applyCommentPatchesToZip(
      zip as unknown as Parameters<typeof applyCommentPatchesToZip>[0],
      commentPatchesBySheetId,
    )
  ) {
    modified = true
  }
  if (pendingAutoFilters.size > 0 && await applyAutoFilterPatchesToZip(zip, pendingAutoFilters)) {
    modified = true
  }
  if (hasHyperlinksToPatch && await applyHyperlinkPatchesToZip(workbook, zip, deferredHyperlinksBySheetId)) {
    modified = true
  }
  if (
    pendingSheetProtections.size > 0
    && await applySheetProtectionPatchesToZip(zip, pendingSheetProtections)
  ) {
    modified = true
  }
  if (
    hasDefinedNamesToPatch
    && await applyDefinedNamesPatchesToZip(zip, orderedSheets, exportedSheetNames, workbookMetadata)
  ) {
    modified = true
  }
  let finalPreservationReport = preservationAssessment
  if (hasPreservedPartsToPatch) {
    const preservedResult = await applyPreservedPartsPatchesToZip(
      zip,
      orderedSheets,
      workbookMetadata,
      { allowDegradedPreservation: options?.allowDegradedPreservation },
    )
    finalPreservationReport = preservedResult.assessment
    if (preservedResult.modified) {
      modified = true
    }
  }
  if (!modified) {
    return { buffer: rawBuffer, preservationReport: finalPreservationReport }
  }
  const out = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
  return {
    buffer: asArrayBuffer(out),
    preservationReport: finalPreservationReport,
  }
}

export async function sheetsToXlsxBuffer(
  sheets: Sheet[],
  options?: SheetsToXlsxOptions,
): Promise<ArrayBuffer> {
  const { buffer } = await sheetsToXlsxBufferWithReport(sheets, options)
  return buffer
}
