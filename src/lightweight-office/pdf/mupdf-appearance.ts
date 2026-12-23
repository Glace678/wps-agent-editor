import type { PdfFontDescriptor, PdfTextAnnotationRecord, PdfTextSpan } from './mupdf-protocol'
import { PDF_TEXT_WRAP_TOLERANCE } from './pdf-text-paragraphs'
import { BUILTIN_PDF_FONTS, MAX_FONT_BYTES } from './worker/wae-limits'
import { destroyObject, withPdfHandles } from './worker/handles'
import { PdfWorkerError, mupdf, type OpenDocumentState } from './mupdf-engine'
import { denormalizeRect, normalizeRect, pageBounds } from './mupdf-geometry'
import { writeMetadata } from './mupdf-annotations'

function colorComponents(value: string): [number, number, number] {
  const match = /^#([0-9a-f]{6})$/i.exec(value)
  if (!match) return [0, 0, 0]
  const number = Number.parseInt(match[1], 16)
  return [
    ((number >> 16) & 0xff) / 255,
    ((number >> 8) & 0xff) / 255,
    (number & 0xff) / 255,
  ]
}

function loadFont(
  state: OpenDocumentState,
  descriptor: PdfFontDescriptor,
  fontData?: ArrayBuffer,
): InstanceType<typeof mupdf.Font> {
  const cached = state.fonts.get(descriptor.fontId)
  if (cached) return cached

  let font: InstanceType<typeof mupdf.Font>
  if (descriptor.fontId.startsWith('builtin:')) {
    const name = descriptor.fontId.slice('builtin:'.length)
    if (!BUILTIN_PDF_FONTS.has(name)) {
      throw new PdfWorkerError('invalid-font', 'The PDF annotation uses an unsupported built-in font')
    }
    font = new mupdf.Font(name)
  } else {
    if (!fontData || fontData.byteLength === 0) {
      throw new PdfWorkerError('font-data-required', 'The selected font has not been loaded')
    }
    if (fontData.byteLength > MAX_FONT_BYTES) {
      throw new PdfWorkerError('font-too-large', 'The selected font exceeds 32 MiB')
    }
    font = new mupdf.Font(descriptor.familyName, fontData, descriptor.faceIndex)
  }
  state.fonts.set(descriptor.fontId, font)
  return font
}

function glyphAdvance(font: InstanceType<typeof mupdf.Font>, text: string, fontSize: number): number {
  let width = 0
  for (const character of text) {
    const glyph = font.encodeCharacter(character)
    width += Math.max(font.advanceGlyph(glyph), 0.25) * fontSize
  }
  return width
}

function wrapText(
  font: InstanceType<typeof mupdf.Font>,
  text: string,
  fontSize: number,
  maxWidth: number,
  firstLineIndent = 0,
  wrapWords = false,
): string[] {
  const lines: string[] = []
  for (const paragraph of text.replaceAll('\r\n', '\n').split('\n')) {
    if (!paragraph) {
      lines.push('')
      continue
    }
    let line = ''
    // F10: maintain the current line's width incrementally instead of
    // re-measuring the whole candidate per character (was O(n^2) calls into
    // encodeCharacter/advanceGlyph on long paragraphs).
    let lineWidth = 0
    for (const character of paragraph) {
      const charWidth = glyphAdvance(font, character, fontSize)
      const availableWidth = Math.max(1, maxWidth - (lines.length === 0 ? firstLineIndent : 0))
      if (line && lineWidth + charWidth > availableWidth + PDF_TEXT_WRAP_TOLERANCE) {
        const candidate = line + character
        const breakAt = wrapWords ? candidate.lastIndexOf(' ') : -1
        if (breakAt > 0) {
          lines.push(candidate.slice(0, breakAt))
          line = candidate.slice(breakAt + 1)
          // The new `line` is the trailing word only; each character is
          // re-measured at most once across successive word breaks, so the
          // whole wrap stays linear in the paragraph length.
          lineWidth = glyphAdvance(font, line, fontSize)
        } else {
          lines.push(line)
          line = character
          lineWidth = charWidth
        }
      } else {
        line += character
        lineWidth += charWidth
      }
    }
    lines.push(line)
  }
  return lines
}

