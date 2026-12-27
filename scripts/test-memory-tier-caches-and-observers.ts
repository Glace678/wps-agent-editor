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
  MONACO_MODEL_CACHE_BUDGETS,
  PDF_FONT_CACHE_BUDGETS,
  PREPARED_FILE_CACHE_BUDGETS,
  resolveCacheBudget,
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
} from '../src/lightweight-office/utils/file-io'
import {
  clearWorkbookSheetsCache,
  getWorkbookSheetsCacheStats,
  setCachedWorkbookSheets,
} from '../src/lightweight-office/utils/xlsx-workbook-cache'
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
  ]) {
    assert.ok(table.low.maxBytes < table.medium.maxBytes)
    assert.ok(table.medium.maxBytes < table.high.maxBytes)
    assert.ok(table.low.maxEntries < table.medium.maxEntries)
    assert.ok(table.medium.maxEntries < table.high.maxEntries)
  }
  assert.ok(CACHE_IDLE_TTL_MS.low < CACHE_IDLE_TTL_MS.medium)
  assert.ok(CACHE_IDLE_TTL_MS.medium < CACHE_IDLE_TTL_MS.high)
  assert.equal(DEFAULT_HIDDEN_EVICT_DELAY_MS, 120_000)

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
    // Periodic idle sweep triggers Rust idle cache eviction.
    const activeSweep = capturedIntervals.find((entry) => !entry.cleared)
    assert.ok(activeSweep, 'visible lifecycle must schedule an idle sweep timer')
    activeSweep.fn()
    await Promise.resolve()
    assert.deepEqual(invokedCommands, ['documents_evict_idle_caches'])

    // Immediate hidden eviction triggers both frontend clear and Rust idle cache eviction.
    fakeDoc.visibilityState = 'hidden'
    for (const listener of docListeners.get('visibilitychange') ?? []) listener()
    await Promise.resolve()
    assert.equal(getWorkbookSheetsCacheStats().entries, 0, 'visibilitychange hidden with 0ms delay must evict workbook cache')
    assert.deepEqual(invokedCommands, ['documents_evict_idle_caches', 'documents_evict_idle_caches'])
  } finally {
    stopImmediateLifecycle()
  }

  // Delayed hidden eviction (120s) triggers Rust idle cache eviction once the timer fires.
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

  console.log('Memory-tier caches, zero-copy file-io, and cache lifecycle tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
