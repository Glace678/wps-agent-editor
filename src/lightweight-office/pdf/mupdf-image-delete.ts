import type { PdfNormalizedRect } from './mupdf-protocol'
import { destroyObject, withPdfHandles } from './worker/handles'
import { PdfWorkerError, mupdf, type OpenDocumentState } from './mupdf-engine'
import { denormalizeRect, pageBounds } from './mupdf-geometry'

type Matrix = [number, number, number, number, number, number]
type Rect = [number, number, number, number]

const IDENTITY_MATRIX: Matrix = [1, 0, 0, 1, 0, 0]

export type StashedAnnotationRunner = (
  state: OpenDocumentState,
  pageIndex: number,
  action: (page: InstanceType<typeof mupdf.PDFPage>) => void,
) => void

interface StreamSlice {
  streamObj: InstanceType<typeof mupdf.PDFObject>
  bytes: Uint8Array
  arrayIndex: number | null
}

interface CollectedPageStreams {
  kind: 'none' | 'single' | 'array'
  slices: StreamSlice[]
  arrayEntries: InstanceType<typeof mupdf.PDFObject>[]
}

interface ByteSpan {
  streamIndex: number
  start: number
  end: number
}

interface ImageCandidate {
  kind: 'xobject-image' | 'inline-image'
  spans: ByteSpan[]
  bbox: Rect
  isolatable: boolean
  order: number
}

type Token =
  | { type: 'number'; value: number; streamIndex: number; start: number; end: number }
  | { type: 'name'; value: string; streamIndex: number; start: number; end: number }
  | { type: 'operator'; value: string; streamIndex: number; start: number; end: number }
  | { type: 'other'; streamIndex: number; start: number; end: number }

function isWhitespace(byte: number): boolean {
  return byte === 0x00 || byte === 0x09 || byte === 0x0a || byte === 0x0c || byte === 0x0d || byte === 0x20
}

function isDelimiter(byte: number): boolean {
  return (
    byte === 0x28 || // (
    byte === 0x29 || // )
    byte === 0x3c || // <
    byte === 0x3e || // >
    byte === 0x5b || // [
    byte === 0x5d || // ]
    byte === 0x7b || // {
    byte === 0x7d || // }
    byte === 0x2f || // /
    byte === 0x25 // %
  )
}

function isPdfNumber(text: string): boolean {
  return /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(text)
}

function decodePdfName(bytes: Uint8Array, start: number, end: number): string {
  let out = ''
  for (let i = start; i < end; i += 1) {
    if (bytes[i] === 0x23 && i + 2 < end) {
      const hex = String.fromCharCode(bytes[i + 1], bytes[i + 2])
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out += String.fromCharCode(Number.parseInt(hex, 16))
        i += 2
        continue
      }
    }
    out += String.fromCharCode(bytes[i])
  }
  return out
}

function decodeAscii(bytes: Uint8Array, start: number, end: number): string {
  let out = ''
  for (let i = start; i < end; i += 1) {
    out += String.fromCharCode(bytes[i])
  }
  return out
}

function skipWhitespaceAndComments(bytes: Uint8Array, pos: number): number {
  const len = bytes.length
  while (pos < len) {
    const b = bytes[pos]
    if (isWhitespace(b)) {
      pos += 1
      continue
    }
    if (b === 0x25) {
      // Comment until CR or LF
      pos += 1
      while (pos < len && bytes[pos] !== 0x0a && bytes[pos] !== 0x0d) pos += 1
      continue
    }
    break
  }
  return pos
}

function skipLiteralString(bytes: Uint8Array, pos: number): number {
  const len = bytes.length
  pos += 1 // skip '('
  let depth = 1
  while (pos < len && depth > 0) {
    const b = bytes[pos]
    if (b === 0x5c) {
      // Backslash escape: skip next byte
      pos += 2
      continue
    }
    if (b === 0x28) depth += 1
    else if (b === 0x29) depth -= 1
    pos += 1
  }
  return Math.min(pos, len)
}

function skipHexString(bytes: Uint8Array, pos: number): number {
  const len = bytes.length
  pos += 1 // skip '<'
  while (pos < len && bytes[pos] !== 0x3e) pos += 1
  return Math.min(pos + 1, len)
}

