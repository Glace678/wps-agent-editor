/**
 * Regression suite for:
 * 1. Memory-tier cache budgets (low / medium / high via navigator.deviceMemory)
 * 2. Idle TTL and document.visibilitychange eviction across registered frontend caches
 * 3. Zero-copy default reads & opt-in cloning / detached-buffer safety in file-io.ts
 * 4. Source guards for App cache lifecycle and Monaco/PDF cache wiring
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AGENT_BRIDGE_SETTLED_CACHE_BUDGETS,
  CACHE_IDLE_TTL_MS,
  detectMemoryTier,
  getPptThumbnailLruCapacity,
  getXlsxPreservedPartsCacheMaxBytes,
  MONACO_MODEL_CACHE_BUDGETS,
  PDF_FONT_CACHE_BUDGETS,
  PPT_HISTORY_BUDGETS,
  PPT_MEDIA_CACHE_BUDGETS,
  PPT_THUMBNAIL_LRU_CAPACITY,
  PREPARED_FILE_CACHE_BUDGETS,
  resolveCacheBudget,
  XLSX_PRESERVED_PARTS_CACHE_MAX_BYTES,
  XLSX_WORKBOOK_CACHE_BUDGETS,
} from '../src/lib/memory-tier'
import {
  clearAllRegisteredCaches,
  DEFAULT_HIDDEN_EVICT_DELAY_MS,
  evictIdleCaches,
  getRegisteredCacheParticipantIds,
  installCacheVisibilityLifecycle,
} from '../src/lib/cache-lifecycle'
import {
  clearPreparedFileCache,
  evictIdlePreparedFileCache,
  getPreparedFileCacheStats,
  readFileBuffer,
  readFileBytes,
  readPresentationBuffer,
} from '../src/lightweight-office/utils/file-io'
import {
  resolvePresentationMediaCacheBudgetBytes,
  resolveThumbnailLruCapacity,
} from '../src/lightweight-office/utils/presentation-viewer-constants'
import { PresentationFileSession } from '../src/lightweight-office/utils/presentation-file-session'
import { registerPresentationCacheEviction } from '../src/lightweight-office/editors/use-presentation-slides'
import {
  canWorkbookCellCountFitInCache,
  clearWorkbookSheetsCache,
  estimateWorkbookSheetsBytes,
  getCachedWorkbookEntry,
  getWorkbookSheetsCacheEntryDiagnostics,
  getWorkbookSheetsCacheStats,
  setCachedWorkbookSheets,
} from '../src/lightweight-office/utils/xlsx-workbook-cache'
import {
  attachWorkbookMetadataToSheets,
  WORKBOOK_METADATA_CARRIER_KEY,
  type XlsxWorkbookMetadata,
} from '../src/lightweight-office/utils/xlsx-defined-names'
import {
  canPreservedPartsFitInCache,
  DEFAULT_MAX_PRESERVED_PARTS_BYTES,
  resolvePreservedPartsCacheMaxBytes,
} from '../src/lightweight-office/utils/xlsx-preserved-parts'
import type { Sheet } from '@fortune-sheet/core'
import { clearMeasureTextCache, getMeasureText, type Context as FortuneContext } from '@fortune-sheet/core'
import {
  clearExcelPickerWidthCache,
  getExcelPickerWidthCacheStats,
  measureExcelPickerTextWidth,
} from '../src/lightweight-office/utils/excel-picker-width'
import {
  createExcelHiddenEvictionController,
  releaseExcelCanvases,
} from '../src/lightweight-office/utils/excel-viewport-lifecycle'
import { createCachedFontReader } from '../src/lightweight-office/pdf/worker-font-transfer'
import { configureTauriBindings, desktopApi } from '../src/platform'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const readSource = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8')

function withDeviceMemory<T>(value: number | undefined, fn: () => T): T {
  const nav = globalThis.navigator as Navigator & { deviceMemory?: number }
  const prevDesc = Object.getOwnPropertyDescriptor(nav, 'deviceMemory')
  Object.defineProperty(nav, 'deviceMemory', {
    configurable: true,
    writable: true,
    value,
  })
  try {
    return fn()
  } finally {
    if (prevDesc) {
      Object.defineProperty(nav, 'deviceMemory', prevDesc)
    } else {
      delete nav.deviceMemory
    }
  }
}

async function withDeviceMemoryAsync<T>(value: number | undefined, fn: () => Promise<T>): Promise<T> {
  const nav = globalThis.navigator as Navigator & { deviceMemory?: number }
  const prevDesc = Object.getOwnPropertyDescriptor(nav, 'deviceMemory')
  Object.defineProperty(nav, 'deviceMemory', {
    configurable: true,
    writable: true,
    value,
  })
  try {
    return await fn()
  } finally {
    if (prevDesc) {
      Object.defineProperty(nav, 'deviceMemory', prevDesc)
    } else {
      delete nav.deviceMemory
    }
  }
}

async function main() {
  // 1. Memory-tier classification (aligned with Rust classify_memory_tier) & monotonic scaling.
  assert.equal(detectMemoryTier(0.5), 'low')
  assert.equal(detectMemoryTier(2), 'low')
  assert.equal(detectMemoryTier(4), 'low')
  assert.equal(detectMemoryTier(6), 'medium')
  assert.equal(detectMemoryTier(8), 'medium')
  assert.equal(detectMemoryTier(16), 'high')
  assert.equal(detectMemoryTier(undefined), 'medium')
  assert.equal(detectMemoryTier(null), 'medium')

  for (const table of [
    PREPARED_FILE_CACHE_BUDGETS,
    PDF_FONT_CACHE_BUDGETS,
    XLSX_WORKBOOK_CACHE_BUDGETS,
    MONACO_MODEL_CACHE_BUDGETS,
    AGENT_BRIDGE_SETTLED_CACHE_BUDGETS,
    PPT_MEDIA_CACHE_BUDGETS,
    PPT_HISTORY_BUDGETS,
  ]) {
    assert.ok(table.low.maxBytes < table.medium.maxBytes)
    assert.ok(table.medium.maxBytes < table.high.maxBytes)
    assert.ok(table.low.maxEntries < table.medium.maxEntries)
    assert.ok(table.medium.maxEntries < table.high.maxEntries)
  }
  assert.ok(PPT_THUMBNAIL_LRU_CAPACITY.low < PPT_THUMBNAIL_LRU_CAPACITY.medium)
  assert.ok(PPT_THUMBNAIL_LRU_CAPACITY.medium < PPT_THUMBNAIL_LRU_CAPACITY.high)
  assert.equal(getPptThumbnailLruCapacity(4), PPT_THUMBNAIL_LRU_CAPACITY.low)
  assert.equal(getPptThumbnailLruCapacity(8), PPT_THUMBNAIL_LRU_CAPACITY.medium)
  assert.equal(getPptThumbnailLruCapacity(16), PPT_THUMBNAIL_LRU_CAPACITY.high)
  assert.equal(resolveThumbnailLruCapacity(4), PPT_THUMBNAIL_LRU_CAPACITY.low)
  assert.equal(resolvePresentationMediaCacheBudgetBytes(4), PPT_MEDIA_CACHE_BUDGETS.low.maxBytes)
  assert.equal(resolvePresentationMediaCacheBudgetBytes(8), PPT_MEDIA_CACHE_BUDGETS.medium.maxBytes)
  assert.equal(resolvePresentationMediaCacheBudgetBytes(16), PPT_MEDIA_CACHE_BUDGETS.high.maxBytes)
  assert.ok(CACHE_IDLE_TTL_MS.low < CACHE_IDLE_TTL_MS.medium)
  assert.ok(CACHE_IDLE_TTL_MS.medium < CACHE_IDLE_TTL_MS.high)
  assert.equal(DEFAULT_HIDDEN_EVICT_DELAY_MS, 120_000)

  // PresentationFileSession resolves default history budget from memory tier.
  withDeviceMemory(4, () => {
    const lowSession = new PresentationFileSession('/tmp/low-tier-deck.pptx')
    assert.deepEqual(lowSession.historyBudget, {
      maxEntries: PPT_HISTORY_BUDGETS.low.maxEntries,
      maxBytes: PPT_HISTORY_BUDGETS.low.maxBytes,
    })
  })
  withDeviceMemory(8, () => {
    const mediumSession = new PresentationFileSession('/tmp/medium-tier-deck.pptx')
    assert.deepEqual(mediumSession.historyBudget, {
      maxEntries: PPT_HISTORY_BUDGETS.medium.maxEntries,
      maxBytes: PPT_HISTORY_BUDGETS.medium.maxBytes,
    })
  })
  withDeviceMemory(16, () => {
    const highSession = new PresentationFileSession('/tmp/high-tier-deck.pptx')
    assert.deepEqual(highSession.historyBudget, {
      maxEntries: PPT_HISTORY_BUDGETS.high.maxEntries,
      maxBytes: PPT_HISTORY_BUDGETS.high.maxBytes,
    })
  })

  // Low-RAM tier enforces reduced workbook entry cap (2 vs 8 on high).
  clearWorkbookSheetsCache()
  const sampleSheet = [{ name: 'Sheet1', celldata: [{ r: 0, c: 0, v: { v: 'ok' } }] }] as never
  const stat = { size: 512, modifiedAt: 1700000000000 }
  withDeviceMemory(2, () => {
    for (let i = 0; i < 5; i += 1) {
      setCachedWorkbookSheets(`/tmp/low-tier-${i}.xlsx`, stat, sampleSheet)
    }
    assert.equal(getWorkbookSheetsCacheStats().entries, XLSX_WORKBOOK_CACHE_BUDGETS.low.maxEntries)
  })
  clearWorkbookSheetsCache()

  // Dynamic font reader respects tier-scaled budget and idle TTL eviction.
  let fontReads = 0
  const fontReader = createCachedFontReader(async () => {
    fontReads += 1
    return new Uint8Array(2 * 1024 * 1024)
  }, {
    getBudget: () => resolveCacheBudget(PDF_FONT_CACHE_BUDGETS),
  })
  await withDeviceMemoryAsync(2, async () => {
    await fontReader('font-1')
    await fontReader('font-2')
    assert.equal(fontReader.size, PDF_FONT_CACHE_BUDGETS.low.maxEntries)
  })
  assert.equal(fontReads, 2)
  assert.equal(fontReader.evictIdle(1_000, Date.now() + 2_000), 1)
  assert.equal(fontReader.size, 0)

  // 2. Zero-copy default reads + opt-in clone + detached-buffer guard in file-io.ts.
  clearPreparedFileCache()
  const prevStat = desktopApi.files.stat
  const prevReadFile = desktopApi.documents.readFile
  let readCalls = 0
  const sourcePayload = new Uint8Array(1024 * 1024)
  sourcePayload[0] = 0x50
  sourcePayload[1] = 0x4b
  sourcePayload[sourcePayload.length - 1] = 0x7f
  desktopApi.files.stat = async () => ({
    exists: true,
    size: sourcePayload.byteLength,
    modifiedAt: 1700000012345,
    createdAt: 1700000012345,
    extension: 'bin',
    isDirectory: false,
  })
  desktopApi.documents.readFile = async () => {
    readCalls += 1
    return new Uint8Array(sourcePayload)
  }
  try {
    const view1 = await readFileBytes('/tmp/zero-copy.bin')
    const view2 = await readFileBytes('/tmp/zero-copy.bin')
    assert.equal(readCalls, 1, 'second read must hit preparedFileCache')
    assert.equal(view1.buffer, view2.buffer, 'default readFileBytes must return zero-copy shared backing buffer')
    assert.equal(view2[0], 0x50)
    assert.equal(view2[view2.length - 1], 0x7f)

    // Opt-in mutable/transferable clone returns an independent ArrayBuffer.
    const clonedBytes = await readFileBytes('/tmp/zero-copy.bin', { clone: true })
    assert.notEqual(clonedBytes.buffer, view1.buffer, 'clone: true must allocate a fresh buffer')
    clonedBytes[0] = 0x00
    assert.equal(view1[0], 0x50, 'mutating cloned copy must not affect cached buffer')

    const sharedBuf = await readFileBuffer('/tmp/zero-copy.bin')
    assert.equal(sharedBuf, view1.buffer, 'default readFileBuffer shares cached ArrayBuffer')
    const clonedBuf = await readFileBuffer('/tmp/zero-copy.bin', { clone: true })
    assert.notEqual(clonedBuf, sharedBuf, 'readFileBuffer({ clone: true }) must clone')

    // Worker transfer safety: transferring a cloned buffer via structuredClone(..., { transfer })
    // detaches only the clone and leaves the cached buffer intact.
    const transferred = structuredClone(clonedBuf, { transfer: [clonedBuf] })
    assert.equal(clonedBuf.byteLength, 0)
    assert.equal(transferred.byteLength, sourcePayload.byteLength)
    assert.equal(view1.byteLength, sourcePayload.byteLength)

    // Idle TTL eviction removes stale entries from preparedFileCache.
    assert.equal(getPreparedFileCacheStats().entries, 1)
    assert.equal(evictIdlePreparedFileCache(60_000, Date.now() + 120_000), 1)
    assert.equal(getPreparedFileCacheStats().entries, 0)
  } finally {
    desktopApi.files.stat = prevStat
    desktopApi.documents.readFile = prevReadFile
  }

  // 3. document.visibilitychange and idle TTL hooks evict registered caches.
  const registeredIds = getRegisteredCacheParticipantIds()
  assert.ok(registeredIds.includes('preparedFileCache'))
  assert.ok(registeredIds.includes('xlsxWorkbookCache'))

  setCachedWorkbookSheets('/tmp/vis-evict.xlsx', stat, sampleSheet)
  assert.equal(getWorkbookSheetsCacheStats().entries, 1)
  assert.equal(evictIdleCaches(60_000, Date.now() + 120_000), 1)
  assert.equal(getWorkbookSheetsCacheStats().entries, 0)

  // Simulate document.visibilitychange -> hidden.
  const prevDoc = (globalThis as Record<string, unknown>).document
  const docListeners = new Map<string, Set<() => void>>()
  const fakeDoc = {
    visibilityState: 'visible',
    addEventListener(type: string, listener: () => void) {
      let set = docListeners.get(type)
      if (!set) {
        set = new Set()
        docListeners.set(type, set)
      }
      set.add(listener)
    },
    removeEventListener(type: string, listener: () => void) {
      docListeners.get(type)?.delete(listener)
    },
  }
  ;(globalThis as Record<string, unknown>).document = fakeDoc

  // Default delay (120s) preserves warm caches across brief Alt-Tab switches.
  setCachedWorkbookSheets('/tmp/vis-default.xlsx', stat, sampleSheet)
  assert.equal(getWorkbookSheetsCacheStats().entries, 1)
  const stopDefaultLifecycle = installCacheVisibilityLifecycle({ sweepIntervalMs: 60_000 })
  try {
    fakeDoc.visibilityState = 'hidden'
    for (const listener of docListeners.get('visibilitychange') ?? []) listener()
    assert.equal(
      getWorkbookSheetsCacheStats().entries,
      1,
      'default 120s hidden delay must not synchronously evict caches on Alt-Tab',
    )
    fakeDoc.visibilityState = 'visible'
    for (const listener of docListeners.get('visibilitychange') ?? []) listener()
  } finally {
    stopDefaultLifecycle()
  }

  // Explicit hiddenEvictDelayMs: 0 clears immediately when hidden and triggers backend eviction when Tauri IPC is available.
  const invokedCommands: string[] = []
  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const capturedIntervals: Array<{ fn: () => void; cleared: boolean }> = []
  const capturedTimeouts: Array<{ fn: () => void; ms: number; cleared: boolean }> = []
  globalThis.setInterval = ((fn: () => void) => {
    const entry = { fn, cleared: false }
    capturedIntervals.push(entry)
    return entry as unknown as ReturnType<typeof setInterval>
  }) as typeof setInterval
  globalThis.clearInterval = ((id: unknown) => {
    if (id && typeof id === 'object' && 'cleared' in id) {
      ;(id as { cleared: boolean }).cleared = true
    }
  }) as typeof clearInterval
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    const entry = { fn, ms: ms ?? 0, cleared: false }
    capturedTimeouts.push(entry)
    return entry as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout
  globalThis.clearTimeout = ((id: unknown) => {
    if (id && typeof id === 'object' && 'cleared' in id) {
      ;(id as { cleared: boolean }).cleared = true
    }
  }) as typeof clearTimeout

  configureTauriBindings({
    invoke: async <T>(command: string) => {
      invokedCommands.push(command)
      return { success: true } as T
    },
  })

  fakeDoc.visibilityState = 'visible'
  const stopImmediateLifecycle = installCacheVisibilityLifecycle({ hiddenEvictDelayMs: 0, sweepIntervalMs: 60_000 })
  try {
    const activeSweep = capturedIntervals.find((entry) => !entry.cleared)
    assert.ok(activeSweep, 'visible lifecycle must schedule an idle sweep timer')
    activeSweep.fn()
    await Promise.resolve()
    assert.deepEqual(invokedCommands, ['documents_evict_idle_caches'])

    fakeDoc.visibilityState = 'hidden'
    for (const listener of docListeners.get('visibilitychange') ?? []) listener()
    await Promise.resolve()
    assert.equal(getWorkbookSheetsCacheStats().entries, 0, 'visibilitychange hidden with 0ms delay must evict workbook cache')
    assert.deepEqual(invokedCommands, ['documents_evict_idle_caches', 'documents_evict_idle_caches'])
  } finally {
    stopImmediateLifecycle()
  }

  invokedCommands.length = 0
  capturedTimeouts.length = 0
  fakeDoc.visibilityState = 'visible'
  setCachedWorkbookSheets('/tmp/vis-delayed.xlsx', stat, sampleSheet)
  const stopDelayedLifecycle = installCacheVisibilityLifecycle({ sweepIntervalMs: 60_000 })
  try {
    fakeDoc.visibilityState = 'hidden'
    for (const listener of docListeners.get('visibilitychange') ?? []) listener()
    assert.equal(capturedTimeouts.length, 1)
    assert.equal(capturedTimeouts[0].ms, DEFAULT_HIDDEN_EVICT_DELAY_MS)
    assert.equal(invokedCommands.length, 0, 'must not evict backend caches before 120s hidden delay expires')
    capturedTimeouts[0].cleared = true
    capturedTimeouts[0].fn()
    await Promise.resolve()
    assert.equal(getWorkbookSheetsCacheStats().entries, 0)
    assert.deepEqual(invokedCommands, ['documents_evict_idle_caches'])
  } finally {
    stopDelayedLifecycle()
    configureTauriBindings(undefined)
    globalThis.setInterval = origSetInterval
    globalThis.clearInterval = origClearInterval
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
    ;(globalThis as Record<string, unknown>).document = prevDoc
    clearAllRegisteredCaches()
  }

  // 4. Source guards for App lifecycle and Monaco/PDF cache wiring.
  const appSrc = readSource('src/App.tsx')
  assert.match(appSrc, /installCacheVisibilityLifecycle/)

  const pdfFontsSrc = readSource('src/lightweight-office/editors/use-pdf-worker-fonts.ts')
  assert.match(pdfFontsSrc, /export function clearCachedSystemFonts/)
  assert.match(pdfFontsSrc, /PDF_FONT_CACHE_BUDGETS/)

  const monacoSrc = readSource('src/lightweight-office/editors/use-monaco-document.tsx')
  assert.match(monacoSrc, /MONACO_MODEL_CACHE_BUDGETS/)
  assert.match(monacoSrc, /registerCacheEvictionParticipant/)

  // 5. PPT cache eviction participant (idle TTL + hidden clear) and source guards.
  let pptLastActivityAt = 1_000
  let zipDisposeCalls = 0
  let bridgeClearCalls = 0
  let mediaEvictCalls = 0
  const derivedReasons: Array<'idle' | 'clear'> = []
  const unregisterPptParticipant = registerPresentationCacheEviction({
    filePath: '/tmp/lifecycle-deck.pptx',
    getLastActivityAt: () => pptLastActivityAt,
    disposeZipXmlReader: () => {
      zipDisposeCalls += 1
      return 1
    },
    clearBridgeTextCache: () => {
      bridgeClearCalls += 1
      return 1
    },
    evictUnpinnedMedia: () => {
      mediaEvictCalls += 1
      return 2
    },
    evictDerivedCaches: (reason) => {
      derivedReasons.push(reason)
      return 3
    },
  })
  try {
    assert.ok(
      getRegisteredCacheParticipantIds().some((id) => id.includes('/tmp/lifecycle-deck.pptx')),
      'PPT cache eviction participant must be registered in cache-lifecycle',
    )
    // Fresh activity must not be evicted by idle sweep.
    assert.equal(evictIdleCaches(60_000, 30_000), 0)
    assert.equal(zipDisposeCalls, 0)

    // Stale activity must be evicted by idle sweep.
    const idleEvicted = evictIdleCaches(60_000, 62_000)
    assert.equal(idleEvicted, 7)
    assert.equal(zipDisposeCalls, 1)
    assert.equal(bridgeClearCalls, 1)
    assert.equal(mediaEvictCalls, 1)
    assert.deepEqual(derivedReasons, ['idle'])

    // Window-hidden clear evicts unconditionally regardless of recent activity.
    pptLastActivityAt = Date.now()
    clearAllRegisteredCaches()
    assert.equal(zipDisposeCalls, 2)
    assert.equal(bridgeClearCalls, 2)
    assert.equal(mediaEvictCalls, 2)
    assert.deepEqual(derivedReasons, ['idle', 'clear'])
  } finally {
    unregisterPptParticipant()
  }
  assert.equal(
    getRegisteredCacheParticipantIds().some((id) => id.includes('/tmp/lifecycle-deck.pptx')),
    false,
    'unregistering PPT cache participant must remove it from cache-lifecycle',
  )

  const pptSlidesSrc = readSource('src/lightweight-office/editors/use-presentation-slides.ts')
  assert.match(pptSlidesSrc, /registerCacheEvictionParticipant/)
  assert.match(pptSlidesSrc, /resolvePresentationMediaCacheBudgetBytes/)
  const pptNavSrc = readSource('src/lightweight-office/editors/PresentationSlideNavigator.tsx')
  assert.match(pptNavSrc, /resolveThumbnailLruCapacity/)

  // 6. withLazyBuffer double-buffer accounting & LRU eviction on non-zero-offset views.
  clearPreparedFileCache()
  const prevStatForLazy = desktopApi.files.stat
  const prevPreparePresentation = desktopApi.documents.preparePresentation
  try {
    const chunkBytes = 4 * 1024 * 1024
    const makeFramedSlice = (fillByte: number): Uint8Array => {
      const backing = new Uint8Array(chunkBytes + 16)
      backing.fill(fillByte, 16)
      return backing.subarray(16)
    }
    const lazyStat = {
      exists: true,
      size: chunkBytes,
      modifiedAt: 1700000099999,
      createdAt: 1700000099999,
      extension: 'pptx',
      isDirectory: false,
    }
    desktopApi.files.stat = async () => lazyStat
    desktopApi.documents.preparePresentation = async (targetPath: string) => ({
      data: makeFramedSlice(targetPath.endsWith('a.pptx') ? 0x1a : 0x2b),
      encoding: 'binary',
      convertedFromLegacy: false,
      converter: null,
      normalizedWmfCount: 0,
    })

    // On low memory tier (preparedFileCache maxBytes = 12 MiB, maxEntryBytes = 6 MiB):
    // 1) A 4 MiB non-zero-offset view fits before `.buffer` materialization (4 MiB <= 6 MiB).
    // 2) Accessing `.buffer` allocates a second 4 MiB ArrayBuffer (total 8 MiB > 6 MiB maxEntryBytes),
    //    so preparedFileCache updates accounting and evicts the oversized entry.
    await withDeviceMemoryAsync(4, async () => {
      clearPreparedFileCache()
      const lowEntry = await readPresentationBuffer('/tmp/lazy-low-a.pptx')
      assert.equal(getPreparedFileCacheStats().entries, 1)
      assert.equal(getPreparedFileCacheStats().bytes, chunkBytes)
      const materialized = lowEntry.buffer
      assert.equal(materialized.byteLength, chunkBytes)
      assert.equal(new Uint8Array(materialized)[0], 0x1a)
      assert.equal(
        getPreparedFileCacheStats().entries,
        0,
        'materializing a second ArrayBuffer beyond maxEntryBytes must evict the entry',
      )
      assert.equal(getPreparedFileCacheStats().bytes, 0)
    })

    // On medium memory tier (maxBytes = 24 MiB, maxEntryBytes = 12 MiB):
    // Two 4 MiB entries + materializing both = 16 MiB (fits); verify exact 2x accounting & cache hit retention.
    await withDeviceMemoryAsync(8, async () => {
      clearPreparedFileCache()
      const first = await readPresentationBuffer('/tmp/lazy-med-a.pptx')
      assert.equal(getPreparedFileCacheStats().bytes, chunkBytes)
      assert.equal(first.buffer.byteLength, chunkBytes)
      assert.equal(
        getPreparedFileCacheStats().bytes,
        chunkBytes * 2,
        'materialized non-zero-offset view must account for both Uint8Array and copied ArrayBuffer',
      )
      // Repeated `.buffer` access must not double-count.
      assert.equal(first.buffer.byteLength, chunkBytes)
      assert.equal(getPreparedFileCacheStats().bytes, chunkBytes * 2)

      // Subsequent cache lookup must still hit (payloadBytes validation must not fail).
      const cachedHit = await readPresentationBuffer('/tmp/lazy-med-a.pptx')
      assert.equal(cachedHit, first)
      assert.equal(getPreparedFileCacheStats().bytes, chunkBytes * 2)

      // Fill cache to trigger LRU eviction when another entry materializes its buffer.
      const second = await readPresentationBuffer('/tmp/lazy-med-b.pptx')
      const third = await readPresentationBuffer('/tmp/lazy-med-c.pptx')
      const fourth = await readPresentationBuffer('/tmp/lazy-med-d.pptx')
      assert.equal(getPreparedFileCacheStats().entries, 4)
      assert.equal(getPreparedFileCacheStats().bytes, chunkBytes * 5)
      // Materialize second, third, fourth (+12 MiB -> would be 32 MiB > 24 MiB) -> must evict LRU entries.
      assert.equal(second.buffer.byteLength, chunkBytes)
      assert.equal(third.buffer.byteLength, chunkBytes)
      assert.equal(fourth.buffer.byteLength, chunkBytes)
      assert.ok(
        getPreparedFileCacheStats().bytes <= PREPARED_FILE_CACHE_BUDGETS.medium.maxBytes,
        'materializing lazy buffers must trigger LRU eviction to stay within maxBytes',
      )
    })
  } finally {
    desktopApi.files.stat = prevStatForLazy
    desktopApi.documents.preparePresentation = prevPreparePresentation
    clearPreparedFileCache()
  }

  // 6. FortuneSheet @fortune-sheet/core getMeasureText cache key consistency,
  //    alphabetic non-double-scaling, 4096-entry bound, and clearMeasureTextCache.
  clearMeasureTextCache()
  let measureCalls = 0
  const fakeRenderCtx = {
    font: 'normal normal normal 12pt Arial',
    textBaseline: 'alphabetic',
    measureText(text: string) {
      measureCalls += 1
      return {
        width: text.length * 8,
        actualBoundingBoxAscent: 10,
        actualBoundingBoxDescent: text === 'gjpqy' ? 4 : 2,
      }
    },
  } as unknown as CanvasRenderingContext2D

  const zoom1Ctx = { zoomRatio: 1 } as unknown as FortuneContext
  const zoom2Ctx = { zoomRatio: 2 } as unknown as FortuneContext
  const m1 = getMeasureText('Hello', fakeRenderCtx, zoom1Ctx)
  const callsAfterFirst = measureCalls
  const m1Repeat = getMeasureText('Hello', fakeRenderCtx, zoom1Ctx)
  assert.equal(measureCalls, callsAfterFirst, 'second getMeasureText call with identical key must hit cache')
  assert.equal(m1Repeat, m1)
  assert.equal(m1.width, 40)
  assert.equal(m1.actualBoundingBoxDescent, 4)

  const m2 = getMeasureText('Hello', fakeRenderCtx, zoom2Ctx)
  const callsAfterZoom2 = measureCalls
  assert.equal(callsAfterZoom2, callsAfterFirst + 1, 'zoomRatio change must miss measureTextCache but reuse alphabeticDescentCache')
  assert.equal(m2.width, 80)
  assert.equal(m2.actualBoundingBoxDescent, 8, 'alphabetic descent must not be double-scaled by zoomRatio')
  const m2Repeat = getMeasureText('Hello', fakeRenderCtx, zoom2Ctx)
  assert.equal(measureCalls, callsAfterZoom2, 'second getMeasureText call at zoomRatio=2 must hit cache')
  assert.equal(m2Repeat, m2)

  // Explicit fontset argument must also hit cache consistently even if renderCtx.font differs.
  fakeRenderCtx.font = '10pt sans-serif'
  const mFontset = getMeasureText('World', fakeRenderCtx, zoom1Ctx, 'bold 14pt Arial')
  const callsAfterFontset = measureCalls
  fakeRenderCtx.font = '10pt sans-serif'
  const mFontsetRepeat = getMeasureText('World', fakeRenderCtx, zoom1Ctx, 'bold 14pt Arial')
  assert.equal(measureCalls, callsAfterFontset, 'getMeasureText with explicit fontset must hit cache')
  assert.equal(mFontsetRepeat, mFontset)

  // Different textBaseline values must not collide in measureTextCache.
  fakeRenderCtx.textBaseline = 'middle'
  const mMiddle = getMeasureText('World', fakeRenderCtx, zoom1Ctx, 'bold 14pt Arial')
  const callsAfterMiddle = measureCalls
  assert.equal(callsAfterMiddle, callsAfterFontset + 1, 'different textBaseline must miss cache')
  assert.notEqual(mMiddle, mFontset)
  const mMiddleRepeat = getMeasureText('World', fakeRenderCtx, zoom1Ctx, 'bold 14pt Arial')
  assert.equal(measureCalls, callsAfterMiddle, 'same textBaseline must hit cache')
  assert.equal(mMiddleRepeat, mMiddle)
  fakeRenderCtx.textBaseline = 'alphabetic'

  // Exceeding 4096 distinct keys must clear and rebuild measureTextCache instead of growing unbounded.
  clearMeasureTextCache()
  measureCalls = 0
  getMeasureText('evict-probe-0', fakeRenderCtx, zoom1Ctx)
  const callsAfterProbe = measureCalls
  getMeasureText('evict-probe-0', fakeRenderCtx, zoom1Ctx)
  assert.equal(measureCalls, callsAfterProbe)
  for (let i = 1; i <= 4100; i += 1) {
    getMeasureText(`evict-probe-${i}`, fakeRenderCtx, zoom1Ctx)
  }
  const callsBeforeReprobe = measureCalls
  getMeasureText('evict-probe-0', fakeRenderCtx, zoom1Ctx)
  assert.equal(measureCalls, callsBeforeReprobe + 1, 'evict-probe-0 must be evicted after exceeding 4096 entries')

  clearMeasureTextCache()
  const callsAfterClear = measureCalls
  getMeasureText('evict-probe-0', fakeRenderCtx, zoom1Ctx)
  assert.ok(measureCalls > callsAfterClear, 'clearMeasureTextCache must clear cached measurements')

  // 6. FortuneSheet @fortune-sheet/react bounded undoList (tiered entry cap + deletedSheet byte cap).
  const fortuneReactEsm = readSource('node_modules/@fortune-sheet/react/dist/index.esm.js')
  const undoHelperStart = fortuneReactEsm.indexOf('var UNDO_HISTORY_BUDGETS = {')
  const undoHelperEnd = fortuneReactEsm.indexOf('var Workbook = /*#__PURE__*/React.forwardRef', undoHelperStart)
  assert.ok(undoHelperStart > 0 && undoHelperEnd > undoHelperStart, 'bounded undoList helpers must be present in @fortune-sheet/react')
  const undoHelperCode = fortuneReactEsm.slice(undoHelperStart, undoHelperEnd)
  const loadUndoHelpers = new Function(
    `${undoHelperCode}\nreturn { resolveUndoHistoryBudget, estimateHistoryEntryBytes, pushUndoHistoryEntry };`,
  ) as () => {
    resolveUndoHistoryBudget: () => { maxEntries: number; maxBytes: number }
    estimateHistoryEntryBytes: (entry: Record<string, unknown>) => number
    pushUndoHistoryEntry: (undoList: Array<Record<string, unknown>>, entry: Record<string, unknown>) => void
  }
  const undoHelpers = loadUndoHelpers()

  withDeviceMemory(2, () => {
    const budget = undoHelpers.resolveUndoHistoryBudget()
    assert.equal(budget.maxEntries, 50)
    const list: Array<Record<string, unknown>> = []
    for (let i = 0; i < 80; i += 1) {
      undoHelpers.pushUndoHistoryEntry(list, {
        id: i,
        patches: [{ op: 'replace', path: ['luckysheetfile', 0, 'data', i, 0], value: { v: i } }],
        inversePatches: [{ op: 'replace', path: ['luckysheetfile', 0, 'data', i, 0], value: null }],
        options: {},
      })
    }
    assert.equal(list.length, 50)
    assert.equal(list[0].id, 30)
    assert.equal(list[list.length - 1].id, 79)
  })

  withDeviceMemory(8, () => {
    const budget = undoHelpers.resolveUndoHistoryBudget()
    assert.equal(budget.maxEntries, 100)
    const list: Array<Record<string, unknown>> = []
    for (let i = 0; i < 140; i += 1) {
      undoHelpers.pushUndoHistoryEntry(list, {
        id: i,
        patches: [{ op: 'replace', path: ['luckysheetfile', 0, 'data', i, 0], value: { v: i } }],
        inversePatches: [{ op: 'replace', path: ['luckysheetfile', 0, 'data', i, 0], value: null }],
        options: {},
      })
    }
    assert.equal(list.length, 100)
    assert.equal(list[0].id, 40)
    assert.equal(list[list.length - 1].id, 139)

    // Large deletedSheet snapshots must converge under the 16 MiB byte cap while keeping at least the newest entry.
    const sheetUndoList: Array<Record<string, unknown>> = []
    const makeDeletedSheetEntry = (id: string, cellCount: number): Record<string, unknown> => ({
      id,
      patches: [{ op: 'remove', path: ['luckysheetfile', 1] }],
      inversePatches: [],
      options: {
        deleteSheetOp: { id },
        deletedSheet: {
          id,
          index: 1,
          value: { id, celldata: new Array(cellCount) },
        },
      },
    })
    undoHelpers.pushUndoHistoryEntry(sheetUndoList, makeDeletedSheetEntry('sheet-a', 60_000))
    undoHelpers.pushUndoHistoryEntry(sheetUndoList, makeDeletedSheetEntry('sheet-b', 60_000))
    assert.equal(sheetUndoList.length, 1, 'two ~9.6 MiB deletedSheet snapshots must evict the older one under 16 MiB cap')
    assert.equal(sheetUndoList[0].id, 'sheet-b')

    // Even a single oversized snapshot (>16 MiB) must remain as the sole entry so immediate Ctrl+Z works.
    const singleOversizedList: Array<Record<string, unknown>> = []
    undoHelpers.pushUndoHistoryEntry(singleOversizedList, makeDeletedSheetEntry('sheet-huge', 150_000))
    assert.equal(singleOversizedList.length, 1)
    assert.equal(singleOversizedList[0].id, 'sheet-huge')
  })

  withDeviceMemory(16, () => {
    const budget = undoHelpers.resolveUndoHistoryBudget()
    assert.equal(budget.maxEntries, 150)
  })

  // 7. excel-picker-width.ts cache-lifecycle registration and eviction.
  assert.ok(
    getRegisteredCacheParticipantIds().includes('excelPickerWidthCache'),
    'excel-picker-width.ts must register excelPickerWidthCache with cache-lifecycle',
  )
  clearExcelPickerWidthCache()
  measureExcelPickerTextWidth(
    'Microsoft YaHei',
    {} as unknown as HTMLElement,
    '12px',
    { font: 'normal 400 12px Arial', letterSpacingPx: 0 },
  )
  assert.equal(getExcelPickerWidthCacheStats().entries, 1)
  assert.equal(evictIdleCaches(60_000, Date.now() + 120_000), 1)
  assert.equal(getExcelPickerWidthCacheStats().entries, 0)
  measureExcelPickerTextWidth(
    'Calibri',
    {} as unknown as HTMLElement,
    '12px',
    { font: 'normal 400 12px Arial', letterSpacingPx: 0 },
  )
  assert.equal(getExcelPickerWidthCacheStats().entries, 1)
  clearAllRegisteredCaches()
  assert.equal(getExcelPickerWidthCacheStats().entries, 0)

  // 8. Excel hidden-state eviction controller: active save guard, hidden 0x0 shrink, debounced restore, dispose.
  const mockCanvas = { width: 1200, height: 800 }
  const mockShell = {
    querySelectorAll: () => [mockCanvas],
  }
  let hiddenFlag = true
  let savingFlag = true
  let textClearCount = 0
  let restoreCount = 0
  let nextFrameId = 1
  const pendingFrames = new Map<number, FrameRequestCallback>()
  const controller = createExcelHiddenEvictionController({
    onClearTextCaches: () => {
      textClearCount += 1
    },
    isSaving: () => savingFlag,
    isWindowHidden: () => hiddenFlag,
    releaseCanvases: () => releaseExcelCanvases(mockShell),
    onRestoreViewport: () => {
      restoreCount += 1
      mockCanvas.width = 1200
      mockCanvas.height = 800
    },
    requestFrame: (cb) => {
      const id = nextFrameId
      nextFrameId += 1
      pendingFrames.set(id, cb)
      return id
    },
    cancelFrame: (id) => {
      pendingFrames.delete(id)
    },
  })

  // Active save blocks canvas shrinking even while hidden, but still clears text caches.
  controller.clear()
  assert.equal(textClearCount, 1)
  assert.equal(mockCanvas.width, 1200)
  assert.equal(controller.isCanvasesReleased(), false)

  // Visible window does not shrink canvases on clear().
  savingFlag = false
  hiddenFlag = false
  controller.clear()
  assert.equal(textClearCount, 2)
  assert.equal(mockCanvas.width, 1200)
  assert.equal(controller.isCanvasesReleased(), false)

  // Hidden window with no active save shrinks canvases to 0x0.
  hiddenFlag = true
  controller.clear()
  assert.equal(textClearCount, 3)
  assert.equal(mockCanvas.width, 0)
  assert.equal(mockCanvas.height, 0)
  assert.equal(controller.isCanvasesReleased(), true)

  // Returning to visible coalesces multiple visibility events into one rAF redraw.
  hiddenFlag = false
  controller.handleVisibilityChange()
  controller.handleVisibilityChange()
  assert.equal(pendingFrames.size, 1)
  assert.equal(restoreCount, 0)
  for (const [id, cb] of [...pendingFrames.entries()]) {
    pendingFrames.delete(id)
    cb(16)
  }
  assert.equal(restoreCount, 1)
  assert.equal(mockCanvas.width, 1200)
  assert.equal(mockCanvas.height, 800)
  assert.equal(controller.isCanvasesReleased(), false)

  // Disposing cancels any scheduled restore frame.
  hiddenFlag = true
  controller.clear()
  assert.equal(mockCanvas.width, 0)
  hiddenFlag = false
  controller.handleVisibilityChange()
  assert.equal(pendingFrames.size, 1)
  controller.dispose()
  assert.equal(pendingFrames.size, 0)
  assert.equal(restoreCount, 1)

  const excelEditorSrc = readSource('src/lightweight-office/editors/ExcelEditor.tsx')
  assert.match(excelEditorSrc, /registerCacheEvictionParticipant/)
  assert.match(excelEditorSrc, /createExcelHiddenEvictionController/)
  assert.match(excelEditorSrc, /clearMeasureTextCache/)
  assert.match(excelEditorSrc, /clearExcelPickerWidthCache/)
  assert.match(excelEditorSrc, /activeSaveCountRef/)
  assert.match(excelEditorSrc, /subscribeWindowOccluded/)

  // 9. Single-point workbookMetadata cache storage, hit isolation, and tier-scaled preservedParts admission.
  assert.equal(
    DEFAULT_MAX_PRESERVED_PARTS_BYTES,
    16 * 1024 * 1024,
    'import-time preservedParts fidelity cap must remain 16 MiB across all tiers',
  )
  assert.ok(XLSX_PRESERVED_PARTS_CACHE_MAX_BYTES.low < XLSX_PRESERVED_PARTS_CACHE_MAX_BYTES.medium)
  assert.ok(XLSX_PRESERVED_PARTS_CACHE_MAX_BYTES.medium < XLSX_PRESERVED_PARTS_CACHE_MAX_BYTES.high)
  assert.ok(
    XLSX_PRESERVED_PARTS_CACHE_MAX_BYTES.low < (XLSX_WORKBOOK_CACHE_BUDGETS.low.maxEntryBytes ?? 0),
    'low-tier preservedParts cache cap must stay strictly below low-tier maxEntryBytes',
  )
  assert.ok(
    XLSX_PRESERVED_PARTS_CACHE_MAX_BYTES.medium < (XLSX_WORKBOOK_CACHE_BUDGETS.medium.maxEntryBytes ?? 0),
    'medium-tier preservedParts cache cap must stay strictly below medium-tier maxEntryBytes',
  )
  assert.ok(
    XLSX_PRESERVED_PARTS_CACHE_MAX_BYTES.high < (XLSX_WORKBOOK_CACHE_BUDGETS.high.maxEntryBytes ?? 0),
    'high-tier preservedParts cache cap must stay strictly below high-tier maxEntryBytes',
  )
  assert.equal(getXlsxPreservedPartsCacheMaxBytes(4), XLSX_PRESERVED_PARTS_CACHE_MAX_BYTES.low)
  assert.equal(getXlsxPreservedPartsCacheMaxBytes(8), XLSX_PRESERVED_PARTS_CACHE_MAX_BYTES.medium)
  assert.equal(getXlsxPreservedPartsCacheMaxBytes(16), XLSX_PRESERVED_PARTS_CACHE_MAX_BYTES.high)
  assert.equal(resolvePreservedPartsCacheMaxBytes(4), XLSX_PRESERVED_PARTS_CACHE_MAX_BYTES.low)

  const buildMultiSheetWorkbookWithPreservedParts = (
    sheetCount: number,
    binaryBytes: number,
    fillByte: number,
  ): { sheets: Sheet[]; metadata: XlsxWorkbookMetadata; payload: Uint8Array } => {
    const payload = new Uint8Array(binaryBytes)
    payload.fill(fillByte)
    const sheets: Sheet[] = []
    for (let i = 0; i < sheetCount; i += 1) {
      sheets.push({
        id: `sheet_${i}`,
        name: `Sheet${i + 1}`,
        celldata: [{ r: 0, c: 0, v: { v: `cell-${i}` } }],
      })
    }
    const metadata: XlsxWorkbookMetadata = {
      definedNames: [{ name: 'BudgetTotal', formula: 'Sheet1!$A$1' }],
      importedSheetNames: { sheet_0: 'Sheet1' },
      preservedParts: {
        counts: {
          pivotTables: 0,
          tables: 0,
          dynamicArrayMetadata: 0,
          embeddedCharts: 1,
          chartSheets: 0,
          drawings: 1,
        },
        preservationTruncated: false,
        totalBytes: binaryBytes,
        parts: {
          'xl/media/chart-blob.bin': {
            path: 'xl/media/chart-blob.bin',
            content: payload,
            isBinary: true,
            byteLength: binaryBytes,
          },
        },
        contentTypeOverrides: [],
        contentTypeDefaults: [],
        workbookRelationships: [],
        chartsheets: [],
        sheets: [],
      },
    }
    attachWorkbookMetadataToSheets(sheets, metadata)
    return { sheets, metadata, payload }
  }

  // 9a. High tier: 10 MiB preservedParts + 10 sheets stores only 1 Uint8Array buffer internally,
  //     strips __waeWorkbookMetadata from cached sheets, and returns a single shared isolated clone on hit.
  clearWorkbookSheetsCache()
  withDeviceMemory(16, () => {
    const tenMib = 10 * 1024 * 1024
    const { sheets, metadata, payload } = buildMultiSheetWorkbookWithPreservedParts(10, tenMib, 0x2a)
    const heavyStat = { size: tenMib + 4096, modifiedAt: 1700000100000 }
    const expectedEstimate = estimateWorkbookSheetsBytes(sheets, metadata)
    assert.ok(
      expectedEstimate >= tenMib && expectedEstimate < tenMib + 256 * 1024,
      'estimateWorkbookSheetsBytes must count 10 MiB preservedParts exactly once',
    )

    setCachedWorkbookSheets('/tmp/ten-mib-ten-sheets.xlsx', heavyStat, sheets, 'fp-10m', {
      workbookMetadata: metadata,
    })
    const diag = getWorkbookSheetsCacheEntryDiagnostics('/tmp/ten-mib-ten-sheets.xlsx')
    assert.ok(diag !== null)
    assert.equal(diag.sheetCount, 10)
    assert.equal(diag.sheetsCarryingMetadataCount, 0, 'cached entry.sheets must not hold __waeWorkbookMetadata')
    assert.equal(diag.hasWorkbookMetadata, true)
    assert.equal(diag.preservedPartsBytes, tenMib)
    assert.equal(
      diag.distinctPreservedBinaryBufferCount,
      1,
      'cached workbook entry must hold only a single Uint8Array copy of preservedParts',
    )
    assert.equal(getWorkbookSheetsCacheStats().estimatedBytes, expectedEstimate)

    // Mutating caller input after caching must not affect cached entry.
    payload[0] = 0xff
    if (metadata.definedNames) {
      metadata.definedNames[0].name = 'CallerMutated'
    }

    const hit1 = getCachedWorkbookEntry('/tmp/ten-mib-ten-sheets.xlsx', heavyStat)
    assert.ok(hit1 !== null)
    assert.equal(hit1.sheets.length, 10)
    assert.ok(hit1.workbookMetadata !== undefined)
    for (let i = 0; i < hit1.sheets.length; i += 1) {
      const sheetMeta: unknown = (hit1.sheets[i] as unknown as Record<string, unknown>)[WORKBOOK_METADATA_CARRIER_KEY]
      assert.equal(
        sheetMeta,
        hit1.workbookMetadata,
        `hit.sheets[${i}] must share the single cloned workbookMetadata reference`,
      )
    }
    const hit1Binary = hit1.workbookMetadata.preservedParts?.parts['xl/media/chart-blob.bin']?.content
    assert.ok(hit1Binary instanceof Uint8Array)
    assert.equal(hit1Binary[0], 0x2a, 'caller mutation must not leak into cached Uint8Array')
    assert.equal(hit1.workbookMetadata.definedNames?.[0]?.name, 'BudgetTotal')

    // Mutating returned hit1 sheets[0].__waeWorkbookMetadata (both metadata fields and binary bytes)
    // must not pollute subsequent cache hits.
    const hit1Carrier = (hit1.sheets[0] as unknown as Record<string, unknown>)[
      WORKBOOK_METADATA_CARRIER_KEY
    ] as XlsxWorkbookMetadata
    hit1Binary[0] = 0x77
    if (hit1Carrier.definedNames) {
      hit1Carrier.definedNames[0].name = 'HitMutated'
    }

    const hit2 = getCachedWorkbookEntry('/tmp/ten-mib-ten-sheets.xlsx', heavyStat)
    assert.ok(hit2 !== null)
    assert.notEqual(hit2.workbookMetadata, hit1.workbookMetadata)
    const hit2Binary = hit2.workbookMetadata?.preservedParts?.parts['xl/media/chart-blob.bin']?.content
    assert.ok(hit2Binary instanceof Uint8Array)
    assert.notEqual(hit2Binary.buffer, hit1Binary.buffer)
    assert.equal(hit2Binary[0], 0x2a, 'mutating returned hit Uint8Array must not corrupt cache')
    assert.equal(hit2.workbookMetadata?.definedNames?.[0]?.name, 'BudgetTotal')

    // skipClone: true path must also strip __waeWorkbookMetadata from stored sheets and keep 1 binary buffer.
    const skipCloneCase = buildMultiSheetWorkbookWithPreservedParts(10, tenMib, 0x3b)
    setCachedWorkbookSheets(
      '/tmp/ten-mib-skip-clone.xlsx',
      heavyStat,
      skipCloneCase.sheets,
      'fp-skip',
      { workbookMetadata: skipCloneCase.metadata },
      { skipClone: true },
    )
    const skipDiag = getWorkbookSheetsCacheEntryDiagnostics('/tmp/ten-mib-skip-clone.xlsx')
    assert.ok(skipDiag !== null)
    assert.equal(skipDiag.sheetsCarryingMetadataCount, 0)
    assert.equal(skipDiag.distinctPreservedBinaryBufferCount, 1)

    // Implicit extraction when caller omits metadata.workbookMetadata and only attaches it on sheets.
    const implicitCase = buildMultiSheetWorkbookWithPreservedParts(3, 512 * 1024, 0x4c)
    setCachedWorkbookSheets('/tmp/implicit-meta.xlsx', heavyStat, implicitCase.sheets, 'fp-implicit')
    const implicitDiag = getWorkbookSheetsCacheEntryDiagnostics('/tmp/implicit-meta.xlsx')
    assert.ok(implicitDiag !== null)
    assert.equal(implicitDiag.sheetsCarryingMetadataCount, 0)
    assert.equal(implicitDiag.hasWorkbookMetadata, true)
    assert.equal(implicitDiag.distinctPreservedBinaryBufferCount, 1)
    const implicitHit = getCachedWorkbookEntry('/tmp/implicit-meta.xlsx', heavyStat)
    assert.ok(implicitHit?.workbookMetadata?.preservedParts)
    assert.equal(
      (implicitHit.sheets[2] as unknown as Record<string, unknown>)[WORKBOOK_METADATA_CARRIER_KEY],
      implicitHit.workbookMetadata,
    )
  })
  clearWorkbookSheetsCache()

  // 9b. Low/medium tier cache admission skips oversized preservedParts without truncating active metadata.
  withDeviceMemory(4, () => {
    const threeMib = 3 * 1024 * 1024
    assert.equal(canPreservedPartsFitInCache(threeMib), false)
    assert.equal(canWorkbookCellCountFitInCache(10, threeMib), false)
    assert.equal(canWorkbookCellCountFitInCache(0, threeMib), false)
    assert.equal(canPreservedPartsFitInCache(1 * 1024 * 1024), true)

    const { sheets, metadata } = buildMultiSheetWorkbookWithPreservedParts(4, threeMib, 0x5d)
    const lowStat = { size: threeMib, modifiedAt: 1700000200000 }
    // Seed a small entry first to verify oversized preservedParts invalidates stale cache and skips admission.
    setCachedWorkbookSheets('/tmp/low-tier-preserved.xlsx', stat, sampleSheet)
    assert.equal(getWorkbookSheetsCacheStats().entries, 1)
    setCachedWorkbookSheets('/tmp/low-tier-preserved.xlsx', lowStat, sheets, 'fp-low-skip', {
      workbookMetadata: metadata,
    })
    assert.equal(getWorkbookSheetsCacheStats().entries, 0)
    assert.equal(getCachedWorkbookEntry('/tmp/low-tier-preserved.xlsx', lowStat), null)
    assert.equal(
      metadata.preservedParts?.preservationTruncated,
      false,
      'skipping cache admission must never mutate or truncate active workbook preservedParts',
    )
    assert.equal(metadata.preservedParts?.totalBytes, threeMib)
  })

  withDeviceMemory(8, () => {
    const threeMib = 3 * 1024 * 1024
    const sevenMib = 7 * 1024 * 1024
    assert.equal(canPreservedPartsFitInCache(threeMib), true)
    assert.equal(canWorkbookCellCountFitInCache(10, threeMib), true)
    assert.equal(canPreservedPartsFitInCache(sevenMib), false)
    assert.equal(canWorkbookCellCountFitInCache(10, sevenMib), false)

    const fitsCase = buildMultiSheetWorkbookWithPreservedParts(4, threeMib, 0x6e)
    const medStat = { size: threeMib, modifiedAt: 1700000300000 }
    setCachedWorkbookSheets('/tmp/med-tier-fits.xlsx', medStat, fitsCase.sheets, 'fp-med-fits', {
      workbookMetadata: fitsCase.metadata,
    })
    const medDiag = getWorkbookSheetsCacheEntryDiagnostics('/tmp/med-tier-fits.xlsx')
    assert.ok(medDiag !== null)
    assert.equal(medDiag.sheetsCarryingMetadataCount, 0)
    assert.equal(medDiag.distinctPreservedBinaryBufferCount, 1)
  })
  clearWorkbookSheetsCache()

  console.log('Memory-tier caches, zero-copy file-io, and cache lifecycle tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
