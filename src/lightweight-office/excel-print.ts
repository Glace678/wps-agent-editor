import type { Cell, CellMatrix, Sheet } from '@fortune-sheet/core'
import {
  bindPrintMediaLifecycle,
  isPrintMediaActive,
  scheduleAsyncPrintRestore,
} from './utils/print-media-lifecycle'
import {
  EXCEL_MAX_COLUMN,
  EXCEL_MAX_ROW,
  parseCellAddress,
} from './utils/xlsx-coordinates'

export interface ExcelPrintOptions {
  /** Maximum number of rendered grid cells before truncating to protect WebView responsiveness. */
  maxCells?: number
  /** Override sheet gridlines visibility (defaults to sheet.showGridLines !== 0 && !== false). */
  showGridLines?: boolean
  /** Whether to render the sheet name heading above the table (defaults to true when name is non-empty). */
  includeSheetTitle?: boolean
}

export interface ExcelPrintBorderSide {
  width: string
  style: string
  color: string
}

export interface ExcelPrintCellBorders {
  top?: ExcelPrintBorderSide
  right?: ExcelPrintBorderSide
  bottom?: ExcelPrintBorderSide
  left?: ExcelPrintBorderSide
}

export interface ExcelPrintCellStyle {
  fontWeight?: string
  fontStyle?: string
  textDecoration?: string
  fontSize?: string
  fontFamily?: string
  color?: string
  backgroundColor?: string
  textAlign?: 'left' | 'center' | 'right'
  verticalAlign?: 'top' | 'middle' | 'bottom'
  whiteSpace?: string
  borders?: ExcelPrintCellBorders
}

export interface ExcelPrintRichTextRunStyle {
  fontWeight?: string
  fontStyle?: string
  textDecoration?: string
  fontSize?: string
  fontFamily?: string
  color?: string
}

export interface ExcelPrintRichTextRun {
  text: string
  style: ExcelPrintRichTextRunStyle
}

export interface ExcelPrintImageModel {
  id: string
  src: string
  leftPx: number
  topPx: number
  widthPx: number
  heightPx: number
}

export interface ExcelPrintCellModel {
  row: number
  col: number
  text: string
  richTextRuns?: ExcelPrintRichTextRun[]
  rowSpan: number
  colSpan: number
  style: ExcelPrintCellStyle
}

export interface ExcelPrintRowModel {
  rowIndex: number
  heightPx?: number
  cells: ExcelPrintCellModel[]
}

export type ExcelPrintOrientation = 'portrait' | 'landscape'

export interface ExcelPrintModel {
  sheetName: string
  showGridLines: boolean
  includeSheetTitle: boolean
  pageOrientation: ExcelPrintOrientation
  totalTableWidthPx: number
  scaledTableWidthPx: number
  fitScale: number
  columnWidthsPx: Array<number | undefined>
  rows: ExcelPrintRowModel[]
  frozenHeaderRowCount: number
  images: ExcelPrintImageModel[]
  totalVisibleRows: number
  totalVisibleCols: number
  renderedRows: number
  renderedCols: number
  totalCells: number
  renderedCells: number
  truncated: boolean
  maxCells: number
}

export interface ExcelPrintHtmlResult {
  html: string
  model: ExcelPrintModel
}

export interface ExcelPrintController {
  prepareForPrint: () => boolean
  restoreAfterPrint: () => void
  triggerPrint: () => void
  dispose: () => void
}

export const DEFAULT_MAX_PRINT_CELLS = 20_000
export const MAX_PRINT_IMAGES = 100
export const PORTRAIT_PRINTABLE_WIDTH_PX = 718
export const LANDSCAPE_PRINTABLE_WIDTH_PX = 976
export const MIN_PRINT_FIT_SCALE = 0.45
const BASE_PRINT_FONT_SIZE_PT = 10
const PRINT_PAGE_RULES_ATTR = 'data-excel-print-page-rules'
const LANDSCAPE_PAGE_RULE_CSS = '@page { size: landscape; margin: 0.4in; }'
const DEFAULT_PRINT_COL_WIDTH_PX = 73
const DEFAULT_PRINT_ROW_HEIGHT_PX = 19
const MIN_COL_WIDTH_PX = 24
const MAX_COL_WIDTH_PX = 480
const MIN_ROW_HEIGHT_PX = 16
const MAX_ROW_HEIGHT_PX = 400
const MAX_SHEET_IMAGE_COLS = 16_384
const MAX_SHEET_IMAGE_ROWS = 1_048_576

const SAFE_NAMED_COLOR_RE = /^[a-zA-Z]{3,24}$/
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const RGB_COLOR_RE = /^rgba?\(\s*\d{1,3}(?:\.\d+)?\s*,\s*\d{1,3}(?:\.\d+)?\s*,\s*\d{1,3}(?:\.\d+)?(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i
const SAFE_RASTER_DATA_URI_RE = /^data:image\/(png|jpe?g|gif);base64,([A-Za-z0-9+/=\s]+)$/i

interface MergeRect {
  r: number
  c: number
  rs: number
  cs: number
}

interface RawBorderSide {
  style?: number | string
  color?: string
}

interface RawCellBorderValue {
  row_index?: number
  col_index?: number
  l?: RawBorderSide | null
  r?: RawBorderSide | null
  t?: RawBorderSide | null
  b?: RawBorderSide | null
}

interface RawBorderInfoEntry {
  rangeType?: string
  borderType?: string
  style?: number | string
  color?: string
  range?: Array<{ row?: number[]; column?: number[] }>
  value?: RawCellBorderValue
}

/** Escape HTML special characters so raw cell text or sheet titles can never inject markup. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Validate a CSS color value to prevent CSS injection via crafted cell metadata. */
export function sanitizeCssColor(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (HEX_COLOR_RE.test(trimmed)) return trimmed
  if (RGB_COLOR_RE.test(trimmed)) return trimmed
  if (SAFE_NAMED_COLOR_RE.test(trimmed)) return trimmed.toLowerCase()
  return undefined
}

/** Sanitize a CSS font-family value by stripping control/CSS-syntax characters. */
export function sanitizeCssFontFamily(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/[;{}<>'"\\`\r\n]/g, '').trim()
  if (!cleaned || cleaned.length > 120) return undefined
  return cleaned
}

/** Validate a raster image data URI (png/jpeg/gif base64 only) to block SVG/script injection. */
export function sanitizeRasterImageDataUri(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const match = SAFE_RASTER_DATA_URI_RE.exec(value.trim())
  if (!match) return undefined
  const format = match[1].toLowerCase() === 'jpg' ? 'jpeg' : match[1].toLowerCase()
  const payload = match[2].replace(/\s+/g, '')
  if (!payload) return undefined
  return `data:image/${format};base64,${payload}`
}

function isFlagOn(value: unknown): boolean {
  return value === 1 || value === '1' || value === true
}

function toOptionalInt(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isInteger(value) ? value : undefined
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^-?\d+$/.test(trimmed)) return undefined
    const parsed = Number.parseInt(trimmed, 10)
    return Number.isSafeInteger(parsed) ? parsed : undefined
  }
  return undefined
}

function mapBorderCodeToCss(side: RawBorderSide | null | undefined): ExcelPrintBorderSide | undefined {
  if (!side) return undefined
  const code = Number(side.style)
  if (!Number.isFinite(code) || code <= 0) return undefined
  const color = sanitizeCssColor(side.color) ?? '#000000'
  switch (code) {
    case 2:
      return { width: '0.5px', style: 'solid', color }
    case 3:
      return { width: '1px', style: 'dotted', color }
    case 4:
    case 5:
    case 6:
    case 12:
      return { width: '1px', style: 'dashed', color }
    case 7:
      return { width: '3px', style: 'double', color }
    case 8:
      return { width: '2px', style: 'solid', color }
    case 9:
    case 10:
    case 11:
      return { width: '2px', style: 'dashed', color }
    case 13:
      return { width: '3px', style: 'solid', color }
    case 1:
    default:
      return { width: '1px', style: 'solid', color }
  }
}

function formatBorderCss(side: ExcelPrintBorderSide): string {
  return `${side.width} ${side.style} ${side.color}`
}

function isFlagOff(value: unknown): boolean {
  return value === 0 || value === '0' || value === false
}

interface SheetPageSetupLike {
  orientation?: unknown
  printArea?: unknown
  printTitlesRow?: unknown
}

interface PrintAreaBounds {
  minRow: number
  maxRow: number
  minCol: number
  maxCol: number
}

interface PrintTitlesRowRange {
  startRow: number
  endRow: number
}

type SheetWithPageSetup = Sheet & {
  pageSetup?: SheetPageSetupLike
}

function roundPrintMetric(value: number): number {
  return Math.round(value * 100) / 100
}

function splitPrintRangeSegments(raw: string): string[] {
  const segments: string[] = []
  let current = ''
  let inQuotes = false
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (ch === '\'') {
      current += ch
      if (inQuotes && raw[i + 1] === '\'') {
        current += raw[i + 1]
        i += 1
      } else {
        inQuotes = !inQuotes
      }
      continue
    }
    if (!inQuotes && ch === ',') {
      segments.push(current)
      current = ''
      continue
    }
    if (!inQuotes && ch === '&' && raw[i + 1] === '&') {
      segments.push(current)
      current = ''
      i += 1
      continue
    }
    current += ch
  }
  segments.push(current)
  return segments
}

function stripPrintRangeSheetPrefix(segment: string): string {
  const trimmed = segment.trim()
  const bangIdx = trimmed.lastIndexOf('!')
  return bangIdx >= 0 ? trimmed.slice(bangIdx + 1).trim() : trimmed
}

