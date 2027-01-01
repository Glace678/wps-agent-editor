import type { PdfAuxFontPayload, PdfFontDescriptor, PdfImageAnnotationRecord, PdfRotation, PdfTextAlign, PdfTextAnnotationRecord, PdfTextSpan } from './mupdf-protocol'
import { PDF_TEXT_WRAP_TOLERANCE } from './pdf-text-paragraphs'
import { BUILTIN_PDF_FONTS, MAX_FONT_BYTES } from './worker/wae-limits'
import { destroyObject, withPdfHandles } from './worker/handles'
import { PdfWorkerError, mupdf, type OpenDocumentState } from './mupdf-engine'
import { denormalizeRect, getPageRotation, normalizeRect, pageBounds } from './mupdf-geometry'
import { readWaeRecord, writeMetadata } from './mupdf-annotations'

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
  if (cached) {
    if (!state.fontDescriptors.has(descriptor.fontId)) state.fontDescriptors.set(descriptor.fontId, descriptor)
    return cached
  }

  let font: InstanceType<typeof mupdf.Font>
  let byteLength = 0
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
    byteLength = fontData.byteLength
    font = new mupdf.Font(descriptor.familyName, fontData, descriptor.faceIndex)
  }
  state.fonts.set(descriptor.fontId, font, byteLength)
  state.fontDescriptors.set(descriptor.fontId, descriptor)
  return font
}

function resolveStyledBaseFont(
  state: OpenDocumentState,
  primary: InstanceType<typeof mupdf.Font>,
  primaryDescriptor: PdfFontDescriptor,
  bold: boolean,
  italic: boolean,
): InstanceType<typeof mupdf.Font> {
  const primaryBold = primaryDescriptor.weight >= 700
  const primaryItalic = primaryDescriptor.style !== 'normal'
  if (bold === primaryBold && italic === primaryItalic) return primary
  if (primaryDescriptor.fontId.startsWith('builtin:Helvetica')) {
    const name = bold && italic
      ? 'Helvetica-BoldOblique'
      : bold
        ? 'Helvetica-Bold'
        : italic
          ? 'Helvetica-Oblique'
          : 'Helvetica'
    return loadFont(state, {
      fontId: `builtin:${name}`,
      familyName: 'Helvetica',
      faceIndex: 0,
      weight: bold ? 700 : 400,
      style: italic ? 'oblique' : 'normal',
    })
  }
  const familyKey = primaryDescriptor.familyName.trim().toLowerCase()
  let bestFont: InstanceType<typeof mupdf.Font> | undefined
  let bestScore = Infinity
  for (const [fontId, desc] of state.fontDescriptors) {
    if (desc.familyName.trim().toLowerCase() !== familyKey) continue
    const candidate = state.fonts.get(fontId)
    if (!candidate) continue
    const score = Math.abs(desc.weight - (bold ? 700 : 400)) + (Number((desc.style !== 'normal') !== italic) * 1_000)
    if (score < bestScore) {
      bestScore = score
      bestFont = candidate
    }
  }
  return bestFont ?? primary
}

export function glyphAdvance(font: InstanceType<typeof mupdf.Font>, text: string, fontSize: number): number {
  let width = 0
  for (const character of text) {
    const glyph = font.encodeCharacter(character)
    const adv = font.advanceGlyph(glyph)
    width += (Number.isFinite(adv) && adv >= 0 ? adv : 0.25) * fontSize
  }
  return width
}