function skipCompound(bytes: Uint8Array, pos: number, openKind: 'array' | 'dict'): number {
  const len = bytes.length
  pos += openKind === 'dict' ? 2 : 1
  let depth = 1
  while (pos < len && depth > 0) {
    pos = skipWhitespaceAndComments(bytes, pos)
    if (pos >= len) break
    const b = bytes[pos]
    if (b === 0x28) {
      pos = skipLiteralString(bytes, pos)
    } else if (b === 0x3c) {
      if (pos + 1 < len && bytes[pos + 1] === 0x3c) {
        if (openKind === 'dict') depth += 1
        pos += 2
      } else {
        pos = skipHexString(bytes, pos)
      }
    } else if (b === 0x3e && pos + 1 < len && bytes[pos + 1] === 0x3e) {
      if (openKind === 'dict') depth -= 1
      pos += 2
    } else if (b === 0x5b) {
      if (openKind === 'array') depth += 1
      pos += 1
    } else if (b === 0x5d) {
      if (openKind === 'array') depth -= 1
      pos += 1
    } else if (b === 0x2f) {
      pos += 1
      while (pos < len && !isWhitespace(bytes[pos]) && !isDelimiter(bytes[pos])) pos += 1
    } else {
      pos += 1
    }
  }
  return Math.min(pos, len)
}

function readNextToken(bytes: Uint8Array, startPos: number, streamIndex: number): { token: Token; nextPos: number } | null {
  const len = bytes.length
  const pos = skipWhitespaceAndComments(bytes, startPos)
  if (pos >= len) return null
  const b = bytes[pos]

  if (b === 0x28) {
    const end = skipLiteralString(bytes, pos)
    return { token: { type: 'other', streamIndex, start: pos, end }, nextPos: end }
  }
  if (b === 0x3c) {
    if (pos + 1 < len && bytes[pos + 1] === 0x3c) {
      const end = skipCompound(bytes, pos, 'dict')
      return { token: { type: 'other', streamIndex, start: pos, end }, nextPos: end }
    }
    const end = skipHexString(bytes, pos)
    return { token: { type: 'other', streamIndex, start: pos, end }, nextPos: end }
  }
  if (b === 0x5b) {
    const end = skipCompound(bytes, pos, 'array')
    return { token: { type: 'other', streamIndex, start: pos, end }, nextPos: end }
  }
  if (b === 0x2f) {
    let end = pos + 1
    while (end < len && !isWhitespace(bytes[end]) && !isDelimiter(bytes[end])) end += 1
    return {
      token: { type: 'name', value: decodePdfName(bytes, pos + 1, end), streamIndex, start: pos, end },
      nextPos: end,
    }
  }
  if (isDelimiter(b)) {
    return { token: { type: 'other', streamIndex, start: pos, end: pos + 1 }, nextPos: pos + 1 }
  }

  let end = pos + 1
  while (end < len && !isWhitespace(bytes[end]) && !isDelimiter(bytes[end])) end += 1
  const text = decodeAscii(bytes, pos, end)
  if (isPdfNumber(text)) {
    const value = Number(text)
    if (Number.isFinite(value)) {
      return { token: { type: 'number', value, streamIndex, start: pos, end }, nextPos: end }
    }
  }
  if (text === 'true' || text === 'false' || text === 'null') {
    return { token: { type: 'other', streamIndex, start: pos, end }, nextPos: end }
  }
  return { token: { type: 'operator', value: text, streamIndex, start: pos, end }, nextPos: end }
}

function isEiAt(bytes: Uint8Array, idx: number): boolean {
  if (idx < 1 || idx + 2 > bytes.length) return false
  if (!isWhitespace(bytes[idx - 1])) return false
  if (bytes[idx] !== 0x45 || bytes[idx + 1] !== 0x49) return false // 'E', 'I'
  const after = idx + 2
  return after === bytes.length || isWhitespace(bytes[after]) || isDelimiter(bytes[after])
}

function inlineImageColorComponents(cs: string | null): number | null {
  if (!cs) return null
  if (cs === 'G' || cs === 'DeviceGray') return 1
  if (cs === 'RGB' || cs === 'DeviceRGB') return 3
  if (cs === 'CMYK' || cs === 'DeviceCMYK') return 4
  return null
}

