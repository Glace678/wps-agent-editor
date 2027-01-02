
import type { PdfAnnotationRecord, PdfFontDescriptor } from './mupdf-protocol'
import { PdfFontLruCache } from './worker/font-cache'

type MuPdfApi = typeof import('mupdf').default

export type CachedMuPdfFont = InstanceType<typeof mupdf.Font>

export interface OpenDocumentState {
  documentId: string
  document: InstanceType<typeof mupdf.PDFDocument>
  encrypted: boolean
  authenticated: boolean
  /** Retained strictly in worker RAM for scratch-copy font subsetting on save; cleared on dispose. */
  password?: string
  journalEnabled: boolean
  /**
   * Journal position corresponding to the last saved state, or `null` when
   * edits exist prior to a mid-session checkpoint or diverged undo branch so `dirty` remains `true`.
   */
  savedJournalPosition?: number | null
  /** Monotonic epoch incremented on journal checkpoints and undo-branch divergence. */
  journalEpoch?: number
  maxJournalSteps?: number
  saveCheckpointJournalSteps?: number
  /** Active batch nesting depth; while > 0 automatic journal checkpoints are deferred until endBatch. */
  journalCheckpointDeferDepth?: number
  /** True while an outer compound MuPDF journal operation is open for the active batch. */
  journalBatchOperationOpen?: boolean
  /** Journal position recorded when the outermost batch began. */
  journalBatchStartPosition?: number
  /**
   * Logical upper bound on redoable journal position after a rolled-back batch.
   * Clamps `canRedo` and `redo` until the next committed mutation natively truncates the tail.
   */
  maxJournalRedoPosition?: number | null
  fonts: PdfFontLruCache<CachedMuPdfFont>
  fontDescriptors: Map<string, PdfFontDescriptor>
  annotationsByPage?: Map<number, PdfAnnotationRecord[]>
  annotationPageById?: Map<string, number>
  /** Journal version snapshot when `annotationsByPage` was last synchronized. */
  annotationIndexVersion?: string
  /** Approximate byte length of the opened document plus merged/imported payloads. */
  documentByteLength?: number
  /** Cached document-wide selectable text probe state; invalidated on document mutations. */
  hasSelectableText?: 'unknown' | boolean
  /** Count of contiguous pages from index 0 already probed with no selectable text. */
  selectableTextProbedThroughPage?: number
}

export interface WorkerResult {
  result: unknown
  transfer?: Transferable[]
}

export interface LocatedAnnotation {
  page: InstanceType<typeof mupdf.PDFPage>
  annotation: InstanceType<typeof mupdf.PDFAnnotation>
  pageIndex: number
}

export class PdfWorkerError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

const WASM_MODULE_HOOK_KEY = '$libmupdf_wasm_Module'

interface MuPdfWasmModuleRef {
  HEAPU8?: Uint8Array
}

let wasmModuleRef: MuPdfWasmModuleRef | null = null
let shrinkStoreCallCount = 0

export let mupdf: MuPdfApi

export let emptyStore: () => void = () => undefined

export let shrinkStore: (percent: number) => boolean = () => false

export function trimStore(percent = 0): boolean {
  shrinkStoreCallCount += 1
  try {
    return Boolean(shrinkStore(percent))
  } catch (error) {
    console.warn('Could not shrink the shared MuPDF store', error)
    return false
  }
}

export function getShrinkStoreCalls(): number {
  return shrinkStoreCallCount
}

export function getWasmMemoryBytes(): number | null {
  const bytes = wasmModuleRef?.HEAPU8?.buffer?.byteLength
  return typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? bytes : null
}

let mupdfReady: Promise<void> | null = null

export function initializeMuPdf(): Promise<void> {
  if (!mupdfReady) {
    const scope = globalThis as Record<string, unknown>
    const existingHook = scope[WASM_MODULE_HOOK_KEY]
    if (existingHook && typeof existingHook === 'object') {
      wasmModuleRef = existingHook as MuPdfWasmModuleRef
    } else {
      wasmModuleRef = {}
      scope[WASM_MODULE_HOOK_KEY] = wasmModuleRef
    }
    mupdfReady = import('mupdf')
      .then((module) => {
        mupdf = module.default
        emptyStore = typeof module.emptyStore === 'function' ? module.emptyStore : () => undefined
        shrinkStore = typeof module.shrinkStore === 'function' ? module.shrinkStore : () => false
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

export function copyArrayBuffer(bytes: Uint8Array<ArrayBufferLike> | Uint8ClampedArray<ArrayBufferLike>): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

export function requireAuthenticated(state: OpenDocumentState): void {
  if (!state.authenticated) {
    throw new PdfWorkerError('password-required', 'The PDF password is required')
  }
}