export function applyTextAppearance(
  state: OpenDocumentState,
  page: InstanceType<typeof mupdf.PDFPage>,
  annotation: InstanceType<typeof mupdf.PDFAnnotation>,
  record: PdfTextAnnotationRecord,
  fontData?: ArrayBuffer,
): void {
  const bounds = pageBounds(page)
  const rect = denormalizeRect(page, record.rect)
  let width = Math.max(1, rect[2] - rect[0])
  let height = Math.max(1, rect[3] - rect[1])
  const fontSize = Math.min(Math.max(record.fontSize, 0.1), 288)
  const defaultColor = colorComponents(record.color)
  const font = loadFont(state, record.font, fontData)
  const padding = record.baseline === undefined ? Math.min(4, width / 8, height / 8) : 0
  const lineHeight = record.lineHeight ?? fontSize * 1.2
  const firstLineIndent = record.firstLineIndent ?? 0
  const isBodySingleLine = record.baseline !== undefined && !record.paragraph
  const logicalParas = record.text.replaceAll('\r\n', '\n').split('\n')
  const rawLines: string[] = []
  const visualSpans: PdfTextSpan[][] = []
  const sliceLineSpans = (para: string, spans: PdfTextSpan[] | undefined, wrapped: string[]) => {
    if (!spans?.length) {
      wrapped.forEach((line) => visualSpans.push([{ text: line, color: record.color }]))
      return
    }
    const charMeta: Array<{ color: string; spaceWidthPt?: number }> = []
    for (const sp of spans) {
      const c = sp.color ?? record.color
      if (sp.spaceWidthPt && sp.text === ' ') {
        charMeta.push({ color: c, spaceWidthPt: sp.spaceWidthPt })
      } else {
        for (const _ of sp.text) charMeta.push({ color: c })
      }
    }
    let pos = 0
    for (const line of wrapped) {
      const idx = para.indexOf(line, pos)
      const start = idx >= 0 ? idx : pos
      const out: PdfTextSpan[] = []
      let ci = start
      for (const ch of line) {
        const meta = charMeta[ci] ?? { color: record.color }
        const prev = out[out.length - 1]
        if (!meta.spaceWidthPt && prev && !prev.spaceWidthPt && prev.color === meta.color) {
          prev.text += ch
        } else {
          out.push(meta.spaceWidthPt ? { text: ch, color: meta.color, spaceWidthPt: meta.spaceWidthPt } : { text: ch, color: meta.color })
        }
        ci += 1
      }
      visualSpans.push(out.length > 0 ? out : [{ text: line, color: record.color }])
      pos = ci
    }
  }
  if (isBodySingleLine) {
    logicalParas.forEach((para, idx) => {
      rawLines.push(para)
      visualSpans.push(record.lineSpans?.[idx]?.length ? record.lineSpans[idx] : [{ text: para, color: record.color }])
    })
    const neededWidth = rawLines.reduce((max, line, idx) => (
      Math.max(max, glyphAdvance(font, line, fontSize) + (idx === 0 ? firstLineIndent : 0) + 2)
    ), width)
    const maxPageWidth = Math.max(width, bounds[2] - rect[0] - 2)
    width = Math.min(maxPageWidth, Math.max(width, neededWidth))
    rect[2] = rect[0] + width
  } else {
    logicalParas.forEach((para, idx) => {
      const wrapped = wrapText(
        font,
        para,
        fontSize,
        Math.max(1, width - padding * 2),
        idx === 0 ? firstLineIndent : 0,
        record.paragraph,
      )
      wrapped.forEach((line) => rawLines.push(line))
      sliceLineSpans(para, record.lineSpans?.[idx], wrapped)
    })
  }
  if (record.baseline !== undefined && rawLines.length > 1) {
    const neededHeight = (record.baseline ?? fontSize) + (rawLines.length - 1) * lineHeight + fontSize * 0.45
    const maxPageHeight = Math.max(height, bounds[3] - rect[1] - 2)
    height = Math.min(maxPageHeight, Math.max(height, neededHeight))
    rect[3] = rect[1] + height
  }
  const normalizedRect = normalizeRect(page, rect)
  const storedRecord: PdfTextAnnotationRecord = { ...record, rect: normalizedRect }
  const fallbackFont = [...state.fonts.values()].find((candidate) => candidate !== font)
  const resolveCharFont = (ch: string) => (
    font.encodeCharacter(ch) !== 0 || !fallbackFont || fallbackFont.encodeCharacter(ch) === 0
      ? font
      : fallbackFont
  )
  withPdfHandles((own) => {
    const displayList = own(new mupdf.DisplayList([0, 0, width, height]))
    const device = own(new mupdf.DisplayListDevice(displayList))
    const clip = own(new mupdf.Path())
    clip.rect(0, 0, width, height)
    device.clipPath(clip, false, mupdf.Matrix.identity)
    let baseline = record.baseline ?? padding + fontSize
    for (const [lineIndex, line] of rawLines.entries()) {
      if (record.baseline === undefined && baseline > height - padding + fontSize * 0.25) break
      const firstLineExtra = lineIndex === 0 ? firstLineIndent : 0
      const lineAdv = glyphAdvance(font, line, fontSize)
      let left = record.align === 'right'
        ? width - padding - lineAdv - firstLineExtra
        : record.align === 'center'
          ? padding + (width - padding * 2 - lineAdv) / 2 - firstLineExtra
          : padding + firstLineExtra
      const spans: PdfTextSpan[] = visualSpans[lineIndex]?.length
        ? visualSpans[lineIndex]
        : [{ text: line, color: record.color }]
      const track = record.letterSpacingPt ?? 0
      let cursorX = left
      for (const span of spans) {
        if (!span.text) continue
        if (span.spaceWidthPt && span.text === ' ') {
          cursorX += span.spaceWidthPt + track
          continue
        }
        const spanColor = span.color ? colorComponents(span.color) : defaultColor
        if (track !== 0) {
          for (const ch of span.text) {
            const cf = resolveCharFont(ch)
            const textObj = new mupdf.Text()
            try {
              textObj.showString(cf, [fontSize, 0, 0, -fontSize, cursorX, baseline], ch)
              device.fillText(textObj, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, spanColor, 1)
            } finally {
              destroyObject(textObj)
            }
            cursorX += glyphAdvance(cf, ch, fontSize) + track
          }
          continue
        }
        let seg = ''
        let segFont = font
        const flushSeg = () => {
          if (!seg) return
          const textObj = new mupdf.Text()
          try {
            textObj.showString(segFont, [fontSize, 0, 0, -fontSize, cursorX, baseline], seg)
            device.fillText(textObj, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, spanColor, 1)
          } finally {
            destroyObject(textObj)
          }
          cursorX += glyphAdvance(segFont, seg, fontSize)
          seg = ''
        }
        for (const ch of span.text) {
          const cf = resolveCharFont(ch)
          if (cf !== segFont && seg) flushSeg()
          segFont = cf
          seg += ch
        }
        flushSeg()
      }
      if (record.underline && line) {
        withPdfHandles((ownLine) => {
          const path = ownLine(new mupdf.Path())
          const lineWidth = Math.max(0, Math.min(cursorX - left, width - padding - left))
          path.moveTo(left, baseline + Math.max(1, fontSize * 0.08))
          path.lineTo(left + lineWidth, baseline + Math.max(1, fontSize * 0.08))
          const stroke = ownLine(new mupdf.StrokeState({
            lineCap: 'Butt',
            lineJoin: 'Miter',
            lineWidth: Math.max(0.6, fontSize / 18),
            miterLimit: 10,
          }))
          device.strokePath(path, stroke, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, defaultColor, 1)
        })
      }
      baseline += lineHeight
    }
    device.popClip()
    device.close()
    annotation.setRect(rect)
    annotation.setContents(record.text)
    annotation.setBorderWidth(0)
    annotation.setDefaultAppearance('Helvetica', fontSize, defaultColor)
    annotation.setFlags(annotation.getFlags() | mupdf.PDFAnnotation.IS_PRINT)
    annotation.setModificationDate(new Date())
    annotation.update()
    writeMetadata(state, annotation, storedRecord)
    annotation.setAppearanceFromDisplayList(
      null,
      null,
      mupdf.Matrix.translate(rect[0], rect[1]),
      displayList,
    )
  })
}
