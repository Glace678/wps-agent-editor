import assert from 'node:assert/strict'
import { evictIdleCaches } from '../src/lib/cache-lifecycle'
import { PDF_PAGE_TEXT_CACHE_BUDGETS, type MemoryTier } from '../src/lib/memory-tier'
import {
  createPdfBridgeAdapter,
  registerPdfExtractCacheEviction,
  utf8ByteLength,
  type PdfCachedExtractEntry,
  type PdfCachedPageEntry,
  type UsePdfBridgeAdapterOptions,
} from '../src/lightweight-office/editors/use-pdf-bridge-adapter'
import type { MuPdfWorkerClient } from '../src/lightweight-office/pdf/mupdf-client'
import type {
  PdfExtractTextOptions,
  PdfPageInfo,
  PdfTextLayer,
} from '../src/lightweight-office/pdf/mupdf-protocol'
import type { SystemFontFace } from '../src/lightweight-office/utils/system-fonts'

const KIB = 1024

const FALLBACK_FACE: SystemFontFace = {
  fontId: 'builtin:Helvetica',
  familyName: 'Helvetica',
  displayName: 'Helvetica',
  faceName: 'Regular',
  faceIndex: 0,
  weight: 400,
  style: 'normal',
  stretch: 100,
  embedding: 'installable',
  subsetAllowed: true,
  outlineEmbeddingAllowed: true,
}

function makePages(count: number): PdfPageInfo[] {
  return Array.from({ length: count }, (_, index) => ({
    index,
    width: 612,
    height: 792,
  }))
}

function makePagePayload(pageNumber: number, targetBytes: number): string {
  const prefix = `page-${String(pageNumber).padStart(3, '0')}:`
  const padBytes = Math.max(0, targetBytes - utf8ByteLength(prefix))
  return `${prefix}${'x'.repeat(padBytes)}`
}

function sumCachedPagesBytes(entry: PdfCachedExtractEntry): number {
  assert.ok(entry.pages instanceof Map, 'expected cache entry to contain a pages Map')
  let sum = 0
  for (const pageEntry of entry.pages.values()) {
    assert.equal(
      pageEntry.bytes,
      utf8ByteLength(pageEntry.text),
      'pageEntry.bytes must match UTF-8 byte length of pageEntry.text',
    )
    sum += pageEntry.bytes
  }
  return sum
}

interface SyntheticPdfFixtureOptions {
  filePath: string
  totalPages: number
  deviceMemoryGb: number
  documentGeneration?: number
  pagePayloads: Map<number, string>
  flagSuffixForRange?: (startPage: number, endPage: number) => string
}

function createSyntheticPdfFixture(config: SyntheticPdfFixtureOptions) {
  let extractCalls = 0
  let generation = config.documentGeneration ?? 1
  const extractedRanges: Array<[number, number]> = []

  const client = {
    extractText: async (opts?: PdfExtractTextOptions): Promise<string> => {
      extractCalls += 1
      const startPage = opts?.startPage ?? 1
      const endPage = opts?.endPage ?? config.totalPages
      extractedRanges.push([startPage, endPage])
      const flagSuffix = config.flagSuffixForRange
        ? config.flagSuffixForRange(startPage, endPage)
        : ''
      const header = `[PDF Document: pages ${startPage}-${endPage} of ${config.totalPages}${flagSuffix}]`
      const sections: string[] = []
      for (let p = startPage; p <= endPage; p += 1) {
        const body = config.pagePayloads.get(p) ?? ''
        sections.push(`--- Page ${p} / ${config.totalPages} ---\n${body}`)
      }
      return `${header}\n\n${sections.join('\n\n')}`
    },
    loadTextLayer: async (pageIndex: number): Promise<PdfTextLayer> => ({
      pageIndex,
      lines: [],
      paragraphs: [],
      images: [],
    }),
    invalidateTextLayer: () => {},
  } as unknown as MuPdfWorkerClient

  const pages = makePages(config.totalPages)
  const cachedExtractRef: { current: PdfCachedExtractEntry | null } = { current: null }
  const options: UsePdfBridgeAdapterOptions = {
    filePath: config.filePath,
    pages,
    canAnnotate: true,
    clientRef: { current: client },
    pagesRef: { current: pages },
    currentPageRef: { current: 1 },
    annotationsRef: { current: [] },
    editEpochRef: { current: 1 },
    queuedEditsRef: { current: 0 },
    mutationQueueRef: { current: Promise.resolve() },
    bodyEditedPagesRef: { current: new Set<number>() },
    forcedRerenderRef: { current: new Set<number>() },
    textLayersRef: { current: new Map<number, PdfTextLayer>() },
    setTextLayerVersion: () => {},
    setRenderDispatchTick: () => {},
    applyMutationResult: () => {},
    eligibleFontFaces: [FALLBACK_FACE],
    selectFontFace: () => FALLBACK_FACE,
    upsertText: async () => ({ annotations: [], canUndo: false, canRedo: false, dirty: false }),
    withWorkerTextFonts: async (_owner, _record, apply) => apply(undefined, undefined),
    getDocumentGeneration: () => generation,
    deviceMemoryGb: config.deviceMemoryGb,
  }

  const adapter = createPdfBridgeAdapter(() => options, cachedExtractRef)
  return {
    adapter,
    client,
    options,
    cachedExtractRef,
    getExtractCalls: () => extractCalls,
    getExtractedRanges: () => extractedRanges,
    setGeneration: (next: number) => {
      generation = next
    },
  }
}

