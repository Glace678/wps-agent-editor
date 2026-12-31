import type { Sheet } from '@fortune-sheet/core'
import { authoredCells } from './excel-cell-data'
import { asArrayBuffer, checkWorkbookRenderBudget, ensureSheetId, validCellCoord } from './xlsx-coordinates'
import { DEFAULT_SPREADSHEET_FONT, DEFAULT_SPREADSHEET_FONT_SIZE } from './xlsx-defaults'
import { formatExcelDateSerial, isExcelErrorString } from './xlsx-values'

function decodeCsvBuffer(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  if (
    bytes.length >= 8
    && bytes[0] === 0xd0
    && bytes[1] === 0xcf
    && bytes[2] === 0x11
    && bytes[3] === 0xe0
    && bytes[4] === 0xa1
    && bytes[5] === 0xb1
    && bytes[6] === 0x1a
    && bytes[7] === 0xe1
  ) {
    throw new Error('Legacy .xls files require WPS, LibreOffice, or Microsoft Excel conversion.')
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2))
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const swapped = Uint8Array.from(bytes.subarray(2))
    for (let index = 0; index + 1 < swapped.length; index += 2) {
      const first = swapped[index]
      swapped[index] = swapped[index + 1]
      swapped[index + 1] = first
    }
    return new TextDecoder('utf-16le').decode(swapped)
  }
  if (
    bytes.length >= 3
    && bytes[0] === 0xef
    && bytes[1] === 0xbb
    && bytes[2] === 0xbf
  ) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3))
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (error) {
    if (error instanceof TypeError) {
      try {
        return new TextDecoder('gb18030').decode(bytes)
      } catch {
        return new TextDecoder('utf-8').decode(bytes)
      }
    }
    throw error
  }
}

const CSV_DELIMITERS = [',', ';', '\t'] as const

/** Collect up to `maxLines` physical lines while respecting quoted newlines, capped at `maxChars`. */
export function collectCsvSampleLines(text: string, maxLines: number, maxChars = 65_536): string[] {
  const lines: string[] = []
  const limit = Math.min(text.length, maxChars)
  let start = 0
  let quoted = false
  let index = 0
  for (; index < limit && lines.length < maxLines; index++) {
    const character = text[index]
    if (character === '"') {
      if (quoted && index + 1 < limit && text[index + 1] === '"') {
        index++
        continue
      }
      quoted = !quoted
      continue
    }
    if ((character === '\n' || character === '\r') && !quoted) {
      lines.push(text.slice(start, index))
      if (character === '\r' && index + 1 < limit && text[index + 1] === '\n') index++
      start = index + 1
    }
  }
  if (lines.length < maxLines) lines.push(text.slice(start, index))
  return lines
}

/**
 * Evaluate candidate delimiters across the first several lines (respecting
 * quotes) rather than only the first row, so a header that happens to lack the
 * delimiter (comment / single-field row) does not mis-classify the whole file.
 */
function detectCsvDelimiter(text: string): ',' | ';' | '\t' {
  const totals: Record<string, number> = { ',': 0, ';': 0, '\t': 0 }
  const linesWith: Record<string, number> = { ',': 0, ';': 0, '\t': 0 }
  for (const line of collectCsvSampleLines(text, 10)) {
    let quoted = false
    const perLine: Record<string, number> = { ',': 0, ';': 0, '\t': 0 }
    for (let index = 0; index < line.length; index++) {
      const character = line[index]
      if (character === '"') {
        if (quoted && line[index + 1] === '"') index++
        else quoted = !quoted
        continue
      }
      if (!quoted && (CSV_DELIMITERS as readonly string[]).includes(character)) {
        perLine[character] += 1
      }
    }
    for (const delimiter of CSV_DELIMITERS) {
      totals[delimiter] += perLine[delimiter]
      if (perLine[delimiter] > 0) linesWith[delimiter] += 1
    }
  }
  const best = [...CSV_DELIMITERS]
    .sort((a, b) => linesWith[b] - linesWith[a] || totals[b] - totals[a])[0]
  return totals[best] > 0 ? best : ','
}

function parseCsv(text: string, delimiter: ',' | ';' | '\t'): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false

  const appendRow = () => {
    row.push(field)
    field = ''
    if (rows.length >= 100_000) throw new Error('CSV row limit exceeded (100000).')
    if (row.length > 16_384) throw new Error('CSV column limit exceeded (16384).')
    rows.push(row)
    row = []
  }

  for (let index = 0; index < text.length; index++) {
    const character = text[index]
    if (character === '"') {
      if (quoted) {
        if (text[index + 1] === '"') {
          field += '"'
          index++
        } else {
          quoted = false
        }
      } else if (field.length === 0) {
        quoted = true
      } else {
        // RFC 4180: a quote mid-field inside an unquoted value is literal text.
        field += '"'
      }
    } else if (!quoted && character === delimiter) {
      row.push(field)
      field = ''
    } else if (!quoted && (character === '\r' || character === '\n')) {
      if (character === '\r' && text[index + 1] === '\n') index++
      appendRow()
    } else {
      field += character
    }
  }

  if (quoted) throw new Error('CSV contains an unterminated quoted field.')
  if (field.length > 0 || row.length > 0) appendRow()
  return rows
}

function normalizeCsvValue(value: string): string | number | boolean {
  const trimmed = value.trim()
  const lower = trimmed.toLowerCase()
  if (lower === 'true') return true
  if (lower === 'false') return false
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(trimmed)) {
    const significantDigits = trimmed.replace(/[^0-9]/g, '').replace(/^0+/, '').length
    const numeric = Number(trimmed)
    if (significantDigits <= 15 && Number.isFinite(numeric)) return numeric
  }
  return value
}

