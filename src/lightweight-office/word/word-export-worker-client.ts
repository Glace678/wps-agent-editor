import { registerCacheEvictionParticipant } from '../../lib/cache-lifecycle'
import type {
  BaseDocxEntry,
  WordExportWorkerRequest,
  WordExportWorkerResponse,
  XmlJsonNode,
} from './word-export.worker'

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const WORKER_IDLE_TIMEOUT_MS = 30_000

let nextWordExportWorkerParticipantSeq = 0

export interface WordExportSnapshotPayload {
  declaration: Record<string, string> | null
  xmlParts: Record<string, XmlJsonNode>
  rawUpdatedDocs: Record<string, string | null>
  stripSdSpacePaths: string[]
  stripAttachedTemplateOnSettings: boolean
  originalDocxFile: Blob | ArrayBuffer | ArrayBufferView | null | undefined
  baseDocxEntries: BaseDocxEntry[] | null | undefined
  media: Record<string, ArrayBuffer | ArrayBufferView>
  fonts: Record<string, ArrayBuffer | ArrayBufferView> | null | undefined
  compression?: 'DEFLATE' | 'STORE'
}

interface PendingExportRequest {
  resolve: (blob: Blob | null) => void
  reject: (error: Error) => void
}

function toIndependentArrayBuffer(source: ArrayBuffer | ArrayBufferView): ArrayBuffer {
  if (source instanceof ArrayBuffer) {
    return source.slice(0)
  }
  const bytes = new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
  return bytes.slice().buffer
}

function toTransferableTransientBuffer(source: ArrayBuffer | ArrayBufferView): ArrayBuffer {
  if (source instanceof ArrayBuffer) {
    return source
  }
  if (
    source.byteOffset === 0
    && source.byteLength === source.buffer.byteLength
    && source.buffer instanceof ArrayBuffer
  ) {
    return source.buffer
  }
  const bytes = new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
  return bytes.slice().buffer
}

async function resolveOriginalDocxBuffer(
  source: Blob | ArrayBuffer | ArrayBufferView | null | undefined,
): Promise<ArrayBuffer | null> {
  if (!source) {
    return null
  }
  if (typeof Blob !== 'undefined' && source instanceof Blob) {
    return await source.arrayBuffer()
  }
  if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) {
    return toIndependentArrayBuffer(source)
  }
  return null
}

export class WordExportWorkerClient {
  private worker: Worker | null = null
  private nextRequestId = 1
  private pending = new Map<number, PendingExportRequest>()
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private lastIdleAt: number | null = null
  private evictAfterDrain = false
  private disposed = false
  private unregisterCacheEviction: (() => void) | null = null

  constructor() {
    nextWordExportWorkerParticipantSeq += 1
    const participantId = `wordExportWorker:${nextWordExportWorkerParticipantSeq}`
    this.unregisterCacheEviction = registerCacheEvictionParticipant({
      id: participantId,
      evictIdle: (maxAgeMs, now = Date.now()) => {
        if (!this.worker || this.pending.size > 0) {
          return 0
        }
        if (maxAgeMs <= 0 || (this.lastIdleAt !== null && now - this.lastIdleAt >= maxAgeMs)) {
          this.terminateWorker()
          return 1
        }
        return 0
      },
      clear: () => {
        if (!this.worker) {
          return
        }
        if (this.pending.size === 0) {
          this.terminateWorker()
        } else {
          this.evictAfterDrain = true
        }
      },
    })
  }

