import type { PdfNormalizedRect } from './mupdf-protocol'
import { destroyObject, withPdfHandles } from './worker/handles'
import { PdfWorkerError, mupdf, type OpenDocumentState } from './mupdf-engine'
import { denormalizeRect, pageBounds } from './mupdf-geometry'

type Matrix = [number, number, number, number, number, number]
type Rect = [number, number, number, number]

const IDENTITY_MATRIX: Matrix = [1, 0, 0, 1, 0, 0]
const EMPTY_RECT: Rect = [0, 0, 0, 0]
const MAX_FORM_DEPTH = 16
const MAX_PAGE_CONTENT_STREAMS = 256
const MAX_TOTAL_STREAM_BYTES = 32 * 1024 * 1024
const MAX_FORM_VISITS = 256
const MAX_IMAGE_CANDIDATES = 2_048
const STREAM_DERIVED_KEYS = new Set([
  'Length',
  'Filter',
  'DecodeParms',
  'F',
  'FFilter',
  'FDecodeParms',
  'DL',
])
const PATH_PAINT_OPS = new Set(['n', 'S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*'])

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

interface FormFrame {
  formObj: InstanceType<typeof mupdf.PDFObject>
  slices: StreamSlice[]
  parentNameSpan: ByteSpan
  parentResources: InstanceType<typeof mupdf.PDFObject>
}

interface GraphicsState {
  ctm: Matrix
  clipRect: Rect | null
}

interface ImageCandidate {
  kind: 'xobject-image' | 'inline-image'
  spans: ByteSpan[]
  bbox: Rect
  isolatable: boolean
  order: number
  formChain: FormFrame[]
}

interface ScanBudget {
  formVisits: number
  totalStreamBytes: number
  exhausted: boolean
  formBytesCache: Map<number, Uint8Array>
}

