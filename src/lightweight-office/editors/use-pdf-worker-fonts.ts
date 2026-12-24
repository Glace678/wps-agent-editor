import { useCallback, useRef } from 'react'
import { desktopApi } from '@/platform'
import { PDF_BASE_FONT } from '../pdf/pdf-messages'
import type { PdfFontDescriptor } from '../pdf/mupdf-protocol'
import { standaloneBuffer } from '../pdf/pdf-viewer-utils'
import { normalizeSystemFontFamilyName, type SystemFontFace } from '../utils/system-fonts'

export function usePdfWorkerFonts(eligibleFontFaces: SystemFontFace[]) {
  const loadedWorkerFontsRef = useRef(new Set<string>())
  const fontBytesRef = useRef(new Map<string, Promise<Uint8Array>>())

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

  const fontTransfer = useCallback(async (font: PdfFontDescriptor): Promise<ArrayBuffer | undefined> => {
    if (font.fontId.startsWith('builtin:') || loadedWorkerFontsRef.current.has(font.fontId)) return undefined
    let request = fontBytesRef.current.get(font.fontId)
    if (!request) {
      request = desktopApi.documents.readFont(font.fontId)
      fontBytesRef.current.set(font.fontId, request)
      // 失败后移出缓存，允许后续重试（对齐 MuPdfClient.loadTextLayer 的失败处理）
      request.catch(() => {
        if (fontBytesRef.current.get(font.fontId) === request) fontBytesRef.current.delete(font.fontId)
      })
    }
    return standaloneBuffer(await request)
  }, [])
  return { selectFontFace, fontTransfer, loadedWorkerFontsRef, fontBytesRef }
}
