const CHAR_TAB = 9 // '\t'
const CHAR_LF = 10 // '\n'
const CHAR_CR = 13 // '\r'
const CHAR_SPACE = 32 // ' '
const CHAR_QUOTE = 34 // '"'
const CHAR_BACKSLASH = 92 // '\\'
const CHAR_BACKTICK = 96 // '`'
const CHAR_LBRACE = 123 // '{'
const CHAR_RBRACE = 125 // '}'

function isHorizontalWhitespace(code: number): boolean {
  return code === CHAR_SPACE || code === CHAR_TAB
}

function skipHorizontalWhitespace(text: string, start: number, end: number): number {
  let pos = start
  while (pos < end && isHorizontalWhitespace(text.charCodeAt(pos))) {
    pos += 1
  }
  return pos
}

function startsWithTripleBacktick(text: string, pos: number, end: number): boolean {
  return (
    pos + 3 <= end
    && text.charCodeAt(pos) === CHAR_BACKTICK
    && text.charCodeAt(pos + 1) === CHAR_BACKTICK
    && text.charCodeAt(pos + 2) === CHAR_BACKTICK
  )
}

function isToolTagAt(text: string, pos: number, end: number): boolean {
  if (pos + 4 > end) return false
  return text.slice(pos, pos + 4).toLowerCase() === 'tool'
}

/**
 * True when a line at EOF is a half-emitted tool fence prefix (case-insensitive
 * "t", "to", or "too") directly following ```.
 */
function isPartialToolPrefixAtEof(text: string, tagStart: number, lineEnd: number): boolean {
  let end = lineEnd
  if (end > tagStart && text.charCodeAt(end - 1) === CHAR_CR) {
    end -= 1
  }
  const tagLen = end - tagStart
  if (tagLen <= 0 || tagLen >= 4) return false
  return 'tool'.startsWith(text.slice(tagStart, end).toLowerCase())
}

/**
 * Single-pass O(N) scanner for ```tool fences.
 *
 * Opening fence rules:
 * - Must appear at line start (index 0 or immediately after '\n'), with optional
 *   leading `[ \t]*`.
 * - Case-insensitive ` ```tool ` followed by either:
 *   1. Only optional `[ \t]*` and optional `\r` until `\n` or EOF, or
 *   2. `[ \t]+` immediately followed by `{` (inline JSON opening syntax).
 *
 * Closing fence rules:
 * - Inside a tool fence, tracks JSON string literals (`\"` / `\\` escapes) and
 *   `{ ... }` brace depth (floored at 0) so embedded Markdown code blocks inside
 *   JSON arguments never truncate the tool call.
 * - Closes only at a line-start (optional `[ \t]*`) ` ``` ` with only optional
 *   `[ \t]*` and `\r` remaining on that line, while `!inString && braceDepth === 0`.
 *
 * Unclosed EOF handling (strictly O(N), never backtracks):
 * - Finalized (`live = false`): preserves the unclosed tail verbatim and stops.
 * - Streaming (`live = true`): drops from the opening fence line start to EOF,
 *   and also hides a half-emitted line-start ` ```t` / ` ```to` / ` ```too`
 *   prefix at EOF while leaving normal unclosed Markdown fences visible.
 */
function scanToolFences(text: string, live: boolean): string {
  const len = text.length
  if (len === 0) return ''

  const chunks: string[] = []
  let keepStart = 0
  let i = 0

  while (i < len) {
    const lf = text.indexOf('\n', i)
    const lineEnd = lf === -1 ? len : lf
    const nextLine = lf === -1 ? len : lf + 1

    const pos = skipHorizontalWhitespace(text, i, lineEnd)
    if (!startsWithTripleBacktick(text, pos, lineEnd)) {
      i = nextLine
      continue
    }

    const tagStart = pos + 3
    let bodyStart = -1

    if (isToolTagAt(text, tagStart, lineEnd)) {
      const afterTool = tagStart + 4
      const afterWs = skipHorizontalWhitespace(text, afterTool, lineEnd)
      let afterWsCr = afterWs
      while (afterWsCr < lineEnd && (isHorizontalWhitespace(text.charCodeAt(afterWsCr)) || text.charCodeAt(afterWsCr) === CHAR_CR)) {
        afterWsCr += 1
      }
      if (afterWsCr === lineEnd) {
        bodyStart = nextLine
      } else if (afterWs > afterTool && text.charCodeAt(afterWs) === CHAR_LBRACE) {
        bodyStart = afterWs
      }
    } else if (live && lineEnd === len && isPartialToolPrefixAtEof(text, tagStart, lineEnd)) {
      if (i > keepStart) {
        chunks.push(text.slice(keepStart, i))
      }
      keepStart = len
      break
    }

    if (bodyStart === -1) {
      i = nextLine
      continue
    }

    const fenceLineStart = i
    let j = bodyStart
    let inString = false
    let escaped = false
    let braceDepth = 0
    let closedEnd = -1
    let closedNextLine = len

    while (j < len) {
      const atLineStart = text.charCodeAt(j - 1) === CHAR_LF
      if (atLineStart && !inString && braceDepth === 0) {
        const closePos = skipHorizontalWhitespace(text, j, len)
        if (startsWithTripleBacktick(text, closePos, len)) {
          let q = closePos + 3
          while (q < len && isHorizontalWhitespace(text.charCodeAt(q))) {
            q += 1
          }
          const hasCr = q < len && text.charCodeAt(q) === CHAR_CR
          const lineBreakPos = hasCr ? q + 1 : q
          if (lineBreakPos === len || text.charCodeAt(lineBreakPos) === CHAR_LF) {
            closedEnd = q
            closedNextLine = lineBreakPos < len ? lineBreakPos + 1 : len
            break
          }
        }
      }

      const ch = text.charCodeAt(j)
      if (inString) {
        if (escaped) {
          escaped = false
        } else if (ch === CHAR_BACKSLASH) {
          escaped = true
        } else if (ch === CHAR_QUOTE) {
          inString = false
        }
      } else if (ch === CHAR_QUOTE) {
        inString = true
      } else if (ch === CHAR_LBRACE) {
        braceDepth += 1
      } else if (ch === CHAR_RBRACE && braceDepth > 0) {
        braceDepth -= 1
      }
      j += 1
    }

    if (closedEnd !== -1) {
      if (fenceLineStart > keepStart) {
        chunks.push(text.slice(keepStart, fenceLineStart))
      }
      keepStart = closedEnd
      i = closedNextLine
      continue
    }

    // Reached EOF without a balanced closing fence. Never backtrack.
    if (live) {
      if (fenceLineStart > keepStart) {
        chunks.push(text.slice(keepStart, fenceLineStart))
      }
      keepStart = len
    }
    break
  }

  if (keepStart < len) {
    chunks.push(text.slice(keepStart))
  }

  const stripped = chunks.length === 0 ? '' : chunks.length === 1 ? chunks[0] : chunks.join('')
  return stripped
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Model outputs contain raw ```tool fences (delegation/document calls). Strip
 * them from bubble text: the delegation card, task status, and structured tool
 * badges already show the action. Returns '' when the message was only a tool
 * call.
 */
export function stripToolFences(text: string): string {
  return scanToolFences(text, false)
}

/**
 * Streaming variant: frames are accumulated and a ```tool block may be only
 * half-emitted (open fence, partial "tool" prefix). Hides the unfinished tool
 * tail so raw fence syntax never flashes in the live bubble, while leaving
 * ordinary Markdown code fences visible.
 */
export function stripToolFencesLive(text: string): string {
  return scanToolFences(text, true)
}
