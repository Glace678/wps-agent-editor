/**
 * Zero-dependency pure Word text matching core shared by:
 * - word-document-ops.ts (real ProseMirror execution)
 * - virtual-batch-state.ts (sequential virtual batch state progression)
 * - document-preview.ts (via virtual-batch-state.ts strict replace preview)
 *
 * IMPORTANT: Do NOT import SuperDoc, ProseMirror, FortuneSheet, MuPDF, or any DOM runtime here.
 */

export type WordMatchableBlockKind = 'heading' | 'paragraph' | 'listItem' | 'table'

export interface WordMatchableTableCell {
  readonly row: number // 1-based
  readonly col: number // 1-based
  readonly text: string
}

export interface WordMatchableBlock {
  readonly blockIndex: number // 1-based
  readonly kind: WordMatchableBlockKind
  readonly text: string
  readonly cells?: readonly WordMatchableTableCell[]
}

/** Normalized text along with exact character-index mapping back to raw text. */
export interface NormalizedMapping {
  normalized: string
  /** For each index i in `normalized`, original start char offset (inclusive). */
  rawStarts: number[]
  /** For each index i in `normalized`, original end char offset (exclusive). */
  rawEnds: number[]
}

export interface WordTextRange {
  readonly start: number
  readonly end: number
}

export type WordTextMatchMode = 'exact' | 'normalized'

export interface WordTextCandidate {
  readonly source: 'block' | 'cell' | 'crossBlock'
  readonly blockIndex: number
  readonly charStart: number
  readonly charEnd: number
  readonly blockText: string
  readonly matchedText: string
  readonly snippet: string
  readonly matchMode: WordTextMatchMode
  readonly cellRow?: number
  readonly cellCol?: number
  readonly segmentBlockIndexes?: readonly number[]
  readonly spanBlockIndexes?: readonly number[]
}

export interface WordTextCandidateSummary {
  readonly occurrence: number
  readonly blockIndex: number
  readonly snippet: string
}

export type WordTextCandidateSelection<T extends WordTextCandidate = WordTextCandidate> =
  | {
      readonly ok: true
      readonly selected: T[]
    }
  | {
      readonly ok: false
      readonly error: 'MATCH_NOT_FOUND'
    }
  | {
      readonly ok: false
      readonly error: 'OCCURRENCE_OUT_OF_RANGE'
      readonly matchCount: number
      readonly requestedOccurrence: number
    }
  | {
      readonly ok: false
      readonly error: 'AMBIGUOUS_MATCH'
      readonly matchCount: number
      readonly candidates: WordTextCandidateSummary[]
    }

export function normalizeCharForMatch(ch: string): string | null {
  switch (ch) {
    case '\u201C': // “
    case '\u201D': // ”
    case '\u201E': // „
    case '\u201F': // ‟
    case '\u00AB': // «
    case '\u00BB': // »
      return '"'
    case '\u2018': // ‘
    case '\u2019': // ’
    case '\u201A': // ‚
    case '\u201B': // ‛
      return "'"
    case '\u2013': // –
    case '\u2014': // —
    case '\u2212': // −
      return '-'
    case '\u00A0': // NBSP
    case '\u2002':
    case '\u2003':
    case '\u2009':
    case '\u202F':
    case '\u3000':
    case '\t':
      return ' '
    case '\u200B': // ZWSP
    case '\u200C':
    case '\u200D':
    case '\uFEFF':
      return null // strip invisible zero-width formatting characters
    default:
      return ch
  }
}

export function buildNormalizedMapping(raw: string): NormalizedMapping {
  let normalized = ''
  const rawStarts: number[] = []
  const rawEnds: number[] = []
  let i = 0
  while (i < raw.length) {
    const mapped = normalizeCharForMatch(raw[i])
    if (mapped === null) {
      i += 1
      continue
    }
    if (mapped === ' ') {
      const runStart = i
      i += 1
      while (i < raw.length) {
        const next = normalizeCharForMatch(raw[i])
        if (next === ' ' || next === null) {
          i += 1
        } else {
          break
        }
      }
      normalized += ' '
      rawStarts.push(runStart)
      rawEnds.push(i)
      continue
    }
    normalized += mapped
    rawStarts.push(i)
    rawEnds.push(i + 1)
    i += 1
  }
  return { normalized, rawStarts, rawEnds }
}

