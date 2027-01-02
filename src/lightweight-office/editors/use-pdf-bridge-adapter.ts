import { useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import { PDF_PAGE_TEXT_CACHE_BUDGETS, resolveCacheBudget, type CacheBudget } from '@/lib/memory-tier'
import type {
  LocateResult,
  PdfLocateMatchTarget,
  PdfOutlineNode,
  PdfReadDocumentResult,
  PdfSearchMatch as PdfBridgeSearchMatch,
  PdfVirtualAnnotationBlock,
  PdfVirtualBodyParagraphBlock,
  PdfVirtualSnapshot,
} from '@/types/document'
import {
  documentBridge,
  type DocumentEditResult,
  type PdfDocumentBridgeAdapter,
  type PdfReplaceTextOptions,
} from '../agent/document-bridge'
import {
  applyTextRanges,
  filterPdfCandidatesByAnchors,
  findPdfTextMatches,
  selectPdfMatchCandidates,
  type PdfTextMatchRange,
} from '../agent/virtual-batch-state'
import { MuPdfClientError, type MuPdfWorkerClient } from '../pdf/mupdf-client'
import { matchPdfBodyFont } from '../pdf/pdf-body-font'
import type {
  PdfAuxFontPayload,
  PdfBatchReplaceStep,
  PdfExtractTextOptions,
  PdfFontDescriptor,
  PdfImageAnnotationRecord,
  PdfMutationResult,
  PdfNormalizedRect,
  PdfOutlineItem,
  PdfPageInfo,
  PdfReviewAnnotationRecord,
  PdfTextAnnotationRecord,
  PdfTextLayer,
  PdfTextParagraph,
  PdfTextSpan,
} from '../pdf/mupdf-protocol'
import { normalizePdfRect } from '../pdf/pdf-coordinates'
import { computeBodyLetterSpacingPt } from '../pdf/pdf-text-layout'
import { fontDescriptor } from '../pdf/pdf-viewer-utils'
import { DEFAULT_OFFICE_FONT_FAMILY, type SystemFontFace } from '../utils/system-fonts'

type PdfAdapterAnnotation =
  | PdfTextAnnotationRecord
  | Omit<PdfImageAnnotationRecord, 'previewPng'>
  | PdfReviewAnnotationRecord

export interface PdfBodyDraftGuardEntry {
  pageIndex?: number
  annotation?: { pageIndex: number; rect?: PdfNormalizedRect }
  redactionRect?: PdfNormalizedRect
  redactionRects?: readonly PdfNormalizedRect[]
}

export interface PdfBatchMutationGate {
  /** Enter an active Agent batch transaction. Returns an idempotent release function. */
  enterBatch: () => () => void
  /** Release all active batches (e.g. on document reset, worker restart, or unmount). */
  reset: () => void
  /** Whether an Agent batch transaction is currently active. */
  isBatchActive: () => boolean
  /**
   * Schedule a user-initiated Worker mutation onto `mutationQueueRef`.
   * While an Agent batch transaction is open, defers chaining onto `mutationQueueRef`
   * until all active batches have exited (preserving FIFO order).
   */
  enqueueUserMutation: (
    mutationQueueRef: MutableRefObject<Promise<void>>,
    run: () => Promise<void>,
    onError?: (cause: unknown) => void,
  ) => Promise<void>
}

export function createPdfBatchMutationGate(): PdfBatchMutationGate {
  let activeDepth = 0
  let pendingUserTasks: Array<() => void> = []

  const flushPendingUserTasks = (): void => {
    if (activeDepth > 0 || pendingUserTasks.length === 0) return
    const tasks = pendingUserTasks
    pendingUserTasks = []
    for (const schedule of tasks) {
      schedule()
    }
  }

  const enterBatch = (): (() => void) => {
    activeDepth += 1
    let released = false
    return () => {
      if (released) return
      released = true
      if (activeDepth > 0) activeDepth -= 1
      flushPendingUserTasks()
    }
  }

  const reset = (): void => {
    activeDepth = 0
    flushPendingUserTasks()
  }

  const enqueueUserMutation = (
    mutationQueueRef: MutableRefObject<Promise<void>>,
    run: () => Promise<void>,
    onError?: (cause: unknown) => void,
  ): Promise<void> => {
    const chainOntoQueue = (): Promise<void> => {
      const next = mutationQueueRef.current.then(run, run)
      const guarded = next.catch((cause) => {
        onError?.(cause)
      })
      mutationQueueRef.current = guarded
      return guarded
    }

    if (activeDepth === 0) {
      return chainOntoQueue()
    }

    return new Promise<void>((resolve) => {
      pendingUserTasks.push(() => {
        void chainOntoQueue().finally(resolve)
      })
    })
  }

  return {
    enterBatch,
    reset,
    isBatchActive: () => activeDepth > 0,
    enqueueUserMutation,
  }
}

export interface UsePdfBridgeAdapterOptions {
  filePath: string
  pages: PdfPageInfo[]
  canAnnotate: boolean
  canEdit?: boolean
  canCopy?: boolean
  clientRef: MutableRefObject<MuPdfWorkerClient | null>
  pagesRef: MutableRefObject<PdfPageInfo[]>
  currentPageRef: MutableRefObject<number>
  annotationsRef: MutableRefObject<PdfAdapterAnnotation[]>
  bodyDraftsRef?: { readonly current: ReadonlyMap<string, PdfBodyDraftGuardEntry> }
  editEpochRef: MutableRefObject<number>
  queuedEditsRef: MutableRefObject<number>
  mutationQueueRef: MutableRefObject<Promise<void>>
  batchMutationGate?: PdfBatchMutationGate
  bodyEditedPagesRef: MutableRefObject<Set<number>>
  forcedRerenderRef: MutableRefObject<Set<number>>
  textLayersRef: MutableRefObject<Map<number, PdfTextLayer>>
  renderTargetsRef?: { readonly current: ReadonlySet<number> }
  refreshTextLayer?: (client: MuPdfWorkerClient, pageIndex: number, priority?: 'high' | 'low') => void
  setTextLayerVersion: Dispatch<SetStateAction<number>>
  setRenderDispatchTick: Dispatch<SetStateAction<number>>
  applyMutationResult: (result: PdfMutationResult) => void
  setDirty?: (dirty: boolean) => void
  onJournalState?: (state: { canUndo: boolean; canRedo: boolean }) => void
  eligibleFontFaces: SystemFontFace[]
  selectFontFace: (family: string, bold: boolean, italic: boolean) => SystemFontFace
  upsertText: (client: MuPdfWorkerClient, record: PdfTextAnnotationRecord) => Promise<PdfMutationResult>
  withWorkerTextFonts: <T>(
    owner: object,
    record: PdfTextAnnotationRecord,
    apply: (primaryBytes?: ArrayBuffer, auxFonts?: PdfAuxFontPayload[]) => Promise<T>,
  ) => Promise<T>
  withWorkerBatchTextFonts?: <T>(
    owner: object,
    records: readonly PdfTextAnnotationRecord[],
    apply: (
      bytesByFontId: ReadonlyMap<string, ArrayBuffer>,
      auxDescriptorsByRecord: ReadonlyMap<PdfTextAnnotationRecord, readonly PdfFontDescriptor[]>,
    ) => Promise<T>,
  ) => Promise<T>
  goToPage?: (page: number) => void
  locateRegion?: (target: { page: number; bbox?: PdfNormalizedRect; rects?: PdfNormalizedRect[] }) => void
  getDocumentGeneration?: () => number
  deviceMemoryGb?: number | null
}

/**
 * Replace exact or fuzzy-normalized (smart quotes, dashes, NBSP, collapsed
 * spaces) matches while mapping fuzzy match boundaries back to raw indices so
 * untouched typography in the rest of the paragraph is preserved verbatim.
 */
export function replacePdfBridgeText(
  source: string,
  search: string,
  replace: string,
  all: boolean,
): { next: string; count: number } {
  const ranges = findPdfTextMatches(source, search)
  if (ranges.length === 0) return { next: source, count: 0 }
  const selected = all ? ranges : [ranges[0]]
  return { next: applyTextRanges(source, selected, replace), count: selected.length }
}

function sameSpanStyle(a: PdfTextSpan, b: PdfTextSpan): boolean {
  return (
    a.color === b.color
    && a.bold === b.bold
    && a.italic === b.italic
    && a.fontSize === b.fontSize
    && a.fontFamily === b.fontFamily
    && a.spaceWidthPt === undefined
    && b.spaceWidthPt === undefined
  )
}

function spanStyleWithoutSpaceWidth(span: PdfTextSpan | undefined): Omit<PdfTextSpan, 'text'> {
  if (!span) return {}
  const style: Omit<PdfTextSpan, 'text'> = {}
  if (span.color !== undefined) style.color = span.color
  if (span.bold !== undefined) style.bold = span.bold
  if (span.italic !== undefined) style.italic = span.italic
  if (span.fontSize !== undefined) style.fontSize = span.fontSize
  if (span.fontFamily !== undefined) style.fontFamily = span.fontFamily
  return style
}

/**
 * Remap per-line inline spans across one or more non-overlapping replacement
 * ranges while preserving untouched span styles and assigning the anchor span's
 * style to replaced text.
 */
export function remapPdfLineSpans(
  source: string,
  lineSpans: PdfTextSpan[][] | undefined,
  ranges: readonly PdfTextMatchRange[],
  replace: string,
): PdfTextSpan[][] | undefined {
  if (!lineSpans || lineSpans.length === 0) return undefined
  const flattenedText = lineSpans.map((row) => row.map((s) => s.text).join('')).join('\n')
  if (flattenedText !== source) return undefined
  if (ranges.length === 0) return lineSpans

  type FlatToken =
    | { kind: 'newline'; start: number; end: number }
    | { kind: 'span'; start: number; end: number; span: PdfTextSpan }

  const tokens: FlatToken[] = []
  let offset = 0
  for (let rowIdx = 0; rowIdx < lineSpans.length; rowIdx += 1) {
    if (rowIdx > 0) {
      tokens.push({ kind: 'newline', start: offset, end: offset + 1 })
      offset += 1
    }
    for (const span of lineSpans[rowIdx]) {
      if (!span.text) continue
      const end = offset + span.text.length
      tokens.push({ kind: 'span', start: offset, end, span })
      offset = end
    }
  }

  const outRows: PdfTextSpan[][] = [[]]
  const appendSpan = (span: PdfTextSpan) => {
    if (!span.text) return
    const row = outRows[outRows.length - 1]
    const prev = row[row.length - 1]
    if (prev && sameSpanStyle(prev, span)) {
      prev.text += span.text
    } else {
      row.push({ ...span })
    }
  }
  const appendReplacement = (text: string, style: Omit<PdfTextSpan, 'text'>) => {
    const normalized = text.replace(/\r\n?/g, '\n')
    const parts = normalized.split('\n')
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) outRows.push([])
      if (parts[i]) appendSpan({ ...style, text: parts[i] })
    }
  }
  const emitSlice = (from: number, to: number) => {
    if (to <= from) return
    for (const token of tokens) {
      if (token.end <= from) continue
      if (token.start >= to) break
      if (token.kind === 'newline') {
        outRows.push([])
      } else {
        const sStart = Math.max(from, token.start) - token.start
        const sEnd = Math.min(to, token.end) - token.start
        const chunk = token.span.text.slice(sStart, sEnd)
        if (!chunk) continue
        if (sStart === 0 && sEnd === token.span.text.length) {
          appendSpan(token.span)
        } else {
          appendSpan({ ...spanStyleWithoutSpaceWidth(token.span), text: chunk })
        }
      }
    }
  }
  const findAnchorStyle = (pos: number): Omit<PdfTextSpan, 'text'> => {
    for (const token of tokens) {
      if (token.kind === 'span' && pos >= token.start && pos < token.end) {
        return spanStyleWithoutSpaceWidth(token.span)
      }
    }
    for (const token of tokens) {
      if (token.kind === 'span' && token.end >= pos) {
        return spanStyleWithoutSpaceWidth(token.span)
      }
    }
    return {}
  }

  let cursor = 0
  for (const range of ranges) {
    emitSlice(cursor, range.start)
    if (replace) {
      appendReplacement(replace, findAnchorStyle(range.start))
    }
    cursor = range.end
  }
  emitSlice(cursor, source.length)
  return outRows
}