export function wrapText(
  measureChar: (character: string, index: number) => number,
  text: string,
  maxWidth: number,
  firstLineIndent = 0,
  wrapWords = false,
  track = 0,
): string[] {
  const lines: string[] = []
  const paragraphs = text.replaceAll('\r\n', '\n').split('\n')
  let baseIndex = 0
  for (const paragraph of paragraphs) {
    if (!paragraph) {
      lines.push('')
      baseIndex += 1
      continue
    }
    const paraChars = Array.from(paragraph)
    // Cache per-code-point widths so word-break re-measurement stays linear in
    // paragraph length and uses each character's exact span-aware advance.
    const widths: number[] = new Array(paraChars.length)
    let lineStart = 0
    let lineLength = 0
    let lineWidth = 0
    for (let i = 0; i < paraChars.length; i += 1) {
      const character = paraChars[i]
      const charWidth = measureChar(character, baseIndex + i)
      widths[i] = charWidth
      const nextDelta = lineLength > 0 ? charWidth + track : charWidth
      const availableWidth = Math.max(1, maxWidth - (lines.length === 0 ? firstLineIndent : 0))
      if (lineLength > 0 && lineWidth + nextDelta > availableWidth + PDF_TEXT_WRAP_TOLERANCE) {
        let breakAt = -1
        if (wrapWords) {
          for (let j = i; j > lineStart; j -= 1) {
            if (paraChars[j] === ' ') {
              breakAt = j
              break
            }
          }
        }
        if (breakAt > lineStart) {
          lines.push(paraChars.slice(lineStart, breakAt).join(''))
          lineStart = breakAt + 1
          lineLength = i - breakAt
          lineWidth = 0
          for (let j = lineStart; j <= i; j += 1) {
            lineWidth += widths[j]
          }
          if (track !== 0 && lineLength > 1) {
            lineWidth += track * (lineLength - 1)
          }
        } else {
          lines.push(paraChars.slice(lineStart, i).join(''))
          lineStart = i
          lineLength = 1
          lineWidth = charWidth
        }
      } else {
        lineLength += 1
        lineWidth += nextDelta
      }
    }
    lines.push(paraChars.slice(lineStart).join(''))
    baseIndex += paraChars.length + 1
  }
  return lines
}

export function expandAxisRange(
  start: number,
  end: number,
  targetSpan: number,
  align: PdfTextAlign | undefined,
  minBound: number,
  maxBound: number,
  forward: boolean,
): [number, number] {
  const currentSpan = Math.max(1, end - start)
  if (align === 'right') {
    if (forward) {
      const nextStart = Math.max(minBound, end - targetSpan)
      const nextEnd = Math.min(maxBound, Math.max(end, nextStart + targetSpan))
      return [nextStart, nextEnd]
    }
    const nextEnd = Math.min(maxBound, start + targetSpan)
    const nextStart = Math.max(minBound, Math.min(start, nextEnd - targetSpan))
    return [nextStart, nextEnd]
  }
  if (align === 'center') {
    const center = (start + end) / 2
    const maxSpan = Math.max(currentSpan, maxBound - minBound)
    const targetW = Math.min(maxSpan, targetSpan)
    let nextStart = center - targetW / 2
    let nextEnd = center + targetW / 2
    if (nextStart < minBound) {
      nextEnd = Math.min(maxBound, nextEnd + (minBound - nextStart))
      nextStart = minBound
    }
    if (nextEnd > maxBound) {
      nextStart = Math.max(minBound, nextStart - (nextEnd - maxBound))
      nextEnd = maxBound
    }
    return [nextStart, nextEnd]
  }
  if (forward) {
    const maxSpan = Math.max(currentSpan, maxBound - start)
    const nextSpan = Math.min(maxSpan, Math.max(currentSpan, targetSpan))
    return [start, start + nextSpan]
  }
  const maxSpan = Math.max(currentSpan, end - minBound)
  const nextSpan = Math.min(maxSpan, Math.max(currentSpan, targetSpan))
  return [end - nextSpan, end]
}

export function buildAppearanceMatrix(
  page: InstanceType<typeof mupdf.PDFPage>,
  rect: [number, number, number, number],
  appearanceRotation?: PdfRotation,
): [number, number, number, number, number, number] {
  const rotation = appearanceRotation ?? getPageRotation(page)
  const translateMatrix = mupdf.Matrix.translate(rect[0], rect[1])
  return rotation !== 0
    ? mupdf.Matrix.concat(mupdf.Matrix.rotate(rotation), translateMatrix)
    : translateMatrix
}