export function normalizeSearchNeedle(raw: string): string {
  return buildNormalizedMapping(raw).normalized
}

export function makeWordMatchSnippet(text: string, start: number, end: number): string {
  const left = Math.max(0, start - 32)
  const right = Math.min(text.length, end + 32)
  const prefix = left > 0 ? '...' : ''
  const suffix = right < text.length ? '...' : ''
  return `${prefix}${text.slice(left, right)}${suffix}`
}

function findRangesInText(
  text: string,
  search: string,
  mode: WordTextMatchMode,
): WordTextRange[] {
  const ranges: WordTextRange[] = []
  if (!text || !search) {
    return ranges
  }

  if (mode === 'exact') {
    let idx = 0
    while (idx <= text.length - search.length) {
      const found = text.indexOf(search, idx)
      if (found < 0) {
        break
      }
      ranges.push({ start: found, end: found + search.length })
      idx = found + Math.max(1, search.length)
    }
    return ranges
  }

  const normNeedle = normalizeSearchNeedle(search)
  if (!normNeedle) {
    return ranges
  }
  const map = buildNormalizedMapping(text)
  let idx = 0
  while (idx <= map.normalized.length - normNeedle.length) {
    const found = map.normalized.indexOf(normNeedle, idx)
    if (found < 0) {
      break
    }
    const rawStart = map.rawStarts[found]
    const rawEnd = map.rawEnds[found + normNeedle.length - 1]
    if (rawStart !== undefined && rawEnd !== undefined && rawEnd >= rawStart) {
      ranges.push({ start: rawStart, end: rawEnd })
    }
    idx = found + Math.max(1, normNeedle.length)
  }
  return ranges
}

interface OrderedWordTextCandidate {
  readonly candidate: WordTextCandidate
  readonly dedupKey: string
  readonly startBlockOrder: number
  readonly cellOrder: number
  readonly startLocalOffset: number
  readonly endBlockOrder: number
  readonly endLocalOffset: number
}

interface BlockBoundary {
  readonly blockIndex: number
  readonly blockOrder: number
  readonly start: number
  readonly end: number
}

function collectOrderedCrossBlockCandidates(
  targetBlocks: readonly WordMatchableBlock[],
  blockOrderByIndex: ReadonlyMap<number, number>,
  search: string,
  mode: WordTextMatchMode,
): OrderedWordTextCandidate[] {
  // Only bridge contiguous non-table leaf blocks with text so a multi-line replace
  // never spans across an intervening table or empty block.
  const segments: WordMatchableBlock[][] = []
  let current: WordMatchableBlock[] = []
  for (const b of targetBlocks) {
    const isLeafWithText = b.kind !== 'table' && b.text.length > 0
    if (!isLeafWithText) {
      if (current.length >= 2) {
        segments.push(current)
      }
      current = []
      continue
    }
    const prev = current[current.length - 1]
    if (prev && b.blockIndex !== prev.blockIndex + 1) {
      if (current.length >= 2) {
        segments.push(current)
      }
      current = [b]
    } else {
      current.push(b)
    }
  }
  if (current.length >= 2) {
    segments.push(current)
  }

  const out: OrderedWordTextCandidate[] = []
  for (const segment of segments) {
    let combinedText = ''
    const boundaries: BlockBoundary[] = []
    for (let i = 0; i < segment.length; i += 1) {
      const b = segment[i]
      if (i > 0) {
        combinedText += '\n'
      }
      const shift = combinedText.length
      combinedText += b.text
      boundaries.push({
        blockIndex: b.blockIndex,
        blockOrder: blockOrderByIndex.get(b.blockIndex) ?? i,
        start: shift,
        end: combinedText.length,
      })
    }

    const segmentBlockIndexes = segment.map((b) => b.blockIndex)
    const ranges = findRangesInText(combinedText, search, mode)
    for (const range of ranges) {
      const startOwner = boundaries.find(
        (bb) => range.start >= bb.start && range.start <= bb.end,
      ) ?? boundaries[0]
      const endOwner = boundaries.find(
        (bb) => range.end >= bb.start && range.end <= bb.end,
      ) ?? boundaries[boundaries.length - 1]
      const startLocal = range.start - startOwner.start
      const endLocal = range.end - endOwner.start

      // If the match stays completely inside a single block, key it identically to
      // the single-block pass so deduplication preserves the single-block candidate.
      const dedupKey = startOwner.blockIndex === endOwner.blockIndex
        ? `block:${startOwner.blockIndex}:${startLocal}:${endLocal}`
        : `cross:${startOwner.blockIndex}:${startLocal}:${endOwner.blockIndex}:${endLocal}`

      const spanBlockIndexes = boundaries
        .filter((bb) => bb.end >= range.start && bb.start <= range.end)
        .map((bb) => bb.blockIndex)

      out.push({
        candidate: {
          source: 'crossBlock',
          blockIndex: startOwner.blockIndex,
          charStart: range.start,
          charEnd: range.end,
          blockText: combinedText,
          matchedText: combinedText.slice(range.start, range.end),
          snippet: makeWordMatchSnippet(combinedText, range.start, range.end),
          matchMode: mode,
          segmentBlockIndexes,
          spanBlockIndexes,
        },
        dedupKey,
        startBlockOrder: startOwner.blockOrder,
        cellOrder: -1,
        startLocalOffset: startLocal,
        endBlockOrder: endOwner.blockOrder,
        endLocalOffset: endLocal,
      })
    }
  }
  return out
}

