/**
 * Pure constant module shared by UI font pickers and Web Worker XLSX conversion
 * so Worker bundles never pull in `@/platform` or DOM modules.
 */
export const DEFAULT_OFFICE_FONT_FAMILY = 'Segoe UI'
