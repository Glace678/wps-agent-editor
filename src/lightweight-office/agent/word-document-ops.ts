import type {
  AgentEditCommand,
  DocumentLocateTarget,
  DocumentOperationResult,
  WordDocumentVersion,
} from '@/types/document'
import { escapeHtmlText } from '../utils/html-escape'
import {
  jsonUtf8ByteLength,
  READ_RESULT_ENVELOPE_SAFE_BYTES,
  sliceStringToJsonUtf8Bytes,
  utf8ByteLength,
} from './read-result-envelope'

export const AGENT_EDIT_META_KEY = 'waeAgentEdit'
export const WORD_MAX_READ_CHARS = 48_000
export const WORD_MAX_READ_BYTES = 180 * 1024
export const WORD_AUTO_OUTLINE_MIN_CHARS = 24_000
export const WORD_AUTO_OUTLINE_MIN_BLOCKS = 120

export interface WordRunSpan {
  text: string
  from: number
  to: number
  charStart: number
  charEnd: number
  marks: readonly unknown[]
}

export interface WordInlineObstacle {
  kind: string
  from: number
  to: number
  charOffset: number
  isAtom: boolean
}

export interface WordTableCellInfo {
  row: number // 1-based
  col: number // 1-based
  nodePos: number
  nodeSize: number
  contentFrom: number
  contentTo: number
  text: string
  runs: WordRunSpan[]
  obstacles?: WordInlineObstacle[]
}

export interface WordBlockInfo {
  blockIndex: number // 1-based
  kind: 'heading' | 'paragraph' | 'listItem' | 'table'
  headingLevel?: number
  listMarker?: string
  tableIndex?: number // 1-based for kind === 'table'
  nodePos: number
  nodeSize: number
  contentFrom: number
  contentTo: number
  from: number
  to: number
  headingPath: string[]
  contextHash: string
  occurrence: number
  text: string
  runs: WordRunSpan[]
  obstacles?: WordInlineObstacle[]
  cells?: WordTableCellInfo[]
  rowCount?: number
  colCount?: number
}

export interface WordSectionInfo {
  headingIndex: number // 1-based
  blockIndex: number // 1-based (= startBlock)
  title: string
  level: number
  startBlock: number
  endBlock: number
}

export interface WordTableIndexInfo {
  tableIndex: number // 1-based
  blockIndex: number // 1-based
  headingPath: string[]
  rowCount: number
  colCount: number
  headerPreview: string
}

export interface WordStructureCacheKey {
  filePath: string
  documentGeneration: number
  revision: number
}

export interface WordStructureIndex {
  key: WordStructureCacheKey | null
  blocks: WordBlockInfo[]
  sections: WordSectionInfo[]
  tables: WordTableIndexInfo[]
  totalBlocks: number
  paragraphCount: number
  tableCount: number
  builtAt: number
}

export interface WordBlockMetadata {
  blockIndex: number
  kind: WordBlockInfo['kind']
  headingLevel?: number
  listMarker?: string
  tableIndex?: number
  from: number
  to: number
  headingPath: string[]
  contextHash: string
  occurrence: number
}

export interface WordReadOptions {
  startBlock?: number
  endBlock?: number
  search?: string
  mode?: 'outline' | 'slice' | 'search'
  sectionHeading?: string
  tableIndex?: number
  includeBlocksMetadata?: boolean
  cacheKey?: WordStructureCacheKey
  stableRef?: {
    blockIndex?: number
    tableIndex?: number
    sectionHeading?: string
  } | string
}

export type ReadWordDocumentOptions = WordReadOptions

export type WordLocateResolution =
  | {
      status: 'found'
      block: WordBlockInfo
      from: number
      to: number
      nodeFrom: number
      nodeTo: number
    }
  | { status: 'STALE_VERSION' }
  | { status: 'NOT_FOUND' }

interface TextMatchCandidate {
  from: number
  to: number
  blockIndex: number
  charStart: number
  charEnd: number
  blockText: string
  snippet: string
  matchMode: 'exact' | 'normalized'
  runs: WordRunSpan[]
  obstacles: WordInlineObstacle[]
  matchedText: string
}

/** Normalized text along with exact character-index mapping back to raw text. */
interface NormalizedMapping {
  normalized: string
  /** For each index i in `normalized`, original start char offset (inclusive). */
  rawStarts: number[]
  /** For each index i in `normalized`, original end char offset (exclusive). */
  rawEnds: number[]
}

function normalizeCharForMatch(ch: string): string | null {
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
        if (next === ' ' || next === null) i += 1
        else break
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

function normalizeSearchNeedle(raw: string): string {
  return buildNormalizedMapping(raw).normalized
}

function isStructuredPmDoc(doc: any): boolean {
  return Boolean(
    doc
    && typeof doc.childCount === 'number'
    && typeof doc.forEach === 'function',
  )
}

function nodeTypeName(node: any): string {
  return String(node?.type?.name ?? '')
}

const INLINE_OBSTACLE_NODE_NAMES = new Set([
  'crossreference',
  'cross_reference',
  'image',
  'drawing',
  'bookmarkstart',
  'bookmark_start',
  'bookmarkend',
  'bookmark_end',
  'fieldannotation',
  'field_annotation',
  'sequencefield',
  'sequence_field',
  'documentstatfield',
  'document_stat_field',
  'footnote',
  'endnote',
  'math',
  'shape',
  'textbox',
])

function detectHeadingLevel(node: any): number | undefined {
  const name = nodeTypeName(node).toLowerCase()
  if (name === 'heading') {
    const level = Number(node?.attrs?.level ?? node?.attrs?.headingLevel ?? 1)
    return Number.isFinite(level) && level >= 1 && level <= 6 ? Math.floor(level) : 1
  }
  const styleId = String(
    node?.attrs?.paragraphProperties?.styleId
    ?? node?.attrs?.paragraphProperties?.pStyle
    ?? node?.attrs?.pStyle
    ?? node?.attrs?.styleId
    ?? node?.attrs?.style
    ?? '',
  ).trim()
  const headingMatch = styleId.match(/^heading\s*([1-6])$/i)
  if (headingMatch) {
    return Number(headingMatch[1])
  }
  if (/^title$/i.test(styleId)) {
    return 1
  }
  return undefined
}

function detectListMarker(node: any, listContext?: { ordered: boolean; index: number }): string | undefined {
  if (listContext) {
    return listContext.ordered ? `${listContext.index}.` : '-'
  }
  const markerText = typeof node?.attrs?.listRendering?.markerText === 'string'
    ? node.attrs.listRendering.markerText.trim()
    : ''
  if (markerText.length > 0) {
    return markerText
  }
  const numPr = node?.attrs?.paragraphProperties?.numberingProperties
    ?? node?.attrs?.paragraphProperties?.numPr
    ?? node?.attrs?.numPr
  if (numPr && typeof numPr === 'object') {
    const hasActiveNumId = numPr.numId !== undefined
      && numPr.numId !== null
      && String(numPr.numId) !== '0'
      && String(numPr.numId) !== ''
    if (hasActiveNumId || (numPr.numId === undefined && numPr.ilvl !== undefined && numPr.ilvl !== null)) {
      return '-'
    }
  }
  return undefined
}

function collectRunsFromNode(
  node: any,
  basePos: number,
): { text: string; runs: WordRunSpan[]; obstacles: WordInlineObstacle[] } {
  const runs: WordRunSpan[] = []
  const obstacles: WordInlineObstacle[] = []
  let text = ''
  const hasNodeSize = typeof node?.nodeSize === 'number' && Number.isFinite(node.nodeSize) && node.nodeSize >= 2
  const blockMaxContentPos = hasNodeSize ? basePos + node.nodeSize - 1 : Number.POSITIVE_INFINITY

  const visit = (child: any, pos: number, maxPos: number) => {
    if (!child || pos >= maxPos) {
      return
    }
    if (child.isText && typeof child.text === 'string') {
      const endPos = pos + child.text.length
      if (endPos > maxPos) {
        return
      }
      const charStart = text.length
      text += child.text
      runs.push({
        text: child.text,
        from: pos,
        to: endPos,
        charStart,
        charEnd: text.length,
        marks: Array.isArray(child.marks) ? child.marks : [],
      })
      return
    }
    const name = nodeTypeName(child).toLowerCase()
    const childSize = typeof child.nodeSize === 'number' && Number.isFinite(child.nodeSize) && child.nodeSize > 0
      ? child.nodeSize
      : 1
    const childEnd = Math.min(pos + childSize, maxPos)
    if (name === 'hardbreak' || name === 'hard_break' || name === 'br') {
      const charStart = text.length
      text += '\n'
      runs.push({
        text: '\n',
        from: pos,
        to: childEnd,
        charStart,
        charEnd: text.length,
        marks: [],
      })
      return
    }
    if (name === 'tab') {
      const charStart = text.length
      text += '\t'
      runs.push({
        text: '\t',
        from: pos,
        to: childEnd,
        charStart,
        charEnd: text.length,
        marks: [],
      })
      return
    }

    const isAtom = child.isAtom === true || child.type?.spec?.atom === true
    const isLeafNode = child.isLeaf === true || child.childCount === 0
    if (isAtom || INLINE_OBSTACLE_NODE_NAMES.has(name) || isLeafNode) {
      obstacles.push({
        kind: nodeTypeName(child) || 'inlineNode',
        from: pos,
        to: childEnd,
        charOffset: text.length,
        isAtom,
      })
      return
    }

    if (typeof child.forEach === 'function') {
      const innerMaxPos = Math.min(pos + Math.max(1, childSize - 1), maxPos)
      child.forEach((grand: any, offset: number) => {
        visit(grand, pos + 1 + offset, innerMaxPos)
      })
    }
  }
  if (typeof node?.forEach === 'function') {
    node.forEach((child: any, offset: number) => {
      visit(child, basePos + 1 + offset, blockMaxContentPos)
    })
  }
  return { text, runs, obstacles }
}

function collectTableCells(tableNode: any, tablePos: number): {
  cells: WordTableCellInfo[]
  rowCount: number
  colCount: number
} {
  const cells: WordTableCellInfo[] = []
  let rowIndex = 0
  let maxCols = 0

  const walkRows = (container: any, containerPos: number) => {
    if (typeof container?.forEach !== 'function') return
    container.forEach((rowNode: any, rowOffset: number) => {
      const rName = nodeTypeName(rowNode).toLowerCase()
      const rowPos = containerPos + 1 + rowOffset
      if (rName === 'tablerow' || rName === 'table_row' || rName === 'tr') {
        rowIndex += 1
        let colIndex = 0
        if (typeof rowNode.forEach === 'function') {
          rowNode.forEach((cellNode: any, cellOffset: number) => {
            const cName = nodeTypeName(cellNode).toLowerCase()
            if (
              cName === 'tablecell'
              || cName === 'table_cell'
              || cName === 'tableheader'
              || cName === 'table_header'
              || cName === 'tc'
            ) {
              colIndex += 1
              const cellPos = rowPos + 1 + cellOffset
              const cellSize = typeof cellNode.nodeSize === 'number' ? cellNode.nodeSize : 2
              const paragraphs: string[] = []
              const cellRuns: WordRunSpan[] = []
              const cellObstacles: WordInlineObstacle[] = []
              let cellText = ''
              const appendNodeText = (child: any, childPos: number) => {
                const { text, runs, obstacles } = collectRunsFromNode(child, childPos)
                if (paragraphs.length > 0 && (text.length > 0 || runs.length > 0)) {
                  cellText += '\n'
                }
                const shift = cellText.length
                for (const run of runs) {
                  cellRuns.push({
                    ...run,
                    charStart: run.charStart + shift,
                    charEnd: run.charEnd + shift,
                  })
                }
                for (const obstacle of obstacles) {
                  cellObstacles.push({
                    ...obstacle,
                    charOffset: obstacle.charOffset + shift,
                  })
                }
                cellText += text
                paragraphs.push(text)
              }
              if (typeof cellNode.forEach === 'function') {
                cellNode.forEach((child: any, childOffset: number) => {
                  appendNodeText(child, cellPos + 1 + childOffset)
                })
              }
              cells.push({
                row: rowIndex,
                col: colIndex,
                nodePos: cellPos,
                nodeSize: cellSize,
                contentFrom: cellPos + 1,
                contentTo: cellPos + Math.max(1, cellSize - 1),
                text: cellText,
                runs: cellRuns,
                obstacles: cellObstacles,
              })
            }
          })
        }
        if (colIndex > maxCols) maxCols = colIndex
      } else if (typeof rowNode.forEach === 'function') {
        walkRows(rowNode, rowPos)
      }
    })
  }

  walkRows(tableNode, tablePos)
  return { cells, rowCount: rowIndex, colCount: maxCols }
}

export function collectWordBlocks(doc: any): WordBlockInfo[] {
  const blocks: WordBlockInfo[] = []
  let tableCounter = 0

  if (isStructuredPmDoc(doc)) {
    const pushLeafBlock = (
      node: any,
      pos: number,
      listContext?: { ordered: boolean; index: number },
      outerBounds?: { nodePos: number; nodeSize: number },
    ) => {
      const nodeSize = typeof node.nodeSize === 'number' ? node.nodeSize : 2
      const { text, runs, obstacles } = collectRunsFromNode(node, pos)
      const headingLevel = detectHeadingLevel(node)
      const listMarker = headingLevel ? undefined : detectListMarker(node, listContext)
      const kind: WordBlockInfo['kind'] = headingLevel
        ? 'heading'
        : listMarker
          ? 'listItem'
          : 'paragraph'
      const contentFrom = pos + 1
      const contentTo = pos + Math.max(1, nodeSize - 1)
      blocks.push({
        blockIndex: blocks.length + 1,
        kind,
        headingLevel,
        listMarker,
        nodePos: outerBounds ? outerBounds.nodePos : pos,
        nodeSize: outerBounds ? outerBounds.nodeSize : nodeSize,
        contentFrom,
        contentTo,
        from: contentFrom,
        to: contentTo,
        headingPath: [],
        contextHash: '',
        occurrence: 1,
        text,
        runs,
        obstacles,
      })
    }

    const isListNodeName = (name: string): boolean =>
      name === 'bulletlist' || name === 'bullet_list' || name === 'orderedlist' || name === 'ordered_list'

    const walkList = (listNode: any, listPos: number, ordered: boolean) => {
      let idx = 0
      if (typeof listNode.forEach !== 'function') return
      listNode.forEach((item: any, itemOffset: number) => {
        idx += 1
        const itemPos = listPos + 1 + itemOffset
        const itemSize = typeof item.nodeSize === 'number' ? item.nodeSize : 2
        const itemBounds = { nodePos: itemPos, nodeSize: itemSize }
        if (typeof item.forEach === 'function') {
          let emitted = false
          item.forEach((inner: any, innerOffset: number) => {
            const innerPos = itemPos + 1 + innerOffset
            const innerName = nodeTypeName(inner).toLowerCase()
            if (innerName === 'paragraph' || innerName === 'heading') {
              if (!emitted) {
                pushLeafBlock(inner, innerPos, { ordered, index: idx }, itemBounds)
                emitted = true
              } else {
                pushLeafBlock(inner, innerPos)
              }
            } else if (isListNodeName(innerName)) {
              walkList(inner, innerPos, innerName.includes('ordered'))
            } else {
              walk(inner, innerPos, false)
            }
          })
          if (!emitted) pushLeafBlock(item, itemPos, { ordered, index: idx }, itemBounds)
        } else {
          pushLeafBlock(item, itemPos, { ordered, index: idx }, itemBounds)
        }
      })
    }

    const walk = (container: any, basePos: number, isRoot: boolean) => {
      container.forEach((node: any, offset: number) => {
        const pos = isRoot ? offset : basePos + 1 + offset
        const name = nodeTypeName(node).toLowerCase()
        if (name === 'table') {
          tableCounter += 1
          const nodeSize = typeof node.nodeSize === 'number' ? node.nodeSize : 2
          const { cells, rowCount, colCount } = collectTableCells(node, pos)
          const rowGroups = new Map<number, WordTableCellInfo[]>()
          for (const cell of cells) {
            const list = rowGroups.get(cell.row) ?? []
            list.push(cell)
            rowGroups.set(cell.row, list)
          }
          const tableText = [...rowGroups.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([, rowCells]) => rowCells.map((c) => c.text.replace(/\n/g, ' ')).join(' | '))
            .join('\n')
          const tableContentFrom = pos + 1
          const tableContentTo = pos + Math.max(1, nodeSize - 1)
          blocks.push({
            blockIndex: blocks.length + 1,
            kind: 'table',
            tableIndex: tableCounter,
            nodePos: pos,
            nodeSize,
            contentFrom: tableContentFrom,
            contentTo: tableContentTo,
            from: tableContentFrom,
            to: tableContentTo,
            headingPath: [],
            contextHash: '',
            occurrence: 1,
            text: tableText,
            runs: cells.flatMap((c) => c.runs),
            obstacles: cells.flatMap((c) => c.obstacles ?? []),
            cells,
            rowCount,
            colCount,
          })
          return
        }
        if (isListNodeName(name)) {
          walkList(node, pos, name.includes('ordered'))
          return
        }
        if (name === 'paragraph' || name === 'heading' || node.isTextblock) {
          pushLeafBlock(node, pos)
          return
        }
        if (typeof node.forEach === 'function' && node.childCount > 0) {
          walk(node, pos, false)
          return
        }
        pushLeafBlock(node, pos)
      })
    }

    walk(doc, 0, true)
    enrichWordBlocks(blocks)
    return blocks
  }

  // Fallback for lightweight mock docs (e.g. unit tests exposing only `descendants`).
  if (typeof doc?.descendants === 'function') {
    const runs: WordRunSpan[] = []
    let text = ''
    let minPos = Number.POSITIVE_INFINITY
    let maxPos = 0
    doc.descendants((node: any, pos: number) => {
      if (!node?.isText || typeof node.text !== 'string') return
      const charStart = text.length
      text += node.text
      const to = pos + node.text.length
      if (pos < minPos) minPos = pos
      if (to > maxPos) maxPos = to
      runs.push({
        text: node.text,
        from: pos,
        to,
        charStart,
        charEnd: text.length,
        marks: Array.isArray(node.marks) ? node.marks : [],
      })
    })
    if (runs.length > 0) {
      const contentFrom = Number.isFinite(minPos) ? minPos : 1
      blocks.push({
        blockIndex: 1,
        kind: 'paragraph',
        nodePos: Number.isFinite(minPos) ? Math.max(0, minPos - 1) : 0,
        nodeSize: Math.max(2, maxPos - (Number.isFinite(minPos) ? Math.max(0, minPos - 1) : 0) + 1),
        contentFrom,
        contentTo: maxPos,
        from: contentFrom,
        to: maxPos,
        headingPath: [],
        contextHash: '',
        occurrence: 1,
        text,
        runs,
      })
    }
  }
  enrichWordBlocks(blocks)
  return blocks
}

function fnv1aHashHex(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function normalizeBlockTextForIndex(text: string): string {
  return normalizeSearchNeedle(text).trim()
}

function enrichWordBlocks(blocks: WordBlockInfo[]): void {
  const headingStack: Array<{ level: number; title: string }> = []
  const occurrenceCounts = new Map<string, number>()
  const normalizedTexts: string[] = new Array<string>(blocks.length)

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!
    const norm = normalizeBlockTextForIndex(block.text)
    normalizedTexts[i] = norm
    const nextOcc = (occurrenceCounts.get(norm) ?? 0) + 1
    occurrenceCounts.set(norm, nextOcc)
    block.occurrence = nextOcc

    if (block.kind === 'heading') {
      const level = block.headingLevel ?? 1
      while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= level) {
        headingStack.pop()
      }
      headingStack.push({ level, title: block.text.trim() })
    }
    block.headingPath = headingStack.map((item) => item.title)
  }

  for (let i = 0; i < blocks.length; i += 1) {
    const prevNorm = i > 0 ? normalizedTexts[i - 1]!.slice(0, 120) : ''
    const currNorm = normalizedTexts[i]!.slice(0, 200)
    const nextNorm = i + 1 < blocks.length ? normalizedTexts[i + 1]!.slice(0, 120) : ''
    blocks[i]!.contextHash = fnv1aHashHex(`${prevNorm}\u0000${currNorm}\u0000${nextNorm}`)
  }
}

