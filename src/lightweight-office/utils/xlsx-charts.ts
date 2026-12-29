import type JSZip from 'jszip'
import type { XlsxArchiveSession } from './xlsx-archive-session'
import { inspectAndValidateXlsxZipArchive } from './xlsx-zip-validate'

export interface XlsxChartDetectionResult {
  hasUnsupportedCharts: boolean
  unsupportedChartCount: number
}

export type UnmodeledXlsxPartCategory =
  | 'pivotTables'
  | 'tables'
  | 'dynamicArrayMetadata'
  | 'embeddedCharts'
  | 'chartSheets'
  | 'drawings'

export interface XlsxUnmodeledPartCounts {
  pivotTables: number
  tables: number
  dynamicArrayMetadata: number
  embeddedCharts: number
  chartSheets: number
  drawings: number
}

export interface XlsxUnmodeledPartsDetectionResult extends XlsxChartDetectionResult {
  hasUnmodeledParts: boolean
  unmodeledPartCount: number
  counts: XlsxUnmodeledPartCounts
}

const XLSX_EMBEDDED_CHART_ENTRY_PATTERN = /^xl\/charts\/(?!style\d*\.xml$|colors\d*\.xml$)[^/]+\.xml$/i
const XLSX_CHARTSHEET_ENTRY_PATTERN = /^xl\/chartsheets\/[^/]+\.xml$/i
const XLSX_PIVOT_TABLE_ENTRY_PATTERN = /^xl\/pivotTables\/[^/]+\.xml$/i
const XLSX_PIVOT_CACHE_DEF_ENTRY_PATTERN = /^xl\/pivotCache\/pivotCacheDefinition[^/]*\.xml$/i
const XLSX_PIVOT_CACHE_ANY_PATTERN = /^xl\/pivotCache\/[^/]+\.xml$/i
const XLSX_TABLE_ENTRY_PATTERN = /^xl\/tables\/[^/]+\.xml$/i
const XLSX_METADATA_ENTRY_PATTERN = /^xl\/metadata\.xml$/i
const XLSX_DRAWING_ENTRY_PATTERN = /^xl\/drawings\/[^/]+\.xml$/i