function resolvePrintAreaBounds(sheet: Sheet): PrintAreaBounds | undefined {
  const raw = (sheet as SheetWithPageSetup).pageSetup?.printArea
  if (typeof raw !== 'string') return undefined
  const trimmedRaw = raw.trim()
  if (!trimmedRaw) return undefined

  let minRow = Number.POSITIVE_INFINITY
  let maxRow = -1
  let minCol = Number.POSITIVE_INFINITY
  let maxCol = -1

  for (const segment of splitPrintRangeSegments(trimmedRaw)) {
    const ref = stripPrintRangeSheetPrefix(segment)
    if (!ref) continue
    if (ref.includes(':') && ref.split(':').some((part) => part.trim().length === 0)) {
      continue
    }
    const parsed = parseCellAddress(ref)
    if (!parsed) continue
    if (
      parsed.r1 < 0
      || parsed.c1 < 0
      || parsed.r2 > EXCEL_MAX_ROW
      || parsed.c2 > EXCEL_MAX_COLUMN
    ) {
      continue
    }
    if (parsed.r1 < minRow) minRow = parsed.r1
    if (parsed.r2 > maxRow) maxRow = parsed.r2
    if (parsed.c1 < minCol) minCol = parsed.c1
    if (parsed.c2 > maxCol) maxCol = parsed.c2
  }

  if (maxRow < 0 || maxCol < 0) return undefined
  return { minRow, maxRow, minCol, maxCol }
}

function resolvePrintTitlesRowRange(sheet: Sheet): PrintTitlesRowRange | undefined {
  const raw = (sheet as SheetWithPageSetup).pageSetup?.printTitlesRow
  if (typeof raw !== 'string') return undefined
  const ref = stripPrintRangeSheetPrefix(raw)
  if (!ref) return undefined
  const match = /^\$?(\d+)\s*:\s*\$?(\d+)$/.exec(ref)
  if (!match) return undefined
  const r1 = Number(match[1])
  const r2 = Number(match[2])
  if (
    !Number.isSafeInteger(r1)
    || !Number.isSafeInteger(r2)
    || r1 < 1
    || r2 < 1
    || r1 - 1 > EXCEL_MAX_ROW
    || r2 - 1 > EXCEL_MAX_ROW
  ) {
    return undefined
  }
  return {
    startRow: Math.min(r1, r2) - 1,
    endRow: Math.max(r1, r2) - 1,
  }
}

function resolveExplicitSheetOrientation(sheet: Sheet): ExcelPrintOrientation | undefined {
  const orientation = (sheet as SheetWithPageSetup).pageSetup?.orientation
  if (orientation === 'portrait' || orientation === 'landscape') {
    return orientation
  }
  return undefined
}

function resolvePrintPageLayout(
  sheet: Sheet,
  totalTableWidthPx: number,
): { pageOrientation: ExcelPrintOrientation; fitScale: number } {
  const explicitOrientation = resolveExplicitSheetOrientation(sheet)
  let pageOrientation: ExcelPrintOrientation
  if (explicitOrientation !== undefined) {
    pageOrientation = explicitOrientation
  } else if (totalTableWidthPx > PORTRAIT_PRINTABLE_WIDTH_PX) {
    pageOrientation = 'landscape'
  } else {
    pageOrientation = 'portrait'
  }

  const printableWidthPx = pageOrientation === 'landscape'
    ? LANDSCAPE_PRINTABLE_WIDTH_PX
    : PORTRAIT_PRINTABLE_WIDTH_PX

  if (totalTableWidthPx <= 0 || totalTableWidthPx <= printableWidthPx) {
    return { pageOrientation, fitScale: 1 }
  }

  const fitScale = Math.max(MIN_PRINT_FIT_SCALE, printableWidthPx / totalTableWidthPx)
  return { pageOrientation, fitScale }
}

/** Build the dynamic `@page` CSS rule required for the printable model, if any. */
export function buildExcelPrintPageRuleCss(
  model: Pick<ExcelPrintModel, 'pageOrientation'>,
): string | null {
  if (model.pageOrientation === 'landscape') {
    return LANDSCAPE_PAGE_RULE_CSS
  }
  return null
}

function extractRichTextRuns(
  cell: Cell | null | undefined,
  cellStyle: ExcelPrintCellStyle,
  fitScale: number,
): ExcelPrintRichTextRun[] | undefined {
  const rawRuns = cell?.ct?.s
  if (!Array.isArray(rawRuns) || rawRuns.length === 0) return undefined

  const runs: ExcelPrintRichTextRun[] = []
  let hasAnyStyle = false

  for (const raw of rawRuns as Array<Record<string, unknown> | null | undefined>) {
    if (!raw || typeof raw !== 'object') continue
    const text = raw.v != null ? String(raw.v) : ''
    if (text.length === 0) continue

    const style: ExcelPrintRichTextRunStyle = {}
    if (isFlagOn(raw.bl)) {
      style.fontWeight = '700'
    } else if (isFlagOff(raw.bl) && cellStyle.fontWeight === '700') {
      style.fontWeight = '400'
    }

    if (isFlagOn(raw.it)) {
      style.fontStyle = 'italic'
    } else if (isFlagOff(raw.it) && cellStyle.fontStyle === 'italic') {
      style.fontStyle = 'normal'
    }

    const decorations: string[] = []
    if (isFlagOn(raw.un)) decorations.push('underline')
    if (isFlagOn(raw.cl)) decorations.push('line-through')
    if (decorations.length > 0) {
      style.textDecoration = decorations.join(' ')
    } else if (cellStyle.textDecoration && (isFlagOff(raw.un) || isFlagOff(raw.cl))) {
      style.textDecoration = 'none'
    }

    const rawFs = typeof raw.fs === 'number' ? raw.fs : Number(raw.fs)
    if (Number.isFinite(rawFs) && rawFs >= 6 && rawFs <= 72) {
      const scaledFs = fitScale < 1 ? roundPrintMetric(rawFs * fitScale) : rawFs
      style.fontSize = `${scaledFs}pt`
    }

    const fontFamily = sanitizeCssFontFamily(raw.ff)
    if (fontFamily) style.fontFamily = fontFamily

    const color = sanitizeCssColor(raw.fc)
    if (color) style.color = color

    if (Object.keys(style).length > 0) hasAnyStyle = true
    runs.push({ text, style })
  }

  return hasAnyStyle && runs.length > 0 ? runs : undefined
}

function richTextRunStyleToInlineCss(style: ExcelPrintRichTextRunStyle): string {
  const parts: string[] = []
  if (style.fontWeight) parts.push(`font-weight:${style.fontWeight}`)
  if (style.fontStyle) parts.push(`font-style:${style.fontStyle}`)
  if (style.textDecoration) parts.push(`text-decoration:${style.textDecoration}`)
  if (style.fontSize) parts.push(`font-size:${style.fontSize}`)
  if (style.fontFamily) parts.push(`font-family:${style.fontFamily}`)
  if (style.color) parts.push(`color:${style.color}`)
  return parts.join(';')
}

function cellDisplayText(cell: Cell | null | undefined): string {
  if (!cell) return ''
  if (cell.m !== undefined && cell.m !== null) {
    const display = String(cell.m)
    if (display.length > 0) return display
  }
  if (Array.isArray(cell.ct?.s) && cell.ct.s.length > 0) {
    const joined = cell.ct.s
      .map((run: { v?: unknown }) => (run?.v != null ? String(run.v) : ''))
      .join('')
    if (joined.length > 0) return joined
  }
  if (cell.v !== undefined && cell.v !== null) {
    return String(cell.v)
  }
  return ''
}

function hasVisibleCellData(cell: Cell | null | undefined): boolean {
  if (!cell) return false
  if (cell.m !== undefined && cell.m !== null && String(cell.m) !== '') return true
  if (cell.v !== undefined && cell.v !== null && String(cell.v) !== '') return true
  if (typeof cell.f === 'string' && cell.f.length > 0) return true
  if (Array.isArray(cell.ct?.s) && cell.ct.s.some((run: { v?: unknown }) => run?.v != null && String(run.v) !== '')) {
    return true
  }
  if (sanitizeCssColor(cell.bg)) return true
  if (cell.mc && (Number(cell.mc.rs) > 1 || Number(cell.mc.cs) > 1)) return true
  return false
}

function buildCellMap(sheet: Sheet): Map<string, Cell> {
  const cells = new Map<string, Cell>()
  if (Array.isArray(sheet.data)) {
    const matrix: CellMatrix = sheet.data
    for (let r = 0; r < matrix.length; r += 1) {
      const row = matrix[r]
      if (!Array.isArray(row)) continue
      for (let c = 0; c < row.length; c += 1) {
        const cell = row[c]
        if (cell) cells.set(`${r}_${c}`, cell)
      }
    }
    return cells
  }
  if (Array.isArray(sheet.celldata)) {
    for (const entry of sheet.celldata) {
      if (!entry || !entry.v) continue
      if (!Number.isInteger(entry.r) || !Number.isInteger(entry.c)) continue
      if (entry.r < 0 || entry.c < 0) continue
      cells.set(`${entry.r}_${entry.c}`, entry.v)
    }
  }
  return cells
}

function collectMerges(sheet: Sheet, cells: Map<string, Cell>): MergeRect[] {
  const seen = new Set<string>()
  const merges: MergeRect[] = []
  const addMerge = (r: number, c: number, rs: number, cs: number) => {
    if (!Number.isInteger(r) || !Number.isInteger(c)) return
    if (!Number.isInteger(rs) || !Number.isInteger(cs)) return
    if (r < 0 || c < 0 || rs < 1 || cs < 1) return
    if (rs === 1 && cs === 1) return
    const key = `${r}_${c}`
    if (seen.has(key)) return
    seen.add(key)
    merges.push({ r, c, rs, cs })
  }

  const configMerges = sheet.config?.merge
  if (configMerges && typeof configMerges === 'object') {
    for (const entry of Object.values(configMerges)) {
      if (!entry) continue
      addMerge(Number(entry.r), Number(entry.c), Number(entry.rs), Number(entry.cs))
    }
  }

  for (const cell of cells.values()) {
    const mc = cell.mc
    if (!mc || mc.rs == null || mc.cs == null) continue
    addMerge(Number(mc.r), Number(mc.c), Number(mc.rs), Number(mc.cs))
  }

  return merges
}

