import type {
  PdfAnnotationRecord,
  PdfAuxFontPayload,
  PdfBatchReplaceStep,
  PdfExtractTextOptions,
  PdfImageAnnotationRecord,
  PdfJournalState,
  PdfMarkupAnnotationRecord,
  PdfMutationResult,
  PdfNoteAnnotationRecord,
  PdfOpenResult,
  PdfOutlineItem,
  PdfPageLink,
  PdfRenderFormat,
  PdfRenderResult,
  PdfRenderScope,
  PdfReviewAnnotationPatch,
  PdfRotation,
  PdfSaveResult,
  PdfSearchMatch,
  PdfSearchTextOptions,
  PdfSearchTextResult,
  PdfStampPreviewResult,
  PdfTextAnnotationRecord,
  PdfTextLayer,
  PdfWorkerRequest,
} from './mupdf-protocol'
import { registerCacheEvictionParticipant } from '../../lib/cache-lifecycle'
import { PDF_WARM_WORKER_BUDGETS, resolveCacheBudget } from '../../lib/memory-tier'
import { isPdfMutationResult, isPdfWorkerResponse, resolvePdfRenderScope, validPdfResult } from './mupdf-protocol'
import { DEFAULT_PDF_SEARCH_MAX_HITS, MAX_PDF_SEARCH_MAX_HITS } from './pdf-search'
import { DEFAULT_EPHEMERAL_SAVE_THRESHOLD_BYTES } from './worker/wae-limits'

interface PendingRequest {
  type: PdfWorkerRequest['type']
  mutation: boolean
  documentId: string
  pageIndex?: number
  annotationId?: string
  epoch?: number
  includeWaeAnnotations?: boolean
  scope?: PdfRenderScope
  promise?: Promise<unknown>
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
}

/** A mutation whose response arrived after its watchdog timeout. */
export interface LateMutation {
  requestId: string
  type: PdfWorkerRequest['type']
  result: PdfMutationResult
}

// 每请求超时看门狗：worker 串行队列一旦在畸形 PDF 上卡住，UI 不应无限 loading。
// 取宽裕值，只兜“worker 无响应”，不误杀大文档渲染。
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000
const WARM_WORKER_IDLE_TTL_MS = 60_000
export const EXTRACT_TEXT_CHUNK_PAGES = 10
export const SEARCH_TEXT_CHUNK_PAGES = 10

function parseExtractTextChunk(
  chunk: string,
  searchQuery: string,
): { body: string; matchCount: number; flagSuffix: string } {
  let header: string
  let body: string
  if (searchQuery) {
    const searchPrefix = `[PDF Search "${searchQuery}": `
    const sep = chunk.indexOf(']\n\n', searchPrefix.length)
    if (sep >= 0) {
      header = chunk.slice(0, sep + 1)
      body = chunk.slice(sep + 3)
    } else {
      header = chunk
      body = ''
    }
    const afterPrefix = header.slice(searchPrefix.length)
    const countMatch = /^(\d+)\s+matching page\(s\)/.exec(afterPrefix)
    const flagMatch = /( \| [^\]]+)?\]$/.exec(afterPrefix)
    return {
      body,
      matchCount: countMatch ? Number(countMatch[1]) : 0,
      flagSuffix: flagMatch?.[1] ?? '',
    }
  }
  const sep = chunk.indexOf('\n\n')
  if (sep >= 0) {
    header = chunk.slice(0, sep)
    body = chunk.slice(sep + 2)
  } else {
    header = chunk
    body = ''
  }
  const flagMatch = /( \| [^\]]+)?\]$/.exec(header)
  return {
    body,
    matchCount: 0,
    flagSuffix: flagMatch?.[1] ?? '',
  }
}

function stitchExtractTextChunks(
  chunks: readonly string[],
  startPage: number,
  endPage: number,
  totalPages: number,
  searchQuery: string,
): string {
  let totalMatches = 0
  let flagSuffix = ''
  const bodies: string[] = []
  for (let i = 0; i < chunks.length; i += 1) {
    const parsed = parseExtractTextChunk(chunks[i], searchQuery)
    if (i === 0) flagSuffix = parsed.flagSuffix
    totalMatches += parsed.matchCount
    if (parsed.body.length > 0) bodies.push(parsed.body)
  }
  if (totalPages <= 0) {
    return '[PDF Document: 0 pages]'
  }
  if (startPage > endPage) {
    if (searchQuery) {
      return `[PDF Search "${searchQuery}": 0 matching page(s) in 0 pages of ${totalPages}${flagSuffix}]`
    }
    return `[PDF Document: 0 pages of ${totalPages}${flagSuffix}]`
  }
  if (searchQuery) {
    const header = `[PDF Search "${searchQuery}": ${totalMatches} matching page(s) in pages ${startPage}-${endPage} of ${totalPages}${flagSuffix}]`
    return bodies.length > 0 ? `${header}\n\n${bodies.join('\n\n')}` : header
  }
  const rangeLabel = startPage === 1 && endPage === totalPages
    ? `${totalPages} page${totalPages === 1 ? '' : 's'}`
    : `pages ${startPage}-${endPage} of ${totalPages}`
  return `[PDF Document: ${rangeLabel}${flagSuffix}]\n\n${bodies.join('\n\n')}`
}

export interface WarmWorkerLimits {
  maxWasmBytes: number
  maxCumulativeDocumentBytes: number
  maxCumulativePages: number
  maxRecycles: number
}

export interface WorkerMemoryStats {
  wasmMemoryBytes: number
  lastSaveWasmMemoryBytes: number
  cumulativeDocumentBytes: number
  cumulativePageCount: number
  recycleCount: number
  shrinkStoreCalls: number
  cachedCustomFonts: number
  cachedCustomFontBytes: number
  journalSteps: number
}

const DEFAULT_WARM_WORKER_LIMITS: WarmWorkerLimits = {
  maxWasmBytes: PDF_WARM_WORKER_BUDGETS.high.maxBytes,
  maxCumulativeDocumentBytes: 32 * 1024 * 1024,
  maxCumulativePages: 100,
  maxRecycles: PDF_WARM_WORKER_BUDGETS.high.maxEntries,
}

export function resolveDefaultWarmWorkerLimits(deviceMemoryGb?: number | null): WarmWorkerLimits {
  const budget = resolveCacheBudget(PDF_WARM_WORKER_BUDGETS, deviceMemoryGb)
  return {
    ...DEFAULT_WARM_WORKER_LIMITS,
    maxWasmBytes: budget.maxBytes,
    maxRecycles: budget.maxEntries,
  }
}

let warmWorkerLimits: WarmWorkerLimits = resolveDefaultWarmWorkerLimits()
let ephemeralSaveThresholdBytes = DEFAULT_EPHEMERAL_SAVE_THRESHOLD_BYTES

const workerStatsMap = new WeakMap<Worker, WorkerMemoryStats>()

function getOrCreateWorkerStats(worker: Worker): WorkerMemoryStats {
  let stats = workerStatsMap.get(worker)
  if (!stats) {
    stats = {
      wasmMemoryBytes: 0,
      lastSaveWasmMemoryBytes: 0,
      cumulativeDocumentBytes: 0,
      cumulativePageCount: 0,
      recycleCount: 0,
      shrinkStoreCalls: 0,
      cachedCustomFonts: 0,
      cachedCustomFontBytes: 0,
      journalSteps: 0,
    }
    workerStatsMap.set(worker, stats)
  }
  return stats
}

function exceedsWarmWorkerCap(stats: WorkerMemoryStats): boolean {
  return (stats.wasmMemoryBytes > 0 && stats.wasmMemoryBytes > warmWorkerLimits.maxWasmBytes)
    || (stats.lastSaveWasmMemoryBytes > 0 && stats.lastSaveWasmMemoryBytes > warmWorkerLimits.maxWasmBytes)
    || stats.cumulativeDocumentBytes > warmWorkerLimits.maxCumulativeDocumentBytes
    || stats.cumulativePageCount > warmWorkerLimits.maxCumulativePages
    || stats.recycleCount >= warmWorkerLimits.maxRecycles
}

interface WarmWorkerEntry {
  worker: Worker
  idleTimer: ReturnType<typeof setTimeout>
  parkedAt: number
  onMessage: (event: MessageEvent<unknown>) => void
  onError: () => void
}

// Single-slot warm MuPDF worker recycler: eliminates 300–900ms cold WASM
// re-instantiation across PDF tab switches, reopens, and post-save reloads.
// Only strictly healthy, non-degraded workers with zero unsettled edits are
// ever recycled; crashed/timed-out workers always terminate immediately.
let warmWorker: WarmWorkerEntry | null = null

