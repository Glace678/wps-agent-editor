/**
 * Unit tests for xlsxWorkbookCache:
 * 1. Deduplicated preservedParts storage (1x actual resident ArrayBuffer memory
 *    matching 1x estimatedBytes under medium-tier 15 MiB budget).
 * 2. Budget-boundary LRU eviction and single-entry ceiling enforcement.
 * 3. Snapshot isolation for Uint8Array / TypedArray / DataView / ArrayBuffer
 *    (both in preservedParts and arbitrary nested sheet fields, with and without skipClone).
 * 4. Sheet-only __waeWorkbookMetadata fallback when metadata.workbookMetadata is omitted.
 */
import assert from 'node:assert/strict'
import v8 from 'node:v8'
import vm from 'node:vm'
import type { Sheet } from '@fortune-sheet/core'
import { XLSX_WORKBOOK_CACHE_BUDGETS } from '../src/lib/memory-tier'
import { createEmptyUnmodeledPartCounts } from '../src/lightweight-office/utils/xlsx-charts'
import {
  attachWorkbookMetadataToSheets,
  extractWorkbookMetadataFromSheets,
  WORKBOOK_METADATA_CARRIER_KEY,
  type XlsxWorkbookMetadata,
} from '../src/lightweight-office/utils/xlsx-defined-names'
import {
  clearWorkbookSheetsCache,
  estimateWorkbookSheetsBytes,
  getCachedWorkbookEntry,
  getCachedWorkbookSheets,
  getWorkbookSheetsCacheStats,
  setCachedWorkbookSheets,
} from '../src/lightweight-office/utils/xlsx-workbook-cache'

const MIB = 1024 * 1024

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

function getGc(): (() => void) | null {
  if (typeof globalThis.gc === 'function') {
    return globalThis.gc
  }
  try {
    v8.setFlagsFromString('--expose-gc')
    const gcFn = vm.runInNewContext('gc')
    return typeof gcFn === 'function' ? (gcFn as () => void) : null
  } catch {
    return null
  }
}

function makePreservedPartsMetadata(
  byteLength: number,
  fillByte: number,
  partPath = 'xl/media/blob.bin',
): { metadata: XlsxWorkbookMetadata; raw: Uint8Array } {
  const raw = new Uint8Array(byteLength)
  raw.fill(fillByte)
  const metadata: XlsxWorkbookMetadata = {
    definedNames: [{ name: `Name_${fillByte}`, formula: 'Sheet1!$A$1' }],
    importedSheetNames: { 'sheet-1': 'Sheet1' },
    preservedParts: {
      counts: { ...createEmptyUnmodeledPartCounts(), embeddedCharts: 1 },
      preservationTruncated: false,
      totalBytes: byteLength,
      parts: {
        [partPath]: {
          path: partPath,
          content: raw,
          isBinary: true,
          byteLength,
        },
      },
      contentTypeOverrides: [],
      contentTypeDefaults: [],
      workbookRelationships: [],
      chartsheets: [],
      sheets: [],
    },
  }
  return { metadata, raw }
}

function makeSampleSheets(
  sheetName: string,
  metadata?: XlsxWorkbookMetadata,
): Sheet[] {
  const sheets: Sheet[] = [
    {
      id: 'sheet-1',
      name: sheetName,
      celldata: [{ r: 0, c: 0, v: { v: sheetName } }],
    } as Sheet,
  ]
  if (metadata) {
    attachWorkbookMetadataToSheets(sheets, metadata)
  }
  return sheets
}

function storePreservedBook(
  filePath: string,
  stat: { size: number; modifiedAt: number },
  sheetName: string,
  byteLength: number,
  fillByte: number,
  fingerprint: string,
): number {
  const { metadata } = makePreservedPartsMetadata(byteLength, fillByte)
  const sheets = makeSampleSheets(sheetName, metadata)
  const estimated = estimateWorkbookSheetsBytes(sheets, metadata)
  setCachedWorkbookSheets(filePath, stat, sheets, fingerprint, {
    workbookMetadata: metadata,
  })
  // Caller sheets must remain intact (not mutated by setCachedWorkbookSheets).
  assert.equal(extractWorkbookMetadataFromSheets(sheets), metadata)
  return estimated
}