interface PrintBorderBounds {
  sliceRows: number[]
  sliceCols: number[]
  rowPosMap: Map<number, number>
  colPosMap: Map<number, number>
  maxCells: number
}

function sliceSortedRange(
  sorted: number[],
  minVal: number,
  maxVal: number,
): [number, number] {
  const len = sorted.length
  if (len === 0 || maxVal < sorted[0] || minVal > sorted[len - 1]) {
    return [1, 0]
  }
  let lo = 0
  let hi = len - 1
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (sorted[mid] < minVal) lo = mid + 1
    else hi = mid
  }
  const start = lo
  lo = start
  hi = len - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1
    if (sorted[mid] > maxVal) hi = mid - 1
    else lo = mid
  }
  return start <= hi ? [start, hi] : [1, 0]
}

function countHiddenInRange(
  hiddenMap: Record<string, number> | undefined,
  minIdx: number,
  maxIdx: number,
): number {
  if (!hiddenMap) return 0
  let count = 0
  for (const key of Object.keys(hiddenMap)) {
    if (hiddenMap[key] == null) continue
    const idx = toOptionalInt(key)
    if (idx === undefined || String(idx) !== key) continue
    if (idx >= minIdx && idx <= maxIdx) count += 1
  }
  return count
}

function collectVisibleSlice(
  hiddenMap: Record<string, number> | undefined,
  minIdx: number,
  maxIdx: number,
  limit: number,
): number[] {
  const result: number[] = []
  if (limit <= 0 || minIdx > maxIdx) return result
  for (let idx = minIdx; idx <= maxIdx && result.length < limit; idx += 1) {
    if (!isRowOrColHidden(hiddenMap, idx)) result.push(idx)
  }
  return result
}

function collectBorders(
  sheet: Sheet,
  bounds: PrintBorderBounds,
): Map<string, ExcelPrintCellBorders> {
  const borderMap = new Map<string, ExcelPrintCellBorders>()
  const rawList = sheet.config?.borderInfo as RawBorderInfoEntry[] | undefined
  if (!Array.isArray(rawList) || rawList.length === 0) return borderMap

  const { sliceRows, sliceCols, rowPosMap, colPosMap, maxCells } = bounds
  if (sliceRows.length === 0 || sliceCols.length === 0 || maxCells <= 0) {
    return borderMap
  }

  const ensureSides = (r: number, c: number): ExcelPrintCellBorders | undefined => {
    if (!rowPosMap.has(r) || !colPosMap.has(c)) return undefined
    const key = `${r}_${c}`
    let entry = borderMap.get(key)
    if (!entry) {
      if (borderMap.size >= maxCells) return undefined
      entry = {}
      borderMap.set(key, entry)
    }
    return entry
  }

  const clearSide = (r: number, c: number, sideName: keyof ExcelPrintCellBorders) => {
    if (!rowPosMap.has(r) || !colPosMap.has(c)) return
    const key = `${r}_${c}`
    const entry = borderMap.get(key)
    if (!entry || !entry[sideName]) return
    delete entry[sideName]
    if (!entry.top && !entry.right && !entry.bottom && !entry.left) {
      borderMap.delete(key)
    }
  }

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue
    if (item.rangeType === 'cell' && item.value) {
      const r = Number(item.value.row_index)
      const c = Number(item.value.col_index)
      if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || c < 0) continue
      if (!rowPosMap.has(r) || !colPosMap.has(c)) continue
      const key = `${r}_${c}`
      const applySide = (
        rawSide: RawBorderSide | null | undefined,
        prop: keyof ExcelPrintCellBorders,
      ) => {
        const mapped = mapBorderCodeToCss(rawSide)
        if (mapped) {
          const target = ensureSides(r, c)
          if (target) target[prop] = mapped
        } else if (rawSide === null) {
          const existing = borderMap.get(key)
          if (existing) delete existing[prop]
        }
      }
      applySide(item.value.t, 'top')
      applySide(item.value.r, 'right')
      applySide(item.value.b, 'bottom')
      applySide(item.value.l, 'left')

      const updated = borderMap.get(key)
      if (updated && !updated.top && !updated.right && !updated.bottom && !updated.left) {
        borderMap.delete(key)
      }
      continue
    }

    if (item.rangeType === 'range' && Array.isArray(item.range)) {
      const borderType = item.borderType ?? 'border-all'
      if (borderType === 'border-none') {
        for (const sel of item.range) {
          if (!Array.isArray(sel?.row) || !Array.isArray(sel?.column)) continue
          if (sel.row.length < 2 || sel.column.length < 2) continue
          const r1 = Math.max(0, Math.min(sel.row[0], sel.row[1]))
          const r2 = Math.max(sel.row[0], sel.row[1])
          const c1 = Math.max(0, Math.min(sel.column[0], sel.column[1]))
          const c2 = Math.max(sel.column[0], sel.column[1])
          if (!Number.isInteger(r1) || !Number.isInteger(r2) || !Number.isInteger(c1) || !Number.isInteger(c2)) {
            continue
          }
          const [rStart, rEnd] = sliceSortedRange(sliceRows, r1, r2)
          const [cStart, cEnd] = sliceSortedRange(sliceCols, c1, c2)
          for (let ri = rStart; ri <= rEnd; ri += 1) {
            const r = sliceRows[ri]
            for (let ci = cStart; ci <= cEnd; ci += 1) {
              borderMap.delete(`${r}_${sliceCols[ci]}`)
            }
          }
          // Strip touching outer edges from immediate neighbor cells inside the active print window.
          if (cStart <= cEnd) {
            if (r1 > 0 && rowPosMap.has(r1 - 1)) {
              for (let ci = cStart; ci <= cEnd; ci += 1) {
                clearSide(r1 - 1, sliceCols[ci], 'bottom')
              }
            }
            if (rowPosMap.has(r2 + 1)) {
              for (let ci = cStart; ci <= cEnd; ci += 1) {
                clearSide(r2 + 1, sliceCols[ci], 'top')
              }
            }
          }
          if (rStart <= rEnd) {
            if (c1 > 0 && colPosMap.has(c1 - 1)) {
              for (let ri = rStart; ri <= rEnd; ri += 1) {
                clearSide(sliceRows[ri], c1 - 1, 'right')
              }
            }
            if (colPosMap.has(c2 + 1)) {
              for (let ri = rStart; ri <= rEnd; ri += 1) {
                clearSide(sliceRows[ri], c2 + 1, 'left')
              }
            }
          }
        }
        continue
      }

      const side = mapBorderCodeToCss({ style: item.style, color: item.color })
      if (!side) continue

      for (const sel of item.range) {
        if (!Array.isArray(sel?.row) || !Array.isArray(sel?.column)) continue
        if (sel.row.length < 2 || sel.column.length < 2) continue
        const r1 = Math.max(0, Math.min(sel.row[0], sel.row[1]))
        const r2 = Math.max(sel.row[0], sel.row[1])
        const c1 = Math.max(0, Math.min(sel.column[0], sel.column[1]))
        const c2 = Math.max(sel.column[0], sel.column[1])
        if (!Number.isInteger(r1) || !Number.isInteger(r2) || !Number.isInteger(c1) || !Number.isInteger(c2)) {
          continue
        }

        const [rStart, rEnd] = sliceSortedRange(sliceRows, r1, r2)
        const [cStart, cEnd] = sliceSortedRange(sliceCols, c1, c2)
        if (rStart > rEnd || cStart > cEnd) continue

        const applyOuter = () => {
          if (rowPosMap.has(r1)) {
            for (let ci = cStart; ci <= cEnd; ci += 1) {
              const target = ensureSides(r1, sliceCols[ci])
              if (target) target.top = side
            }
          }
          if (rowPosMap.has(r2)) {
            for (let ci = cStart; ci <= cEnd; ci += 1) {
              const target = ensureSides(r2, sliceCols[ci])
              if (target) target.bottom = side
            }
          }
          if (colPosMap.has(c1)) {
            for (let ri = rStart; ri <= rEnd; ri += 1) {
              const target = ensureSides(sliceRows[ri], c1)
              if (target) target.left = side
            }
          }
          if (colPosMap.has(c2)) {
            for (let ri = rStart; ri <= rEnd; ri += 1) {
              const target = ensureSides(sliceRows[ri], c2)
              if (target) target.right = side
            }
          }
        }
        const applyInnerHorizontal = () => {
          for (let ri = rStart; ri <= rEnd; ri += 1) {
            const r = sliceRows[ri]
            const hasTop = r > r1
            const hasBottom = r < r2
            if (!hasTop && !hasBottom) continue
            for (let ci = cStart; ci <= cEnd; ci += 1) {
              const target = ensureSides(r, sliceCols[ci])
              if (!target) continue
              if (hasTop) target.top = side
              if (hasBottom) target.bottom = side
            }
          }
        }
        const applyInnerVertical = () => {
          for (let ri = rStart; ri <= rEnd; ri += 1) {
            const r = sliceRows[ri]
            for (let ci = cStart; ci <= cEnd; ci += 1) {
              const c = sliceCols[ci]
              const hasLeft = c > c1
              const hasRight = c < c2
              if (!hasLeft && !hasRight) continue
              const target = ensureSides(r, c)
              if (!target) continue
              if (hasLeft) target.left = side
              if (hasRight) target.right = side
            }
          }
        }

        switch (borderType) {
          case 'border-all':
            for (let ri = rStart; ri <= rEnd; ri += 1) {
              const r = sliceRows[ri]
              for (let ci = cStart; ci <= cEnd; ci += 1) {
                const target = ensureSides(r, sliceCols[ci])
                if (!target) continue
                target.top = side
                target.bottom = side
                target.left = side
                target.right = side
              }
            }
            break
          case 'border-outside':
            applyOuter()
            break
          case 'border-inside':
            applyInnerHorizontal()
            applyInnerVertical()
            break
          case 'border-horizontal':
            applyInnerHorizontal()
            break
          case 'border-vertical':
            applyInnerVertical()
            break
          case 'border-top':
            if (rowPosMap.has(r1)) {
              for (let ci = cStart; ci <= cEnd; ci += 1) {
                const target = ensureSides(r1, sliceCols[ci])
                if (target) target.top = side
              }
            }
            break
          case 'border-bottom':
            if (rowPosMap.has(r2)) {
              for (let ci = cStart; ci <= cEnd; ci += 1) {
                const target = ensureSides(r2, sliceCols[ci])
                if (target) target.bottom = side
              }
            }
            break
          case 'border-left':
            if (colPosMap.has(c1)) {
              for (let ri = rStart; ri <= rEnd; ri += 1) {
                const target = ensureSides(sliceRows[ri], c1)
                if (target) target.left = side
              }
            }
            break
          case 'border-right':
            if (colPosMap.has(c2)) {
              for (let ri = rStart; ri <= rEnd; ri += 1) {
                const target = ensureSides(sliceRows[ri], c2)
                if (target) target.right = side
              }
            }
            break
          default:
            break
        }
      }
    }
  }

  return borderMap
}