async function testThreeTierByteBudgets(): Promise<void> {
  const tiers: Array<{
    tier: MemoryTier
    deviceMemoryGb: number
    pageBytes: number
    totalPages: number
  }> = [
    { tier: 'low', deviceMemoryGb: 4, pageBytes: 180 * KIB, totalPages: 12 },
    { tier: 'medium', deviceMemoryGb: 8, pageBytes: 360 * KIB, totalPages: 12 },
    { tier: 'high', deviceMemoryGb: 16, pageBytes: 720 * KIB, totalPages: 12 },
  ]

  for (const spec of tiers) {
    const budget = PDF_PAGE_TEXT_CACHE_BUDGETS[spec.tier]
    const pagePayloads = new Map<number, string>()
    for (let p = 1; p <= spec.totalPages; p += 1) {
      pagePayloads.set(p, makePagePayload(p, spec.pageBytes))
    }

    const fixture = createSyntheticPdfFixture({
      filePath: `budget-${spec.tier}.pdf`,
      totalPages: spec.totalPages,
      deviceMemoryGb: spec.deviceMemoryGb,
      pagePayloads,
    })

    let firstCacheRef: PdfCachedExtractEntry | null = null
    const maxPagesFit = Math.floor(budget.maxBytes / spec.pageBytes)

    // Sequential single-page reads across the first 8 pages.
    for (let p = 1; p <= 8; p += 1) {
      const result = await fixture.adapter.readDocumentStructured!({ startPage: p, endPage: p })
      assert.equal(result.success, true, `${spec.tier}: page ${p} read must succeed`)
      const entry = fixture.cachedExtractRef.current
      assert.ok(entry, `${spec.tier}: cache entry must exist after reading page ${p}`)
      if (firstCacheRef === null) {
        firstCacheRef = entry
      } else {
        assert.strictEqual(
          entry,
          firstCacheRef,
          `${spec.tier}: ensurePageTextCache must preserve cachedExtractRef.current identity`,
        )
      }
      const actualBytes = sumCachedPagesBytes(entry)
      assert.equal(
        entry.totalBytes,
        actualBytes,
        `${spec.tier}: reported totalBytes must equal sum of cached page bytes after page ${p}`,
      )
      assert.ok(
        actualBytes <= budget.maxBytes,
        `${spec.tier}: cached bytes (${actualBytes}) must not exceed maxBytes (${budget.maxBytes})`,
      )
      assert.equal(
        entry.pages?.has(p),
        true,
        `${spec.tier}: newly written page ${p} must be retained in cache`,
      )
      if (p > maxPagesFit) {
        const expectedEvictedPage = p - maxPagesFit
        assert.equal(
          entry.pages?.has(expectedEvictedPage),
          false,
          `${spec.tier}: oldest page ${expectedEvictedPage} must be evicted in LRU order`,
        )
      }
    }

    // Multi-page range read covering pages 9..12.
    const multiResult = await fixture.adapter.readDocumentStructured!({ startPage: 9, endPage: 12 })
    assert.equal(multiResult.success, true, `${spec.tier}: multi-page read must succeed`)
    const afterMulti = fixture.cachedExtractRef.current
    assert.ok(afterMulti, `${spec.tier}: cache entry must exist after multi-page read`)
    assert.strictEqual(afterMulti, firstCacheRef, `${spec.tier}: multi-page read must keep same cache ref`)
    const afterMultiBytes = sumCachedPagesBytes(afterMulti)
    assert.equal(afterMulti.totalBytes, afterMultiBytes, `${spec.tier}: totalBytes must match after multi-page read`)
    assert.ok(afterMultiBytes <= budget.maxBytes, `${spec.tier}: totalBytes must stay within maxBytes after multi-page read`)
    assert.equal(afterMulti.pages?.size, maxPagesFit, `${spec.tier}: retained page count must match budget capacity`)
    for (let p = 12 - maxPagesFit + 1; p <= 12; p += 1) {
      assert.equal(afterMulti.pages?.has(p), true, `${spec.tier}: recent page ${p} must remain cached`)
    }
    assert.equal(afterMulti.pages?.has(1), false, `${spec.tier}: earliest page 1 must be evicted`)
  }
}

