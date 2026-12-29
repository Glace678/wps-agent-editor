const TOOL_BLOCK = /```tool[\s\S]*?```/gi

/**
 * Model outputs contain raw ```tool fences (delegation/document calls). Strip
 * them from bubble text: the delegation card, task status, and structured tool
 * badges already show the action. Returns '' when the message was only a tool
 * call.
 */
export function stripToolFences(text: string): string {
  return text
    .replace(TOOL_BLOCK, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * True when a fence info string identifies a (possibly half-emitted) tool
 * fence: "tool", or a partial prefix typed mid-stream such as "t"/"to"/"too".
 */
function isToolLikeFenceTag(tag: string): boolean {
  return tag.length > 0 && ('tool'.startsWith(tag) || tag.startsWith('tool'))
}

/**
 * After complete ```tool blocks are removed, drop only an *unclosed* tool fence
 * that is still streaming. A normal, still-open Markdown code fence (e.g. an
 * unclosed ```python) must stay visible — it is not a tool call.
 */
function stripUnclosedToolFenceLive(text: string): string {
  const lines = text.split('\n')
  let openTag: string | null = null
  let openIndex = -1
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*```/.test(lines[i])) continue
    if (openTag === null) {
      openTag = lines[i].replace(/^\s*```/, '').trim()
      openIndex = i
    } else {
      // A closing fence balances the currently open one.
      openTag = null
      openIndex = -1
    }
  }
  if (openTag === null) return text
  // Unterminated fence at EOF: hide only when it is a (partial) tool fence.
  return isToolLikeFenceTag(openTag) ? lines.slice(0, openIndex).join('\n') : text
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