function createMuPdfWorker(name: string): Worker {
  return new Worker(new URL('./mupdf.worker.ts', import.meta.url), {
    type: 'module',
    name,
  })
}

function clearWarmWorker(terminate: boolean): Worker | null {
  const entry = warmWorker
  if (!entry) return null
  warmWorker = null
  clearTimeout(entry.idleTimer)
  entry.worker.removeEventListener('message', entry.onMessage)
  entry.worker.removeEventListener('error', entry.onError)
  entry.worker.removeEventListener('messageerror', entry.onError)
  if (terminate) {
    entry.worker.terminate()
    return null
  }
  return entry.worker
}

function parkWarmWorker(worker: Worker): void {
  if (warmWorker) {
    worker.terminate()
    return
  }
  const onMessage = (event: MessageEvent<unknown>) => {
    if (isPdfWorkerResponse(event.data) && event.data.ok) {
      MuPdfWorkerClient.releaseUnusedRenderResult(event.data.result)
    }
  }
  const onError = () => {
    if (warmWorker?.worker === worker) clearWarmWorker(true)
  }
  worker.addEventListener('message', onMessage)
  worker.addEventListener('error', onError)
  worker.addEventListener('messageerror', onError)
  const idleTimer = setTimeout(() => {
    if (warmWorker?.worker === worker) clearWarmWorker(true)
  }, WARM_WORKER_IDLE_TTL_MS)
  ;(idleTimer as { unref?: () => void }).unref?.()
  warmWorker = { worker, idleTimer, parkedAt: Date.now(), onMessage, onError }
}

function evictIdleWarmWorker(maxAgeMs: number, now: number = Date.now()): number {
  if (!warmWorker) {
    return 0
  }
  const safeMaxAgeMs = Number.isFinite(maxAgeMs) ? Math.max(0, maxAgeMs) : 0
  if (now - warmWorker.parkedAt >= safeMaxAgeMs) {
    clearWarmWorker(true)
    return 1
  }
  return 0
}

type PdfWorkerRequestInput = PdfWorkerRequest extends infer Request
  ? Request extends PdfWorkerRequest
    ? Omit<Request, 'requestId' | 'documentId'>
    : never
  : never

export class MuPdfClientError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

export class MuPdfWorkerClient {
  private readonly worker: Worker
  private readonly workerStats: WorkerMemoryStats
  private readonly pooled: boolean
  private opened = false
  private documentPageCount: number | null = null

  get pageCount(): number | null {
    return this.documentPageCount
  }

  private documentEpoch = 0
  private documentEncrypted = false
  /** Retained strictly in client RAM for ephemeral save worker auth; cleared on open/dispose. */
  private documentSecret: string | undefined = undefined
  private latestSearchEpoch = Number.NEGATIVE_INFINITY
  private unqualifiedSearchCancelGen = 0
  private activeSearchSeq = 0
  private readonly pending = new Map<string, PendingRequest>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  // 文字层不可变且按页复用；记忆化 Promise 让 StrictMode 双挂载/多调用方共享同一请求，
  // 避免「响应被某一任调用方丢弃后不再重试」的竞态
  private readonly textLayerCache = new Map<number, Promise<PdfTextLayer>>()
  private outlineCache: Promise<PdfOutlineItem[]> | null = null
  private readonly pageLinksCache = new Map<number, Promise<PdfPageLink[]>>()
  private disposed = false
  // Crash gate: once the worker errors it cannot service further requests, so any
  // later postMessage would hang forever. Fail closed instead of pending.
  private workerFailed = false
  // wps_09 B-5: a request timeout means the worker's serial queue is not
  // processing (typically wedged on a malformed PDF). Without this gate every
  // following request would post into the same wedged queue and each wait its
  // own 120s. Once degraded, further requests fail-fast; the viewer recreates
  // the client and reopens the document instead.
  private degraded = false
  private fatal = false
  // Mutations that timed out but may still complete in the worker; their late
  // responses are delivered to these listeners for reconciliation (wps_04 F6).
  private readonly lateRequests = new Map<string, Pick<PendingRequest, 'documentId' | 'mutation' | 'type'>>()
  private recoverableTimeout = false
  private uncertainEdits = false
  private readonly recoveredListeners = new Set<() => void>()
  private static readonly MAX_TEXT_LAYER_PAGES = 24
  private static readonly MAX_PAGE_LINKS_PAGES = 32
  private readonly lateMutationListeners = new Set<(event: LateMutation) => void>()
  private readonly degradedListeners = new Set<(fatal: boolean) => void>()
  private readonly activeEphemeralJobs = new Set<() => void>()

  constructor(readonly documentId: string, options?: { worker?: Worker; pooled?: boolean }) {
    this.pooled = options?.pooled === true
    this.worker = options?.worker ?? createMuPdfWorker(`wae-pdf-${documentId}`)
    this.workerStats = getOrCreateWorkerStats(this.worker)
    this.worker.addEventListener('message', this.handleMessage)
    this.worker.addEventListener('error', this.handleWorkerError)
    this.worker.addEventListener('messageerror', this.handleMessageError)
  }

  /** Acquire a client backed by the warm standby MuPDF worker when available. */
  static acquire(documentId: string): MuPdfWorkerClient {
    const reused = clearWarmWorker(false)
    return new MuPdfWorkerClient(documentId, { worker: reused ?? undefined, pooled: true })
  }

  /** Pre-instantiate MuPDF WASM into the 1-slot warm standby worker during idle time. */
  static warmup(): void {
    if (warmWorker || typeof Worker === 'undefined') return
    const worker = createMuPdfWorker('wae-pdf-warm')
    parkWarmWorker(worker)
    try {
      worker.postMessage({
        type: 'warmup',
        requestId: crypto.randomUUID(),
        documentId: 'warmup',
      } satisfies PdfWorkerRequest)
    } catch {
      clearWarmWorker(true)
    }
  }

  /** Terminate any parked warm worker (used by tests and shutdown hooks). */
  static clearWarmPool(): void {
    clearWarmWorker(true)
  }

  static get hasWarmWorker(): boolean {
    return warmWorker !== null
  }

  static get warmPoolLimits(): Readonly<WarmWorkerLimits> {
    return { ...warmWorkerLimits }
  }

  static configureWarmPoolLimits(overrides: Partial<WarmWorkerLimits> | null): void {
    const defaults = resolveDefaultWarmWorkerLimits()
    if (overrides) {
      warmWorkerLimits = { ...defaults, ...overrides }
    } else {
      warmWorkerLimits = defaults
    }
  }

  static get ephemeralSaveThresholdBytes(): number {
    return ephemeralSaveThresholdBytes
  }

  static configureEphemeralSaveThreshold(bytes: number | null): void {
    if (bytes === null) {
      ephemeralSaveThresholdBytes = DEFAULT_EPHEMERAL_SAVE_THRESHOLD_BYTES
      return
    }
    ephemeralSaveThresholdBytes = Number.isFinite(bytes)
      ? Math.max(0, bytes)
      : Number.POSITIVE_INFINITY
  }

  get memoryStats(): Readonly<WorkerMemoryStats> {
    return { ...this.workerStats }
  }

  get exceedsWarmCap(): boolean {
    return exceedsWarmWorkerCap(this.workerStats)
  }

  /** @internal */
  static releaseUnusedRenderResult(result: unknown): void {
    if (!result || typeof result !== 'object') return
    const bitmap = (result as { bitmap?: unknown }).bitmap
    if (bitmap && typeof (bitmap as ImageBitmap).close === 'function') {
      try {
        ;(bitmap as ImageBitmap).close()
      } catch {
        // Ignore already-closed ImageBitmap instances.
      }
    }
  }