export function buildWordStructureIndex(
  doc: unknown,
  key: WordStructureCacheKey | null = null,
): WordStructureIndex {
  const blocks = collectWordBlocks(doc)
  const totalBlocks = blocks.length
  const sections: WordSectionInfo[] = []
  const tables: WordTableIndexInfo[] = []

  for (const block of blocks) {
    if (block.kind === 'heading') {
      sections.push({
        headingIndex: sections.length + 1,
        blockIndex: block.blockIndex,
        title: block.text,
        level: block.headingLevel ?? 1,
        startBlock: block.blockIndex,
        endBlock: totalBlocks,
      })
    } else if (block.kind === 'table') {
      const headerCells = (block.cells ?? []).filter((cell) => cell.row === 1)
      const headerPreview = headerCells
        .map((cell) => cell.text.replace(/\s+/g, ' ').trim())
        .filter((cellText) => cellText.length > 0)
        .join(' | ')
        .slice(0, 160)
      tables.push({
        tableIndex: block.tableIndex ?? (tables.length + 1),
        blockIndex: block.blockIndex,
        headingPath: [...block.headingPath],
        rowCount: block.rowCount ?? 0,
        colCount: block.colCount ?? 0,
        headerPreview,
      })
    }
  }

  for (let i = 0; i < sections.length; i += 1) {
    const current = sections[i]!
    for (let j = i + 1; j < sections.length; j += 1) {
      const candidate = sections[j]!
      if (candidate.level <= current.level) {
        current.endBlock = Math.max(current.startBlock, candidate.startBlock - 1)
        break
      }
    }
  }

  const tableCount = tables.length
  const paragraphCount = totalBlocks - tableCount
  return {
    key: key ? { ...key } : null,
    blocks,
    sections,
    tables,
    totalBlocks,
    paragraphCount,
    tableCount,
    builtAt: Date.now(),
  }
}

interface WordStructureCacheEntry {
  docRef: unknown
  index: WordStructureIndex
  lastAccessedAt: number
}

function serializeWordCacheKey(key: WordStructureCacheKey): string {
  return `${key.filePath}\u0000${key.documentGeneration}\u0000${key.revision}`
}

export class WordStructureIndexCache {
  private readonly entries = new Map<string, WordStructureCacheEntry>()
  private readonly maxEntries: number
  private hits = 0
  private misses = 0
  private invalidations = 0

  constructor(maxEntries = 16) {
    this.maxEntries = Math.max(1, maxEntries)
  }

  get(key: WordStructureCacheKey, doc: unknown): WordStructureIndex | null {
    const serialized = serializeWordCacheKey(key)
    const entry = this.entries.get(serialized)
    if (!entry || entry.docRef !== doc) {
      return null
    }
    entry.lastAccessedAt = Date.now()
    this.hits += 1
    return entry.index
  }

  getOrBuild(doc: unknown, key?: WordStructureCacheKey): WordStructureIndex {
    if (key) {
      const cached = this.get(key, doc)
      if (cached) {
        return cached
      }
    }
    this.misses += 1
    const index = buildWordStructureIndex(doc, key ?? null)
    if (key) {
      const serialized = serializeWordCacheKey(key)
      if (this.entries.size >= this.maxEntries && !this.entries.has(serialized)) {
        const oldestKey = this.entries.keys().next().value
        if (typeof oldestKey === 'string') {
          this.entries.delete(oldestKey)
        }
      }
      this.entries.set(serialized, {
        docRef: doc,
        index,
        lastAccessedAt: Date.now(),
      })
    }
    return index
  }

  invalidate(filePath?: string): void {
    if (!filePath) {
      if (this.entries.size > 0) {
        this.invalidations += 1
        this.entries.clear()
      }
      return
    }
    const prefix = `${filePath}\u0000`
    let removed = false
    for (const cacheKey of [...this.entries.keys()]) {
      if (cacheKey.startsWith(prefix)) {
        this.entries.delete(cacheKey)
        removed = true
      }
    }
    if (removed) {
      this.invalidations += 1
    }
  }

  evictIdle(maxAgeMs: number, now = Date.now()): number {
    let evicted = 0
    for (const [cacheKey, entry] of [...this.entries.entries()]) {
      if (now - entry.lastAccessedAt >= maxAgeMs) {
        this.entries.delete(cacheKey)
        evicted += 1
      }
    }
    return evicted
  }

  clear(): void {
    this.entries.clear()
  }

  getStats(): { hits: number; misses: number; invalidations: number; size: number } {
    return {
      hits: this.hits,
      misses: this.misses,
      invalidations: this.invalidations,
      size: this.entries.size,
    }
  }

  resetStats(): void {
    this.hits = 0
    this.misses = 0
    this.invalidations = 0
  }
}

export const wordStructureIndexCache = new WordStructureIndexCache()

function matchesHeadingPath(actual: readonly string[], expected: readonly string[]): boolean {
  if (actual.length !== expected.length) {
    return false
  }
  for (let i = 0; i < actual.length; i += 1) {
    if (normalizeBlockTextForIndex(actual[i]!).toLowerCase() !== normalizeBlockTextForIndex(expected[i]!).toLowerCase()) {
      return false
    }
  }
  return true
}

function blockContainsSearchText(block: WordBlockInfo, searchText: string): boolean {
  const trimmed = searchText.trim()
  if (!trimmed) {
    return true
  }
  if (block.text.includes(trimmed)) {
    return true
  }
  const normBlock = normalizeSearchNeedle(block.text)
  const normNeedle = normalizeSearchNeedle(trimmed)
  if (normNeedle.length > 0 && normBlock.includes(normNeedle)) {
    return true
  }
  return normNeedle.length > 0 && normBlock.toLowerCase().includes(normNeedle.toLowerCase())
}

function narrowBlockRangeBySearchText(
  block: WordBlockInfo,
  searchText: string | undefined,
): { from: number; to: number } {
  const trimmed = searchText?.trim()
  if (trimmed && block.runs.length > 0) {
    const exactMatches = findMatchesInSegment(
      block.blockIndex,
      block.text,
      block.runs,
      block.obstacles ?? [],
      trimmed,
      'exact',
    )
    if (exactMatches.length > 0) {
      return { from: exactMatches[0]!.from, to: exactMatches[0]!.to }
    }
    const normalizedMatches = findMatchesInSegment(
      block.blockIndex,
      block.text,
      block.runs,
      block.obstacles ?? [],
      trimmed,
      'normalized',
    )
    if (normalizedMatches.length > 0) {
      return { from: normalizedMatches[0]!.from, to: normalizedMatches[0]!.to }
    }
  }
  return { from: block.from, to: block.to }
}

function makeFoundLocateResolution(
  block: WordBlockInfo,
  searchText: string | undefined,
): WordLocateResolution {
  const narrowed = narrowBlockRangeBySearchText(block, searchText)
  return {
    status: 'found',
    block,
    from: narrowed.from,
    to: narrowed.to,
    nodeFrom: block.nodePos,
    nodeTo: block.nodePos + block.nodeSize,
  }
}

export function resolveWordLocateTarget(
  index: WordStructureIndex,
  target: DocumentLocateTarget,
): WordLocateResolution {
  const blocks = index.blocks
  const stableRef = target.stableRef
  const requestedBlockIndex = typeof target.blockIndex === 'number' && Number.isFinite(target.blockIndex)
    ? Math.floor(target.blockIndex)
    : undefined

  if (stableRef) {
    let candidates = blocks
    if (typeof stableRef.tableIndex === 'number' && Number.isFinite(stableRef.tableIndex)) {
      const targetTable = Math.floor(stableRef.tableIndex)
      candidates = candidates.filter((b) => b.kind === 'table' && b.tableIndex === targetTable)
    } else {
      const refText = stableRef.text?.trim()
      if (refText) {
        candidates = candidates.filter((b) => blockContainsSearchText(b, refText))
      }

      const byAll = candidates.filter((b) => {
        if (stableRef.headingPath && !matchesHeadingPath(b.headingPath, stableRef.headingPath)) {
          return false
        }
        if (stableRef.contextHash && b.contextHash !== stableRef.contextHash) {
          return false
        }
        if (typeof stableRef.occurrence === 'number' && b.occurrence !== stableRef.occurrence) {
          return false
        }
        return true
      })

      if (byAll.length === 1) {
        candidates = byAll
      } else {
        const byPathAndHash = stableRef.headingPath && stableRef.contextHash
          ? candidates.filter((b) => (
              matchesHeadingPath(b.headingPath, stableRef.headingPath!)
              && b.contextHash === stableRef.contextHash
            ))
          : []
        if (byPathAndHash.length === 1) {
          candidates = byPathAndHash
        } else {
          const byPathAndOcc = stableRef.headingPath && typeof stableRef.occurrence === 'number'
            ? candidates.filter((b) => (
                matchesHeadingPath(b.headingPath, stableRef.headingPath!)
                && b.occurrence === stableRef.occurrence
              ))
            : []
          if (byPathAndOcc.length === 1) {
            candidates = byPathAndOcc
          } else {
            const byHash = stableRef.contextHash
              ? candidates.filter((b) => b.contextHash === stableRef.contextHash)
              : []
            if (byHash.length === 1) {
              candidates = byHash
            } else if (typeof stableRef.occurrence === 'number' && (refText || target.searchText?.trim())) {
              const needle = refText || target.searchText!.trim()
              const matchingText = blocks.filter((b) => blockContainsSearchText(b, needle))
              const byDocOcc = matchingText.filter((b) => b.occurrence === stableRef.occurrence)
              if (byDocOcc.length === 1) {
                candidates = byDocOcc
              } else {
                const nth = matchingText[Math.max(0, Math.floor(stableRef.occurrence) - 1)]
                candidates = nth ? [nth] : []
              }
            } else {
              candidates = []
            }
          }
        }
      }
    }

    if (candidates.length === 0) {
      return { status: 'NOT_FOUND' }
    }
    const resolved = candidates[0]!
    if (requestedBlockIndex !== undefined && resolved.blockIndex !== requestedBlockIndex) {
      return { status: 'STALE_VERSION' }
    }
    return makeFoundLocateResolution(resolved, target.searchText ?? stableRef.text)
  }

  if (requestedBlockIndex !== undefined) {
    const block = blocks.find((b) => b.blockIndex === requestedBlockIndex)
    if (!block) {
      return { status: 'NOT_FOUND' }
    }
    if (target.searchText?.trim() && !blockContainsSearchText(block, target.searchText)) {
      const movedElsewhere = blocks.some((b) => blockContainsSearchText(b, target.searchText!))
      if (movedElsewhere) {
        return { status: 'STALE_VERSION' }
      }
      return { status: 'NOT_FOUND' }
    }
    return makeFoundLocateResolution(block, target.searchText)
  }

  if (typeof target.position?.offset === 'number' && Number.isFinite(target.position.offset)) {
    const offset = Math.floor(target.position.offset)
    const block = blocks.find((b) => offset >= b.nodePos && offset <= b.nodePos + b.nodeSize)
    if (block) {
      const endOffset = typeof target.position.endOffset === 'number' && Number.isFinite(target.position.endOffset)
        ? Math.max(offset, Math.floor(target.position.endOffset))
        : block.to
      return {
        status: 'found',
        block,
        from: offset,
        to: endOffset,
        nodeFrom: block.nodePos,
        nodeTo: block.nodePos + block.nodeSize,
      }
    }
    return { status: 'NOT_FOUND' }
  }

  if (target.searchText?.trim()) {
    const block = blocks.find((b) => blockContainsSearchText(b, target.searchText!))
    if (block) {
      return makeFoundLocateResolution(block, target.searchText)
    }
    return { status: 'NOT_FOUND' }
  }

  return { status: 'NOT_FOUND' }
}