function consumeInlineImage(
  bytes: Uint8Array,
  biPos: number,
  afterBiPos: number,
  streamIndex: number,
): { endPos: number; isolatable: boolean } | null {
  let pos = afterBiPos
  let width: number | null = null
  let height: number | null = null
  let bpc: number | null = null
  let colorSpace: string | null = null
  let hasFilter = false
  let isImageMask = false
  let currentKey: string | null = null

  while (pos < bytes.length) {
    const next = readNextToken(bytes, pos, streamIndex)
    if (!next) return null
    pos = next.nextPos
    const { token } = next
    if (token.type === 'operator' && token.value === 'ID') {
      // Single whitespace byte after ID (or CRLF)
      let dataStart = pos
      if (dataStart < bytes.length && bytes[dataStart] === 0x0d && dataStart + 1 < bytes.length && bytes[dataStart + 1] === 0x0a) {
        dataStart += 2
      } else if (dataStart < bytes.length && isWhitespace(bytes[dataStart])) {
        dataStart += 1
      }

      // If uncompressed and dimensions are known, verify exact EI location
      if (!hasFilter && width && height) {
        const effectiveBpc = isImageMask ? 1 : bpc
        const components = isImageMask ? 1 : inlineImageColorComponents(colorSpace)
        if (effectiveBpc && components) {
          const rowBytes = Math.ceil((width * effectiveBpc * components) / 8)
          const expectedLen = rowBytes * height
          const candidateEnd = dataStart + expectedLen
          for (let offset = 0; offset <= 4; offset += 1) {
            const eiIdx = candidateEnd + offset
            if (isEiAt(bytes, eiIdx)) {
              return { endPos: eiIdx + 2, isolatable: true }
            }
          }
        }
      }

      // Fallback scan for EI marker
      const eiMatches: number[] = []
      for (let i = dataStart + 1; i + 1 < bytes.length; i += 1) {
        if (isEiAt(bytes, i)) {
          eiMatches.push(i)
          if (eiMatches.length > 2) break
        }
      }
      if (eiMatches.length === 0) return null
      // If there's only one EI candidate in the rest of the stream, we can still
      // advance past it, but mark it non-isolatable when compressed/unverified.
      const firstEi = eiMatches[0]
      return { endPos: firstEi + 2, isolatable: false }
    }

    if (currentKey === null) {
      if (token.type === 'name') currentKey = token.value
    } else {
      if (currentKey === 'W' || currentKey === 'Width') {
        if (token.type === 'number') width = token.value
      } else if (currentKey === 'H' || currentKey === 'Height') {
        if (token.type === 'number') height = token.value
      } else if (currentKey === 'BPC' || currentKey === 'BitsPerComponent') {
        if (token.type === 'number') bpc = token.value
      } else if (currentKey === 'CS' || currentKey === 'ColorSpace') {
        if (token.type === 'name') colorSpace = token.value
      } else if (currentKey === 'F' || currentKey === 'Filter') {
        hasFilter = true
      } else if (currentKey === 'IM' || currentKey === 'ImageMask') {
        if (token.type === 'other') {
          const raw = decodeAscii(bytes, token.start, token.end)
          isImageMask = raw === 'true'
        }
      }
      currentKey = null
    }
  }
  void biPos
  return null
}

function clampRect(rect: Rect, bounds: Rect): Rect {
  const x0 = Math.min(Math.max(Math.min(rect[0], rect[2]), bounds[0]), bounds[2])
  const y0 = Math.min(Math.max(Math.min(rect[1], rect[3]), bounds[1]), bounds[3])
  const x1 = Math.min(Math.max(Math.max(rect[0], rect[2]), bounds[0]), bounds[2])
  const y1 = Math.min(Math.max(Math.max(rect[1], rect[3]), bounds[1]), bounds[3])
  return [x0, y0, x1, y1]
}

function rectArea(rect: Rect): number {
  return Math.max(0, rect[2] - rect[0]) * Math.max(0, rect[3] - rect[1])
}

function rectIntersectionArea(a: Rect, b: Rect): number {
  const x0 = Math.max(a[0], b[0])
  const y0 = Math.max(a[1], b[1])
  const x1 = Math.min(a[2], b[2])
  const y1 = Math.min(a[3], b[3])
  return Math.max(0, x1 - x0) * Math.max(0, y1 - y0)
}

function rectIoU(a: Rect, b: Rect): number {
  const inter = rectIntersectionArea(a, b)
  if (inter <= 0) return 0
  const union = rectArea(a) + rectArea(b) - inter
  return union > 0 ? inter / union : 0
}

