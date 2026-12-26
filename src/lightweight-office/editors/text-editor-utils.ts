export type TextEncoding =
  | 'utf-8'
  | 'utf-8-bom'
  | 'gbk'
  | 'utf-16le'
  | 'utf-16be'

export type LineEnding = 'crlf' | 'lf' | 'cr'

export interface DecodedTextFile {
  text: string
  encoding: TextEncoding
  lineEnding: LineEnding
}

export interface TextMatch {
  start: number
  end: number
}

export interface FindOptions {
  matchCase: boolean
  wrapAround: boolean
}

const UTF8_BOM = new Uint8Array([0xef, 0xbb, 0xbf])
const UTF16LE_BOM = new Uint8Array([0xff, 0xfe])
const UTF16BE_BOM = new Uint8Array([0xfe, 0xff])

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (bytes.length < prefix.length) return false
  return prefix.every((value, index) => bytes[index] === value)
}

export function detectLineEnding(text: string): LineEnding {
  const crlf = (text.match(/\r\n/g) || []).length
  const withoutCrlf = text.replace(/\r\n/g, '')
  const lf = (withoutCrlf.match(/\n/g) || []).length
  const cr = (withoutCrlf.match(/\r/g) || []).length

  if (crlf >= lf && crlf >= cr && crlf > 0) return 'crlf'
  if (cr > lf && cr > 0) return 'cr'
  if (lf > 0) return 'lf'
  return 'crlf'
}

export function normalizeToLf(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

export function applyLineEnding(text: string, lineEnding: LineEnding): string {
  const normalized = normalizeToLf(text)
  if (lineEnding === 'crlf') return normalized.replace(/\n/g, '\r\n')
  if (lineEnding === 'cr') return normalized.replace(/\n/g, '\r')
  return normalized
}

export function decodeTextFile(buffer: ArrayBuffer): DecodedTextFile {
  const bytes = new Uint8Array(buffer)
  let text: string
  let encoding: TextEncoding

  if (startsWith(bytes, UTF8_BOM)) {
    text = new TextDecoder('utf-8').decode(bytes.subarray(UTF8_BOM.length))
    encoding = 'utf-8-bom'
  } else if (startsWith(bytes, UTF16LE_BOM)) {
    text = new TextDecoder('utf-16le').decode(bytes.subarray(UTF16LE_BOM.length))
    encoding = 'utf-16le'
  } else if (startsWith(bytes, UTF16BE_BOM)) {
    text = new TextDecoder('utf-16be').decode(bytes.subarray(UTF16BE_BOM.length))
    encoding = 'utf-16be'
  } else {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      encoding = 'utf-8'
    } catch {
      text = new TextDecoder('gbk').decode(bytes)
      encoding = 'gbk'
    }
  }

  return {
    text: normalizeToLf(text),
    encoding,
    lineEnding: detectLineEnding(text),
  }
}

function prepend(prefix: Uint8Array, body: Uint8Array): ArrayBuffer {
  const out = new Uint8Array(prefix.length + body.length)
  out.set(prefix, 0)
  out.set(body, prefix.length)
  return out.buffer
}

function encodeUtf16(text: string, bigEndian: boolean): Uint8Array {
  const body = new Uint8Array(text.length * 2)
  const view = new DataView(body.buffer)
  for (let index = 0; index < text.length; index += 1) {
    view.setUint16(index * 2, text.charCodeAt(index), !bigEndian)
  }
  return body
}

/**
 * GBK is handled by the main-process text saver. This fallback deliberately
 * returns UTF-8 so a renderer-only environment can still save without data loss.
 */
export function encodeTextFile(text: string, encoding: TextEncoding): ArrayBuffer {
  if (encoding === 'utf-8-bom') {
    return prepend(UTF8_BOM, new TextEncoder().encode(text))
  }
  if (encoding === 'utf-16le') {
    return prepend(UTF16LE_BOM, encodeUtf16(text, false))
  }
  if (encoding === 'utf-16be') {
    return prepend(UTF16BE_BOM, encodeUtf16(text, true))
  }
  return new TextEncoder().encode(text).buffer
}