export function truncateWordFallbackText(
  rawText: string,
  options?: { maxChars?: number; maxBytes?: number },
): {
  content: string
  truncated: boolean
  totalChars: number
  shownChars: number
  totalBytes: number
  shownBytes: number
} {
  const maxChars = options?.maxChars ?? WORD_MAX_READ_CHARS
  const maxBytes = options?.maxBytes ?? WORD_MAX_READ_BYTES
  const totalChars = rawText.length
  const totalBytes = utf8ByteLength(rawText)

  if (totalChars <= maxChars && totalBytes <= maxBytes) {
    return {
      content: rawText,
      truncated: false,
      totalChars,
      shownChars: totalChars,
      totalBytes,
      shownBytes: totalBytes,
    }
  }

  const noticeTemplate = (shown: number) => (
    `\n[Truncated fallback Word text at ${shown} of ${totalChars} chars to stay within IPC safety limits. Wait for SuperDoc to finish loading and call read_document with {"mode":"outline"} or {"startBlock":1,"endBlock":80} for structured pagination.]`
  )
  const reservedNoticeBytes = utf8ByteLength(noticeTemplate(totalChars))
  const budgetBytes = Math.max(256, maxBytes - reservedNoticeBytes)
  const budgetChars = Math.max(128, maxChars - noticeTemplate(totalChars).length)

  let low = 0
  let high = Math.min(totalChars, budgetChars)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (utf8ByteLength(rawText.slice(0, mid)) <= budgetBytes) {
      low = mid
    } else {
      high = mid - 1
    }
  }

  let cut = low
  const lastNewline = rawText.lastIndexOf('\n', cut)
  if (lastNewline > Math.floor(cut * 0.75)) {
    cut = lastNewline
  }
  const sliced = rawText.slice(0, cut)
  const content = `${sliced}${noticeTemplate(cut)}`
  return {
    content,
    truncated: true,
    totalChars,
    shownChars: cut,
    totalBytes,
    shownBytes: utf8ByteLength(content),
  }
}

function formatBlockLine(block: WordBlockInfo): string {
  if (block.kind === 'table' && block.cells) {
    const tIdx = block.tableIndex ?? 1
    const byRow = new Map<number, WordTableCellInfo[]>()
    for (const cell of block.cells) {
      const list = byRow.get(cell.row) ?? []
      list.push(cell)
      byRow.set(cell.row, list)
    }
    const header = `[P${block.blockIndex} | Table T${tIdx} (${block.rowCount ?? byRow.size}x${block.colCount ?? 0})]`
    const rows = [...byRow.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, rowCells]) =>
        rowCells
          .map((c) => `[T${tIdx} R${c.row}C${c.col}] ${c.text.replace(/\n/g, ' / ')}`)
          .join(' | '),
      )
    return [header, ...rows].join('\n')
  }
  if (block.kind === 'heading') {
    return `[P${block.blockIndex} | H${block.headingLevel ?? 1}] ${block.text}`
  }
  if (block.kind === 'listItem') {
    return `[P${block.blockIndex} | list:${block.listMarker ?? '-'}] ${block.text}`
  }
  return `[P${block.blockIndex}] ${block.text}`
}

function resolveSelectionSummary(editor: any, blocks: WordBlockInfo[]): {
  blockIndex?: number
  from: number
  to: number
  selectedText?: string
} | null {
  const sel = editor?.state?.selection
  if (!sel || typeof sel.from !== 'number' || typeof sel.to !== 'number') return null
  const block = blocks.find((b) => sel.from >= b.nodePos && sel.from <= b.nodePos + b.nodeSize)
  let selectedText: string | undefined
  if (sel.to > sel.from && typeof editor?.state?.doc?.textBetween === 'function') {
    try {
      selectedText = String(editor.state.doc.textBetween(sel.from, sel.to, '\n') ?? '').slice(0, 200)
    } catch {
      selectedText = undefined
    }
  }
  return {
    blockIndex: block?.blockIndex,
    from: sel.from,
    to: sel.to,
    selectedText,
  }
}

function toWordBlockMetadata(block: WordBlockInfo): WordBlockMetadata {
  return {
    blockIndex: block.blockIndex,
    kind: block.kind,
    ...(block.headingLevel !== undefined ? { headingLevel: block.headingLevel } : {}),
    ...(block.listMarker !== undefined ? { listMarker: block.listMarker } : {}),
    ...(block.tableIndex !== undefined ? { tableIndex: block.tableIndex } : {}),
    from: block.from,
    to: block.to,
    headingPath: block.headingPath,
    contextHash: block.contextHash,
    occurrence: block.occurrence,
  }
}

function findMatchingSection(
  sections: readonly WordSectionInfo[],
  headingQuery: string,
): WordSectionInfo | null {
  const trimmed = headingQuery.trim()
  if (!trimmed) {
    return null
  }
  const lower = trimmed.toLowerCase()
  const normLower = normalizeSearchNeedle(trimmed).trim().toLowerCase()

  const exact = sections.find((s) => s.title.trim().toLowerCase() === lower)
  if (exact) {
    return exact
  }
  const normExact = sections.find((s) => normalizeSearchNeedle(s.title).trim().toLowerCase() === normLower)
  if (normExact) {
    return normExact
  }
  const partial = sections.find((s) => (
    s.title.toLowerCase().includes(lower)
    || normalizeSearchNeedle(s.title).toLowerCase().includes(normLower)
  ))
  return partial ?? null
}

function hasExplicitWordReadSelector(options?: WordReadOptions): boolean {
  if (!options) {
    return false
  }
  if (options.mode !== undefined) {
    return true
  }
  if (options.sectionHeading && options.sectionHeading.trim().length > 0) {
    return true
  }
  if (options.startBlock !== undefined || options.endBlock !== undefined) {
    return true
  }
  if (options.tableIndex !== undefined) {
    return true
  }
  if (options.search && options.search.trim().length > 0) {
    return true
  }
  if (typeof options.stableRef === 'string') {
    return options.stableRef.trim().length > 0
  }
  if (options.stableRef && typeof options.stableRef === 'object') {
    if (options.stableRef.sectionHeading && options.stableRef.sectionHeading.trim().length > 0) {
      return true
    }
    if (options.stableRef.tableIndex !== undefined || options.stableRef.blockIndex !== undefined) {
      return true
    }
  }
  return false
}