function createScanBudget(): ScanBudget {
  return {
    formVisits: 0,
    totalStreamBytes: 0,
    exhausted: false,
    formBytesCache: new Map<number, Uint8Array>(),
  }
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

function normalizeRectBox(rect: Rect): Rect {
  return [
    Math.min(rect[0], rect[2]),
    Math.min(rect[1], rect[3]),
    Math.max(rect[0], rect[2]),
    Math.max(rect[1], rect[3]),
  ]
}

function intersectRects(a: Rect, b: Rect): Rect | null {
  const x0 = Math.max(Math.min(a[0], a[2]), Math.min(b[0], b[2]))
  const y0 = Math.max(Math.min(a[1], a[3]), Math.min(b[1], b[3]))
  const x1 = Math.min(Math.max(a[0], a[2]), Math.max(b[0], b[2]))
  const y1 = Math.min(Math.max(a[1], a[3]), Math.max(b[1], b[3]))
  if (x1 <= x0 || y1 <= y0) return null
  return [x0, y0, x1, y1]
}

function transformPoint(x: number, y: number, matrix: Matrix): [number, number] {
  return [
    matrix[0] * x + matrix[2] * y + matrix[4],
    matrix[1] * x + matrix[3] * y + matrix[5],
  ]
}

function expandRectWithPoint(rect: Rect | null, x: number, y: number): Rect {
  if (rect === null) return [x, y, x, y]
  return [
    Math.min(rect[0], x),
    Math.min(rect[1], y),
    Math.max(rect[2], x),
    Math.max(rect[3], y),
  ]
}

function expandRectWithRect(rect: Rect | null, other: Rect): Rect {
  const norm = normalizeRectBox(other)
  if (rect === null) return norm
  return [
    Math.min(rect[0], norm[0]),
    Math.min(rect[1], norm[1]),
    Math.max(rect[2], norm[2]),
    Math.max(rect[3], norm[3]),
  ]
}

function evalCubic1D(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const mt = 1 - t
  return mt * mt * mt * p0 + 3 * mt * mt * t * p1 + 3 * mt * t * t * p2 + t * t * t * p3
}

function cubicBezierRange1D(p0: number, p1: number, p2: number, p3: number): [number, number] {
  let minVal = Math.min(p0, p3)
  let maxVal = Math.max(p0, p3)
  const a = -p0 + 3 * p1 - 3 * p2 + p3
  const b = 2 * (p0 - 2 * p1 + p2)
  const c = p1 - p0

  const checkT = (t: number) => {
    if (t > 0 && t < 1) {
      const v = evalCubic1D(p0, p1, p2, p3, t)
      if (v < minVal) minVal = v
      if (v > maxVal) maxVal = v
    }
  }

  if (Math.abs(a) < 1e-12) {
    if (Math.abs(b) > 1e-12) checkT(-c / b)
  } else {
    const disc = b * b - 4 * a * c
    if (disc >= 0) {
      const sqrtD = Math.sqrt(disc)
      checkT((-b + sqrtD) / (2 * a))
      checkT((-b - sqrtD) / (2 * a))
    }
  }
  return [minVal, maxVal]
}

function expandRectWithCubicBezier(
  rect: Rect | null,
  p0: [number, number],
  p1: [number, number],
  p2: [number, number],
  p3: [number, number],
): Rect {
  const [minX, maxX] = cubicBezierRange1D(p0[0], p1[0], p2[0], p3[0])
  const [minY, maxY] = cubicBezierRange1D(p0[1], p1[1], p2[1], p3[1])
  return expandRectWithRect(rect, [minX, minY, maxX, maxY])
}

function tailNumbers(operands: Token[], count: number): number[] | null {
  if (operands.length < count) return null
  const start = operands.length - count
  const nums: number[] = []
  for (let i = start; i < operands.length; i += 1) {
    const tok = operands[i]
    if (tok.type !== 'number') return null
    nums.push(tok.value)
  }
  return nums
}

function readMatrixFromPdfArray(obj: InstanceType<typeof mupdf.PDFObject>): Matrix {
  if (!obj.isArray() || obj.length < 6) return [...IDENTITY_MATRIX]
  const values: number[] = []
  for (let i = 0; i < 6; i += 1) {
    const item = obj.get(i)
    try {
      if (!item.isNumber()) return [...IDENTITY_MATRIX]
      const num = item.asNumber()
      if (!Number.isFinite(num)) return [...IDENTITY_MATRIX]
      values.push(num)
    } finally {
      destroyObject(item)
    }
  }
  return [values[0], values[1], values[2], values[3], values[4], values[5]]
}

function readRectFromPdfArray(obj: InstanceType<typeof mupdf.PDFObject>): Rect | null {
  if (!obj.isArray() || obj.length < 4) return null
  const values: number[] = []
  for (let i = 0; i < 4; i += 1) {
    const item = obj.get(i)
    try {
      if (!item.isNumber()) return null
      const num = item.asNumber()
      if (!Number.isFinite(num)) return null
      values.push(num)
    } finally {
      destroyObject(item)
    }
  }
  return normalizeRectBox([values[0], values[1], values[2], values[3]])
}

function readBoundedStreamBytes(
  streamObj: InstanceType<typeof mupdf.PDFObject>,
  budget: ScanBudget,
): Uint8Array | null {
  if (budget.exhausted) return null
  const buffer = streamObj.readStream()
  try {
    const view = buffer.asUint8Array()
    if (budget.totalStreamBytes + view.byteLength > MAX_TOTAL_STREAM_BYTES) {
      budget.exhausted = true
      return null
    }
    budget.totalStreamBytes += view.byteLength
    const copy = new Uint8Array(view.byteLength)
    copy.set(view)
    return copy
  } finally {
    destroyObject(buffer)
  }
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
  budget: ScanBudget,
  own: <V extends { destroy(): void }>(handle: V) => V,
): CollectedPageStreams {
  const contents = own(pageObj.get('Contents'))
  if (contents.isNull()) {
    return { kind: 'none', slices: [], arrayEntries: [] }
  }
  if (contents.isStream()) {
    const bytes = readBoundedStreamBytes(contents, budget)
    if (bytes === null) {
      return { kind: 'none', slices: [], arrayEntries: [] }
    }
    return {
      kind: 'single',
      slices: [{ streamObj: contents, bytes, arrayIndex: null }],
      arrayEntries: [],
    }
  }
  if (contents.isArray()) {
    if (contents.length > MAX_PAGE_CONTENT_STREAMS) {
      budget.exhausted = true
      return { kind: 'none', slices: [], arrayEntries: [] }
    }
    const arrayEntries: InstanceType<typeof mupdf.PDFObject>[] = []
    const slices: StreamSlice[] = []
    for (let i = 0; i < contents.length; i += 1) {
      const entry = own(contents.get(i))
      arrayEntries.push(entry)
      if (entry.isStream()) {
        const bytes = readBoundedStreamBytes(entry, budget)
        if (bytes === null) {
          return { kind: 'none', slices: [], arrayEntries: [] }
        }
        slices.push({ streamObj: entry, bytes, arrayIndex: i })
      }
    }
    return { kind: 'array', slices, arrayEntries }
  }
  return { kind: 'none', slices: [], arrayEntries: [] }
}

function lookupXObjectEntry(
  xobjects: InstanceType<typeof mupdf.PDFObject> | null,
  name: string,
): { subtype: 'Image' | 'Form'; entry: InstanceType<typeof mupdf.PDFObject> } | null {
  if (xobjects === null || !xobjects.isDictionary()) return null
  const entry = xobjects.get(name)
  if (entry.isNull()) {
    destroyObject(entry)
    return null
  }
  const subtype = entry.get('Subtype')
  try {
    if (!subtype.isName()) {
      destroyObject(entry)
      return null
    }
    const subtypeName = subtype.asName()
    if (subtypeName === 'Image' || subtypeName === 'Form') {
      return { subtype: subtypeName, entry }
    }
    destroyObject(entry)
    return null
  } catch (error) {
    destroyObject(entry)
    throw error
  } finally {
    destroyObject(subtype)
  }
}

function clipAndClampImageBbox(
  ctm: Matrix,
  pageTransform: Matrix,
  clipRect: Rect | null,
  bounds: Rect,
): Rect | null {
  const fullMatrix = mupdf.Matrix.concat(ctm, pageTransform)
  let rawBbox = mupdf.Rect.transform([0, 0, 1, 1], fullMatrix)
  if (clipRect !== null) {
    const clipped = intersectRects(rawBbox, clipRect)
    if (clipped === null) return null
    rawBbox = clipped
  }
  const bbox = clampRect(rawBbox, bounds)
  if (rectArea(bbox) <= 0) return null
  return bbox
}

function scanStreamImageCandidates(
  slices: StreamSlice[],
  resources: InstanceType<typeof mupdf.PDFObject>,
  xobjects: InstanceType<typeof mupdf.PDFObject> | null,
  pageTransform: Matrix,
  bounds: Rect,
  initialCtm: Matrix,
  initialClipRect: Rect | null,
  formChain: FormFrame[],
  visitedForms: Set<number>,
  depth: number,
  orderRef: { value: number },
  candidates: ImageCandidate[],
  budget: ScanBudget,
  own: <V extends { destroy(): void }>(handle: V) => V,
): void {
  if (budget.exhausted) return
  const stateStack: GraphicsState[] = []
  let ctm: Matrix = [...initialCtm]
  let clipRect: Rect | null = initialClipRect ? [...initialClipRect] : null
  let pathBbox: Rect | null = null
  let curPoint: [number, number] | null = null
  let clipStaged = false
  let pendingClip: Rect | null = null
  let operands: Token[] = []

  for (let streamIndex = 0; streamIndex < slices.length && !budget.exhausted; streamIndex += 1) {
    const { bytes } = slices[streamIndex]
    let pos = 0
    while (pos < bytes.length && !budget.exhausted) {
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
        stateStack.push({
          ctm: [...ctm],
          clipRect: clipRect ? [...clipRect] : null,
        })
        operands = []
      } else if (op === 'Q') {
        const restored = stateStack.pop()
        if (restored) {
          ctm = restored.ctm
          clipRect = restored.clipRect
        } else {
          ctm = [...initialCtm]
          clipRect = initialClipRect ? [...initialClipRect] : null
        }
        operands = []
      } else if (op === 'cm') {
        const nums = tailNumbers(operands, 6)
        if (nums) {
          const mat: Matrix = [nums[0], nums[1], nums[2], nums[3], nums[4], nums[5]]
          ctm = mupdf.Matrix.concat(mat, ctm)
        }
        operands = []
      } else if (op === 're') {
        const nums = tailNumbers(operands, 4)
        if (nums) {
          const [x, y, w, h] = nums
          const fullMatrix = mupdf.Matrix.concat(ctm, pageTransform)
          const rectBox = mupdf.Rect.transform(normalizeRectBox([x, y, x + w, y + h]), fullMatrix)
          pathBbox = expandRectWithRect(pathBbox, rectBox)
          curPoint = [x, y]
        }
        operands = []
      } else if (op === 'm' || op === 'l') {
        const nums = tailNumbers(operands, 2)
        if (nums) {
          const [x, y] = nums
          const fullMatrix = mupdf.Matrix.concat(ctm, pageTransform)
          const [tx, ty] = transformPoint(x, y, fullMatrix)
          pathBbox = expandRectWithPoint(pathBbox, tx, ty)
          curPoint = [x, y]
        }
        operands = []
      } else if (op === 'c') {
        const nums = tailNumbers(operands, 6)
        if (nums) {
          const [x1, y1, x2, y2, x3, y3] = nums
          const fullMatrix = mupdf.Matrix.concat(ctm, pageTransform)
          const startPt = curPoint ?? [x1, y1]
          pathBbox = expandRectWithCubicBezier(
            pathBbox,
            transformPoint(startPt[0], startPt[1], fullMatrix),
            transformPoint(x1, y1, fullMatrix),
            transformPoint(x2, y2, fullMatrix),
            transformPoint(x3, y3, fullMatrix),
          )
          curPoint = [x3, y3]
        }
        operands = []
      } else if (op === 'v') {
        const nums = tailNumbers(operands, 4)
        if (nums) {
          const [x2, y2, x3, y3] = nums
          const fullMatrix = mupdf.Matrix.concat(ctm, pageTransform)
          const startPt = curPoint ?? [x2, y2]
          const tStart = transformPoint(startPt[0], startPt[1], fullMatrix)
          pathBbox = expandRectWithCubicBezier(
            pathBbox,
            tStart,
            tStart,
            transformPoint(x2, y2, fullMatrix),
            transformPoint(x3, y3, fullMatrix),
          )
          curPoint = [x3, y3]
        }
        operands = []
      } else if (op === 'y') {
        const nums = tailNumbers(operands, 4)
        if (nums) {
          const [x1, y1, x3, y3] = nums
          const fullMatrix = mupdf.Matrix.concat(ctm, pageTransform)
          const startPt = curPoint ?? [x1, y1]
          const tEnd = transformPoint(x3, y3, fullMatrix)
          pathBbox = expandRectWithCubicBezier(
            pathBbox,
            transformPoint(startPt[0], startPt[1], fullMatrix),
            transformPoint(x1, y1, fullMatrix),
            tEnd,
            tEnd,
          )
          curPoint = [x3, y3]
        }
        operands = []
      } else if (op === 'W' || op === 'W*') {
        clipStaged = true
        pendingClip = pathBbox ? [...pathBbox] : [...EMPTY_RECT]
        operands = []
      } else if (PATH_PAINT_OPS.has(op)) {
        if (clipStaged) {
          if (pendingClip === null) {
            clipRect = [...EMPTY_RECT]
          } else if (clipRect === null) {
            clipRect = [...pendingClip]
          } else {
            clipRect = intersectRects(clipRect, pendingClip) ?? [...EMPTY_RECT]
          }
        }
        clipStaged = false
        pendingClip = null
        pathBbox = null
        curPoint = null
        operands = []
      } else if (op === 'Do') {
        const last = operands[operands.length - 1]
        if (last && last.type === 'name') {
          const resolved = lookupXObjectEntry(xobjects, last.value)
          if (resolved?.subtype === 'Image') {
            try {
              const bbox = clipAndClampImageBbox(ctm, pageTransform, clipRect, bounds)
              if (bbox !== null) {
                if (candidates.length >= MAX_IMAGE_CANDIDATES) {
                  budget.exhausted = true
                  return
                }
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
                  order: orderRef.value,
                  formChain: [...formChain],
                })
                orderRef.value += 1
              }
            } finally {
              destroyObject(resolved.entry)
            }
          } else if (resolved?.subtype === 'Form') {
            const formObj = resolved.entry
            let keepFormObj = false
            try {
              if (formObj.isStream() && depth < MAX_FORM_DEPTH) {
                const formObjNum = formObj.isIndirect() ? formObj.asIndirect() : null
                if (formObjNum === null || !visitedForms.has(formObjNum)) {
                  if (budget.formVisits >= MAX_FORM_VISITS) {
                    budget.exhausted = true
                    return
                  }
                  budget.formVisits += 1

                  const matrixObj = formObj.get('Matrix')
                  const formMatrix = (() => {
                    try {
                      return readMatrixFromPdfArray(matrixObj)
                    } finally {
                      destroyObject(matrixObj)
                    }
                  })()
                  const formCtm = mupdf.Matrix.concat(formMatrix, ctm)
                  const formFullMatrix = mupdf.Matrix.concat(formCtm, pageTransform)

                  const bboxObj = formObj.get('BBox')
                  const formRawBbox = (() => {
                    try {
                      return readRectFromPdfArray(bboxObj)
                    } finally {
                      destroyObject(bboxObj)
                    }
                  })()

                  let formClipRect: Rect | null = clipRect ? [...clipRect] : null
                  let formVisible = true
                  if (formRawBbox !== null) {
                    const transformedFormBbox = mupdf.Rect.transform(formRawBbox, formFullMatrix)
                    if (formClipRect === null) {
                      formClipRect = transformedFormBbox
                    } else {
                      const intersected = intersectRects(formClipRect, transformedFormBbox)
                      if (intersected === null) {
                        formVisible = false
                      } else {
                        formClipRect = intersected
                      }
                    }
                  }

                  if (formVisible) {
                    let formBytes: Uint8Array | null
                    if (formObjNum !== null) {
                      const cached = budget.formBytesCache.get(formObjNum)
                      if (cached !== undefined) {
                        formBytes = cached
                      } else {
                        formBytes = readBoundedStreamBytes(formObj, budget)
                        if (formBytes !== null) {
                          budget.formBytesCache.set(formObjNum, formBytes)
                        }
                      }
                    } else {
                      formBytes = readBoundedStreamBytes(formObj, budget)
                    }
                    if (formBytes === null) return

                    const localResources = formObj.get('Resources')
                    let keepLocalResources = false
                    const localResourcesIsDict = localResources.isDictionary()
                    const effectiveResources = localResourcesIsDict ? localResources : resources
                    const formXObjects = effectiveResources.isDictionary()
                      ? effectiveResources.get('XObject')
                      : null
                    try {
                      const formSlices: StreamSlice[] = [{ streamObj: formObj, bytes: formBytes, arrayIndex: null }]
                      const nextVisited = new Set(visitedForms)
                      if (formObjNum !== null) nextVisited.add(formObjNum)
                      const frame: FormFrame = {
                        formObj,
                        slices: formSlices,
                        parentNameSpan: { streamIndex: last.streamIndex, start: last.start, end: last.end },
                        parentResources: resources,
                      }
                      const candidatesBefore = candidates.length
                      scanStreamImageCandidates(
                        formSlices,
                        effectiveResources,
                        formXObjects,
                        pageTransform,
                        bounds,
                        formCtm,
                        formClipRect,
                        [...formChain, frame],
                        nextVisited,
                        depth + 1,
                        orderRef,
                        candidates,
                        budget,
                        own,
                      )
                      if (candidates.length > candidatesBefore && !budget.exhausted) {
                        keepFormObj = true
                        own(formObj)
                        if (localResourcesIsDict) {
                          keepLocalResources = true
                          own(localResources)
                        }
                      }
                    } finally {
                      if (formXObjects !== null) destroyObject(formXObjects)
                      if (!keepLocalResources) destroyObject(localResources)
                    }
                  }
                }
              }
            } finally {
              if (!keepFormObj) destroyObject(formObj)
            }
          }
        }
        operands = []
      } else if (op === 'BI') {
        const consumed = consumeInlineImage(bytes, token.start, pos, streamIndex)
        operands = []
        if (!consumed) break
        const bbox = clipAndClampImageBbox(ctm, pageTransform, clipRect, bounds)
        if (bbox !== null) {
          if (candidates.length >= MAX_IMAGE_CANDIDATES) {
            budget.exhausted = true
            return
          }
          candidates.push({
            kind: 'inline-image',
            spans: [{ streamIndex, start: token.start, end: consumed.endPos }],
            bbox,
            isolatable: consumed.isolatable,
            order: orderRef.value,
            formChain: [...formChain],
          })
          orderRef.value += 1
        }
        pos = consumed.endPos
      } else {
        operands = []
      }
    }
  }
}

