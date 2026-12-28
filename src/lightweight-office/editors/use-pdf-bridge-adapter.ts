import { useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import {
  documentBridge,
  type DocumentEditResult,
  type PdfDocumentBridgeAdapter,
  type PdfReplaceTextOptions,
} from '../agent/document-bridge'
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
}

function normalizeFuzzyChar(ch: string): string {
  if (ch === '\u201C' || ch === '\u201D') return '"'
  if (ch === '\u2018' || ch === '\u2019') return "'"
  if (ch === '\u2013' || ch === '\u2014') return '-'
  return ch
}

function buildFuzzyIndex(value: string): {
  norm: string
  rawStarts: number[]
  rawEnds: number[]
} {
  let norm = ''
  const rawStarts: number[] = []
  const rawEnds: number[] = []
  let i = 0
  while (i < value.length) {
    const ch = value[i]
    if (ch === ' ' || ch === '\t' || ch === '\u00A0') {
      const start = i
      while (i < value.length && (value[i] === ' ' || value[i] === '\t' || value[i] === '\u00A0')) {
        i += 1
      }
      norm += ' '
      rawStarts.push(start)
      rawEnds.push(i)
    } else {
      norm += normalizeFuzzyChar(ch)
      rawStarts.push(i)
      rawEnds.push(i + 1)
      i += 1
    }
  }
  return { norm, rawStarts, rawEnds }
}

interface TextMatchRange {
  start: number
  end: number
}

function findPdfTextMatches(source: string, search: string): TextMatchRange[] {
  if (!search) return []
  const exactRanges: TextMatchRange[] = []
  let exactCursor = 0
  while (exactCursor <= source.length - search.length) {
    const found = source.indexOf(search, exactCursor)
    if (found < 0) break
    exactRanges.push({ start: found, end: found + search.length })
    exactCursor = found + search.length
  }
  if (exactRanges.length > 0) return exactRanges

  const { norm: normSource, rawStarts, rawEnds } = buildFuzzyIndex(source)
  const { norm: normSearch } = buildFuzzyIndex(search)
  if (!normSearch) return []
  const fuzzyRanges: TextMatchRange[] = []
  let cursor = 0
  while (cursor <= normSource.length - normSearch.length) {
    const found = normSource.indexOf(normSearch, cursor)
    if (found < 0) break
    const endIdx = found + normSearch.length - 1
    fuzzyRanges.push({ start: rawStarts[found], end: rawEnds[endIdx] })
    cursor = found + normSearch.length
  }
  return fuzzyRanges
}