export function collectWordTextCandidates(
  blocks: readonly WordMatchableBlock[],
  search: string,
  blockIndexFilter?: number,
): { candidates: WordTextCandidate[]; matchMode: WordTextMatchMode } {
  if (!search) {
    return { candidates: [], matchMode: 'exact' }
  }

  const targetBlocks = typeof blockIndexFilter === 'number'
    ? blocks.filter((b) => b.blockIndex === blockIndexFilter)
    : blocks

  const blockOrderByIndex = new Map<number, number>()
  for (let i = 0; i < targetBlocks.length; i += 1) {
    blockOrderByIndex.set(targetBlocks[i].blockIndex, i)
  }

  const searchInMode = (mode: WordTextMatchMode): WordTextCandidate[] => {
    const ordered: OrderedWordTextCandidate[] = []

    for (let blockOrder = 0; blockOrder < targetBlocks.length; blockOrder += 1) {
      const block = targetBlocks[blockOrder]
      if (block.kind === 'table' && block.cells) {
        for (let cellOrder = 0; cellOrder < block.cells.length; cellOrder += 1) {
          const cell = block.cells[cellOrder]
          const ranges = findRangesInText(cell.text, search, mode)
          for (const range of ranges) {
            ordered.push({
              candidate: {
                source: 'cell',
                blockIndex: block.blockIndex,
                charStart: range.start,
                charEnd: range.end,
                blockText: cell.text,
                matchedText: cell.text.slice(range.start, range.end),
                snippet: makeWordMatchSnippet(cell.text, range.start, range.end),
                matchMode: mode,
                cellRow: cell.row,
                cellCol: cell.col,
              },
              dedupKey: `cell:${block.blockIndex}:${cell.row}:${cell.col}:${range.start}:${range.end}`,
              startBlockOrder: blockOrder,
              cellOrder,
              startLocalOffset: range.start,
              endBlockOrder: blockOrder,
              endLocalOffset: range.end,
            })
          }
        }
      } else {
        const ranges = findRangesInText(block.text, search, mode)
        for (const range of ranges) {
          ordered.push({
            candidate: {
              source: 'block',
              blockIndex: block.blockIndex,
              charStart: range.start,
              charEnd: range.end,
              blockText: block.text,
              matchedText: block.text.slice(range.start, range.end),
              snippet: makeWordMatchSnippet(block.text, range.start, range.end),
              matchMode: mode,
            },
            dedupKey: `block:${block.blockIndex}:${range.start}:${range.end}`,
            startBlockOrder: blockOrder,
            cellOrder: -1,
            startLocalOffset: range.start,
            endBlockOrder: blockOrder,
            endLocalOffset: range.end,
          })
        }
      }
    }

    if (search.includes('\n') && targetBlocks.length >= 2) {
      ordered.push(
        ...collectOrderedCrossBlockCandidates(targetBlocks, blockOrderByIndex, search, mode),
      )
    }

    if (ordered.length <= 1) {
      return ordered.map((entry) => entry.candidate)
    }

    const seen = new Set<string>()
    const deduped: OrderedWordTextCandidate[] = []
    for (const entry of ordered) {
      if (seen.has(entry.dedupKey)) {
        continue
      }
      seen.add(entry.dedupKey)
      deduped.push(entry)
    }

    deduped.sort((a, b) => {
      if (a.startBlockOrder !== b.startBlockOrder) {
        return a.startBlockOrder - b.startBlockOrder
      }
      if (a.cellOrder !== b.cellOrder) {
        return a.cellOrder - b.cellOrder
      }
      if (a.startLocalOffset !== b.startLocalOffset) {
        return a.startLocalOffset - b.startLocalOffset
      }
      if (a.endBlockOrder !== b.endBlockOrder) {
        return a.endBlockOrder - b.endBlockOrder
      }
      return a.endLocalOffset - b.endLocalOffset
    })

    return deduped.map((entry) => entry.candidate)
  }

  const exact = searchInMode('exact')
  if (exact.length > 0) {
    return { candidates: exact, matchMode: 'exact' }
  }
  const normalized = searchInMode('normalized')
  return { candidates: normalized, matchMode: 'normalized' }
}