function isRowOrColHidden(hiddenMap: Record<string, number> | undefined, index: number): boolean {
  if (!hiddenMap) return false
  // Fortune Sheet marks hidden rows/columns with `0` (e.g. AutoFilter/manual hide),
  // while XLSX import marks them with `1`. Check key presence / non-null value.
  return hiddenMap[String(index)] != null
}

function collectHiddenRows(sheet: Sheet): Record<string, number> | undefined {
  const merged: Record<string, number> = {}
  const configHidden = sheet.config?.rowhidden
  if (configHidden && typeof configHidden === 'object') {
    for (const [key, flag] of Object.entries(configHidden)) {
      if (flag != null) merged[key] = flag
    }
  }
  const rawFilter = sheet.filter as Record<string, unknown> | undefined
  if (rawFilter && typeof rawFilter === 'object') {
    for (const rawEntry of Object.values(rawFilter)) {
      const entry = rawEntry as {
        optionstate?: unknown
        rowhidden?: Record<string, number> | null
      } | null | undefined
      if (!entry || typeof entry !== 'object' || entry.optionstate === false) continue
      if (entry.rowhidden && typeof entry.rowhidden === 'object') {
        for (const [key, flag] of Object.entries(entry.rowhidden)) {
          if (flag != null) merged[key] = flag
        }
      }
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}

function resolveFrozenLastRow(sheet: Sheet): number | undefined {
  const frozen = sheet.frozen
  if (!frozen?.type) return undefined
  if (
    frozen.type !== 'row'
    && frozen.type !== 'rangeRow'
    && frozen.type !== 'both'
    && frozen.type !== 'rangeBoth'
  ) {
    return undefined
  }
  const focus = toOptionalInt(frozen.range?.row_focus) ?? 0
  return focus >= 0 ? focus : undefined
}

interface SheetAxisGeometry {
  start: (index: number) => number
  size: (index: number) => number
  locate: (pixel: number) => { index: number; fraction: number }
}

function createSheetAxisGeometry(
  lengths: Record<string, number> | undefined,
  defaultPx: number,
  maxCount: number,
  hidden?: Record<string, number>,
): SheetAxisGeometry {
  const hiddenIndices = new Set<number>()
  for (const [key, flag] of Object.entries(hidden ?? {})) {
    if (flag == null || key.trim().length === 0) continue
    const index = Number(key)
    if (Number.isInteger(index) && index >= 0 && index < maxCount) {
      hiddenIndices.add(index)
    }
  }

  const sizeOverrides = new Map<number, number>()
  for (const [key, rawSize] of Object.entries(lengths ?? {})) {
    if (key.trim().length === 0) continue
    const index = Number(key)
    const size = Number(rawSize)
    if (
      Number.isInteger(index)
      && index >= 0
      && index < maxCount
      && Number.isFinite(size)
      && size > 0
      && size !== defaultPx
      && !hiddenIndices.has(index)
    ) {
      sizeOverrides.set(index, size)
    }
  }
  for (const index of hiddenIndices) {
    sizeOverrides.set(index, 0)
  }

  let delta = 0
  const prefix = Array.from(sizeOverrides.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([index, size]) => {
      delta += size - defaultPx
      return { index, delta }
    })

  const size = (index: number): number => sizeOverrides.get(index) ?? defaultPx

  const start = (index: number): number => {
    const clamped = Math.max(0, Math.min(maxCount, index))
    let lo = 0
    let hi = prefix.length
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (prefix[mid].index < clamped) lo = mid + 1
      else hi = mid
    }
    return clamped * defaultPx + (lo > 0 ? prefix[lo - 1].delta : 0)
  }

  const locate = (pixel: number): { index: number; fraction: number } => {
    const clampedPixel = Math.max(0, pixel)
    let lo = 0
    let hi = maxCount
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (start(mid) <= clampedPixel) lo = mid
      else hi = mid
    }
    while (lo + 1 < maxCount && start(lo) === start(lo + 1)) {
      lo += 1
    }
    const cellSize = size(lo)
    const offset = clampedPixel - start(lo)
    return {
      index: lo,
      fraction: cellSize > 0 ? Math.max(0, Math.min(1, offset / cellSize)) : 0,
    }
  }

  return { start, size, locate }
}

interface ValidatedRawPrintImage {
  id: string
  src: string
  left: number
  top: number
  width: number
  height: number
  startCol: number
  endCol: number
  startRow: number
  endRow: number
}

function collectValidatedSheetImages(
  sheet: Sheet,
  xAxis: SheetAxisGeometry,
  yAxis: SheetAxisGeometry,
): ValidatedRawPrintImage[] {
  if (!Array.isArray(sheet.images) || sheet.images.length === 0) return []
  const validated: ValidatedRawPrintImage[] = []
  for (let i = 0; i < sheet.images.length && validated.length < MAX_PRINT_IMAGES; i += 1) {
    const raw = sheet.images[i]
    if (!raw || typeof raw !== 'object') continue
    const src = sanitizeRasterImageDataUri(raw.src)
    if (!src) continue
    const left = Number(raw.left)
    const top = Number(raw.top)
    const width = Number(raw.width)
    const height = Number(raw.height)
    if (
      !Number.isFinite(left)
      || !Number.isFinite(top)
      || !Number.isFinite(width)
      || !Number.isFinite(height)
      || left < 0
      || top < 0
      || width <= 0
      || height <= 0
    ) {
      continue
    }
    const startCol = xAxis.locate(left).index
    const endCol = xAxis.locate(Math.max(left, left + width - 0.01)).index
    const startRow = yAxis.locate(top).index
    const endRow = yAxis.locate(Math.max(top, top + height - 0.01)).index
    validated.push({
      id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `img_${i}`,
      src,
      left,
      top,
      width,
      height,
      startCol,
      endCol,
      startRow,
      endRow,
    })
  }
  return validated
}

function mapSheetCoordToPrintPx(
  sheetCoordPx: number,
  axis: SheetAxisGeometry,
  sliceIndices: number[],
  printStarts: number[],
  printSizes: number[],
  totalPrintSize: number,
): number {
  if (sliceIndices.length === 0 || totalPrintSize <= 0) return 0
  const { index, fraction } = axis.locate(sheetCoordPx)
  if (index < sliceIndices[0]) return 0
  if (index > sliceIndices[sliceIndices.length - 1]) return totalPrintSize

  // Binary search sliceIndices (strictly ascending) for first entry >= index.
  let lo = 0
  let hi = sliceIndices.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (sliceIndices[mid] < index) lo = mid + 1
    else hi = mid
  }
  if (lo >= sliceIndices.length) return totalPrintSize
  if (sliceIndices[lo] === index) {
    return printStarts[lo] + fraction * printSizes[lo]
  }
  // Hidden row/column between visible entries collapses to the boundary before sliceIndices[lo].
  return printStarts[lo]
}

function resolveCellStyle(
  cell: Cell | undefined,
  borders: ExcelPrintCellBorders | undefined,
  fitScale: number,
): ExcelPrintCellStyle {
  const style: ExcelPrintCellStyle = {}
  if (cell) {
    if (isFlagOn(cell.bl)) style.fontWeight = '700'
    if (isFlagOn(cell.it)) style.fontStyle = 'italic'

    const decorations: string[] = []
    if (isFlagOn(cell.un)) decorations.push('underline')
    if (isFlagOn(cell.cl)) decorations.push('line-through')
    if (decorations.length > 0) style.textDecoration = decorations.join(' ')

    const rawFs = typeof cell.fs === 'number' ? cell.fs : Number(cell.fs)
    if (Number.isFinite(rawFs) && rawFs >= 6 && rawFs <= 72) {
      const scaledFs = fitScale < 1 ? roundPrintMetric(rawFs * fitScale) : rawFs
      style.fontSize = `${scaledFs}pt`
    }

    const fontFamily = sanitizeCssFontFamily(cell.ff)
    if (fontFamily) style.fontFamily = fontFamily

    const color = sanitizeCssColor(cell.fc)
    if (color) style.color = color

    const bg = sanitizeCssColor(cell.bg)
    if (bg) style.backgroundColor = bg

    const ht = toOptionalInt(cell.ht)
    if (ht === 0) style.textAlign = 'center'
    else if (ht === 1) style.textAlign = 'left'
    else if (ht === 2) style.textAlign = 'right'

    const vt = toOptionalInt(cell.vt)
    if (vt === 0) style.verticalAlign = 'middle'
    else if (vt === 1) style.verticalAlign = 'top'
    else if (vt === 2) style.verticalAlign = 'bottom'

    const tb = toOptionalInt(cell.tb)
    if (tb === 2) style.whiteSpace = 'pre-wrap'
  }

  if (borders && (borders.top || borders.right || borders.bottom || borders.left)) {
    style.borders = borders
  }

  return style
}