function applyTextRanges(source: string, ranges: TextMatchRange[], replace: string): string {
  if (ranges.length === 0) return source
  let out = ''
  let prev = 0
  for (const range of ranges) {
    out += source.slice(prev, range.start)
    out += replace
    prev = range.end
  }
  out += source.slice(prev)
  return out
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
  ranges: TextMatchRange[],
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

interface PdfReplaceCandidate {
  occurrence: number
  blockIndex: number
  page: number
  source: 'annotation' | 'body'
  snippet: string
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

function filterPdfCandidatesByAnchors(
  candidates: PdfMatchCandidate[],
  before?: string,
  after?: string,
): PdfMatchCandidate[] {
  if (!before && !after) return candidates
  const normBefore = before ? buildFuzzyIndex(before).norm : ''
  const normAfter = after ? buildFuzzyIndex(after).norm : ''
  return candidates.filter((candidate) => {
    if (before) {
      const left = candidate.sourceText.slice(Math.max(0, candidate.start - before.length - 48), candidate.start)
      if (!left.includes(before) && !buildFuzzyIndex(left).norm.includes(normBefore)) return false
    }
    if (after) {
      const right = candidate.sourceText.slice(
        candidate.end,
        Math.min(candidate.sourceText.length, candidate.end + after.length + 48),
      )
      if (!right.includes(after) && !buildFuzzyIndex(right).norm.includes(normAfter)) return false
    }
    return true
  })
}

type PlannedPdfMutation =
  | {
      kind: 'annotation'
      annot: PdfTextAnnotationRecord
      ranges: TextMatchRange[]
      next: string
      count: number
      pageIndex: number
    }
  | {
      kind: 'body'
      pageIndex: number
      paragraph: PdfTextParagraph
      ranges: TextMatchRange[]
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

export interface PdfCachedExtractEntry {
  client: MuPdfWorkerClient
  epoch: number
  text: string
  lastAccessedAt: number
}

const pdfExtractTextEncoder = new TextEncoder()
let nextPdfExtractCacheParticipantSeq = 0

function isWithinPdfExtractCacheLimit(text: string): boolean {
  // Every UTF-16 code unit encodes to at least 1 and at most 3 UTF-8 bytes
  // (surrogate pairs are 2 code units -> 4 UTF-8 bytes = 2 bytes/unit).
  if (text.length > PDF_EXTRACT_CACHE_MAX_BYTES) return false
  if (text.length * 3 <= PDF_EXTRACT_CACHE_MAX_BYTES) return true
  return pdfExtractTextEncoder.encode(text).byteLength <= PDF_EXTRACT_CACHE_MAX_BYTES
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
      if (!entry) return 0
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
      await enqueueAgentMutation(ctx, client, async () => {
        await client.beginBatch()
        return { success: true, changed: false }
      })
    },

    async endBatch(): Promise<void> {
      const ctx = getOptions()
      const client = ctx.clientRef.current
      if (!client || typeof client.endBatch !== 'function') return
      await enqueueAgentMutation(ctx, client, async (applyResult) => {
        const result = await client.endBatch()
        if (ctx.clientRef.current === client) {
          applyResult(result)
        }
        return { success: true, changed: false }
      })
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

    async readDocument(readOptions?: PdfExtractTextOptions): Promise<string> {
      const { clientRef, editEpochRef, canCopy } = getOptions()
      const client = clientRef.current
      if (!client) {
        return ''
      }
      if (canCopy === false) {
        throw new MuPdfClientError('copy-not-permitted', 'This PDF does not allow copying or extracting text')
      }
      const isDefaultFullRead = !readOptions?.startPage && !readOptions?.endPage && !readOptions?.search
      const startEpoch = editEpochRef.current
      const cached = cachedExtractRef.current
      if (isDefaultFullRead && cached && cached.client === client && cached.epoch === startEpoch) {
        cached.lastAccessedAt = Date.now()
        return cached.text
      }
      const text = await client.extractText(readOptions)
      if (isDefaultFullRead && clientRef.current === client && editEpochRef.current === startEpoch) {
        if (isWithinPdfExtractCacheLimit(text)) {
          cachedExtractRef.current = {
            client,
            epoch: startEpoch,
            text,
            lastAccessedAt: Date.now(),
          }
        } else {
          cachedExtractRef.current = null
        }
      }
      return text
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
        if (anchored.length === 0) {
          if (skippedDraftMatches > 0) {
            return {
              success: false,
              changed: false,
              replaced: 0,
              error: 'ACTIVE_DRAFT_CONFLICT',
              skippedDraftMatches,
            }
          }
          return { success: false, changed: false, replaced: 0, error: 'MATCH_NOT_FOUND' }
        }

        let selected: PdfMatchCandidate[]
        if (all) {
          selected = anchored
        } else if (typeof options?.occurrence === 'number' && Number.isFinite(options.occurrence)) {
          const occ = Math.floor(options.occurrence)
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
          const candidates: PdfReplaceCandidate[] = anchored.slice(0, 8).map((candidate, idx) => ({
            occurrence: idx + 1,
            blockIndex: candidate.blockIndex,
            page: candidate.pageIndex + 1,
            source: candidate.kind,
            snippet: candidate.sourceText.slice(0, 160),
          }))
          return {
            success: false,
            changed: false,
            replaced: 0,
            error: 'AMBIGUOUS_MATCH',
            matchCount: anchored.length,
            candidates,
          }
        } else {
          selected = [anchored[0]]
        }

        const grouped = new Map<number, { sample: PdfMatchCandidate; ranges: TextMatchRange[] }>()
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
      unregisterCache()
      cachedExtractRef.current = null
      documentBridge.setPdfAdapter(null, currentPath)
    }
  }, [options.filePath, hasPages])
}
