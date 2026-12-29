import { DEFAULT_OFFICE_FONT_FAMILY } from './office-font-defaults'

/* Fortune Sheet falls back to 10pt Times New Roman when a workbook cell has
   no explicit font metadata. Segoe UI at 11pt has much stronger Windows
   hinting for small digits while explicit workbook fonts remain untouched. */
export const DEFAULT_SPREADSHEET_FONT = DEFAULT_OFFICE_FONT_FAMILY

export const DEFAULT_SPREADSHEET_FONT_SIZE = 11
