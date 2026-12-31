import type {
  BaseDocxEntry,
  WordExportRawSnapshotData,
  WordExportSnapshotWorkerRequest,
  WordExportWorkerRequest,
  WordExportWorkerResponse,
  WordExportXmlPartsWorkerRequest,
  XmlJsonNode,
} from './word-export.worker'

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const WORKER_IDLE_TIMEOUT_MS = 30_000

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

export interface WordExportRawSnapshotPayload extends WordExportRawSnapshotData {
  originalDocxFile: Blob | ArrayBuffer | ArrayBufferView | null | undefined
  baseDocxEntries: BaseDocxEntry[] | null | undefined
  media: Record<string, ArrayBuffer | ArrayBufferView>
  fonts: Record<string, ArrayBuffer | ArrayBufferView> | null | undefined
  compression?: 'DEFLATE' | 'STORE'
}

export type WordDocxOffloadPackager = ((
  payload: WordExportSnapshotPayload,
) => Promise<Blob | null>) & {
  exportFromSnapshot?: (payload: WordExportRawSnapshotPayload) => Promise<Blob | null>
}

export interface WordExportWorkerClientOptions {
  useWorkerXmlJsonExport?: boolean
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
  private disposed = false
  readonly useWorkerXmlJsonExport: boolean

  constructor(options: WordExportWorkerClientOptions = {}) {
    this.useWorkerXmlJsonExport = options.useWorkerXmlJsonExport !== false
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
    this.scheduleIdleTermination()
  }

  private handleError = (event: ErrorEvent): void => {
    const message = event.message || 'Word export worker encountered an unhandled error'
    this.failAllPending(new Error(message))
  }

  private handleMessageError = (): void => {
    this.failAllPending(new Error('Word export worker failed to deserialize message payload'))
  }

  private async prepareTransferPayloads(input: {
    originalDocxFile: Blob | ArrayBuffer | ArrayBufferView | null | undefined
    media: Record<string, ArrayBuffer | ArrayBufferView> | null | undefined
    fonts: Record<string, ArrayBuffer | ArrayBufferView> | null | undefined
  }): Promise<{
    originalDocxBuffer: ArrayBuffer | null
    mediaBuffers: Record<string, ArrayBuffer>
    fontBuffers: Record<string, ArrayBuffer>
    transfers: ArrayBuffer[]
  } | null> {
    const originalDocxBuffer = await resolveOriginalDocxBuffer(input.originalDocxFile)
    if (this.disposed) {
      return null
    }

    const transferSet = new Set<ArrayBuffer>()
    if (originalDocxBuffer) {
      transferSet.add(originalDocxBuffer)
    }

    const mediaBuffers: Record<string, ArrayBuffer> = {}
    for (const [mediaPath, mediaValue] of Object.entries(input.media ?? {})) {
      if (mediaValue instanceof ArrayBuffer || ArrayBuffer.isView(mediaValue)) {
        const buffer = toTransferableTransientBuffer(mediaValue)
        mediaBuffers[mediaPath] = buffer
        transferSet.add(buffer)
      }
    }

    const fontBuffers: Record<string, ArrayBuffer> = {}
    if (!originalDocxBuffer && input.fonts) {
      for (const [fontPath, fontValue] of Object.entries(input.fonts)) {
        if (fontValue instanceof ArrayBuffer || ArrayBuffer.isView(fontValue)) {
          const buffer = toIndependentArrayBuffer(fontValue)
          fontBuffers[fontPath] = buffer
          transferSet.add(buffer)
        }
      }
    }

    return {
      originalDocxBuffer,
      mediaBuffers,
      fontBuffers,
      transfers: [...transferSet],
    }
  }

  private dispatchWorkerRequest(
    request: WordExportWorkerRequest,
    transfers: ArrayBuffer[],
  ): Promise<Blob | null> {
    const worker = this.ensureWorker()
    return new Promise<Blob | null>((resolve, reject) => {
      this.pending.set(request.id, { resolve, reject })
      try {
        worker.postMessage(request, transfers)
      } catch (err) {
        this.pending.delete(request.id)
        const error = err instanceof Error ? err : new Error(String(err))
        this.terminateWorker()
        reject(error)
      }
    })
  }

  async exportFromSnapshot(payload: WordExportRawSnapshotPayload): Promise<Blob | null> {
    if (this.disposed) {
      return null
    }
    this.clearIdleTimer()

    const prepared = await this.prepareTransferPayloads({
      originalDocxFile: payload.originalDocxFile,
      media: payload.media,
      fonts: payload.fonts,
    })
    if (!prepared) {
      return null
    }

    const {
      originalDocxFile: _originalDocxFile,
      baseDocxEntries,
      media: _media,
      fonts: _fonts,
      compression,
      ...snapshotData
    } = payload

    const requestId = this.nextRequestId
    this.nextRequestId += 1

    const request: WordExportSnapshotWorkerRequest = {
      mode: 'snapshot',
      id: requestId,
      snapshot: snapshotData,
      originalDocxBuffer: prepared.originalDocxBuffer,
      baseDocxEntries: prepared.originalDocxBuffer ? null : (baseDocxEntries ?? null),
      media: prepared.mediaBuffers,
      fonts: prepared.fontBuffers,
      compression: compression === 'STORE' ? 'STORE' : 'DEFLATE',
    }

    return await this.dispatchWorkerRequest(request, prepared.transfers)
  }

  async packageDocx(snapshot: WordExportSnapshotPayload): Promise<Blob | null> {
    if (this.disposed) {
      return null
    }
    this.clearIdleTimer()

    const prepared = await this.prepareTransferPayloads({
      originalDocxFile: snapshot.originalDocxFile,
      media: snapshot.media,
      fonts: snapshot.fonts,
    })
    if (!prepared) {
      return null
    }

    const requestId = this.nextRequestId
    this.nextRequestId += 1

    const request: WordExportXmlPartsWorkerRequest = {
      mode: 'xmlParts',
      id: requestId,
      declaration: snapshot.declaration,
      xmlParts: snapshot.xmlParts,
      rawUpdatedDocs: snapshot.rawUpdatedDocs,
      stripSdSpacePaths: snapshot.stripSdSpacePaths,
      stripAttachedTemplateOnSettings: snapshot.stripAttachedTemplateOnSettings,
      originalDocxBuffer: prepared.originalDocxBuffer,
      baseDocxEntries: prepared.originalDocxBuffer ? null : (snapshot.baseDocxEntries ?? null),
      media: prepared.mediaBuffers,
      fonts: prepared.fontBuffers,
      compression: snapshot.compression === 'STORE' ? 'STORE' : 'DEFLATE',
    }

    return await this.dispatchWorkerRequest(request, prepared.transfers)
  }

  createOffloadPackager(): WordDocxOffloadPackager {
    const packager: WordDocxOffloadPackager = (payload) => this.packageDocx(payload)
    if (this.useWorkerXmlJsonExport) {
      packager.exportFromSnapshot = (payload) => this.exportFromSnapshot(payload)
    }
    return packager
  }

  /**
   * Cancels all in-flight export requests and terminates the Worker.
   * Cancelled requests resolve to `null` so an unmounting or switching editor
   * exits cleanly via `exportWordDocumentForSave`'s `isCurrent()` check without
   * emitting spurious console errors.
   */
  dispose(): void {
    this.disposed = true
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