function shallowCloneDictionary(
  doc: InstanceType<typeof mupdf.PDFDocument>,
  source: InstanceType<typeof mupdf.PDFObject>,
  own: <V extends { destroy(): void }>(handle: V) => V,
  excludeKeys?: Set<string>,
): InstanceType<typeof mupdf.PDFObject> {
  const copy = own(doc.newDictionary())
  if (!source.isDictionary()) return copy
  source.forEach((val, key) => {
    own(val)
    if (typeof key !== 'string') return
    if (excludeKeys?.has(key)) return
    copy.put(key, val)
  })
  return copy
}

function allocateUniqueXObjectName(xobjects: InstanceType<typeof mupdf.PDFObject>): string {
  for (let i = 1; i < 1_000_000; i += 1) {
    const candidate = `WaeFm${i}`
    const existing = xobjects.get(candidate)
    const free = existing.isNull()
    destroyObject(existing)
    if (free) return candidate
  }
  return `WaeFm${Date.now()}`
}

function spliceAsciiReplacement(
  bytes: Uint8Array,
  start: number,
  end: number,
  replacement: string,
): Uint8Array {
  const encoded = new Uint8Array(replacement.length)
  for (let i = 0; i < replacement.length; i += 1) {
    encoded[i] = replacement.charCodeAt(i) & 0x7f
  }
  const out = new Uint8Array(bytes.byteLength - (end - start) + encoded.byteLength)
  out.set(bytes.subarray(0, start), 0)
  out.set(encoded, start)
  out.set(bytes.subarray(end), start + encoded.byteLength)
  return out
}