  private ensureWorker(): Worker {
    if (this.worker) {
      return this.worker
    }
    const worker = new Worker(new URL('./word-export.worker.ts', import.meta.url), {
      type: 'module',
      name: 'word-export-worker',
    })
    worker.addEventListener('message', this.handleMessage)
    worker.addEventListener('error', this.handleError)
    worker.addEventListener('messageerror', this.handleMessageError)
    this.worker = worker
    return worker
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private scheduleIdleTermination(): void {
    this.clearIdleTimer()
    if (this.pending.size > 0 || !this.worker) {
      return
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.pending.size === 0) {
        this.terminateWorker()
      }
    }, WORKER_IDLE_TIMEOUT_MS)
  }

  private terminateWorker(): void {
    this.clearIdleTimer()
    this.lastIdleAt = null
    this.evictAfterDrain = false
    const worker = this.worker
    if (!worker) {
      return
    }
    this.worker = null
    worker.removeEventListener('message', this.handleMessage)
    worker.removeEventListener('error', this.handleError)
    worker.removeEventListener('messageerror', this.handleMessageError)
    worker.terminate()
  }

  private failAllPending(error: Error): void {
    const entries = [...this.pending.values()]
    this.pending.clear()
    this.terminateWorker()
    for (const entry of entries) {
      entry.reject(error)
    }
  }

  private handleMessage = (event: MessageEvent<WordExportWorkerResponse>): void => {
    const payload = event.data
    if (!payload || typeof payload.id !== 'number') {
      return
    }
    const entry = this.pending.get(payload.id)
    if (!entry) {
      return
    }
    this.pending.delete(payload.id)
    if (payload.ok) {
      entry.resolve(new Blob([payload.buffer], { type: DOCX_MIME }))
    } else {
      entry.reject(new Error(payload.error || 'Word export worker failed'))
    }
    if (this.pending.size === 0 && this.worker) {
      if (this.evictAfterDrain) {
        this.terminateWorker()
      } else {
        this.lastIdleAt = Date.now()
        this.scheduleIdleTermination()
      }
    }
  }

  private handleError = (event: ErrorEvent): void => {
    const message = event.message || 'Word export worker encountered an unhandled error'
    this.failAllPending(new Error(message))
  }

  private handleMessageError = (): void => {
    this.failAllPending(new Error('Word export worker failed to deserialize message payload'))
  }

  async packageDocx(snapshot: WordExportSnapshotPayload): Promise<Blob | null> {
    if (this.disposed) {
      return null
    }
    this.clearIdleTimer()
    this.lastIdleAt = null
    this.evictAfterDrain = false

    const originalDocxBuffer = await resolveOriginalDocxBuffer(snapshot.originalDocxFile)
    if (this.disposed) {
      return null
    }

    const transferSet = new Set<ArrayBuffer>()
    if (originalDocxBuffer) {
      transferSet.add(originalDocxBuffer)
    }

    const mediaBuffers: Record<string, ArrayBuffer> = {}
    for (const [mediaPath, mediaValue] of Object.entries(snapshot.media ?? {})) {
      if (mediaValue instanceof ArrayBuffer || ArrayBuffer.isView(mediaValue)) {
        const buffer = toTransferableTransientBuffer(mediaValue)
        mediaBuffers[mediaPath] = buffer
        transferSet.add(buffer)
      }
    }

    const fontBuffers: Record<string, ArrayBuffer> = {}
    if (!originalDocxBuffer && snapshot.fonts) {
      for (const [fontPath, fontValue] of Object.entries(snapshot.fonts)) {
        if (fontValue instanceof ArrayBuffer || ArrayBuffer.isView(fontValue)) {
          const buffer = toIndependentArrayBuffer(fontValue)
          fontBuffers[fontPath] = buffer
          transferSet.add(buffer)
        }
      }
    }

    const requestId = this.nextRequestId
    this.nextRequestId += 1

    const request: WordExportWorkerRequest = {
      id: requestId,
      declaration: snapshot.declaration,
      xmlParts: snapshot.xmlParts,
      rawUpdatedDocs: snapshot.rawUpdatedDocs,
      stripSdSpacePaths: snapshot.stripSdSpacePaths,
      stripAttachedTemplateOnSettings: snapshot.stripAttachedTemplateOnSettings,
      originalDocxBuffer,
      baseDocxEntries: originalDocxBuffer ? null : (snapshot.baseDocxEntries ?? null),
      media: mediaBuffers,
      fonts: fontBuffers,
      compression: snapshot.compression === 'STORE' ? 'STORE' : 'DEFLATE',
    }

    this.lastIdleAt = null
    this.evictAfterDrain = false
    const worker = this.ensureWorker()
    return await new Promise<Blob | null>((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject })
      try {
        worker.postMessage(request, [...transferSet])
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err))
        this.failAllPending(error)
      }
    })
  }

  /**
   * Cancels all in-flight export requests and terminates the Worker.
   * Cancelled requests resolve to `null` so an unmounting or switching editor
   * exits cleanly via `exportWordDocumentForSave`'s `isCurrent()` check without
   * emitting spurious console errors.
   */
  dispose(): void {
    this.disposed = true
    const unregister = this.unregisterCacheEviction
    this.unregisterCacheEviction = null
    unregister?.()
    const entries = [...this.pending.values()]
    this.pending.clear()
    this.terminateWorker()
    for (const entry of entries) {
      entry.resolve(null)
    }
  }
}

export function canUseWordExportWorker(): boolean {
  return typeof Worker !== 'undefined'
}