  private readonly handleMessage = (event: MessageEvent<unknown>) => {
    const response = event.data
    if (!isPdfWorkerResponse(response)) {
      this.handleMessageError()
      return
    }
    if (response.documentId !== this.documentId) {
      if (response.ok) MuPdfWorkerClient.releaseUnusedRenderResult(response.result)
      return
    }
    const pending = this.pending.get(response.requestId)
    const late = this.lateRequests.get(response.requestId)
    if (!pending && !late) {
      if (response.ok) MuPdfWorkerClient.releaseUnusedRenderResult(response.result)
      return
    }
    const type = pending?.type ?? late?.type
    if (response.ok && (!type || !validPdfResult(type, response.result))) {
      MuPdfWorkerClient.releaseUnusedRenderResult(response.result)
      this.handleMessageError()
      return
    }
    if (response.telemetry) {
      const {
        wasmMemoryBytes,
        shrinkStoreCalls,
        cachedCustomFonts,
        cachedCustomFontBytes,
        journalSteps,
      } = response.telemetry
      if (typeof wasmMemoryBytes === 'number' && Number.isFinite(wasmMemoryBytes) && wasmMemoryBytes > 0) {
        this.workerStats.wasmMemoryBytes = Math.max(this.workerStats.wasmMemoryBytes, wasmMemoryBytes)
        if (type === 'save') {
          this.workerStats.lastSaveWasmMemoryBytes = wasmMemoryBytes
        }
      }
      if (typeof shrinkStoreCalls === 'number' && Number.isFinite(shrinkStoreCalls) && shrinkStoreCalls >= 0) {
        this.workerStats.shrinkStoreCalls = Math.max(this.workerStats.shrinkStoreCalls, shrinkStoreCalls)
      }
      if (typeof cachedCustomFonts === 'number' && Number.isFinite(cachedCustomFonts) && cachedCustomFonts >= 0) {
        this.workerStats.cachedCustomFonts = cachedCustomFonts
      }
      if (typeof cachedCustomFontBytes === 'number' && Number.isFinite(cachedCustomFontBytes) && cachedCustomFontBytes >= 0) {
        this.workerStats.cachedCustomFontBytes = cachedCustomFontBytes
      }
      if (typeof journalSteps === 'number' && Number.isFinite(journalSteps) && journalSteps >= 0) {
        this.workerStats.journalSteps = journalSteps
      }
    }
    if (response.ok && type === 'open') {
      const open = response.result as PdfOpenResult
      const pages = open.pages
      this.documentEncrypted = open.encrypted
      this.workerStats.cumulativePageCount += pages.length
      if (!open.needsPassword) {
        this.documentPageCount = pages.length
      }
    } else if (response.ok && type === 'authenticate') {
      const auth = response.result as { authenticated: boolean; document?: PdfOpenResult }
      if (auth.authenticated && auth.document) {
        this.documentEncrypted = auth.document.encrypted
        this.workerStats.cumulativePageCount += auth.document.pages.length
        this.documentPageCount = auth.document.pages.length
      }
    } else if (response.ok && isPdfMutationResult(response.result) && response.result.pages) {
      if (type === 'mergePdf') {
        const addedPages = this.documentPageCount !== null
          ? Math.max(0, response.result.pages.length - this.documentPageCount)
          : response.result.pages.length
        this.workerStats.cumulativePageCount += addedPages
      }
      this.documentPageCount = response.result.pages.length
    }
    if (late) {
      this.lateRequests.delete(response.requestId)
      const recovered = this.recoverableTimeout && this.lateRequests.size === 0
      if (recovered) {
        this.degraded = false
        this.recoverableTimeout = false
      }
      if (recovered || (late.mutation && response.ok)) {
        this.textLayerCache.clear()
      }
      if (late.mutation && response.ok && isPdfMutationResult(response.result)) {
        for (const listener of this.lateMutationListeners) {
          listener({ requestId: response.requestId, type: late.type, result: response.result })
        }
      } else if (response.ok) {
        MuPdfWorkerClient.releaseUnusedRenderResult(response.result)
      }
      if (recovered) for (const listener of this.recoveredListeners) listener()
      return
    }
    if (!pending) return
    this.pending.delete(response.requestId)
    this.clearTimer(response.requestId)
    if (response.ok) pending.resolve(response.result)
    else pending.reject(new MuPdfClientError(response.error.code, response.error.message))
  }

  /** Subscribe to mutation results that arrive after their request timed out. */
  onLateMutation(listener: (event: LateMutation) => void): () => void {
    this.lateMutationListeners.add(listener)
    return () => this.lateMutationListeners.delete(listener)
  }

  /** Subscribe to the worker becoming wedged or crashing so the viewer can reopen. */
  onDegraded(listener: (fatal: boolean) => void): () => void {
    this.degradedListeners.add(listener)
    return () => this.degradedListeners.delete(listener)
  }

  private readonly handleWorkerError = (event: ErrorEvent) => {
    this.workerFailed = true
    this.uncertainEdits ||= this.hasUnsettledEdits
    this.recoverableTimeout = false
    const alreadyFatal = this.fatal
    this.fatal = true
    this.degraded = true
    const error = new MuPdfClientError(
      'pdf-worker-crashed',
      event.message || 'The PDF worker stopped unexpectedly',
    )
    this.rejectAllPending(error)
    if (!alreadyFatal) {
      for (const listener of this.degradedListeners) listener(true)
    }
  }

  private readonly handleMessageError = () => {
    this.uncertainEdits ||= this.hasUnsettledEdits
    this.recoverableTimeout = false
    const escalatedToFatal = this.degraded && !this.fatal
    this.fatal = true
    this.lateRequests.clear()
    this.markDegraded(new MuPdfClientError(
      'message-error',
      'A PDF worker message could not be deserialized',
    ))
    if (escalatedToFatal) {
      for (const listener of this.degradedListeners) listener(true)
    }
  }

  get hasUnsettledEdits(): boolean {
    return this.uncertainEdits || [...this.pending.values(), ...this.lateRequests.values()].some((item) => item.mutation)
  }

  onRecovered(listener: () => void): () => void {
    this.recoveredListeners.add(listener)
    return () => this.recoveredListeners.delete(listener)
  }

  /** Whether the worker is wedged or crashed and cannot accept new requests. */
  get isDegraded(): boolean {
    return this.degraded || this.workerFailed
  }

  /** Whether the worker failure is unrecoverable (crashed or protocol-corrupted). */
  get isFatal(): boolean {
    return this.fatal || this.workerFailed
  }

  private markDegraded(
    error: MuPdfClientError = new MuPdfClientError(
      'worker-degraded',
      'The PDF worker stopped responding; please reopen the document.',
    ),
  ): void {
    if (this.degraded) return
    this.degraded = true
    for (const [id, pending] of this.pending) {
      if (this.recoverableTimeout) this.lateRequests.set(id, { type: pending.type, documentId: pending.documentId, mutation: pending.mutation })
      pending.reject(error)
    }
    this.pending.clear()
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    for (const listener of this.degradedListeners) listener(this.fatal)
  }

  private clearTimer(requestId: string): void {
    const timer = this.timers.get(requestId)
    if (timer) {
      clearTimeout(timer)
      this.timers.delete(requestId)
    }
  }

  private rejectAllPending(error: MuPdfClientError): void {
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    // A dead/crashed worker can no longer deliver these late responses.
    this.lateRequests.clear()
    this.recoverableTimeout = false
  }