function blankSpansInBytes(bytes: Uint8Array, spans: ByteSpan[], streamIndex: number): Uint8Array {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  for (const span of spans) {
    if (span.streamIndex !== streamIndex) continue
    for (let i = span.start; i < span.end; i += 1) {
      copy[i] = 0x20
    }
  }
  return copy
}

function ensureWritableXObjects(
  doc: InstanceType<typeof mupdf.PDFDocument>,
  ownerObj: InstanceType<typeof mupdf.PDFObject>,
  isPage: boolean,
  fallbackResources: InstanceType<typeof mupdf.PDFObject>,
  own: <V extends { destroy(): void }>(handle: V) => V,
): InstanceType<typeof mupdf.PDFObject> {
  const ownResources = own(ownerObj.get('Resources'))
  let resDict: InstanceType<typeof mupdf.PDFObject>
  if (!isPage) {
    if (ownResources.isDictionary()) {
      resDict = shallowCloneDictionary(doc, ownResources, own)
    } else if (fallbackResources.isDictionary()) {
      resDict = shallowCloneDictionary(doc, fallbackResources, own)
    } else {
      resDict = own(doc.newDictionary())
    }
    ownerObj.put('Resources', resDict)
  } else if (ownResources.isDictionary() && !ownResources.isIndirect()) {
    resDict = ownResources
  } else if (ownResources.isDictionary()) {
    resDict = shallowCloneDictionary(doc, ownResources, own)
    ownerObj.put('Resources', resDict)
  } else if (fallbackResources.isDictionary()) {
    resDict = shallowCloneDictionary(doc, fallbackResources, own)
    ownerObj.put('Resources', resDict)
  } else {
    resDict = own(doc.newDictionary())
    ownerObj.put('Resources', resDict)
  }

  const origXObjects = own(resDict.get('XObject'))
  if (!isPage) {
    const xobjCopy = origXObjects.isDictionary()
      ? shallowCloneDictionary(doc, origXObjects, own)
      : own(doc.newDictionary())
    resDict.put('XObject', xobjCopy)
    return xobjCopy
  }
  if (origXObjects.isDictionary() && !origXObjects.isIndirect()) {
    return origXObjects
  }
  const xobjCopy = origXObjects.isDictionary()
    ? shallowCloneDictionary(doc, origXObjects, own)
    : own(doc.newDictionary())
  resDict.put('XObject', xobjCopy)
  return xobjCopy
}

