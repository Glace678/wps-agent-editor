import { desktopApi, toUint8Array } from '@/platform'
import { extensionOf, pathKey } from '@/lib/path'
import {
  CODE_FILE_EXTENSIONS,
  CODE_SPECIAL_FILE_NAMES,
  isCodeFile,
} from '@/lib/code-languages'

export const WORD_FILE_EXTENSIONS = Object.freeze(['docx', 'doc', 'odt'])
export const SPREADSHEET_FILE_EXTENSIONS = Object.freeze(['xlsx', 'xls', 'csv', 'ods'])
export const PRESENTATION_FILE_EXTENSIONS = Object.freeze(['pptx', 'ppt', 'odp'])
export const PDF_FILE_EXTENSIONS = Object.freeze(['pdf'])
export const TEXT_FILE_EXTENSIONS = Object.freeze(['txt', 'md', 'markdown', 'log'])
export const IMAGE_FILE_EXTENSIONS = Object.freeze([
  'png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'heic', 'ico', 'tif', 'tiff',
])

/** Every extension and special filename routed to an editor by getDocKind. */
export const SUPPORTED_FILE_EXTENSIONS = Object.freeze([
  ...WORD_FILE_EXTENSIONS,
  ...SPREADSHEET_FILE_EXTENSIONS,
  ...PRESENTATION_FILE_EXTENSIONS,
  ...PDF_FILE_EXTENSIONS,
  ...TEXT_FILE_EXTENSIONS,
  ...CODE_FILE_EXTENSIONS,
].filter((extension, index, extensions) => extensions.indexOf(extension) === index))

export function isImageFile(filePath: string): boolean {
  const ext = getExtension(filePath)
  return IMAGE_FILE_EXTENSIONS.includes(ext)
}

export const SUPPORTED_SPECIAL_FILE_NAMES = CODE_SPECIAL_FILE_NAMES

function toArrayBuffer(data: Uint8Array): ArrayBuffer {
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
  bytes: number
  value: unknown
}

const MAX_PREPARED_CACHE_ENTRIES = 6
const MAX_PREPARED_CACHE_BYTES = 48 * 1024 * 1024
const MAX_PREPARED_ENTRY_BYTES = 24 * 1024 * 1024

const preparedFileCache = new Map<string, PreparedCacheEntry>()
let preparedFileCacheBytes = 0
let invalidationEpoch = 0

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
  if (!stat || entry.size !== stat.size || entry.modifiedAt !== stat.modifiedAt) {
    deletePreparedEntry(key)
    return null
  }
  // Refresh LRU recency.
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
  if (!stat || bytes <= 0 || bytes > MAX_PREPARED_ENTRY_BYTES) return
  deletePreparedEntry(key)
  while (
    preparedFileCache.size >= MAX_PREPARED_CACHE_ENTRIES
    || preparedFileCacheBytes + bytes > MAX_PREPARED_CACHE_BYTES
  ) {
    const oldestKey = preparedFileCache.keys().next().value
    if (oldestKey === undefined) break
    deletePreparedEntry(oldestKey)
  }
  preparedFileCache.set(key, {
    pathId: pathKey(filePath),
    size: stat.size,
    modifiedAt: stat.modifiedAt,
    bytes,
    value,
  })
  preparedFileCacheBytes += bytes
}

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

export interface PresentationFileBuffer {
  buffer: ArrayBuffer
  convertedFromLegacy: boolean
  converter: 'libreoffice' | 'powerpoint' | 'wps' | null
  normalizedWmfCount: number
}

export interface WordFileBuffer {
  buffer: ArrayBuffer
  convertedFromLegacy: boolean
  converter: 'libreoffice' | 'word' | 'wps' | null
  nativeConversionFailed: boolean
  normalizedLegacyImageCount: number
  normalizedTableCount: number
  removedUnderlineRunCount: number
}

export async function readWordBuffer(filePath: string): Promise<WordFileBuffer> {
  const key = preparedCacheKey('word', filePath)
  if (preparedFileCache.has(key)) {
    const stat = await tryStatFile(filePath)
    const cached = getValidatedPreparedEntry<WordFileBuffer>(key, stat)
    if (cached) {
      return { ...cached, buffer: cached.buffer.slice(0) }
    }
  }
  const epoch = invalidationEpoch
  const statPromise = tryStatFile(filePath)
  const result = await desktopApi.documents.prepareWord(filePath)
  const buffer = toArrayBuffer(result.data)
  const wordBuffer: WordFileBuffer = {
    buffer,
    convertedFromLegacy: result.convertedFromLegacy,
    converter: result.converter,
    nativeConversionFailed: result.nativeConversionFailed,
    normalizedLegacyImageCount: result.normalizedLegacyImageCount,
    normalizedTableCount: result.normalizedTableCount,
    removedUnderlineRunCount: result.removedUnderlineRunCount,
  }
  const stat = await statPromise
  if (epoch === invalidationEpoch && stat && buffer.byteLength <= MAX_PREPARED_ENTRY_BYTES) {
    putPreparedEntry(key, filePath, stat, buffer.byteLength, {
      ...wordBuffer,
      buffer: buffer.slice(0),
    })
  }
  return wordBuffer
}

