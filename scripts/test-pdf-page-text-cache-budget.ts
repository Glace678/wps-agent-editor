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
  return Array.from({ length: count }, (_, index) => ({ index, width: 612, height: 792 }))
}

function makePagePayload(pageNumber: number, targetBytes: number): string {
  const prefix = `PAGE_${String(pageNumber).padStart(3, '0')}_`
  const padBytes = Math.max(0, targetBytes - utf8ByteLength(prefix))
  return `${prefix}${'A'.repeat(padBytes)}`
}

function sumCachedPageBytes(pages: ReadonlyMap<number, PdfCachedPageEntry>): number {
  let sum = 0
  for (const entry of pages.values()) {
    assert.equal(entry.bytes, utf8ByteLength(entry.text), 'cached page entry.bytes must match utf8ByteLength(text)')
    sum += entry.bytes
  }
  return sum
}

function createFixture(params: {
  filePath: string
  totalPages: number
  deviceMemoryGb: number
  pageTexts: ReadonlyMap<number, string>
  flagSuffixForPage?: (pageNumber: number) => string
}) {
  const extractCalls: Array<{ startPage: number; endPage: number }> = []
  const client = {
    extractText: async (opts?: PdfExtractTextOptions): Promise<string> => {
      const startPage = opts?.startPage ?? 1
      const endPage = opts?.endPage ?? params.totalPages
      extractCalls.push({ startPage, endPage })
      let suffix = ''
      for (let p = startPage; p <= endPage; p += 1) {
        const candidate = params.flagSuffixForPage?.(p) ?? ''
        if (candidate) {
          suffix = candidate
          break
        }
      }
      const header = `[PDF Document: pages ${startPage}-${endPage} of ${params.totalPages}${suffix}]`
      const sections: string[] = []
      for (let p = startPage; p <= endPage; p += 1) {
        const body = params.pageTexts.get(p) ?? ''
        sections.push(`--- Page ${p} / ${params.totalPages} ---\n${body}`)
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

  const pages = makePages(params.totalPages)
  const cachedExtractRef: { current: PdfCachedExtractEntry | null } = { current: null }
  const editEpochRef = { current: 1 }
  let generation = 1
  const options: UsePdfBridgeAdapterOptions = {
    filePath: params.filePath,
    pages,
    canAnnotate: false,
    clientRef: { current: client },
    pagesRef: { current: pages },
    currentPageRef: { current: 1 },
    annotationsRef: { current: [] },
    editEpochRef,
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
    withWorkerTextFonts: async (_o, _r, apply) => apply(undefined, undefined),
    getDocumentGeneration: () => generation,
    deviceMemoryGb: params.deviceMemoryGb,
  }

  const adapter = createPdfBridgeAdapter(() => options, cachedExtractRef)
  return {
    adapter,
    client,
    options,
    cachedExtractRef,
    editEpochRef,
    extractCalls,
    bumpGeneration: () => {
      generation += 1
    },
  }
}

async function testTierBudgetEnforcement(
  tier: MemoryTier,
  deviceMemoryGb: number,
  pageSizeBytes: number,
  totalPages: number,
): Promise<void> {
  const budget = PDF_PAGE_TEXT_CACHE_BUDGETS[tier]
  const pageTexts = new Map<number, string>()
  for (let p = 1; p <= totalPages; p += 1) {
    pageTexts.set(p, makePagePayload(p, pageSizeBytes))
  }

  const fixture = createFixture({
    filePath: `tier-${tier}.pdf`,
    totalPages,
    deviceMemoryGb,
    pageTexts,
  })

  const maxPagesInBudget = Math.floor(budget.maxBytes / pageSizeBytes)
  assert.ok(maxPagesInBudget >= 2 && totalPages > maxPagesInBudget + 2, `tier ${tier} test should exceed budget`)

  let initialCacheRef: PdfCachedExtractEntry | null = null

  // Mix single-page calls and a 2-page paginated call to verify cross-call persistence.
  for (let p = 1; p <= totalPages - 2; p += 1) {
    const res = await fixture.adapter.readDocumentStructured!({ startPage: p, endPage: p })
    assert.equal(res.success, true, `tier ${tier} page ${p} read should succeed`)

    const cache = fixture.cachedExtractRef.current
    assert.ok(cache && cache.pages instanceof Map, `tier ${tier} cache should exist after page ${p}`)
    if (initialCacheRef === null) {
      initialCacheRef = cache
    } else {
      assert.equal(cache, initialCacheRef, `tier ${tier} cache reference must remain stable across hits`)
    }

    const actualBytes = sumCachedPageBytes(cache.pages)
    assert.equal(cache.totalBytes, actualBytes, `tier ${tier} totalBytes must equal sum of cached pages after page ${p}`)
    assert.ok(
      (cache.totalBytes ?? 0) <= budget.maxBytes,
      `tier ${tier} totalBytes (${cache.totalBytes}) must not exceed budget.maxBytes (${budget.maxBytes})`,
    )
    assert.ok(cache.pages.has(p), `tier ${tier} newly written page ${p} must be retained`)
  }

  // Paginated call for the last 2 pages.
  const multiRes = await fixture.adapter.readDocumentStructured!({
    startPage: totalPages - 1,
    endPage: totalPages,
  })
  assert.equal(multiRes.success, true, `tier ${tier} paginated read should succeed`)

  const finalCache = fixture.cachedExtractRef.current
  assert.ok(finalCache && finalCache.pages instanceof Map)
  assert.equal(finalCache, initialCacheRef, `tier ${tier} cache reference must stay identical after paginated read`)

  const finalActualBytes = sumCachedPageBytes(finalCache.pages)
  assert.equal(finalCache.totalBytes, finalActualBytes, `tier ${tier} final totalBytes must match actual bytes`)
  assert.ok(
    (finalCache.totalBytes ?? 0) <= budget.maxBytes,
    `tier ${tier} final totalBytes must stay within budget (${budget.maxBytes})`,
  )
  assert.equal(finalCache.pages.size, maxPagesInBudget, `tier ${tier} should retain exactly ${maxPagesInBudget} pages`)

  const expectedRetainedPages = Array.from(
    { length: maxPagesInBudget },
    (_, idx) => totalPages - maxPagesInBudget + 1 + idx,
  )
  assert.deepEqual(
    [...finalCache.pages.keys()],
    expectedRetainedPages,
    `tier ${tier} should evict oldest pages in LRU order and keep newest pages`,
  )
}

async function testLruRefreshProtectsHotPageFromEviction(): Promise<void> {
  const pageSizeBytes = 200 * 1024 // 5 pages = 1000 KiB <= 1 MiB (low tier)
  const totalPages = 8
  const pageTexts = new Map<number, string>()
  for (let p = 1; p <= totalPages; p += 1) {
    pageTexts.set(p, makePagePayload(p, pageSizeBytes))
  }

  const fixture = createFixture({
    filePath: 'lru-hot-page.pdf',
    totalPages,
    deviceMemoryGb: 4,
    pageTexts,
  })

  // Fill budget with pages 1..5.
  for (let p = 1; p <= 5; p += 1) {
    await fixture.adapter.readDocumentStructured!({ startPage: p, endPage: p })
  }
  assert.equal(fixture.extractCalls.length, 5)
  assert.deepEqual([...fixture.cachedExtractRef.current!.pages!.keys()], [1, 2, 3, 4, 5])

  // Read page 1 again (pure cache hit) to promote it to MRU.
  await fixture.adapter.readDocumentStructured!({ startPage: 1, endPage: 1 })
  assert.equal(fixture.extractCalls.length, 5, 're-reading cached page 1 must hit cache without extractText')
  assert.deepEqual([...fixture.cachedExtractRef.current!.pages!.keys()], [2, 3, 4, 5, 1])

  // Write page 6 -> budget exceeded, page 2 (LRU) must be evicted while hot page 1 stays cached.
  await fixture.adapter.readDocumentStructured!({ startPage: 6, endPage: 6 })
  const cache = fixture.cachedExtractRef.current!
  assert.equal(cache.pages!.has(1), true, 'hot page 1 must survive byte-budget eviction')
  assert.equal(cache.pages!.has(2), false, 'coldest page 2 must be evicted')
  assert.equal(cache.pages!.has(6), true, 'new page 6 must be cached')
  assert.deepEqual([...cache.pages!.keys()], [3, 4, 5, 1, 6])
  assert.equal(cache.totalBytes, sumCachedPageBytes(cache.pages!))
  assert.ok((cache.totalBytes ?? 0) <= PDF_PAGE_TEXT_CACHE_BUDGETS.low.maxBytes)
}

async function testFlagSuffixPersistsAcrossHitsAndIsolatesAcrossVersions(): Promise<void> {
  const pageTexts = new Map<number, string>([
    [1, 'Page one text'],
    [2, 'Page two scanned text'],
    [3, 'Page three text'],
  ])
  const fixture = createFixture({
    filePath: 'flag-suffix.pdf',
    totalPages: 3,
    deviceMemoryGb: 4,
    pageTexts,
    flagSuffixForPage: (pageNumber) => (pageNumber === 2 ? ' | OCR' : ''),
  })

  // First call creates cache with empty flagSuffix.
  const first = await fixture.adapter.readDocumentStructured!({ startPage: 1, endPage: 1 })
  assert.equal(first.success, true)
  assert.equal(fixture.cachedExtractRef.current?.flagSuffix, '')
  assert.ok(first.content.startsWith('[PDF Document: pages 1-1 of 3]\n\n'))

  // Second call hits existing cache and discovers flagSuffix from page 2 extraction.
  const second = await fixture.adapter.readDocumentStructured!({ startPage: 2, endPage: 2 })
  assert.equal(second.success, true)
  assert.equal(fixture.cachedExtractRef.current?.flagSuffix, ' | OCR')
  assert.ok(second.content.startsWith('[PDF Document: pages 2-2 of 3 | OCR]\n\n'))

  // Third call is a pure cache hit on page 1 and must preserve persisted flagSuffix in header.
  const callsBeforeHit = fixture.extractCalls.length
  const third = await fixture.adapter.readDocumentStructured!({ startPage: 1, endPage: 1 })
  assert.equal(fixture.extractCalls.length, callsBeforeHit, 'third call must be a pure cache hit')
  assert.ok(
    third.content.startsWith('[PDF Document: pages 1-1 of 3 | OCR]\n\n'),
    'pure cache hit must retain persisted flagSuffix in header',
  )

  // Incrementing edit epoch creates a fresh cache and does not leak old flagSuffix.
  fixture.editEpochRef.current += 1
  const fourth = await fixture.adapter.readDocumentStructured!({ startPage: 1, endPage: 1 })
  assert.equal(fixture.cachedExtractRef.current?.flagSuffix, '')
  assert.ok(
    fourth.content.startsWith('[PDF Document: pages 1-1 of 3]\n\n'),
    'new edit epoch must not inherit stale flagSuffix from previous version',
  )
}

async function testEvictIdleMaintainsAccurateTotalBytes(): Promise<void> {
  const pageSizeBytes = 150 * 1024 // 4 pages = 600 KiB <= 1 MiB
  const pageTexts = new Map<number, string>()
  for (let p = 1; p <= 4; p += 1) {
    pageTexts.set(p, makePagePayload(p, pageSizeBytes))
  }

  const fixture = createFixture({
    filePath: 'idle-evict.pdf',
    totalPages: 4,
    deviceMemoryGb: 4,
    pageTexts,
  })

  for (let p = 1; p <= 4; p += 1) {
    await fixture.adapter.readDocumentStructured!({ startPage: p, endPage: p })
  }

  const cache = fixture.cachedExtractRef.current!
  assert.ok(cache && cache.pages instanceof Map)
  assert.equal(cache.pages.size, 4)
  assert.equal(cache.totalBytes, 4 * pageSizeBytes)

  const now = 1_000_000
  cache.pages.get(1)!.lastAccessedAt = now - 60_000
  cache.pages.get(2)!.lastAccessedAt = now - 60_000
  cache.pages.get(3)!.lastAccessedAt = now - 5_000
  cache.pages.get(4)!.lastAccessedAt = now - 5_000

  const unregister = registerPdfExtractCacheEviction(fixture.cachedExtractRef, fixture.options.filePath)
  try {
    // Evict stale pages 1 & 2; remaining pages 3 & 4 must have exact totalBytes (not clamped to 0).
    const evictedFirst = evictIdleCaches(30_000, now)
    assert.ok(evictedFirst >= 2, 'evictIdleCaches should evict both stale pages')
    assert.ok(fixture.cachedExtractRef.current !== null, 'cache must remain while fresh pages exist')
    assert.deepEqual([...fixture.cachedExtractRef.current!.pages!.keys()], [3, 4])
    assert.equal(
      fixture.cachedExtractRef.current!.totalBytes,
      2 * pageSizeBytes,
      'totalBytes after partial idle eviction must equal exact remaining page bytes',
    )
    assert.equal(
      fixture.cachedExtractRef.current!.totalBytes,
      sumCachedPageBytes(fixture.cachedExtractRef.current!.pages!),
    )

    // Evict remaining pages -> cachedExtractRef.current becomes null.
    const evictedSecond = evictIdleCaches(30_000, now + 60_000)
    assert.ok(evictedSecond >= 2, 'evictIdleCaches should evict remaining pages')
    assert.equal(fixture.cachedExtractRef.current, null, 'cache must reset to null after all pages expire')
  } finally {
    unregister()
  }
}

async function testBackfillsUndefinedTotalBytesOnPrepopulatedCache(): Promise<void> {
  const pageSizeBytes = 220 * 1024 // 4 pages = 880 KiB; + 5th page = 1100 KiB > 1024 KiB (low tier)
  const pageTexts = new Map<number, string>()
  for (let p = 1; p <= 5; p += 1) {
    pageTexts.set(p, makePagePayload(p, pageSizeBytes))
  }

  const fixture = createFixture({
    filePath: 'legacy-prepopulated.pdf',
    totalPages: 5,
    deviceMemoryGb: 4,
    pageTexts,
  })

  const prepopulatedPages = new Map<number, PdfCachedPageEntry>()
  const now = Date.now()
  for (let p = 1; p <= 4; p += 1) {
    const text = pageTexts.get(p)!
    prepopulatedPages.set(p, { text, bytes: utf8ByteLength(text), lastAccessedAt: now })
  }

  const legacyEntry: PdfCachedExtractEntry = {
    client: fixture.client,
    filePath: fixture.options.filePath,
    documentGeneration: 1,
    epoch: fixture.editEpochRef.current,
    text: '',
    pages: prepopulatedPages,
    lastAccessedAt: now,
    // Deliberately omit totalBytes and flagSuffix to test in-place backfill.
  }
  fixture.cachedExtractRef.current = legacyEntry

  const res = await fixture.adapter.readDocumentStructured!({ startPage: 5, endPage: 5 })
  assert.equal(res.success, true)
  assert.equal(fixture.cachedExtractRef.current, legacyEntry, 'ensurePageTextCache must return legacy entry in place')
  assert.equal(legacyEntry.flagSuffix, '', 'undefined flagSuffix must be initialized to empty string in place')
  assert.deepEqual(
    [...legacyEntry.pages!.keys()],
    [2, 3, 4, 5],
    'backfilled totalBytes must trigger LRU eviction of page 1 when page 5 exceeds 1 MiB budget',
  )
  assert.equal(legacyEntry.totalBytes, 4 * pageSizeBytes)
  assert.equal(legacyEntry.totalBytes, sumCachedPageBytes(legacyEntry.pages!))
  assert.ok((legacyEntry.totalBytes ?? 0) <= PDF_PAGE_TEXT_CACHE_BUDGETS.low.maxBytes)
}

async function main(): Promise<void> {
  await testTierBudgetEnforcement('low', 4, 200 * 1024, 10)
  await testTierBudgetEnforcement('medium', 8, 400 * 1024, 10)
  await testTierBudgetEnforcement('high', 16, 800 * 1024, 10)
  await testLruRefreshProtectsHotPageFromEviction()
  await testFlagSuffixPersistsAcrossHitsAndIsolatesAcrossVersions()
  await testEvictIdleMaintainsAccurateTotalBytes()
  await testBackfillsUndefinedTotalBytesOnPrepopulatedCache()
  console.log('test-pdf-page-text-cache-budget: PASS')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