function detachAndRemoveFormCandidate(
  doc: InstanceType<typeof mupdf.PDFDocument>,
  pageObj: InstanceType<typeof mupdf.PDFObject>,
  pageSlices: StreamSlice[],
  matched: ImageCandidate,
  own: <V extends { destroy(): void }>(handle: V) => V,
): void {
  const chain = matched.formChain
  const innermost = chain[chain.length - 1]

  let currentBytes = blankSpansInBytes(innermost.slices[0].bytes, matched.spans, 0)
  let currentDict = shallowCloneDictionary(doc, innermost.formObj, own, STREAM_DERIVED_KEYS)
  let currentRef = own(doc.addStream(currentBytes, currentDict))

  for (let i = chain.length - 1; i >= 1; i -= 1) {
    const childFrame = chain[i]
    const parentFrame = chain[i - 1]
    const clonedParentDict = shallowCloneDictionary(doc, parentFrame.formObj, own, STREAM_DERIVED_KEYS)
    const parentXObjects = ensureWritableXObjects(doc, clonedParentDict, false, parentFrame.parentResources, own)
    const newChildName = allocateUniqueXObjectName(parentXObjects)
    parentXObjects.put(newChildName, currentRef)

    currentBytes = spliceAsciiReplacement(
      parentFrame.slices[0].bytes,
      childFrame.parentNameSpan.start,
      childFrame.parentNameSpan.end,
      `/${newChildName}`,
    )
    currentDict = clonedParentDict
    currentRef = own(doc.addStream(currentBytes, currentDict))
  }

  const topFrame = chain[0]
  const pageXObjects = ensureWritableXObjects(doc, pageObj, true, topFrame.parentResources, own)
  const newTopName = allocateUniqueXObjectName(pageXObjects)
  pageXObjects.put(newTopName, currentRef)

  const targetSlice = pageSlices[topFrame.parentNameSpan.streamIndex]
  const rewrittenPageBytes = spliceAsciiReplacement(
    targetSlice.bytes,
    topFrame.parentNameSpan.start,
    topFrame.parentNameSpan.end,
    `/${newTopName}`,
  )
  targetSlice.streamObj.writeStream(rewrittenPageBytes)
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
          if (bbox[2] > bbox[0] && bbox[3] > bbox[1]) {
            pageImageBboxes.push(clampRect(bbox, bounds))
          }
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
 * content stream (or a detached clone of its enclosing Form XObject), leaving
 * overlapping images, shared Form XObjects, and all annotations untouched.
 *
 * If the target image lives inside an unverified inline image stream or deeply
 * nested structure that cannot be isolated cleanly:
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
  const budget = createScanBudget()

  try {
    bounds = pageBounds(page)
    sourceRect = denormalizeRect(page, rect)
    const pageTransform = page.getTransform()

    withPdfHandles((own) => {
      const pageObj = own(page.getObject())
      const resources = own(pageObj.getInheritable('Resources'))
      const xobjects = resources.isDictionary()
        ? own(resources.get('XObject'))
        : null
      const collected = collectPageStreams(pageObj, budget, own)
      if (budget.exhausted) return
      const { slices } = collected
      const candidates: ImageCandidate[] = []
      scanStreamImageCandidates(
        slices,
        resources,
        xobjects,
        pageTransform,
        bounds,
        [...IDENTITY_MATRIX],
        null,
        [],
        new Set<number>(),
        0,
        { value: 0 },
        candidates,
        budget,
        own,
      )
      if (budget.exhausted) return
      const matched = selectBestCandidate(candidates, sourceRect, bounds)

      if (matched && matched.isolatable) {
        if (matched.formChain.length === 0) {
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
        } else {
          detachAndRemoveFormCandidate(state.document, pageObj, slices, matched, own)
        }
        removedDirectly = true
      }
    })

    if (!removedDirectly && !budget.exhausted) {
      hasOverlap = hasOtherOverlappingPageImage(page, sourceRect, bounds)
    }
  } finally {
    destroyObject(page)
  }

  if (removedDirectly) return

  if (budget.exhausted) {
    console.warn(
      `[pdf] Aborted image isolation scan on page ${pageIndex + 1} because content-stream scan budget was exceeded.`,
    )
    throw new PdfWorkerError(
      'image-not-isolatable',
      'Cannot delete this image because the page content stream exceeds safe isolation limits',
    )
  }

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