async function testOversizeSinglePageSkippedWithoutBlocking(): Promise<void> {
  const lowBudget = PDF_PAGE_TEXT_CACHE_BUDGETS.low
  const oversizeBytes = (lowBudget.maxEntryBytes ?? lowBudget.maxBytes) + 16 * KIB
  const pagePayloads = new Map<number, string>([
    [1, makePagePayload(1, 100 * KIB)],
    [2, makePagePayload(2, oversizeBytes)],
  ])
  const fixture = createSyntheticPdfFixture({
    filePath: 'oversize-page.pdf',
    totalPages: 2,
    deviceMemoryGb: 4,
    pagePayloads,
  })

  const r1 = await fixture.adapter.readDocumentStructured!({ startPage: 1, endPage: 1 })
  assert.equal(r1.success, true)
  const r2 = await fixture.adapter.readDocumentStructured!({ startPage: 2, endPage: 2 })
  assert.equal(r2.success, true, 'oversize page read must still succeed')

  const entry = fixture.cachedExtractRef.current
  assert.ok(entry)
  assert.equal(entry.pages?.has(1), true, 'normal page 1 must remain cached')
  assert.equal(entry.pages?.has(2), false, 'oversize page 2 must be skipped from cache')
  assert.equal(entry.totalBytes, sumCachedPagesBytes(entry))
}

async function testHotPagePreservedByLruRefresh(): Promise<void> {
  const pageBytes = 200 * KIB // 5 pages = 1000 KiB <= 1024 KiB (low tier)
  const pagePayloads = new Map<number, string>()
  for (let p = 1; p <= 6; p += 1) {
    pagePayloads.set(p, makePagePayload(p, pageBytes))
  }
  const fixture = createSyntheticPdfFixture({
    filePath: 'lru-hot-page.pdf',
    totalPages: 6,
    deviceMemoryGb: 4,
    pagePayloads,
  })

  for (let p = 1; p <= 5; p += 1) {
    const res = await fixture.adapter.readDocumentStructured!({ startPage: p, endPage: p })
    assert.equal(res.success, true)
  }
  assert.equal(fixture.getExtractCalls(), 5)

  // Re-read page 1 from cache to refresh its LRU position to MRU.
  const hitRes = await fixture.adapter.readDocumentStructured!({ startPage: 1, endPage: 1 })
  assert.equal(hitRes.success, true)
  assert.equal(fixture.getExtractCalls(), 5, 're-reading cached page 1 must not invoke extractText')

  // Reading page 6 exceeds 1 MiB (1200 KiB > 1024 KiB), so page 2 (LRU) must be evicted, not page 1.
  const p6Res = await fixture.adapter.readDocumentStructured!({ startPage: 6, endPage: 6 })
  assert.equal(p6Res.success, true)
  assert.equal(fixture.getExtractCalls(), 6)

  const entry = fixture.cachedExtractRef.current
  assert.ok(entry && entry.pages instanceof Map)
  assert.equal(entry.pages.has(1), true, 'hot page 1 must survive budget eviction after LRU refresh')
  assert.equal(entry.pages.has(2), false, 'coldest page 2 must be evicted')
  assert.equal(entry.pages.has(6), true, 'newly written page 6 must be cached')
  assert.equal(entry.totalBytes, sumCachedPagesBytes(entry))
  assert.ok((entry.totalBytes ?? 0) <= PDF_PAGE_TEXT_CACHE_BUDGETS.low.maxBytes)
}

