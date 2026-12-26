import { collectFortuneImages, applyFortuneImages } from './xlsx-images'
import ExcelJS from 'exceljs'
import type { Sheet } from '@fortune-sheet/core'
import { authoredCells } from './excel-cell-data'
import { POINT_TO_PIXEL, asArrayBuffer, checkWorkbookRenderBudget, ensureSheetId, uniqueSheetName, validCellCoord } from './xlsx-coordinates'
import {
  applyFortuneCellStyle,
  createFortuneStyleConverter,
  fortuneColorToArgb,
  parseThemeColors,
  resolveExcelColor,
  toFortuneInlineStringRuns,
  type ExtendedExcelColor,
} from './xlsx-cell-formats'
import { exportHyperlink, importHyperlink, type SheetLinks } from './xlsx-hyperlinks'
import { applyFortuneCellValue, normalizeExcelValue } from './xlsx-values'
import {
  applyCommentsToCelldata,
  applyFortuneCellComment,
  extractFallbackXlsxComments,
  extractFortuneCellComment,
} from './xlsx-comments'
import { applyFortuneSheetMerges, applyMergesToCelldata, collectFortuneAutoFilter, collectFortuneColumnConfig, collectFortuneFrozen, collectFortuneMerges, exportSheetLayout } from './xlsx-layout'
import { applyFortuneBorders, createFortuneBorderConverter, type FortuneBorderInfoEntry } from './xlsx-borders'
import {
  applyFortuneDataValidations,
  collectFortuneDataVerification,
  extractRawWorksheetDataValidations,
} from './xlsx-validation'
import {
  applyFortuneConditionalFormats,
  collectFortuneConditionalFormats,
  patchDuplicateValueRulesInXlsxBuffer,
} from './xlsx-conditional-format'
export { DEFAULT_SPREADSHEET_FONT } from './xlsx-cell-formats'
export { DEFAULT_SPREADSHEET_FONT_SIZE } from './xlsx-cell-formats'
export { csvBufferToSheets } from './xlsx-csv'
export { sheetsToCsvBuffer } from './xlsx-csv'

export async function xlsxBufferToSheets(buffer: ArrayBuffer): Promise<Sheet[]> {
  const styledWorkbook = new ExcelJS.Workbook()
  await styledWorkbook.xlsx.load(buffer as never)
  if (!styledWorkbook.worksheets.length) {
    throw new Error('The spreadsheet contains no worksheets')
  }
  checkWorkbookRenderBudget(styledWorkbook.worksheets.map((sheet) => [
    Math.max(sheet.rowCount + 49, 84), Math.max(sheet.columnCount + 9, 60),
  ] as const))

  const hasAnyDataValidation = styledWorkbook.worksheets.some((styledSheet) => {
    const dvModel = (styledSheet as unknown as {
      dataValidations?: { model?: Record<string, unknown> }
    }).dataValidations?.model
    if (!dvModel) return false
    for (const key in dvModel) {
      if (Object.prototype.hasOwnProperty.call(dvModel, key)) return true
    }
    return false
  })
  const rawValidationOverrides = hasAnyDataValidation
    ? await extractRawWorksheetDataValidations(buffer)
    : undefined

  const themeColors = parseThemeColors(styledWorkbook.model.themes)
  const convertStyle = createFortuneStyleConverter(themeColors)
  const convertBorder = createFortuneBorderConverter(themeColors)
  const fallbackCommentsBySheet = await extractFallbackXlsxComments(buffer)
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
  return styledWorkbook.worksheets.map((styledSheet, order) => {
    const celldata: NonNullable<Sheet['celldata']> = []
    const borderInfo: FortuneBorderInfoEntry[] = []
    const hyperlink: SheetLinks = {}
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

        const ps = extractFortuneCellComment(styledCell)
        const rawValue = styledCell.value
        const isObjectValue = rawValue !== null && typeof rawValue === 'object'
        let formula: string | undefined
        if (isObjectValue) {
          const rawFormula = styledCell.formula
          if (rawFormula) {
            formula = rawFormula.charCodeAt(0) === 61 ? rawFormula : '=' + rawFormula
          }
          if ('hyperlink' in rawValue) {
            const rawHyperlink = (rawValue as { hyperlink?: unknown }).hyperlink
            if (typeof rawHyperlink === 'string') {
              const link = importHyperlink(rawHyperlink)
              if (link) hyperlink[`${r}_${c}`] = link
            }
          }
        }
        let cachedValue: unknown = rawValue
        if (formula && isObjectValue) {
          const rawResult = 'result' in rawValue
            ? (rawValue as { result?: unknown }).result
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
            celldata.push({
              r,
              c,
              v: ps ? { ...style, ps } : { ...style },
            })
          } else if (ps) {
            celldata.push({ r, c, v: { ps } })
          }
          return
        }

        const richTextRuns = isObjectValue && 'richText' in rawValue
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
                : 'g'

        const cellValue = isDate
          ? normalizedValue.toISOString().slice(0, -1)
          : normalizedValue
        const displayText = cellValue === undefined
          ? undefined
          : (isDate || errorValue)
            ? String(cellValue)
            : typeof rawValue === 'string'
              ? rawValue
              : (typeof rawValue === 'number' || typeof rawValue === 'boolean')
                ? String(rawValue)
                : richTextValue !== undefined
                  ? richTextValue
                  : (styledCell.text || String(cellValue))
        celldata.push({
          r,
          c,
          v: {
            v: cellValue,
            m: displayText,
            f: formula,
            ct: richTextRuns
              ? { fa: numberFormat, t: 'inlineStr', s: richTextRuns }
              : { fa: numberFormat, t: cellType },
            ...style,
            ...(ps ? { ps } : {}),
          },
        })
      })
    })

    const sheetRows = Math.max(styledSheet.rowCount + 49, 84)
    const sheetCols = Math.max(styledSheet.columnCount + 9, 60)
    const fallbackComments = fallbackCommentsBySheet.get(order)
    if (fallbackComments && fallbackComments.length > 0) {
      const boundedFallbackComments = fallbackComments.filter(
        (comment) => comment.r >= 0 && comment.r < sheetRows && comment.c >= 0 && comment.c < sheetCols,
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
    if (Object.keys(rowlen).length > 0) config.rowlen = rowlen
    if (Object.keys(rowhidden).length > 0) config.rowhidden = rowhidden
    if (borderInfo.length > 0) config.borderInfo = borderInfo

    const tabColor = resolveExcelColor(
      styledSheet.properties?.tabColor as ExtendedExcelColor | undefined,
      themeColors,
    )
    const hideGridLines = styledSheet.views?.[0]?.showGridLines === false

    return {
      name: sheetNames[order],
      id: ensureSheetId(order),
      celldata,
      config: Object.keys(config).length > 0 ? config : undefined,
      frozen: collectFortuneFrozen(styledSheet),
      filter_select: collectFortuneAutoFilter(styledSheet),
      hyperlink: Object.keys(hyperlink).length ? hyperlink : undefined,
      // wps_04 F2: images, data validation and conditional formatting.
      images: collectFortuneImages(styledWorkbook, styledSheet, config),
      dataVerification: collectFortuneDataVerification(
        styledSheet,
        rawValidationOverrides?.get(order),
      ),
      luckysheet_conditionformat_save: collectFortuneConditionalFormats(styledSheet, themeColors),
      ...(tabColor ? { color: tabColor } : {}),
      ...(hideGridLines ? { showGridLines: 0 } : {}),
      order,
      status: order === activeSheetIndex ? 1 : 0,
      hide: isHiddenWorksheet(styledSheet) ? 1 : 0,
      row: sheetRows,
      column: sheetCols,
    } satisfies Sheet
  })
}

