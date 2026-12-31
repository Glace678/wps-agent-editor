import { safeStorage } from '@/lib/safe-storage'

export interface NumberSettingBounds {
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
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) return fallback
  let clamped = value
  if (bounds?.min !== undefined && clamped < bounds.min) clamped = bounds.min
  if (bounds?.max !== undefined && clamped > bounds.max) clamped = bounds.max
  return clamped
}
