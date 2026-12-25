
import type { PdfFontDescriptor } from './mupdf-protocol'

type MuPdfApi = typeof import('mupdf').default

export interface OpenDocumentState {
  documentId: string
  document: InstanceType<typeof mupdf.PDFDocument>
  encrypted: boolean
  authenticated: boolean
  journalEnabled: boolean
  fonts: Map<string, InstanceType<typeof mupdf.Font>>
  fontDescriptors: Map<string, PdfFontDescriptor>
  sentImagePreviews?: Set<string>
}

export interface WorkerResult {
  result: unknown
  transfer?: Transferable[]
}

export interface LocatedAnnotation {
  page: InstanceType<typeof mupdf.PDFPage>
  annotation: InstanceType<typeof mupdf.PDFAnnotation>
}

export class PdfWorkerError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

export let mupdf: MuPdfApi

export let emptyStore: () => void = () => undefined

let mupdfReady: Promise<void> | null = null

export function initializeMuPdf(): Promise<void> {
  if (!mupdfReady) {
    mupdfReady = import('mupdf')
      .then((module) => {
        mupdf = module.default
        emptyStore = module.emptyStore
      })
      .catch((error) => {
        // 一次性打包/CDN 失败不应永久污染：复位为未初始化状态，让下一请求重新 import。
        // 同时抛出专用错误码，与文档级错误区分。
        mupdfReady = null
        throw new PdfWorkerError(
          'mupdf-load-failed',
          error instanceof Error ? error.message : 'Could not load the MuPDF module',
        )
      })
  }
  return mupdfReady
}

export function copyArrayBuffer(bytes: Uint8Array<ArrayBufferLike>): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

export function requireAuthenticated(state: OpenDocumentState): void {
  if (!state.authenticated) {
    throw new PdfWorkerError('password-required', 'The PDF password is required')
  }
}
