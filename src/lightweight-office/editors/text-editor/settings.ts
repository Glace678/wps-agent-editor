import { safeStorage } from '@/lib/safe-storage'

export function readBooleanSetting(key: string, fallback: boolean): boolean {
  const value = safeStorage.get(key)
  return value === null ? fallback : value === 'true'
}

export function readNumberSetting(key: string, fallback: number): number {
  const value = Number(safeStorage.get(key))
  return Number.isFinite(value) && value > 0 ? value : fallback
}