export async function sheetsToXlsxBuffer(sheets: Sheet[]): Promise<ArrayBuffer> {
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
  for (const [index, sheet] of orderedSheets.entries()) {
    const worksheet = workbook.addWorksheet(uniqueSheetName(sheet.name || `Sheet${index + 1}`, index, usedNames))
    if (sheet.hide === 1) worksheet.state = 'hidden'
    if (typeof sheet.color === 'string') {
      const tabColorArgb = fortuneColorToArgb(sheet.color)
      if (tabColorArgb) {
        worksheet.properties.tabColor = { argb: tabColorArgb }
      }
    }
    exportSheetLayout(worksheet, sheet)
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
    const exportedHyperlinkCoords = new Set<string>()
    for (const entry of cells || []) {
      // Skip malformed coordinates rather than letting exceljs misplace or throw.
      if (!validCellCoord(entry.r, entry.c)) continue
      const excelCell = worksheet.getCell(entry.r + 1, entry.c + 1)
      const coordKey = entry.r + '_' + entry.c
      const link = sheet.hyperlink?.[coordKey]
      const address = link ? exportHyperlink(link, worksheet.name) : undefined
      if (address && !entry.v?.f) {
        const inlineText = entry.v?.ct?.t === 'inlineStr' && Array.isArray(entry.v.ct.s)
          ? entry.v.ct.s.map((run: { v?: unknown }) => String(run?.v ?? '')).join('')
          : undefined
        const linkText = entry.v?.v !== undefined && entry.v?.v !== null
          ? String(entry.v.v)
          : inlineText || (entry.v?.m !== undefined && entry.v?.m !== null ? String(entry.v.m) : link?.linkAddress || address)
        excelCell.value = { text: linkText, hyperlink: address }
        exportedHyperlinkCoords.add(coordKey)
      } else {
        applyFortuneCellValue(excelCell, entry.v)
      }
      applyFortuneCellStyle(excelCell, entry.v)
      // wps_04 F2: cell comments.
      applyFortuneCellComment(excelCell, entry.v)
      wroteContent = true
    }

    if (sheet.hyperlink) {
      for (const [coordKey, link] of Object.entries(sheet.hyperlink)) {
        if (exportedHyperlinkCoords.has(coordKey) || !link) continue
        const [rText, cText] = coordKey.split('_')
        const r = Number(rText)
        const c = Number(cText)
        if (!validCellCoord(r, c)) continue
        const address = exportHyperlink(link, worksheet.name)
        if (!address) continue
        worksheet.getCell(r + 1, c + 1).value = {
          text: link.linkAddress || address,
          hyperlink: address,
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

  const buffer = await workbook.xlsx.writeBuffer()
  return patchDuplicateValueRulesInXlsxBuffer(
    workbook,
    asArrayBuffer(buffer as ArrayBuffer | Uint8Array),
  )
}