function rectMaxDelta(a: Rect, b: Rect): number {
  return Math.max(
    Math.abs(a[0] - b[0]),
    Math.abs(a[1] - b[1]),
    Math.abs(a[2] - b[2]),
    Math.abs(a[3] - b[3]),
  )
}

function rectsMatch(candidate: Rect, target: Rect, bounds: Rect): boolean {
  const pageSpan = Math.max(bounds[2] - bounds[0], bounds[3] - bounds[1], 1)
  const deltaTolerance = Math.max(2, pageSpan * 0.02)
  const delta = rectMaxDelta(candidate, target)
  if (delta <= deltaTolerance) return true
  return rectIoU(candidate, target) >= 0.92
}

function rectsOverlap(a: Rect, b: Rect): boolean {
  const x0 = Math.max(a[0], b[0])
  const y0 = Math.max(a[1], b[1])
  const x1 = Math.min(a[2], b[2])
  const y1 = Math.min(a[3], b[3])
  return x1 - x0 > 0.5 && y1 - y0 > 0.5
}

function collectPageStreams(
  pageObj: InstanceType<typeof mupdf.PDFObject>,
  own: <V extends { destroy(): void }>(handle: V) => V,
): CollectedPageStreams {
  const contents = own(pageObj.get('Contents'))
  if (contents.isNull()) {
    return { kind: 'none', slices: [], arrayEntries: [] }
  }

  const readSlice = (
    streamObj: InstanceType<typeof mupdf.PDFObject>,
    arrayIndex: number | null,
  ): StreamSlice => {
    const buffer = streamObj.readStream()
    try {
      const view = buffer.asUint8Array()
      const copy = new Uint8Array(view.byteLength)
      copy.set(view)
      return { streamObj, bytes: copy, arrayIndex }
    } finally {
      destroyObject(buffer)
    }
  }

  if (contents.isStream()) {
    return {
      kind: 'single',
      slices: [readSlice(contents, null)],
      arrayEntries: [],
    }
  }

  if (contents.isArray()) {
    const arrayEntries: InstanceType<typeof mupdf.PDFObject>[] = []
    const slices: StreamSlice[] = []
    for (let i = 0; i < contents.length; i += 1) {
      const entry = own(contents.get(i))
      arrayEntries.push(entry)
      if (entry.isStream()) {
        slices.push(readSlice(entry, i))
      }
    }
    return { kind: 'array', slices, arrayEntries }
  }

  return { kind: 'none', slices: [], arrayEntries: [] }
}

function lookupXObjectSubtype(
  xobjects: InstanceType<typeof mupdf.PDFObject>,
  name: string,
): 'Image' | 'Form' | null {
  if (!xobjects.isDictionary()) return null
  const entry = xobjects.get(name)
  try {
    if (entry.isNull()) return null
    const subtype = entry.get('Subtype')
    try {
      if (!subtype.isName()) return null
      const subtypeName = subtype.asName()
      if (subtypeName === 'Image') return 'Image'
      if (subtypeName === 'Form') return 'Form'
      return null
    } finally {
      destroyObject(subtype)
    }
  } finally {
    destroyObject(entry)
  }
}