async function testFlagSuffixPersistenceAndDocumentIsolation(): Promise<void> {
  const pagePayloads = new Map<number, string>([
    [1, makePagePayload(1, 32 * KIB)],
    [2, makePagePayload(2, 32 * KIB)],
  ])
  let emitFlagOnPage2 = true
  const fixture = createSyntheticPdfFixture({
    filePath: 'flag-suffix-a.pdf',
    totalPages: 2,
    deviceMemoryGb: 4,
    pagePayloads,
    flagSuffixForRange: (startPage) => {
      if (emitFlagOnPage2 && startPage === 2) {
        return ' | scanned/image-only'
      }
      return ''
    },
  })

  // First call creates cache entry with empty flagSuffix.
  const firstRead = await fixture.adapter.readDocumentStructured!({ startPage: 1, endPage: 1 })
  assert.equal(firstRead.success, true)
  assert.equal(fixture.cachedExtractRef.current?.flagSuffix, '')
  assert.equal(firstRead.content.includes(' | scanned/image-only'), false)

  // Second call hits existing cache and discovers flagSuffix from extracted header.
  const secondRead = await fixture.adapter.readDocumentStructured!({ startPage: 2, endPage: 2 })
  assert.equal(secondRead.success, true)
  assert.equal(fixture.cachedExtractRef.current?.flagSuffix, ' | scanned/image-only')
  assert.equal(secondRead.content.includes('[PDF Document: pages 2-2 of 2 | scanned/image-only]'), true)

  // Pure cache hit on page 1 must emit the persisted flagSuffix in its header.
  const callsBeforeHit = fixture.getExtractCalls()
  const cachedHit = await fixture.adapter.readDocumentStructured!({ startPage: 1, endPage: 1 })
  assert.equal(cachedHit.success, true)
  assert.equal(fixture.getExtractCalls(), callsBeforeHit, 'page 1 must be served from cache')
  assert.equal(
    cachedHit.content.includes('[PDF Document: pages 1-1 of 2 | scanned/image-only]'),
    true,
    'persisted flagSuffix must appear on subsequent pure cache hits',
  )

  // Switching document or bumping epoch must allocate a fresh cache without leaking flagSuffix.
  const oldCacheRef = fixture.cachedExtractRef.current
  emitFlagOnPage2 = false
  fixture.options.editEpochRef.current += 1
  const afterEpochBump = await fixture.adapter.readDocumentStructured!({ startPage: 1, endPage: 1 })
  assert.equal(afterEpochBump.success, true)
  assert.notStrictEqual(fixture.cachedExtractRef.current, oldCacheRef, 'epoch bump must create fresh cache')
  assert.equal(fixture.cachedExtractRef.current?.flagSuffix, '')
  assert.equal(afterEpochBump.content.includes(' | scanned/image-only'), false)
}

async function testIdleEvictionAccounting(): Promise<void> {
  const pageBytes = 180 * KIB
  const pagePayloads = new Map<number, string>()
  for (let p = 1; p <= 4; p += 1) {
    pagePayloads.set(p, makePagePayload(p, pageBytes))
  }
  const fixture = createSyntheticPdfFixture({
    filePath: 'idle-eviction.pdf',
    totalPages: 4,
    deviceMemoryGb: 4,
    pagePayloads,
  })

  for (let p = 1; p <= 4; p += 1) {
    const res = await fixture.adapter.readDocumentStructured!({ startPage: p, endPage: p })
    assert.equal(res.success, true)
  }

  const entry = fixture.cachedExtractRef.current
  assert.ok(entry && entry.pages instanceof Map)
  assert.equal(entry.pages.size, 4)
  assert.equal(entry.totalBytes, 4 * pageBytes)

  // Age pages 1 and 2 beyond TTL while keeping pages 3 and 4 fresh.
  const baseNow = 1_000_000
  const maxAgeMs = 60_000
  const p1 = entry.pages.get(1)
  const p2 = entry.pages.get(2)
  const p3 = entry.pages.get(3)
  const p4 = entry.pages.get(4)
  assert.ok(p1 && p2 && p3 && p4)
  p1.lastAccessedAt = baseNow - maxAgeMs - 5_000
  p2.lastAccessedAt = baseNow - maxAgeMs - 1_000
  p3.lastAccessedAt = baseNow - 10_000
  p4.lastAccessedAt = baseNow - 5_000

  const unregister = registerPdfExtractCacheEviction(fixture.cachedExtractRef, fixture.options.filePath)
  try {
    const partialEvicted = evictIdleCaches(maxAgeMs, baseNow)
    assert.ok(partialEvicted >= 2, 'at least 2 expired pages must be evicted')
    assert.ok(fixture.cachedExtractRef.current, 'cache entry must remain while fresh pages exist')
    assert.equal(fixture.cachedExtractRef.current.pages?.size, 2)
    assert.equal(fixture.cachedExtractRef.current.pages?.has(1), false)
    assert.equal(fixture.cachedExtractRef.current.pages?.has(2), false)
    assert.equal(fixture.cachedExtractRef.current.pages?.has(3), true)
    assert.equal(fixture.cachedExtractRef.current.pages?.has(4), true)
    assert.equal(
      fixture.cachedExtractRef.current.totalBytes,
      2 * pageBytes,
      'partial idle eviction must decrement totalBytes accurately without clamping to zero',
    )
    assert.equal(
      fixture.cachedExtractRef.current.totalBytes,
      sumCachedPagesBytes(fixture.cachedExtractRef.current),
    )

    // Advance time so all remaining pages expire.
    const fullEvicted = evictIdleCaches(maxAgeMs, baseNow + maxAgeMs + 1_000)
    assert.ok(fullEvicted >= 2, 'remaining 2 pages must be evicted once expired')
    assert.equal(
      fixture.cachedExtractRef.current,
      null,
      'cachedExtractRef.current must become null after all pages expire',
    )
  } finally {
    unregister()
  }
}

