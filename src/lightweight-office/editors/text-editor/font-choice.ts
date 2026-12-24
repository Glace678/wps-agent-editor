import type { SystemFontFace } from '../../utils/system-fonts'

export type NotepadFace = Pick<SystemFontFace, 'faceName' | 'weight' | 'style' | 'stretch'>

export function notepadFaceValue(face: NotepadFace): string {
  return `${face.weight}|${face.style}|${face.stretch}|${encodeURIComponent(face.faceName)}`
}

export function preferredNotepadFace(faces: SystemFontFace[], current?: NotepadFace): SystemFontFace | undefined {
  if (current) {
    const exact = faces.find(face => face.faceName === current.faceName && face.weight === current.weight
      && face.style === current.style && face.stretch === current.stretch)
    if (exact) return exact
  }
  return faces.find(face => face.weight === 400 && face.style === 'normal' && face.stretch === 5) ?? faces[0]
}
