import { useCallback, useMemo } from 'react'
import { desktopApi } from '@/platform'
import { PDF_BASE_FONT } from '../pdf/pdf-messages'
import { createWorkerFontTransfer } from '../pdf/worker-font-transfer'
import { normalizeSystemFontFamilyName, type SystemFontFace } from '../utils/system-fonts'

export function usePdfWorkerFonts(eligibleFontFaces: SystemFontFace[]) {
  const withWorkerFont = useMemo(() => createWorkerFontTransfer(id => desktopApi.documents.readFont(id)), [])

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

  return { selectFontFace, withWorkerFont }
}