function cellStyleToInlineCss(style: ExcelPrintCellStyle): string {
  const parts: string[] = []
  if (style.fontWeight) parts.push(`font-weight:${style.fontWeight}`)
  if (style.fontStyle) parts.push(`font-style:${style.fontStyle}`)
  if (style.textDecoration) parts.push(`text-decoration:${style.textDecoration}`)
  if (style.fontSize) parts.push(`font-size:${style.fontSize}`)
  if (style.fontFamily) parts.push(`font-family:${style.fontFamily}`)
  if (style.color) parts.push(`color:${style.color}`)
  if (style.backgroundColor) parts.push(`background-color:${style.backgroundColor}`)
  if (style.textAlign) parts.push(`text-align:${style.textAlign}`)
  if (style.verticalAlign) parts.push(`vertical-align:${style.verticalAlign}`)
  if (style.whiteSpace) parts.push(`white-space:${style.whiteSpace}`)
  if (style.borders?.top) parts.push(`border-top:${formatBorderCss(style.borders.top)}`)
  if (style.borders?.right) parts.push(`border-right:${formatBorderCss(style.borders.right)}`)
  if (style.borders?.bottom) parts.push(`border-bottom:${formatBorderCss(style.borders.bottom)}`)
  if (style.borders?.left) parts.push(`border-left:${formatBorderCss(style.borders.left)}`)
  return parts.join(';')
}

/**
 * Convert a Fortune Sheet into a normalized printable table model covering the
 * active used range, respecting hidden rows/columns, merged cell spans, styles,
 * borders, and the maximum cell safety cap.
 */