async function testPrepopulatedCacheWithoutTotalBytes(): Promise<void> {
  const pageBytes = 220 * KIB
  const pagePayloads = new Map<number, string>()
  for (let p = 1; p <= 5; p += 1) {
    pagePayloads.set(p, makePagePayload(p, pageBytes))
  }
  const fixture = createSyntheticPdfFixture({
    filePath: 'legacy-missing-total-bytes.pdf',
    totalPages: 5,
    deviceMemoryGb: 4,
    pagePayloads,
  })

  // Pre-populate pages 1..4 (880 KiB) without totalBytes or flagSuffix.
  const prePages = new Map<number, PdfCachedPageEntry>()
  const now = Date.now()
  for (let p = 1; p <= 4; p += 1) {
    const text = pagePayloads.get(p) ?? ''
    prePages.set(p, {
      text,
      bytes: utf8ByteLength(text),
      lastAccessedAt: now,
    })
  }
  const legacyEntry: PdfCachedExtractEntry = {
    client: fixture.client,
    filePath: fixture.options.filePath,
    documentGeneration: 1,
    epoch: 1,
    text: '',
    pages: prePages,
    lastAccessedAt: now,
  }
  fixture.cachedExtractRef.current = legacyEntry

  // Pure hit on page 1 must recompute totalBytes in place on legacyEntry.
  const hitRes = await fixture.adapter.readDocumentStructured!({ startPage: 1, endPage: 1 })
  assert.equal(hitRes.success, true)
  assert.strictEqual(fixture.cachedExtractRef.current, legacyEntry)
  assert.equal(legacyEntry.totalBytes, 4 * pageBytes)
  assert.equal(legacyEntry.flagSuffix, '')

  // Writing page 5 (220 KiB) pushes total to 1100 KiB > 1024 KiB, enforcing low-tier budget.
  const missRes = await fixture.adapter.readDocumentStructured!({ startPage: 5, endPage: 5 })
  assert.equal(missRes.success, true)
  assert.strictEqual(fixture.cachedExtractRef.current, legacyEntry)
  const actualBytes = sumCachedPagesBytes(legacyEntry)
  assert.equal(legacyEntry.totalBytes, actualBytes)
  assert.ok(
    actualBytes <= PDF_PAGE_TEXT_CACHE_BUDGETS.low.maxBytes,
    `totalBytes (${actualBytes}) must not exceed low-tier budget (${PDF_PAGE_TEXT_CACHE_BUDGETS.low.maxBytes})`,
  )
  assert.equal(legacyEntry.pages?.has(2), false, 'oldest non-refreshed page 2 must be evicted')
  assert.equal(legacyEntry.pages?.has(5), true, 'newly written page 5 must be cached')
}

async function main(): Promise<void> {
  await testThreeTierByteBudgets()
  await testOversizeSinglePageSkippedWithoutBlocking()
  await testHotPagePreservedByLruRefresh()
  await testFlagSuffixPersistenceAndDocumentIsolation()
  await testIdleEvictionAccounting()
  await testPrepopulatedCacheWithoutTotalBytes()
  console.log('pdf-page-text-cache-budget: all tests passed')
}

main().catch((cause) => {
  console.error(cause)
  process.exitCode = 1
})