export function filterWordCandidatesByAnchors<T extends Pick<WordTextCandidate, 'blockText' | 'charStart' | 'charEnd'>>(
  candidates: readonly T[],
  before?: string,
  after?: string,
): T[] {
  if (!before && !after) {
    return [...candidates]
  }
  const normBefore = before ? normalizeSearchNeedle(before) : ''
  const normAfter = after ? normalizeSearchNeedle(after) : ''
  return candidates.filter((c) => {
    if (before) {
      const left = c.blockText.slice(Math.max(0, c.charStart - before.length - 48), c.charStart)
      if (!left.includes(before) && !normalizeSearchNeedle(left).includes(normBefore)) {
        return false
      }
    }
    if (after) {
      const right = c.blockText.slice(c.charEnd, Math.min(c.blockText.length, c.charEnd + after.length + 48))
      if (!right.includes(after) && !normalizeSearchNeedle(right).includes(normAfter)) {
        return false
      }
    }
    return true
  })
}

export function selectWordTextCandidates<T extends WordTextCandidate>(
  candidates: readonly T[],
  options: { all?: boolean; occurrence?: number },
): WordTextCandidateSelection<T> {
  if (candidates.length === 0) {
    return { ok: false, error: 'MATCH_NOT_FOUND' }
  }

  if (options.all) {
    return { ok: true, selected: [...candidates] }
  }

  if (typeof options.occurrence === 'number' && Number.isFinite(options.occurrence)) {
    const occ = Math.floor(options.occurrence)
    if (occ < 1 || occ > candidates.length) {
      return {
        ok: false,
        error: 'OCCURRENCE_OUT_OF_RANGE',
        matchCount: candidates.length,
        requestedOccurrence: occ,
      }
    }
    return { ok: true, selected: [candidates[occ - 1]] }
  }

  if (candidates.length > 1) {
    return {
      ok: false,
      error: 'AMBIGUOUS_MATCH',
      matchCount: candidates.length,
      candidates: candidates.slice(0, 8).map((c, idx) => ({
        occurrence: idx + 1,
        blockIndex: c.blockIndex,
        snippet: c.snippet,
      })),
    }
  }

  return { ok: true, selected: [candidates[0]] }
}

export function applyWordTextRanges(
  text: string,
  ranges: readonly WordTextRange[],
  replace: string,
): string {
  if (ranges.length === 0) {
    return text
  }
  const sortedDesc = [...ranges].sort((a, b) => {
    if (b.start !== a.start) {
      return b.start - a.start
    }
    return b.end - a.end
  })
  let out = text
  for (const range of sortedDesc) {
    out = `${out.slice(0, range.start)}${replace}${out.slice(range.end)}`
  }
  return out
}
