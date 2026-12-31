import { safeStorage } from '@/lib/safe-storage'

export type NumberSettingBounds = {
  min?: number
  max?: number
}

export function readBooleanSetting(key: string, fallback: boolean): boolean {
  const raw = safeStorage.get(key)
  if (raw === 'true') return true
  if (raw === 'false') return false
  return fallback
}

export function readNumberSetting(
  key: string,
  fallback: number,
  bounds?: NumberSettingBounds,
): number {
  const raw = safeStorage.get(key)
  if (raw === null || raw.trim() === '') return fallback
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  let clamped = parsed
  if (bounds?.min !== undefined && Number.isFinite(bounds.min)) {
    clamped = Math.max(bounds.min, clamped)
  }
  if (bounds?.max !== undefined && Number.isFinite(bounds.max)) {
    clamped = Math.min(bounds.max, clamped)
  }
  return clamped
}