function scanTopLevelImageCandidates(
  slices: StreamSlice[],
  xobjects: InstanceType<typeof mupdf.PDFObject>,
  pageTransform: Matrix,
  bounds: Rect,
): ImageCandidate[] {
  const candidates: ImageCandidate[] = []
  const ctmStack: Matrix[] = []
  let ctm: Matrix = [...IDENTITY_MATRIX]
  let operands: Token[] = []
  let order = 0

  for (let streamIndex = 0; streamIndex < slices.length; streamIndex += 1) {
    const { bytes } = slices[streamIndex]
    let pos = 0
    while (pos < bytes.length) {
      const next = readNextToken(bytes, pos, streamIndex)
      if (!next) break
      pos = next.nextPos
      const { token } = next

      if (token.type !== 'operator') {
        operands.push(token)
        continue
      }

      const op = token.value
      if (op === 'q') {
        ctmStack.push([...ctm])
        operands = []
      } else if (op === 'Q') {
        ctm = ctmStack.pop() ?? [...IDENTITY_MATRIX]
        operands = []
      } else if (op === 'cm') {
        if (operands.length >= 6) {
          const tail = operands.slice(-6)
          if (tail.every((item): item is Extract<Token, { type: 'number' }> => item.type === 'number')) {
            const mat: Matrix = [
              tail[0].value, tail[1].value, tail[2].value,
              tail[3].value, tail[4].value, tail[5].value,
            ]
            ctm = mupdf.Matrix.concat(mat, ctm)
          }
        }
        operands = []
      } else if (op === 'Do') {
        const last = operands[operands.length - 1]
        if (last && last.type === 'name') {
          const subtype = lookupXObjectSubtype(xobjects, last.value)
          if (subtype === 'Image') {
            const fullMatrix = mupdf.Matrix.concat(ctm, pageTransform)
            const rawBbox = mupdf.Rect.transform([0, 0, 1, 1], fullMatrix)
            const bbox = clampRect(rawBbox, bounds)
            const spans: ByteSpan[] = last.streamIndex === token.streamIndex
              ? [{ streamIndex: token.streamIndex, start: last.start, end: token.end }]
              : [
                  { streamIndex: last.streamIndex, start: last.start, end: last.end },
                  { streamIndex: token.streamIndex, start: token.start, end: token.end },
                ]
            candidates.push({
              kind: 'xobject-image',
              spans,
              bbox,
              isolatable: true,
              order,
            })
            order += 1
          }
        }
        operands = []
      } else if (op === 'BI') {
        const consumed = consumeInlineImage(bytes, token.start, pos, streamIndex)
        operands = []
        if (!consumed) break
        const fullMatrix = mupdf.Matrix.concat(ctm, pageTransform)
        const rawBbox = mupdf.Rect.transform([0, 0, 1, 1], fullMatrix)
        const bbox = clampRect(rawBbox, bounds)
        candidates.push({
          kind: 'inline-image',
          spans: [{ streamIndex, start: token.start, end: consumed.endPos }],
          bbox,
          isolatable: consumed.isolatable,
          order,
        })
        order += 1
        pos = consumed.endPos
      } else {
        operands = []
      }
    }
  }

  return candidates
}

function selectBestCandidate(
  candidates: ImageCandidate[],
  targetRect: Rect,
  bounds: Rect,
): ImageCandidate | null {
  let best: ImageCandidate | null = null
  let bestDelta = Number.POSITIVE_INFINITY
  let bestIoU = -1

  for (const candidate of candidates) {
    if (!rectsMatch(candidate.bbox, targetRect, bounds)) continue
    const delta = rectMaxDelta(candidate.bbox, targetRect)
    const iou = rectIoU(candidate.bbox, targetRect)
    const isBetter = best === null
      || delta < bestDelta - 0.5
      || (Math.abs(delta - bestDelta) <= 0.5 && iou > bestIoU + 0.005)
      // Tie-break in favor of the last-drawn (topmost visible) image
      || (Math.abs(delta - bestDelta) <= 0.5 && Math.abs(iou - bestIoU) <= 0.005 && candidate.order > best.order)
    if (isBetter) {
      best = candidate
      bestDelta = delta
      bestIoU = iou
    }
  }
  return best
}

function hasOtherOverlappingPageImage(
  page: InstanceType<typeof mupdf.PDFPage>,
  targetRect: Rect,
  bounds: Rect,
): boolean {
  const structuredText = page.toStructuredText('preserve-images')
  const pageImageBboxes: Rect[] = []
  try {
    structuredText.walk({
      onImageBlock(bbox, _matrix, image) {
        try {
          pageImageBboxes.push(clampRect(bbox, bounds))
        } finally {
          destroyObject(image)
        }
      },
    })
  } finally {
    destroyObject(structuredText)
  }

  // Identify the single best-matching image block as the target, then check if
  // any other image block on the page intersects targetRect.
  let targetIndex = -1
  let bestDelta = Number.POSITIVE_INFINITY
  for (let i = 0; i < pageImageBboxes.length; i += 1) {
    if (!rectsMatch(pageImageBboxes[i], targetRect, bounds)) continue
    const delta = rectMaxDelta(pageImageBboxes[i], targetRect)
    if (delta <= bestDelta) {
      bestDelta = delta
      targetIndex = i
    }
  }

  for (let i = 0; i < pageImageBboxes.length; i += 1) {
    if (i === targetIndex) continue
    if (rectsOverlap(pageImageBboxes[i], targetRect)) return true
  }
  return false
}