  private request<TResult>(
    request: PdfWorkerRequestInput,
    transfer: Transferable[] = [],
    mutation = false,
    signal?: AbortSignal,
  ): Promise<TResult> {
    if (signal?.aborted) {
      return Promise.reject(new MuPdfClientError('extract-text-aborted', 'Text extraction was aborted'))
    }
    if (this.disposed) {
      return Promise.reject(new MuPdfClientError('pdf-worker-closed', 'The PDF worker is closed'))
    }
    if (this.workerFailed) {
      return Promise.reject(new MuPdfClientError('pdf-worker-crashed', 'The PDF worker stopped unexpectedly'))
    }
    if (this.degraded) {
      return Promise.reject(new MuPdfClientError(
        'worker-degraded',
        'The PDF worker stopped responding; please reopen the document',
      ))
    }
    const requestId = crypto.randomUUID()
    const payload = { ...request, requestId, documentId: this.documentId } as PdfWorkerRequest
    const pageIndex = 'pageIndex' in request && typeof request.pageIndex === 'number'
      ? request.pageIndex
      : undefined
    const annotationId = 'annotationId' in request && typeof request.annotationId === 'string'
      ? request.annotationId
      : undefined
    const epoch = 'epoch' in request && typeof request.epoch === 'number'
      ? request.epoch
      : undefined
    const includeWaeAnnotations = 'includeWaeAnnotations' in request && request.includeWaeAnnotations === true
    const scope = 'scope' in request ? request.scope : undefined
    let pendingEntry: PendingRequest | undefined
    const promise = new Promise<TResult>((resolve, reject) => {
      let onAbort: (() => void) | undefined
      const cleanupAbort = () => {
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort)
          onAbort = undefined
        }
      }
      const finishResolve = (value: unknown) => {
        cleanupAbort()
        resolve(value as TResult)
      }
      const finishReject = (reason: unknown) => {
        cleanupAbort()
        reject(reason)
      }
      pendingEntry = {
        type: request.type,
        mutation,
        documentId: this.documentId,
        pageIndex,
        annotationId,
        epoch,
        includeWaeAnnotations,
        scope,
        resolve: finishResolve,
        reject: finishReject,
      }
      this.pending.set(requestId, pendingEntry)
      const timer = setTimeout(() => {
        if (!this.pending.has(requestId)) return
        this.pending.delete(requestId)
        this.timers.delete(requestId)
        this.recoverableTimeout = true
        this.lateRequests.set(requestId, { documentId: this.documentId, type: request.type, mutation })
        this.markDegraded()
        const suffix = mutation
          ? ' The operation may still have been applied; the view reconciles automatically when the worker finishes it.'
          : ''
        finishReject(new MuPdfClientError(
          'request-timeout',
          `The PDF request timed out after ${DEFAULT_REQUEST_TIMEOUT_MS / 1000}s.${suffix}`,
        ))
      }, DEFAULT_REQUEST_TIMEOUT_MS)
      this.timers.set(requestId, timer)
      if (signal) {
        onAbort = () => {
          if (!this.pending.has(requestId)) return
          this.pending.delete(requestId)
          this.clearTimer(requestId)
          cleanupAbort()
          if (request.type === 'extractText' && !this.disposed && !this.workerFailed && !this.degraded) {
            try {
              this.worker.postMessage({
                type: 'cancelExtractText',
                requestId: crypto.randomUUID(),
                documentId: this.documentId,
                targetRequestId: requestId,
              } satisfies PdfWorkerRequest)
            } catch {
              // Ignore if the worker channel is already closing.
            }
          }
          finishReject(new MuPdfClientError('extract-text-aborted', 'Text extraction was aborted'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      try {
        this.worker.postMessage(payload, transfer)
      } catch (error) {
        this.pending.delete(requestId)
        this.clearTimer(requestId)
        finishReject(error)
      }
    })
    if (pendingEntry) pendingEntry.promise = promise
    return promise
  }

  open(data: ArrayBuffer): Promise<PdfOpenResult> {
    this.opened = true
    this.documentPageCount = null
    this.documentEncrypted = false
    this.documentSecret = undefined
    this.documentEpoch += 1
    this.latestSearchEpoch = Number.NEGATIVE_INFINITY
    this.activeSearchSeq += 1
    this.workerStats.cumulativeDocumentBytes += data.byteLength
    this.textLayerCache.clear()
    this.outlineCache = null
    this.pageLinksCache.clear()
    return this.request<PdfOpenResult>({ type: 'open', data }, [data])
  }

  async authenticate(password: string): Promise<{
    authenticated: boolean
    document?: PdfOpenResult
  }> {
    this.outlineCache = null
    this.pageLinksCache.clear()
    const startEpoch = this.documentEpoch
    const result = await this.request<{
      authenticated: boolean
      document?: PdfOpenResult
    }>({ type: 'authenticate', password })
    if (!this.disposed && this.documentEpoch === startEpoch) {
      if (result.authenticated && result.document?.encrypted) {
        this.documentEncrypted = true
        this.documentSecret = password
      } else if (result.authenticated) {
        this.documentEncrypted = false
        this.documentSecret = undefined
      }
    }
    return result
  }

  render(
    pageIndex: number,
    targetWidth: number,
    rotation: PdfRotation,
    options?: {
      priority?: 'high' | 'low'
      epoch?: number
      includeWaeAnnotations?: boolean
      format?: PdfRenderFormat
      scope?: PdfRenderScope
    },
  ): Promise<PdfRenderResult> {
    return this.request({
      type: 'render',
      pageIndex,
      targetWidth,
      rotation,
      priority: options?.priority,
      epoch: options?.epoch,
      includeWaeAnnotations: options?.includeWaeAnnotations,
      format: options?.format,
      scope: options?.scope,
    })
  }

  async extractText(options?: PdfExtractTextOptions): Promise<string> {
    const signal = options?.signal
    const plain = options?.plain === true
    if (signal?.aborted) {
      throw new MuPdfClientError('extract-text-aborted', 'Text extraction was aborted')
    }
    const startEpoch = this.documentEpoch
    const totalPages = this.documentPageCount
    if (totalPages === null || totalPages <= 0) {
      return this.request<string>(
        {
          type: 'extractText',
          startPage: options?.startPage,
          endPage: options?.endPage,
          search: options?.search,
          ...(plain ? { plain: true } : {}),
        },
        [],
        false,
        signal,
      )
    }
    const startPage = Math.min(
      Math.max(1, Number.isFinite(options?.startPage) ? Math.floor(options!.startPage!) : 1),
      totalPages,
    )
    const endPage = Math.min(
      Math.max(startPage, Number.isFinite(options?.endPage) ? Math.floor(options!.endPage!) : totalPages),
      totalPages,
    )
    if (endPage - startPage + 1 <= EXTRACT_TEXT_CHUNK_PAGES) {
      return this.request<string>(
        {
          type: 'extractText',
          startPage: options?.startPage,
          endPage: options?.endPage,
          search: options?.search,
          ...(plain ? { plain: true } : {}),
        },
        [],
        false,
        signal,
      )
    }
    const searchQuery = options?.search?.trim() ?? ''
    const chunks: string[] = []
    let effectiveEndPage = endPage
    for (let chunkStart = startPage; chunkStart <= effectiveEndPage; chunkStart += EXTRACT_TEXT_CHUNK_PAGES) {
      if (signal?.aborted) {
        throw new MuPdfClientError('extract-text-aborted', 'Text extraction was aborted')
      }
      if (this.disposed) {
        throw new MuPdfClientError('pdf-worker-closed', 'The PDF worker is closed')
      }
      if (this.documentEpoch !== startEpoch) {
        throw new MuPdfClientError('stale-document', 'The PDF request belongs to a closed document')
      }
      const currentTotalPages = this.documentPageCount
      if (currentTotalPages !== null) {
        effectiveEndPage = Math.min(effectiveEndPage, currentTotalPages)
      }
      if (chunkStart > effectiveEndPage) {
        break
      }
      const chunkEnd = Math.min(effectiveEndPage, chunkStart + EXTRACT_TEXT_CHUNK_PAGES - 1)
      const chunk = await this.request<string>(
        {
          type: 'extractText',
          startPage: chunkStart,
          endPage: chunkEnd,
          search: options?.search,
          ...(plain ? { plain: true } : {}),
        },
        [],
        false,
        signal,
      )
      if (signal?.aborted) {
        throw new MuPdfClientError('extract-text-aborted', 'Text extraction was aborted')
      }
      if (this.disposed) {
        throw new MuPdfClientError('pdf-worker-closed', 'The PDF worker is closed')
      }
      if (this.documentEpoch !== startEpoch) {
        throw new MuPdfClientError('stale-document', 'The PDF request belongs to a closed document')
      }
      chunks.push(chunk)
    }
    if (plain) {
      return chunks.filter((chunk) => chunk.length > 0).join('\n\n')
    }
    const finalTotalPages = this.documentPageCount !== null ? this.documentPageCount : totalPages
    const finalEndPage = Math.min(effectiveEndPage, finalTotalPages)
    return stitchExtractTextChunks(chunks, startPage, finalEndPage, finalTotalPages, searchQuery)
  }

  private isSearchCancelled(epoch: number | undefined, startCancelGen: number, mySeq: number): boolean {
    if (this.unqualifiedSearchCancelGen !== startCancelGen) return true
    if (epoch !== undefined) return epoch < this.latestSearchEpoch
    return mySeq !== this.activeSearchSeq
  }

  async searchText(query: string, options?: PdfSearchTextOptions): Promise<PdfSearchTextResult> {
    const epoch = options?.epoch
    const mySeq = ++this.activeSearchSeq
    if (epoch !== undefined && epoch > this.latestSearchEpoch) {
      this.latestSearchEpoch = epoch
    }
    const startCancelGen = this.unqualifiedSearchCancelGen
    const startDocumentEpoch = this.documentEpoch
    if (this.isSearchCancelled(epoch, startCancelGen, mySeq)) {
      throw new MuPdfClientError('search-cancelled', 'Superseded by a newer search request')
    }
    const totalPages = this.documentPageCount
    const trimmedQuery = query.trim()
    if (totalPages === null || totalPages <= 0 || !trimmedQuery) {
      const singleResult = await this.request<PdfSearchTextResult>({
        type: 'searchText',
        query,
        maxHits: options?.maxHits,
        epoch,
        startPage: options?.startPage,
        endPage: options?.endPage,
        skipSelectableTextProbe: options?.skipSelectableTextProbe,
      })
      if (this.isSearchCancelled(epoch, startCancelGen, mySeq)) {
        throw new MuPdfClientError('search-cancelled', 'Superseded by a newer search request')
      }
      return singleResult
    }
    const startPage = Math.min(
      Math.max(1, Number.isFinite(options?.startPage) ? Math.floor(options!.startPage!) : 1),
      totalPages,
    )
    const endPage = Math.min(
      Math.max(startPage, Number.isFinite(options?.endPage) ? Math.floor(options!.endPage!) : totalPages),
      totalPages,
    )
    if (endPage - startPage + 1 <= SEARCH_TEXT_CHUNK_PAGES) {
      const singleResult = await this.request<PdfSearchTextResult>({
        type: 'searchText',
        query,
        maxHits: options?.maxHits,
        epoch,
        startPage: options?.startPage,
        endPage: options?.endPage,
        skipSelectableTextProbe: options?.skipSelectableTextProbe,
      })
      if (this.isSearchCancelled(epoch, startCancelGen, mySeq)) {
        throw new MuPdfClientError('search-cancelled', 'Superseded by a newer search request')
      }
      return singleResult
    }
    return this.runChunkedSearchText(query, trimmedQuery, startPage, endPage, epoch, startCancelGen, startDocumentEpoch, mySeq, options)
  }

  private async runChunkedSearchText(
    query: string,
    trimmedQuery: string,
    startPage: number,
    endPage: number,
    epoch: number | undefined,
    startCancelGen: number,
    startDocumentEpoch: number,
    mySeq: number,
    options?: PdfSearchTextOptions,
  ): Promise<PdfSearchTextResult> {
    const maxHits = Math.max(
      1,
      Math.min(
        Number.isFinite(options?.maxHits) ? Math.floor(options!.maxHits!) : DEFAULT_PDF_SEARCH_MAX_HITS,
        MAX_PDF_SEARCH_MAX_HITS,
      ),
    )
    const matches: PdfSearchMatch[] = []
    let truncated = false
    let hasSelectableText = false
    let resolvedQuery = trimmedQuery

    for (let chunkStart = startPage; chunkStart <= endPage; chunkStart += SEARCH_TEXT_CHUNK_PAGES) {
      if (this.disposed) {
        throw new MuPdfClientError('pdf-worker-closed', 'The PDF worker is closed')
      }
      if (this.documentEpoch !== startDocumentEpoch) {
        throw new MuPdfClientError('stale-document', 'The PDF request belongs to a closed document')
      }
      if (this.isSearchCancelled(epoch, startCancelGen, mySeq)) {
        throw new MuPdfClientError('search-cancelled', 'Superseded by a newer search request')
      }
      if (this.documentPageCount !== null && chunkStart > this.documentPageCount) {
        break
      }
      const effectiveEnd = this.documentPageCount !== null ? Math.min(endPage, this.documentPageCount) : endPage
      const chunkEnd = Math.min(effectiveEnd, chunkStart + SEARCH_TEXT_CHUNK_PAGES - 1)
      const remainingHits = maxHits - matches.length
      const probeOnlyForTruncation = remainingHits <= 0
      const chunkResult = await this.request<PdfSearchTextResult>({
        type: 'searchText',
        query,
        maxHits: probeOnlyForTruncation ? 1 : remainingHits,
        epoch,
        startPage: chunkStart,
        endPage: chunkEnd,
        skipSelectableTextProbe: options?.skipSelectableTextProbe === true || hasSelectableText || probeOnlyForTruncation,
      })
      if (this.disposed) {
        throw new MuPdfClientError('pdf-worker-closed', 'The PDF worker is closed')
      }
      if (this.documentEpoch !== startDocumentEpoch) {
        throw new MuPdfClientError('stale-document', 'The PDF request belongs to a closed document')
      }
      if (this.isSearchCancelled(epoch, startCancelGen, mySeq)) {
        throw new MuPdfClientError('search-cancelled', 'Superseded by a newer search request')
      }
      resolvedQuery = chunkResult.query
      if (chunkResult.hasSelectableText) hasSelectableText = true
      if (chunkResult.selectableTextKnownFalse) {
        break
      }
      if (probeOnlyForTruncation) {
        if (chunkResult.matches.length > 0 || chunkResult.truncated) {
          truncated = true
          break
        }
        continue
      }
      if (chunkResult.matches.length > 0) {
        matches.push(...chunkResult.matches)
      }
      if (chunkResult.truncated) {
        truncated = true
        break
      }
    }
    return {
      query: resolvedQuery,
      matches,
      truncated,
      hasSelectableText,
    }
  }

  /**
   * Cancel queued/in-flight searchText requests on both client and worker
   * without degrading the worker.
   */
  cancelSearch(options?: { minEpoch?: number }): void {
    const minEpoch = options?.minEpoch
    if (minEpoch === undefined) {
      this.unqualifiedSearchCancelGen += 1
      this.activeSearchSeq += 1
    } else if (minEpoch > this.latestSearchEpoch) {
      this.latestSearchEpoch = minEpoch
    }
    if (this.disposed || this.workerFailed || this.degraded) return
    for (const [requestId, pending] of [...this.pending.entries()]) {
      if (pending.type !== 'searchText') continue
      const staleEpoch = minEpoch === undefined
        || (pending.epoch !== undefined && pending.epoch < minEpoch)
      if (staleEpoch) {
        this.pending.delete(requestId)
        this.clearTimer(requestId)
        pending.reject(new MuPdfClientError('search-cancelled', 'Superseded by a newer search request'))
      }
    }
    try {
      this.worker.postMessage({
        type: 'cancelSearch',
        requestId: crypto.randomUUID(),
        documentId: this.documentId,
        minEpoch,
      } satisfies PdfWorkerRequest)
    } catch {
      // Ignore if the worker channel is already closing.
    }
  }

  renderStampPreview(annotationId: string, pageIndex?: number): Promise<PdfStampPreviewResult> {
    return this.request<PdfStampPreviewResult>({
      type: 'renderStampPreview',
      annotationId,
      ...(pageIndex !== undefined ? { pageIndex } : {}),
    })
  }

  cancelStampPreviews(options?: { annotationIds?: string[]; keepPages?: number[] }): void {
    if (this.disposed || this.workerFailed || this.degraded) {
      return
    }
    const cancelSet = options?.annotationIds !== undefined ? new Set(options.annotationIds) : null
    const keepSet = options?.keepPages !== undefined ? new Set(options.keepPages) : null
    for (const [requestId, pending] of [...this.pending.entries()]) {
      if (pending.type !== 'renderStampPreview') {
        continue
      }
      const shouldCancel = (cancelSet !== null && pending.annotationId !== undefined && cancelSet.has(pending.annotationId))
        || (keepSet !== null && (pending.pageIndex === undefined || !keepSet.has(pending.pageIndex)))
        || (cancelSet === null && keepSet === null)
      if (shouldCancel) {
        this.pending.delete(requestId)
        this.clearTimer(requestId)
        pending.reject(new MuPdfClientError('stamp-preview-cancelled', 'Stamp preview request cancelled'))
      }
    }
    try {
      this.worker.postMessage({
        type: 'cancelStampPreviews',
        requestId: crypto.randomUUID(),
        documentId: this.documentId,
        ...(options?.annotationIds !== undefined ? { annotationIds: options.annotationIds } : {}),
        ...(options?.keepPages !== undefined ? { keepPages: options.keepPages } : {}),
      } satisfies PdfWorkerRequest)
    } catch {
      // Ignore if the worker channel is already closing.
    }
  }

  loadTextLayer(pageIndex: number, priority?: 'high' | 'low'): Promise<PdfTextLayer> {
    const cached = this.textLayerCache.get(pageIndex)
    if (cached) {
      this.textLayerCache.delete(pageIndex)
      this.textLayerCache.set(pageIndex, cached)
      return cached
    }
    const promise = this.request<PdfTextLayer>({ type: 'loadTextLayer', pageIndex, priority })
    this.textLayerCache.set(pageIndex, promise)
    if (this.textLayerCache.size > MuPdfWorkerClient.MAX_TEXT_LAYER_PAGES) {
      const oldest = this.textLayerCache.keys().next()
      if (!oldest.done) this.textLayerCache.delete(oldest.value)
    }
    // 失败后移出缓存，允许后续重试
    promise.catch(() => {
      if (this.textLayerCache.get(pageIndex) === promise) this.textLayerCache.delete(pageIndex)
    })
    return promise
  }

  loadOutline(): Promise<PdfOutlineItem[]> {
    if (this.outlineCache) return this.outlineCache
    const promise = this.request<PdfOutlineItem[]>({ type: 'loadOutline' })
    this.outlineCache = promise
    promise.catch(() => {
      if (this.outlineCache === promise) this.outlineCache = null
    })
    return promise
  }

  loadPageLinks(pageIndex: number, priority?: 'high' | 'low'): Promise<PdfPageLink[]> {
    const cached = this.pageLinksCache.get(pageIndex)
    if (cached) {
      this.pageLinksCache.delete(pageIndex)
      this.pageLinksCache.set(pageIndex, cached)
      return cached
    }
    const promise = this.request<PdfPageLink[]>({ type: 'loadPageLinks', pageIndex, priority })
    this.pageLinksCache.set(pageIndex, promise)
    if (this.pageLinksCache.size > MuPdfWorkerClient.MAX_PAGE_LINKS_PAGES) {
      const oldest = this.pageLinksCache.keys().next()
      if (!oldest.done) this.pageLinksCache.delete(oldest.value)
    }
    promise.catch(() => {
      if (this.pageLinksCache.get(pageIndex) === promise) this.pageLinksCache.delete(pageIndex)
    })
    return promise
  }

  /**
   * Cancel queued/in-flight render requests for a given scope (default `'viewport'`)
   * outside `keepPages` or older than `minEpoch`. When both `keepPages` and
   * `minEpoch` are omitted, cancels all pending renders in that scope.
   * Unscoped print/export renders (`includeWaeAnnotations: true` without `scope`) are exempt.
   */
  cancelRenders(options?: { keepPages?: number[]; minEpoch?: number; scope?: PdfRenderScope }): void {
    if (this.disposed || this.workerFailed || this.degraded) return
    const keepSet = options?.keepPages !== undefined ? new Set(options.keepPages) : null
    const minEpoch = options?.minEpoch
    const targetScope: PdfRenderScope = options?.scope ?? 'viewport'
    const cancelAllInScope = keepSet === null && minEpoch === undefined
    for (const [requestId, pending] of [...this.pending.entries()]) {
      if (pending.type !== 'render' || pending.pageIndex === undefined) continue
      if (resolvePdfRenderScope(pending) !== targetScope) continue
      const outsideViewport = keepSet !== null && !keepSet.has(pending.pageIndex)
      const staleEpoch = minEpoch !== undefined
        && pending.epoch !== undefined
        && pending.epoch < minEpoch
      if (cancelAllInScope || outsideViewport || staleEpoch) {
        this.pending.delete(requestId)
        this.clearTimer(requestId)
        pending.reject(new MuPdfClientError('render-superseded', 'Superseded by a newer viewport'))
      }
    }
    try {
      this.worker.postMessage({
        type: 'cancelRenders',
        requestId: crypto.randomUUID(),
        documentId: this.documentId,
        keepPages: options?.keepPages,
        minEpoch,
        scope: options?.scope,
      } satisfies PdfWorkerRequest)
    } catch {
      // Ignore if the worker channel is already closing.
    }
  }

  cancelTextLayers(options?: { pages?: number[]; keepPages?: number[] }): void {
    if (this.disposed || this.workerFailed || this.degraded) return
    const cancelSet = options?.pages !== undefined ? new Set(options.pages) : null
    const keepSet = options?.keepPages !== undefined ? new Set(options.keepPages) : null
    for (const [requestId, pending] of [...this.pending.entries()]) {
      if (pending.type !== 'loadTextLayer' || pending.pageIndex === undefined) continue
      const shouldCancel = (cancelSet !== null && cancelSet.has(pending.pageIndex))
        || (keepSet !== null && !keepSet.has(pending.pageIndex))
        || (cancelSet === null && keepSet === null)
      if (shouldCancel) {
        this.pending.delete(requestId)
        this.clearTimer(requestId)
        if (pending.promise && this.textLayerCache.get(pending.pageIndex) === pending.promise) {
          this.textLayerCache.delete(pending.pageIndex)
        }
        pending.reject(new MuPdfClientError('text-layer-cancelled', 'Cancelled by a newer viewport'))
      }
    }
    try {
      this.worker.postMessage({
        type: 'cancelTextLayers',
        requestId: crypto.randomUUID(),
        documentId: this.documentId,
        pages: options?.pages,
        keepPages: options?.keepPages,
      } satisfies PdfWorkerRequest)
    } catch {
      // Ignore if the worker channel is already closing.
    }
  }

  cancelPageLinks(options?: { pages?: number[]; keepPages?: number[] }): void {
    if (this.disposed || this.workerFailed || this.degraded) return
    const cancelSet = options?.pages !== undefined ? new Set(options.pages) : null
    const keepSet = options?.keepPages !== undefined ? new Set(options.keepPages) : null
    for (const [requestId, pending] of [...this.pending.entries()]) {
      if (pending.type !== 'loadPageLinks' || pending.pageIndex === undefined) continue
      const shouldCancel = (cancelSet !== null && cancelSet.has(pending.pageIndex))
        || (keepSet !== null && !keepSet.has(pending.pageIndex))
        || (cancelSet === null && keepSet === null)
      if (shouldCancel) {
        this.pending.delete(requestId)
        this.clearTimer(requestId)
        if (pending.promise && this.pageLinksCache.get(pending.pageIndex) === pending.promise) {
          this.pageLinksCache.delete(pending.pageIndex)
        }
        pending.reject(new MuPdfClientError('page-links-cancelled', 'Cancelled by a newer viewport'))
      }
    }
    try {
      this.worker.postMessage({
        type: 'cancelPageLinks',
        requestId: crypto.randomUUID(),
        documentId: this.documentId,
        pages: options?.pages,
        keepPages: options?.keepPages,
      } satisfies PdfWorkerRequest)
    } catch {
      // Ignore if the worker channel is already closing.
    }
  }

  /**
   * Prune client-side cached text-layer and page-link promises for off-screen
   * pages so hidden eviction frees their retained JS objects as well.
   */
  evictOffscreenCaches(keepPages?: readonly number[]): number {
    const keepSet = keepPages !== undefined ? new Set(keepPages) : null
    let evicted = 0
    for (const pageIndex of [...this.textLayerCache.keys()]) {
      if (keepSet && keepSet.has(pageIndex)) continue
      this.textLayerCache.delete(pageIndex)
      evicted += 1
    }
    for (const pageIndex of [...this.pageLinksCache.keys()]) {
      if (keepSet && keepSet.has(pageIndex)) continue
      this.pageLinksCache.delete(pageIndex)
      evicted += 1
    }
    return evicted
  }

  /**
   * Ask the MuPDF worker to shrink its shared internal decode/resource store
   * via a lightweight, low-priority, non-barrier read request.
   */
  trimStore(percent = 0): Promise<{ trimmed: boolean }> {
    if (this.disposed || this.workerFailed || this.degraded) {
      return Promise.resolve({ trimmed: false })
    }
    const clampedPercent = Number.isFinite(percent)
      ? Math.min(Math.max(Math.round(percent), 0), 100)
      : 0
    return this.request<{ trimmed: boolean }>({ type: 'trimStore', percent: clampedPercent })
  }

  /** 正文行被替换后，该页文字层已失效，必须丢弃缓存以便重新提取。 */
  invalidateTextLayer(pageIndex: number): void {
    this.textLayerCache.delete(pageIndex)
  }

  /** 页面旋转、增删、重排或合并后，所有页码的文字层与导航缓存均已失效。 */
  invalidateAllTextLayers(): void {
    this.textLayerCache.clear()
    this.outlineCache = null
    this.pageLinksCache.clear()
  }

  replaceBodyText(
    pageIndex: number,
    redactionRect: PdfTextAnnotationRecord['rect'],
    annotation: PdfTextAnnotationRecord,
    fontData?: ArrayBuffer,
    redactionRects?: PdfTextAnnotationRecord['rect'][],
    auxFonts?: PdfAuxFontPayload[],
  ): Promise<PdfMutationResult> {
    const transfer: Transferable[] = fontData ? [fontData] : []
    if (auxFonts) {
      for (const aux of auxFonts) {
        if (aux.data) transfer.push(aux.data)
      }
    }
    return this.request(
      { type: 'replaceBodyText', pageIndex, redactionRect, redactionRects, annotation, fontData, auxFonts },
      transfer,
      true,
    )
  }

  batchReplaceText(steps: PdfBatchReplaceStep[]): Promise<PdfMutationResult> {
    const seen = new Set<ArrayBuffer>()
    const transfer: Transferable[] = []
    const addBuffer = (buffer?: ArrayBuffer) => {
      if (buffer && !seen.has(buffer)) {
        seen.add(buffer)
        transfer.push(buffer)
      }
    }
    for (const step of steps) {
      if (step.kind === 'delete') continue
      addBuffer(step.fontData)
      if (step.auxFonts) {
        for (const aux of step.auxFonts) addBuffer(aux.data)
      }
    }
    return this.request({ type: 'batchReplaceText', steps }, transfer, true)
  }

  upsertText(
    annotation: PdfTextAnnotationRecord,
    fontData?: ArrayBuffer,
    auxFonts?: PdfAuxFontPayload[],
  ): Promise<PdfMutationResult> {
    const transfer: Transferable[] = fontData ? [fontData] : []
    if (auxFonts) {
      for (const aux of auxFonts) {
        if (aux.data) transfer.push(aux.data)
      }
    }
    return this.request(
      { type: 'upsertText', annotation, fontData, auxFonts },
      transfer,
      true,
    )
  }

  createImage(
    annotation: PdfImageAnnotationRecord,
    imageData: ArrayBuffer,
  ): Promise<PdfMutationResult> {
    return this.request({ type: 'createImage', annotation, imageData }, [imageData], true)
  }

  createMarkup(
    annotation: PdfMarkupAnnotationRecord | PdfNoteAnnotationRecord,
  ): Promise<PdfMutationResult> {
    return this.request({ type: 'createMarkup', annotation }, [], true)
  }

  updateMarkup(
    annotationId: string,
    patch: PdfReviewAnnotationPatch,
    pageIndex?: number,
  ): Promise<PdfMutationResult> {
    return this.request({ type: 'updateMarkup', annotationId, patch, pageIndex }, [], true)
  }

  updateGeometry(annotation: PdfAnnotationRecord): Promise<PdfMutationResult> {
    return this.request({ type: 'updateGeometry', annotation }, [], true)
  }

  deleteAnnotation(annotationId: string): Promise<PdfMutationResult> {
    return this.request({ type: 'deleteAnnotation', annotationId }, [], true)
  }

  deletePageImage(pageIndex: number, rect: PdfImageAnnotationRecord['rect']): Promise<PdfMutationResult> {
    return this.request({ type: 'deletePageImage', pageIndex, rect }, [], true)
  }

  async replacePageImage(
    pageIndex: number,
    rect: PdfImageAnnotationRecord['rect'],
    annotation: PdfImageAnnotationRecord,
    imageData: ArrayBuffer,
  ): Promise<PdfMutationResult> {
    const result = await this.request<PdfMutationResult>(
      { type: 'replacePageImage', pageIndex, rect, annotation, imageData },
      [imageData],
      true,
    )
    this.textLayerCache.delete(pageIndex)
    return result
  }

  replaceImageAnnotation(
    annotation: PdfImageAnnotationRecord,
    imageData: ArrayBuffer,
  ): Promise<PdfMutationResult> {
    return this.request({ type: 'replaceImageAnnotation', annotation, imageData }, [imageData], true)
  }

  async rotatePages(pageIndices: number[], delta: 90 | 180 | 270): Promise<PdfMutationResult> {
    const result = await this.request<PdfMutationResult>({ type: 'rotatePages', pageIndices, delta }, [], true)
    this.invalidateAllTextLayers()
    return result
  }

  async insertBlankPage(
    index: number,
    dimensions?: { width?: number; height?: number },
  ): Promise<PdfMutationResult> {
    const result = await this.request<PdfMutationResult>(
      { type: 'insertBlankPage', index, width: dimensions?.width, height: dimensions?.height },
      [],
      true,
    )
    this.invalidateAllTextLayers()
    return result
  }

  async deletePages(pageIndices: number[]): Promise<PdfMutationResult> {
    const result = await this.request<PdfMutationResult>({ type: 'deletePages', pageIndices }, [], true)
    this.invalidateAllTextLayers()
    return result
  }

  async reorderPages(order: number[]): Promise<PdfMutationResult> {
    const result = await this.request<PdfMutationResult>({ type: 'reorderPages', order }, [], true)
    this.invalidateAllTextLayers()
    return result
  }

  async mergePdf(data: ArrayBuffer, insertAt?: number): Promise<PdfMutationResult> {
    this.workerStats.cumulativeDocumentBytes += data.byteLength
    const result = await this.request<PdfMutationResult>({ type: 'mergePdf', data, insertAt }, [data], true)
    this.invalidateAllTextLayers()
    return result
  }

  async extractPages(pageIndices: number[]): Promise<PdfSaveResult> {
    const threshold = ephemeralSaveThresholdBytes
    const first = await this.request<PdfSaveResult>(
      Number.isFinite(threshold)
        ? { type: 'extractPages', pageIndices, ephemeralThresholdBytes: threshold }
        : { type: 'extractPages', pageIndices },
    )
    if (!first.needsEphemeralExtract) {
      return { data: first.data }
    }
    const encrypted = first.encrypted ?? this.documentEncrypted
    try {
      return await this.runEphemeralExtractPages(first.data, pageIndices, {
        encrypted,
        password: encrypted ? this.documentSecret : undefined,
      })
    } catch (error) {
      if (this.disposed) {
        throw new MuPdfClientError('pdf-worker-closed', 'The PDF worker is closed')
      }
      if (
        error instanceof MuPdfClientError
        && (
          error.code === 'pdf-too-large'
          || error.code === 'save-failed'
          || error.code === 'copy-not-permitted'
          || error.code === 'invalid-page'
          || error.code === 'password-required'
        )
      ) {
        throw error
      }
      // Fall back to in-worker page extraction if the ephemeral worker failed to spawn,
      // crashed, or timed out.
      const fallback = await this.request<PdfSaveResult>({ type: 'extractPages', pageIndices })
      return { data: fallback.data }
    }
  }

  async undo(options?: { discardRedo?: boolean; rollbackActiveBatch?: boolean }): Promise<PdfMutationResult> {
    const result = await this.request<PdfMutationResult>(
      {
        type: 'undo',
        ...(options?.discardRedo ? { discardRedo: true } : {}),
        ...(options?.rollbackActiveBatch ? { rollbackActiveBatch: true } : {}),
      },
      [],
      true,
    )
    this.invalidateAllTextLayers()
    return result
  }

  async redo(): Promise<PdfMutationResult> {
    const result = await this.request<PdfMutationResult>({ type: 'redo' }, [], true)
    this.invalidateAllTextLayers()
    return result
  }

  private runEphemeralPdfJob(
    workerName: string,
    requestType: 'optimizeSavedPdf' | 'extractPagesFromBuffer',
    buildPayload: (requestId: string) => PdfWorkerRequest,
    transfer: Transferable[],
    options: {
      errorLabel: string
      onCleanup?: () => void
    },
  ): Promise<PdfSaveResult> {
    if (this.disposed) {
      options.onCleanup?.()
      return Promise.reject(new MuPdfClientError('pdf-worker-closed', 'The PDF worker is closed'))
    }
    const ephemeralWorker = createMuPdfWorker(workerName)
    const requestId = crypto.randomUUID()
    return new Promise<PdfSaveResult>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = () => {
        options.onCleanup?.()
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        ephemeralWorker.removeEventListener('message', onMessage)
        ephemeralWorker.removeEventListener('error', onError)
        ephemeralWorker.removeEventListener('messageerror', onMessageError)
        this.activeEphemeralJobs.delete(abort)
        try {
          ephemeralWorker.terminate()
        } catch {
          // Ignore termination errors on already-closed workers.
        }
      }
      const finish = (outcome: { ok: true; value: PdfSaveResult } | { ok: false; error: unknown }) => {
        if (settled) return
        settled = true
        cleanup()
        if (outcome.ok) resolve(outcome.value)
        else reject(outcome.error)
      }
      const abort = () => {
        finish({
          ok: false,
          error: new MuPdfClientError('pdf-worker-closed', 'The PDF worker is closed'),
        })
      }
      const onMessage = (event: MessageEvent<unknown>) => {
        const response = event.data
        if (!isPdfWorkerResponse(response)) {
          finish({
            ok: false,
            error: new MuPdfClientError('message-error', 'A PDF worker message could not be deserialized'),
          })
          return
        }
        if (response.documentId !== this.documentId || response.requestId !== requestId) return
        if (!response.ok) {
          finish({
            ok: false,
            error: new MuPdfClientError(response.error.code, response.error.message),
          })
          return
        }
        if (!validPdfResult(requestType, response.result)) {
          finish({
            ok: false,
            error: new MuPdfClientError('message-error', 'A PDF worker message could not be deserialized'),
          })
          return
        }
        const { data } = response.result as PdfSaveResult
        finish({ ok: true, value: { data } })
      }
      const onError = (event: ErrorEvent) => {
        finish({
          ok: false,
          error: new MuPdfClientError(
            'pdf-worker-crashed',
            event.message || `The ephemeral PDF ${options.errorLabel} worker stopped unexpectedly`,
          ),
        })
      }
      const onMessageError = () => {
        finish({
          ok: false,
          error: new MuPdfClientError('message-error', 'A PDF worker message could not be deserialized'),
        })
      }

      this.activeEphemeralJobs.add(abort)
      ephemeralWorker.addEventListener('message', onMessage)
      ephemeralWorker.addEventListener('error', onError)
      ephemeralWorker.addEventListener('messageerror', onMessageError)
      timer = setTimeout(() => {
        finish({
          ok: false,
          error: new MuPdfClientError(
            'request-timeout',
            `The ephemeral PDF ${options.errorLabel} timed out after ${DEFAULT_REQUEST_TIMEOUT_MS / 1000}s.`,
          ),
        })
      }, DEFAULT_REQUEST_TIMEOUT_MS)

      try {
        const payload = buildPayload(requestId)
        ephemeralWorker.postMessage(payload, transfer)
        options.onCleanup?.()
      } catch (error) {
        finish({ ok: false, error })
      }
    })
  }

