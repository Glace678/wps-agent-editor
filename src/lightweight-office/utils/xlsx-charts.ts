export interface XlsxChartDetectionResult {
  hasUnsupportedCharts: boolean
  unsupportedChartCount: number
}

const CHARTS_MARKER_LOWER = [99, 104, 97, 114, 116, 115] // "charts" (also matches "chartsheets")
const XLSX_CHART_ENTRY_PATTERN = /^xl\/(?:charts\/(?!style\d*\.xml$|colors\d*\.xml$)|chartsheets\/)[^/]+\.xml$/i

/** Fast ASCII case-insensitive byte scan for "charts" (including "chartsheets") in a raw ZIP buffer. */
function hasChartsMarker(buffer: ArrayBuffer): boolean {
  const bytes = new Uint8Array(buffer)
  const len = bytes.byteLength
  const markerLen = CHARTS_MARKER_LOWER.length
  if (len < markerLen) return false
  const limit = len - markerLen
  for (let i = 0; i <= limit; i += 1) {
    if ((bytes[i] | 0x20) !== CHARTS_MARKER_LOWER[0]) continue
    let matched = true
    for (let j = 1; j < markerLen; j += 1) {
      if ((bytes[i + j] | 0x20) !== CHARTS_MARKER_LOWER[j]) {
        matched = false
        break
      }
    }
    if (matched) return true
  }
  return false
}

/**
 * Inspect XLSX ZIP entry names in O(N) without parsing chart XML bodies to
 * detect embedded Excel chart parts (`xl/charts/*.xml`) and standalone chart
 * sheets (`xl/chartsheets/*.xml`).
 */
export async function detectUnsupportedXlsxCharts(
  buffer: ArrayBuffer,
): Promise<XlsxChartDetectionResult> {
  if (!hasChartsMarker(buffer)) {
    return { hasUnsupportedCharts: false, unsupportedChartCount: 0 }
  }

  try {
    const { default: JSZip } = await import('jszip')
    const zip = await JSZip.loadAsync(buffer)
    let unsupportedChartCount = 0
    for (const [entryName, entry] of Object.entries(zip.files)) {
      if (entry.dir) continue
      const normalized = entryName.replace(/\\/g, '/').replace(/^\/+/, '')
      if (XLSX_CHART_ENTRY_PATTERN.test(normalized)) {
        unsupportedChartCount += 1
      }
    }
    return {
      hasUnsupportedCharts: unsupportedChartCount > 0,
      unsupportedChartCount,
    }
  } catch {
    return { hasUnsupportedCharts: false, unsupportedChartCount: 0 }
  }
}