/**
 * Remove only the targeted image draw operator matching `rect` from the page's
 * content stream, leaving overlapping images and all annotations untouched.
 *
 * If the target image lives inside a nested Form XObject or an inline image
 * stream that cannot be isolated cleanly:
 * - When no other image overlaps `rect`, falls back to stashed-annotation
 *   redaction (`REDACT_IMAGE_REMOVE`) and logs a warning.
 * - When another image overlaps `rect`, refuses to run global redaction so
 *   non-target images are never silently deleted, throwing a clear error.
 */
export function removeTargetedPageImage(
  state: OpenDocumentState,
  pageIndex: number,
  rect: PdfNormalizedRect,
  withStashedAnnotations: StashedAnnotationRunner,
): void {
  const page = state.document.loadPage(pageIndex)
  let sourceRect: Rect
  let bounds: Rect
  let hasOverlap = false
  let removedDirectly = false

  try {
    bounds = pageBounds(page)
    sourceRect = denormalizeRect(page, rect)
    const pageTransform = page.getTransform()

    withPdfHandles((own) => {
      const pageObj = own(page.getObject())
      const resources = own(pageObj.getInheritable('Resources'))
      const xobjects = resources.isDictionary()
        ? own(resources.get('XObject'))
        : mupdf.PDFObject.Null
      const collected = collectPageStreams(pageObj, own)
      const { slices } = collected
      const candidates = scanTopLevelImageCandidates(slices, xobjects, pageTransform, bounds)
      const matched = selectBestCandidate(candidates, sourceRect, bounds)

      if (matched && matched.isolatable) {
        const modifiedStreams = new Set<number>()
        for (const span of matched.spans) {
          const slice = slices[span.streamIndex]
          for (let i = span.start; i < span.end; i += 1) {
            slice.bytes[i] = 0x20 // ASCII space preserves byte offsets & PDF token separation
          }
          modifiedStreams.add(span.streamIndex)
        }
        if (modifiedStreams.size > 0) {
          if (collected.kind === 'single') {
            const streamIndex = modifiedStreams.values().next().value!
            const newStreamObj = own(state.document.addStream(slices[streamIndex].bytes, {}))
            pageObj.put('Contents', newStreamObj)
          } else if (collected.kind === 'array') {
            const replacements = new Map<number, InstanceType<typeof mupdf.PDFObject>>()
            for (const streamIndex of modifiedStreams) {
              const slice = slices[streamIndex]
              if (slice.arrayIndex !== null) {
                replacements.set(slice.arrayIndex, own(state.document.addStream(slice.bytes, {})))
              }
            }
            const newArrayObj = own(state.document.newArray())
            for (let i = 0; i < collected.arrayEntries.length; i += 1) {
              newArrayObj.push(replacements.get(i) ?? collected.arrayEntries[i])
            }
            pageObj.put('Contents', newArrayObj)
          }
        }
        removedDirectly = true
      }
    })

    if (!removedDirectly) {
      hasOverlap = hasOtherOverlappingPageImage(page, sourceRect, bounds)
    }
  } finally {
    destroyObject(page)
  }

  if (removedDirectly) return

  if (hasOverlap) {
    console.warn(
      `[pdf] Cannot isolate image on page ${pageIndex + 1} (nested Form XObject or inline stream) without affecting overlapping images.`,
    )
    throw new PdfWorkerError(
      'image-not-isolatable',
      'Cannot delete this image because it overlaps another image inside a nested or inline stream',
    )
  }

  console.warn(
    `[pdf] Falling back to annotation-stashed redaction to remove non-overlapping image on page ${pageIndex + 1}.`,
  )
  withStashedAnnotations(state, pageIndex, (workPage) => {
    const redaction = workPage.createAnnotation('Redact')
    try {
      redaction.setRect(sourceRect)
      redaction.update()
      workPage.applyRedactions(
        false,
        mupdf.PDFPage.REDACT_IMAGE_REMOVE,
        mupdf.PDFPage.REDACT_LINE_ART_NONE,
        mupdf.PDFPage.REDACT_TEXT_NONE,
      )
    } finally {
      try {
        workPage.deleteAnnotation(redaction)
      } catch {
        // Redact annotation already removed by applyRedactions.
      }
      destroyObject(redaction)
    }
  })
}