export function buildExcelPrintModel(
  sheet: Sheet,
  options: ExcelPrintOptions = {},
): ExcelPrintModel {
  const maxCells = Math.max(1, Math.floor(options.maxCells ?? DEFAULT_MAX_PRINT_CELLS))
  const showGridLines = options.showGridLines ?? (sheet.showGridLines !== 0 && sheet.showGridLines !== false)
  const sheetName = typeof sheet.name === 'string' ? sheet.name.trim() : ''
  const includeSheetTitle = options.includeSheetTitle ?? sheetName.length > 0

  const cells = buildCellMap(sheet)
  const merges = collectMerges(sheet, cells)
  const rowHidden = collectHiddenRows(sheet)
  const colHidden = sheet.config?.colhidden
  const defaultColWidthPx = typeof sheet.defaultColWidth === 'number'
    && Number.isFinite(sheet.defaultColWidth)
    && sheet.defaultColWidth > 0
    ? sheet.defaultColWidth
    : DEFAULT_PRINT_COL_WIDTH_PX
  const defaultRowHeightPx = typeof sheet.defaultRowHeight === 'number'
    && Number.isFinite(sheet.defaultRowHeight)
    && sheet.defaultRowHeight > 0
    ? sheet.defaultRowHeight
    : DEFAULT_PRINT_ROW_HEIGHT_PX
  const xAxis = createSheetAxisGeometry(
    sheet.config?.columnlen,
    defaultColWidthPx,
    MAX_SHEET_IMAGE_COLS,
    colHidden,
  )
  const yAxis = createSheetAxisGeometry(
    sheet.config?.rowlen,
    defaultRowHeightPx,
    MAX_SHEET_IMAGE_ROWS,
    rowHidden,
  )
  const validImages = collectValidatedSheetImages(sheet, xAxis, yAxis)

  const printAreaBounds = resolvePrintAreaBounds(sheet)
  const printTitlesRowRange = resolvePrintTitlesRowRange(sheet)

  let minRow = Number.POSITIVE_INFINITY
  let maxRow = -1
  let minCol = Number.POSITIVE_INFINITY
  let maxCol = -1

  if (printAreaBounds) {
    minRow = printAreaBounds.minRow
    maxRow = printAreaBounds.maxRow
    minCol = printAreaBounds.minCol
    maxCol = printAreaBounds.maxCol
  } else {
    const includePoint = (r: number, c: number) => {
      if (r < minRow) minRow = r
      if (r > maxRow) maxRow = r
      if (c < minCol) minCol = c
      if (c > maxCol) maxCol = c
    }

    for (const [key, cell] of cells.entries()) {
      if (!hasVisibleCellData(cell)) continue
      const sep = key.indexOf('_')
      const r = Number(key.slice(0, sep))
      const c = Number(key.slice(sep + 1))
      includePoint(r, c)
    }

    for (const merge of merges) {
      includePoint(merge.r, merge.c)
      includePoint(merge.r + merge.rs - 1, merge.c + merge.cs - 1)
    }

    // Include explicit per-cell borders in the initial used range without expanding range borders.
    const rawBorderList = sheet.config?.borderInfo as RawBorderInfoEntry[] | undefined
    if (Array.isArray(rawBorderList)) {
      for (const item of rawBorderList) {
        if (!item || typeof item !== 'object') continue
        if (item.rangeType === 'cell' && item.value) {
          const r = Number(item.value.row_index)
          const c = Number(item.value.col_index)
          if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || c < 0) continue
          if (
            mapBorderCodeToCss(item.value.t)
            || mapBorderCodeToCss(item.value.r)
            || mapBorderCodeToCss(item.value.b)
            || mapBorderCodeToCss(item.value.l)
          ) {
            includePoint(r, c)
          }
        }
      }

      // For border-only sheets (no populated cells, merges, or explicit cell borders),
      // derive the bounding box from non-clearing range corners in O(1) per range.
      if (maxRow < 0 || maxCol < 0) {
        for (const item of rawBorderList) {
          if (!item || typeof item !== 'object') continue
          if (item.rangeType !== 'range' || !Array.isArray(item.range)) continue
          if ((item.borderType ?? 'border-all') === 'border-none') continue
          if (!mapBorderCodeToCss({ style: item.style, color: item.color })) continue
          for (const sel of item.range) {
            if (!Array.isArray(sel?.row) || !Array.isArray(sel?.column)) continue
            if (sel.row.length < 2 || sel.column.length < 2) continue
            const r1 = Math.max(0, Math.min(sel.row[0], sel.row[1]))
            const r2 = Math.max(sel.row[0], sel.row[1])
            const c1 = Math.max(0, Math.min(sel.column[0], sel.column[1]))
            const c2 = Math.max(sel.column[0], sel.column[1])
            if (!Number.isInteger(r1) || !Number.isInteger(r2) || !Number.isInteger(c1) || !Number.isInteger(c2)) {
              continue
            }
            includePoint(r1, c1)
            includePoint(r2, c2)
          }
        }
      }
    }

    // Expand used range to cover anchored floating images only if doing so stays
    // within maxCells so an out-of-bounds image never truncates real cell data.
    for (const img of validImages) {
      const nextMinRow = Math.min(minRow, img.startRow)
      const nextMaxRow = Math.max(maxRow, img.endRow)
      const nextMinCol = Math.min(minCol, img.startCol)
      const nextMaxCol = Math.max(maxCol, img.endCol)
      const spanRows = nextMaxRow - nextMinRow + 1
      const spanCols = nextMaxCol - nextMinCol + 1
      if (spanRows > 0 && spanCols > 0 && spanRows * spanCols <= maxCells) {
        minRow = nextMinRow
        maxRow = nextMaxRow
        minCol = nextMinCol
        maxCol = nextMaxCol
      }
    }
  }

  if (maxRow < 0 || maxCol < 0) {
    const emptyLayout = resolvePrintPageLayout(sheet, 0)
    return {
      sheetName,
      showGridLines,
      includeSheetTitle,
      pageOrientation: emptyLayout.pageOrientation,
      totalTableWidthPx: 0,
      scaledTableWidthPx: 0,
      fitScale: 1,
      columnWidthsPx: [],
      rows: [],
      frozenHeaderRowCount: 0,
      images: [],
      totalVisibleRows: 0,
      totalVisibleCols: 0,
      renderedRows: 0,
      renderedCols: 0,
      totalCells: 0,
      renderedCells: 0,
      truncated: false,
      maxCells,
    }
  }

  const bodyVisibleRows = Math.max(0, (maxRow - minRow + 1) - countHiddenInRange(rowHidden, minRow, maxRow))
  const totalVisibleCols = Math.max(0, (maxCol - minCol + 1) - countHiddenInRange(colHidden, minCol, maxCol))

  if (bodyVisibleRows === 0 || totalVisibleCols === 0) {
    const emptyLayout = resolvePrintPageLayout(sheet, 0)
    return {
      sheetName,
      showGridLines,
      includeSheetTitle,
      pageOrientation: emptyLayout.pageOrientation,
      totalTableWidthPx: 0,
      scaledTableWidthPx: 0,
      fitScale: 1,
      columnWidthsPx: [],
      rows: [],
      frozenHeaderRowCount: 0,
      images: [],
      totalVisibleRows: bodyVisibleRows,
      totalVisibleCols,
      renderedRows: 0,
      renderedCols: 0,
      totalCells: 0,
      renderedCells: 0,
      truncated: false,
      maxCells,
    }
  }

  const leadingTitleStart = printTitlesRowRange ? printTitlesRowRange.startRow : 1
  const leadingTitleEnd = printTitlesRowRange ? Math.min(printTitlesRowRange.endRow, minRow - 1) : 0
  const leadingVisibleTitleRows = leadingTitleStart <= leadingTitleEnd
    ? Math.max(
        0,
        (leadingTitleEnd - leadingTitleStart + 1)
          - countHiddenInRange(rowHidden, leadingTitleStart, leadingTitleEnd),
      )
    : 0

  const totalVisibleRows = leadingVisibleTitleRows + bodyVisibleRows
  const totalCells = totalVisibleRows * totalVisibleCols

  let renderedCols = totalVisibleCols
  let renderedRows = totalVisibleRows
  let truncated = false

  if (totalCells > maxCells) {
    truncated = true
    if (renderedCols > maxCells) {
      renderedCols = maxCells
      renderedRows = 1
    } else {
      renderedRows = Math.max(1, Math.floor(maxCells / renderedCols))
    }
  }

  const leadingTitleSlice = leadingVisibleTitleRows > 0
    ? collectVisibleSlice(rowHidden, leadingTitleStart, leadingTitleEnd, renderedRows)
    : []
  const bodySlice = collectVisibleSlice(
    rowHidden,
    minRow,
    maxRow,
    Math.max(0, renderedRows - leadingTitleSlice.length),
  )
  const sliceRows = leadingTitleSlice.length > 0
    ? [...leadingTitleSlice, ...bodySlice]
    : bodySlice
  const sliceCols = collectVisibleSlice(colHidden, minCol, maxCol, renderedCols)

  const rowPosMap = new Map<number, number>()
  sliceRows.forEach((r, idx) => rowPosMap.set(r, idx))
  const colPosMap = new Map<number, number>()
  sliceCols.forEach((c, idx) => colPosMap.set(c, idx))

  const borders = collectBorders(sheet, {
    sliceRows,
    sliceCols,
    rowPosMap,
    colPosMap,
    maxCells,
  })

  // Resolve merges onto visible row/col positions so hidden rows/cols inside a
  // merge shrink its span accurately and never break HTML table geometry.
  const anchorByPos = new Map<string, {
    sourceR: number
    sourceC: number
    rowSpan: number
    colSpan: number
    visibleRows: number[]
    visibleCols: number[]
  }>()
  const coveredPos = new Set<string>()

  for (const merge of merges) {
    const endR = merge.r + merge.rs - 1
    const endC = merge.c + merge.cs - 1
    const mergedRowPositions: number[] = []
    const mergedSheetRows: number[] = []
    for (let r = merge.r; r <= endR; r += 1) {
      const pos = rowPosMap.get(r)
      if (pos !== undefined) {
        mergedRowPositions.push(pos)
        mergedSheetRows.push(r)
      }
    }
    const mergedColPositions: number[] = []
    const mergedSheetCols: number[] = []
    for (let c = merge.c; c <= endC; c += 1) {
      const pos = colPosMap.get(c)
      if (pos !== undefined) {
        mergedColPositions.push(pos)
        mergedSheetCols.push(c)
      }
    }
    if (mergedRowPositions.length === 0 || mergedColPositions.length === 0) continue

    const firstRowPos = mergedRowPositions[0]
    const firstColPos = mergedColPositions[0]
    const rowSpan = mergedRowPositions.length
    const colSpan = mergedColPositions.length
    const anchorKey = `${firstRowPos}_${firstColPos}`
    if (coveredPos.has(anchorKey) || anchorByPos.has(anchorKey)) continue

    anchorByPos.set(anchorKey, {
      sourceR: merge.r,
      sourceC: merge.c,
      rowSpan,
      colSpan,
      visibleRows: mergedSheetRows,
      visibleCols: mergedSheetCols,
    })

    for (const rPos of mergedRowPositions) {
      for (const cPos of mergedColPositions) {
        const posKey = `${rPos}_${cPos}`
        if (posKey !== anchorKey) coveredPos.add(posKey)
      }
    }
  }

  const resolveMergedBorders = (
    visibleMergeRows: number[],
    visibleMergeCols: number[],
  ): ExcelPrintCellBorders | undefined => {
    const firstR = visibleMergeRows[0]
    const lastR = visibleMergeRows[visibleMergeRows.length - 1]
    const firstC = visibleMergeCols[0]
    const lastC = visibleMergeCols[visibleMergeCols.length - 1]
    const merged: ExcelPrintCellBorders = {}

    for (const c of visibleMergeCols) {
      const top = borders.get(`${firstR}_${c}`)?.top
      if (top) {
        merged.top = top
        break
      }
    }
    for (const c of visibleMergeCols) {
      const bottom = borders.get(`${lastR}_${c}`)?.bottom
      if (bottom) {
        merged.bottom = bottom
        break
      }
    }
    for (const r of visibleMergeRows) {
      const left = borders.get(`${r}_${firstC}`)?.left
      if (left) {
        merged.left = left
        break
      }
    }
    for (const r of visibleMergeRows) {
      const right = borders.get(`${r}_${lastC}`)?.right
      if (right) {
        merged.right = right
        break
      }
    }

    return (merged.top || merged.right || merged.bottom || merged.left) ? merged : undefined
  }

  const columnlen = sheet.config?.columnlen
  const rawColumnWidthsPx = sliceCols.map((colIndex) => {
    const raw = columnlen ? Number(columnlen[String(colIndex)]) : Number.NaN
    if (!Number.isFinite(raw) || raw <= 0) {
      return undefined
    }
    return Math.round(Math.max(MIN_COL_WIDTH_PX, Math.min(MAX_COL_WIDTH_PX, raw)))
  })

  const totalTableWidthPx = rawColumnWidthsPx.reduce<number>(
    (sum, widthPx) => sum + (widthPx ?? defaultColWidthPx),
    0,
  )
  const { pageOrientation, fitScale } = resolvePrintPageLayout(sheet, totalTableWidthPx)
  const requireExplicitColumns = fitScale < 1 || validImages.length > 0
  const columnWidthsPx = rawColumnWidthsPx.map((widthPx) => {
    if (fitScale < 1) {
      return roundPrintMetric((widthPx ?? defaultColWidthPx) * fitScale)
    }
    if (requireExplicitColumns) {
      return widthPx ?? defaultColWidthPx
    }
    return widthPx
  })

  const scaledDefaultColWidthPx = fitScale < 1
    ? roundPrintMetric(defaultColWidthPx * fitScale)
    : defaultColWidthPx
  const scaledDefaultRowHeightPx = fitScale < 1
    ? roundPrintMetric(defaultRowHeightPx * fitScale)
    : defaultRowHeightPx
  const scaledTableWidthPx = roundPrintMetric(
    columnWidthsPx.reduce<number>(
      (sum, widthPx) => sum + (widthPx ?? scaledDefaultColWidthPx),
      0,
    ),
  )

  const rowlen = sheet.config?.rowlen
  const rows: ExcelPrintRowModel[] = []

  for (let rPos = 0; rPos < sliceRows.length; rPos += 1) {
    const sheetRow = sliceRows[rPos]
    const rawHeight = rowlen ? Number(rowlen[String(sheetRow)]) : Number.NaN
    const baseHeightPx = Number.isFinite(rawHeight) && rawHeight > 0
      ? Math.round(Math.max(MIN_ROW_HEIGHT_PX, Math.min(MAX_ROW_HEIGHT_PX, rawHeight)))
      : undefined
    const heightPx = fitScale < 1
      ? roundPrintMetric((baseHeightPx ?? defaultRowHeightPx) * fitScale)
      : baseHeightPx
    const rowCells: ExcelPrintCellModel[] = []

    for (let cPos = 0; cPos < sliceCols.length; cPos += 1) {
      const posKey = `${rPos}_${cPos}`
      if (coveredPos.has(posKey)) continue

      const sheetCol = sliceCols[cPos]
      const mergeAnchor = anchorByPos.get(posKey)
      const dataRow = mergeAnchor ? mergeAnchor.sourceR : sheetRow
      const dataCol = mergeAnchor ? mergeAnchor.sourceC : sheetCol
      const cell = cells.get(`${dataRow}_${dataCol}`)
      const cellBorders = mergeAnchor
        ? resolveMergedBorders(mergeAnchor.visibleRows, mergeAnchor.visibleCols)
        : borders.get(`${dataRow}_${dataCol}`)
      const cellStyle = resolveCellStyle(cell, cellBorders, fitScale)
      const richTextRuns = extractRichTextRuns(cell, cellStyle, fitScale)

      rowCells.push({
        row: dataRow,
        col: dataCol,
        text: cellDisplayText(cell),
        ...(richTextRuns ? { richTextRuns } : {}),
        rowSpan: mergeAnchor?.rowSpan ?? 1,
        colSpan: mergeAnchor?.colSpan ?? 1,
        style: cellStyle,
      })
    }

    rows.push({
      rowIndex: sheetRow,
      heightPx,
      cells: rowCells,
    })
  }

  const effectivePrintTitleLastRow = printTitlesRowRange
    && rows.some(
      (row) => row.rowIndex >= printTitlesRowRange.startRow && row.rowIndex <= printTitlesRowRange.endRow,
    )
    ? printTitlesRowRange.endRow
    : undefined
  const headerLastRow = printTitlesRowRange
    ? effectivePrintTitleLastRow
    : resolveFrozenLastRow(sheet)
  let frozenHeaderRowCount = 0
  if (headerLastRow !== undefined) {
    while (
      frozenHeaderRowCount < rows.length
      && rows[frozenHeaderRowCount].rowIndex <= headerLastRow
    ) {
      frozenHeaderRowCount += 1
    }
    // HTML table rowSpan cannot legally span across <thead> into <tbody>.
    for (let rPos = 0; rPos < frozenHeaderRowCount; rPos += 1) {
      for (const cell of rows[rPos].cells) {
        if (rPos + cell.rowSpan > frozenHeaderRowCount) {
          frozenHeaderRowCount = 0
          break
        }
      }
      if (frozenHeaderRowCount === 0) break
    }
  }

  const images: ExcelPrintImageModel[] = []
  if (validImages.length > 0 && sliceRows.length > 0 && sliceCols.length > 0) {
    const printColSizes: number[] = []
    const printColStarts: number[] = []
    let totalPrintWidth = 0
    for (let cPos = 0; cPos < sliceCols.length; cPos += 1) {
      printColStarts.push(totalPrintWidth)
      const w = columnWidthsPx[cPos] ?? scaledDefaultColWidthPx
      printColSizes.push(w)
      totalPrintWidth += w
    }

    const printRowSizes: number[] = []
    const printRowStarts: number[] = []
    let totalPrintHeight = 0
    for (let rPos = 0; rPos < rows.length; rPos += 1) {
      printRowStarts.push(totalPrintHeight)
      const h = rows[rPos].heightPx ?? scaledDefaultRowHeightPx
      printRowSizes.push(h)
      totalPrintHeight += h
    }

    for (const img of validImages) {
      const rawLeft = mapSheetCoordToPrintPx(
        img.left,
        xAxis,
        sliceCols,
        printColStarts,
        printColSizes,
        totalPrintWidth,
      )
      const rawRight = mapSheetCoordToPrintPx(
        img.left + img.width,
        xAxis,
        sliceCols,
        printColStarts,
        printColSizes,
        totalPrintWidth,
      )
      const rawTop = mapSheetCoordToPrintPx(
        img.top,
        yAxis,
        sliceRows,
        printRowStarts,
        printRowSizes,
        totalPrintHeight,
      )
      const rawBottom = mapSheetCoordToPrintPx(
        img.top + img.height,
        yAxis,
        sliceRows,
        printRowStarts,
        printRowSizes,
        totalPrintHeight,
      )

      const clampedLeft = Math.max(0, Math.min(totalPrintWidth, rawLeft))
      const clampedRight = Math.max(0, Math.min(totalPrintWidth, rawRight))
      const clampedTop = Math.max(0, Math.min(totalPrintHeight, rawTop))
      const clampedBottom = Math.max(0, Math.min(totalPrintHeight, rawBottom))
      const widthPx = fitScale < 1
        ? roundPrintMetric(clampedRight - clampedLeft)
        : Math.round(clampedRight - clampedLeft)
      const heightPx = fitScale < 1
        ? roundPrintMetric(clampedBottom - clampedTop)
        : Math.round(clampedBottom - clampedTop)
      if (widthPx < 1 || heightPx < 1) {
        continue
      }

      const leftPx = fitScale < 1 ? roundPrintMetric(clampedLeft) : Math.round(clampedLeft)
      const topPx = fitScale < 1 ? roundPrintMetric(clampedTop) : Math.round(clampedTop)

      images.push({
        id: img.id,
        src: img.src,
        leftPx,
        topPx,
        widthPx,
        heightPx,
      })
    }
  }

  return {
    sheetName,
    showGridLines,
    includeSheetTitle,
    pageOrientation,
    totalTableWidthPx,
    scaledTableWidthPx,
    fitScale,
    columnWidthsPx,
    rows,
    frozenHeaderRowCount,
    images,
    totalVisibleRows,
    totalVisibleCols,
    renderedRows,
    renderedCols,
    totalCells,
    renderedCells: renderedRows * renderedCols,
    truncated,
    maxCells,
  }
}

