/**
 * Regression suite for:
 * 1. Memory-tier cache budgets (low / medium / high via navigator.deviceMemory)
 * 2. Idle TTL and document.visibilitychange eviction across all 4 frontend caches
 * 3. Zero-copy default reads & opt-in cloning / detached-buffer safety in file-io.ts
 * 4. Single shared theme MutationObserver + window listener across 2,000 FileHoverCard subscribers
 * 5. Exited xterm runtime disposal in TerminalView and hasOpenedTerminal reset in BottomPanel
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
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
import {
  getSharedHoverCardThemeSnapshot,
  getSharedHoverCardThemeSubscriberCount,
  subscribeSharedHoverCardTheme,
} from '../src/components/file-manager/file-hover-card-theme'
import { desktopApi } from '../src/platform'
import { APP_THEME_EVENT } from '../src/lib/theme'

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
  // 1. Memory-tier classification & monotonic scaling across all 4 frontend cache tables.
  assert.equal(detectMemoryTier(0.5), 'low')
  assert.equal(detectMemoryTier(2), 'low')
  assert.equal(detectMemoryTier(4), 'medium')
  assert.equal(detectMemoryTier(6), 'medium')
  assert.equal(detectMemoryTier(8), 'high')
  assert.equal(detectMemoryTier(undefined), 'high')
  assert.equal(detectMemoryTier(null), 'high')

  for (const table of [
    PREPARED_FILE_CACHE_BUDGETS,
    PDF_FONT_CACHE_BUDGETS,
    XLSX_WORKBOOK_CACHE_BUDGETS,
    MONACO_MODEL_CACHE_BUDGETS,
  ]) {
    assert.ok(table.low.maxBytes < table.medium.maxBytes)
    assert.ok(table.medium.maxBytes < table.high.maxBytes)
    assert.ok(table.low.maxEntries < table.medium.maxEntries)
    assert.ok(table.medium.maxEntries < table.high.maxEntries)
  }
  assert.ok(CACHE_IDLE_TTL_MS.low < CACHE_IDLE_TTL_MS.medium)
  assert.ok(CACHE_IDLE_TTL_MS.medium < CACHE_IDLE_TTL_MS.high)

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
  setCachedWorkbookSheets('/tmp/vis-hidden.xlsx', stat, sampleSheet)
  assert.equal(getWorkbookSheetsCacheStats().entries, 1)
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
  const stopLifecycle = installCacheVisibilityLifecycle({ hiddenEvictDelayMs: 0, sweepIntervalMs: 60_000 })
  try {
    fakeDoc.visibilityState = 'hidden'
    for (const listener of docListeners.get('visibilitychange') ?? []) listener()
    assert.equal(getWorkbookSheetsCacheStats().entries, 0, 'visibilitychange hidden must evict workbook cache')
  } finally {
    stopLifecycle()
    ;(globalThis as Record<string, unknown>).document = prevDoc
    clearAllRegisteredCaches()
  }

  // 4. Shared theme store across 2,000 FileHoverCard subscribers uses at most 1 MutationObserver & 1 window listener.
  const prevWin = (globalThis as Record<string, unknown>).window
  const prevMO = (globalThis as Record<string, unknown>).MutationObserver
  let moConstructed = 0
  let moObserved = 0
  let moDisconnected = 0
  const moCallbacks: Array<() => void> = []
  let winAddCount = 0
  let winRemoveCount = 0
  let isDarkClass = false
  const winListeners = new Map<string, Set<() => void>>()

  ;(globalThis as Record<string, unknown>).window = {
    addEventListener(type: string, listener: () => void) {
      if (type === APP_THEME_EVENT) winAddCount += 1
      let set = winListeners.get(type)
      if (!set) {
        set = new Set()
        winListeners.set(type, set)
      }
      set.add(listener)
    },
    removeEventListener(type: string, listener: () => void) {
      if (type === APP_THEME_EVENT) winRemoveCount += 1
      winListeners.get(type)?.delete(listener)
    },
  }
  ;(globalThis as Record<string, unknown>).document = {
    documentElement: {
      classList: {
        contains(cls: string) {
          return cls === 'dark' && isDarkClass
        },
      },
    },
  }
  ;(globalThis as Record<string, unknown>).MutationObserver = class FakeMutationObserver {
    constructor(cb: () => void) {
      moConstructed += 1
      moCallbacks.push(cb)
    }
    observe() {
      moObserved += 1
    }
    disconnect() {
      moDisconnected += 1
    }
  }
  try {
    let notifications = 0
    const unsubs: Array<() => void> = []
    for (let i = 0; i < 2000; i += 1) {
      unsubs.push(subscribeSharedHoverCardTheme(() => {
        notifications += 1
      }))
    }
    assert.equal(getSharedHoverCardThemeSubscriberCount(), 2000)
    assert.equal(moConstructed, 1, '2,000 FileHoverCard rows must create at most 1 MutationObserver')
    assert.equal(moObserved, 1)
    assert.equal(winAddCount, 1, '2,000 FileHoverCard rows must attach at most 1 window theme listener')
    assert.equal(getSharedHoverCardThemeSnapshot(), false)

    // Flipping dark class notifies all 2,000 subscribers via the single observer.
    isDarkClass = true
    for (const cb of moCallbacks) cb()
    assert.equal(getSharedHoverCardThemeSnapshot(), true)
    assert.equal(notifications, 2000)

    // Unsubscribing all 2,000 rows disconnects the shared observer and removes the window listener.
    for (const unsub of unsubs) unsub()
    assert.equal(getSharedHoverCardThemeSubscriberCount(), 0)
    assert.equal(moDisconnected, 1)
    assert.equal(winRemoveCount, 1)
  } finally {
    ;(globalThis as Record<string, unknown>).window = prevWin
    ;(globalThis as Record<string, unknown>).document = prevDoc
    ;(globalThis as Record<string, unknown>).MutationObserver = prevMO
  }

  // 5. Source guards for TerminalView disposal, BottomPanel reset, App lifecycle, and Monaco/PDF cache wiring.
  const terminalSrc = readSource('src/components/layout/panel/TerminalView.tsx')
  assert.match(terminalSrc, /if\s*\(event\.type === 'exit'\)\s*\{\s*disposeRuntime\(session\.id\)/)
  assert.match(terminalSrc, /onRunningSessionsChange/)

  const bottomPanelSrc = readSource('src/components/layout/BottomPanel.tsx')
  assert.match(bottomPanelSrc, /setHasOpenedTerminal\(false\)/)
  assert.match(bottomPanelSrc, /onRunningSessionsChange=\{setHasRunningTerminalSessions\}/)

  const appSrc = readSource('src/App.tsx')
  assert.match(appSrc, /installCacheVisibilityLifecycle/)

  const pdfFontsSrc = readSource('src/lightweight-office/editors/use-pdf-worker-fonts.ts')
  assert.match(pdfFontsSrc, /export function clearCachedSystemFonts/)
  assert.match(pdfFontsSrc, /PDF_FONT_CACHE_BUDGETS/)

  const monacoSrc = readSource('src/lightweight-office/editors/use-monaco-document.tsx')
  assert.match(monacoSrc, /MONACO_MODEL_CACHE_BUDGETS/)
  assert.match(monacoSrc, /registerCacheEvictionParticipant/)

  console.log('Memory-tier caches, zero-copy file-io, shared theme observer, and terminal disposal tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
