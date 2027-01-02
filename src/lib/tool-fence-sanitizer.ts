const TOOL_BLOCK = /(?<!`)```(?:tool(?:[_-]?call)?)(?=[ \t\r\n])[\s\S]*?```(?!`)/gi
const TOOL_FENCE_TAGS = ['tool', 'tool_call', 'tool-call', 'toolcall'] as const
const TOOL_FENCE_TAG_RE = /^(?:tool(?:[_-]?call)?)(?:$|\s)/

function stripToolBlocksOutsideDeepFences(text: string): string {
  if (!text.includes('````')) {
    return text.replace(TOOL_BLOCK, '')
  }
  const lines = text.split('\n')
  const out: string[] = []
  let plainBuffer: string[] = []
  let deepFenceLen = 0

  const flushPlain = () => {
    if (plainBuffer.length > 0) {
      out.push(plainBuffer.join('\n').replace(TOOL_BLOCK, ''))
      plainBuffer = []
    }
  }

  for (const line of lines) {
    const match = /^\s*(`{4,})(.*)$/.exec(line)
    if (deepFenceLen === 0) {
      if (match) {
        flushPlain()
        deepFenceLen = match[1].length
        out.push(line)
      } else {
        plainBuffer.push(line)
      }
    } else {
      out.push(line)
      if (match && match[2].trim().length === 0 && match[1].length >= deepFenceLen) {
        deepFenceLen = 0
      }
    }
  }
  flushPlain()
  return out.join('\n')
}

/**
 * Model outputs contain raw ```tool fences (delegation/document calls). Strip
 * them from bubble text: the delegation card, task status, and structured tool
 * badges already show the action. Returns '' when the message was only a tool
 * call.
 */
export function stripToolFences(text: string): string {
  return stripToolBlocksOutsideDeepFences(text)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * True when a fence info string identifies a (possibly half-emitted) tool
 * fence: exact tool protocol tags ("tool", "tool_call", "tool-call",
 * "toolcall", case-insensitive, optionally followed by whitespace/payload), or
 * a partial prefix typed mid-stream such as "t"/"to"/"too"/"tool_".
 */
function isToolLikeFenceTag(tag: string): boolean {
  const normalized = tag.trim().toLowerCase()
  if (normalized.length === 0) {
    return false
  }
  if (TOOL_FENCE_TAG_RE.test(normalized)) {
    return true
  }
  return TOOL_FENCE_TAGS.some((candidate) => candidate.startsWith(normalized))
}

/**
 * After complete ```tool blocks are removed, drop only an *unclosed* tool fence
 * that is still streaming. A normal, still-open Markdown code fence (e.g. an
 * unclosed ```python or ```tooltip) must stay visible — it is not a tool call.
 */
function stripUnclosedToolFenceLive(text: string): string {
  const lines = text.split('\n')
  let openTag: string | null = null
  let openFenceLen = 0
  let openIndex = -1
  for (let i = 0; i < lines.length; i++) {
    const match = /^\s*(`{3,})(.*)$/.exec(lines[i])
    if (!match) {
      continue
    }
    const fenceLen = match[1].length
    const rest = match[2].trim()
    if (openTag === null) {
      openTag = rest
      openFenceLen = fenceLen
      openIndex = i
    } else if (rest.length === 0 && fenceLen >= openFenceLen) {
      // A closing fence balances the currently open one.
      openTag = null
      openFenceLen = 0
      openIndex = -1
    }
  }
  if (openTag === null) {
    return text
  }
  // Unterminated fence at EOF: hide only when it is a (partial) 3-backtick tool fence.
  return openFenceLen === 3 && isToolLikeFenceTag(openTag)
    ? lines.slice(0, openIndex).join('\n')
    : text
}

/**
 * Streaming variant: frames are accumulated and a ```tool block may be only
 * half-emitted (open fence, partial "tool" prefix). Hides the unfinished tool
 * tail so raw fence syntax never flashes in the live bubble, while leaving
 * ordinary Markdown code fences visible.
 */
export function stripToolFencesLive(text: string): string {
  const closed = stripToolFences(text)
  return stripUnclosedToolFenceLive(closed).trim()
}
