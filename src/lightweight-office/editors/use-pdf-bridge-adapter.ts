import { useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import { documentBridge, type DocumentEditResult, type PdfDocumentBridgeAdapter } from '../agent/document-bridge'
import type { MuPdfWorkerClient } from '../pdf/mupdf-client'
import { matchPdfBodyFont } from '../pdf/pdf-body-font'
import type {
  PdfAuxFontPayload,
  PdfExtractTextOptions,
  PdfImageAnnotationRecord,
  PdfMutationResult,
  PdfNormalizedRect,
  PdfPageInfo,
  PdfTextAnnotationRecord,
  PdfTextLayer,
} from '../pdf/mupdf-protocol'
import { normalizePdfRect } from '../pdf/pdf-coordinates'
import { fontDescriptor } from '../pdf/pdf-viewer-utils'
import { DEFAULT_OFFICE_FONT_FAMILY, type SystemFontFace } from '../utils/system-fonts'

type PdfAdapterAnnotation = PdfTextAnnotationRecord | Omit<PdfImageAnnotationRecord, 'previewPng'>

interface UsePdfBridgeAdapterOptions {
  filePath: string
  pages: PdfPageInfo[]
  canAnnotate: boolean
  clientRef: MutableRefObject<MuPdfWorkerClient | null>
  pagesRef: MutableRefObject<PdfPageInfo[]>
  currentPageRef: MutableRefObject<number>
  annotationsRef: MutableRefObject<PdfAdapterAnnotation[]>
  editEpochRef: MutableRefObject<number>
  queuedEditsRef: MutableRefObject<number>
  mutationQueueRef: MutableRefObject<Promise<void>>
  bodyEditedPagesRef: MutableRefObject<Set<number>>
  forcedRerenderRef: MutableRefObject<Set<number>>
  textLayersRef: MutableRefObject<Map<number, PdfTextLayer>>
  setTextLayerVersion: Dispatch<SetStateAction<number>>
  setRenderDispatchTick: Dispatch<SetStateAction<number>>
  applyMutationResult: (result: PdfMutationResult) => void
  eligibleFontFaces: SystemFontFace[]
  selectFontFace: (family: string, bold: boolean, italic: boolean) => SystemFontFace
  upsertText: (client: MuPdfWorkerClient, record: PdfTextAnnotationRecord) => Promise<PdfMutationResult>
  withWorkerTextFonts: <T>(
    owner: object,
    record: PdfTextAnnotationRecord,
    apply: (primaryBytes?: ArrayBuffer, auxFonts?: PdfAuxFontPayload[]) => Promise<T>,
  ) => Promise<T>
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
  if (!search) return { next: source, count: 0 }
  if (source.includes(search)) {
    if (all) {
      const parts = source.split(search)
      return { next: parts.join(replace), count: parts.length - 1 }
    }
    const idx = source.indexOf(search)
    return { next: `${source.slice(0, idx)}${replace}${source.slice(idx + search.length)}`, count: 1 }
  }
  const { norm: normSource, rawStarts, rawEnds } = buildFuzzyIndex(source)
  const { norm: normSearch } = buildFuzzyIndex(search)
  if (!normSearch) return { next: source, count: 0 }
  const ranges: Array<{ start: number; end: number }> = []
  let cursor = 0
  while (cursor <= normSource.length - normSearch.length) {
    const found = normSource.indexOf(normSearch, cursor)
    if (found < 0) break
    const endIdx = found + normSearch.length - 1
    ranges.push({ start: rawStarts[found], end: rawEnds[endIdx] })
    if (!all) break
    cursor = found + normSearch.length
  }
  if (ranges.length === 0) return { next: source, count: 0 }
  let out = ''
  let prevRaw = 0
  for (const range of ranges) {
    out += source.slice(prevRaw, range.start)
    out += replace
    prevRaw = range.end
  }
  out += source.slice(prevRaw)
  return { next: out, count: ranges.length }
}

export function usePdfBridgeAdapter(options: UsePdfBridgeAdapterOptions): void {
  const latestRef = useRef(options)
  latestRef.current = options
  const cachedExtractRef = useRef<{ client: MuPdfWorkerClient; epoch: number; text: string } | null>(null)

  useEffect(() => {
    if (options.pages.length === 0) return
    const currentPath = options.filePath

    const refreshPage = (client: MuPdfWorkerClient, pageIndex: number) => {
      const { bodyEditedPagesRef, forcedRerenderRef, textLayersRef, clientRef, setTextLayerVersion, setRenderDispatchTick } = latestRef.current
      bodyEditedPagesRef.current.add(pageIndex)
      forcedRerenderRef.current.add(pageIndex)
      textLayersRef.current.delete(pageIndex)
      client.invalidateTextLayer(pageIndex)
      setRenderDispatchTick((value) => value + 1)
      void client.loadTextLayer(pageIndex, 'high')
        .then((layer) => {
          if (clientRef.current === client) {
            textLayersRef.current.set(pageIndex, layer)
            setTextLayerVersion((value) => value + 1)
          }
        })
        .catch(() => { /* best effort refresh */ })
    }

    const enqueueAgentMutation = (
      ctx: UsePdfBridgeAdapterOptions,
      client: MuPdfWorkerClient,
      work: () => Promise<DocumentEditResult>,
    ): Promise<DocumentEditResult> => {
      let resolveOuter!: (value: DocumentEditResult) => void
      let rejectOuter!: (reason: unknown) => void
      const resultPromise = new Promise<DocumentEditResult>((resolve, reject) => {
        resolveOuter = resolve
        rejectOuter = reject
      })
      ctx.queuedEditsRef.current += 1
      const run = async () => {
        try {
          if (ctx.clientRef.current !== client) {
            resolveOuter({ success: false, changed: false, error: 'PDF changed before edit could run' })
            return
          }
          resolveOuter(await work())
        } catch (cause) {
          rejectOuter(cause)
        } finally {
          if (ctx.clientRef.current === client) ctx.queuedEditsRef.current -= 1
        }
      }
      // Chain back onto mutationQueueRef so concurrent UI edits and Ctrl+S save
      // serialize strictly behind in-flight agent PDF edits.
      const next = ctx.mutationQueueRef.current.then(run, run)
      ctx.mutationQueueRef.current = next.catch(() => undefined)
      return resultPromise
    }

    const adapter: PdfDocumentBridgeAdapter = {
      async readDocument(readOptions?: PdfExtractTextOptions): Promise<string> {
        const { clientRef, editEpochRef } = latestRef.current
        const client = clientRef.current
        if (!client) return ''
        const isDefaultFullRead = !readOptions?.startPage && !readOptions?.endPage && !readOptions?.search
        const cached = cachedExtractRef.current
        if (isDefaultFullRead && cached && cached.client === client && cached.epoch === editEpochRef.current) {
          return cached.text
        }
        const text = await client.extractText(readOptions)
        if (isDefaultFullRead && clientRef.current === client) {
          cachedExtractRef.current = { client, epoch: editEpochRef.current, text }
        }
        return text
      },

      replaceText(search: string, replace: string, all = false): Promise<DocumentEditResult> {
        const ctx = latestRef.current
        const client = ctx.clientRef.current
        if (!client) return Promise.resolve({ success: false, changed: false, error: 'PDF editor not ready' })
        if (!ctx.canAnnotate) return Promise.resolve({ success: false, changed: false, error: 'This PDF is read-only and does not permit edits.' })
        if (!search) return Promise.resolve({ success: false, changed: false, error: 'Empty search string' })

        return enqueueAgentMutation(ctx, client, async () => {
          let totalReplaced = 0
          const updatedPages = new Set<number>()

          // 1. Check active WAE text annotations (including previously edited body blocks).
          const textAnnots = ctx.annotationsRef.current.filter(
            (record): record is PdfTextAnnotationRecord => record.type === 'text',
          )
          for (const annot of textAnnots) {
            const { next, count } = replacePdfBridgeText(annot.text, search, replace, all)
            if (count <= 0) continue
            const updated: PdfTextAnnotationRecord = { ...annot, text: next, lineSpans: undefined }
            ctx.editEpochRef.current += 1
            const result = await ctx.upsertText(client, updated)
            if (ctx.clientRef.current !== client) return { success: false, changed: false, error: 'PDF changed during edit' }
            ctx.applyMutationResult(result)
            totalReplaced += count
            updatedPages.add(annot.pageIndex + 1)
            if (!all) break
          }

          // 2. Scan original body paragraphs across pages via loadTextLayer.
          if (all || totalReplaced === 0) {
            const pageCount = ctx.pagesRef.current.length
            for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
              const layer = await client.loadTextLayer(pageIndex, 'high')
              if (ctx.clientRef.current !== client) return { success: false, changed: false, error: 'PDF changed during edit' }
              for (const paragraph of layer.paragraphs) {
                const { next, count } = replacePdfBridgeText(paragraph.text, search, replace, all)
                if (count <= 0) continue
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
                const record: PdfTextAnnotationRecord = {
                  id: crypto.randomUUID(),
                  type: 'text',
                  pageIndex,
                  rect: canonicalRect,
                  text: next,
                  font: fontDescriptor(face),
                  fontSize,
                  baseline: paragraph.baseline,
                  lineHeight: paragraph.lineHeight,
                  firstLineIndent: paragraph.firstLineIndent,
                  paragraph: paragraph.lines.length > 1,
                  align: paragraph.align ?? 'left',
                  fontMono: paragraph.fontMono,
                  underline: false,
                  color: paragraph.color ?? '#000000',
                }
                ctx.editEpochRef.current += 1
                const result = await ctx.withWorkerTextFonts(client, record, (fontData, auxFonts) => (
                  client.replaceBodyText(pageIndex, canonicalRect, record, fontData, redactionRects, auxFonts)
                ))
                if (ctx.clientRef.current !== client) return { success: false, changed: false, error: 'PDF changed during edit' }
                ctx.applyMutationResult(result)
                refreshPage(client, pageIndex)
                totalReplaced += count
                updatedPages.add(pageIndex + 1)
                if (!all) break
              }
              if (!all && totalReplaced > 0) break
            }
          }

          if (totalReplaced === 0) {
            return { success: false, changed: false, replaced: 0, error: 'MATCH_NOT_FOUND' }
          }
          cachedExtractRef.current = null
          return {
            success: true,
            changed: true,
            replaced: totalReplaced,
            updatedPages: [...updatedPages].sort((a, b) => a - b),
          }
        })
      },

      insertText(text: string, position: 'cursor' | 'start' | 'end' = 'cursor'): Promise<DocumentEditResult> {
        const ctx = latestRef.current
        const client = ctx.clientRef.current
        if (!client) return Promise.resolve({ success: false, changed: false, error: 'PDF editor not ready' })
        if (!ctx.canAnnotate) return Promise.resolve({ success: false, changed: false, error: 'This PDF is read-only and does not permit edits.' })
        const trimmed = text.trim()
        if (!trimmed) return Promise.resolve({ success: false, changed: false, error: 'Empty text' })

        return enqueueAgentMutation(ctx, client, async () => {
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
          const y = position === 'end' ? Math.max(0.06, 0.92 - height) : 0.08
          const record: PdfTextAnnotationRecord = {
            id: crypto.randomUUID(),
            type: 'text',
            pageIndex,
            rect: normalizePdfRect({ x: 0.08, y, width, height }),
            text: trimmed,
            font: fontDescriptor(face),
            fontSize,
            underline: false,
            color: '#000000',
          }
          ctx.editEpochRef.current += 1
          const result = await ctx.upsertText(client, record)
          if (ctx.clientRef.current !== client) return { success: false, changed: false, error: 'PDF changed during edit' }
          ctx.applyMutationResult(result)
          cachedExtractRef.current = null
          return { success: true, changed: true, page: pageIndex + 1 }
        })
      },
    }

    documentBridge.setPdfAdapter(adapter, currentPath)

    return () => {
      cachedExtractRef.current = null
      documentBridge.setPdfAdapter(null, currentPath)
    }
  }, [options.canAnnotate, options.filePath, options.pages.length])
}