  private runEphemeralSaveOptimization(
    rawData: ArrayBuffer,
    options?: { encrypted?: boolean; password?: string },
  ): Promise<PdfSaveResult> {
    const encrypted = options?.encrypted === true
    let secret = encrypted ? options?.password : undefined
    return this.runEphemeralPdfJob(
      `wae-pdf-save-${this.documentId}`,
      'optimizeSavedPdf',
      (requestId) => ({
        type: 'optimizeSavedPdf',
        requestId,
        documentId: this.documentId,
        data: rawData,
        ...(encrypted ? { encrypted: true } : {}),
        ...(encrypted && secret !== undefined ? { password: secret } : {}),
      }),
      [rawData],
      {
        errorLabel: 'save',
        onCleanup: () => {
          secret = undefined
        },
      },
    )
  }

  private runEphemeralExtractPages(
    rawData: ArrayBuffer,
    pageIndices: number[],
    options?: { encrypted?: boolean; password?: string },
  ): Promise<PdfSaveResult> {
    const encrypted = options?.encrypted === true
    let secret = encrypted ? options?.password : undefined
    return this.runEphemeralPdfJob(
      `wae-pdf-extract-${this.documentId}`,
      'extractPagesFromBuffer',
      (requestId) => ({
        type: 'extractPagesFromBuffer',
        requestId,
        documentId: this.documentId,
        data: rawData,
        pageIndices,
        ...(encrypted ? { encrypted: true } : {}),
        ...(encrypted && secret !== undefined ? { password: secret } : {}),
      }),
      [rawData],
      {
        errorLabel: 'extract',
        onCleanup: () => {
          secret = undefined
        },
      },
    )
  }