function testBudgetResidentMemoryAndEviction(): void {
  const gc = getGc()
  clearWorkbookSheetsCache()
  const stat = { size: 5 * MIB, modifiedAt: 1_700_000_000_000 }

  withDeviceMemory(8, () => {
    // Medium tier: maxEntries = 4, maxBytes = 15 MiB, maxEntryBytes = 8 MiB
    assert.equal(XLSX_WORKBOOK_CACHE_BUDGETS.medium.maxBytes, 15 * MIB)
    assert.equal(XLSX_WORKBOOK_CACHE_BUDGETS.medium.maxEntryBytes, 8 * MIB)

    if (gc) {
      gc()
      gc()
    }
    const baselineArrayBuffers = process.memoryUsage().arrayBuffers

    // Store two 5 MiB preservedParts workbooks via a helper so caller locals leave
    // the stack frame and can be collected, leaving only what xlsxWorkbookCache retains.
    const est1 = storePreservedBook('/tmp/wb-5mb-1.xlsx', stat, 'Book1', 5 * MIB, 0x11, 'fp-1')
    const est2 = storePreservedBook('/tmp/wb-5mb-2.xlsx', stat, 'Book2', 5 * MIB, 0x22, 'fp-2')
    const expectedTwoEntriesBytes = est1 + est2

    const statsAfterTwo = getWorkbookSheetsCacheStats()
    assert.equal(statsAfterTwo.entries, 2)
    assert.equal(statsAfterTwo.estimatedBytes, expectedTwoEntriesBytes)
    assert.ok(
      statsAfterTwo.estimatedBytes >= 10 * MIB && statsAfterTwo.estimatedBytes < 11 * MIB,
      `expected ~10 MiB estimatedBytes for two 5 MiB workbooks, got ${statsAfterTwo.estimatedBytes}`,
    )

    if (gc) {
      gc()
      gc()
      const residentDelta = process.memoryUsage().arrayBuffers - baselineArrayBuffers
      // Before deduplication, 2 x 5 MiB retained ~20 MiB (2x). With deduplication,
      // retained ArrayBuffer memory must match ~10 MiB (1x, well under 14 MiB).
      assert.ok(
        residentDelta >= 9 * MIB && residentDelta < 14 * MIB,
        `expected ~10 MiB resident ArrayBuffer delta (1x), got ${(residentDelta / MIB).toFixed(2)} MiB`,
      )
    }

    // Storing a 3rd 5 MiB workbook pushes total over 15 MiB budget -> evicts oldest (wb-1).
    storePreservedBook('/tmp/wb-5mb-3.xlsx', stat, 'Book3', 5 * MIB, 0x33, 'fp-3')

    const statsAfterThree = getWorkbookSheetsCacheStats()
    assert.equal(statsAfterThree.entries, 2, 'oldest 5 MiB workbook should be evicted at 15 MiB budget')
    assert.ok(statsAfterThree.estimatedBytes <= 15 * MIB)
    assert.equal(getCachedWorkbookEntry('/tmp/wb-5mb-1.xlsx', stat), null)
    assert.ok(getCachedWorkbookEntry('/tmp/wb-5mb-2.xlsx', stat) !== null)
    assert.ok(getCachedWorkbookEntry('/tmp/wb-5mb-3.xlsx', stat) !== null)

    // Single workbook exceeding maxEntryBytes (8 MiB on medium tier) is rejected
    // and invalidates any previous entry at the same path.
    storePreservedBook('/tmp/wb-5mb-2.xlsx', stat, 'HugeBook', 9 * MIB, 0x44, 'fp-huge')
    assert.equal(getCachedWorkbookEntry('/tmp/wb-5mb-2.xlsx', stat), null)
    assert.equal(getWorkbookSheetsCacheStats().entries, 1)
  })

  clearWorkbookSheetsCache()
}

