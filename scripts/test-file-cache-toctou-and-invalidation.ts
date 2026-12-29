/**
 * Regression suite for:
 * 1. Pre-read / post-read stat consistency (TOCTOU guard) across all 5 readers in file-io.ts
 * 2. Raw binary byteLength === statAfter.size guard in readFileBuffer and readFileBytes
 * 3. Immediate cache invalidation on PDF save (saveFileBuffer / use-pdf-save.ts) and
 *    desktop file mutations (files.rename, files.delete, files.historyRestore)
 * 4. 5-trial A/B verification of 0.00 MiB deleted-file retention and 0 stale cache hits
 * 5. Zero circular imports between src/platform/desktop.ts and src/lightweight-office/utils/file-io.ts
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  clearPreparedFileCache,
  getPreparedFileCacheStats,
  invalidatePreparedFileCache,
  onPreparedFileCacheInvalidate,
  readFileBuffer,
  readFileBytes,
  readPresentationBuffer,
  readPresentationBytes,
  readSpreadsheetBuffer,
  readSpreadsheetBytes,
  readWordBuffer,
  readWordBytes,
  saveFileBuffer,
} from '../src/lightweight-office/utils/file-io'
import {
  clearWorkbookSheetsCache,
  getWorkbookSheetsCacheStats,
  setCachedWorkbookSheets,
} from '../src/lightweight-office/utils/xlsx-workbook-cache'
import {
  configureTauriBindings,
  DESKTOP_COMMANDS,
  desktopApi,
  forgetFileGrant,
  registerFileGrant,
} from '../src/platform'
import type { FileStatInfo } from '../src/types/file'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const readSource = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8')

function makeStat(size: number, modifiedAt: number, extension = 'bin'): FileStatInfo {
  return {
    exists: true,
    size,
    modifiedAt,
    createdAt: modifiedAt,
    extension,
  }
}

function filledBytes(length: number, fill: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(length))
  bytes.fill(fill)
  return bytes
}

function prefixedSubarray(
  prefixLength: number,
  payloadLength: number,
  fill: number,
): Uint8Array<ArrayBuffer> {
  const backing = new Uint8Array(new ArrayBuffer(prefixLength + payloadLength))
  backing.fill(0xaa, 0, prefixLength)
  backing.fill(fill, prefixLength)
  return backing.subarray(prefixLength)
}

async function testToctouAcrossAllReaders(): Promise<void> {
  const prevStat = desktopApi.files.stat
  const prevReadFile = desktopApi.documents.readFile
  const prevPrepareWord = desktopApi.documents.prepareWord
  const prevPreparePresentation = desktopApi.documents.preparePresentation
  const prevPrepareSpreadsheet = desktopApi.documents.prepareSpreadsheet

  try {
    // Test both modifiedAt drift and size drift across all 5 read helpers.
    for (const driftKind of ['modifiedAt', 'size'] as const) {
      const stat1 = makeStat(4096, 1700000001000)
      const stat2 = driftKind === 'modifiedAt'
        ? makeStat(4096, 1700000002000)
        : makeStat(8192, 1700000001000)

      // 1a. readFileBuffer
      {
        clearPreparedFileCache()
        let statCalls = 0
        let readCalls = 0
        const stats = [stat1, stat2, stat2, stat2]
        desktopApi.files.stat = async () => stats[Math.min(statCalls++, stats.length - 1)]!
        desktopApi.documents.readFile = async () => {
          readCalls += 1
          return readCalls === 1
            ? filledBytes(stat1.size, 0x11)
            : filledBytes(stat2.size, 0x22)
        }

        const first = new Uint8Array(await readFileBuffer(`/tmp/toctou-buf-${driftKind}.bin`))
        assert.equal(first[0], 0x11)
        assert.equal(
          getPreparedFileCacheStats().entries,
          0,
          `readFileBuffer must skip caching when ${driftKind} changes during read`,
        )

        const second = new Uint8Array(await readFileBuffer(`/tmp/toctou-buf-${driftKind}.bin`))
        assert.equal(readCalls, 2, 'next readFileBuffer must hit disk instead of stale cache')
        assert.equal(second[0], 0x22, 'next readFileBuffer must return fresh bytes')
        assert.equal(getPreparedFileCacheStats().entries, 1, 'stable follow-up read must cache')
      }

      // 1b. readFileBytes
      {
        clearPreparedFileCache()
        let statCalls = 0
        let readCalls = 0
        const stats = [stat1, stat2, stat2, stat2]
        desktopApi.files.stat = async () => stats[Math.min(statCalls++, stats.length - 1)]!
        desktopApi.documents.readFile = async () => {
          readCalls += 1
          return readCalls === 1
            ? filledBytes(stat1.size, 0x11)
            : filledBytes(stat2.size, 0x22)
        }

        const first = await readFileBytes(`/tmp/toctou-bytes-${driftKind}.bin`)
        assert.equal(first[0], 0x11)
        assert.equal(
          getPreparedFileCacheStats().entries,
          0,
          `readFileBytes must skip caching when ${driftKind} changes during read`,
        )

        const second = await readFileBytes(`/tmp/toctou-bytes-${driftKind}.bin`)
        assert.equal(readCalls, 2, 'next readFileBytes must hit disk instead of stale cache')
        assert.equal(second[0], 0x22, 'next readFileBytes must return fresh bytes')
        assert.equal(getPreparedFileCacheStats().entries, 1)
      }

      // 1c. readWordBuffer
      {
        clearPreparedFileCache()
        let statCalls = 0
        let readCalls = 0
        const stats = [stat1, stat2, stat2, stat2]
        desktopApi.files.stat = async () => stats[Math.min(statCalls++, stats.length - 1)]!
        desktopApi.documents.prepareWord = async () => {
          readCalls += 1
          return {
            data: readCalls === 1 ? filledBytes(2048, 0x11) : filledBytes(2048, 0x22),
            encoding: 'binary',
            convertedFromLegacy: false,
            converter: null,
            nativeConversionFailed: false,
            normalizedLegacyImageCount: 0,
            normalizedTableCount: 0,
            removedUnderlineRunCount: 0,
          }
        }

        const first = await readWordBuffer(`/tmp/toctou-word-${driftKind}.docx`)
        assert.equal(new Uint8Array(first.buffer)[0], 0x11)
        assert.equal(
          getPreparedFileCacheStats().entries,
          0,
          `readWordBuffer must skip caching when ${driftKind} changes during read`,
        )

        const second = await readWordBuffer(`/tmp/toctou-word-${driftKind}.docx`)
        assert.equal(readCalls, 2, 'next readWordBuffer must hit disk instead of stale cache')
        assert.equal(new Uint8Array(second.buffer)[0], 0x22)
        assert.equal(getPreparedFileCacheStats().entries, 1)
      }

      // 1d. readPresentationBuffer
      {
        clearPreparedFileCache()
        let statCalls = 0
        let readCalls = 0
        const stats = [stat1, stat2, stat2, stat2]
        desktopApi.files.stat = async () => stats[Math.min(statCalls++, stats.length - 1)]!
        desktopApi.documents.preparePresentation = async () => {
          readCalls += 1
          return {
            data: readCalls === 1 ? filledBytes(2048, 0x11) : filledBytes(2048, 0x22),
            encoding: 'binary',
            convertedFromLegacy: false,
            converter: null,
            normalizedWmfCount: 0,
          }
        }

        const first = await readPresentationBuffer(`/tmp/toctou-ppt-${driftKind}.pptx`)
        assert.equal(new Uint8Array(first.buffer)[0], 0x11)
        assert.equal(
          getPreparedFileCacheStats().entries,
          0,
          `readPresentationBuffer must skip caching when ${driftKind} changes during read`,
        )

        const second = await readPresentationBuffer(`/tmp/toctou-ppt-${driftKind}.pptx`)
        assert.equal(readCalls, 2, 'next readPresentationBuffer must hit disk instead of stale cache')
        assert.equal(new Uint8Array(second.buffer)[0], 0x22)
        assert.equal(getPreparedFileCacheStats().entries, 1)
      }

      // 1e. readSpreadsheetBuffer
      {
        clearPreparedFileCache()
        let statCalls = 0
        let readCalls = 0
        const stats = [stat1, stat2, stat2, stat2]
        desktopApi.files.stat = async () => stats[Math.min(statCalls++, stats.length - 1)]!
        desktopApi.documents.prepareSpreadsheet = async () => {
          readCalls += 1
          return readCalls === 1 ? filledBytes(2048, 0x11) : filledBytes(2048, 0x22)
        }

        const first = await readSpreadsheetBuffer(`/tmp/toctou-xlsx-${driftKind}.xlsx`)
        assert.equal(new Uint8Array(first)[0], 0x11)
        assert.equal(
          getPreparedFileCacheStats().entries,
          0,
          `readSpreadsheetBuffer must skip caching when ${driftKind} changes during read`,
        )

        const second = await readSpreadsheetBuffer(`/tmp/toctou-xlsx-${driftKind}.xlsx`)
        assert.equal(readCalls, 2, 'next readSpreadsheetBuffer must hit disk instead of stale cache')
        assert.equal(new Uint8Array(second)[0], 0x22)
        assert.equal(getPreparedFileCacheStats().entries, 1)
      }
    }

    // 2. Raw binary readers reject caching when buffer.byteLength !== statAfter.size.
    clearPreparedFileCache()
    desktopApi.files.stat = async () => makeStat(4096, 1700000003000)
    desktopApi.documents.readFile = async () => filledBytes(2048, 0x33)

    const mismatchedBuf = await readFileBuffer('/tmp/size-mismatch-buf.bin')
    assert.equal(mismatchedBuf.byteLength, 2048)
    assert.equal(
      getPreparedFileCacheStats().entries,
      0,
      'readFileBuffer must reject caching when buffer.byteLength !== statAfter.size',
    )

    const mismatchedBytes = await readFileBytes('/tmp/size-mismatch-bytes.bin')
    assert.equal(mismatchedBytes.byteLength, 2048)
    assert.equal(
      getPreparedFileCacheStats().entries,
      0,
      'readFileBytes must reject caching when buffer.byteLength !== statAfter.size',
    )

    // 3. Missing statBefore or statAfter skips caching.
    clearPreparedFileCache()
    let missingStatCalls = 0
    desktopApi.files.stat = async () => {
      missingStatCalls += 1
      if (missingStatCalls === 1) return makeStat(1024, 1700000004000)
      return { exists: false, size: 0, modifiedAt: 0, createdAt: 0, extension: 'bin' }
    }
    desktopApi.documents.readFile = async () => filledBytes(1024, 0x44)
    await readFileBuffer('/tmp/disappeared-during-read.bin')
    assert.equal(getPreparedFileCacheStats().entries, 0, 'missing statAfter must skip caching')

    // 4. Invalidation during an in-flight read bumps invalidationEpoch and skips caching.
    clearPreparedFileCache()
    const stableStat = makeStat(1024, 1700000005000)
    desktopApi.files.stat = async () => stableStat
    desktopApi.documents.readFile = async () => {
      invalidatePreparedFileCache('/tmp/invalidated-inflight.bin')
      return filledBytes(1024, 0x55)
    }
    await readFileBuffer('/tmp/invalidated-inflight.bin')
    assert.equal(getPreparedFileCacheStats().entries, 0, 'epoch change during read must skip caching')
  } finally {
    desktopApi.files.stat = prevStat
    desktopApi.documents.readFile = prevReadFile
    desktopApi.documents.prepareWord = prevPrepareWord
    desktopApi.documents.preparePresentation = prevPreparePresentation
    desktopApi.documents.prepareSpreadsheet = prevPrepareSpreadsheet
    clearPreparedFileCache()
  }
}

async function testMutationsAndPdfSaveInvalidation(): Promise<void> {
  const prevStat = desktopApi.files.stat
  const prevReadFile = desktopApi.documents.readFile
  const prevSaveBinary = desktopApi.documents.saveBinary

  const invalidatedPaths: Array<string | undefined> = []
  const unsubscribe = onPreparedFileCacheInvalidate((filePath) => {
    invalidatedPaths.push(filePath)
  })

  try {
    const sampleSheet = [{ name: 'Sheet1', celldata: [{ r: 0, c: 0, v: { v: 'ok' } }] }] as never
    const fileSize = 4 * 1024 * 1024 // 4 MiB
    const stat = makeStat(fileSize, 1700000010000, 'pdf')

    const seedCache = async (filePath: string) => {
      desktopApi.files.stat = async () => stat
      desktopApi.documents.readFile = async () => filledBytes(fileSize, 0x11)
      await readFileBuffer(filePath)
      setCachedWorkbookSheets(filePath, { size: stat.size, modifiedAt: stat.modifiedAt }, sampleSheet)
      assert.equal(getPreparedFileCacheStats().entries, 1)
      assert.equal(getPreparedFileCacheStats().bytes, fileSize)
      assert.equal(getWorkbookSheetsCacheStats().entries, 1)
    }

    // PDF save via saveFileBuffer invalidates immediately.
    clearPreparedFileCache()
    clearWorkbookSheetsCache()
    invalidatedPaths.length = 0
    await seedCache('/tmp/report.pdf')
    let savedBytesLen = 0
    desktopApi.documents.saveBinary = async (_path, data) => {
      savedBytesLen = (data as Uint8Array).byteLength
      return { success: true }
    }
    await saveFileBuffer('/tmp/report.pdf', filledBytes(512, 0x22).buffer)
    assert.equal(savedBytesLen, 512)
    assert.equal(getPreparedFileCacheStats().entries, 0, 'PDF saveFileBuffer must evict preparedFileCache')
    assert.equal(getPreparedFileCacheStats().bytes, 0)
    assert.equal(getWorkbookSheetsCacheStats().entries, 0, 'PDF saveFileBuffer must cascade to downstream caches')
    assert.deepEqual(invalidatedPaths, ['/tmp/report.pdf'])

    // Desktop file mutations via desktopApi.files.{delete,rename,historyRestore}.
    let mockCommandResult: unknown = { success: true }
    configureTauriBindings({
      invoke: async <T>(command: string) => {
        if (
          command === DESKTOP_COMMANDS.files.delete
          || command === DESKTOP_COMMANDS.files.rename
          || command === DESKTOP_COMMANDS.files.historyRestore
        ) {
          return mockCommandResult as T
        }
        throw new Error(`Unexpected command: ${command}`)
      },
    })

    // files.delete (success)
    clearPreparedFileCache()
    clearWorkbookSheetsCache()
    invalidatedPaths.length = 0
    await seedCache('/tmp/deleted.xlsx')
    registerFileGrant({ path: '/tmp/deleted.xlsx', grantId: 'grant-del' }, 'document')
    mockCommandResult = { success: true }
    await desktopApi.files.delete('/tmp/deleted.xlsx')
    assert.equal(getPreparedFileCacheStats().entries, 0, 'files.delete must evict preparedFileCache')
    assert.equal(getPreparedFileCacheStats().bytes, 0)
    assert.equal(getWorkbookSheetsCacheStats().entries, 0, 'files.delete must evict xlsxWorkbookCache')
    assert.deepEqual(invalidatedPaths, ['/tmp/deleted.xlsx'])

    // files.rename (success) evicts both source and target path if different
    clearPreparedFileCache()
    clearWorkbookSheetsCache()
    invalidatedPaths.length = 0
    await seedCache('/tmp/old-name.xlsx')
    registerFileGrant({ path: '/tmp/old-name.xlsx', grantId: 'grant-ren' }, 'document')
    mockCommandResult = { success: true, path: '/tmp/new-name.xlsx', grantId: 'grant-new' }
    await desktopApi.files.rename('/tmp/old-name.xlsx', 'new-name.xlsx')
    assert.equal(getPreparedFileCacheStats().entries, 0, 'files.rename must evict preparedFileCache')
    assert.equal(getPreparedFileCacheStats().bytes, 0)
    assert.equal(getWorkbookSheetsCacheStats().entries, 0, 'files.rename must evict xlsxWorkbookCache')
    assert.deepEqual(invalidatedPaths, ['/tmp/old-name.xlsx', '/tmp/new-name.xlsx'])
    forgetFileGrant('/tmp/new-name.xlsx')

    // files.historyRestore (success)
    clearPreparedFileCache()
    clearWorkbookSheetsCache()
    invalidatedPaths.length = 0
    await seedCache('/tmp/restored.xlsx')
    registerFileGrant({ path: '/tmp/restored.xlsx', grantId: 'grant-hist' }, 'document')
    mockCommandResult = { success: true }
    await desktopApi.files.historyRestore('/tmp/restored.xlsx', 'v1')
    assert.equal(getPreparedFileCacheStats().entries, 0, 'files.historyRestore must evict preparedFileCache')
    assert.equal(getPreparedFileCacheStats().bytes, 0)
    assert.equal(getWorkbookSheetsCacheStats().entries, 0, 'files.historyRestore must evict xlsxWorkbookCache')
    assert.deepEqual(invalidatedPaths, ['/tmp/restored.xlsx'])
    forgetFileGrant('/tmp/restored.xlsx')

    // Failed mutations (success: false) must NOT evict cache entries.
    clearPreparedFileCache()
    clearWorkbookSheetsCache()
    invalidatedPaths.length = 0
    await seedCache('/tmp/keep-on-fail.xlsx')
    registerFileGrant({ path: '/tmp/keep-on-fail.xlsx', grantId: 'grant-fail' }, 'document')
    mockCommandResult = { success: false }
    await desktopApi.files.delete('/tmp/keep-on-fail.xlsx')
    await desktopApi.files.rename('/tmp/keep-on-fail.xlsx', 'other.xlsx')
    await desktopApi.files.historyRestore('/tmp/keep-on-fail.xlsx', 'v1')
    assert.equal(getPreparedFileCacheStats().entries, 1, 'failed mutations must not evict cache')
    assert.equal(invalidatedPaths.length, 0)
    forgetFileGrant('/tmp/keep-on-fail.xlsx')
  } finally {
    unsubscribe()
    configureTauriBindings(undefined)
    desktopApi.files.stat = prevStat
    desktopApi.documents.readFile = prevReadFile
    desktopApi.documents.saveBinary = prevSaveBinary
    clearPreparedFileCache()
    clearWorkbookSheetsCache()
  }
}

async function runFiveTrialABBenchmark(): Promise<void> {
  const prevStat = desktopApi.files.stat
  const prevReadFile = desktopApi.documents.readFile
  const prevSaveBinary = desktopApi.documents.saveBinary
  const MIB = 1024 * 1024
  const PAYLOAD_BYTES = 12 * MIB // 12.00 MiB (Probe T2)

  try {
    configureTauriBindings({
      invoke: async <T>(command: string) => {
        if (command === DESKTOP_COMMANDS.files.delete) {
          return { success: true } as T
        }
        if (command === DESKTOP_COMMANDS.files.rename) {
          return { success: true, path: '/tmp/probe-t2-renamed.pdf', grantId: 'grant-t2-ren' } as T
        }
        if (command === DESKTOP_COMMANDS.files.historyRestore) {
          return { success: true } as T
        }
        throw new Error(`Unexpected command: ${command}`)
      },
    })
    desktopApi.documents.saveBinary = async () => ({ success: true })

    for (let trial = 1; trial <= 5; trial += 1) {
      // Part A: Concurrent write during read must yield 0 stale 0x11 cache hits.
      clearPreparedFileCache()
      let statIdx = 0
      let readIdx = 0
      const stats = [
        makeStat(4096, 1700000100000 + trial * 10),
        makeStat(4096, 1700000100001 + trial * 10),
        makeStat(4096, 1700000100001 + trial * 10),
        makeStat(4096, 1700000100001 + trial * 10),
      ]
      desktopApi.files.stat = async () => stats[Math.min(statIdx++, stats.length - 1)]!
      desktopApi.documents.readFile = async () => {
        readIdx += 1
        return readIdx === 1 ? filledBytes(4096, 0x11) : filledBytes(4096, 0x22)
      }
      const r1 = await readFileBytes(`/tmp/probe-t2-race-${trial}.bin`)
      const r2 = await readFileBytes(`/tmp/probe-t2-race-${trial}.bin`)
      assert.equal(r1[0], 0x11)
      assert.equal(r2[0], 0x22, `trial ${trial}: must not serve stale 0x11 cache hit`)

      // Part B: 12.00 MiB cached file retention drops to 0.00 MiB immediately after
      // delete, rename, historyRestore, and PDF save.
      for (const op of ['delete', 'rename', 'historyRestore', 'pdfSave'] as const) {
        clearPreparedFileCache()
        const targetPath = `/tmp/probe-t2-${op}-${trial}.pdf`
        const stat = makeStat(PAYLOAD_BYTES, 1700000200000 + trial, 'pdf')
        desktopApi.files.stat = async () => stat
        desktopApi.documents.readFile = async () => filledBytes(PAYLOAD_BYTES, 0x11)
        await readFileBuffer(targetPath)
        assert.equal(getPreparedFileCacheStats().bytes, PAYLOAD_BYTES, `trial ${trial} ${op}: baseline cached 12.00 MiB`)

        if (op === 'pdfSave') {
          await saveFileBuffer(targetPath, filledBytes(1024, 0x22).buffer)
        } else {
          registerFileGrant({ path: targetPath, grantId: `grant-${op}-${trial}` }, 'document')
          if (op === 'delete') {
            await desktopApi.files.delete(targetPath)
          } else if (op === 'rename') {
            await desktopApi.files.rename(targetPath, 'probe-t2-renamed.pdf')
            forgetFileGrant('/tmp/probe-t2-renamed.pdf')
          } else {
            await desktopApi.files.historyRestore(targetPath, 'v1')
            forgetFileGrant(targetPath)
          }
        }
        assert.equal(
          getPreparedFileCacheStats().bytes,
          0,
          `trial ${trial} ${op}: retained bytes must be 0.00 MiB immediately`,
        )
      }
    }
  } finally {
    configureTauriBindings(undefined)
    desktopApi.files.stat = prevStat
    desktopApi.documents.readFile = prevReadFile
    desktopApi.documents.saveBinary = prevSaveBinary
    clearPreparedFileCache()
  }
}

function testSourceGuardsAndNoCircularImports(): void {
  const desktopSrc = readSource('src/platform/desktop.ts')
  assert.doesNotMatch(
    desktopSrc,
    /(?:import|export)\s[\s\S]*?from\s+['"][^'"]*(?:lightweight-office|file-io|cache-lifecycle)[^'"]*['"]/,
    'src/platform/desktop.ts must never import file-io, lightweight-office, or cache-lifecycle',
  )
  assert.match(desktopSrc, /export function subscribeDesktopFileMutation\(/)
  assert.match(desktopSrc, /export function evictDesktopBackendIdleCaches\(/)

  const cacheLifecycleSrc = readSource('src/lib/cache-lifecycle.ts')
  assert.doesNotMatch(
    cacheLifecycleSrc,
    /(?:import|export)\s[\s\S]*?from\s+['"][^'"]*(?:@\/lightweight-office|file-io)[^'"]*['"]/,
    'src/lib/cache-lifecycle.ts must never import lightweight-office or file-io',
  )
  assert.match(
    cacheLifecycleSrc,
    /from\s+['"]@\/platform\/desktop['"]/,
    'src/lib/cache-lifecycle.ts must unidirectionally import desktop mutation and eviction hooks from @/platform/desktop',
  )
  assert.match(
    cacheLifecycleSrc,
    /\blet backendIdleCacheEvictor\b/,
    'src/lib/cache-lifecycle.ts must declare backendIdleCacheEvictor with let once the cycle is eliminated',
  )
  assert.doesNotMatch(
    cacheLifecycleSrc,
    /\bvar backendIdleCacheEvictor\b/,
    'src/lib/cache-lifecycle.ts must not rely on var TDZ hoisting for backendIdleCacheEvictor',
  )

  const windowEventsSrc = readSource('src/lib/window-events.ts')
  assert.match(
    windowEventsSrc,
    /import\s+\{\s*isTauriAvailable\s*\}\s+from\s+['"]@\/platform\/transport['"]/,
    'src/lib/window-events.ts must import isTauriAvailable directly from @/platform/transport',
  )
  assert.doesNotMatch(
    windowEventsSrc,
    /from\s+['"]@\/platform['"]/,
    'src/lib/window-events.ts must not import from the @/platform barrel',
  )

  const pdfSaveSrc = readSource('src/lightweight-office/editors/use-pdf-save.ts')
  assert.match(pdfSaveSrc, /saveFileBuffer\(\s*(?:target\.path|writeTargetPath),\s*result\.data\b/)
  assert.doesNotMatch(
    pdfSaveSrc,
    /desktopApi\.documents\.saveBinary\(/,
    'use-pdf-save.ts must route binary writes through saveFileBuffer rather than bypassing cache invalidation',
  )
}

async function testNonZeroByteOffsetViews(): Promise<void> {
  const prevStat = desktopApi.files.stat
  const prevReadFile = desktopApi.documents.readFile
  const prevPrepareWord = desktopApi.documents.prepareWord
  const prevPreparePresentation = desktopApi.documents.preparePresentation
  const prevPrepareSpreadsheet = desktopApi.documents.prepareSpreadsheet
  const prevSaveBinary = desktopApi.documents.saveBinary

  try {
    // 1. Cache byte accounting counts payload.byteLength (not backing buffer.byteLength)
    //    across raw binary, word, presentation, and spreadsheet subarray views.
    clearPreparedFileCache()
    const prefix = 64
    const payloadSize = 2048
    const stat = makeStat(payloadSize, 1700000300000)
    const rawSubarray = prefixedSubarray(prefix, payloadSize, 0x31)
    const wordSubarray = prefixedSubarray(prefix, payloadSize, 0x32)
    const pptSubarray = prefixedSubarray(prefix, payloadSize, 0x33)
    const xlsxSubarray = prefixedSubarray(prefix, payloadSize, 0x34)

    desktopApi.files.stat = async () => stat
    desktopApi.documents.readFile = async () => rawSubarray
    desktopApi.documents.prepareWord = async () => ({
      data: wordSubarray,
      encoding: 'binary',
      convertedFromLegacy: false,
      converter: null,
      nativeConversionFailed: false,
      normalizedLegacyImageCount: 0,
      normalizedTableCount: 0,
      removedUnderlineRunCount: 0,
    })
    desktopApi.documents.preparePresentation = async () => ({
      data: pptSubarray,
      encoding: 'binary',
      convertedFromLegacy: false,
      converter: null,
      normalizedWmfCount: 0,
    })
    desktopApi.documents.prepareSpreadsheet = async () => xlsxSubarray

    const fileView = await readFileBytes('/tmp/subarray-view.bin')
    assert.equal(fileView.buffer, rawSubarray.buffer)
    assert.equal(fileView.byteOffset, prefix)
    assert.equal(fileView.byteLength, payloadSize)
    assert.equal(getPreparedFileCacheStats().entries, 1)
    assert.equal(getPreparedFileCacheStats().bytes, payloadSize)

    const wordView = await readWordBytes('/tmp/subarray-view.docx')
    assert.equal(wordView.buffer, wordSubarray.buffer)
    assert.equal(wordView.byteOffset, prefix)
    assert.equal(getPreparedFileCacheStats().entries, 2)
    assert.equal(getPreparedFileCacheStats().bytes, payloadSize * 2)

    const pptView = await readPresentationBytes('/tmp/subarray-view.pptx')
    assert.equal(pptView.buffer, pptSubarray.buffer)
    assert.equal(pptView.byteOffset, prefix)
    assert.equal(getPreparedFileCacheStats().entries, 3)
    assert.equal(getPreparedFileCacheStats().bytes, payloadSize * 3)

    const xlsxView = await readSpreadsheetBytes('/tmp/subarray-view.xlsx')
    assert.equal(xlsxView.buffer, xlsxSubarray.buffer)
    assert.equal(xlsxView.byteOffset, prefix)
    assert.equal(getPreparedFileCacheStats().entries, 4)
    assert.equal(getPreparedFileCacheStats().bytes, payloadSize * 4)

    // Clone isolation returns standalone byteOffset === 0 views without mutating prefix or payload.
    const clonedXlsx = await readSpreadsheetBytes('/tmp/subarray-view.xlsx', { clone: true })
    assert.equal(clonedXlsx.byteOffset, 0)
    assert.notEqual(clonedXlsx.buffer, xlsxSubarray.buffer)
    clonedXlsx[0] = 0xfe
    assert.equal(xlsxSubarray[0], 0x34)
    assert.equal(new Uint8Array(xlsxSubarray.buffer)[0], 0xaa)

    // 2. Raw size mismatch guard checks payload.byteLength (not backing buffer.byteLength).
    clearPreparedFileCache()
    desktopApi.files.stat = async () => makeStat(prefix + payloadSize, 1700000301000)
    desktopApi.documents.readFile = async () => prefixedSubarray(prefix, payloadSize, 0x41)
    const mismatchedSubarray = await readFileBytes('/tmp/subarray-size-mismatch.bin')
    assert.equal(mismatchedSubarray.byteLength, payloadSize)
    assert.equal(
      getPreparedFileCacheStats().entries,
      0,
      'readFileBytes must compare payload.byteLength (not backing buffer size) against statAfter.size',
    )

    // 3. TOCTOU drift skips caching for non-zero byteOffset subarray views.
    clearPreparedFileCache()
    let toctouStatIdx = 0
    let toctouReads = 0
    const toctouStats = [
      makeStat(payloadSize, 1700000302000),
      makeStat(payloadSize, 1700000303000),
      makeStat(payloadSize, 1700000303000),
      makeStat(payloadSize, 1700000303000),
    ]
    desktopApi.files.stat = async () => toctouStats[Math.min(toctouStatIdx++, toctouStats.length - 1)]!
    desktopApi.documents.prepareSpreadsheet = async () => {
      toctouReads += 1
      return toctouReads === 1
        ? prefixedSubarray(prefix, payloadSize, 0x51)
        : prefixedSubarray(prefix, payloadSize, 0x52)
    }
    const staleXlsx = await readSpreadsheetBytes('/tmp/subarray-toctou.xlsx')
    assert.equal(staleXlsx[0], 0x51)
    assert.equal(getPreparedFileCacheStats().entries, 0)
    const freshXlsx = await readSpreadsheetBytes('/tmp/subarray-toctou.xlsx')
    assert.equal(toctouReads, 2)
    assert.equal(freshXlsx[0], 0x52)
    assert.equal(getPreparedFileCacheStats().entries, 1)
    assert.equal(getPreparedFileCacheStats().bytes, payloadSize)

    // 4. saveFileBuffer accepts a non-zero byteOffset Uint8Array directly and invalidates cache.
    let savedView: Uint8Array | null = null
    desktopApi.documents.saveBinary = async (_path, data) => {
      savedView = data as Uint8Array
      return { success: true }
    }
    const writeSubarray = prefixedSubarray(16, 128, 0x66)
    await saveFileBuffer('/tmp/subarray-toctou.xlsx', writeSubarray)
    assert.equal(savedView, writeSubarray, 'saveFileBuffer must forward Uint8Array views without copying')
    assert.equal(getPreparedFileCacheStats().entries, 0)
    assert.equal(getPreparedFileCacheStats().bytes, 0)

    // 5. Detached backing ArrayBuffer invalidates cached subarray view on next read.
    clearPreparedFileCache()
    const detachStat = makeStat(payloadSize, 1700000304000)
    const detachableBacking = new ArrayBuffer(prefix + payloadSize)
    const detachableView = new Uint8Array(detachableBacking, prefix, payloadSize)
    detachableView.fill(0x71)
    let detachReads = 0
    desktopApi.files.stat = async () => detachStat
    desktopApi.documents.readFile = async () => {
      detachReads += 1
      return detachReads === 1 ? detachableView : prefixedSubarray(prefix, payloadSize, 0x72)
    }
    const firstDetachRead = await readFileBytes('/tmp/subarray-detach.bin')
    assert.equal(firstDetachRead[0], 0x71)
    assert.equal(getPreparedFileCacheStats().entries, 1)
    // Detach the underlying backing buffer externally.
    structuredClone(detachableBacking, { transfer: [detachableBacking] })
    const afterDetachRead = await readFileBytes('/tmp/subarray-detach.bin')
    assert.equal(detachReads, 2, 'detached cached subarray view must be evicted and re-read')
    assert.equal(afterDetachRead[0], 0x72)
    assert.equal(getPreparedFileCacheStats().bytes, payloadSize)
  } finally {
    desktopApi.files.stat = prevStat
    desktopApi.documents.readFile = prevReadFile
    desktopApi.documents.prepareWord = prevPrepareWord
    desktopApi.documents.preparePresentation = prevPreparePresentation
    desktopApi.documents.prepareSpreadsheet = prevPrepareSpreadsheet
    desktopApi.documents.saveBinary = prevSaveBinary
    clearPreparedFileCache()
  }
}

async function main(): Promise<void> {
  await testToctouAcrossAllReaders()
  await testMutationsAndPdfSaveInvalidation()
  await testNonZeroByteOffsetViews()
  await runFiveTrialABBenchmark()
  testSourceGuardsAndNoCircularImports()
  console.log('File cache TOCTOU and mutation invalidation tests passed (5-trial A/B: 0 stale hits, 0.00 MiB retained)')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