const INSERT_MARGIN_X = 0.08
const INSERT_MAX_RIGHT = 0.96
const INSERT_MIN_Y = 0.06
const INSERT_MAX_BOTTOM = 0.94
const INSERT_GAP = 0.015

function rectsOverlap(a: PdfNormalizedRect, b: PdfNormalizedRect): boolean {
  return (
    a.x < b.x + b.width
    && a.x + a.width > b.x
    && a.y < b.y + b.height
    && a.y + a.height > b.y
  )
}

function collectActiveDraftRectsForPage(
  bodyDrafts: ReadonlyMap<string, PdfBodyDraftGuardEntry> | undefined,
  pageIndex: number,
): PdfNormalizedRect[] {
  if (!bodyDrafts || bodyDrafts.size === 0) return []
  const rects: PdfNormalizedRect[] = []
  for (const draft of bodyDrafts.values()) {
    if (!draft || typeof draft !== 'object') continue
    const draftPageIndex = typeof draft.pageIndex === 'number'
      ? draft.pageIndex
      : draft.annotation?.pageIndex
    if (draftPageIndex !== pageIndex) continue
    if (Array.isArray(draft.redactionRects) && draft.redactionRects.length > 0) {
      for (const rect of draft.redactionRects) {
        if (rect) rects.push(rect)
      }
    } else if (draft.redactionRect) {
      rects.push(draft.redactionRect)
    } else if (draft.annotation?.rect) {
      rects.push(draft.annotation.rect)
    }
  }
  return rects
}

function paragraphOverlapsDrafts(
  paragraph: PdfTextParagraph,
  draftRects: readonly PdfNormalizedRect[],
): boolean {
  if (draftRects.length === 0) return false
  const paraRects: readonly PdfNormalizedRect[] = paragraph.lines.length > 0
    ? paragraph.lines
    : [paragraph]
  return paraRects.some((pRect) => draftRects.some((dRect) => rectsOverlap(pRect, dRect)))
}

export function computeNonOverlappingInsertRect(
  existingRects: readonly PdfNormalizedRect[],
  options: { position: 'cursor' | 'start' | 'end'; width: number; height: number },
): PdfNormalizedRect {
  const { position, width, height } = options
  const startY = position === 'end' ? Math.max(INSERT_MIN_Y, 0.92 - height) : 0.08
  const maxX = Math.max(INSERT_MARGIN_X, INSERT_MAX_RIGHT - width)
  let x = INSERT_MARGIN_X
  let y = startY

  for (let attempt = 0; attempt < 120; attempt += 1) {
    const candidate = normalizePdfRect({ x, y, width, height })
    const overlapping = existingRects.filter((rect) => rectsOverlap(candidate, rect))
    if (overlapping.length === 0) return candidate

    if (position === 'end') {
      const nextY = Math.min(...overlapping.map((rect) => rect.y)) - height - INSERT_GAP
      if (nextY >= INSERT_MIN_Y) {
        y = nextY
        continue
      }
    } else {
      const nextY = Math.max(...overlapping.map((rect) => rect.y + rect.height)) + INSERT_GAP
      if (nextY + height <= INSERT_MAX_BOTTOM) {
        y = nextY
        continue
      }
    }

    if (x >= maxX - 1e-6) return candidate
    const stepX = x + width + INSERT_GAP <= maxX
      ? width + INSERT_GAP
      : Math.max(0.06, Math.min(width + INSERT_GAP, maxX - x))
    x = Math.min(maxX, x + stepX)
    y = startY
  }

  return normalizePdfRect({ x, y, width, height })
}

type PdfMatchCandidate =
  | {
      kind: 'annotation'
      blockIndex: number
      pageIndex: number
      annot: PdfTextAnnotationRecord
      sourceText: string
      start: number
      end: number
    }
  | {
      kind: 'body'
      blockIndex: number
      pageIndex: number
      paragraph: PdfTextParagraph
      sourceText: string
      start: number
      end: number
    }

type PlannedPdfMutation =
  | {
      kind: 'annotation'
      annot: PdfTextAnnotationRecord
      ranges: PdfTextMatchRange[]
      next: string
      count: number
      pageIndex: number
    }
  | {
      kind: 'body'
      pageIndex: number
      paragraph: PdfTextParagraph
      ranges: PdfTextMatchRange[]
      next: string
      count: number
    }

function isTextLayerCancelledError(cause: unknown): boolean {
  return Boolean(
    cause
    && typeof cause === 'object'
    && (cause as { code?: unknown }).code === 'text-layer-cancelled',
  )
}

/**
 * Load a page's text layer for an AI bridge operation, retrying if the viewer's
 * scroll cleanup cancelled a shared in-flight `loadTextLayer` promise.
 */
async function loadTextLayerForBridge(
  client: MuPdfWorkerClient,
  pageIndex: number,
  isCurrentClient: () => boolean,
): Promise<PdfTextLayer> {
  const MAX_CANCEL_RETRIES = 2
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await client.loadTextLayer(pageIndex, 'high')
    } catch (cause) {
      if (attempt < MAX_CANCEL_RETRIES && isCurrentClient() && isTextLayerCancelledError(cause)) {
        continue
      }
      throw cause
    }
  }
}

export const PDF_EXTRACT_CACHE_MAX_BYTES = 4 * 1024 * 1024
export const PDF_SLICE_SAFE_BYTES = 160 * 1024
export const PDF_DEFAULT_MAX_PAGES = 10

const PDF_OUTLINE_MAX_NODES = 80
const PDF_OUTLINE_MAX_BYTES = 12 * 1024
const PDF_OUTLINE_SUMMARY_MAX_LINES = 40
const PDF_SNIPPET_CONTEXT_CHARS = 48

export interface PdfCachedPageEntry {
  text: string
  bytes: number
  lastAccessedAt: number
}

export interface PdfCachedExtractEntry {
  client: MuPdfWorkerClient
  epoch: number
  text: string
  lastAccessedAt: number
  filePath?: string
  documentGeneration?: number
  pages?: Map<number, PdfCachedPageEntry>
  totalBytes?: number
  flagSuffix?: string
}

const pdfExtractTextEncoder = new TextEncoder()
let nextPdfExtractCacheParticipantSeq = 0

export function utf8ByteLength(value: string): number {
  return pdfExtractTextEncoder.encode(value).byteLength
}

function buildPdfDocVersion(
  filePath: string,
  documentGeneration: number,
  editEpoch: number,
): string {
  return `${filePath}:${documentGeneration}:${editEpoch}`
}

function ensurePageTextCache(
  cachedExtractRef: MutableRefObject<PdfCachedExtractEntry | null>,
  client: MuPdfWorkerClient,
  filePath: string,
  documentGeneration: number,
  epoch: number,
): PdfCachedExtractEntry & { pages: Map<number, PdfCachedPageEntry>; totalBytes: number; flagSuffix: string } {
  const existing = cachedExtractRef.current
  if (
    existing
    && existing.client === client
    && existing.filePath === filePath
    && existing.documentGeneration === documentGeneration
    && existing.epoch === epoch
    && existing.pages instanceof Map
  ) {
    existing.lastAccessedAt = Date.now()
    return {
      ...existing,
      pages: existing.pages,
      totalBytes: existing.totalBytes ?? 0,
      flagSuffix: existing.flagSuffix ?? '',
    }
  }
  const fresh: PdfCachedExtractEntry & {
    pages: Map<number, PdfCachedPageEntry>
    totalBytes: number
    flagSuffix: string
  } = {
    client,
    filePath,
    documentGeneration,
    epoch,
    text: '',
    pages: new Map<number, PdfCachedPageEntry>(),
    totalBytes: 0,
    flagSuffix: '',
    lastAccessedAt: Date.now(),
  }
  cachedExtractRef.current = fresh
  return fresh
}

function readCachedPageText(
  cache: PdfCachedExtractEntry,
  pageNumber: number,
): PdfCachedPageEntry | undefined {
  if (!(cache.pages instanceof Map)) {
    return undefined
  }
  const entry = cache.pages.get(pageNumber)
  if (!entry) {
    return undefined
  }
  const now = Date.now()
  entry.lastAccessedAt = now
  cache.lastAccessedAt = now
  cache.pages.delete(pageNumber)
  cache.pages.set(pageNumber, entry)
  return entry
}