function testPreservedPartsReferenceIsolationAndSingleHitCopy(): void {
  clearWorkbookSheetsCache()
  const stat = { size: 4096, modifiedAt: 1_700_000_000_100 }

  for (const skipClone of [false, true] as const) {
    const { metadata, raw } = makePreservedPartsMetadata(64, 0x5a)
    const sheets = makeSampleSheets(`Iso_${String(skipClone)}`, metadata)
    const filePath = `/tmp/iso-${String(skipClone)}.xlsx`

    setCachedWorkbookSheets(
      filePath,
      stat,
      sheets,
      `fp-${String(skipClone)}`,
      { workbookMetadata: metadata },
      skipClone ? { skipClone: true } : undefined,
    )

    // Caller sheets still carry the original metadata reference (not mutated).
    assert.equal((sheets[0] as Record<string, unknown>)[WORKBOOK_METADATA_CARRIER_KEY], metadata)

    // Mutate caller's raw Uint8Array after caching; cache must remain isolated.
    raw[0] = 0xff

    const hit1 = getCachedWorkbookEntry(filePath, stat)
    assert.ok(hit1 !== null)
    assert.ok(hit1.workbookMetadata?.preservedParts)
    const sheetMeta1 = extractWorkbookMetadataFromSheets(hit1.sheets)
    // Single hit must share one cloned workbookMetadata between entry and sheets (no 3rd copy).
    assert.equal(
      sheetMeta1,
      hit1.workbookMetadata,
      'getCachedWorkbookEntry must attach the same cloned workbookMetadata instance to sheets',
    )

    const part1 = hit1.workbookMetadata.preservedParts.parts['xl/media/blob.bin']
    assert.ok(part1.content instanceof Uint8Array)
    assert.notEqual(part1.content, raw, 'returned Uint8Array must not be the same reference as input raw')
    assert.notEqual(part1.content.buffer, raw.buffer, 'returned Uint8Array must not share backing ArrayBuffer with input raw')
    assert.equal(part1.content[0], 0x5a, 'mutating caller input must not corrupt cached Uint8Array')

    // Mutate hit1's Uint8Array; subsequent hit2 must still see original bytes.
    part1.content[0] = 0xaa

    const hit2 = getCachedWorkbookEntry(filePath, stat)
    assert.ok(hit2 !== null)
    const part2 = hit2.workbookMetadata?.preservedParts?.parts['xl/media/blob.bin']
    assert.ok(part2?.content instanceof Uint8Array)
    assert.notEqual(part2.content, part1.content)
    assert.equal(part2.content[0], 0x5a, 'mutating returned hit must not corrupt cached Uint8Array')
  }

  clearWorkbookSheetsCache()
}

function testSheetOnlyWorkbookMetadataFallback(): void {
  clearWorkbookSheetsCache()
  const stat = { size: 4096, modifiedAt: 1_700_000_000_200 }
  const { metadata, raw } = makePreservedPartsMetadata(128, 0x7c)
  const sheets = makeSampleSheets('SheetOnlyMeta', metadata)

  // Omit metadata.workbookMetadata; cache must extract from sheets.
  setCachedWorkbookSheets('/tmp/sheet-only-meta.xlsx', stat, sheets, 'fp-sheet-only')

  const stats = getWorkbookSheetsCacheStats()
  assert.equal(stats.entries, 1)
  assert.ok(stats.estimatedBytes >= 128)

  // Mutate caller's raw bytes after storing.
  raw[0] = 0x00

  const hit = getCachedWorkbookEntry('/tmp/sheet-only-meta.xlsx', stat)
  assert.ok(hit !== null)
  assert.ok(hit.workbookMetadata?.preservedParts)
  assert.equal(extractWorkbookMetadataFromSheets(hit.sheets), hit.workbookMetadata)
  const part = hit.workbookMetadata.preservedParts.parts['xl/media/blob.bin']
  assert.ok(part.content instanceof Uint8Array)
  assert.notEqual(part.content, raw)
  assert.equal(part.content[0], 0x7c)

  // getCachedWorkbookSheets also receives sheets with re-attached isolated metadata.
  const hitSheets = getCachedWorkbookSheets('/tmp/sheet-only-meta.xlsx', stat)
  assert.ok(hitSheets !== null)
  const attachedMeta = extractWorkbookMetadataFromSheets(hitSheets)
  assert.ok(attachedMeta?.preservedParts)
  const attachedPart = attachedMeta.preservedParts.parts['xl/media/blob.bin']
  assert.ok(attachedPart.content instanceof Uint8Array)
  assert.notEqual(attachedPart.content, raw)
  assert.equal(attachedPart.content[0], 0x7c)

  clearWorkbookSheetsCache()
}