  async save(): Promise<PdfSaveResult> {
    const extractJournalMeta = (res: PdfSaveResult) => ({
      ...(typeof res.canUndo === 'boolean' ? { canUndo: res.canUndo } : {}),
      ...(typeof res.canRedo === 'boolean' ? { canRedo: res.canRedo } : {}),
      ...(typeof res.dirty === 'boolean' ? { dirty: res.dirty } : {}),
      ...(typeof res.checkpointed === 'boolean' ? { checkpointed: res.checkpointed } : {}),
      ...(typeof res.journalPosition === 'number' ? { journalPosition: res.journalPosition } : {}),
      ...(typeof res.journalEpoch === 'number' ? { journalEpoch: res.journalEpoch } : {}),
    })
    const threshold = ephemeralSaveThresholdBytes
    const first = await this.request<PdfSaveResult>(
      Number.isFinite(threshold)
        ? { type: 'save', ephemeralThresholdBytes: threshold }
        : { type: 'save' },
    )
    const journalMeta = extractJournalMeta(first)
    if (!first.needsOptimization) {
      return { data: first.data, ...journalMeta }
    }
    const encrypted = first.encrypted ?? this.documentEncrypted
    try {
      const optimized = await this.runEphemeralSaveOptimization(first.data, {
        encrypted,
        password: encrypted ? this.documentSecret : undefined,
      })
      return { data: optimized.data, ...journalMeta }
    } catch (error) {
      if (this.disposed) {
        throw new MuPdfClientError('pdf-worker-closed', 'The PDF worker is closed')
      }
      if (
        error instanceof MuPdfClientError
        && (error.code === 'pdf-too-large' || error.code === 'save-failed')
      ) {
        throw error
      }
      // Fall back to a safe raw save in the main worker without in-place font subsetting
      // (covering font-subset-failed, optimize-auth-failed, crash, timeout, or spawn failure)
      // so the resident WASM heap is not permanently ratcheted by a scratch PDF copy.
      const fallback = await this.request<PdfSaveResult>({ type: 'save', skipSubsetting: true })
      const fallbackMeta = extractJournalMeta(fallback)
      return {
        data: fallback.data,
        ...(Object.keys(fallbackMeta).length > 0 ? fallbackMeta : journalMeta),
      }
    }
  }

