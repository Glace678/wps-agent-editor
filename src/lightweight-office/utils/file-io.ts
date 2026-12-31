import { desktopApi, toUint8Array } from '@/platform'
import { extensionOf, pathKey } from '@/lib/path'
import { isCodeFile } from '@/lib/code-languages'
import {
  PREPARED_FILE_CACHE_BUDGETS,
  resolveCacheBudget,
} from '@/lib/memory-tier'
import { onFileMutation, registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'

export const WORD_FILE_EXTENSIONS = Object.freeze(['docx', 'doc', 'odt'])
export const SPREADSHEET_FILE_EXTENSIONS = Object.freeze(['xlsx', 'xls', 'csv', 'ods'])
export const PRESENTATION_FILE_EXTENSIONS = Object.freeze(['pptx', 'ppt', 'odp'])
export const PDF_FILE_EXTENSIONS = Object.freeze(['pdf'])
export const TEXT_FILE_EXTENSIONS = Object.freeze(['txt', 'md', 'markdown', 'log'])
export const IMAGE_FILE_EXTENSIONS = Object.freeze([
  'png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'heic', 'ico', 'tif', 'tiff',
])

export function isImageFile(filePath: string): boolean {
  const ext = getExtension(filePath)
  return IMAGE_FILE_EXTENSIONS.includes(ext)
}

export function toArrayBuffer(data: Uint8Array): ArrayBuffer {
  const bytes = toUint8Array(data)
  // Zero-copy fast path when the view owns a standalone ArrayBuffer (never a SharedArrayBuffer).
  if (
    bytes.byteOffset === 0
    && bytes.byteLength === bytes.buffer.byteLength
    && bytes.buffer instanceof ArrayBuffer
  ) {
    return bytes.buffer
  }
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

type PreparedCacheKind = 'word' | 'presentation' | 'spreadsheet' | 'binary'

interface FileStatSignature {
  size: number
  modifiedAt: number
}

interface PreparedCacheEntry {
  pathId: string
  size: number
  modifiedAt: number
  payloadBytes: number
  bytes: number
  lastAccessedAt: number
  value: unknown
}

const preparedFileCache = new Map<string, PreparedCacheEntry>()
let preparedFileCacheBytes = 0
let invalidationEpoch = 0

function currentPreparedCacheBudget() {
  const budget = resolveCacheBudget(PREPARED_FILE_CACHE_BUDGETS)
  return {
    maxEntries: budget.maxEntries,
    maxBytes: budget.maxBytes,
    maxEntryBytes: budget.maxEntryBytes ?? budget.maxBytes,
  }
}

function getCachedEntryByteLength(value: unknown): number {
  if (value instanceof Uint8Array) return value.byteLength
  if (value instanceof ArrayBuffer) return value.byteLength
  if (typeof value === 'object' && value !== null) {
    // Check `bytes` before `buffer` so cache validation never triggers a lazy `buffer` getter.
    if ('bytes' in value && (value as { bytes: unknown }).bytes instanceof Uint8Array) {
      return (value as { bytes: Uint8Array }).bytes.byteLength
    }
    if ('buffer' in value && (value as { buffer: unknown }).buffer instanceof ArrayBuffer) {
      return (value as { buffer: ArrayBuffer }).buffer.byteLength
    }
  }
  return -1
}

function preparedCacheKey(kind: PreparedCacheKind, filePath: string): string {
  return `${kind}:${pathKey(filePath)}`
}

async function tryStatFile(filePath: string): Promise<FileStatSignature | null> {
  try {
    const stat = await desktopApi.files.stat(filePath)
    if (
      !stat?.exists
      || typeof stat.size !== 'number'
      || typeof stat.modifiedAt !== 'number'
    ) {
      return null
    }
    return { size: stat.size, modifiedAt: stat.modifiedAt }
  } catch {
    return null
  }
}

function hasConsistentStat(
  statBefore: FileStatSignature | null,
  statAfter: FileStatSignature | null,
): statAfter is FileStatSignature {
  return (
    statBefore !== null
    && statAfter !== null
    && statBefore.size === statAfter.size
    && statBefore.modifiedAt === statAfter.modifiedAt
  )
}

function deletePreparedEntry(key: string): void {
  const existing = preparedFileCache.get(key)
  if (!existing) return
  preparedFileCache.delete(key)
  preparedFileCacheBytes = Math.max(0, preparedFileCacheBytes - existing.bytes)
}

function getValidatedPreparedEntry<T>(
  key: string,
  stat: FileStatSignature | null,
): T | null {
  const entry = preparedFileCache.get(key)
  if (!entry) return null
  if (
    !stat
    || entry.size !== stat.size
    || entry.modifiedAt !== stat.modifiedAt
    || getCachedEntryByteLength(entry.value) !== entry.payloadBytes
  ) {
    deletePreparedEntry(key)
    return null
  }
  // Refresh LRU recency and idle timestamp.
  entry.lastAccessedAt = Date.now()
  preparedFileCache.delete(key)
  preparedFileCache.set(key, entry)
  return entry.value as T
}

function putPreparedEntry(
  key: string,
  filePath: string,
  stat: FileStatSignature | null,
  bytes: number,
  value: unknown,
): void {
  const budget = currentPreparedCacheBudget()
  if (!stat || bytes <= 0 || bytes > budget.maxEntryBytes || bytes > budget.maxBytes) return
  deletePreparedEntry(key)
  while (
    preparedFileCache.size >= budget.maxEntries
    || preparedFileCacheBytes + bytes > budget.maxBytes
  ) {
    const oldestKey = preparedFileCache.keys().next().value
    if (oldestKey === undefined) break
    deletePreparedEntry(oldestKey)
  }
  preparedFileCache.set(key, {
    pathId: pathKey(filePath),
    size: stat.size,
    modifiedAt: stat.modifiedAt,
    payloadBytes: bytes,
    bytes,
    lastAccessedAt: Date.now(),
    value,
  })
  preparedFileCacheBytes += bytes
}

function accountPreparedEntryExtraBytes(
  key: string,
  value: unknown,
  extraBytes: number,
): void {
  if (extraBytes <= 0) {
    return
  }
  const entry = preparedFileCache.get(key)
  if (!entry || entry.value !== value) {
    return
  }
  entry.bytes += extraBytes
  preparedFileCacheBytes += extraBytes
  const budget = currentPreparedCacheBudget()
  if (entry.bytes > budget.maxEntryBytes || entry.bytes > budget.maxBytes) {
    deletePreparedEntry(key)
    return
  }
  while (preparedFileCacheBytes > budget.maxBytes) {
    let candidateKey: string | undefined
    for (const cacheKey of preparedFileCache.keys()) {
      if (cacheKey !== key) {
        candidateKey = cacheKey
        break
      }
    }
    if (candidateKey === undefined) {
      deletePreparedEntry(key)
      break
    }
    deletePreparedEntry(candidateKey)
  }
}

export function evictIdlePreparedFileCache(maxAgeMs: number, now: number = Date.now()): number {
  let evicted = 0
  for (const [key, entry] of [...preparedFileCache.entries()]) {
    if (now - entry.lastAccessedAt >= maxAgeMs) {
      deletePreparedEntry(key)
      evicted += 1
    }
  }
  return evicted
}

export function clearPreparedFileCache(): void {
  invalidationEpoch += 1
  preparedFileCache.clear()
  preparedFileCacheBytes = 0
}

export function getPreparedFileCacheStats(): { entries: number; bytes: number } {
  return { entries: preparedFileCache.size, bytes: preparedFileCacheBytes }
}

registerCacheEvictionParticipant({
  id: 'preparedFileCache',
  evictIdle: evictIdlePreparedFileCache,
  clear: clearPreparedFileCache,
})

type PreparedFileCacheInvalidateListener = (filePath?: string) => void
const preparedFileCacheInvalidateListeners = new Set<PreparedFileCacheInvalidateListener>()

export function onPreparedFileCacheInvalidate(
  listener: PreparedFileCacheInvalidateListener,
): () => void {
  preparedFileCacheInvalidateListeners.add(listener)
  return () => {
    preparedFileCacheInvalidateListeners.delete(listener)
  }
}

export function invalidatePreparedFileCache(filePath?: string): void {
  invalidationEpoch += 1
  if (!filePath) {
    preparedFileCache.clear()
    preparedFileCacheBytes = 0
  } else {
    const target = pathKey(filePath)
    for (const [key, entry] of [...preparedFileCache.entries()]) {
      if (entry.pathId === target) {
        deletePreparedEntry(key)
      }
    }
  }
  for (const listener of preparedFileCacheInvalidateListeners) {
    listener(filePath)
  }
}

onFileMutation((filePath) => {
  invalidatePreparedFileCache(filePath)
})

export interface ReadFileOptions {
  /**
   * Opt in to a fresh mutable / transferable buffer copy.
   * By default, readers return shared read-only views/buffers with zero copy.
   */
  clone?: boolean
  /**
   * Bypass the frontend `preparedFileCache` (neither reading from nor writing to it).
   * Useful for Word payloads already cached in Rust `PrepareCache`.
   */
  skipCache?: boolean
  /**
   * Optional per-read upper bound (in bytes) for caching into `preparedFileCache`.
   * Tightens the cache admission ceiling to `Math.min(budget.maxEntryBytes, maxCacheEntryBytes)`.
   */
  maxCacheEntryBytes?: number
}

export interface PresentationFileBuffer {
  /** Zero-copy read-only byte view (may share a WAE1 backing ArrayBuffer with non-zero byteOffset). */
  readonly bytes: Uint8Array
  /** Compatibility ArrayBuffer; lazily materialized on first access if `bytes` is a non-standalone view. */
  buffer: ArrayBuffer
  convertedFromLegacy: boolean
  converter: 'libreoffice' | 'powerpoint' | 'wps' | null
  normalizedWmfCount: number
}

export interface WordFileBuffer {
  /** Zero-copy read-only byte view (may share a WAE1 backing ArrayBuffer with non-zero byteOffset). */
  readonly bytes: Uint8Array
  /** Compatibility ArrayBuffer; lazily materialized on first access if `bytes` is a non-standalone view. */
  buffer: ArrayBuffer
  convertedFromLegacy: boolean
  converter: 'libreoffice' | 'word' | 'wps' | null
  nativeConversionFailed: boolean
  normalizedLegacyImageCount: number
  normalizedTableCount: number
  removedUnderlineRunCount: number
}

function withLazyBuffer<T extends { readonly bytes: Uint8Array }>(
  entry: T,
  onMaterialize?: (extraBytes: number) => void,
): T & { buffer: ArrayBuffer } {
  let materialized: ArrayBuffer | null = null
  let accountedExtraBytes = 0
  Object.defineProperty(entry, 'buffer', {
    enumerable: true,
    configurable: true,
    get(): ArrayBuffer {
      if (materialized === null || materialized.byteLength !== entry.bytes.byteLength) {
        materialized = toArrayBuffer(entry.bytes)
        if (materialized !== entry.bytes.buffer) {
          const delta = materialized.byteLength - accountedExtraBytes
          if (delta > 0) {
            accountedExtraBytes = materialized.byteLength
            if (onMaterialize) {
              onMaterialize(delta)
            }
          }
        }
      }
      return materialized
    },
  })
  return entry as T & { buffer: ArrayBuffer }
}

function cloneWordFileBuffer(source: WordFileBuffer): WordFileBuffer {
  const clonedBytes = source.bytes.slice()
  return {
    bytes: clonedBytes,
    buffer: clonedBytes.buffer,
    convertedFromLegacy: source.convertedFromLegacy,
    converter: source.converter,
    nativeConversionFailed: source.nativeConversionFailed,
    normalizedLegacyImageCount: source.normalizedLegacyImageCount,
    normalizedTableCount: source.normalizedTableCount,
    removedUnderlineRunCount: source.removedUnderlineRunCount,
  }
}

function clonePresentationFileBuffer(source: PresentationFileBuffer): PresentationFileBuffer {
  const clonedBytes = source.bytes.slice()
  return {
    bytes: clonedBytes,
    buffer: clonedBytes.buffer,
    convertedFromLegacy: source.convertedFromLegacy,
    converter: source.converter,
    normalizedWmfCount: source.normalizedWmfCount,
  }
}

export async function readWordBuffer(
  filePath: string,
  options?: ReadFileOptions,
): Promise<WordFileBuffer> {
  const clone = options?.clone === true
  const skipCache = options?.skipCache === true
  const key = preparedCacheKey('word', filePath)
  if (!skipCache && preparedFileCache.has(key)) {
    const stat = await tryStatFile(filePath)
    const cached = getValidatedPreparedEntry<WordFileBuffer>(key, stat)
    if (cached) {
      return clone ? cloneWordFileBuffer(cached) : cached
    }
  }
  const epoch = invalidationEpoch
  const statBefore = skipCache ? null : await tryStatFile(filePath)
  const result = await desktopApi.documents.prepareWord(filePath)
  const bytes = toUint8Array(result.data)
  const wordBuffer: WordFileBuffer = withLazyBuffer(
    {
      bytes,
      convertedFromLegacy: result.convertedFromLegacy,
      converter: result.converter,
      nativeConversionFailed: result.nativeConversionFailed,
      normalizedLegacyImageCount: result.normalizedLegacyImageCount,
      normalizedTableCount: result.normalizedTableCount,
      removedUnderlineRunCount: result.removedUnderlineRunCount,
    },
    (extraBytes) => {
      accountPreparedEntryExtraBytes(key, wordBuffer, extraBytes)
    },
  )
  if (!skipCache) {
    const statAfter = epoch === invalidationEpoch && statBefore ? await tryStatFile(filePath) : null
    const budget = currentPreparedCacheBudget()
    if (
      epoch === invalidationEpoch
      && hasConsistentStat(statBefore, statAfter)
      && bytes.byteLength > 0
      && bytes.byteLength <= budget.maxEntryBytes
    ) {
      putPreparedEntry(key, filePath, statAfter, bytes.byteLength, wordBuffer)
    }
  }
  return clone ? cloneWordFileBuffer(wordBuffer) : wordBuffer
}

/** 零拷贝读取 Word 文档字节视图；仅在显式 `{ clone: true }` 时分配独立可变/可转移副本 */
export async function readWordBytes(
  filePath: string,
  options?: ReadFileOptions,
): Promise<Uint8Array> {
  const wordBuffer = await readWordBuffer(filePath, options)
  return wordBuffer.bytes
}

export async function readPresentationBuffer(
  filePath: string,
  options?: ReadFileOptions,
): Promise<PresentationFileBuffer> {
  const clone = options?.clone === true
  const key = preparedCacheKey('presentation', filePath)
  if (preparedFileCache.has(key)) {
    const stat = await tryStatFile(filePath)
    const cached = getValidatedPreparedEntry<PresentationFileBuffer>(key, stat)
    if (cached) {
      return clone ? clonePresentationFileBuffer(cached) : cached
    }
  }
  const epoch = invalidationEpoch
  const statBefore = await tryStatFile(filePath)
  const result = await desktopApi.documents.preparePresentation(filePath)
  const bytes = toUint8Array(result.data)
  const presentationBuffer: PresentationFileBuffer = withLazyBuffer(
    {
      bytes,
      convertedFromLegacy: result.convertedFromLegacy,
      converter: result.converter,
      normalizedWmfCount: result.normalizedWmfCount,
    },
    (extraBytes) => {
      accountPreparedEntryExtraBytes(key, presentationBuffer, extraBytes)
    },
  )
  const statAfter = epoch === invalidationEpoch && statBefore ? await tryStatFile(filePath) : null
  const budget = currentPreparedCacheBudget()
  if (
    epoch === invalidationEpoch
    && hasConsistentStat(statBefore, statAfter)
    && bytes.byteLength > 0
    && bytes.byteLength <= budget.maxEntryBytes
  ) {
    putPreparedEntry(key, filePath, statAfter, bytes.byteLength, presentationBuffer)
  }
  return clone ? clonePresentationFileBuffer(presentationBuffer) : presentationBuffer
}

/** 零拷贝读取演示文稿字节视图；仅在显式 `{ clone: true }` 时分配独立可变/可转移副本 */
export async function readPresentationBytes(
  filePath: string,
  options?: ReadFileOptions,
): Promise<Uint8Array> {
  const presentationBuffer = await readPresentationBuffer(filePath, options)
  return presentationBuffer.bytes
}

/**
 * A native prepare cannot be cancelled once invoked. Publish its result only
 * for the request whose renderer effect is still active, even when a newer
 * effect opens the same path again.
 */
export async function prepareCurrentPresentation(
  filePath: string,
  signal: AbortSignal,
  publish: (buffer: ArrayBuffer, path: string) => void,
  read: (path: string) => Promise<Pick<PresentationFileBuffer, 'buffer'>> = readPresentationBuffer,
): Promise<ArrayBuffer | null> {
  if (signal.aborted) return null
  const { buffer } = await read(filePath)
  if (signal.aborted) return null
  publish(buffer, filePath)
  return buffer
}

/**
 * Default file-size threshold above which spreadsheet Worker transfers bypass
 * `preparedFileCache` (`{ skipCache: true }`) to avoid holding two large copies
 * in memory at once.
 */
export const DEFAULT_LARGE_SPREADSHEET_TRANSFER_BYTES = 2 * 1024 * 1024

export interface ReadSpreadsheetTransferableOptions {
  knownSizeBytes?: number
  largeFileThresholdBytes?: number
}

function getPreparedEntryBackingBuffer(value: unknown): ArrayBufferLike | null {
  if (value instanceof ArrayBuffer) {
    return value
  }
  if (value instanceof Uint8Array) {
    return value.buffer
  }
  if (typeof value === 'object' && value !== null && 'bytes' in value) {
    const entryBytes = (value as { bytes: unknown }).bytes
    if (entryBytes instanceof Uint8Array) {
      return entryBytes.buffer
    }
  }
  return null
}

/**
 * Returns true if `buffer` is currently the backing ArrayBuffer of any entry in
 * `preparedFileCache`. Transferring such a buffer to a Web Worker would detach
 * the cached entry (`byteLength === 0`).
 */
export function isPreparedFileCacheBuffer(buffer: ArrayBuffer): boolean {
  for (const entry of preparedFileCache.values()) {
    if (getPreparedEntryBackingBuffer(entry.value) === buffer) {
      return true
    }
  }
  return false
}

/**
 * Runtime ownership guard: refuses to transfer an `ArrayBuffer` that is still
 * shared with `preparedFileCache`.
 */
export function assertTransferableBufferNotCached(buffer: ArrayBuffer): void {
  if (isPreparedFileCacheBuffer(buffer)) {
    throw new Error('Refusing to transfer a shared ArrayBuffer owned by preparedFileCache')
  }
}

/** 零拷贝读取电子表格字节视图；CSV 走原始文件读取，其余经由 prepareSpreadsheet 并以 Uint8Array 视图缓存 */
export async function readSpreadsheetBytes(
  filePath: string,
  options?: ReadFileOptions,
): Promise<Uint8Array> {
  const extension = getExtension(filePath)
  if (extension === 'csv') {
    return readFileBytes(filePath, options)
  }
  const clone = options?.clone === true
  const skipCache = options?.skipCache === true
  const key = preparedCacheKey('spreadsheet', filePath)
  if (!skipCache && preparedFileCache.has(key)) {
    const stat = await tryStatFile(filePath)
    const cached = getValidatedPreparedEntry<Uint8Array>(key, stat)
    if (cached) {
      if (clone) {
        return cached.slice()
      }
      return new Uint8Array(cached.buffer, cached.byteOffset, cached.byteLength)
    }
  }
  const epoch = invalidationEpoch
  const statBefore = skipCache ? null : await tryStatFile(filePath)
  const bytes = toUint8Array(await desktopApi.documents.prepareSpreadsheet(filePath))
  let storedInCache = false
  if (!skipCache) {
    const statAfter = epoch === invalidationEpoch && statBefore ? await tryStatFile(filePath) : null
    const budget = currentPreparedCacheBudget()
    const rawMaxCacheEntryBytes = options?.maxCacheEntryBytes
    const effectiveMaxEntryBytes = (
      typeof rawMaxCacheEntryBytes === 'number'
      && Number.isFinite(rawMaxCacheEntryBytes)
    )
      ? Math.min(budget.maxEntryBytes, Math.max(0, rawMaxCacheEntryBytes))
      : budget.maxEntryBytes
    if (
      epoch === invalidationEpoch
      && hasConsistentStat(statBefore, statAfter)
      && bytes.byteLength > 0
      && bytes.byteLength <= effectiveMaxEntryBytes
    ) {
      putPreparedEntry(key, filePath, statAfter, bytes.byteLength, bytes)
      storedInCache = true
    }
  }
  if (clone && storedInCache) {
    return bytes.slice()
  }
  if (clone) {
    return bytes
  }
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

/** Read XLSX directly or convert XLS/ODS through an available system Office suite. */
export async function readSpreadsheetBuffer(
  filePath: string,
  options?: ReadFileOptions,
): Promise<ArrayBuffer> {
  const bytes = await readSpreadsheetBytes(filePath, options)
  return toArrayBuffer(bytes)
}

/**
 * Read a spreadsheet into an exclusively owned `ArrayBuffer` safe for
 * `Worker.postMessage(..., [buffer])` transfer:
 * - Small/medium files reuse `preparedFileCache` and clone a fresh transferable copy (`{ clone: true }`).
 * - Large files bypass `preparedFileCache` (`{ skipCache: true }` when `knownSizeBytes` is supplied,
 *   or via `maxCacheEntryBytes` when reading without a prior `stat`) to avoid double residency and extra copies.
 */
export async function readSpreadsheetTransferableBuffer(
  filePath: string,
  options?: ReadSpreadsheetTransferableOptions,
): Promise<ArrayBuffer> {
  const budget = currentPreparedCacheBudget()
  const configuredThreshold = options?.largeFileThresholdBytes ?? DEFAULT_LARGE_SPREADSHEET_TRANSFER_BYTES
  const effectiveThreshold = Math.min(Math.max(0, configuredThreshold), budget.maxEntryBytes)
  const knownSize = options?.knownSizeBytes
  const shouldSkipCache = typeof knownSize === 'number'
    && Number.isFinite(knownSize)
    && knownSize > effectiveThreshold
  const buffer = shouldSkipCache
    ? await readSpreadsheetBuffer(filePath, { skipCache: true })
    : await readSpreadsheetBuffer(filePath, {
      clone: true,
      maxCacheEntryBytes: effectiveThreshold,
    })
  assertTransferableBufferNotCached(buffer)
  return buffer
}

/** 读取文件为 ArrayBuffer（主进程已改为二进制传输，不再走 base64） */
export async function readFileBuffer(
  filePath: string,
  options?: ReadFileOptions,
): Promise<ArrayBuffer> {
  const bytes = await readFileBytes(filePath, options)
  return toArrayBuffer(bytes)
}

/** 读取为共享只读 Uint8Array 视图，仅在显式 `{ clone: true }` 时分配可变/可转移副本 */
export async function readFileBytes(
  filePath: string,
  options?: ReadFileOptions,
): Promise<Uint8Array> {
  const clone = options?.clone === true
  const skipCache = options?.skipCache === true
  const key = preparedCacheKey('binary', filePath)
  if (!skipCache && preparedFileCache.has(key)) {
    const stat = await tryStatFile(filePath)
    const cached = getValidatedPreparedEntry<Uint8Array>(key, stat)
    if (cached) {
      if (clone) {
        return cached.slice()
      }
      return new Uint8Array(cached.buffer, cached.byteOffset, cached.byteLength)
    }
  }
  const epoch = invalidationEpoch
  const statBefore = skipCache ? null : await tryStatFile(filePath)
  const bytes = toUint8Array(await desktopApi.documents.readFile(filePath))
  if (!skipCache) {
    const statAfter = epoch === invalidationEpoch && statBefore ? await tryStatFile(filePath) : null
    const budget = currentPreparedCacheBudget()
    if (
      epoch === invalidationEpoch
      && hasConsistentStat(statBefore, statAfter)
      && bytes.byteLength === statAfter.size
      && bytes.byteLength > 0
      && bytes.byteLength <= budget.maxEntryBytes
    ) {
      putPreparedEntry(key, filePath, statAfter, bytes.byteLength, bytes)
    }
  }
  if (clone) {
    return bytes.slice()
  }
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

export async function saveFileBuffer(
  filePath: string,
  data: ArrayBuffer | Uint8Array,
  options?: import('@/types/desktop-api').SaveDocumentOptions,
): Promise<void> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  await desktopApi.documents.saveBinary(filePath, bytes, options)
  invalidatePreparedFileCache(filePath)
}

/** 从完整路径安全提取扩展名（不含点、小写）；逻辑单一出处在 @/lib/path。extensionOf 对无扩展名/隐藏文件返回 ''。 */
export function getExtension(filePath: string): string {
  return extensionOf(filePath)
}

export function getDocKind(filePath: string): 'word' | 'excel' | 'slide' | 'pdf' | 'text' | 'code' | 'unknown' {
  const ext = getExtension(filePath)
  // SuperDoc 编辑 OOXML；旧格式先由 Rust 调用系统 Office 转换器生成 OOXML。
  if (WORD_FILE_EXTENSIONS.includes(ext)) return 'word'
  if (SPREADSHEET_FILE_EXTENSIONS.includes(ext)) return 'excel'
  if (PRESENTATION_FILE_EXTENSIONS.includes(ext)) return 'slide'
  if (PDF_FILE_EXTENSIONS.includes(ext)) return 'pdf'
  if (isCodeFile(filePath)) return 'code'
  if (TEXT_FILE_EXTENSIONS.includes(ext)) return 'text'
  return 'unknown'
}