function formatTruncationNotice(model: ExcelPrintModel): string {
  return `Sheet truncated for printing: showing ${model.renderedRows} of ${model.totalVisibleRows} rows and ${model.renderedCols} of ${model.totalVisibleCols} columns (${model.renderedCells}/${model.totalCells} cells, limit ${model.maxCells}).`
}

function appendPrintRowsHtml(parts: string[], rows: ExcelPrintRowModel[]): void {
  for (const row of rows) {
    const trStyle = row.heightPx !== undefined ? ` style="height:${row.heightPx}px"` : ''
    parts.push(`<tr${trStyle}>`)
    for (const cell of row.cells) {
      const attrs: string[] = []
      if (cell.rowSpan > 1) attrs.push(`rowspan="${cell.rowSpan}"`)
      if (cell.colSpan > 1) attrs.push(`colspan="${cell.colSpan}"`)
      const inlineCss = cellStyleToInlineCss(cell.style)
      if (inlineCss) attrs.push(`style="${escapeHtml(inlineCss)}"`)
      const attrSuffix = attrs.length > 0 ? ` ${attrs.join(' ')}` : ''
      if (cell.richTextRuns && cell.richTextRuns.length > 0) {
        parts.push(`<td${attrSuffix}>`)
        for (const run of cell.richTextRuns) {
          const runCss = richTextRunStyleToInlineCss(run.style)
          if (runCss) {
            parts.push(`<span style="${escapeHtml(runCss)}">${escapeHtml(run.text)}</span>`)
          } else {
            parts.push(`<span>${escapeHtml(run.text)}</span>`)
          }
        }
        parts.push('</td>')
      } else {
        parts.push(`<td${attrSuffix}>${escapeHtml(cell.text)}</td>`)
      }
    }
    parts.push('</tr>')
  }
}

function appendPrintRowsDom(
  section: HTMLTableSectionElement,
  rows: ExcelPrintRowModel[],
  doc: Document,
): void {
  for (const row of rows) {
    const tr = doc.createElement('tr')
    if (row.heightPx !== undefined) tr.style.height = `${row.heightPx}px`

    for (const cell of row.cells) {
      const td = doc.createElement('td')
      if (cell.rowSpan > 1) td.rowSpan = cell.rowSpan
      if (cell.colSpan > 1) td.colSpan = cell.colSpan

      const st = cell.style
      if (st.fontWeight) td.style.fontWeight = st.fontWeight
      if (st.fontStyle) td.style.fontStyle = st.fontStyle
      if (st.textDecoration) td.style.textDecoration = st.textDecoration
      if (st.fontSize) td.style.fontSize = st.fontSize
      if (st.fontFamily) td.style.fontFamily = st.fontFamily
      if (st.color) td.style.color = st.color
      if (st.backgroundColor) td.style.backgroundColor = st.backgroundColor
      if (st.textAlign) td.style.textAlign = st.textAlign
      if (st.verticalAlign) td.style.verticalAlign = st.verticalAlign
      if (st.whiteSpace) td.style.whiteSpace = st.whiteSpace
      if (st.borders?.top) td.style.borderTop = formatBorderCss(st.borders.top)
      if (st.borders?.right) td.style.borderRight = formatBorderCss(st.borders.right)
      if (st.borders?.bottom) td.style.borderBottom = formatBorderCss(st.borders.bottom)
      if (st.borders?.left) td.style.borderLeft = formatBorderCss(st.borders.left)

      if (cell.richTextRuns && cell.richTextRuns.length > 0) {
        for (const run of cell.richTextRuns) {
          const span = doc.createElement('span')
          if (run.style.fontWeight) span.style.fontWeight = run.style.fontWeight
          if (run.style.fontStyle) span.style.fontStyle = run.style.fontStyle
          if (run.style.textDecoration) span.style.textDecoration = run.style.textDecoration
          if (run.style.fontSize) span.style.fontSize = run.style.fontSize
          if (run.style.fontFamily) span.style.fontFamily = run.style.fontFamily
          if (run.style.color) span.style.color = run.style.color
          span.textContent = run.text
          td.appendChild(span)
        }
      } else {
        td.textContent = cell.text
      }
      tr.appendChild(td)
    }

    section.appendChild(tr)
  }
}

/**
 * Generate an XSS-safe HTML representation of `.excel-print-document` for a sheet.
 * Every cell value, title, and attribute is escaped via `escapeHtml`.
 */
