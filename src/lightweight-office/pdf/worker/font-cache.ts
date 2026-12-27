import { destroyObject } from './handles'
import {
  DEFAULT_MAX_CACHED_CUSTOM_FONT_BYTES,
  DEFAULT_MAX_CACHED_CUSTOM_FONTS,
} from './wae-limits'

export interface DisposableFontHandle {
  destroy(): void
}

export interface PdfFontLruCacheOptions {
  maxEntries?: number
  maxBytes?: number
  onEvict?: (fontId: string, byteLength: number) => void
}

interface CustomFontEntry<TFont extends DisposableFontHandle> {
  font: TFont
  byteLength: number
}

/**
 * Per-document LRU cache for decoded MuPDF Font handles.
 *
 * - Built-in PDF fonts (`builtin:*`) are stored separately and exempt from
 *   both entry-count and byte-budget eviction, while still being destroyed on
 *   document close (`clear()`).
 * - Custom system fonts track their source `byteLength`, enforce both entry
 *   and total byte caps, and always call `destroyObject` on evicted handles.
 * - Active fonts can be reference-counted pinned (`pin`/`unpin`) for the
 *   duration of `applyTextAppearance` so a font cannot be evicted while in use.
 */
export class PdfFontLruCache<TFont extends DisposableFontHandle = DisposableFontHandle> {
  readonly maxEntries: number
  readonly maxBytes: number
  private readonly onEvict?: (fontId: string, byteLength: number) => void
  private readonly builtins = new Map<string, TFont>()
  private readonly custom = new Map<string, CustomFontEntry<TFont>>()
  private readonly pins = new Map<string, number>()
  private customBytesTotal = 0

  constructor(options?: PdfFontLruCacheOptions) {
    this.maxEntries = Math.max(1, Math.floor(options?.maxEntries ?? DEFAULT_MAX_CACHED_CUSTOM_FONTS))
    this.maxBytes = Math.max(1, Math.floor(options?.maxBytes ?? DEFAULT_MAX_CACHED_CUSTOM_FONT_BYTES))
    this.onEvict = options?.onEvict
  }

  get size(): number {
    return this.builtins.size + this.custom.size
  }

  get customSize(): number {
    return this.custom.size
  }

  get builtinSize(): number {
    return this.builtins.size
  }

  get customBytes(): number {
    return this.customBytesTotal
  }

  has(fontId: string): boolean {
    return this.builtins.has(fontId) || this.custom.has(fontId)
  }

  get(fontId: string): TFont | undefined {
    const builtin = this.builtins.get(fontId)
    if (builtin) return builtin
    const entry = this.custom.get(fontId)
    if (!entry) return undefined
    // Refresh recency in LRU order (oldest first, most-recently-used last).
    this.custom.delete(fontId)
    this.custom.set(fontId, entry)
    return entry.font
  }

  set(fontId: string, font: TFont, byteLength = 0): this {
    if (fontId.startsWith('builtin:')) {
      const existing = this.builtins.get(fontId)
      if (existing && existing !== font) destroyObject(existing)
      this.builtins.set(fontId, font)
      return this
    }
    const normalizedBytes = Number.isFinite(byteLength) && byteLength > 0 ? Math.floor(byteLength) : 0
    const existing = this.custom.get(fontId)
    if (existing) {
      this.custom.delete(fontId)
      this.customBytesTotal = Math.max(0, this.customBytesTotal - existing.byteLength)
      if (existing.font !== font) destroyObject(existing.font)
    }
    this.custom.set(fontId, { font, byteLength: normalizedBytes })
    this.customBytesTotal += normalizedBytes
    this.evictIfNeeded()
    return this
  }

  pin(fontId: string): void {
    if (fontId.startsWith('builtin:')) return
    this.pins.set(fontId, (this.pins.get(fontId) ?? 0) + 1)
  }

  unpin(fontId: string): void {
    const count = this.pins.get(fontId)
    if (count === undefined) return
    if (count <= 1) this.pins.delete(fontId)
    else this.pins.set(fontId, count - 1)
  }

  isPinned(fontId: string): boolean {
    return (this.pins.get(fontId) ?? 0) > 0
  }

  evictIfNeeded(): number {
    let evicted = 0
    while (this.custom.size > this.maxEntries || this.customBytesTotal > this.maxBytes) {
      let victimId: string | undefined
      let victimEntry: CustomFontEntry<TFont> | undefined
      for (const [fontId, entry] of this.custom) {
        if (!this.isPinned(fontId)) {
          victimId = fontId
          victimEntry = entry
          break
        }
      }
      if (!victimId || !victimEntry) break
      this.custom.delete(victimId)
      this.customBytesTotal = Math.max(0, this.customBytesTotal - victimEntry.byteLength)
      destroyObject(victimEntry.font)
      this.onEvict?.(victimId, victimEntry.byteLength)
      evicted += 1
    }
    return evicted
  }

  clear(): void {
    for (const font of this.builtins.values()) destroyObject(font)
    for (const entry of this.custom.values()) destroyObject(entry.font)
    this.builtins.clear()
    this.custom.clear()
    this.pins.clear()
    this.customBytesTotal = 0
  }

  *values(): IterableIterator<TFont> {
    yield* this.builtins.values()
    for (const entry of this.custom.values()) yield entry.font
  }

  *entries(): IterableIterator<[string, TFont]> {
    yield* this.builtins.entries()
    for (const [fontId, entry] of this.custom.entries()) yield [fontId, entry.font]
  }

  [Symbol.iterator](): IterableIterator<[string, TFont]> {
    return this.entries()
  }
}
