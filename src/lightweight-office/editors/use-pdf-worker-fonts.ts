import { useCallback, useEffect, useMemo } from 'react'
import { desktopApi } from '@/platform'
import { PDF_FONT_CACHE_BUDGETS, resolveCacheBudget } from '@/lib/memory-tier'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import type { PdfAuxFontPayload, PdfFontDescriptor, PdfTextAnnotationRecord } from '../pdf/mupdf-protocol'
import { findPdfCjkFallbackFont, hasCjkCharacters } from '../pdf/pdf-body-font'
import { PDF_BASE_FONT } from '../pdf/pdf-messages'
import { fontDescriptor } from '../pdf/pdf-viewer-utils'
import { createCachedFontReader, createWorkerFontTransfer } from '../pdf/worker-font-transfer'
import { isChineseFontFamily, normalizeSystemFontFamilyName, type SystemFontFace } from '../utils/system-fonts'

// Module-level memory-tier-scaled LRU: eliminates repeated 10–24 MiB CJK
// font IPC reads across PDF tab switches, reopens, and post-save reloads
// while trimming idle entries and scaling down on low-RAM machines.
const readCachedSystemFont = createCachedFontReader(id => desktopApi.documents.readFont(id), {
  getBudget: () => resolveCacheBudget(PDF_FONT_CACHE_BUDGETS),
})

let activePdfViewerCount = 0

/** Clear all cached raw system font bytes held for PDF worker transfers. */
export function clearCachedSystemFonts(): void {
  readCachedSystemFont.clear()
}

export function evictIdleCachedSystemFonts(maxAgeMs: number, now: number = Date.now()): number {
  return readCachedSystemFont.evictIdle(maxAgeMs, now)
}

/** Diagnostic snapshot of the module-level PDF system font byte cache. */
export function getCachedSystemFontStats(): {
  size: number
  totalBytes: number
  entries: number
  bytes: number
  activeViewers: number
} {
  return {
    size: readCachedSystemFont.size,
    totalBytes: readCachedSystemFont.totalBytes,
    entries: readCachedSystemFont.size,
    bytes: readCachedSystemFont.totalBytes,
    activeViewers: activePdfViewerCount,
  }
}

/**
 * Reference-count active PDF viewer mounts so the shared system font cache
 * stays warm across PDF-to-PDF tab switches and is cleared once the last
 * active PDF viewer unmounts.
 */
export function retainPdfFontCache(): () => void {
  activePdfViewerCount += 1
  let released = false
  return () => {
    if (released) return
    released = true
    activePdfViewerCount = Math.max(0, activePdfViewerCount - 1)
    if (activePdfViewerCount === 0) {
      clearCachedSystemFonts()
    }
  }
}

registerCacheEvictionParticipant({
  id: 'pdfWorkerFonts',
  evictIdle: evictIdleCachedSystemFonts,
  clear: clearCachedSystemFonts,
})

export function usePdfWorkerFonts(eligibleFontFaces: SystemFontFace[]) {
  useEffect(() => retainPdfFontCache(), [])
  const withWorkerFont = useMemo(() => createWorkerFontTransfer(readCachedSystemFont), [])

  const selectFontFace = useCallback((family: string, bold: boolean, italic: boolean): SystemFontFace => {
    const key = normalizeSystemFontFamilyName(family)
    const familyFaces = eligibleFontFaces.filter(
      (face) => normalizeSystemFontFamilyName(face.familyName) === key,
    )
    if (familyFaces.length === 0) return PDF_BASE_FONT
    const targetWeight = bold ? 700 : 400
    return [...familyFaces].sort((left, right) => {
      const leftItalic = left.style !== 'normal'
      const rightItalic = right.style !== 'normal'
      return Math.abs(left.weight - targetWeight) - Math.abs(right.weight - targetWeight)
        || Number(leftItalic !== italic) - Number(rightItalic !== italic)
    })[0]
  }, [eligibleFontFaces])

  const collectAuxFonts = useCallback((record: PdfTextAnnotationRecord): PdfFontDescriptor[] => {
    const seen = new Set<string>([record.font.fontId])
    const extras: PdfFontDescriptor[] = []
    const addFace = (face: SystemFontFace | null | undefined) => {
      if (!face || seen.has(face.fontId)) return
      seen.add(face.fontId)
      extras.push(fontDescriptor(face))
    }
    const baseBold = record.font.weight >= 700
    const baseItalic = record.font.style !== 'normal'
    if (hasCjkCharacters(record.text) && !isChineseFontFamily(record.font.familyName)) {
      addFace(findPdfCjkFallbackFont(eligibleFontFaces, record.font.weight, baseItalic))
    }
    if (record.lineSpans) {
      for (const row of record.lineSpans) {
        for (const span of row) {
          if (!span.text) continue
          const spanBold = span.bold ?? baseBold
          const spanItalic = span.italic ?? baseItalic
          if (spanBold !== baseBold || spanItalic !== baseItalic) {
            addFace(selectFontFace(record.font.familyName, spanBold, spanItalic))
          }
        }
      }
    }
    return extras
  }, [eligibleFontFaces, selectFontFace])

  const withWorkerTextFonts = useCallback(async <T,>(
    owner: object,
    record: PdfTextAnnotationRecord,
    apply: (primaryBytes?: ArrayBuffer, auxFonts?: PdfAuxFontPayload[]) => Promise<T>,
  ): Promise<T> => {
    const extras = collectAuxFonts(record)
    // Pre-fetch primary + auxiliary system fonts concurrently into the shared LRU
    // before handing off to per-worker installation tracking.
    const toPreload = [record.font.fontId, ...extras.map((item) => item.fontId)]
      .filter((fontId) => !fontId.startsWith('builtin:'))
    if (toPreload.length > 1) {
      await Promise.allSettled(toPreload.map((fontId) => readCachedSystemFont(fontId)))
    }
    return withWorkerFont(owner, record.font.fontId, (primaryBytes) => {
      if (extras.length === 0) return apply(primaryBytes)
      const collected: PdfAuxFontPayload[] = []
      const loadNext = (index: number): Promise<T> => {
        if (index >= extras.length) return apply(primaryBytes, collected)
        const descriptor = extras[index]
        return withWorkerFont(owner, descriptor.fontId, (bytes) => {
          collected.push(bytes ? { descriptor, data: bytes } : { descriptor })
          return loadNext(index + 1)
        })
      }
      return loadNext(0)
    })
  }, [collectAuxFonts, withWorkerFont])

  return { selectFontFace, withWorkerFont, withWorkerTextFonts }
}