export function encodingLabel(encoding: TextEncoding): string {
  switch (encoding) {
    case 'utf-8-bom':
      return 'UTF-8 BOM'
    case 'gbk':
      return 'ANSI (GBK)'
    case 'utf-16le':
      return 'UTF-16 LE'
    case 'utf-16be':
      return 'UTF-16 BE'
    default:
      return 'UTF-8'
  }
}

export function lineEndingLabel(lineEnding: LineEnding): string {
  if (lineEnding === 'crlf') return 'Windows (CRLF)'
  if (lineEnding === 'cr') return 'Macintosh (CR)'
  return 'Unix (LF)'
}

export function getCursorPosition(text: string, offset: number): { line: number; column: number } {
  const safeOffset = Math.max(0, Math.min(offset, text.length))
  let line = 1
  let lastBreak = -1
  let searchFrom = 0
  while (searchFrom < safeOffset) {
    const nextBreak = text.indexOf('\n', searchFrom)
    if (nextBreak === -1 || nextBreak >= safeOffset) break
    line += 1
    lastBreak = nextBreak
    searchFrom = nextBreak + 1
  }
  return {
    line,
    column: safeOffset - lastBreak,
  }
}

export function findTextMatches(
  text: string,
  query: string,
  options: FindOptions,
): TextMatch[] {
  if (!query) return []
  // No offset map is necessary when the original UTF-16 offsets are unchanged.
  // Keep the Unicode case-expansion path below for text such as U+0130.
  if (options.matchCase || /^[\x00-\x7f]*$/.test(text)) {
    const haystack = options.matchCase ? text : text.toLocaleLowerCase()
    const needle = options.matchCase ? query : query.toLocaleLowerCase()
    const matches: TextMatch[] = []
    let start = haystack.indexOf(needle)
    while (start >= 0) {
      const end = start + needle.length
      matches.push({ start, end })
      start = haystack.indexOf(needle, end)
    }
    return matches
  }

  // When case-folding, toLocaleLowerCase can change the string length
  // (e.g. U+0130 -> two code units), so an index into the folded string does not
  // correspond to the original UTF-16 offset. Build the folded text alongside a
  // per-unit map back to the original offsets.
  let haystack = ''
  const foldedToOriginal: number[] = []
  let cursor = 0
  while (cursor < text.length) {
    const codePointLength = text.codePointAt(cursor)! > 0xffff ? 2 : 1
    const codePoint = text.slice(cursor, cursor + codePointLength)
    const folded = codePoint.toLocaleLowerCase()
    for (let unit = 0; unit < folded.length; unit += 1) {
      foldedToOriginal.push(cursor)
      haystack += folded[unit]
    }
    cursor += codePointLength
  }
  const needle = query.toLocaleLowerCase()
  const matches: TextMatch[] = []
  let from = 0

  while (from <= haystack.length - needle.length) {
    const start = haystack.indexOf(needle, from)
    if (start < 0) break
    const origStart = foldedToOriginal[start]
    const origLast = foldedToOriginal[start + needle.length - 1]
    const lastLen = text.codePointAt(origLast)! > 0xffff ? 2 : 1
    matches.push({ start: origStart, end: origLast + lastLen })
    from = Math.max(start + needle.length, start + 1)
  }

  return matches
}

export function replaceTextMatches(text: string, matches: readonly TextMatch[], replacement: string): string {
  const chunks: string[] = []
  let cursor = 0
  for (const { start, end } of matches) {
    chunks.push(text.slice(cursor, start), replacement)
    cursor = end
  }
  chunks.push(text.slice(cursor))
  return chunks.join('')
}

export function countLines(text: string): number {
  if (!text) return 1
  let lines = 1
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) lines += 1
  }
  return lines
}

export function getLineOffset(text: string, requestedLine: number): number {
  const target = Math.max(1, Math.floor(requestedLine))
  if (target === 1) return 0

  let line = 1
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) !== 10) continue
    line += 1
    if (line === target) return index + 1
  }
  return text.length
}