export function applyTextAppearance(
  state: OpenDocumentState,
  page: InstanceType<typeof mupdf.PDFPage>,
  annotation: InstanceType<typeof mupdf.PDFAnnotation>,
  record: PdfTextAnnotationRecord,
  fontData?: ArrayBuffer,
  auxFonts?: PdfAuxFontPayload[],
): void {
  const bounds = pageBounds(page)
  const rect = denormalizeRect(page, record.rect)
  const pageRotation = getPageRotation(page)
  const appearanceRotation = record.appearanceRotation ?? pageRotation
  const relativeDelta = (((pageRotation - appearanceRotation) % 360) + 360) % 360 as PdfRotation
  const swapped = relativeDelta === 90 || relativeDelta === 270
  let width = Math.max(1, swapped ? rect[3] - rect[1] : rect[2] - rect[0])
  let height = Math.max(1, swapped ? rect[2] - rect[0] : rect[3] - rect[1])
  const fontSize = Math.min(Math.max(record.fontSize, 0.1), 288)
  const defaultColor = colorComponents(record.color)
  const pinnedFontIds: string[] = []
  const pinFont = (fontId: string) => {
    state.fonts.pin(fontId)
    pinnedFontIds.push(fontId)
  }
  try {
    pinFont(record.font.fontId)
    const font = loadFont(state, record.font, fontData)
    if (auxFonts) {
      for (const aux of auxFonts) {
        if (state.fonts.has(aux.descriptor.fontId) || aux.descriptor.fontId.startsWith('builtin:') || (aux.data && aux.data.byteLength > 0)) {
          pinFont(aux.descriptor.fontId)
          try {
            loadFont(state, aux.descriptor, aux.data)
          } catch (error) {
            console.warn('Could not load auxiliary PDF font', aux.descriptor.fontId, error)
          }
        }
      }
    }
    const baseBold = record.font.weight >= 700
    const baseItalic = record.font.style !== 'normal'
    const padding = record.baseline === undefined ? Math.min(4, width / 8, height / 8) : 0
    const lineHeight = record.lineHeight ?? fontSize * 1.2
    const firstLineIndent = record.align === 'right' || record.align === 'center' ? 0 : (record.firstLineIndent ?? 0)
    const isBodySingleLine = record.baseline !== undefined && !record.paragraph
    const track = record.letterSpacingPt ?? 0
    const logicalParas = record.text.replaceAll('\r\n', '\n').split('\n')
    const rawLines: string[] = []
    const visualSpans: PdfTextSpan[][] = []
    type CharStyleMeta = { color: string; bold: boolean; italic: boolean; spaceWidthPt?: number }
    const buildParaCharMeta = (spans: PdfTextSpan[] | undefined): CharStyleMeta[] | undefined => {
      if (!spans?.length) return undefined
      const charMeta: CharStyleMeta[] = []
      for (const sp of spans) {
        const c = sp.color ?? record.color
        const b = sp.bold ?? baseBold
        const it = sp.italic ?? baseItalic
        if (sp.spaceWidthPt && Number.isFinite(sp.spaceWidthPt) && sp.spaceWidthPt > 0 && sp.text === ' ') {
          charMeta.push({ color: c, bold: b, italic: it, spaceWidthPt: sp.spaceWidthPt })
        } else {
          for (const _ of sp.text) charMeta.push({ color: c, bold: b, italic: it })
        }
      }
      return charMeta
    }
    const sliceLineSpans = (para: string, charMeta: CharStyleMeta[] | undefined, wrapped: string[]) => {
      if (!charMeta?.length) {
        wrapped.forEach((line) => visualSpans.push([{ text: line, color: record.color, bold: baseBold, italic: baseItalic }]))
        return
      }
      const paraChars = Array.from(para)
      const findCodePointStart = (lineChars: string[], from: number): number => {
        if (lineChars.length === 0) return from
        outer: for (let i = from; i <= paraChars.length - lineChars.length; i += 1) {
          for (let j = 0; j < lineChars.length; j += 1) {
            if (paraChars[i + j] !== lineChars[j]) continue outer
          }
          return i
        }
        return from
      }
      let pos = 0
      for (const line of wrapped) {
        const lineChars = Array.from(line)
        const start = findCodePointStart(lineChars, pos)
        const out: PdfTextSpan[] = []
        let ci = start
        for (const ch of lineChars) {
          const meta = charMeta[ci] ?? { color: record.color, bold: baseBold, italic: baseItalic }
          const prev = out[out.length - 1]
          if (
            !meta.spaceWidthPt
            && prev
            && !prev.spaceWidthPt
            && prev.color === meta.color
            && prev.bold === meta.bold
            && prev.italic === meta.italic
          ) {
            prev.text += ch
          } else {
            out.push(
              meta.spaceWidthPt
                ? { text: ch, color: meta.color, bold: meta.bold, italic: meta.italic, spaceWidthPt: meta.spaceWidthPt }
                : { text: ch, color: meta.color, bold: meta.bold, italic: meta.italic },
            )
          }
          ci += 1
        }
        visualSpans.push(out.length > 0 ? out : [{ text: line, color: record.color, bold: baseBold, italic: baseItalic }])
        pos = ci
      }
    }
    const resolveCharFont = (ch: string, bold = baseBold, italic = baseItalic) => {
      const desired = resolveStyledBaseFont(state, font, record.font, bold, italic)
      if (desired.encodeCharacter(ch) !== 0) return desired
      let fallbackAny: InstanceType<typeof mupdf.Font> | undefined
      for (const [fontId, candidate] of state.fonts) {
        if (candidate === desired) continue
        if (candidate.encodeCharacter(ch) === 0) continue
        const desc = state.fontDescriptors.get(fontId)
        if (desc && (desc.weight >= 700) === bold && (desc.style !== 'normal') === italic) {
          return candidate
        }
        fallbackAny ??= candidate
      }
      return fallbackAny ?? desired
    }
    const measureVisualLineWidth = (spans: PdfTextSpan[]): number => {
      let adv = 0
      let glyphCount = 0
      for (const span of spans) {
        if (!span.text) continue
        if (span.spaceWidthPt && span.text === ' ') {
          adv += span.spaceWidthPt
          glyphCount += 1
          continue
        }
        const spanBold = span.bold ?? baseBold
        const spanItalic = span.italic ?? baseItalic
        for (const ch of span.text) {
          const cf = resolveCharFont(ch, spanBold, spanItalic)
          adv += glyphAdvance(cf, ch, fontSize)
          glyphCount += 1
        }
      }
      if (track !== 0 && glyphCount > 1) adv += track * (glyphCount - 1)
      return adv
    }
    if (isBodySingleLine) {
      logicalParas.forEach((para, idx) => {
        rawLines.push(para)
        visualSpans.push(record.lineSpans?.[idx]?.length ? record.lineSpans[idx] : [{ text: para, color: record.color, bold: baseBold, italic: baseItalic }])
      })
      const neededWidth = rawLines.reduce((max, _line, idx) => (
        Math.max(max, measureVisualLineWidth(visualSpans[idx]) + (idx === 0 ? firstLineIndent : 0) + 2)
      ), width)
      if (neededWidth > width) {
        if (relativeDelta === 0 || relativeDelta === 180) {
          const [nextLeft, nextRight] = expandAxisRange(
            rect[0],
            rect[2],
            neededWidth,
            record.align,
            bounds[0] + 2,
            bounds[2] - 2,
            relativeDelta === 0,
          )
          rect[0] = nextLeft
          rect[2] = nextRight
          width = Math.max(1, rect[2] - rect[0])
        } else {
          const [nextTop, nextBottom] = expandAxisRange(
            rect[1],
            rect[3],
            neededWidth,
            record.align,
            bounds[1] + 2,
            bounds[3] - 2,
            relativeDelta === 90,
          )
          rect[1] = nextTop
          rect[3] = nextBottom
          width = Math.max(1, rect[3] - rect[1])
        }
      }
    } else {
      logicalParas.forEach((para, idx) => {
        const charMeta = buildParaCharMeta(record.lineSpans?.[idx])
        const measureWrapChar = (ch: string, charIndex: number) => {
          const meta = charMeta?.[charIndex]
          if (meta?.spaceWidthPt && ch === ' ') return meta.spaceWidthPt
          const bold = meta ? meta.bold : baseBold
          const italic = meta ? meta.italic : baseItalic
          return glyphAdvance(resolveCharFont(ch, bold, italic), ch, fontSize)
        }
        const wrapped = wrapText(
          measureWrapChar,
          para,
          Math.max(1, width - padding * 2),
          idx === 0 ? firstLineIndent : 0,
          record.paragraph,
          track,
        )
        wrapped.forEach((line) => rawLines.push(line))
        sliceLineSpans(para, charMeta, wrapped)
      })
    }
    if (rawLines.length > 0) {
      const neededHeight = record.baseline !== undefined
        ? (rawLines.length > 1 ? record.baseline + (rawLines.length - 1) * lineHeight + fontSize * 0.45 : height)
        : padding * 2 + fontSize + Math.max(0, rawLines.length - 1) * lineHeight + fontSize * 0.35
      if (neededHeight > height) {
        if (relativeDelta === 0) {
          const maxPageHeight = Math.max(height, bounds[3] - rect[1] - 2)
          height = Math.min(maxPageHeight, neededHeight)
          rect[3] = rect[1] + height
        } else if (relativeDelta === 90) {
          const maxSpan = Math.max(height, rect[2] - bounds[0] - 2)
          height = Math.min(maxSpan, neededHeight)
          rect[0] = rect[2] - height
        } else if (relativeDelta === 180) {
          const maxSpan = Math.max(height, rect[3] - bounds[1] - 2)
          height = Math.min(maxSpan, neededHeight)
          rect[1] = rect[3] - height
        } else {
          const maxSpan = Math.max(height, bounds[2] - rect[0] - 2)
          height = Math.min(maxSpan, neededHeight)
          rect[2] = rect[0] + height
        }
      }
    }
    const normalizedRect = normalizeRect(page, rect)
    const storedRecord: PdfTextAnnotationRecord = {
      ...record,
      rect: normalizedRect,
      appearanceRotation,
    }
    withPdfHandles((own) => {
      const displayList = own(new mupdf.DisplayList([0, 0, width, height]))
      const device = own(new mupdf.DisplayListDevice(displayList))
      const clip = own(new mupdf.Path())
      clip.rect(0, 0, width, height)
      device.clipPath(clip, false, mupdf.Matrix.identity)
      let baseline = record.baseline ?? padding + fontSize
      for (const [lineIndex, line] of rawLines.entries()) {
        if (lineIndex > 0 && record.baseline === undefined && baseline > height - padding + fontSize * 0.25) break
        const firstLineExtra = lineIndex === 0 ? firstLineIndent : 0
        const spans: PdfTextSpan[] = visualSpans[lineIndex]?.length
          ? visualSpans[lineIndex]
          : [{ text: line, color: record.color, bold: baseBold, italic: baseItalic }]
        const lineAdv = measureVisualLineWidth(spans)
        const left = record.align === 'right'
          ? width - padding - lineAdv
          : record.align === 'center'
            ? padding + (width - padding * 2 - lineAdv) / 2
            : padding + firstLineExtra
        let cursorX = left
        for (const span of spans) {
          if (!span.text) continue
          if (span.spaceWidthPt && span.text === ' ') {
            cursorX += span.spaceWidthPt + track
            continue
          }
          const spanColor = span.color ? colorComponents(span.color) : defaultColor
          const spanBold = span.bold ?? baseBold
          const spanItalic = span.italic ?? baseItalic
          if (track !== 0) {
            for (const ch of span.text) {
              const cf = resolveCharFont(ch, spanBold, spanItalic)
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
            const cf = resolveCharFont(ch, spanBold, spanItalic)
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
        buildAppearanceMatrix(page, rect, appearanceRotation),
        displayList,
      )
    })
  } finally {
    for (const fontId of pinnedFontIds) state.fonts.unpin(fontId)
    state.fonts.evictIfNeeded()
  }
}

export function applyStampAppearance(
  state: OpenDocumentState,
  page: InstanceType<typeof mupdf.PDFPage>,
  annotation: InstanceType<typeof mupdf.PDFAnnotation>,
  record: PdfImageAnnotationRecord,
  image: InstanceType<typeof mupdf.Image>,
): void {
  const rect = denormalizeRect(page, record.rect)
  const width = Math.max(1, rect[2] - rect[0])
  const height = Math.max(1, rect[3] - rect[1])
  const appearanceRotation = getPageRotation(page)
  const storedRecord: PdfImageAnnotationRecord = {
    ...record,
    rect: normalizeRect(page, rect),
    appearanceRotation,
  }
  withPdfHandles((own) => {
    const displayList = own(new mupdf.DisplayList([0, 0, width, height]))
    const device = own(new mupdf.DisplayListDevice(displayList))
    device.fillImage(image, mupdf.Matrix.scale(width, height), 1)
    device.close()
    annotation.setRect(rect)
    annotation.setFlags(annotation.getFlags() | mupdf.PDFAnnotation.IS_PRINT)
    annotation.setModificationDate(new Date())
    writeMetadata(state, annotation, storedRecord)
    annotation.setAppearanceFromDisplayList(
      null,
      null,
      buildAppearanceMatrix(page, rect, appearanceRotation),
      displayList,
    )
  })
}

function repositionAnnotationAppearance(
  state: OpenDocumentState,
  page: InstanceType<typeof mupdf.PDFPage>,
  annotation: InstanceType<typeof mupdf.PDFAnnotation>,
  record: PdfTextAnnotationRecord | PdfImageAnnotationRecord,
): void {
  const existing = record.appearanceRotation === undefined
    ? readWaeRecord(page, record.pageIndex, annotation, false)
    : null
  const appearanceRotation = record.appearanceRotation ?? existing?.appearanceRotation ?? getPageRotation(page)
  const rect = denormalizeRect(page, record.rect)
  const storedRecord: PdfTextAnnotationRecord | PdfImageAnnotationRecord = {
    ...record,
    rect: normalizeRect(page, rect),
    appearanceRotation,
  }
  withPdfHandles((own) => {
    const annotObj = own(annotation.getObject())
    const ap = own(annotObj.get('AP'))
    const normal = ap.isDictionary() ? own(ap.get('N')) : null
    let bbox: [number, number, number, number] | null = null
    let resources: InstanceType<typeof mupdf.PDFObject> | null = null
    let streamBuf: InstanceType<typeof mupdf.Buffer> | null = null
    if (normal && normal.isStream()) {
      const bboxObj = own(normal.get('BBox'))
      const resObj = own(normal.get('Resources'))
      if (bboxObj.isArray() && bboxObj.length === 4 && resObj.isDictionary()) {
        const coords: number[] = []
        for (let i = 0; i < 4; i += 1) {
          const item = own(bboxObj.get(i))
          if (!item.isNumber()) break
          coords.push(item.asNumber())
        }
        if (coords.length === 4) {
          bbox = [coords[0], coords[1], coords[2], coords[3]]
          resources = resObj
          streamBuf = own(normal.readStream())
        }
      }
    }

    annotation.setRect(rect)
    annotation.setModificationDate(new Date())
    if (bbox && resources && streamBuf) {
      annotation.setAppearance(
        null,
        null,
        buildAppearanceMatrix(page, rect, appearanceRotation),
        bbox,
        resources,
        streamBuf,
      )
    } else {
      annotation.update()
    }
    writeMetadata(state, annotation, storedRecord)
  })
}

export function updateStampAppearanceRect(
  state: OpenDocumentState,
  page: InstanceType<typeof mupdf.PDFPage>,
  annotation: InstanceType<typeof mupdf.PDFAnnotation>,
  record: PdfImageAnnotationRecord,
): void {
  repositionAnnotationAppearance(state, page, annotation, record)
}

export function updateTextAppearanceRect(
  state: OpenDocumentState,
  page: InstanceType<typeof mupdf.PDFPage>,
  annotation: InstanceType<typeof mupdf.PDFAnnotation>,
  record: PdfTextAnnotationRecord,
): void {
  repositionAnnotationAppearance(state, page, annotation, record)
}