const DRAWING_PIC_PATTERN = /<(?:[A-Za-z_][\w.-]*:)?pic\b/i
const DRAWING_UNMODELED_ELEMENT_PATTERN = /<(?:[A-Za-z_][\w.-]*:)?(?:graphicFrame|sp|cxnSp|grpSp|contentPart|chart)\b/i
const DRAWING_CHART_REL_PATTERN = /\/chart(?:"|')/i

export function createEmptyUnmodeledPartCounts(): XlsxUnmodeledPartCounts {
  return {
    pivotTables: 0,
    tables: 0,
    dynamicArrayMetadata: 0,
    embeddedCharts: 0,
    chartSheets: 0,
    drawings: 0,
  }
}

export function createEmptyUnmodeledPartsDetection(): XlsxUnmodeledPartsDetectionResult {
  return {
    hasUnsupportedCharts: false,
    unsupportedChartCount: 0,
    hasUnmodeledParts: false,
    unmodeledPartCount: 0,
    counts: createEmptyUnmodeledPartCounts(),
  }
}

export function sumUnmodeledPartCounts(counts: XlsxUnmodeledPartCounts): number {
  return counts.pivotTables
    + counts.tables
    + counts.dynamicArrayMetadata
    + counts.embeddedCharts
    + counts.chartSheets
    + counts.drawings
}

function normalizeZipEntryPath(entryName: string): string {
  return entryName.replace(/\\/g, '/').replace(/^\/+/, '')
}

function getDrawingRelsPath(drawingPath: string): string {
  const slashIndex = drawingPath.lastIndexOf('/')
  if (slashIndex < 0) {
    return `_rels/${drawingPath}.rels`
  }
  const dir = drawingPath.slice(0, slashIndex)
  const fileName = drawingPath.slice(slashIndex + 1)
  return `${dir}/_rels/${fileName}.rels`
}

function findZipEntryCaseInsensitive(zip: JSZip, targetPath: string): JSZip.JSZipObject | null {
  const direct = zip.file(targetPath)
  if (direct) {
    return direct
  }
  const lowerTarget = targetPath.toLowerCase()
  for (const [name, entry] of Object.entries(zip.files)) {
    if (!entry.dir && normalizeZipEntryPath(name).toLowerCase() === lowerTarget) {
      return entry
    }
  }
  return null
}

/**
 * Determine whether an `xl/drawings/*.xml` part contains unmodeled objects
 * (charts, shapes, connectors, group shapes, SmartArt) rather than pure raster
 * pictures (`<xdr:pic>`) already modeled by `xlsx-images.ts`.
 */
export async function isUnmodeledDrawingPart(
  zip: JSZip,
  drawingPath: string,
  entry?: JSZip.JSZipObject,
): Promise<boolean> {
  const targetEntry = entry ?? findZipEntryCaseInsensitive(zip, drawingPath)
  if (!targetEntry) {
    return false
  }
  const relsEntry = findZipEntryCaseInsensitive(zip, getDrawingRelsPath(drawingPath))
  if (relsEntry) {
    const relsXml = await relsEntry.async('string')
    if (DRAWING_CHART_REL_PATTERN.test(relsXml)) {
      return true
    }
  }
  const xml = await targetEntry.async('string')
  if (DRAWING_UNMODELED_ELEMENT_PATTERN.test(xml)) {
    return true
  }
  // Pure raster image drawings contain `<pic>` without unmodeled elements.
  if (DRAWING_PIC_PATTERN.test(xml)) {
    return false
  }
  return true
}

/**
 * Inspect an already-validated JSZip instance for all unmodeled OOXML parts:
 * pivot tables/caches, structured tables, dynamic array metadata, embedded
 * charts, unmodeled drawings, and standalone chart sheets.
 */
export async function detectUnmodeledXlsxPartsFromZip(
  zip: JSZip,
): Promise<XlsxUnmodeledPartsDetectionResult> {
  const counts = createEmptyUnmodeledPartCounts()
  let pivotCacheDefCount = 0
  let pivotCacheAnyCount = 0
  const drawingEntries: Array<{ normalized: string; entry: JSZip.JSZipObject }> = []

  for (const [entryName, entry] of Object.entries(zip.files)) {
    if (entry.dir) {
      continue
    }
    const normalized = normalizeZipEntryPath(entryName)
    if (XLSX_PIVOT_TABLE_ENTRY_PATTERN.test(normalized)) {
      counts.pivotTables += 1
    } else if (XLSX_PIVOT_CACHE_DEF_ENTRY_PATTERN.test(normalized)) {
      pivotCacheDefCount += 1
    } else if (XLSX_PIVOT_CACHE_ANY_PATTERN.test(normalized)) {
      pivotCacheAnyCount += 1
    } else if (XLSX_TABLE_ENTRY_PATTERN.test(normalized)) {
      counts.tables += 1
    } else if (XLSX_METADATA_ENTRY_PATTERN.test(normalized)) {
      counts.dynamicArrayMetadata = 1
    } else if (XLSX_EMBEDDED_CHART_ENTRY_PATTERN.test(normalized)) {
      counts.embeddedCharts += 1
    } else if (XLSX_CHARTSHEET_ENTRY_PATTERN.test(normalized)) {
      counts.chartSheets += 1
    } else if (XLSX_DRAWING_ENTRY_PATTERN.test(normalized)) {
      drawingEntries.push({ normalized, entry })
    }
  }

  if (counts.pivotTables === 0 && (pivotCacheDefCount > 0 || pivotCacheAnyCount > 0)) {
    counts.pivotTables = pivotCacheDefCount > 0 ? pivotCacheDefCount : pivotCacheAnyCount
  }

  for (const { normalized, entry } of drawingEntries) {
    const isUnmodeled = await isUnmodeledDrawingPart(zip, normalized, entry)
    if (isUnmodeled) {
      counts.drawings += 1
    }
  }

  const unsupportedChartCount = counts.embeddedCharts + counts.chartSheets
  const unmodeledPartCount = sumUnmodeledPartCounts(counts)
  return {
    hasUnsupportedCharts: unsupportedChartCount > 0,
    unsupportedChartCount,
    hasUnmodeledParts: unmodeledPartCount > 0,
    unmodeledPartCount,
    counts,
  }
}

export interface DetectUnmodeledXlsxPartsOptions {
  existingZip?: JSZip
}

/**
 * Validate ZIP archive bounds before any JSZip decompression, then detect and
 * classify all unmodeled OOXML parts.
 */
export async function detectUnmodeledXlsxParts(
  buffer: ArrayBuffer,
  options?: DetectUnmodeledXlsxPartsOptions,
): Promise<XlsxUnmodeledPartsDetectionResult> {
  if (options?.existingZip) {
    return detectUnmodeledXlsxPartsFromZip(options.existingZip)
  }

  let scanInfo: { hasUnmodeledPartsCandidate: boolean }
  try {
    scanInfo = inspectAndValidateXlsxZipArchive(buffer)
  } catch (err) {
    const message = err instanceof Error ? err.message : ''
    if (/exceeds maximum/i.test(message)) {
      throw err
    }
    return createEmptyUnmodeledPartsDetection()
  }

  if (!scanInfo.hasUnmodeledPartsCandidate) {
    return createEmptyUnmodeledPartsDetection()
  }

  try {
    const { default: JSZipModule } = await import('jszip')
    const zip = await JSZipModule.loadAsync(buffer)
    return await detectUnmodeledXlsxPartsFromZip(zip)
  } catch (err) {
    console.warn('[xlsx-charts] Failed to inspect XLSX archive for unmodeled parts:', err)
    return createEmptyUnmodeledPartsDetection()
  }
}

/**
 * Backward-compatible chart-only detection wrapper.
 * Enforces pre-decompression ZIP bounds before touching JSZip.
 */
export async function detectUnsupportedXlsxCharts(
  buffer: ArrayBuffer,
  session?: XlsxArchiveSession,
): Promise<XlsxChartDetectionResult> {
  if (session) {
    try {
      const zip = await session.getZip()
      const result = await detectUnmodeledXlsxPartsFromZip(zip)
      return {
        hasUnsupportedCharts: result.hasUnsupportedCharts,
        unsupportedChartCount: result.unsupportedChartCount,
      }
    } catch {
      return { hasUnsupportedCharts: false, unsupportedChartCount: 0 }
    }
  }
  const result = await detectUnmodeledXlsxParts(buffer)
  return {
    hasUnsupportedCharts: result.hasUnsupportedCharts,
    unsupportedChartCount: result.unsupportedChartCount,
  }
}