export interface ReadPresentationBufferOptions {
  /** Store a cached entry in preparedFileCache. Defaults to true. */
  cache?: boolean
}

export async function readPresentationBuffer(
  filePath: string,
  options?: ReadPresentationBufferOptions,
): Promise<PresentationFileBuffer> {
  const shouldCache = options?.cache !== false
  const key = preparedCacheKey('presentation', filePath)
  if (preparedFileCache.has(key)) {
    const stat = await tryStatFile(filePath)
    const cached = getValidatedPreparedEntry<PresentationFileBuffer>(key, stat)
    if (cached) {
      return { ...cached }
    }
  }
  const epoch = invalidationEpoch
  const statPromise = shouldCache ? tryStatFile(filePath) : null
  const result = await desktopApi.documents.preparePresentation(filePath)
  const buffer = toArrayBuffer(result.data)
  const presentationBuffer: PresentationFileBuffer = {
    buffer,
    convertedFromLegacy: result.convertedFromLegacy,
    converter: result.converter,
    normalizedWmfCount: result.normalizedWmfCount,
  }
  if (shouldCache && statPromise) {
    const stat = await statPromise
    if (epoch === invalidationEpoch && stat && buffer.byteLength <= MAX_PREPARED_ENTRY_BYTES) {
      putPreparedEntry(key, filePath, stat, buffer.byteLength, presentationBuffer)
    }
  }
  return presentationBuffer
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
  read: (path: string) => Promise<Pick<PresentationFileBuffer, 'buffer'>> = (path) =>
    readPresentationBuffer(path, { cache: false }),
): Promise<ArrayBuffer | null> {
  if (signal.aborted) return null
  const { buffer } = await read(filePath)
  if (signal.aborted) return null
  publish(buffer, filePath)
  return buffer
}

/** Read XLSX directly or convert XLS/ODS through an available system Office suite. */
export async function readSpreadsheetBuffer(filePath: string): Promise<ArrayBuffer> {
  const extension = getExtension(filePath)
  if (extension === 'csv') return readFileBuffer(filePath)
  const key = preparedCacheKey('spreadsheet', filePath)
  if (preparedFileCache.has(key)) {
    const stat = await tryStatFile(filePath)
    const cached = getValidatedPreparedEntry<ArrayBuffer>(key, stat)
    if (cached) return cached.slice(0)
  }
  const epoch = invalidationEpoch
  const statPromise = tryStatFile(filePath)
  const buffer = toArrayBuffer(await desktopApi.documents.prepareSpreadsheet(filePath))
  const stat = await statPromise
  if (epoch === invalidationEpoch && stat && buffer.byteLength <= MAX_PREPARED_ENTRY_BYTES) {
    putPreparedEntry(key, filePath, stat, buffer.byteLength, buffer.slice(0))
  }
  return buffer
}

/** 读取文件为 ArrayBuffer（主进程已改为二进制传输，不再走 base64） */
export async function readFileBuffer(filePath: string): Promise<ArrayBuffer> {
  const key = preparedCacheKey('binary', filePath)
  if (preparedFileCache.has(key)) {
    const stat = await tryStatFile(filePath)
    const cached = getValidatedPreparedEntry<ArrayBuffer>(key, stat)
    if (cached) return cached.slice(0)
  }
  const epoch = invalidationEpoch
  const statPromise = tryStatFile(filePath)
  const buffer = toArrayBuffer(await desktopApi.documents.readFile(filePath))
  const stat = await statPromise
  if (epoch === invalidationEpoch && stat && buffer.byteLength <= MAX_PREPARED_ENTRY_BYTES) {
    putPreparedEntry(key, filePath, stat, buffer.byteLength, buffer.slice(0))
  }
  return buffer
}

/** 读取为 Uint8Array，适合直接交给 pdf.js / MuPDF 等库 */
export async function readFileBytes(filePath: string): Promise<Uint8Array> {
  const key = preparedCacheKey('binary', filePath)
  if (preparedFileCache.has(key)) {
    const stat = await tryStatFile(filePath)
    const cached = getValidatedPreparedEntry<ArrayBuffer>(key, stat)
    if (cached) return new Uint8Array(cached.slice(0))
  }
  const epoch = invalidationEpoch
  const statPromise = tryStatFile(filePath)
  const data = await desktopApi.documents.readFile(filePath)
  const buffer = toArrayBuffer(data)
  const stat = await statPromise
  if (epoch === invalidationEpoch && stat && buffer.byteLength <= MAX_PREPARED_ENTRY_BYTES) {
    putPreparedEntry(key, filePath, stat, buffer.byteLength, buffer.slice(0))
  }
  return new Uint8Array(buffer)
}

export async function saveFileBuffer(filePath: string, buffer: ArrayBuffer): Promise<void> {
  await desktopApi.documents.saveBinary(filePath, new Uint8Array(buffer))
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