function testClonePlainValueBinaryIsolation(): void {
  clearWorkbookSheetsCache()
  const stat = { size: 2048, modifiedAt: 1_700_000_000_300 }

  const backing = new ArrayBuffer(16)
  const rawU8 = new Uint8Array(backing, 2, 4)
  rawU8.set([1, 2, 3, 4])
  const rawI32 = new Int32Array([100, 200])
  const rawDataView = new DataView(new ArrayBuffer(8))
  rawDataView.setUint32(0, 0xdeadbeef)
  const rawArrayBuffer = new ArrayBuffer(4)
  new Uint8Array(rawArrayBuffer).set([9, 8, 7, 6])

  const sheetWithNestedBinary = {
    id: 'sheet-bin',
    name: 'BinaryFields',
    celldata: [{ r: 0, c: 0, v: { v: 'ok' } }],
    customBinary: {
      u8: rawU8,
      i32: rawI32,
      dv: rawDataView,
      ab: rawArrayBuffer,
      list: [rawU8],
    },
  } as unknown as Sheet

  setCachedWorkbookSheets('/tmp/nested-binary.xlsx', stat, [sheetWithNestedBinary])

  // Mutate all input buffers after storing.
  rawU8[0] = 99
  rawI32[0] = 999
  rawDataView.setUint32(0, 0x11111111)
  new Uint8Array(rawArrayBuffer)[0] = 77

  const hit = getCachedWorkbookEntry('/tmp/nested-binary.xlsx', stat)
  assert.ok(hit !== null)
  const custom = (hit.sheets[0] as unknown as {
    customBinary: {
      u8: Uint8Array
      i32: Int32Array
      dv: DataView
      ab: ArrayBuffer
      list: Uint8Array[]
    }
  }).customBinary

  assert.ok(custom.u8 instanceof Uint8Array)
  assert.notEqual(custom.u8, rawU8)
  assert.notEqual(custom.u8.buffer, rawU8.buffer)
  assert.deepEqual([...custom.u8], [1, 2, 3, 4])
  // Shared reference within the same sheet graph stays deduplicated via seen WeakMap.
  assert.equal(custom.list[0], custom.u8)

  assert.ok(custom.i32 instanceof Int32Array)
  assert.notEqual(custom.i32, rawI32)
  assert.deepEqual([...custom.i32], [100, 200])

  assert.ok(custom.dv instanceof DataView)
  assert.notEqual(custom.dv, rawDataView)
  assert.equal(custom.dv.getUint32(0), 0xdeadbeef)

  assert.ok(custom.ab instanceof ArrayBuffer)
  assert.notEqual(custom.ab, rawArrayBuffer)
  assert.deepEqual([...new Uint8Array(custom.ab)], [9, 8, 7, 6])

  clearWorkbookSheetsCache()
}

function main(): void {
  testBudgetResidentMemoryAndEviction()
  testPreservedPartsReferenceIsolationAndSingleHitCopy()
  testSheetOnlyWorkbookMetadataFallback()
  testClonePlainValueBinaryIsolation()
  console.log('xlsx-workbook-cache tests passed')
}

main()