export function csvBufferToSheets(buffer: ArrayBuffer): Sheet[] {
  const bytes = new Uint8Array(buffer)
  if (bytes[0] === 0x50 && bytes[1] === 0x4b &&
    ((bytes[2] === 3 && bytes[3] === 4) || (bytes[2] === 5 && bytes[3] === 6))) {
    throw new Error('Unsupported spreadsheet package. Convert ODS to XLSX with WPS or LibreOffice.')
  }

  const text = decodeCsvBuffer(buffer)
  const rows = parseCsv(text, detectCsvDelimiter(text))
  const columnCount = rows.reduce((width, row) => Math.max(width, row.length), 0)
  checkWorkbookRenderBudget([[Math.max(rows.length + 49, 84), Math.max(columnCount + 9, 60)]])
  const celldata: NonNullable<Sheet['celldata']> = []
  let maxColumns = 0
  rows.forEach((row, rowIndex) => {
    maxColumns = Math.max(maxColumns, row.length)
    row.forEach((rawValue, columnIndex) => {
      if (rawValue === '') {
        return
      }
      const trimmed = rawValue.trim()
      if (isExcelErrorString(trimmed)) {
        celldata.push({
          r: rowIndex,
          c: columnIndex,
          v: {
            v: trimmed,
            m: trimmed,
            ct: { fa: 'General', t: 'e' },
            ff: DEFAULT_SPREADSHEET_FONT,
            fs: DEFAULT_SPREADSHEET_FONT_SIZE,
          },
        })
        return
      }
      const value = normalizeCsvValue(rawValue)
      let cellType: 'n' | 'b' | 'g' = 'g'
      if (typeof value === 'number') {
        cellType = 'n'
      } else if (typeof value === 'boolean') {
        cellType = 'b'
      }
      celldata.push({
        r: rowIndex,
        c: columnIndex,
        v: {
          v: value,
          m: rawValue,
          ct: { fa: 'General', t: cellType },
          ff: DEFAULT_SPREADSHEET_FONT,
          fs: DEFAULT_SPREADSHEET_FONT_SIZE,
        },
      })
    })
  })

  return [{
    name: 'Sheet1',
    id: ensureSheetId(0),
    celldata,
    order: 0,
    status: 1,
    row: Math.max(rows.length + 49, 84),
    column: Math.max(maxColumns + 9, 60),
  } satisfies Sheet]
}

/** F4: serialize the active visible sheet back to CSV (RFC 4180, comma
 * delimiter, CRLF, UTF-8 with BOM for non-empty output). Only one sheet is
 * written, matching CSV's single-table model. Display text (`m`) is preferred
 * so formatted numbers/dates round-trip the way the user sees them. */
export function sheetsToCsvBuffer(sheets: Sheet[]): ArrayBuffer {
  const sheet =
    sheets.find((candidate) => candidate.status === 1 && candidate.hide !== 1)
    ?? sheets.find((candidate) => candidate.status === 1)
    ?? sheets.find((candidate) => candidate.hide !== 1)
    ?? sheets[0]
  if (!sheet) return new ArrayBuffer(0)
  const cells = authoredCells(sheet)

  let maxRow = -1
  let maxColumn = -1
  const rowsByIndex = new Map<number, Map<number, string>>()
  for (const entry of cells || []) {
    if (!validCellCoord(entry.r, entry.c)) continue
    let text = ''
    if (entry.v) {
      if (typeof entry.v.m === 'string' && entry.v.m.length > 0) {
        text = entry.v.m
      } else if (entry.v.v !== undefined && entry.v.v !== null) {
        if (entry.v.ct?.t === 'd' && typeof entry.v.v === 'number' && Number.isFinite(entry.v.v)) {
          text = formatExcelDateSerial(entry.v.v, entry.v.ct.fa)
        } else if (typeof entry.v.v === 'boolean') {
          text = entry.v.v ? 'TRUE' : 'FALSE'
        } else {
          text = String(entry.v.v)
        }
      } else if (entry.v.ct?.t === 'inlineStr' && Array.isArray(entry.v.ct.s)) {
        text = entry.v.ct.s
          .map((run: { v?: unknown }) => (run && typeof run === 'object' ? String(run.v ?? '') : ''))
          .join('')
      }
    }
    let rowMap = rowsByIndex.get(entry.r)
    if (!rowMap) {
      rowMap = new Map<number, string>()
      rowsByIndex.set(entry.r, rowMap)
    }
    rowMap.set(entry.c, text)
    if (entry.r > maxRow) maxRow = entry.r
    if (entry.c > maxColumn) maxColumn = entry.c
  }

  if (maxRow < 0) return new ArrayBuffer(0)

  const escapeCsvField = (value: string): string => {
    if (/[",\r\n]/.test(value)) {
      return `"${value.replace(/"/g, '""')}"`
    }
    return value
  }

  const emptyLine = maxColumn > 0 ? ','.repeat(maxColumn) : ''
  const lines = new Array<string>(maxRow + 1)
  for (let row = 0; row <= maxRow; row += 1) {
    const rowMap = rowsByIndex.get(row)
    if (!rowMap) {
      lines[row] = emptyLine
      continue
    }
    const fields = new Array<string>(maxColumn + 1).fill('')
    for (const [column, value] of rowMap) {
      if (value.length > 0) {
        fields[column] = escapeCsvField(value)
      }
    }
    lines[row] = fields.join(',')
  }
  const encoded = new TextEncoder().encode(lines.join('\r\n'))
  const withBom = new Uint8Array(3 + encoded.length)
  withBom[0] = 0xef
  withBom[1] = 0xbb
  withBom[2] = 0xbf
  withBom.set(encoded, 3)
  return asArrayBuffer(withBom)
}