function buildBoundedWordOutlineResult(params: {
  totalBlocks: number
  paragraphCount: number
  tableCount: number
  totalChars: number
  sections: WordSectionInfo[]
  tables: WordTableIndexInfo[]
  selection: ReturnType<typeof resolveSelectionSummary>
  docVersion?: WordDocumentVersion
  autoOutline: boolean
  blocksMetadata?: WordBlockMetadata[]
}): DocumentOperationResult {
  const {
    totalBlocks,
    paragraphCount,
    tableCount,
    totalChars,
    sections,
    tables,
    selection,
    docVersion,
    autoOutline,
    blocksMetadata,
  } = params

  const assemble = (
    sectionCount: number,
    tableKeepCount: number,
    includeBlocks: boolean,
    truncated: boolean,
    previewCharLimit?: number,
  ): DocumentOperationResult => {
    const keptSections = sections.slice(0, sectionCount).map((section) => {
      if (previewCharLimit === undefined || section.title.length <= previewCharLimit) {
        return section
      }
      return {
        ...section,
        title: `${section.title.slice(0, previewCharLimit)}...`,
      }
    })
    const keptTables = tables.slice(0, tableKeepCount).map((table) => {
      if (previewCharLimit === undefined || table.headerPreview.length <= previewCharLimit) {
        return table
      }
      return {
        ...table,
        headerPreview: `${table.headerPreview.slice(0, previewCharLimit)}...`,
      }
    })
    const keptOutline = keptSections.map((s) => ({
      blockIndex: s.blockIndex,
      level: s.level,
      text: s.title,
    }))
    const lines: string[] = [
      `[Word Outline: ${totalBlocks} blocks (${paragraphCount} paragraphs, ${tableCount} tables)]`,
    ]
    if (keptSections.length > 0) {
      lines.push('[Sections]')
      for (const section of keptSections) {
        lines.push(`[H${section.level} | P${section.startBlock}-P${section.endBlock}] ${section.title}`)
      }
    }
    if (keptTables.length > 0) {
      lines.push('[Tables]')
      for (const table of keptTables) {
        const preview = table.headerPreview ? ` ${table.headerPreview}` : ''
        lines.push(`[T${table.tableIndex} | P${table.blockIndex} (${table.rowCount}x${table.colCount})]${preview}`)
      }
    }
    if (autoOutline) {
      lines.push(
        `[Auto-outline: document exceeds default slice threshold (${totalBlocks} blocks, ${totalChars} chars). Call read_document with {"mode":"slice","sectionHeading":"..."}, {"mode":"slice","startBlock":1,"endBlock":80}, or {"mode":"slice","tableIndex":1} to read content.]`,
      )
    }
    let nextStartBlock: number | undefined
    if (truncated) {
      if (keptSections.length < sections.length) {
        nextStartBlock = sections[keptSections.length]!.startBlock
      } else if (keptTables.length < tables.length) {
        nextStartBlock = tables[keptTables.length]!.blockIndex
      } else {
        nextStartBlock = 1
      }
      const nextEndBlock = Math.min(totalBlocks, nextStartBlock + 79)
      lines.push(
        `[Outline truncated: showing ${keptSections.length}/${sections.length} sections and ${keptTables.length}/${tables.length} tables to stay within IPC byte budget. Call read_document with {"mode":"slice","startBlock":${nextStartBlock},"endBlock":${nextEndBlock}} or {"mode":"slice","search":"..."} to inspect further.]`,
      )
    }
    return {
      success: true,
      mode: 'outline',
      content: lines.join('\n'),
      totalBlocks,
      paragraphCount,
      tableCount,
      outline: keptOutline,
      sections: keptSections,
      tables: keptTables,
      selection,
      truncated,
      ...(autoOutline ? { autoOutline: true } : {}),
      ...(truncated && nextStartBlock !== undefined ? { nextStartBlock } : {}),
      ...(docVersion ? { docVersion } : {}),
      ...(includeBlocks && blocksMetadata ? { blocks: blocksMetadata } : {}),
    }
  }

  const fullResult = assemble(sections.length, tables.length, Boolean(blocksMetadata), false)
  if (jsonUtf8ByteLength(fullResult) <= READ_RESULT_ENVELOPE_SAFE_BYTES) {
    return fullResult
  }

  if (blocksMetadata) {
    const withoutBlocks = assemble(sections.length, tables.length, false, true)
    if (jsonUtf8ByteLength(withoutBlocks) <= READ_RESULT_ENVELOPE_SAFE_BYTES) {
      return withoutBlocks
    }
  }

  const totalItems = sections.length + tables.length
  const findBestFit = (previewCharLimit?: number): DocumentOperationResult | null => {
    let low = 0
    let high = totalItems
    let best: DocumentOperationResult | null = null
    while (low <= high) {
      const mid = Math.floor((low + high) / 2)
      const secKeep = Math.min(mid, sections.length)
      const tblKeep = Math.max(0, mid - sections.length)
      const candidate = assemble(secKeep, tblKeep, false, true, previewCharLimit)
      if (jsonUtf8ByteLength(candidate) <= READ_RESULT_ENVELOPE_SAFE_BYTES) {
        best = candidate
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    return best
  }

  const trimmed = findBestFit()
  if (trimmed) {
    return trimmed
  }
  const compactTrimmed = findBestFit(160)
  if (compactTrimmed) {
    return compactTrimmed
  }
  return assemble(0, 0, false, true, 64)
}

function buildBoundedWordSliceResult(params: {
  mode: 'outline' | 'slice' | 'search'
  headerLine: string
  shownBlocks: Array<{ blockIndex: number; line: string }>
  initiallyTruncated: boolean
  totalBlocks: number
  paragraphCount: number
  tableCount: number
  outline: Array<{ blockIndex: number; level: number; text: string }>
  selection: ReturnType<typeof resolveSelectionSummary>
  docVersion?: WordDocumentVersion
  blocksMetadata?: WordBlockMetadata[]
}): DocumentOperationResult {
  const {
    mode,
    headerLine,
    shownBlocks,
    initiallyTruncated,
    totalBlocks,
    paragraphCount,
    tableCount,
    outline,
    selection,
    docVersion,
    blocksMetadata,
  } = params

  const assemble = (
    blockCount: number,
    outlineCount: number,
    includeBlocks: boolean,
    truncated: boolean,
    singleLineOverride?: string,
  ): DocumentOperationResult => {
    const lines: string[] = [headerLine]
    let lastShownBlock = 0
    if (singleLineOverride !== undefined) {
      lines.push(singleLineOverride)
      if (shownBlocks.length > 0) {
        lastShownBlock = shownBlocks[0]!.blockIndex
      }
    } else {
      for (let i = 0; i < blockCount; i += 1) {
        const entry = shownBlocks[i]!
        lines.push(entry.line)
        lastShownBlock = entry.blockIndex
      }
    }
    let nextStartBlock: number | undefined
    if (truncated) {
      if (lastShownBlock > 0 && lastShownBlock < totalBlocks) {
        nextStartBlock = lastShownBlock + 1
      } else if (lastShownBlock === 0 && totalBlocks > 0) {
        nextStartBlock = 1
      }
      const nextFrom = nextStartBlock ?? Math.min(totalBlocks, Math.max(1, lastShownBlock))
      const nextTo = Math.min(totalBlocks, nextFrom + 79)
      lines.push(
        `[Truncated after P${lastShownBlock} of ${totalBlocks} blocks. Call read_document with {"startBlock": ${nextFrom}, "endBlock": ${nextTo}} to read more.]`,
      )
    }
    return {
      success: true,
      mode,
      content: lines.join('\n'),
      totalBlocks,
      paragraphCount,
      tableCount,
      outline: outline.slice(0, outlineCount),
      selection,
      truncated,
      ...(truncated && nextStartBlock !== undefined ? { nextStartBlock } : {}),
      ...(docVersion ? { docVersion } : {}),
      ...(includeBlocks && blocksMetadata ? { blocks: blocksMetadata } : {}),
    }
  }

  const initial = assemble(shownBlocks.length, outline.length, Boolean(blocksMetadata), initiallyTruncated)
  if (jsonUtf8ByteLength(initial) <= READ_RESULT_ENVELOPE_SAFE_BYTES) {
    return initial
  }

  // 1. Try dropping optional blocks metadata first.
  if (blocksMetadata) {
    const withoutBlocks = assemble(shownBlocks.length, outline.length, false, true)
    if (jsonUtf8ByteLength(withoutBlocks) <= READ_RESULT_ENVELOPE_SAFE_BYTES) {
      return withoutBlocks
    }
  }

  // 2. Trim outline if outline metadata alone leaves insufficient room for content.
  let outlineKeep = outline.length
  const emptyWithFullOutline = assemble(0, outlineKeep, false, true)
  if (jsonUtf8ByteLength(emptyWithFullOutline) > READ_RESULT_ENVELOPE_SAFE_BYTES - 4096) {
    let low = 0
    let high = outline.length
    let bestOutline = 0
    while (low <= high) {
      const mid = Math.floor((low + high) / 2)
      const candidate = assemble(0, mid, false, true)
      if (jsonUtf8ByteLength(candidate) <= READ_RESULT_ENVELOPE_SAFE_BYTES - 4096) {
        bestOutline = mid
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    outlineKeep = bestOutline
  }

  // 3. Binary-search complete blocks that fit within the serialized JSON byte budget.
  if (shownBlocks.length > 1) {
    let low = 1
    let high = shownBlocks.length
    let bestFit: DocumentOperationResult | null = null
    while (low <= high) {
      const mid = Math.floor((low + high) / 2)
      const candidate = assemble(mid, outlineKeep, false, true)
      if (jsonUtf8ByteLength(candidate) <= READ_RESULT_ENVELOPE_SAFE_BYTES) {
        bestFit = candidate
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    if (bestFit) {
      return bestFit
    }
  }

  // 4. Single block exceeds JSON byte budget (e.g., quote/escape-dense paragraph): slice safely.
  if (shownBlocks.length > 0) {
    const baseEnvelope = assemble(0, outlineKeep, false, true)
    const availableJsonBytes = Math.max(
      256,
      READ_RESULT_ENVELOPE_SAFE_BYTES - jsonUtf8ByteLength(baseEnvelope) - 64,
    )
    const clippedLine = sliceStringToJsonUtf8Bytes(shownBlocks[0]!.line, availableJsonBytes)
    const clippedResult = assemble(1, outlineKeep, false, true, clippedLine)
    if (jsonUtf8ByteLength(clippedResult) <= READ_RESULT_ENVELOPE_SAFE_BYTES) {
      return clippedResult
    }
  }

  return assemble(0, outlineKeep, false, true)
}

export function readWordDocument(
  editor: any,
  options?: WordReadOptions,
): DocumentOperationResult {
  const doc = editor?.state?.doc
  if (!doc) {
    return { success: false, error: 'Word editor not ready' }
  }

  // Lightweight unit-test mocks expose only `textContent` + `descendants` without
  // ProseMirror `childCount`/`forEach`; preserve their exact raw text contract.
  if (!isStructuredPmDoc(doc) && !editor?.doc?.blocks?.list) {
    return { success: true, content: doc.textContent ?? '' }
  }

  const index = options?.cacheKey
    ? wordStructureIndexCache.getOrBuild(doc, options.cacheKey)
    : buildWordStructureIndex(doc)
  const allBlocks = index.blocks
  const totalBlocks = index.totalBlocks
  const tableCount = index.tableCount
  const paragraphCount = index.paragraphCount
  let totalChars = 0
  for (const block of allBlocks) {
    totalChars += block.text.length
  }
  const outline = index.sections.map((s) => ({
    blockIndex: s.blockIndex,
    level: s.level,
    text: s.title,
  }))
  const selection = resolveSelectionSummary(editor, allBlocks)
  const explicitSelector = hasExplicitWordReadSelector(options)
  const exceedsAutoOutlineThreshold =
    totalBlocks > WORD_AUTO_OUTLINE_MIN_BLOCKS || totalChars > WORD_AUTO_OUTLINE_MIN_CHARS
  const autoOutline = !explicitSelector && exceedsAutoOutlineThreshold
  const mode = autoOutline ? 'outline' : (options?.mode ?? 'slice')
  const docVersion: WordDocumentVersion | undefined = options?.cacheKey
    ? {
        filePath: options.cacheKey.filePath,
        documentGeneration: options.cacheKey.documentGeneration,
        revision: options.cacheKey.revision,
      }
    : undefined

  const headerParts = [
    `[Word Document: ${totalBlocks} blocks (${paragraphCount} paragraphs, ${tableCount} tables)]`,
  ]
  if (selection?.blockIndex) {
    headerParts.push(
      selection.selectedText
        ? `[Selection: P${selection.blockIndex} "${selection.selectedText}"]`
        : `[Cursor: P${selection.blockIndex}]`,
    )
  }

  if (mode === 'outline') {
    const blocksMetadata = options?.includeBlocksMetadata
      ? allBlocks.slice(0, 200).map(toWordBlockMetadata)
      : undefined
    return buildBoundedWordOutlineResult({
      totalBlocks,
      paragraphCount,
      tableCount,
      totalChars,
      sections: index.sections,
      tables: index.tables,
      selection,
      docVersion,
      autoOutline,
      blocksMetadata,
    })
  }

  const stableObj = options?.stableRef && typeof options.stableRef === 'object'
    ? options.stableRef
    : undefined
  const requestedSection = (options?.sectionHeading ?? stableObj?.sectionHeading)?.trim()
  const requestedTableIndex = options?.tableIndex ?? stableObj?.tableIndex
  const requestedStartBlock = options?.startBlock ?? stableObj?.blockIndex
  const requestedEndBlock = options?.endBlock ?? (
    options?.startBlock === undefined && stableObj?.blockIndex !== undefined
      ? stableObj.blockIndex
      : undefined
  )

  let filtered = allBlocks
  if (requestedSection) {
    const matchedSection = findMatchingSection(index.sections, requestedSection)
    if (!matchedSection) {
      return {
        success: false,
        errorCode: 'NOT_FOUND',
        error: `Section heading not found: "${requestedSection}"`,
      }
    }
    headerParts.push(`[Section: "${matchedSection.title}" (P${matchedSection.startBlock}-P${matchedSection.endBlock})]`)
    filtered = filtered.filter(
      (b) => b.blockIndex >= matchedSection.startBlock && b.blockIndex <= matchedSection.endBlock,
    )
  }

  if (typeof requestedTableIndex === 'number' && Number.isFinite(requestedTableIndex)) {
    const targetTableIndex = Math.max(1, Math.floor(requestedTableIndex))
    const matchedTable = index.tables.find((t) => t.tableIndex === targetTableIndex)
    if (!matchedTable) {
      return {
        success: false,
        errorCode: 'NOT_FOUND',
        error: `Table #${targetTableIndex} not found`,
      }
    }
    const matchedBlocks = filtered.filter((b) => b.blockIndex === matchedTable.blockIndex)
    if (matchedBlocks.length === 0) {
      return {
        success: false,
        errorCode: 'NOT_FOUND',
        error: `Table #${targetTableIndex} not found`,
      }
    }
    headerParts.push(`[Table: T${matchedTable.tableIndex} @ P${matchedTable.blockIndex}]`)
    filtered = matchedBlocks
  }

  const searchNeedle = options?.search?.trim()
  if (searchNeedle) {
    const normNeedle = normalizeSearchNeedle(searchNeedle).toLowerCase()
    filtered = filtered.filter((b) => {
      if (b.text.toLowerCase().includes(searchNeedle.toLowerCase())) {
        return true
      }
      return normalizeSearchNeedle(b.text).toLowerCase().includes(normNeedle)
    })
  }
  const startBlock = typeof requestedStartBlock === 'number' && Number.isFinite(requestedStartBlock)
    ? Math.max(1, Math.floor(requestedStartBlock))
    : 1
  const endBlock = typeof requestedEndBlock === 'number' && Number.isFinite(requestedEndBlock)
    ? Math.max(startBlock, Math.floor(requestedEndBlock))
    : totalBlocks
  if (requestedStartBlock !== undefined || requestedEndBlock !== undefined) {
    filtered = filtered.filter((b) => b.blockIndex >= startBlock && b.blockIndex <= endBlock)
    headerParts.push(`[Range: P${startBlock}-P${Math.min(endBlock, totalBlocks)}]`)
  }
  if (searchNeedle) {
    headerParts.push(`[Filter: "${searchNeedle}" (${filtered.length} matching blocks)]`)
  }

  const headerLine = headerParts.join(' ')
  const shownBlocks: Array<{ blockIndex: number; line: string }> = []
  let charCount = headerLine.length
  let byteCount = utf8ByteLength(headerLine)
  let jsonByteCount = jsonUtf8ByteLength(headerLine)
  let truncated = false
  for (const block of filtered) {
    const line = formatBlockLine(block)
    const lineBytes = utf8ByteLength(line) + 1
    const lineJsonBytes = jsonUtf8ByteLength(line) + 2
    if (
      shownBlocks.length > 0
      && (
        charCount + line.length + 1 > WORD_MAX_READ_CHARS
        || byteCount + lineBytes > WORD_MAX_READ_BYTES
        || jsonByteCount + lineJsonBytes > READ_RESULT_ENVELOPE_SAFE_BYTES - 2048
      )
    ) {
      truncated = true
      break
    }
    shownBlocks.push({ blockIndex: block.blockIndex, line })
    charCount += line.length + 1
    byteCount += lineBytes
    jsonByteCount += lineJsonBytes
  }

  const blocksMetadata = options?.includeBlocksMetadata === true
    ? filtered.slice(0, 200).map(toWordBlockMetadata)
    : undefined

  return buildBoundedWordSliceResult({
    mode,
    headerLine,
    shownBlocks,
    initiallyTruncated: truncated,
    totalBlocks,
    paragraphCount,
    tableCount,
    outline,
    selection,
    docVersion,
    blocksMetadata,
  })
}

function charOffsetToPmPos(runs: WordRunSpan[], charOffset: number, isEnd: boolean): number | null {
  if (runs.length === 0) return null
  for (const run of runs) {
    if (isEnd) {
      if (charOffset > run.charStart && charOffset <= run.charEnd) {
        return run.from + (charOffset - run.charStart)
      }
    } else if (charOffset >= run.charStart && charOffset < run.charEnd) {
      return run.from + (charOffset - run.charStart)
    }
  }
  const last = runs[runs.length - 1]
  if (charOffset === last.charEnd) return last.to
  const first = runs[0]
  if (charOffset === first.charStart) return first.from
  return null
}

function makeSnippet(text: string, start: number, end: number): string {
  const left = Math.max(0, start - 32)
  const right = Math.min(text.length, end + 32)
  const prefix = left > 0 ? '...' : ''
  const suffix = right < text.length ? '...' : ''
  return `${prefix}${text.slice(left, right)}${suffix}`
}

function findMatchesInSegment(
  blockIndex: number,
  text: string,
  runs: WordRunSpan[],
  obstacles: WordInlineObstacle[],
  search: string,
  mode: 'exact' | 'normalized',
): TextMatchCandidate[] {
  const results: TextMatchCandidate[] = []
  if (!text || runs.length === 0) return results

  if (mode === 'exact') {
    let idx = 0
    while (idx <= text.length - search.length) {
      const found = text.indexOf(search, idx)
      if (found < 0) break
      const charEnd = found + search.length
      const from = charOffsetToPmPos(runs, found, false)
      const to = charOffsetToPmPos(runs, charEnd, true)
      if (from !== null && to !== null && to >= from) {
        results.push({
          from,
          to,
          blockIndex,
          charStart: found,
          charEnd,
          blockText: text,
          snippet: makeSnippet(text, found, charEnd),
          matchMode: 'exact',
          runs,
          obstacles,
          matchedText: text.slice(found, charEnd),
        })
      }
      idx = found + Math.max(1, search.length)
    }
    return results
  }

  const normNeedle = normalizeSearchNeedle(search)
  if (!normNeedle) return results
  const map = buildNormalizedMapping(text)
  let idx = 0
  while (idx <= map.normalized.length - normNeedle.length) {
    const found = map.normalized.indexOf(normNeedle, idx)
    if (found < 0) break
    const rawStart = map.rawStarts[found]
    const rawEnd = map.rawEnds[found + normNeedle.length - 1]
    const from = charOffsetToPmPos(runs, rawStart, false)
    const to = charOffsetToPmPos(runs, rawEnd, true)
    if (from !== null && to !== null && to >= from) {
      results.push({
        from,
        to,
        blockIndex,
        charStart: rawStart,
        charEnd: rawEnd,
        blockText: text,
        snippet: makeSnippet(text, rawStart, rawEnd),
        matchMode: 'normalized',
        runs,
        obstacles,
        matchedText: text.slice(rawStart, rawEnd),
      })
    }
    idx = found + Math.max(1, normNeedle.length)
  }
  return results
}

function findCrossBlockMatches(
  blocks: WordBlockInfo[],
  search: string,
  mode: 'exact' | 'normalized',
): TextMatchCandidate[] {
  // Only bridge contiguous non-table leaf blocks so a multi-line replace can
  // never span across and silently delete an intervening table or empty block.
  const segments: WordBlockInfo[][] = []
  let current: WordBlockInfo[] = []
  for (const b of blocks) {
    const isLeafWithRuns = b.kind !== 'table' && b.runs.length > 0
    if (!isLeafWithRuns) {
      if (current.length >= 2) segments.push(current)
      current = []
      continue
    }
    const prev = current[current.length - 1]
    if (prev && b.blockIndex !== prev.blockIndex + 1) {
      if (current.length >= 2) segments.push(current)
      current = [b]
    } else {
      current.push(b)
    }
  }
  if (current.length >= 2) segments.push(current)

  const allMatches: TextMatchCandidate[] = []
  for (const segment of segments) {
    const combinedRuns: WordRunSpan[] = []
    const combinedObstacles: WordInlineObstacle[] = []
    let combinedText = ''
    const blockBoundaries: Array<{ blockIndex: number; start: number; end: number }> = []
    for (let i = 0; i < segment.length; i++) {
      const b = segment[i]
      if (i > 0) combinedText += '\n'
      const shift = combinedText.length
      for (const run of b.runs) {
        combinedRuns.push({
          ...run,
          charStart: run.charStart + shift,
          charEnd: run.charEnd + shift,
        })
      }
      for (const obstacle of b.obstacles ?? []) {
        combinedObstacles.push({
          ...obstacle,
          charOffset: obstacle.charOffset + shift,
        })
      }
      combinedText += b.text
      blockBoundaries.push({ blockIndex: b.blockIndex, start: shift, end: combinedText.length })
    }

    const rawMatches = findMatchesInSegment(
      segment[0].blockIndex,
      combinedText,
      combinedRuns,
      combinedObstacles,
      search,
      mode,
    )
    for (const m of rawMatches) {
      const owner = blockBoundaries.find((bb) => m.charStart >= bb.start && m.charStart <= bb.end)
      allMatches.push({
        ...m,
        blockIndex: owner?.blockIndex ?? m.blockIndex,
      })
    }
  }
  return allMatches
}

function collectCandidates(
  blocks: WordBlockInfo[],
  search: string,
  blockIndexFilter?: number,
): { candidates: TextMatchCandidate[]; matchMode: 'exact' | 'normalized' } {
  const targetBlocks = typeof blockIndexFilter === 'number'
    ? blocks.filter((b) => b.blockIndex === blockIndexFilter)
    : blocks

  const searchInMode = (mode: 'exact' | 'normalized'): TextMatchCandidate[] => {
    const out: TextMatchCandidate[] = []
    for (const block of targetBlocks) {
      if (block.kind === 'table' && block.cells) {
        for (const cell of block.cells) {
          out.push(
            ...findMatchesInSegment(block.blockIndex, cell.text, cell.runs, cell.obstacles ?? [], search, mode),
          )
        }
      } else {
        out.push(
          ...findMatchesInSegment(block.blockIndex, block.text, block.runs, block.obstacles ?? [], search, mode),
        )
      }
    }
    if (search.includes('\n') && targetBlocks.length >= 2) {
      out.push(...findCrossBlockMatches(targetBlocks, search, mode))
    }
    if (out.length <= 1) return out
    const seen = new Set<string>()
    const deduped: TextMatchCandidate[] = []
    for (const candidate of out) {
      const key = `${candidate.from}:${candidate.to}`
      if (seen.has(key)) continue
      seen.add(key)
      deduped.push(candidate)
    }
    deduped.sort((a, b) => a.from - b.from || a.to - b.to)
    return deduped
  }

  const exact = searchInMode('exact')
  if (exact.length > 0) return { candidates: exact, matchMode: 'exact' }
  const normalized = searchInMode('normalized')
  return { candidates: normalized, matchMode: 'normalized' }
}

function scoreSimilarity(needle: string, haystack: string): number {
  const a = normalizeSearchNeedle(needle).toLowerCase().trim()
  const b = normalizeSearchNeedle(haystack).toLowerCase().trim()
  if (!a || !b) return 0
  if (b.includes(a)) return 1
  const bigrams = (s: string): Set<string> => {
    const set = new Set<string>()
    if (s.length < 2) {
      set.add(s)
      return set
    }
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2))
    return set
  }
  const setA = bigrams(a)
  const setB = bigrams(b)
  let overlap = 0
  for (const g of setA) {
    if (setB.has(g)) overlap += 1
  }
  const denom = Math.max(1, setA.size)
  return Number((overlap / denom).toFixed(3))
}

function findNearestBlocks(blocks: WordBlockInfo[], search: string, limit = 3) {
  return blocks
    .filter((b) => b.text.trim().length > 0)
    .map((b) => ({
      blockIndex: b.blockIndex,
      kind: b.kind,
      score: scoreSimilarity(search, b.text),
      snippet: b.text.slice(0, 160),
    }))
    .filter((entry) => entry.score > 0.15)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
}

function filterByAnchors(
  candidates: TextMatchCandidate[],
  before?: string,
  after?: string,
): TextMatchCandidate[] {
  if (!before && !after) return candidates
  const normBefore = before ? normalizeSearchNeedle(before) : ''
  const normAfter = after ? normalizeSearchNeedle(after) : ''
  return candidates.filter((c) => {
    if (before) {
      const left = c.blockText.slice(Math.max(0, c.charStart - before.length - 48), c.charStart)
      if (!left.includes(before) && !normalizeSearchNeedle(left).includes(normBefore)) return false
    }
    if (after) {
      const right = c.blockText.slice(c.charEnd, Math.min(c.blockText.length, c.charEnd + after.length + 48))
      if (!right.includes(after) && !normalizeSearchNeedle(right).includes(normAfter)) return false
    }
    return true
  })
}

function findOverlappingInlineObstacles(
  obstacles: readonly WordInlineObstacle[],
  from: number,
  to: number,
): WordInlineObstacle[] {
  if (obstacles.length === 0) {
    return []
  }
  if (from < to) {
    return obstacles.filter((obs) => obs.from < to && obs.to > from)
  }
  return obstacles.filter((obs) => obs.from < from && from < obs.to)
}

function buildInlineObstacleRejection(
  operation: 'replaceText' | 'formatText',
  blockIndex: number | undefined,
  obstacles: WordInlineObstacle[],
): DocumentOperationResult {
  const kinds = [...new Set(obstacles.map((o) => o.kind))].join(', ')
  const base: DocumentOperationResult = {
    success: false,
    changed: false,
    error: `INLINE_NODE_OBSTACLE: Cannot ${operation} across non-text inline node(s) (${kinds}). Split the edit into separate text-only edits on each side of the node.`,
    blockIndex,
    obstacles: obstacles.map((o) => ({
      kind: o.kind,
      from: o.from,
      to: o.to,
      isAtom: o.isAtom,
    })),
  }
  if (operation === 'replaceText') {
    base.replaced = 0
  }
  return base
}

interface PlannedReplacement {
  match: TextMatchCandidate
  targetFrom: number
  targetTo: number
  replacementChunk: string
  anchorChar: number
}

function planMarkPreservingReplacement(
  match: TextMatchCandidate,
  replaceText: string,
): { plan?: PlannedReplacement; blockedObstacles?: WordInlineObstacle[] } {
  // When the matched span crosses multiple runs, trim whole unchanged prefix
  // and suffix runs so untouched styled runs keep their exact marks intact
  // and single-side edits next to an inline obstacle stay on one side.
  const touchedRuns = match.runs.filter(
    (r) => r.charEnd > match.charStart && r.charStart < match.charEnd,
  )
  let targetFrom = match.from
  let targetTo = match.to
  let replacementChunk = replaceText
  let anchorChar = match.charStart

  if (touchedRuns.length > 1) {
    const oldText = match.matchedText
    let prefixLen = 0
    for (let i = 0; i < touchedRuns.length - 1; i++) {
      const runEndInMatch = Math.min(touchedRuns[i].charEnd, match.charEnd) - match.charStart
      if (runEndInMatch > replaceText.length) {
        break
      }
      if (oldText.slice(prefixLen, runEndInMatch) === replaceText.slice(prefixLen, runEndInMatch)) {
        prefixLen = runEndInMatch
      } else {
        break
      }
    }
    let suffixLen = 0
    for (let i = touchedRuns.length - 1; i > 0; i--) {
      const runStartInMatch = Math.max(touchedRuns[i].charStart, match.charStart) - match.charStart
      if (runStartInMatch < prefixLen) {
        break
      }
      const candidateSuffix = oldText.length - runStartInMatch
      if (prefixLen + candidateSuffix > replaceText.length) {
        break
      }
      if (
        oldText.slice(oldText.length - candidateSuffix, oldText.length - suffixLen)
        === replaceText.slice(replaceText.length - candidateSuffix, replaceText.length - suffixLen)
      ) {
        suffixLen = candidateSuffix
      } else {
        break
      }
    }
    const innerOldStart = match.charStart + prefixLen
    const innerOldEnd = match.charEnd - suffixLen
    const innerReplace = replaceText.slice(prefixLen, replaceText.length - suffixLen)
    const innerFrom = charOffsetToPmPos(match.runs, innerOldStart, false)
    const innerTo = innerOldEnd === innerOldStart
      ? innerFrom
      : charOffsetToPmPos(match.runs, innerOldEnd, true)
    if (innerFrom !== null && innerTo !== null && innerTo >= innerFrom) {
      targetFrom = innerFrom
      targetTo = innerTo
      replacementChunk = innerReplace
      anchorChar = innerOldStart
    }
  }

  const overlapping = findOverlappingInlineObstacles(match.obstacles, targetFrom, targetTo)
  if (overlapping.length > 0) {
    return { blockedObstacles: overlapping }
  }

  return {
    plan: {
      match,
      targetFrom,
      targetTo,
      replacementChunk,
      anchorChar,
    },
  }
}

function applyMarkPreservingReplacement(
  editor: any,
  tr: any,
  plan: PlannedReplacement,
): void {
  const schema = editor?.state?.schema
  const { match, targetFrom, targetTo, replacementChunk, anchorChar } = plan

  // Multi-paragraph replacement: insert text with proper paragraph splits when schema supports it.
  if (replacementChunk.includes('\n') && typeof tr.split === 'function' && schema?.text) {
    const lines = replacementChunk.split(/\r?\n/)
    const anchorRun = match.runs.find((r) => anchorChar >= r.charStart && anchorChar < r.charEnd)
    const marks = anchorRun?.marks ?? []
    tr.delete(targetFrom, targetTo)
    let cursor = targetFrom
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) {
        tr.split(cursor)
        cursor += 2
      }
      if (lines[i].length > 0) {
        const textNode = schema.text(lines[i], marks)
        tr.insert(cursor, textNode)
        cursor += lines[i].length
      }
    }
    return
  }

  // Preserve marks of the anchor run when ProseMirror schema + replaceWith are available.
  const anchorRun = match.runs.find((r) => anchorChar >= r.charStart && anchorChar < r.charEnd)
    ?? match.runs.find((r) => anchorChar >= r.charStart && anchorChar <= r.charEnd)

  if (schema?.text && typeof tr.replaceWith === 'function' && anchorRun && anchorRun.marks.length > 0) {
    if (replacementChunk.length === 0) {
      if (typeof tr.delete === 'function') {
        tr.delete(targetFrom, targetTo)
      } else {
        tr.insertText('', targetFrom, targetTo)
      }
    } else {
      tr.replaceWith(targetFrom, targetTo, schema.text(replacementChunk, anchorRun.marks))
    }
    return
  }

  tr.insertText(replacementChunk, targetFrom, targetTo)
}

export function replaceWordTextEnhanced(
  editor: any,
  command: AgentEditCommand,
): DocumentOperationResult {
  const search = command.search ?? ''
  const replace = command.replace ?? ''
  const all = Boolean(command.all)
  if (!search) return { success: false, error: 'Empty search' }
  if (!editor?.state?.doc || !editor?.view) {
    return { success: false, error: 'Word editor not ready' }
  }

  const blocks = collectWordBlocks(editor.state.doc)
  const blockFilter = typeof command.blockIndex === 'number' && Number.isFinite(command.blockIndex)
    ? Math.floor(command.blockIndex)
    : undefined
  const { candidates: rawCandidates, matchMode } = collectCandidates(blocks, search, blockFilter)
  const anchored = filterByAnchors(rawCandidates, command.before, command.after)

  if (anchored.length === 0) {
    const nearestMatches = findNearestBlocks(blocks, search, 3)
    return {
      success: false,
      changed: false,
      replaced: 0,
      error: 'MATCH_NOT_FOUND',
      nearestMatches,
    }
  }

  let selected: TextMatchCandidate[]
  if (all) {
    selected = anchored
  } else if (typeof command.occurrence === 'number' && Number.isFinite(command.occurrence)) {
    const occ = Math.floor(command.occurrence)
    if (occ < 1 || occ > anchored.length) {
      return {
        success: false,
        changed: false,
        replaced: 0,
        error: 'OCCURRENCE_OUT_OF_RANGE',
        matchCount: anchored.length,
        requestedOccurrence: occ,
      }
    }
    selected = [anchored[occ - 1]]
  } else if (anchored.length > 1) {
    return {
      success: false,
      changed: false,
      replaced: 0,
      error: 'AMBIGUOUS_MATCH',
      matchCount: anchored.length,
      candidates: anchored.slice(0, 8).map((c, idx) => ({
        occurrence: idx + 1,
        blockIndex: c.blockIndex,
        snippet: c.snippet,
      })),
    }
  } else {
    selected = [anchored[0]]
  }

  // Validate all selected matches against inline obstacles before mutating the transaction.
  const plannedReplacements: PlannedReplacement[] = []
  for (const match of [...selected].sort((a, b) => b.from - a.from)) {
    const planned = planMarkPreservingReplacement(match, replace)
    if (planned.blockedObstacles) {
      return buildInlineObstacleRejection('replaceText', match.blockIndex, planned.blockedObstacles)
    }
    if (planned.plan) {
      plannedReplacements.push(planned.plan)
    }
  }

  // Record before-snippets per touched block.
  const touchedBlockIndexes = new Set(selected.map((m) => m.blockIndex))
  const beforeByBlock = new Map<number, string>()
  for (const b of blocks) {
    if (touchedBlockIndexes.has(b.blockIndex)) {
      beforeByBlock.set(b.blockIndex, b.text.slice(0, 240))
    }
  }

  const transaction = editor.state.tr
  transaction.setMeta?.(AGENT_EDIT_META_KEY, true)
  for (const plan of plannedReplacements) {
    applyMarkPreservingReplacement(editor, transaction, plan)
  }
  const inverseSteps = extractInverseSteps(transaction)
  editor.view.dispatch(transaction)
  recordDispatchedWordStep(inverseSteps)

  // Read back updated blocks for verification receipt.
  const afterBlocks = isStructuredPmDoc(editor.state.doc) ? collectWordBlocks(editor.state.doc) : []
  const updatedBlocks = [...touchedBlockIndexes].sort((a, b) => a - b).map((idx) => {
    const after = afterBlocks.find((b) => b.blockIndex === idx)
    return {
      blockIndex: idx,
      before: beforeByBlock.get(idx) ?? '',
      after: after ? after.text.slice(0, 240) : undefined,
    }
  })

  return {
    success: true,
    replaced: selected.length,
    changed: true,
    appliedSteps: 1,
    matchMode,
    offset: selected[0].from,
    updatedBlocks,
  }
}

function renderInlineMarkdownSafe(line: string): string {
  // Strictly HTML-escape first so raw HTML tags in model output can never execute.
  let html = escapeHtmlText(line)
  // Protect inline code spans before bold/italic/strike regexes so `*foo*` stays literal.
  const codeSpans: string[] = []
  html = html.replace(/`([^`]+)`/g, (_match, code: string) => {
    const idx = codeSpans.push(`<code>${code}</code>`) - 1
    return `\uE000WAE_CODE_${idx}\uE001`
  })
  // Bold+italic, bold, italic, strikethrough
  html = html.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>')
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  html = html.replace(/~~([^~]+)~~/g, '<s>$1</s>')
  html = html.replace(/(^|[^\w*])\*([^*]+)\*(?!\*)/g, '$1<em>$2</em>')
  html = html.replace(/\uE000WAE_CODE_(\d+)\uE001/g, (_match, idx: string) => codeSpans[Number(idx)] ?? '')
  return html
}

export function markdownToSafeWordHtml(markdown: string): string {
  const lines = markdown.split(/\r?\n/)
  const out: string[] = []
  let listMode: 'ul' | 'ol' | null = null

  const closeList = () => {
    if (listMode) {
      out.push(`</${listMode}>`)
      listMode = null
    }
  }

  for (const rawLine of lines) {
    const headingMatch = rawLine.match(/^(#{1,6})\s+(.*)$/)
    if (headingMatch) {
      closeList()
      const level = headingMatch[1].length
      out.push(`<h${level}>${renderInlineMarkdownSafe(headingMatch[2])}</h${level}>`)
      continue
    }
    const ulMatch = rawLine.match(/^\s*[-*+]\s+(.*)$/)
    if (ulMatch) {
      if (listMode !== 'ul') {
        closeList()
        listMode = 'ul'
        out.push('<ul>')
      }
      out.push(`<li><p>${renderInlineMarkdownSafe(ulMatch[1])}</p></li>`)
      continue
    }
    const olMatch = rawLine.match(/^\s*\d+\.\s+(.*)$/)
    if (olMatch) {
      if (listMode !== 'ol') {
        closeList()
        listMode = 'ol'
        out.push('<ol>')
      }
      out.push(`<li><p>${renderInlineMarkdownSafe(olMatch[1])}</p></li>`)
      continue
    }
    closeList()
    out.push(`<p>${renderInlineMarkdownSafe(rawLine)}</p>`)
  }
  closeList()
  return out.join('')
}

function buildInsertHtml(text: string, format: 'plain' | 'markdown' = 'plain'): string {
  if (format === 'markdown') return markdownToSafeWordHtml(text)
  return text
    .split(/\r?\n/)
    .map((line) => `<p>${escapeHtmlText(line)}</p>`)
    .join('')
}

interface SelectionSnapshot {
  from: number
  to: number
}

function snapshotWordSelection(editor: any): SelectionSnapshot | null {
  const sel = editor?.state?.selection
  if (
    typeof sel?.from === 'number'
    && Number.isFinite(sel.from)
    && typeof sel?.to === 'number'
    && Number.isFinite(sel.to)
  ) {
    return { from: sel.from, to: sel.to }
  }
  return null
}

function clampSelectionToSize(snapshot: SelectionSnapshot, docSize: unknown): SelectionSnapshot {
  if (typeof docSize !== 'number' || !Number.isFinite(docSize)) {
    return snapshot
  }
  if (docSize <= 0) {
    return { from: 0, to: 0 }
  }
  return {
    from: Math.max(1, Math.min(snapshot.from, docSize)),
    to: Math.max(1, Math.min(snapshot.to, docSize)),
  }
}

function clampWordSelection(editor: any, snapshot: SelectionSnapshot): SelectionSnapshot {
  return clampSelectionToSize(snapshot, editor?.state?.doc?.content?.size)
}

function restoreWordSelection(editor: any, snapshot: SelectionSnapshot | null): void {
  if (!snapshot) return
  if (typeof editor?.commands?.setTextSelection === 'function') {
    editor.commands.setTextSelection(clampWordSelection(editor, snapshot))
  }
}

function attachAgentEditMetaToChain(chain: any): any {
  if (typeof chain?.setMeta === 'function') {
    return chain.setMeta(AGENT_EDIT_META_KEY, true) ?? chain
  }
  if (typeof chain?.command === 'function') {
    return chain.command(({ tr }: { tr?: { setMeta?: (key: string, value: unknown) => unknown } }) => {
      tr?.setMeta?.(AGENT_EDIT_META_KEY, true)
      return true
    }) ?? chain
  }
  return chain
}

function trySetSelectionOnTr(tr: any, selection: SelectionSnapshot): boolean {
  if (!tr || typeof tr.setSelection !== 'function') return false
  const doc = tr.doc
  const selCtor = tr.selection?.constructor
  if (doc && typeof selCtor?.create === 'function') {
    try {
      tr.setSelection(selCtor.create(doc, selection.from, selection.to))
      return true
    } catch {
      // Fall through to Selection.near when create rejects the positions.
    }
  }
  if (doc && typeof doc.resolve === 'function' && typeof selCtor?.near === 'function') {
    try {
      tr.setSelection(selCtor.near(doc.resolve(selection.from)))
      return true
    } catch {
      return false
    }
  }
  return false
}

function appendMappedSelectionRestoreToChain(
  chain: any,
  editor: any,
  prevSelection: SelectionSnapshot | null,
  onState: (state: { mappedSelection: SelectionSnapshot; restoredInChain: boolean }) => void,
): any {
  if (!prevSelection) return chain
  if (typeof chain?.command === 'function') {
    return chain.command(({ tr }: { tr?: any }) => {
      const mappedFrom = typeof tr?.mapping?.map === 'function'
        ? tr.mapping.map(prevSelection.from)
        : prevSelection.from
      const mappedTo = typeof tr?.mapping?.map === 'function'
        ? tr.mapping.map(prevSelection.to)
        : prevSelection.to
      const docSize = typeof tr?.doc?.content?.size === 'number'
        ? tr.doc.content.size
        : editor?.state?.doc?.content?.size
      const clamped = clampSelectionToSize({ from: mappedFrom, to: mappedTo }, docSize)
      const restoredInChain = trySetSelectionOnTr(tr, clamped)
      onState({ mappedSelection: clamped, restoredInChain })
      return true
    }) ?? chain
  }
  if (typeof chain?.setTextSelection === 'function') {
    const clamped = clampWordSelection(editor, prevSelection)
    onState({ mappedSelection: clamped, restoredInChain: true })
    return chain.setTextSelection(clamped) ?? chain
  }
  return chain
}

function markMatchesName(mark: any, markName: string): boolean {
  if (!mark) return false
  if (typeof mark === 'string') return mark === markName
  if (typeof mark.type === 'string') return mark.type === markName
  if (typeof mark.type?.name === 'string') return mark.type.name === markName
  if (typeof mark.name === 'string') return mark.name === markName
  return false
}

function isMarkActiveInRange(
  editor: any,
  from: number,
  to: number,
  markName: string,
): { all: boolean; any: boolean } {
  const fallbackCoverage = () => {
    const active = typeof editor?.isActive === 'function' ? Boolean(editor.isActive(markName)) : false
    return { all: active, any: active }
  }
  const doc = editor?.state?.doc
  if (!doc || from >= to) return fallbackCoverage()

  let overlappingTextNodes = 0
  let allHaveMark = true
  let anyHasMark = false

  const visitTextNode = (node: any, pos: number) => {
    if (!node?.isText || typeof node.text !== 'string' || node.text.length === 0) return
    const nodeEnd = pos + node.text.length
    if (nodeEnd <= from || pos >= to) return
    overlappingTextNodes += 1
    const marks = Array.isArray(node.marks) ? node.marks : []
    const hasMark = marks.some((m: unknown) => markMatchesName(m, markName))
    if (hasMark) anyHasMark = true
    else allHaveMark = false
  }

  if (typeof doc.nodesBetween === 'function') {
    doc.nodesBetween(from, to, (node: any, pos: number) => {
      visitTextNode(node, pos)
    })
  } else if (isStructuredPmDoc(doc)) {
    const walkNodes = (container: any, basePos: number, isRoot: boolean) => {
      container.forEach((child: any, offset: number) => {
        const pos = isRoot ? offset : basePos + 1 + offset
        if (child?.isText) {
          visitTextNode(child, pos)
        } else if (typeof child?.forEach === 'function') {
          walkNodes(child, pos, false)
        }
      })
    }
    walkNodes(doc, 0, true)
  } else if (typeof doc.descendants === 'function') {
    doc.descendants((node: any, pos: number) => {
      visitTextNode(node, pos)
    })
  }

  if (overlappingTextNodes === 0) return fallbackCoverage()
  return { all: allHaveMark, any: anyHasMark }
}

const CLOSE_HISTORY_META_KEY = 'closeHistory$'
const HISTORY_PLUGIN_KEY = 'history$'
const PROSEMIRROR_HISTORY_MIN_DEPTH = 100

function closeWordHistoryGroup(editor: any): boolean {
  const tr = editor?.state?.tr
  if (!tr || typeof tr.setMeta !== 'function' || typeof editor?.view?.dispatch !== 'function') {
    return false
  }
  try {
    tr.setMeta(CLOSE_HISTORY_META_KEY, true)
    tr.setMeta(AGENT_EDIT_META_KEY, true)
    editor.view.dispatch(tr)
    return true
  } catch {
    return false
  }
}

function getWordHistoryPluginState(editor: any): any {
  const state = editor?.state
  if (!state || typeof state !== 'object') return null
  if (state[HISTORY_PLUGIN_KEY]?.done) {
    return state[HISTORY_PLUGIN_KEY]
  }
  if (Array.isArray(state.plugins)) {
    for (const plugin of state.plugins) {
      const key = typeof plugin?.key === 'string' ? plugin.key : ''
      if (key !== HISTORY_PLUGIN_KEY && !key.startsWith(HISTORY_PLUGIN_KEY)) continue
      const pluginState = typeof plugin.getState === 'function' ? plugin.getState(state) : state[key]
      if (pluginState?.done) return pluginState
    }
  }
  return null
}

function getWordUndoDepth(editor: any): number | null {
  const pluginState = getWordHistoryPluginState(editor)
  const count = pluginState?.done?.eventCount
  if (typeof count === 'number' && Number.isFinite(count) && count >= 0) {
    return count
  }
  return null
}

function clearWordRedoBranch(editor: any, emptyUndoneHint: any): void {
  const postUndoHistory = getWordHistoryPluginState(editor)
  if (!postUndoHistory?.undone) return
  const undoneCount = typeof postUndoHistory.undone.eventCount === 'number'
    ? postUndoHistory.undone.eventCount
    : 0
  if (undoneCount <= 0) return

  const emptyBranch = (emptyUndoneHint && emptyUndoneHint.eventCount === 0)
    ? emptyUndoneHint
    : postUndoHistory.undone?.constructor?.empty
  const HistoryStateCtor = postUndoHistory.constructor
  const tr = editor?.state?.tr
  if (
    !emptyBranch
    || typeof HistoryStateCtor !== 'function'
    || !tr
    || typeof tr.setMeta !== 'function'
    || typeof editor?.view?.dispatch !== 'function'
  ) {
    console.warn('[WordOps] Unable to clear ProseMirror redo branch after rollback: history$ state or view.dispatch unavailable')
    return
  }

  try {
    const trimmedHistoryState = new HistoryStateCtor(
      postUndoHistory.done,
      emptyBranch,
      null,
      0,
      -1,
    )
    tr.setMeta(HISTORY_PLUGIN_KEY, {
      redo: false,
      historyState: trimmedHistoryState,
    })
    tr.setMeta(AGENT_EDIT_META_KEY, true)
    editor.view.dispatch(tr)
  } catch (error) {
    console.warn('[WordOps] Failed to clear ProseMirror redo branch after rollback:', error)
  }
}

export interface WordBatchRollbackTracker {
  editor: any
  initialSelection: SelectionSnapshot | null
  initialUndoDepth: number | null
  lastObservedUndoDepth: number | null
  createdUndoGroups: number
  appliedSteps: number
  inverseStepBatches: unknown[][]
  allStepsInvertible: boolean
}

let activeWordBatchTracker: WordBatchRollbackTracker | null = null

function extractInverseSteps(tr: any): unknown[] | null {
  if (!Array.isArray(tr?.steps) || !Array.isArray(tr?.docs) || tr.steps.length === 0) {
    return null
  }
  const inverted: unknown[] = []
  for (let i = tr.steps.length - 1; i >= 0; i--) {
    const step = tr.steps[i]
    const docBefore = tr.docs[i]
    if (typeof step?.invert !== 'function' || !docBefore) return null
    inverted.push(step.invert(docBefore))
  }
  return inverted
}

function recordDispatchedWordStep(inverseSteps: unknown[] | null): void {
  if (!activeWordBatchTracker) return
  activeWordBatchTracker.appliedSteps += 1
  if (inverseSteps && inverseSteps.length > 0 && activeWordBatchTracker.allStepsInvertible) {
    activeWordBatchTracker.inverseStepBatches.push(inverseSteps)
  } else {
    activeWordBatchTracker.allStepsInvertible = false
  }
  const tracker = activeWordBatchTracker
  if (tracker.initialUndoDepth !== null && tracker.lastObservedUndoDepth !== null) {
    const depthAfter = getWordUndoDepth(tracker.editor)
    if (depthAfter !== null) {
      if (depthAfter > tracker.lastObservedUndoDepth) {
        tracker.createdUndoGroups += depthAfter - tracker.lastObservedUndoDepth
      } else if (
        tracker.lastObservedUndoDepth >= PROSEMIRROR_HISTORY_MIN_DEPTH
        && depthAfter < tracker.lastObservedUndoDepth
      ) {
        // ProseMirror Branch.addTransform trimmed done events at depth + DEPTH_OVERFLOW (120 -> 100).
        tracker.createdUndoGroups += 1
      }
      tracker.lastObservedUndoDepth = depthAfter
      if (tracker.createdUndoGroups > depthAfter) {
        tracker.createdUndoGroups = depthAfter
      }
    }
  } else if (tracker.initialUndoDepth === null) {
    closeWordHistoryGroup(tracker.editor)
  }
}

export function beginWordBatchTracking(editor: any): WordBatchRollbackTracker {
  closeWordHistoryGroup(editor)
  const initialUndoDepth = getWordUndoDepth(editor)
  const tracker: WordBatchRollbackTracker = {
    editor,
    initialSelection: snapshotWordSelection(editor),
    initialUndoDepth,
    lastObservedUndoDepth: initialUndoDepth,
    createdUndoGroups: 0,
    appliedSteps: 0,
    inverseStepBatches: [],
    allStepsInvertible: true,
  }
  activeWordBatchTracker = tracker
  return tracker
}

export function endWordBatchTracking(tracker: WordBatchRollbackTracker): void {
  if (activeWordBatchTracker === tracker) {
    activeWordBatchTracker = null
  }
}

export function rollbackWordBatch(editor: any, tracker: WordBatchRollbackTracker): boolean {
  if (tracker.appliedSteps <= 0) return true
  if (!editor) return false

  const tryUndo = (): boolean | null => {
    if (typeof editor.commands?.undo !== 'function') return null
    try {
      const preUndoUndone = getWordHistoryPluginState(editor)?.undone ?? null
      const currentUndoDepth = tracker.initialUndoDepth !== null
        ? getWordUndoDepth(editor)
        : null
      let undoCount = tracker.appliedSteps
      if (tracker.initialUndoDepth !== null && currentUndoDepth !== null) {
        if (tracker.createdUndoGroups > 0) {
          undoCount = Math.min(tracker.createdUndoGroups, currentUndoDepth)
        } else {
          undoCount = currentUndoDepth - tracker.initialUndoDepth
        }
      }
      if (undoCount <= 0) return false
      for (let i = 0; i < undoCount; i++) {
        if (tracker.initialUndoDepth !== null) {
          const depthNow = getWordUndoDepth(editor)
          if (depthNow !== null && depthNow <= 0) break
        }
        if (editor.commands.undo() === false) return false
      }
      clearWordRedoBranch(editor, preUndoUndone)
      restoreWordSelection(editor, tracker.initialSelection)
      return true
    } catch {
      return false
    }
  }

  const tryInverseReplay = (): boolean => {
    if (
      !tracker.allStepsInvertible
      || tracker.inverseStepBatches.length === 0
      || typeof editor.state?.tr?.step !== 'function'
      || typeof editor.view?.dispatch !== 'function'
    ) {
      return false
    }
    try {
      const tr = editor.state.tr
      tr.setMeta?.('addToHistory', false)
      tr.setMeta?.(AGENT_EDIT_META_KEY, true)
      for (let i = tracker.inverseStepBatches.length - 1; i >= 0; i--) {
        for (const invStep of tracker.inverseStepBatches[i]) {
          tr.step(invStep)
        }
      }
      editor.view.dispatch(tr)
      restoreWordSelection(editor, tracker.initialSelection)
      return true
    } catch {
      return false
    }
  }

  // When real ProseMirror history$ is present (isolated via closeHistory$), pop AI undo groups
  // cleanly with depth-bounded commands.undo() FIRST so no phantom entries remain on history$.done.
  if (tracker.initialUndoDepth !== null && typeof editor.commands?.undo === 'function') {
    const undone = tryUndo()
    if (undone === true) return true
    return tryInverseReplay()
  }

  if (tryInverseReplay()) return true
  return tryUndo() === true
}

const WORD_TABLE_COMMAND_MAP: Record<string, string> = {
  add_row: 'addRowAfter',
  add_row_after: 'addRowAfter',
  add_row_before: 'addRowBefore',
  delete_row: 'deleteRow',
  add_col: 'addColumnAfter',
  add_col_after: 'addColumnAfter',
  add_col_before: 'addColumnBefore',
  add_column: 'addColumnAfter',
  add_column_after: 'addColumnAfter',
  add_column_before: 'addColumnBefore',
  delete_col: 'deleteColumn',
  delete_column: 'deleteColumn',
  delete_table: 'deleteTable',
}

export interface WordBlockValidationCellLike {
  row: number
  col: number
}

export interface WordBlockValidationLike {
  blockIndex: number
  kind: WordBlockInfo['kind']
  tableIndex?: number
  rowCount?: number
  colCount?: number
  cells?: readonly WordBlockValidationCellLike[]
}

export function validateWordBatchCommand(
  editor: any,
  command: AgentEditCommand,
  virtualBlocks?: readonly WordBlockValidationLike[],
): string | null {
  if (!editor?.state?.doc) {
    return 'Word editor not ready'
  }
  if ((command.action === 'replaceText' || command.action === 'deleteBlock') && !editor.view) {
    return 'Word editor not ready'
  }

  const blocks: readonly WordBlockValidationLike[] = virtualBlocks ?? collectWordBlocks(editor.state.doc)

  if (command.action === 'insertText' || command.action === 'appendParagraph') {
    if (command.afterBlock !== undefined) {
      if (typeof command.afterBlock !== 'number' || !Number.isFinite(command.afterBlock)) {
        return `BLOCK_NOT_FOUND: block ${String(command.afterBlock)} out of range (1..${blocks.length})`
      }
      const idx = Math.floor(command.afterBlock)
      if (!blocks.some((b) => b.blockIndex === idx)) {
        return `BLOCK_NOT_FOUND: block ${idx} out of range (1..${blocks.length})`
      }
    }
    if (command.beforeBlock !== undefined) {
      if (typeof command.beforeBlock !== 'number' || !Number.isFinite(command.beforeBlock)) {
        return `BLOCK_NOT_FOUND: block ${String(command.beforeBlock)} out of range (1..${blocks.length})`
      }
      const idx = Math.floor(command.beforeBlock)
      if (!blocks.some((b) => b.blockIndex === idx)) {
        return `BLOCK_NOT_FOUND: block ${idx} out of range (1..${blocks.length})`
      }
    }
    return null
  }

  if (command.action === 'deleteBlock') {
    const idx = typeof command.blockIndex === 'number' && Number.isFinite(command.blockIndex)
      ? Math.floor(command.blockIndex)
      : -1
    if (!blocks.some((b) => b.blockIndex === idx)) {
      return `BLOCK_NOT_FOUND: block ${idx} out of range (1..${blocks.length})`
    }
    return null
  }

  if (command.action === 'formatText' || command.action === 'replaceText') {
    if (command.blockIndex !== undefined) {
      if (typeof command.blockIndex !== 'number' || !Number.isFinite(command.blockIndex)) {
        return `BLOCK_NOT_FOUND: block ${String(command.blockIndex)} out of range (1..${blocks.length})`
      }
      const idx = Math.floor(command.blockIndex)
      if (!blocks.some((b) => b.blockIndex === idx)) {
        return `BLOCK_NOT_FOUND: block ${idx} out of range (1..${blocks.length})`
      }
    }
    return null
  }

  if (command.action === 'editTable') {
    const op = String(command.operation ?? '').trim().toLowerCase()
    if (op === 'insert' || op === 'create' || op === 'insert_table') {
      if (command.afterBlock !== undefined) {
        if (typeof command.afterBlock !== 'number' || !Number.isFinite(command.afterBlock)) {
          return `BLOCK_NOT_FOUND: block ${String(command.afterBlock)}`
        }
        const idx = Math.floor(command.afterBlock)
        if (!blocks.some((b) => b.blockIndex === idx)) {
          return `BLOCK_NOT_FOUND: block ${idx}`
        }
      }
      return null
    }

    const tables = blocks.filter((b) => b.kind === 'table')
    const tableIdx = typeof command.tableIndex === 'number' && Number.isFinite(command.tableIndex)
      ? Math.floor(command.tableIndex)
      : 1
    const table = tables.find((t) => t.tableIndex === tableIdx)
    if (!table || !table.cells) {
      return `TABLE_NOT_FOUND: table T${tableIdx} does not exist (document has ${tables.length} tables)`
    }

    if (op === 'set_cell' || op === 'setcell' || op === 'update_cell') {
      if (!editor.view) return 'Word editor not ready'
      const targetRow = typeof command.row === 'number' && Number.isFinite(command.row) ? Math.floor(command.row) : -1
      const targetCol = typeof command.col === 'number' && Number.isFinite(command.col) ? Math.floor(command.col) : -1
      const cell = table.cells.find((c) => c.row === targetRow && c.col === targetCol)
      if (!cell) {
        return `CELL_NOT_FOUND: T${tableIdx} R${targetRow}C${targetCol} out of bounds (${table.rowCount ?? 0}x${table.colCount ?? 0})`
      }
      return null
    }

    const cmdName = WORD_TABLE_COMMAND_MAP[op]
    const initialChain = typeof editor.chain === 'function' ? editor.chain() : null
    const canChain = Boolean(
      cmdName
      && initialChain
      && typeof initialChain.run === 'function'
      && typeof initialChain[cmdName] === 'function',
    )
    if (!cmdName || (!canChain && typeof editor.commands?.[cmdName] !== 'function')) {
      return `Unsupported edit_table operation: ${command.operation}`
    }
    if (command.row !== undefined || command.col !== undefined) {
      const hasExplicitRow = command.row !== undefined
      const hasExplicitCol = command.col !== undefined
      const targetRow = hasExplicitRow
        ? (typeof command.row === 'number' && Number.isFinite(command.row) ? Math.floor(command.row) : -1)
        : 1
      const targetCol = hasExplicitCol
        ? (typeof command.col === 'number' && Number.isFinite(command.col) ? Math.floor(command.col) : -1)
        : 1
      const cell = table.cells.find((c) => c.row === targetRow && c.col === targetCol)
      if (!cell) {
        const rowLabel = hasExplicitRow && (typeof command.row !== 'number' || !Number.isFinite(command.row))
          ? String(command.row)
          : String(targetRow)
        const colLabel = hasExplicitCol && (typeof command.col !== 'number' || !Number.isFinite(command.col))
          ? String(command.col)
          : String(targetCol)
        return `CELL_NOT_FOUND: T${tableIdx} R${rowLabel}C${colLabel} out of bounds (${table.rowCount ?? 0}x${table.colCount ?? 0})`
      }
    }
    return null
  }

  return null
}

export function insertWordContentEnhanced(
  editor: any,
  command: AgentEditCommand,
): DocumentOperationResult {
  if (!editor) return { success: false, error: 'Word editor not ready' }
  const text = command.text ?? ''
  const format = command.format === 'markdown' ? 'markdown' : 'plain'
  const isAppend = command.action === 'appendParagraph'
  const position = isAppend ? 'end' : (command.position ?? 'cursor')

  let prevSelection: SelectionSnapshot | null = null
  let mappedSelection: SelectionSnapshot | null = null
  let selectionMutated = false
  let selectionRestoredInChain = false

  try {
    const html = buildInsertHtml(text, format)
    const doc = editor.state?.doc
    const blocks = doc ? collectWordBlocks(doc) : []

    let insertPos: number | null = null
    let positionLabel = 'cursor'

    if (typeof command.afterBlock === 'number' && Number.isFinite(command.afterBlock)) {
      const idx = Math.floor(command.afterBlock)
      const target = blocks.find((b) => b.blockIndex === idx)
      if (!target) {
        return { success: false, error: `BLOCK_NOT_FOUND: block ${idx} out of range (1..${blocks.length})` }
      }
      insertPos = Math.min(target.nodePos + target.nodeSize, doc?.content?.size ?? target.nodePos + target.nodeSize)
      positionLabel = `after:P${idx}`
    } else if (typeof command.beforeBlock === 'number' && Number.isFinite(command.beforeBlock)) {
      const idx = Math.floor(command.beforeBlock)
      const target = blocks.find((b) => b.blockIndex === idx)
      if (!target) {
        return { success: false, error: `BLOCK_NOT_FOUND: block ${idx} out of range (1..${blocks.length})` }
      }
      insertPos = Math.max(0, target.nodePos)
      positionLabel = `before:P${idx}`
    } else if (position === 'end') {
      insertPos = doc?.content?.size ?? 0
      positionLabel = 'end'
    } else if (position === 'start') {
      insertPos = 0
      positionLabel = 'start'
    }

    const initialChain = typeof editor.chain === 'function' ? editor.chain() : null

    if (insertPos !== null) {
      prevSelection = snapshotWordSelection(editor)
      const canChain = Boolean(
        initialChain
        && typeof initialChain.run === 'function'
        && typeof initialChain.insertContentAt === 'function',
      )
      if (canChain) {
        let chain = attachAgentEditMetaToChain(initialChain)
        chain = chain.insertContentAt(insertPos, html) ?? chain
        chain = appendMappedSelectionRestoreToChain(chain, editor, prevSelection, (state) => {
          mappedSelection = state.mappedSelection
          selectionRestoredInChain = state.restoredInChain
        })
        const runResult = chain.run()
        if (runResult === false) {
          selectionRestoredInChain = false
          return { success: false, changed: false, error: 'Insert command rejected by editor' }
        }
        selectionMutated = true
      } else if (typeof editor.commands?.insertContentAt === 'function') {
        const res = editor.commands.insertContentAt(insertPos, html)
        if (res === false) {
          return { success: false, changed: false, error: 'Insert command rejected by editor' }
        }
        selectionMutated = true
      } else {
        return { success: false, changed: false, error: 'Word editor does not support positional content insertion' }
      }
      recordDispatchedWordStep(null)
      return { success: true, changed: true, appliedSteps: 1, position: positionLabel, offset: insertPos }
    }

    // position === 'cursor': leave caret at the inserted position instead of jumping back.
    const canChainCursor = Boolean(
      initialChain
      && typeof initialChain.run === 'function'
      && typeof initialChain.insertContent === 'function',
    )
    if (canChainCursor) {
      let chain = attachAgentEditMetaToChain(initialChain)
      chain = chain.insertContent(html) ?? chain
      const runResult = chain.run()
      if (runResult === false) {
        return { success: false, changed: false, error: 'Insert command rejected by editor' }
      }
    } else if (typeof editor.commands?.insertContent === 'function') {
      const res = editor.commands.insertContent(html)
      if (res === false) {
        return { success: false, changed: false, error: 'Insert command rejected by editor' }
      }
    } else {
      return { success: false, changed: false, error: 'Word editor does not support content insertion' }
    }
    recordDispatchedWordStep(null)
    const selFrom = editor.state?.selection?.from
    return {
      success: true,
      changed: true,
      appliedSteps: 1,
      position: 'cursor',
      offset: typeof selFrom === 'number' ? selFrom : undefined,
    }
  } catch (error) {
    selectionRestoredInChain = false
    return { success: false, error: String(error) }
  } finally {
    if (selectionMutated && !selectionRestoredInChain) {
      restoreWordSelection(editor, mappedSelection ?? prevSelection)
    }
  }
}

export function formatWordTextEnhanced(
  editor: any,
  command: AgentEditCommand,
): DocumentOperationResult {
  if (!editor?.state?.doc) return { success: false, error: 'Word editor not ready' }

  const blocks = collectWordBlocks(editor.state.doc)
  let from: number | null = null
  let to: number | null = null
  let targetBlockIndex: number | undefined
  let targetObstacles: WordInlineObstacle[] = []

  if (command.search) {
    const blockFilter = typeof command.blockIndex === 'number' && Number.isFinite(command.blockIndex)
      ? Math.floor(command.blockIndex)
      : undefined
    const { candidates } = collectCandidates(blocks, command.search, blockFilter)
    if (candidates.length === 0) {
      return {
        success: false,
        changed: false,
        error: 'MATCH_NOT_FOUND',
        nearestMatches: findNearestBlocks(blocks, command.search, 3),
      }
    }
    if (typeof command.occurrence === 'number' && Number.isFinite(command.occurrence)) {
      const occ = Math.floor(command.occurrence)
      if (occ < 1 || occ > candidates.length) {
        return { success: false, changed: false, error: 'OCCURRENCE_OUT_OF_RANGE', matchCount: candidates.length }
      }
      from = candidates[occ - 1].from
      to = candidates[occ - 1].to
      targetBlockIndex = candidates[occ - 1].blockIndex
      targetObstacles = candidates[occ - 1].obstacles
    } else if (candidates.length > 1) {
      return {
        success: false,
        changed: false,
        error: 'AMBIGUOUS_MATCH',
        matchCount: candidates.length,
        candidates: candidates.slice(0, 8).map((c, idx) => ({
          occurrence: idx + 1,
          blockIndex: c.blockIndex,
          snippet: c.snippet,
        })),
      }
    } else {
      from = candidates[0].from
      to = candidates[0].to
      targetBlockIndex = candidates[0].blockIndex
      targetObstacles = candidates[0].obstacles
    }
  } else if (typeof command.blockIndex === 'number' && Number.isFinite(command.blockIndex)) {
    const idx = Math.floor(command.blockIndex)
    const block = blocks.find((b) => b.blockIndex === idx)
    if (!block) {
      return { success: false, changed: false, error: `BLOCK_NOT_FOUND: block ${idx} out of range (1..${blocks.length})` }
    }
    from = block.contentFrom
    to = block.contentTo
    targetBlockIndex = block.blockIndex
    targetObstacles = block.obstacles ?? []
  } else if (typeof editor.state?.selection?.from === 'number' && typeof editor.state?.selection?.to === 'number') {
    from = editor.state.selection.from
    to = editor.state.selection.to
    targetObstacles = blocks.flatMap((b) => b.obstacles ?? [])
  }

  if (from === null || to === null) {
    return { success: false, changed: false, error: 'No target range specified for format_text' }
  }

  const overlappingObstacles = findOverlappingInlineObstacles(targetObstacles, from, to)
  if (overlappingObstacles.length > 0) {
    return buildInlineObstacleRejection('formatText', targetBlockIndex, overlappingObstacles)
  }

  const prevSelection = snapshotWordSelection(editor)
  let mappedSelection: SelectionSnapshot | null = null
  const applied: string[] = []
  const rejectedCommands: string[] = []
  const cmds = editor.commands ?? {}
  const initialChain = typeof editor.chain === 'function' ? editor.chain() : null
  const useChain = Boolean(initialChain && typeof initialChain.run === 'function')

  let chain = useChain ? initialChain : null
  let selectionMutated = false
  let selectionRestoredInChain = false
  let directMutatingSteps = 0
  const prevBatchInvertible = activeWordBatchTracker?.allStepsInvertible ?? true

  const hasCmd = (cmdName: string): boolean =>
    useChain ? typeof chain?.[cmdName] === 'function' : typeof cmds[cmdName] === 'function'

  const invoke = (cmdName: string, ...args: unknown[]): boolean => {
    if (!hasCmd(cmdName)) return false
    if (useChain) {
      const next = chain[cmdName](...args)
      if (next) chain = next
      return true
    }
    if (rejectedCommands.length > 0) return false
    const result = cmds[cmdName](...args)
    if (result === false) {
      rejectedCommands.push(cmdName)
      return false
    }
    if (cmdName !== 'setTextSelection') {
      directMutatingSteps += 1
      recordDispatchedWordStep(null)
    }
    return true
  }

  try {
    if (useChain) {
      chain = attachAgentEditMetaToChain(chain)
    }

    // Position editor selection on target range if command-based formatting is used.
    if (hasCmd('setTextSelection')) {
      const ok = invoke('setTextSelection', { from, to })
      if (!useChain) {
        if (!ok) {
          return { success: false, changed: false, error: 'Format command rejected: setTextSelection' }
        }
        selectionMutated = true
      }
    } else if (useChain && typeof cmds.setTextSelection === 'function') {
      const selResult = cmds.setTextSelection({ from, to })
      if (selResult === false) {
        return { success: false, changed: false, error: 'Format command rejected: setTextSelection' }
      }
      selectionMutated = true
    }

    const runToggle = (want: boolean | undefined, setCmd: string, unsetCmd: string, toggleCmd: string, markName: string) => {
      if (want === undefined) return
      if (want && hasCmd(setCmd)) {
        if (invoke(setCmd)) applied.push(markName)
      } else if (!want && hasCmd(unsetCmd)) {
        if (invoke(unsetCmd)) applied.push(`unset:${markName}`)
      } else if (hasCmd(toggleCmd)) {
        const { all, any } = isMarkActiveInRange(editor, from, to, markName)
        const alreadySatisfied = (want && all) || (!want && !any)
        if (!alreadySatisfied) {
          if (!invoke(toggleCmd)) return
        }
        applied.push(want ? markName : `unset:${markName}`)
      }
    }

    runToggle(command.bold, 'setBold', 'unsetBold', 'toggleBold', 'bold')
    runToggle(command.italic, 'setItalic', 'unsetItalic', 'toggleItalic', 'italic')
    runToggle(command.underline, 'setUnderline', 'unsetUnderline', 'toggleUnderline', 'underline')
    runToggle(command.strike, 'setStrike', 'unsetStrike', 'toggleStrike', 'strike')

    if (typeof command.color === 'string' && command.color.trim()) {
      if (invoke('setColor', command.color.trim())) {
        applied.push(`color:${command.color.trim()}`)
      }
    }
    if (typeof command.highlight === 'string' && command.highlight.trim()) {
      if (invoke('setHighlight', { color: command.highlight.trim() })) {
        applied.push(`highlight:${command.highlight.trim()}`)
      }
    }
    if (typeof command.fontFamily === 'string' && command.fontFamily.trim()) {
      if (invoke('setFontFamily', command.fontFamily.trim())) {
        applied.push(`fontFamily:${command.fontFamily.trim()}`)
      }
    }
    if (typeof command.fontSize === 'number' && Number.isFinite(command.fontSize) && command.fontSize > 0) {
      if (invoke('setFontSize', `${command.fontSize}pt`)) {
        applied.push(`fontSize:${command.fontSize}pt`)
      }
    }
    if (command.align && ['left', 'center', 'right', 'justify'].includes(command.align)) {
      if (invoke('setTextAlign', command.align)) {
        applied.push(`align:${command.align}`)
      }
    }
    if (typeof command.headingLevel === 'number' && Number.isFinite(command.headingLevel)) {
      const level = Math.floor(command.headingLevel)
      if (level === 0 && invoke('setParagraph')) {
        applied.push('paragraph')
      } else if (level >= 1 && level <= 6 && invoke('setHeading', { level })) {
        applied.push(`heading:${level}`)
      }
    }

    if (rejectedCommands.length > 0) {
      if (directMutatingSteps > 0) {
        let rolledBack = false
        let undoneSteps = 0
        if (typeof cmds.undo === 'function') {
          try {
            let allUndone = true
            for (let i = 0; i < directMutatingSteps; i++) {
              const undone = cmds.undo()
              if (undone === false) {
                allUndone = false
                break
              }
              undoneSteps += 1
            }
            rolledBack = allUndone
          } catch {
            rolledBack = false
          }
        }
        if (activeWordBatchTracker && undoneSteps > 0) {
          activeWordBatchTracker.appliedSteps = Math.max(0, activeWordBatchTracker.appliedSteps - undoneSteps)
          if (rolledBack) {
            activeWordBatchTracker.allStepsInvertible = prevBatchInvertible
          }
        }
        return {
          success: false,
          changed: !rolledBack,
          rolledBack,
          error: `Format command rejected: ${rejectedCommands.join(', ')}`,
        }
      }
      return {
        success: false,
        changed: directMutatingSteps > 0,
        appliedSteps: directMutatingSteps,
        error: `Format command rejected: ${rejectedCommands.join(', ')}`,
      }
    }

    if (applied.length === 0) {
      return { success: false, changed: false, error: 'No supported formatting attributes were applied' }
    }

    if (useChain) {
      chain = appendMappedSelectionRestoreToChain(chain, editor, prevSelection, (state) => {
        mappedSelection = state.mappedSelection
        selectionRestoredInChain = state.restoredInChain
      })
      const runResult = chain.run()
      if (runResult === false) {
        selectionRestoredInChain = false
        return { success: false, changed: false, error: 'Format command rejected by editor' }
      }
      selectionMutated = true
      recordDispatchedWordStep(null)
    }

    return {
      success: true,
      changed: true,
      appliedSteps: useChain ? 1 : directMutatingSteps,
      applied,
      blockIndex: targetBlockIndex,
      offset: from,
    }
  } catch (err) {
    selectionRestoredInChain = false
    throw err
  } finally {
    if (selectionMutated && !selectionRestoredInChain) {
      restoreWordSelection(editor, mappedSelection ?? prevSelection)
    }
  }
}

function buildSafeTableHtml(rows: number, cols: number, headers?: string[], data?: string[][]): string {
  const safeRows = Math.max(1, Math.min(50, Math.floor(rows)))
  const safeCols = Math.max(1, Math.min(20, Math.floor(cols)))
  const htmlRows: string[] = []
  let dataStartIdx = 0
  if (Array.isArray(headers) && headers.length > 0) {
    const cells = Array.from({ length: safeCols }, (_, c) =>
      `<th><p><strong>${escapeHtmlText(String(headers[c] ?? ''))}</strong></p></th>`,
    ).join('')
    htmlRows.push(`<tr>${cells}</tr>`)
    dataStartIdx = 1
  }
  for (let r = dataStartIdx; r < safeRows; r++) {
    const rowData = Array.isArray(data) ? data[r - dataStartIdx] : undefined
    const cells = Array.from({ length: safeCols }, (_, c) =>
      `<td><p>${escapeHtmlText(String(rowData?.[c] ?? ''))}</p></td>`,
    ).join('')
    htmlRows.push(`<tr>${cells}</tr>`)
  }
  return `<table><tbody>${htmlRows.join('')}</tbody></table>`
}

export function editWordTableEnhanced(
  editor: any,
  command: AgentEditCommand,
): DocumentOperationResult {
  if (!editor?.state?.doc) return { success: false, error: 'Word editor not ready' }
  const op = String(command.operation ?? '').trim().toLowerCase()
  const blocks = collectWordBlocks(editor.state.doc)

  if (op === 'insert' || op === 'create' || op === 'insert_table') {
    const dataRows = Array.isArray(command.data) ? command.data.length : 0
    const hasHeaders = Array.isArray(command.headers) && command.headers.length > 0
    const rows = command.rows ?? Math.max(1, dataRows + (hasHeaders ? 1 : 0))
    const cols = command.cols
      ?? Math.max(
        1,
        command.headers?.length ?? 0,
        ...(command.data?.map((r) => r.length) ?? [0]),
      )

    let insertPos: number | null = null
    if (typeof command.afterBlock === 'number' && Number.isFinite(command.afterBlock)) {
      const target = blocks.find((b) => b.blockIndex === Math.floor(command.afterBlock!))
      if (!target) return { success: false, error: `BLOCK_NOT_FOUND: block ${command.afterBlock}` }
      insertPos = Math.min(target.nodePos + target.nodeSize, editor.state.doc.content.size)
    } else if (command.position === 'start') {
      insertPos = 0
    } else if (command.position === 'end') {
      insertPos = editor.state.doc.content.size
    }

    const initialChain = typeof editor.chain === 'function' ? editor.chain() : null

    if (!hasHeaders && dataRows === 0 && insertPos === null) {
      const canChainInsertTable = Boolean(
        initialChain
        && typeof initialChain.run === 'function'
        && typeof initialChain.insertTable === 'function',
      )
      if (canChainInsertTable) {
        let chain = attachAgentEditMetaToChain(initialChain)
        chain = chain.insertTable({ rows, cols }) ?? chain
        const runResult = chain.run()
        if (runResult === false) {
          return { success: false, changed: false, error: 'Table insert command rejected by editor' }
        }
        recordDispatchedWordStep(null)
        return { success: true, changed: true, appliedSteps: 1, operation: 'insert', rows, cols }
      }
      if (typeof editor.commands?.insertTable === 'function') {
        const res = editor.commands.insertTable({ rows, cols })
        if (res === false) {
          return { success: false, changed: false, error: 'Table insert command rejected by editor' }
        }
        recordDispatchedWordStep(null)
        return { success: true, changed: true, appliedSteps: 1, operation: 'insert', rows, cols }
      }
    }

    const html = buildSafeTableHtml(rows, cols, command.headers, command.data)
    if (insertPos !== null) {
      const prevSelection = snapshotWordSelection(editor)
      let mappedSelection: SelectionSnapshot | null = null
      let selectionMutated = false
      let selectionRestoredInChain = false
      try {
        const canChainInsertAt = Boolean(
          initialChain
          && typeof initialChain.run === 'function'
          && typeof initialChain.insertContentAt === 'function',
        )
        if (canChainInsertAt) {
          let chain = attachAgentEditMetaToChain(initialChain)
          chain = chain.insertContentAt(insertPos, html) ?? chain
          chain = appendMappedSelectionRestoreToChain(chain, editor, prevSelection, (state) => {
            mappedSelection = state.mappedSelection
            selectionRestoredInChain = state.restoredInChain
          })
          const runResult = chain.run()
          if (runResult === false) {
            selectionRestoredInChain = false
            return { success: false, changed: false, error: 'Table insert command rejected by editor' }
          }
          selectionMutated = true
        } else if (typeof editor.commands?.insertContentAt === 'function') {
          const res = editor.commands.insertContentAt(insertPos, html)
          if (res === false) {
            return { success: false, changed: false, error: 'Table insert command rejected by editor' }
          }
          selectionMutated = true
        } else if (typeof editor.commands?.insertContent === 'function') {
          const res = editor.commands.insertContent(html)
          if (res === false) {
            return { success: false, changed: false, error: 'Table insert command rejected by editor' }
          }
          selectionMutated = true
        } else {
          return { success: false, changed: false, error: 'Word editor does not support table insertion' }
        }
        recordDispatchedWordStep(null)
        return { success: true, changed: true, appliedSteps: 1, operation: 'insert', rows, cols, offset: insertPos }
      } catch (err) {
        selectionRestoredInChain = false
        throw err
      } finally {
        if (selectionMutated && !selectionRestoredInChain) {
          restoreWordSelection(editor, mappedSelection ?? prevSelection)
        }
      }
    }

    const canChainInsert = Boolean(
      initialChain
      && typeof initialChain.run === 'function'
      && typeof initialChain.insertContent === 'function',
    )
    if (canChainInsert) {
      let chain = attachAgentEditMetaToChain(initialChain)
      chain = chain.insertContent(html) ?? chain
      const runResult = chain.run()
      if (runResult === false) {
        return { success: false, changed: false, error: 'Table insert command rejected by editor' }
      }
    } else if (typeof editor.commands?.insertContent === 'function') {
      const res = editor.commands.insertContent(html)
      if (res === false) {
        return { success: false, changed: false, error: 'Table insert command rejected by editor' }
      }
    } else {
      return { success: false, changed: false, error: 'Word editor does not support table insertion' }
    }
    recordDispatchedWordStep(null)
    return { success: true, changed: true, appliedSteps: 1, operation: 'insert', rows, cols, offset: undefined }
  }

  const tables = blocks.filter((b) => b.kind === 'table')
  const tableIdx = typeof command.tableIndex === 'number' && Number.isFinite(command.tableIndex)
    ? Math.floor(command.tableIndex)
    : 1
  const table = tables.find((t) => t.tableIndex === tableIdx)
  if (!table || !table.cells) {
    return {
      success: false,
      changed: false,
      error: `TABLE_NOT_FOUND: table T${tableIdx} does not exist (document has ${tables.length} tables)`,
    }
  }

  if (op === 'set_cell' || op === 'setcell' || op === 'update_cell') {
    const targetRow = typeof command.row === 'number' && Number.isFinite(command.row) ? Math.floor(command.row) : -1
    const targetCol = typeof command.col === 'number' && Number.isFinite(command.col) ? Math.floor(command.col) : -1
    // Accept 1-based coordinates matching `[T1 R1C1]` from `read_document`.
    const cell = table.cells.find((c) => c.row === targetRow && c.col === targetCol)
    if (!cell) {
      return {
        success: false,
        changed: false,
        error: `CELL_NOT_FOUND: T${tableIdx} R${targetRow}C${targetCol} out of bounds (${table.rowCount ?? 0}x${table.colCount ?? 0})`,
      }
    }
    const newText = command.text ?? (typeof command.value === 'string' ? command.value : String(command.value ?? ''))
    const tr = editor.state.tr
    tr.setMeta?.(AGENT_EDIT_META_KEY, true)
    const replaceFrom = cell.runs.length > 0 ? cell.runs[0].from : Math.min(cell.contentFrom + 1, cell.contentTo)
    const replaceTo = cell.runs.length > 0 ? cell.runs[cell.runs.length - 1].to : replaceFrom
    tr.insertText(newText, replaceFrom, replaceTo)
    const inverseSteps = extractInverseSteps(tr)
    editor.view.dispatch(tr)
    recordDispatchedWordStep(inverseSteps)
    return {
      success: true,
      changed: true,
      appliedSteps: 1,
      operation: 'set_cell',
      tableIndex: tableIdx,
      row: targetRow,
      col: targetCol,
      before: cell.text,
      after: newText,
      offset: replaceFrom,
    }
  }

  const cmdName = WORD_TABLE_COMMAND_MAP[op]
  const initialChain = typeof editor.chain === 'function' ? editor.chain() : null
  const canChain = Boolean(
    cmdName
    && initialChain
    && typeof initialChain.run === 'function'
    && typeof initialChain[cmdName] === 'function',
  )
  if (!cmdName || (!canChain && typeof editor.commands?.[cmdName] !== 'function')) {
    return { success: false, changed: false, error: `Unsupported edit_table operation: ${command.operation}` }
  }

  // Structural table actions: move cursor to targeted cell (or first cell) and invoke command.
  const hasExplicitRow = command.row !== undefined
  const hasExplicitCol = command.col !== undefined
  const hasExplicitCoord = hasExplicitRow || hasExplicitCol
  const anchorRow = hasExplicitRow
    ? (typeof command.row === 'number' && Number.isFinite(command.row) ? Math.floor(command.row) : -1)
    : 1
  const anchorCol = hasExplicitCol
    ? (typeof command.col === 'number' && Number.isFinite(command.col) ? Math.floor(command.col) : -1)
    : 1
  const matchedCell = table.cells.find((c) => c.row === anchorRow && c.col === anchorCol)
  if (hasExplicitCoord && !matchedCell) {
    const rowLabel = hasExplicitRow && (typeof command.row !== 'number' || !Number.isFinite(command.row))
      ? String(command.row)
      : String(anchorRow)
    const colLabel = hasExplicitCol && (typeof command.col !== 'number' || !Number.isFinite(command.col))
      ? String(command.col)
      : String(anchorCol)
    return {
      success: false,
      changed: false,
      error: `CELL_NOT_FOUND: T${tableIdx} R${rowLabel}C${colLabel} out of bounds (${table.rowCount ?? 0}x${table.colCount ?? 0})`,
    }
  }
  const anchorCell = matchedCell ?? table.cells[0]
  const prevSelection = snapshotWordSelection(editor)
  let mappedSelection: SelectionSnapshot | null = null
  let selectionMutated = false
  let selectionRestoredInChain = false
  try {
    if (canChain) {
      let chain = attachAgentEditMetaToChain(initialChain)
      if (anchorCell) {
        const anchorPos = Math.min(anchorCell.contentFrom + 1, anchorCell.contentTo)
        if (typeof chain.setTextSelection === 'function') {
          chain = chain.setTextSelection({ from: anchorPos, to: anchorPos }) ?? chain
        } else if (typeof editor.commands?.setTextSelection === 'function') {
          const selResult = editor.commands.setTextSelection({ from: anchorPos, to: anchorPos })
          if (selResult === false) {
            return { success: false, changed: false, error: `Table command "${cmdName}" rejected: setTextSelection` }
          }
          selectionMutated = true
        }
      }
      chain = chain[cmdName]() ?? chain
      chain = appendMappedSelectionRestoreToChain(chain, editor, prevSelection, (state) => {
        mappedSelection = state.mappedSelection
        selectionRestoredInChain = state.restoredInChain
      })
      const runResult = chain.run()
      if (runResult === false) {
        selectionRestoredInChain = false
        return { success: false, changed: false, error: `Table command "${cmdName}" rejected by editor` }
      }
      selectionMutated = true
    } else {
      if (anchorCell && typeof editor.commands?.setTextSelection === 'function') {
        const anchorPos = Math.min(anchorCell.contentFrom + 1, anchorCell.contentTo)
        const selResult = editor.commands.setTextSelection({ from: anchorPos, to: anchorPos })
        if (selResult === false) {
          return { success: false, changed: false, error: `Table command "${cmdName}" rejected: setTextSelection` }
        }
        selectionMutated = true
      }
      const cmdResult = editor.commands[cmdName]()
      if (cmdResult === false) {
        return { success: false, changed: false, error: `Table command "${cmdName}" rejected by editor` }
      }
    }
    recordDispatchedWordStep(null)
    return {
      success: true,
      changed: true,
      appliedSteps: 1,
      operation: op,
      tableIndex: tableIdx,
      offset: anchorCell?.contentFrom,
    }
  } catch (err) {
    selectionRestoredInChain = false
    throw err
  } finally {
    if (selectionMutated && !selectionRestoredInChain) {
      restoreWordSelection(editor, mappedSelection ?? prevSelection)
    }
  }
}

export function deleteWordBlockEnhanced(
  editor: any,
  command: AgentEditCommand,
): DocumentOperationResult {
  if (!editor?.state?.doc || !editor?.view) {
    return { success: false, error: 'Word editor not ready' }
  }
  const blocks = collectWordBlocks(editor.state.doc)
  const idx = typeof command.blockIndex === 'number' && Number.isFinite(command.blockIndex)
    ? Math.floor(command.blockIndex)
    : -1
  const target = blocks.find((b) => b.blockIndex === idx)
  if (!target) {
    return {
      success: false,
      changed: false,
      error: `BLOCK_NOT_FOUND: block ${idx} out of range (1..${blocks.length})`,
    }
  }

  const tr = editor.state.tr
  tr.setMeta?.(AGENT_EDIT_META_KEY, true)
  if (blocks.length === 1) {
    if (target.kind === 'table') {
      const paragraphType = editor.state.schema?.nodes?.paragraph
      const emptyParagraph = typeof paragraphType?.createAndFill === 'function'
        ? paragraphType.createAndFill()
        : typeof paragraphType?.create === 'function'
          ? paragraphType.create()
          : null
      if (emptyParagraph && typeof tr.replaceWith === 'function') {
        tr.replaceWith(target.nodePos, target.nodePos + target.nodeSize, emptyParagraph)
      } else {
        // Restricted environment without paragraph schema or replaceWith: clear each non-empty cell
        // in reverse document order so deletions never cross cell boundaries or wipe tableRow nodes.
        const cellRanges = (target.cells ?? [])
          .filter((cell) => cell.runs.length > 0)
          .map((cell) => ({
            from: cell.runs[0].from,
            to: cell.runs[cell.runs.length - 1].to,
          }))
          .filter((range) => range.to > range.from)
          .sort((a, b) => b.from - a.from)
        if (cellRanges.length === 0) {
          return { success: true, changed: false, deletedBlock: idx, clearedOnly: true }
        }
        for (const range of cellRanges) {
          tr.delete(range.from, range.to)
        }
      }
    } else {
      // Keep document schema-valid: clear content of the sole remaining block instead of deleting it.
      const clearFrom = target.runs.length > 0 ? target.runs[0].from : target.contentFrom
      const clearTo = target.runs.length > 0 ? target.runs[target.runs.length - 1].to : target.contentTo
      if (clearTo > clearFrom) tr.delete(clearFrom, clearTo)
      else return { success: true, changed: false, deletedBlock: idx, clearedOnly: true }
    }
  } else {
    tr.delete(target.nodePos, target.nodePos + target.nodeSize)
  }
  const inverseSteps = extractInverseSteps(tr)
  editor.view.dispatch(tr)
  recordDispatchedWordStep(inverseSteps)
  return {
    success: true,
    changed: true,
    appliedSteps: 1,
    deletedBlock: idx,
    deletedText: target.text.slice(0, 160),
    offset: target.nodePos,
  }
}