function writeCachedPageText(
  cache: PdfCachedExtractEntry,
  pageNumber: number,
  text: string,
  budget: CacheBudget,
): void {
  if (!(cache.pages instanceof Map)) {
    return
  }
  const bytes = utf8ByteLength(text)
  const maxEntryBytes = budget.maxEntryBytes ?? budget.maxBytes
  if (bytes > maxEntryBytes) {
    return
  }
  const existing = cache.pages.get(pageNumber)
  if (existing) {
    cache.totalBytes = Math.max(0, (cache.totalBytes ?? 0) - existing.bytes)
    cache.pages.delete(pageNumber)
  }
  const now = Date.now()
  cache.pages.set(pageNumber, { text, bytes, lastAccessedAt: now })
  cache.totalBytes = (cache.totalBytes ?? 0) + bytes
  cache.lastAccessedAt = now
  while (cache.pages.size > budget.maxEntries || (cache.totalBytes ?? 0) > budget.maxBytes) {
    const oldest = cache.pages.entries().next()
    if (oldest.done) {
      break
    }
    const [oldestPage, oldestEntry] = oldest.value
    cache.pages.delete(oldestPage)
    cache.totalBytes = Math.max(0, (cache.totalBytes ?? 0) - oldestEntry.bytes)
  }
}

function parseExtractedPages(
  raw: string,
  rangeStart: number,
  rangeEnd: number,
): { pages: Map<number, string> | null; flagSuffix: string } {
  let flagSuffix = ''
  const headerEnd = raw.indexOf('\n\n')
  const firstLine = headerEnd >= 0 ? raw.slice(0, headerEnd) : raw
  const flagMatch = /( \| [^\]]+)?\]$/.exec(firstLine)
  if (flagMatch && flagMatch[1]) {
    flagSuffix = flagMatch[1]
  }
  const pageHeaderRegex = /^--- Page (\d+) \/ \d+ ---\n/gm
  const matches: Array<{ pageNumber: number; headerStart: number; bodyStart: number }> = []
  let execMatch = pageHeaderRegex.exec(raw)
  while (execMatch !== null) {
    matches.push({
      pageNumber: Number.parseInt(execMatch[1], 10),
      headerStart: execMatch.index,
      bodyStart: execMatch.index + execMatch[0].length,
    })
    execMatch = pageHeaderRegex.exec(raw)
  }
  if (matches.length > 0) {
    const pages = new Map<number, string>()
    for (let i = 0; i < matches.length; i += 1) {
      const current = matches[i]
      const next = matches[i + 1]
      const rawBody = next ? raw.slice(current.bodyStart, next.headerStart) : raw.slice(current.bodyStart)
      const cleanedBody = rawBody.endsWith('\n\n') ? rawBody.slice(0, -2) : rawBody
      pages.set(current.pageNumber, cleanedBody)
    }
    return { pages, flagSuffix }
  }
  if (rangeStart === rangeEnd) {
    return { pages: new Map<number, string>([[rangeStart, raw]]), flagSuffix }
  }
  return { pages: null, flagSuffix }
}

function mapOutlineItems(items: readonly PdfOutlineItem[]): PdfOutlineNode[] {
  return items.map((item) => ({
    title: item.title,
    page: item.pageIndex !== null ? item.pageIndex + 1 : null,
    pageIndex: item.pageIndex,
    ...(item.open !== undefined ? { open: item.open } : {}),
    children: mapOutlineItems(item.children),
  }))
}

function trimOutlineToBudget(
  nodes: readonly PdfOutlineNode[],
  maxNodes = PDF_OUTLINE_MAX_NODES,
  maxBytes = PDF_OUTLINE_MAX_BYTES,
): PdfOutlineNode[] {
  let count = 0
  let usedBytes = 2
  const visit = (items: readonly PdfOutlineNode[]): PdfOutlineNode[] => {
    const out: PdfOutlineNode[] = []
    for (const item of items) {
      if (count >= maxNodes) {
        break
      }
      const estimatedBytes = utf8ByteLength(item.title) + 48
      if (usedBytes + estimatedBytes > maxBytes) {
        break
      }
      count += 1
      usedBytes += estimatedBytes
      out.push({
        title: item.title,
        page: item.page,
        pageIndex: item.pageIndex,
        ...(item.open !== undefined ? { open: item.open } : {}),
        children: visit(item.children),
      })
    }
    return out
  }
  return visit(nodes)
}

function formatOutlineSummary(
  nodes: readonly PdfOutlineNode[],
  maxLines = PDF_OUTLINE_SUMMARY_MAX_LINES,
): string {
  if (nodes.length === 0) {
    return ''
  }
  const lines: string[] = ['[PDF Outline]']
  let truncatedOutline = false
  const walk = (items: readonly PdfOutlineNode[], depth: number): void => {
    for (const item of items) {
      if (lines.length - 1 >= maxLines) {
        truncatedOutline = true
        return
      }
      const indent = '  '.repeat(Math.min(depth, 4))
      const pageLabel = item.page !== null ? ` (Page ${item.page})` : ''
      lines.push(`${indent}- ${item.title}${pageLabel}`)
      if (item.children.length > 0) {
        walk(item.children, depth + 1)
      }
    }
  }
  walk(nodes, 0)
  if (truncatedOutline) {
    lines.push('... (outline truncated)')
  }
  return lines.join('\n')
}

function truncateTextAtBoundary(text: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return ''
  }
  if (utf8ByteLength(text) <= maxBytes) {
    return text
  }
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (utf8ByteLength(text.slice(0, mid)) <= maxBytes) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  let cut = low
  const lastNewline = text.lastIndexOf('\n', cut)
  if (lastNewline > Math.floor(cut * 0.6)) {
    cut = lastNewline
  }
  return text.slice(0, cut)
}

function unionNormalizedRects(rects: readonly PdfNormalizedRect[]): PdfNormalizedRect {
  if (rects.length === 0) {
    return { x: 0, y: 0, width: 0, height: 0 }
  }
  if (rects.length === 1) {
    return { ...rects[0] }
  }
  let minX = rects[0].x
  let minY = rects[0].y
  let maxX = rects[0].x + rects[0].width
  let maxY = rects[0].y + rects[0].height
  for (let i = 1; i < rects.length; i += 1) {
    const rect = rects[i]
    if (rect.x < minX) {
      minX = rect.x
    }
    if (rect.y < minY) {
      minY = rect.y
    }
    if (rect.x + rect.width > maxX) {
      maxX = rect.x + rect.width
    }
    if (rect.y + rect.height > maxY) {
      maxY = rect.y + rect.height
    }
  }
  return {
    x: minX,
    y: minY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  }
}

function isValidNormalizedRect(rect: PdfNormalizedRect): boolean {
  return (
    Number.isFinite(rect.x)
    && Number.isFinite(rect.y)
    && Number.isFinite(rect.width)
    && Number.isFinite(rect.height)
    && rect.width >= 0
    && rect.height >= 0
  )
}

function extractMatchSnippet(sourceText: string, query: string): string {
  const trimmedQuery = query.trim()
  if (!sourceText) {
    return trimmedQuery
  }
  const lowerSource = sourceText.toLowerCase()
  const lowerQuery = trimmedQuery.toLowerCase()
  const idx = lowerQuery ? lowerSource.indexOf(lowerQuery) : -1
  if (idx < 0) {
    const compact = sourceText.replace(/\s+/g, ' ').trim()
    return compact.slice(0, PDF_SNIPPET_CONTEXT_CHARS * 2)
  }
  const start = Math.max(0, idx - PDF_SNIPPET_CONTEXT_CHARS)
  const end = Math.min(sourceText.length, idx + trimmedQuery.length + PDF_SNIPPET_CONTEXT_CHARS)
  const slice = sourceText.slice(start, end).replace(/\s+/g, ' ').trim()
  const prefix = start > 0 ? '...' : ''
  const suffix = end < sourceText.length ? '...' : ''
  return `${prefix}${slice}${suffix}`
}

export function registerPdfExtractCacheEviction(
  cachedExtractRef: MutableRefObject<PdfCachedExtractEntry | null>,
  filePath: string,
): () => void {
  nextPdfExtractCacheParticipantSeq += 1
  const participantId = `pdfBridgeExtractCache:${nextPdfExtractCacheParticipantSeq}:${filePath}`
  return registerCacheEvictionParticipant({
    id: participantId,
    evictIdle: (maxAgeMs: number, now: number = Date.now()): number => {
      const entry = cachedExtractRef.current
      if (!entry) {
        return 0
      }
      if (entry.pages instanceof Map) {
        let evicted = 0
        for (const [pageNumber, pageEntry] of [...entry.pages.entries()]) {
          if (now - pageEntry.lastAccessedAt >= maxAgeMs) {
            entry.pages.delete(pageNumber)
            entry.totalBytes = Math.max(0, (entry.totalBytes ?? 0) - pageEntry.bytes)
            evicted += 1
          }
        }
        if (entry.pages.size === 0) {
          cachedExtractRef.current = null
        }
        return evicted
      }
      if (now - entry.lastAccessedAt >= maxAgeMs) {
        cachedExtractRef.current = null
        return 1
      }
      return 0
    },
    clear: () => {
      cachedExtractRef.current = null
    },
  })
}

const FALLBACK_MAX_TEXT_LAYERS = 20

