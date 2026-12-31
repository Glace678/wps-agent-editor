import { useEffect, useMemo, useRef, useState } from 'react'
import type { LanguageCode } from '@/lib/i18n'
import { safeStorage } from '@/lib/safe-storage'
import { createFallbackSystemFontFaces, getSystemFontFamilyNames, loadSystemFontFaces, type SystemFontFace } from '../utils/system-fonts'
import { notepadFaceValue, preferredNotepadFace, type NotepadFace } from './text-editor/font-choice'
import { readNumberSetting } from './text-editor/settings'

export const MIN_FONT_SIZE = 8
export const MAX_FONT_SIZE = 72
const FONT_SIZE_BOUNDS = { min: MIN_FONT_SIZE, max: MAX_FONT_SIZE } as const

function readFace(): NotepadFace {
  const style = safeStorage.get('notepad-font-style')
  return {
    weight: readNumberSetting('notepad-font-weight', 400),
    style: style === 'italic' || style === 'oblique' ? style : 'normal',
    stretch: readNumberSetting('notepad-font-stretch', 5),
    faceName: safeStorage.get('notepad-font-face-name') || 'Regular',
  }
}

function persistFace(face: NotepadFace) {
  safeStorage.set('notepad-font-weight', String(face.weight))
  safeStorage.set('notepad-font-style', face.style)
  safeStorage.set('notepad-font-stretch', String(face.stretch))
  safeStorage.set('notepad-font-face-name', face.faceName)
}

export function useNotepadFonts(language: LanguageCode) {
  const [fontFamily, setFamily] = useState(() => safeStorage.get('notepad-font-family') || 'Consolas')
  const [face, setFace] = useState(readFace)
  const [fontSize, setSize] = useState(() =>
    readNumberSetting('notepad-font-size', 11, FONT_SIZE_BOUNDS),
  )
  const notepadFontSizeRef = useRef(fontSize)
  const [fontSizeInput, setSizeInput] = useState(() => String(fontSize))
  const [systemFontFaces, setFaces] = useState(() => createFallbackSystemFontFaces(language))
  const latest = useRef({ family: fontFamily, face })
  latest.current = { family: fontFamily, face }
  notepadFontSizeRef.current = fontSize

  useEffect(() => {
    let active = true
    void loadSystemFontFaces(language).then(fonts => {
      if (!active || !fonts.length) return
      setFaces(fonts)
      const selection = latest.current
      const family = fonts.filter(candidate => candidate.familyName === selection.family)
      const next = preferredNotepadFace(family, selection.face)
      if (!next || notepadFaceValue(next) === notepadFaceValue(selection.face)) return
      setFace(next)
      persistFace(next)
    }, cause => {
      if (active) console.warn('[TextEditor] System font catalogue unavailable:', cause)
    })
    return () => { active = false }
  }, [language])

  const fontFamilies = useMemo(() => getSystemFontFamilyNames(systemFontFaces), [systemFontFaces])
  const selectedFontFaces = useMemo((): SystemFontFace[] => {
    const matches = systemFontFaces.filter(candidate => candidate.familyName === fontFamily)
    if (matches.length) return matches
    return [{ ...face, fontId: '', familyName: fontFamily, displayName: fontFamily, faceIndex: 0,
      embedding: 'unknown', subsetAllowed: false, outlineEmbeddingAllowed: false }]
  }, [systemFontFaces, fontFamily, face])

  function onFontFamilyChange(family: string) {
    const next = preferredNotepadFace(systemFontFaces.filter(candidate => candidate.familyName === family))
    setFamily(family)
    safeStorage.set('notepad-font-family', family)
    latest.current = { family, face: next ?? face }
    if (!next) return
    setFace(next)
    persistFace(next)
  }
  function onFontFaceChange(value: string) {
    const next = selectedFontFaces.find(candidate => notepadFaceValue(candidate) === value)
    if (!next) return
    latest.current = { family: fontFamily, face: next }
    setFace(next)
    persistFace(next)
  }
  function onFontSizeChange(value: string) {
    setSizeInput(value)
    const size = Number(value)
    if (!Number.isFinite(size) || size < MIN_FONT_SIZE || size > MAX_FONT_SIZE) return
    setSize(size)
    safeStorage.set('notepad-font-size', String(size))
  }
  return {
    fontFamily, fontSize, notepadFontSizeRef, fontSizeInput, fontFaceName: face.faceName, fontWeight: face.weight,
    fontStyle: face.style, fontStretch: face.stretch, fontFamilies, systemFontFaces, selectedFontFaces,
    onFontFamilyChange, onFontFaceChange, onFontSizeChange,
  }
}