export function buildExcelPrintHtml(
  sheet: Sheet,
  options: ExcelPrintOptions = {},
): ExcelPrintHtmlResult {
  const model = buildExcelPrintModel(sheet, options)
  const parts: string[] = []
  parts.push('<div class="excel-print-document" data-excel-print-container="true" aria-hidden="true">')

  if (model.includeSheetTitle && model.sheetName) {
    parts.push(`<div class="excel-print-title">${escapeHtml(model.sheetName)}</div>`)
  }

  parts.push('<div class="excel-print-sheet-stage">')

  const tableClasses = model.showGridLines
    ? 'excel-print-table excel-print-gridlines'
    : 'excel-print-table'
  const tableStyleParts: string[] = []
  if (model.scaledTableWidthPx > 0 && (model.fitScale < 1 || model.images.length > 0)) {
    tableStyleParts.push(`width:${model.scaledTableWidthPx}px`)
    tableStyleParts.push('table-layout:fixed')
  }
  if (model.fitScale < 1) {
    const scaledBaseFontPt = roundPrintMetric(BASE_PRINT_FONT_SIZE_PT * model.fitScale)
    tableStyleParts.push(`font-size:${scaledBaseFontPt}pt`)
    tableStyleParts.push(`--excel-print-scale:${roundPrintMetric(model.fitScale)}`)
  }
  const tableStyleAttr = tableStyleParts.length > 0
    ? ` style="${tableStyleParts.join(';')}"`
    : ''
  parts.push(`<table class="${tableClasses}"${tableStyleAttr}>`)

  if (model.columnWidthsPx.some((w) => w !== undefined)) {
    parts.push('<colgroup>')
    for (const widthPx of model.columnWidthsPx) {
      if (widthPx !== undefined) {
        parts.push(`<col style="width:${widthPx}px">`)
      } else {
        parts.push('<col>')
      }
    }
    parts.push('</colgroup>')
  }

  if (model.frozenHeaderRowCount > 0) {
    parts.push('<thead>')
    appendPrintRowsHtml(parts, model.rows.slice(0, model.frozenHeaderRowCount))
    parts.push('</thead>')
    const bodyRows = model.rows.slice(model.frozenHeaderRowCount)
    if (bodyRows.length > 0) {
      parts.push('<tbody>')
      appendPrintRowsHtml(parts, bodyRows)
      parts.push('</tbody>')
    }
  } else {
    parts.push('<tbody>')
    appendPrintRowsHtml(parts, model.rows)
    parts.push('</tbody>')
  }
  parts.push('</table>')

  if (model.images.length > 0) {
    parts.push('<div class="excel-print-images">')
    for (const img of model.images) {
      parts.push(
        `<img class="excel-print-image" src="${escapeHtml(img.src)}" alt="" style="left:${img.leftPx}px;top:${img.topPx}px;width:${img.widthPx}px;height:${img.heightPx}px">`,
      )
    }
    parts.push('</div>')
  }

  parts.push('</div>')

  if (model.truncated) {
    parts.push(`<div class="excel-print-truncation-notice">${escapeHtml(formatTruncationNotice(model))}</div>`)
  }

  parts.push('</div>')
  return { html: parts.join(''), model }
}

/**
 * Construct the `.excel-print-document` DOM element strictly via DOM APIs
 * (`createElement` + `textContent`) without using `innerHTML`.
 */
export function createExcelPrintElement(
  sheet: Sheet,
  doc: Document = document,
  options: ExcelPrintOptions = {},
): { element: HTMLDivElement; model: ExcelPrintModel } {
  const model = buildExcelPrintModel(sheet, options)
  const container = doc.createElement('div')
  container.className = 'excel-print-document'
  container.setAttribute('data-excel-print-container', 'true')
  container.setAttribute('aria-hidden', 'true')

  if (model.includeSheetTitle && model.sheetName) {
    const titleEl = doc.createElement('div')
    titleEl.className = 'excel-print-title'
    titleEl.textContent = model.sheetName
    container.appendChild(titleEl)
  }

  const stage = doc.createElement('div')
  stage.className = 'excel-print-sheet-stage'

  const table = doc.createElement('table')
  table.className = model.showGridLines
    ? 'excel-print-table excel-print-gridlines'
    : 'excel-print-table'
  if (model.scaledTableWidthPx > 0 && (model.fitScale < 1 || model.images.length > 0)) {
    table.style.width = `${model.scaledTableWidthPx}px`
    table.style.tableLayout = 'fixed'
  }
  if (model.fitScale < 1) {
    const scaledBaseFontPt = roundPrintMetric(BASE_PRINT_FONT_SIZE_PT * model.fitScale)
    table.style.fontSize = `${scaledBaseFontPt}pt`
    table.style.setProperty('--excel-print-scale', String(roundPrintMetric(model.fitScale)))
  }

  if (model.columnWidthsPx.some((w) => w !== undefined)) {
    const colgroup = doc.createElement('colgroup')
    for (const widthPx of model.columnWidthsPx) {
      const col = doc.createElement('col')
      if (widthPx !== undefined) col.style.width = `${widthPx}px`
      colgroup.appendChild(col)
    }
    table.appendChild(colgroup)
  }

  if (model.frozenHeaderRowCount > 0) {
    const thead = doc.createElement('thead')
    appendPrintRowsDom(thead, model.rows.slice(0, model.frozenHeaderRowCount), doc)
    table.appendChild(thead)
    const bodyRows = model.rows.slice(model.frozenHeaderRowCount)
    if (bodyRows.length > 0) {
      const tbody = doc.createElement('tbody')
      appendPrintRowsDom(tbody, bodyRows, doc)
      table.appendChild(tbody)
    }
  } else {
    const tbody = doc.createElement('tbody')
    appendPrintRowsDom(tbody, model.rows, doc)
    table.appendChild(tbody)
  }
  stage.appendChild(table)

  if (model.images.length > 0) {
    const imageLayer = doc.createElement('div')
    imageLayer.className = 'excel-print-images'
    for (const img of model.images) {
      const imgEl = doc.createElement('img')
      imgEl.className = 'excel-print-image'
      imgEl.src = img.src
      imgEl.alt = ''
      imgEl.style.left = `${img.leftPx}px`
      imgEl.style.top = `${img.topPx}px`
      imgEl.style.width = `${img.widthPx}px`
      imgEl.style.height = `${img.heightPx}px`
      imageLayer.appendChild(imgEl)
    }
    stage.appendChild(imageLayer)
  }

  container.appendChild(stage)

  if (model.truncated) {
    const notice = doc.createElement('div')
    notice.className = 'excel-print-truncation-notice'
    notice.textContent = formatTruncationNotice(model)
    container.appendChild(notice)
  }

  return { element: container, model }
}

/**
 * Coordinates Fortune Sheet printing with browser print lifecycle events.
 *
 * Before printing (via Ctrl+P, native beforeprint, or print media emulation),
 * this controller mounts an isolated `.excel-print-document` table containing
 * the active sheet's populated range onto `document.body`, then removes it on
 * `afterprint` (with a fallback timer if a print dialog cancels silently).
 */
export function createExcelPrintController(options: {
  getActiveSheet: () => Sheet | null
  maxCells?: number
  fallbackRestoreMs?: number
  focusGraceMs?: number
}): ExcelPrintController {
  let mountedContainer: HTMLDivElement | null = null
  let mountedPageStyle: HTMLStyleElement | null = null
  let pendingRaf: number | null = null
  let cancelAsyncRestore: (() => void) | null = null
  let disposed = false

  const clearAsyncRestore = () => {
    if (cancelAsyncRestore !== null) {
      cancelAsyncRestore()
      cancelAsyncRestore = null
    }
  }

  const clearPendingRaf = () => {
    if (pendingRaf !== null) {
      window.cancelAnimationFrame(pendingRaf)
      pendingRaf = null
    }
  }

  const removeMountedContainer = () => {
    if (mountedContainer) {
      mountedContainer.remove()
      mountedContainer = null
    }
    if (mountedPageStyle) {
      mountedPageStyle.remove()
      mountedPageStyle = null
    }
    if (typeof document !== 'undefined') {
      const staleNodes = document.querySelectorAll('[data-excel-print-container="true"]')
      staleNodes.forEach((node) => {
        node.remove()
      })
      const stalePageRules = document.querySelectorAll(`style[${PRINT_PAGE_RULES_ATTR}="true"]`)
      stalePageRules.forEach((node) => {
        node.remove()
      })
    }
  }

  const prepareForPrint = (): boolean => {
    if (disposed || typeof document === 'undefined' || !document.body) {
      return false
    }
    clearAsyncRestore()

    let sheet: Sheet | null = null
    try {
      sheet = options.getActiveSheet()
    } catch (err) {
      console.warn('[ExcelPrint] Failed to read active worksheet before print:', err)
      return false
    }
    if (!sheet) return false

    removeMountedContainer()

    try {
      const { element, model } = createExcelPrintElement(sheet, document, {
        maxCells: options.maxCells,
      })
      if (model.truncated) {
        console.warn(`[ExcelPrint] ${formatTruncationNotice(model)}`)
      }
      const pageRuleCss = buildExcelPrintPageRuleCss(model)
      if (pageRuleCss) {
        const styleEl = document.createElement('style')
        styleEl.setAttribute(PRINT_PAGE_RULES_ATTR, 'true')
        styleEl.textContent = pageRuleCss
        ;(document.head ?? document.body).appendChild(styleEl)
        mountedPageStyle = styleEl
      }
      document.body.appendChild(element)
      mountedContainer = element
      return true
    } catch (err) {
      console.warn('[ExcelPrint] Failed to build printable worksheet table:', err)
      removeMountedContainer()
      return false
    }
  }

  const restoreAfterPrint = () => {
    clearAsyncRestore()
    removeMountedContainer()
  }

  const scheduleFallbackRestore = () => {
    clearAsyncRestore()
    if (disposed || mountedContainer === null) {
      return
    }
    cancelAsyncRestore = scheduleAsyncPrintRestore({
      onRestore: () => {
        if (disposed) {
          return
        }
        restoreAfterPrint()
      },
      isPrintMediaActive,
      fallbackMs: options.fallbackRestoreMs,
      focusGraceMs: options.focusGraceMs,
    })
  }

  const triggerPrint = () => {
    if (disposed) {
      return
    }
    clearPendingRaf()
    clearAsyncRestore()
    if (!prepareForPrint()) {
      return
    }
    pendingRaf = window.requestAnimationFrame(() => {
      pendingRaf = null
      if (disposed) {
        return
      }
      try {
        window.print()
      } finally {
        scheduleFallbackRestore()
      }
    })
  }

  const unbindPrintMedia = bindPrintMediaLifecycle({
    onEnterPrint: prepareForPrint,
    onExitPrint: restoreAfterPrint,
  })

  const dispose = () => {
    if (disposed) {
      return
    }
    disposed = true
    clearPendingRaf()
    clearAsyncRestore()
    unbindPrintMedia()
    restoreAfterPrint()
  }

  return {
    prepareForPrint,
    restoreAfterPrint,
    triggerPrint,
    dispose,
  }
}