export function createPdfBridgeAdapter(
  getOptions: () => UsePdfBridgeAdapterOptions,
  cachedExtractRef: MutableRefObject<PdfCachedExtractEntry | null> = { current: null },
): PdfDocumentBridgeAdapter {
  const activeBatchReleases: Array<() => void> = []

  const refreshPage = (client: MuPdfWorkerClient, pageIndex: number) => {
    const {
      bodyEditedPagesRef,
      forcedRerenderRef,
      textLayersRef,
      renderTargetsRef,
      refreshTextLayer,
      clientRef,
      setTextLayerVersion,
      setRenderDispatchTick,
    } = getOptions()
    bodyEditedPagesRef.current.add(pageIndex)
    forcedRerenderRef.current.add(pageIndex)
    setRenderDispatchTick((value) => value + 1)
    if (refreshTextLayer) {
      refreshTextLayer(client, pageIndex, 'high')
      return
    }
    const removed = textLayersRef.current.delete(pageIndex)
    client.invalidateTextLayer(pageIndex)
    if (renderTargetsRef && !renderTargetsRef.current.has(pageIndex)) {
      if (removed) setTextLayerVersion((value) => value + 1)
      return
    }
    void client.loadTextLayer(pageIndex, 'high')
      .then((layer) => {
        if (clientRef.current !== client) return
        const cached = textLayersRef.current
        cached.delete(pageIndex)
        cached.set(pageIndex, layer)
        if (cached.size > FALLBACK_MAX_TEXT_LAYERS) {
          for (const key of [...cached.keys()]) {
            if (cached.size <= FALLBACK_MAX_TEXT_LAYERS) break
            if (!renderTargetsRef?.current.has(key)) cached.delete(key)
          }
        }
        setTextLayerVersion((value) => value + 1)
      })
      .catch(() => { /* best effort refresh */ })
  }

  const syncJournalDirty = async (
    ctx: UsePdfBridgeAdapterOptions,
    client: MuPdfWorkerClient,
  ): Promise<void> => {
    if (!ctx.setDirty || typeof client.getJournalState !== 'function') {
      return
    }
    try {
      const state = await client.getJournalState()
      if (ctx.clientRef.current !== client) {
        return
      }
      ctx.onJournalState?.({ canUndo: state.canUndo, canRedo: state.canRedo })
      ctx.setDirty(state.dirty)
    } catch {
      // Best-effort sync on queue drain; must not mask the primary operation result.
    }
  }

  const enqueueAgentMutation = (
    ctx: UsePdfBridgeAdapterOptions,
    client: MuPdfWorkerClient,
    work: (applyResult: (result: PdfMutationResult) => void) => Promise<DocumentEditResult>,
  ): Promise<DocumentEditResult> => {
    let resolveOuter!: (value: DocumentEditResult) => void
    let rejectOuter!: (reason: unknown) => void
    const resultPromise = new Promise<DocumentEditResult>((resolve, reject) => {
      resolveOuter = resolve
      rejectOuter = reject
    })
    ctx.queuedEditsRef.current += 1
    const run = async () => {
      let appliedMutation = false
      const applyResult = (result: PdfMutationResult) => {
        appliedMutation = true
        ctx.applyMutationResult(result)
      }
      let settled: { ok: true; value: DocumentEditResult } | { ok: false; error: unknown }
      try {
        if (ctx.clientRef.current !== client) {
          settled = { ok: true, value: { success: false, changed: false, error: 'PDF changed before edit could run' } }
        } else {
          settled = { ok: true, value: await work(applyResult) }
        }
      } catch (cause) {
        settled = { ok: false, error: cause }
      } finally {
        if (ctx.clientRef.current === client) {
          ctx.queuedEditsRef.current -= 1
          if (ctx.queuedEditsRef.current === 0 && !appliedMutation) {
            await syncJournalDirty(ctx, client)
          }
        }
      }
      if (settled.ok) {
        resolveOuter(settled.value)
      } else {
        rejectOuter(settled.error)
      }
    }
    // Chain back onto mutationQueueRef so concurrent UI edits and Ctrl+S save
    // serialize strictly behind in-flight agent PDF edits.
    const next = ctx.mutationQueueRef.current.then(run, run)
    ctx.mutationQueueRef.current = next.catch(() => undefined)
    return resultPromise
  }

  return {
    isReady(): boolean {
      return Boolean(getOptions().clientRef.current)
    },

    canEdit(): boolean {
      const ctx = getOptions()
      const allowEdit = ctx.canEdit ?? ctx.canAnnotate
      return Boolean(ctx.clientRef.current && (ctx.canAnnotate || allowEdit))
    },

    async beginBatch(): Promise<void> {
      const ctx = getOptions()
      const client = ctx.clientRef.current
      if (!client || typeof client.beginBatch !== 'function') return
      const release = ctx.batchMutationGate?.enterBatch()
      let entered = false
      try {
        const res = await enqueueAgentMutation(ctx, client, async () => {
          await client.beginBatch()
          entered = true
          return { success: true, changed: false }
        })
        if (!entered || !res.success) {
          release?.()
          return
        }
        if (release) {
          activeBatchReleases.push(release)
        }
      } catch (cause) {
        release?.()
        throw cause
      }
    },

    async endBatch(): Promise<void> {
      const ctx = getOptions()
      const client = ctx.clientRef.current
      const release = activeBatchReleases.pop()
      if (!client || typeof client.endBatch !== 'function') {
        release?.()
        return
      }
      try {
        await enqueueAgentMutation(ctx, client, async (applyResult) => {
          const result = await client.endBatch()
          if (ctx.clientRef.current === client) {
            applyResult(result)
          }
          return { success: true, changed: false }
        })
      } finally {
        release?.()
      }
    },

    async undoSteps(count: number, mutatedBodyPages: number[] = []): Promise<boolean> {
      if (!Number.isInteger(count) || count <= 0) return true
      const ctx = getOptions()
      const client = ctx.clientRef.current
      if (!client || typeof client.undo !== 'function') return false

      const res = await enqueueAgentMutation(ctx, client, async (applyResult) => {
        let remaining = count
        let lastUndoResult: PdfMutationResult | null = null
        while (remaining > 0) {
          if (ctx.clientRef.current !== client) break
          try {
            ctx.editEpochRef.current += 1
            const undoResult = await client.undo({ discardRedo: true, rollbackActiveBatch: true })
            if (!undoResult) break
            lastUndoResult = undoResult
            if (undoResult.batchRolledBack === true) {
              remaining = 0
              break
            }
            remaining -= 1
            if (remaining > 0 && undoResult.canUndo === false) break
          } catch {
            break
          }
        }
        if (ctx.clientRef.current === client) {
          if (lastUndoResult) applyResult(lastUndoResult)
          for (const pageIndex of new Set(mutatedBodyPages)) {
            refreshPage(client, pageIndex)
          }
        }
        cachedExtractRef.current = null
        return { success: remaining === 0, changed: remaining !== 0 }
      })
      return res.success
    },

    getPageCount(): number {
      return getOptions().pagesRef.current.length
    },

    getDocVersion(): string {
      const ctx = getOptions()
      const generation = ctx.getDocumentGeneration
        ? ctx.getDocumentGeneration()
        : documentBridge.getDocumentGeneration()
      return buildPdfDocVersion(ctx.filePath, generation, ctx.editEpochRef.current)
    },

    async getOutline(): Promise<PdfOutlineNode[]> {
      const ctx = getOptions()
      const client = ctx.clientRef.current
      if (!client || typeof client.loadOutline !== 'function') {
        return []
      }
      try {
        const items = await client.loadOutline()
        return mapOutlineItems(items)
      } catch (cause) {
        console.warn('[PdfBridgeAdapter] Failed to load PDF outline:', cause)
        return []
      }
    },

    async searchMatches(
      query: string,
      options?: { startPage?: number; endPage?: number; maxMatches?: number },
    ): Promise<PdfBridgeSearchMatch[]> {
      const ctx = getOptions()
      const client = ctx.clientRef.current
      const trimmedQuery = query.trim()
      if (!client || !trimmedQuery || typeof client.searchText !== 'function') {
        return []
      }
      const totalPages = ctx.pagesRef.current.length
      if (totalPages > 0 && options?.startPage !== undefined) {
        const start = Math.floor(options.startPage)
        if (!Number.isFinite(start) || start < 1 || start > totalPages) {
          return []
        }
      }
      const searchResult = await client.searchText(trimmedQuery, {
        ...(options?.startPage !== undefined ? { startPage: options.startPage } : {}),
        ...(options?.endPage !== undefined ? { endPage: options.endPage } : {}),
        ...(options?.maxMatches !== undefined ? { maxHits: options.maxMatches } : {}),
      })
      const generation = ctx.getDocumentGeneration
        ? ctx.getDocumentGeneration()
        : documentBridge.getDocumentGeneration()
      const activeCache = cachedExtractRef.current
      const cacheValid = Boolean(
        activeCache
        && activeCache.client === client
        && activeCache.filePath === ctx.filePath
        && activeCache.documentGeneration === generation
        && activeCache.epoch === ctx.editEpochRef.current
        && activeCache.pages instanceof Map,
      )
      return searchResult.matches.map((match, matchIndex) => {
        const pageNumber = match.pageIndex + 1
        let pageText = ''
        if (cacheValid && activeCache) {
          const cachedPage = readCachedPageText(activeCache, pageNumber)
          if (cachedPage) {
            pageText = cachedPage.text
          }
        }
        if (!pageText) {
          const layer = ctx.textLayersRef.current.get(match.pageIndex)
          if (layer) {
            pageText = layer.lines.map((line) => line.text).join(' ')
          }
        }
        return {
          page: pageNumber,
          pageIndex: match.pageIndex,
          matchIndex,
          bbox: unionNormalizedRects(match.rects),
          rects: match.rects,
          snippet: extractMatchSnippet(pageText, trimmedQuery),
        }
      })
    },

    async locateMatch(target: PdfLocateMatchTarget): Promise<LocateResult> {
      const ctx = getOptions()
      const generation = ctx.getDocumentGeneration
        ? ctx.getDocumentGeneration()
        : documentBridge.getDocumentGeneration()
      const currentVersion = buildPdfDocVersion(ctx.filePath, generation, ctx.editEpochRef.current)
      if (target.docVersion !== undefined && target.docVersion !== currentVersion) {
        return {
          ok: false,
          code: 'STALE_VERSION',
          error: 'PDF document version has changed since this locate target was created.',
          docVersion: currentVersion,
        }
      }
      const client = ctx.clientRef.current
      if (!client) {
        return {
          ok: false,
          code: 'NOT_READY',
          error: 'PDF editor is not ready.',
          docVersion: currentVersion,
        }
      }
      const totalPages = ctx.pagesRef.current.length
      if (!Number.isInteger(target.page) || target.page < 1 || (totalPages > 0 && target.page > totalPages)) {
        return {
          ok: false,
          code: 'NOT_FOUND',
          error: `Page ${target.page} is out of bounds (total pages: ${totalPages}).`,
          docVersion: currentVersion,
        }
      }

      let resolvedBbox: PdfNormalizedRect | undefined
      let resolvedRects: PdfNormalizedRect[] | undefined
      if (target.bbox && isValidNormalizedRect(target.bbox)) {
        resolvedBbox = target.bbox
        resolvedRects = [target.bbox]
      } else if (target.searchText && target.searchText.trim().length > 0) {
        if (typeof client.searchText !== 'function') {
          return {
            ok: false,
            code: 'NOT_FOUND',
            error: 'PDF text search is unavailable for region locate.',
            docVersion: currentVersion,
          }
        }
        const searchResult = await client.searchText(target.searchText.trim(), {
          startPage: target.page,
          endPage: target.page,
        })
        const matchIndex = target.matchIndex ?? 0
        const selected = searchResult.matches[matchIndex]
        if (!selected || selected.rects.length === 0) {
          return {
            ok: false,
            code: 'NOT_FOUND',
            error: `Text "${target.searchText}" was not found on page ${target.page}.`,
            docVersion: currentVersion,
          }
        }
        resolvedRects = selected.rects
        resolvedBbox = unionNormalizedRects(selected.rects)
      }

      if (ctx.locateRegion) {
        ctx.locateRegion({
          page: target.page,
          ...(resolvedBbox ? { bbox: resolvedBbox } : {}),
          ...(resolvedRects ? { rects: resolvedRects } : {}),
        })
      } else if (ctx.goToPage) {
        ctx.goToPage(target.page)
      }

      return {
        ok: true,
        page: target.page,
        ...(resolvedBbox ? { bbox: resolvedBbox } : {}),
        docVersion: currentVersion,
      }
    },

    async readDocumentStructured(readOptions?: PdfExtractTextOptions): Promise<PdfReadDocumentResult> {
      const ctx = getOptions()
      const client = ctx.clientRef.current
      const startGeneration = ctx.getDocumentGeneration
        ? ctx.getDocumentGeneration()
        : documentBridge.getDocumentGeneration()
      const startEpoch = ctx.editEpochRef.current
      const docVersion = buildPdfDocVersion(ctx.filePath, startGeneration, startEpoch)
      const totalPages = ctx.pagesRef.current.length

      if (!client) {
        return {
          success: false,
          code: 'NOT_FOUND',
          error: 'PDF editor not ready',
          content: '',
          truncated: false,
          totalPages,
          docVersion,
        }
      }
      if (ctx.canCopy === false) {
        throw new MuPdfClientError('copy-not-permitted', 'This PDF does not allow copying or extracting text')
      }
      if (totalPages <= 0) {
        const text = await client.extractText(readOptions)
        return {
          success: true,
          content: text,
          truncated: false,
          totalPages: 0,
          docVersion,
        }
      }

      const hasExplicitRange = readOptions?.startPage !== undefined || readOptions?.endPage !== undefined
      const searchQuery = readOptions?.search?.trim() ?? ''

      if (readOptions?.startPage !== undefined) {
        const parsedStart = Number.isFinite(readOptions.startPage) ? Math.floor(readOptions.startPage) : Number.NaN
        if (!Number.isFinite(parsedStart) || parsedStart < 1 || parsedStart > totalPages) {
          return {
            success: false,
            code: 'NOT_FOUND',
            error: `Requested startPage ${readOptions.startPage} is out of bounds (total pages: ${totalPages}).`,
            content: `[PDF Document: requested page ${readOptions.startPage} is out of bounds; total pages: ${totalPages}]`,
            truncated: false,
            totalPages,
            docVersion,
          }
        }
      }
      if (readOptions?.endPage !== undefined) {
        const parsedEnd = Number.isFinite(readOptions.endPage) ? Math.floor(readOptions.endPage) : Number.NaN
        if (!Number.isFinite(parsedEnd) || parsedEnd < 1) {
          return {
            success: false,
            code: 'NOT_FOUND',
            error: `Requested endPage ${readOptions.endPage} is invalid (total pages: ${totalPages}).`,
            content: `[PDF Document: invalid endPage ${readOptions.endPage}; total pages: ${totalPages}]`,
            truncated: false,
            totalPages,
            docVersion,
          }
        }
      }

      const effectiveStart = readOptions?.startPage !== undefined ? Math.floor(readOptions.startPage) : 1
      const effectiveEnd = readOptions?.endPage !== undefined
        ? Math.min(totalPages, Math.floor(readOptions.endPage))
        : totalPages
      if (effectiveEnd < effectiveStart) {
        return {
          success: false,
          code: 'NOT_FOUND',
          error: `Requested page range ${effectiveStart}-${effectiveEnd} is invalid (total pages: ${totalPages}).`,
          content: `[PDF Document: invalid page range ${effectiveStart}-${effectiveEnd}; total pages: ${totalPages}]`,
          truncated: false,
          totalPages,
          docVersion,
        }
      }

      const cacheBudget = resolveCacheBudget(PDF_PAGE_TEXT_CACHE_BUDGETS, ctx.deviceMemoryGb)
      const cache = ensurePageTextCache(cachedExtractRef, client, ctx.filePath, startGeneration, startEpoch)

      const isVersionStillCurrent = (): boolean => {
        const latest = getOptions()
        const latestGen = latest.getDocumentGeneration
          ? latest.getDocumentGeneration()
          : documentBridge.getDocumentGeneration()
        return (
          latest.clientRef.current === client
          && latest.filePath === ctx.filePath
          && latestGen === startGeneration
          && latest.editEpochRef.current === startEpoch
        )
      }

      const ensureRangeCached = async (
        rangeStart: number,
        rangeEnd: number,
      ): Promise<{ pages: Map<number, string>; rawFallback?: string }> => {
        const resolved = new Map<number, string>()
        const missing: number[] = []
        for (let p = rangeStart; p <= rangeEnd; p += 1) {
          const cachedPage = readCachedPageText(cache, p)
          if (cachedPage !== undefined) {
            resolved.set(p, cachedPage.text)
          } else {
            missing.push(p)
          }
        }
        if (missing.length === 0) {
          return { pages: resolved }
        }
        const ranges: Array<[number, number]> = []
        let runStart = missing[0]
        let runEnd = missing[0]
        for (let i = 1; i < missing.length; i += 1) {
          if (missing[i] === runEnd + 1) {
            runEnd = missing[i]
          } else {
            ranges.push([runStart, runEnd])
            runStart = missing[i]
            runEnd = missing[i]
          }
        }
        ranges.push([runStart, runEnd])

        for (const [mStart, mEnd] of ranges) {
          const raw = await client.extractText({ startPage: mStart, endPage: mEnd })
          const parsed = parseExtractedPages(raw, mStart, mEnd)
          if (parsed.flagSuffix && !cache.flagSuffix) {
            cache.flagSuffix = parsed.flagSuffix
          }
          if (parsed.pages === null) {
            return { pages: resolved, rawFallback: raw }
          }
          const versionValid = isVersionStillCurrent()
          for (let p = mStart; p <= mEnd; p += 1) {
            const pageText = parsed.pages.get(p) ?? ''
            resolved.set(p, pageText)
            if (versionValid) {
              writeCachedPageText(cache, p, pageText, cacheBudget)
            }
          }
        }
        return { pages: resolved }
      }

      const loadOutlineSummary = async (): Promise<PdfOutlineNode[]> => {
        if (typeof client.loadOutline !== 'function') {
          return []
        }
        try {
          const items = await client.loadOutline()
          return trimOutlineToBudget(mapOutlineItems(items))
        } catch (cause) {
          console.warn('[PdfBridgeAdapter] Failed to load outline for summary:', cause)
          return []
        }
      }

      if (searchQuery) {
        const searchLower = searchQuery.toLowerCase()
        const matchedPages: Array<{ page: number; section: string }> = []
        let truncated = false
        let lastScannedPage = effectiveStart - 1

        for (let chunkStart = effectiveStart; chunkStart <= effectiveEnd; chunkStart += PDF_DEFAULT_MAX_PAGES) {
          const chunkEnd = Math.min(effectiveEnd, chunkStart + PDF_DEFAULT_MAX_PAGES - 1)
          const loaded = await ensureRangeCached(chunkStart, chunkEnd)
          if (loaded.rawFallback !== undefined) {
            const fallbackMatches = loaded.rawFallback.toLowerCase().includes(searchLower)
            if (!fallbackMatches) {
              return {
                success: false,
                code: 'NOT_FOUND',
                error: `No matches found for "${searchQuery}" in pages ${effectiveStart}-${effectiveEnd} of ${totalPages}.`,
                content: `[PDF Search "${searchQuery}": 0 matching page(s) in pages ${effectiveStart}-${effectiveEnd} of ${totalPages}${cache.flagSuffix}]`,
                truncated: false,
                totalPages,
                docVersion,
              }
            }
            const boundedFallback = truncateTextAtBoundary(loaded.rawFallback, PDF_SLICE_SAFE_BYTES - 512)
            return {
              success: true,
              content: boundedFallback,
              truncated: boundedFallback.length < loaded.rawFallback.length,
              returnedPageRange: [effectiveStart, effectiveEnd],
              totalPages,
              docVersion,
            }
          }
          for (let p = chunkStart; p <= chunkEnd; p += 1) {
            const pageText = loaded.pages.get(p) ?? ''
            if (!pageText.toLowerCase().includes(searchLower)) {
              lastScannedPage = p
              continue
            }
            const section = `--- Page ${p} / ${totalPages} ---\n${pageText}`
            const candidateMatches = [...matchedPages, { page: p, section }]
            const header = `[PDF Search "${searchQuery}": ${candidateMatches.length} matching page(s) in pages ${effectiveStart}-${p} of ${totalPages}${cache.flagSuffix}]`
            const candidateContent = `${header}\n\n${candidateMatches.map((item) => item.section).join('\n\n')}`
            const candidateResult: PdfReadDocumentResult = {
              success: true,
              content: candidateContent,
              truncated: p < effectiveEnd,
              returnedPageRange: [effectiveStart, p],
              totalPages,
              ...(p < effectiveEnd ? { nextSuggestedRange: [p + 1, Math.min(effectiveEnd, p + PDF_DEFAULT_MAX_PAGES)] } : {}),
              docVersion,
            }
            if (utf8ByteLength(JSON.stringify(candidateResult)) > PDF_SLICE_SAFE_BYTES) {
              if (matchedPages.length === 0) {
                const trimmedSection = truncateTextAtBoundary(section, PDF_SLICE_SAFE_BYTES - 1024)
                matchedPages.push({ page: p, section: `${trimmedSection}\n[Page ${p} truncated at safe byte budget]` })
                lastScannedPage = p
              }
              truncated = true
              break
            }
            matchedPages.push({ page: p, section })
            lastScannedPage = p
          }
          if (truncated) {
            break
          }
        }

        if (matchedPages.length === 0) {
          return {
            success: false,
            code: 'NOT_FOUND',
            error: `No matches found for "${searchQuery}" in pages ${effectiveStart}-${effectiveEnd} of ${totalPages}.`,
            content: `[PDF Search "${searchQuery}": 0 matching page(s) in pages ${effectiveStart}-${effectiveEnd} of ${totalPages}${cache.flagSuffix}]`,
            truncated: false,
            totalPages,
            docVersion,
          }
        }

        const returnedEnd = Math.max(effectiveStart, lastScannedPage)
        const hasMore = truncated && returnedEnd < effectiveEnd
        const nextSuggestedRange: [number, number] | undefined = hasMore
          ? [returnedEnd + 1, Math.min(effectiveEnd, returnedEnd + PDF_DEFAULT_MAX_PAGES)]
          : undefined
        const header = `[PDF Search "${searchQuery}": ${matchedPages.length} matching page(s) in pages ${effectiveStart}-${returnedEnd} of ${totalPages}${cache.flagSuffix}]`
        return {
          success: true,
          content: `${header}\n\n${matchedPages.map((item) => item.section).join('\n\n')}`,
          truncated: hasMore,
          returnedPageRange: [effectiveStart, returnedEnd],
          totalPages,
          ...(nextSuggestedRange ? { nextSuggestedRange } : {}),
          docVersion,
        }
      }

      const isDefaultLargeRead = !hasExplicitRange && totalPages > PDF_DEFAULT_MAX_PAGES
      let outlineNodes: PdfOutlineNode[] = isDefaultLargeRead ? await loadOutlineSummary() : []
      let outlineText = formatOutlineSummary(outlineNodes)

      const maxTargetPage = isDefaultLargeRead
        ? Math.min(effectiveEnd, effectiveStart + PDF_DEFAULT_MAX_PAGES - 1)
        : effectiveEnd

      const includedSections: Array<{ page: number; section: string }> = []
      let stoppedByBudget = false

      const assembleResult = (
        sections: ReadonlyArray<{ page: number; section: string }>,
        isTruncated: boolean,
        outline: PdfOutlineNode[],
        outlineSummary: string,
      ): PdfReadDocumentResult => {
        const lastPage = sections.length > 0 ? sections[sections.length - 1].page : effectiveStart
        const nextRange: [number, number] | undefined = isTruncated && lastPage < effectiveEnd
          ? [lastPage + 1, Math.min(effectiveEnd, lastPage + PDF_DEFAULT_MAX_PAGES)]
          : undefined
        const pageNoun = totalPages === 1 ? 'page' : 'pages'
        const rangeLabel = effectiveStart === 1 && lastPage === totalPages
          ? `${totalPages} ${pageNoun}`
          : `pages ${effectiveStart}-${lastPage} of ${totalPages}`
        const header = `[PDF Document: ${rangeLabel}${cache.flagSuffix}]`
        const parts: string[] = [header]
        if (outlineSummary) {
          parts.push(outlineSummary)
        }
        if (sections.length > 0) {
          parts.push(sections.map((item) => item.section).join('\n\n'))
        }
        if (nextRange) {
          parts.push(`[More pages available: request startPage=${nextRange[0]}, endPage=${nextRange[1]} of ${totalPages}]`)
        }
        return {
          success: true,
          content: parts.join('\n\n'),
          truncated: isTruncated,
          returnedPageRange: [effectiveStart, lastPage],
          totalPages,
          ...(nextRange ? { nextSuggestedRange: nextRange } : {}),
          ...(outline.length > 0 ? { outline } : {}),
          docVersion,
        }
      }

      for (let chunkStart = effectiveStart; chunkStart <= maxTargetPage; chunkStart += PDF_DEFAULT_MAX_PAGES) {
        const chunkEnd = Math.min(maxTargetPage, chunkStart + PDF_DEFAULT_MAX_PAGES - 1)
        const loaded = await ensureRangeCached(chunkStart, chunkEnd)
        if (loaded.rawFallback !== undefined) {
          const boundedFallback = truncateTextAtBoundary(loaded.rawFallback, PDF_SLICE_SAFE_BYTES - 512)
          return {
            success: true,
            content: boundedFallback,
            truncated: boundedFallback.length < loaded.rawFallback.length,
            returnedPageRange: [effectiveStart, effectiveEnd],
            totalPages,
            docVersion,
          }
        }
        for (let p = chunkStart; p <= chunkEnd; p += 1) {
          const pageText = loaded.pages.get(p) ?? ''
          const section = `--- Page ${p} / ${totalPages} ---\n${pageText}`
          const candidateSections = [...includedSections, { page: p, section }]
          const willBeTruncated = p < effectiveEnd
          const candidateResult = assembleResult(candidateSections, willBeTruncated, outlineNodes, outlineText)
          if (utf8ByteLength(JSON.stringify(candidateResult)) > PDF_SLICE_SAFE_BYTES) {
            if (!hasExplicitRange && outlineNodes.length === 0) {
              outlineNodes = await loadOutlineSummary()
              outlineText = formatOutlineSummary(outlineNodes)
            }
            if (includedSections.length === 0) {
              const overhead = utf8ByteLength(JSON.stringify(assembleResult([], true, outlineNodes, outlineText))) + 256
              const allowedSectionBytes = Math.max(1024, PDF_SLICE_SAFE_BYTES - overhead)
              const trimmed = truncateTextAtBoundary(section, allowedSectionBytes)
              includedSections.push({ page: p, section: `${trimmed}\n[Page ${p} truncated at safe byte budget]` })
            }
            stoppedByBudget = true
            break
          }
          includedSections.push({ page: p, section })
        }
        if (stoppedByBudget) {
          break
        }
      }

      const finalLastPage = includedSections.length > 0
        ? includedSections[includedSections.length - 1].page
        : effectiveStart
      const isTruncated = stoppedByBudget || finalLastPage < effectiveEnd

      let finalResult = assembleResult(includedSections, isTruncated, outlineNodes, outlineText)
      while (includedSections.length > 1 && utf8ByteLength(JSON.stringify(finalResult)) > PDF_SLICE_SAFE_BYTES) {
        includedSections.pop()
        finalResult = assembleResult(includedSections, true, outlineNodes, outlineText)
      }
      return finalResult
    },

    async readDocument(readOptions?: PdfExtractTextOptions): Promise<string> {
      const structured = await this.readDocumentStructured!(readOptions)
      return structured.content
    },

    async captureVirtualSnapshot(): Promise<PdfVirtualSnapshot> {
      const ctx = getOptions()
      const client = ctx.clientRef.current
      if (!client) {
        throw new Error('PDF editor not ready')
      }
      const pageCount = ctx.pagesRef.current.length
      const currentPage = ctx.currentPageRef.current
      const annotations: PdfVirtualAnnotationBlock[] = []
      for (const record of ctx.annotationsRef.current) {
        if (record.type === 'text' && !ctx.bodyDraftsRef?.current.has(record.id)) {
          annotations.push({
            id: record.id,
            pageIndex: record.pageIndex,
            text: record.text,
          })
        }
      }
      const bodyParagraphs: PdfVirtualBodyParagraphBlock[] = []
      for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
        const layer = await loadTextLayerForBridge(
          client,
          pageIndex,
          () => ctx.clientRef.current === client,
        )
        if (ctx.clientRef.current !== client) {
          throw new Error('PDF changed during snapshot capture')
        }
        const pageDraftRects = collectActiveDraftRectsForPage(ctx.bodyDraftsRef?.current, pageIndex)
        for (const paragraph of layer.paragraphs) {
          bodyParagraphs.push({
            pageIndex,
            text: paragraph.text,
            overlapsActiveDraft: paragraphOverlapsDrafts(paragraph, pageDraftRects),
          })
        }
      }
      return {
        pageCount,
        currentPage,
        annotations,
        bodyParagraphs,
      }
    },

    replaceText(
      search: string,
      replace: string,
      all = false,
      options?: PdfReplaceTextOptions,
    ): Promise<DocumentEditResult> {
      const ctx = getOptions()
      const client = ctx.clientRef.current
      if (!client) {
        return Promise.resolve({ success: false, changed: false, error: 'PDF editor not ready' })
      }
      const allowAnnotate = ctx.canAnnotate
      const allowEdit = ctx.canEdit ?? ctx.canAnnotate
      if (!allowAnnotate && !allowEdit) {
        return Promise.resolve({ success: false, changed: false, error: 'This PDF is read-only and does not permit edits.' })
      }
      if (!search) {
        return Promise.resolve({ success: false, changed: false, error: 'Empty search string' })
      }

      return enqueueAgentMutation(ctx, client, async (applyResult) => {
        // Phase 1: Pre-scan all non-draft text annotations and target page paragraphs with zero mutations.
        const blockFilter = typeof options?.blockIndex === 'number' && Number.isFinite(options.blockIndex)
          ? Math.floor(options.blockIndex)
          : undefined
        const rawCandidates: PdfMatchCandidate[] = []
        let blockIndex = 0

        const textAnnots = ctx.annotationsRef.current.filter(
          (record): record is PdfTextAnnotationRecord =>
            record.type === 'text' && !ctx.bodyDraftsRef?.current.has(record.id),
        )
        for (const annot of textAnnots) {
          blockIndex += 1
          if (blockFilter !== undefined && blockIndex !== blockFilter) continue
          const ranges = findPdfTextMatches(annot.text, search)
          for (const range of ranges) {
            rawCandidates.push({
              kind: 'annotation',
              blockIndex,
              pageIndex: annot.pageIndex,
              annot,
              sourceText: annot.text,
              start: range.start,
              end: range.end,
            })
          }
        }

        const pageCount = ctx.pagesRef.current.length
        let skippedDraftMatches = 0
        for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
          const layer = await loadTextLayerForBridge(
            client,
            pageIndex,
            () => ctx.clientRef.current === client,
          )
          if (ctx.clientRef.current !== client) {
            return { success: false, changed: false, error: 'PDF changed during edit' }
          }
          const pageDraftRects = collectActiveDraftRectsForPage(ctx.bodyDraftsRef?.current, pageIndex)
          for (const paragraph of layer.paragraphs) {
            blockIndex += 1
            if (blockFilter !== undefined && blockIndex !== blockFilter) continue
            const ranges = findPdfTextMatches(paragraph.text, search)
            if (ranges.length === 0) continue
            if (paragraphOverlapsDrafts(paragraph, pageDraftRects)) {
              skippedDraftMatches += ranges.length
              continue
            }
            for (const range of ranges) {
              rawCandidates.push({
                kind: 'body',
                blockIndex,
                pageIndex,
                paragraph,
                sourceText: paragraph.text,
                start: range.start,
                end: range.end,
              })
            }
          }
        }

        const anchored = filterPdfCandidatesByAnchors(rawCandidates, options?.before, options?.after)
        const selection = selectPdfMatchCandidates(anchored, {
          all,
          occurrence: options?.occurrence,
          skippedDraftMatches,
        })
        if (!selection.ok) {
          if (selection.error === 'ACTIVE_DRAFT_CONFLICT') {
            return {
              success: false,
              changed: false,
              replaced: 0,
              error: 'ACTIVE_DRAFT_CONFLICT',
              skippedDraftMatches: selection.skippedDraftMatches,
            }
          }
          if (selection.error === 'OCCURRENCE_OUT_OF_RANGE') {
            return {
              success: false,
              changed: false,
              replaced: 0,
              error: 'OCCURRENCE_OUT_OF_RANGE',
              matchCount: selection.matchCount,
              requestedOccurrence: selection.requestedOccurrence,
            }
          }
          if (selection.error === 'AMBIGUOUS_MATCH') {
            return {
              success: false,
              changed: false,
              replaced: 0,
              error: 'AMBIGUOUS_MATCH',
              matchCount: selection.matchCount,
              candidates: selection.candidates,
            }
          }
          return {
            success: false,
            changed: false,
            replaced: 0,
            error: 'MATCH_NOT_FOUND',
          }
        }
        const selected = selection.selected

        const grouped = new Map<number, { sample: PdfMatchCandidate; ranges: PdfTextMatchRange[] }>()
        for (const candidate of selected) {
          const entry = grouped.get(candidate.blockIndex)
          if (entry) {
            entry.ranges.push({ start: candidate.start, end: candidate.end })
          } else {
            grouped.set(candidate.blockIndex, {
              sample: candidate,
              ranges: [{ start: candidate.start, end: candidate.end }],
            })
          }
        }

        const planned: PlannedPdfMutation[] = []
        for (const { sample, ranges } of grouped.values()) {
          ranges.sort((a, b) => a.start - b.start)
          const next = applyTextRanges(sample.sourceText, ranges, replace)
          if (sample.kind === 'annotation') {
            planned.push({
              kind: 'annotation',
              annot: sample.annot,
              ranges,
              next,
              count: ranges.length,
              pageIndex: sample.pageIndex,
            })
          } else {
            planned.push({
              kind: 'body',
              pageIndex: sample.pageIndex,
              paragraph: sample.paragraph,
              ranges,
              next,
              count: ranges.length,
            })
          }
        }

        if (planned.some((step) => step.kind === 'body') && !allowEdit) {
          return {
            success: false,
            changed: false,
            replaced: 0,
            error: 'This PDF does not permit content modifications.',
          }
        }
        if (planned.some((step) => step.kind === 'annotation') && !allowAnnotate) {
          return {
            success: false,
            changed: false,
            replaced: 0,
            error: 'This PDF does not permit annotation changes.',
          }
        }

        const buildBodyReplacementRecord = (step: Extract<PlannedPdfMutation, { kind: 'body' }>) => {
          const { paragraph, pageIndex } = step
          const fontSize = paragraph.fontSize && Number.isFinite(paragraph.fontSize) ? paragraph.fontSize : 12
          const face = matchPdfBodyFont(ctx.eligibleFontFaces, paragraph)
          const canonicalRect: PdfNormalizedRect = {
            x: paragraph.x,
            y: paragraph.y,
            width: paragraph.width,
            height: paragraph.height,
          }
          const redactionRects = paragraph.lines.map((line) => ({
            x: line.x,
            y: line.y,
            width: line.width,
            height: line.height,
          }))
          const remappedLineSpans = remapPdfLineSpans(paragraph.text, paragraph.lineSpans, step.ranges, replace)
          const record: PdfTextAnnotationRecord = {
            id: crypto.randomUUID(),
            type: 'text',
            pageIndex,
            rect: canonicalRect,
            text: step.next,
            font: fontDescriptor(face),
            fontSize,
            baseline: paragraph.baseline,
            lineHeight: paragraph.lineHeight,
            firstLineIndent: paragraph.firstLineIndent,
            paragraph: paragraph.lines.length > 1,
            align: paragraph.align ?? 'left',
            ...(remappedLineSpans ? { lineSpans: remappedLineSpans } : {}),
            fontMono: paragraph.fontMono,
            underline: false,
            color: paragraph.color ?? '#000000',
          }
          const pageInfo = ctx.pagesRef.current[pageIndex]
          if (pageInfo) {
            const tracked = computeBodyLetterSpacingPt(record, paragraph.lines, pageInfo.width)
            if (tracked !== undefined) record.letterSpacingPt = tracked
          }
          return { canonicalRect, redactionRects, record }
        }

        // Phase 2a: Atomic single-journal-entry batchReplaceText when supported by the worker client.
        if (typeof client.batchReplaceText === 'function') {
          let totalReplaced = 0
          const updatedPages = new Set<number>()
          const mutatedBodyPages = new Set<number>()

          type PreparedStep =
            | { kind: 'delete'; annotationId: string }
            | { kind: 'annotation'; record: PdfTextAnnotationRecord }
            | {
                kind: 'body'
                pageIndex: number
                redactionRect: PdfNormalizedRect
                redactionRects: PdfNormalizedRect[]
                record: PdfTextAnnotationRecord
              }

          const prepared: PreparedStep[] = []
          for (const step of planned) {
            totalReplaced += step.count
            updatedPages.add(step.pageIndex + 1)
            if (step.kind === 'annotation') {
              if (step.next.trim() === '') {
                prepared.push({ kind: 'delete', annotationId: step.annot.id })
              } else {
                const updated: PdfTextAnnotationRecord = {
                  ...step.annot,
                  text: step.next,
                  lineSpans: remapPdfLineSpans(step.annot.text, step.annot.lineSpans, step.ranges, replace),
                }
                prepared.push({ kind: 'annotation', record: updated })
              }
            } else {
              const { canonicalRect, redactionRects, record } = buildBodyReplacementRecord(step)
              mutatedBodyPages.add(step.pageIndex)
              prepared.push({
                kind: 'body',
                pageIndex: step.pageIndex,
                redactionRect: canonicalRect,
                redactionRects,
                record,
              })
            }
          }

          let epochBumped = false
          const dispatchBatchSteps = (steps: PdfBatchReplaceStep[]): Promise<PdfMutationResult> => {
            if (ctx.clientRef.current !== client) {
              return Promise.reject(new Error('PDF changed during edit'))
            }
            if (!epochBumped) {
              epochBumped = true
              ctx.editEpochRef.current += 1
            }
            return client.batchReplaceText(steps)
          }

          const executeBatch = (): Promise<PdfMutationResult> => {
            if (ctx.withWorkerBatchTextFonts) {
              const fontRecords: PdfTextAnnotationRecord[] = []
              for (const item of prepared) {
                if (item.kind === 'annotation' || (item.kind === 'body' && item.record.text.length > 0)) {
                  fontRecords.push(item.record)
                }
              }
              return ctx.withWorkerBatchTextFonts(client, fontRecords, (bytesByFontId, auxDescriptorsByRecord) => {
                const steps: PdfBatchReplaceStep[] = []
                const attachedFontIds = new Set<string>()
                for (const item of prepared) {
                  if (item.kind === 'delete') {
                    steps.push({ kind: 'delete', annotationId: item.annotationId })
                    continue
                  }
                  if (item.kind === 'body' && item.record.text.length === 0) {
                    steps.push({
                      kind: 'body',
                      pageIndex: item.pageIndex,
                      redactionRect: item.redactionRect,
                      redactionRects: item.redactionRects,
                      annotation: item.record,
                      fontData: undefined,
                      auxFonts: undefined,
                    })
                    continue
                  }
                  let fontData = bytesByFontId.get(item.record.font.fontId)
                  if (fontData) {
                    if (attachedFontIds.has(item.record.font.fontId)) fontData = undefined
                    else attachedFontIds.add(item.record.font.fontId)
                  }
                  const auxDescriptors = auxDescriptorsByRecord.get(item.record)
                  const auxFonts: PdfAuxFontPayload[] | undefined = auxDescriptors && auxDescriptors.length > 0
                    ? auxDescriptors.map((descriptor) => {
                        const bytes = bytesByFontId.get(descriptor.fontId)
                        if (bytes) {
                          if (attachedFontIds.has(descriptor.fontId)) return { descriptor }
                          attachedFontIds.add(descriptor.fontId)
                          return { descriptor, data: bytes }
                        }
                        return { descriptor }
                      })
                    : undefined
                  steps.push(item.kind === 'annotation'
                    ? { kind: 'annotation', annotation: item.record, fontData, auxFonts }
                    : { kind: 'body', pageIndex: item.pageIndex, redactionRect: item.redactionRect, redactionRects: item.redactionRects, annotation: item.record, fontData, auxFonts })
                }
                return dispatchBatchSteps(steps)
              })
            }

            const resolveAndDispatch = (
              index: number,
              steps: readonly PdfBatchReplaceStep[],
              attachedFontIds: ReadonlySet<string>,
            ): Promise<PdfMutationResult> => {
              if (index >= prepared.length) {
                return dispatchBatchSteps([...steps])
              }
              const item = prepared[index]
              if (item.kind === 'delete') {
                return resolveAndDispatch(
                  index + 1,
                  [...steps, { kind: 'delete', annotationId: item.annotationId }],
                  attachedFontIds,
                )
              }
              if (item.kind === 'body' && item.record.text.length === 0) {
                return resolveAndDispatch(
                  index + 1,
                  [
                    ...steps,
                    {
                      kind: 'body',
                      pageIndex: item.pageIndex,
                      redactionRect: item.redactionRect,
                      redactionRects: item.redactionRects,
                      annotation: item.record,
                      fontData: undefined,
                      auxFonts: undefined,
                    },
                  ],
                  attachedFontIds,
                )
              }
              return ctx.withWorkerTextFonts(client, item.record, (primaryBytes, rawAuxFonts) => {
                const nextAttachedFontIds = new Set(attachedFontIds)
                let fontData = primaryBytes
                if (fontData) {
                  if (nextAttachedFontIds.has(item.record.font.fontId)) fontData = undefined
                  else nextAttachedFontIds.add(item.record.font.fontId)
                }
                const auxFonts = rawAuxFonts?.map((aux) => {
                  if (aux.data) {
                    if (nextAttachedFontIds.has(aux.descriptor.fontId)) return { descriptor: aux.descriptor }
                    nextAttachedFontIds.add(aux.descriptor.fontId)
                  }
                  return aux
                })
                const nextStep: PdfBatchReplaceStep = item.kind === 'annotation'
                  ? { kind: 'annotation', annotation: item.record, fontData, auxFonts }
                  : {
                      kind: 'body',
                      pageIndex: item.pageIndex,
                      redactionRect: item.redactionRect,
                      redactionRects: item.redactionRects,
                      annotation: item.record,
                      fontData,
                      auxFonts,
                    }
                return resolveAndDispatch(index + 1, [...steps, nextStep], nextAttachedFontIds)
              })
            }

            return resolveAndDispatch(0, [], new Set())
          }

          try {
            const result = await executeBatch()
            if (ctx.clientRef.current !== client) {
              let rolledBack = false
              try {
                if (typeof client.undo === 'function') {
                  await client.undo()
                  rolledBack = true
                }
              } catch {
                rolledBack = false
              }
              return {
                success: false,
                changed: !rolledBack,
                rolledBack,
                error: 'PDF changed during edit',
              }
            }
            applyResult(result)
            for (const pageIndex of mutatedBodyPages) {
              refreshPage(client, pageIndex)
            }
          } catch (cause) {
            cachedExtractRef.current = null
            return {
              success: false,
              changed: false,
              error: cause instanceof Error ? cause.message : String(cause),
            }
          }

          cachedExtractRef.current = null
          return {
            success: true,
            changed: true,
            replaced: totalReplaced,
            updatedPages: [...updatedPages].sort((a, b) => a - b),
            appliedSteps: 1,
            mutatedBodyPages: [...mutatedBodyPages].sort((a, b) => a - b),
          }
        }

        // Phase 2b: Sequential fallback for clients without batchReplaceText (e.g. legacy test harnesses).
        let appliedSteps = 0
        let totalReplaced = 0
        const updatedPages = new Set<number>()
        const mutatedBodyPages = new Set<number>()

        const rollbackAppliedMutations = async (): Promise<boolean> => {
          if (appliedSteps === 0) return true
          let remaining = appliedSteps
          let lastUndoResult: PdfMutationResult | null = null
          while (remaining > 0) {
            try {
              if (ctx.clientRef.current === client) {
                ctx.editEpochRef.current += 1
              }
              const undoResult = await client.undo({ discardRedo: true })
              if (!undoResult) break
              lastUndoResult = undoResult
              remaining -= 1
              if (remaining > 0 && undoResult.canUndo === false) break
            } catch {
              break
            }
          }
          if (ctx.clientRef.current === client) {
            if (lastUndoResult) applyResult(lastUndoResult)
            for (const pageIndex of mutatedBodyPages) {
              refreshPage(client, pageIndex)
            }
          }
          cachedExtractRef.current = null
          return remaining === 0
        }

        try {
          for (const step of planned) {
            if (ctx.clientRef.current !== client) {
              const rolledBack = await rollbackAppliedMutations()
              return {
                success: false,
                changed: !rolledBack,
                ...(appliedSteps > 0 ? { rolledBack } : {}),
                error: 'PDF changed during edit',
              }
            }

            if (step.kind === 'annotation') {
              ctx.editEpochRef.current += 1
              const result = step.next.trim() === ''
                ? await client.deleteAnnotation(step.annot.id)
                : await ctx.upsertText(client, {
                    ...step.annot,
                    text: step.next,
                    lineSpans: remapPdfLineSpans(step.annot.text, step.annot.lineSpans, step.ranges, replace),
                  })
              appliedSteps += 1
              if (ctx.clientRef.current !== client) {
                const rolledBack = await rollbackAppliedMutations()
                return {
                  success: false,
                  changed: !rolledBack,
                  rolledBack,
                  error: 'PDF changed during edit',
                }
              }
              applyResult(result)
              totalReplaced += step.count
              updatedPages.add(step.pageIndex + 1)
            } else {
              const { canonicalRect, redactionRects, record } = buildBodyReplacementRecord(step)
              ctx.editEpochRef.current += 1
              const result = await ctx.withWorkerTextFonts(client, record, (fontData, auxFonts) => (
                client.replaceBodyText(step.pageIndex, canonicalRect, record, fontData, redactionRects, auxFonts)
              ))
              appliedSteps += 1
              mutatedBodyPages.add(step.pageIndex)
              if (ctx.clientRef.current !== client) {
                const rolledBack = await rollbackAppliedMutations()
                return {
                  success: false,
                  changed: !rolledBack,
                  rolledBack,
                  error: 'PDF changed during edit',
                }
              }
              applyResult(result)
              refreshPage(client, step.pageIndex)
              totalReplaced += step.count
              updatedPages.add(step.pageIndex + 1)
            }
          }
        } catch (cause) {
          const rolledBack = await rollbackAppliedMutations()
          return {
            success: false,
            changed: !rolledBack,
            ...(appliedSteps > 0 ? { rolledBack } : {}),
            error: cause instanceof Error ? cause.message : String(cause),
          }
        }

        cachedExtractRef.current = null
        return {
          success: true,
          changed: true,
          replaced: totalReplaced,
          updatedPages: [...updatedPages].sort((a, b) => a - b),
          appliedSteps,
          mutatedBodyPages: [...mutatedBodyPages].sort((a, b) => a - b),
        }
      })
    },

    insertText(text: string, position: 'cursor' | 'start' | 'end' = 'cursor'): Promise<DocumentEditResult> {
      const ctx = getOptions()
      const client = ctx.clientRef.current
      if (!client) {
        return Promise.resolve({ success: false, changed: false, error: 'PDF editor not ready' })
      }
      if (!ctx.canAnnotate) {
        return Promise.resolve({ success: false, changed: false, error: 'This PDF does not permit annotation changes.' })
      }
      const trimmed = text.trim()
      if (!trimmed) return Promise.resolve({ success: false, changed: false, error: 'Empty text' })

      return enqueueAgentMutation(ctx, client, async (applyResult) => {
        const total = ctx.pagesRef.current.length
        const pageIndex = position === 'start'
          ? 0
          : position === 'end'
            ? Math.max(0, total - 1)
            : Math.min(Math.max(0, ctx.currentPageRef.current - 1), Math.max(0, total - 1))
        const pageInfo = ctx.pagesRef.current[pageIndex]
        const fontSize = 12
        const face = ctx.selectFontFace(DEFAULT_OFFICE_FONT_FAMILY, false, false)
        const lines = trimmed.split(/\r?\n/)
        const width = pageInfo ? Math.min(0.84, Math.max(0.35, 360 / Math.max(pageInfo.width, 1))) : 0.6
        const height = pageInfo
          ? Math.min(0.6, Math.max(32, lines.length * fontSize * 1.45 + 14) / Math.max(pageInfo.height, 1))
          : 0.12
        const existingPageRects = ctx.annotationsRef.current
          .filter((annotation) => annotation.pageIndex === pageIndex)
          .map((annotation) => annotation.rect)
        const rect = computeNonOverlappingInsertRect(existingPageRects, { position, width, height })
        const record: PdfTextAnnotationRecord = {
          id: crypto.randomUUID(),
          type: 'text',
          pageIndex,
          rect,
          text: trimmed,
          font: fontDescriptor(face),
          fontSize,
          underline: false,
          color: '#000000',
        }
        ctx.editEpochRef.current += 1
        const result = await ctx.upsertText(client, record)
        if (ctx.clientRef.current !== client) {
          cachedExtractRef.current = null
          let rolledBack = false
          try {
            if (typeof client.undo === 'function') {
              await client.undo()
              rolledBack = true
            }
          } catch {
            rolledBack = false
          }
          return {
            success: false,
            changed: !rolledBack,
            rolledBack,
            error: 'PDF changed during edit',
          }
        }
        applyResult(result)
        cachedExtractRef.current = null
        return { success: true, changed: true, page: pageIndex + 1, appliedSteps: 1 }
      })
    },

    goToPage(page: number) {
      getOptions().goToPage?.(page)
    },
  }
}

export function usePdfBridgeAdapter(options: UsePdfBridgeAdapterOptions): void {
  const latestRef = useRef(options)
  latestRef.current = options
  const cachedExtractRef = useRef<PdfCachedExtractEntry | null>(null)
  const hasPages = options.pages.length > 0

  useEffect(() => {
    if (!hasPages) return
    const currentPath = options.filePath
    const adapter = createPdfBridgeAdapter(() => latestRef.current, cachedExtractRef)
    const unregisterCache = registerPdfExtractCacheEviction(cachedExtractRef, currentPath)

    documentBridge.setPdfAdapter(adapter, currentPath)

    return () => {
      latestRef.current.batchMutationGate?.reset()
      unregisterCache()
      cachedExtractRef.current = null
      documentBridge.setPdfAdapter(null, currentPath)
    }
  }, [options.filePath, hasPages])
}
