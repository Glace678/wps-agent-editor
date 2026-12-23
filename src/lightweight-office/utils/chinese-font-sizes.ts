/**
 * Standard WPS Office / GB Chinese typography font size table (初号 – 八号).
 */

export interface ChineseFontSizeOption {
  readonly label: string
  readonly pt: number
}

export const CHINESE_FONT_SIZES: readonly ChineseFontSizeOption[] = [
  { label: '初号', pt: 42 },
  { label: '小初', pt: 36 },
  { label: '一号', pt: 26 },
  { label: '小一', pt: 24 },
  { label: '二号', pt: 22 },
  { label: '小二', pt: 18 },
  { label: '三号', pt: 16 },
  { label: '小三', pt: 15 },
  { label: '四号', pt: 14 },
  { label: '小四', pt: 12 },
  { label: '五号', pt: 10.5 },
  { label: '小五', pt: 9 },
  { label: '六号', pt: 7.5 },
  { label: '小六', pt: 6.5 },
  { label: '七号', pt: 5.5 },
  { label: '八号', pt: 5 },
]

export const EXCEL_NUMERIC_FONT_SIZES: readonly number[] = [
  5, 5.5, 6.5, 7.5, 8, 9, 10, 10.5, 11, 12, 14, 16, 18, 20, 22, 24, 26, 28, 36, 48, 72,
]

const CHINESE_FONT_SIZE_BY_LABEL = new Map<string, number>(
  CHINESE_FONT_SIZES.map(({ label, pt }) => [label, pt]),
)

export function resolveChineseFontSizePt(raw: string): number | null {
  const key = raw.trim().replace(/\s+/g, '')
  const matched = CHINESE_FONT_SIZE_BY_LABEL.get(key)
  return matched !== undefined ? matched : null
}

export function parseChineseOrNumericFontSize(
  raw: string,
  min: number,
  max: number,
): number | null {
  const chinesePt = resolveChineseFontSizePt(raw)
  if (chinesePt !== null) {
    return chinesePt >= min && chinesePt <= max ? chinesePt : null
  }
  const normalized = raw.trim().replace(/\s*(?:pt|\u78c5)\s*$/i, '')
  if (!/^\d+(?:\.\d+)?$/.test(normalized)) return null
  const parsed = Number(normalized)
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return null
  return Math.round(parsed * 100) / 100
}