  markSaved(options?: { journalPosition?: number; journalEpoch?: number }): Promise<PdfMutationResult> {
    return this.request({
      type: 'markSaved',
      ...(options?.journalPosition !== undefined ? { journalPosition: options.journalPosition } : {}),
      ...(options?.journalEpoch !== undefined ? { journalEpoch: options.journalEpoch } : {}),
    })
  }

  beginBatch(): Promise<{ active: boolean }> {
    return this.request({ type: 'beginBatch' })
  }

  endBatch(): Promise<PdfMutationResult> {
    return this.request({ type: 'endBatch' }, [], true)
  }

  getJournalState(): Promise<PdfJournalState> {
    return this.request({ type: 'getJournalState' })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.documentPageCount = null
    this.documentEncrypted = false
    this.documentSecret = undefined
    this.documentEpoch += 1
    this.activeSearchSeq += 1
    const canRecycle = this.pooled
      && !this.workerFailed
      && !this.degraded
      && !this.fatal
      && !this.hasUnsettledEdits
      && this.pending.size === 0
      && warmWorker === null
      && !exceedsWarmWorkerCap(this.workerStats)
    this.worker.removeEventListener('message', this.handleMessage)
    this.worker.removeEventListener('error', this.handleWorkerError)
    this.worker.removeEventListener('messageerror', this.handleMessageError)
    const error = new MuPdfClientError('pdf-worker-closed', 'The PDF worker is closed')
    this.rejectAllPending(error)
    for (const abortEphemeral of [...this.activeEphemeralJobs]) abortEphemeral()
    this.activeEphemeralJobs.clear()
    this.textLayerCache.clear()
    this.outlineCache = null
    this.pageLinksCache.clear()
    this.degradedListeners.clear()
    this.recoveredListeners.clear()
    this.lateMutationListeners.clear()
    if (canRecycle) {
      try {
        if (this.opened) {
          this.worker.postMessage({
            type: 'close',
            requestId: crypto.randomUUID(),
            documentId: this.documentId,
          } satisfies PdfWorkerRequest)
        }
        this.workerStats.recycleCount += 1
        parkWarmWorker(this.worker)
        return
      } catch {
        // Fall through to terminate if the worker channel is no longer usable.
      }
    }
    this.worker.terminate()
  }
}

MuPdfWorkerClient.configureWarmPoolLimits(null)

registerCacheEvictionParticipant({
  id: 'mupdfWarmPool',
  evictIdle: (maxAgeMs, now) => evictIdleWarmWorker(maxAgeMs, now),
  clear: () => {
    MuPdfWorkerClient.clearWarmPool()
  },
})
