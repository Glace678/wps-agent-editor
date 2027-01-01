import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import {
  getShrinkStoreCalls,
  initializeMuPdf,
  mupdf,
  PdfWorkerError,
  type CachedMuPdfFont,
  type OpenDocumentState,
} from '../src/lightweight-office/pdf/mupdf-engine'
import {
  getJournalStepCount,
  journalState,
  markDocumentSaved,
  mutationResult,
  openResult,
} from '../src/lightweight-office/pdf/mupdf-annotations'
import { applyTextAppearance } from '../src/lightweight-office/pdf/mupdf-appearance'
import { saveDocument } from '../src/lightweight-office/pdf/mupdf-content'
import { upsertTextAnnotation, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import { MuPdfClientError } from '../src/lightweight-office/pdf/mupdf-client'
import type { PdfAuxFontPayload, PdfFontDescriptor, PdfTextAnnotationRecord } from '../src/lightweight-office/pdf/mupdf-protocol'
import { createCachedFontReader, createWorkerFontTransfer } from '../src/lightweight-office/pdf/worker-font-transfer'
import { createPdfWorkerTextFontHelpers } from '../src/lightweight-office/editors/use-pdf-worker-fonts'
import { PDF_FONT_CACHE_BUDGETS } from '../src/lib/memory-tier'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'
import { destroyObject, withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'
import {
  DEFAULT_MAX_CACHED_CUSTOM_FONT_BYTES,
  DEFAULT_MAX_CACHED_CUSTOM_FONTS,
  DEFAULT_MAX_JOURNAL_STEPS,
  DEFAULT_SAVE_CHECKPOINT_JOURNAL_STEPS,
  MAX_FONT_BYTES,
} from '../src/lightweight-office/pdf/worker/wae-limits'

function createSamplePdf(saveOptions = ''): ArrayBuffer {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    const page = own(doc.addPage([0, 0, 300, 400], 0, { Font: { F1: font } }, 'BT /F1 12 Tf 30 350 Td (Hello PDF) Tj ET'))
    doc.insertPage(-1, page)
    const buffer = own(doc.saveToBuffer(saveOptions))
    return Uint8Array.from(buffer.asUint8Array()).buffer
  })
}

function makeTextAnnotation(id: string, text: string, font?: PdfFontDescriptor): PdfTextAnnotationRecord {
  return {
    id,
    type: 'text',
    pageIndex: 0,
    rect: { x: 0.1, y: 0.2, width: 0.6, height: 0.15 },
    text,
    font: font ?? {
      fontId: 'builtin:Helvetica',
      familyName: 'Helvetica',
      faceIndex: 0,
      weight: 400,
      style: 'normal',
    },
    fontSize: 14,
    underline: false,
    color: '#112233',
    align: 'left',
  }
}

function testFontLruEvictionPinningAndBuiltins(): void {
  assert.equal(MAX_FONT_BYTES, 32 * 1024 * 1024)
  assert.equal(DEFAULT_MAX_CACHED_CUSTOM_FONTS, 8)
  assert.equal(DEFAULT_MAX_CACHED_CUSTOM_FONT_BYTES, 48 * 1024 * 1024)

  const destroyed: string[] = []
  const evicted: string[] = []
  const makeHandle = (id: string) => ({
    id,
    destroy: () => { destroyed.push(id) },
  })

  const entryCache = new PdfFontLruCache<{ id: string; destroy(): void }>({
    maxEntries: 3,
    maxBytes: 100 * 1024 * 1024,
    onEvict: (fontId) => { evicted.push(fontId) },
  })
  entryCache.set('builtin:Helvetica', makeHandle('builtin:Helvetica'), 0)
  entryCache.set('builtin:Helvetica-Bold', makeHandle('builtin:Helvetica-Bold'), 0)
  assert.equal(entryCache.builtinSize, 2)
  assert.equal(entryCache.customSize, 0)
  assert.equal(entryCache.customBytes, 0)

  entryCache.set('sys:f1', makeHandle('sys:f1'), 1024)
  entryCache.set('sys:f2', makeHandle('sys:f2'), 1024)
  entryCache.set('sys:f3', makeHandle('sys:f3'), 1024)
  assert.equal(entryCache.get('sys:f1')?.id, 'sys:f1')
  entryCache.set('sys:f4', makeHandle('sys:f4'), 1024)

  assert.equal(entryCache.customSize, 3)
  assert.equal(entryCache.has('sys:f1'), true)
  assert.equal(entryCache.has('sys:f2'), false)
  assert.equal(entryCache.has('sys:f3'), true)
  assert.equal(entryCache.has('sys:f4'), true)
  assert.equal(entryCache.has('builtin:Helvetica'), true, 'built-in Helvetica must be exempt from eviction')
  assert.equal(entryCache.has('builtin:Helvetica-Bold'), true, 'built-in Helvetica-Bold must be exempt from eviction')
  assert.deepEqual(evicted, ['sys:f2'])
  assert.deepEqual(destroyed, ['sys:f2'])

  destroyed.length = 0
  evicted.length = 0
  const byteCache = new PdfFontLruCache<{ id: string; destroy(): void }>({
    maxEntries: 8,
    maxBytes: 48 * 1024 * 1024,
    onEvict: (fontId) => { evicted.push(fontId) },
  })
  const twentyMiB = 20 * 1024 * 1024
  byteCache.set('sys:cjk-1', makeHandle('sys:cjk-1'), twentyMiB)
  byteCache.set('sys:cjk-2', makeHandle('sys:cjk-2'), twentyMiB)
  assert.equal(byteCache.customBytes, 40 * 1024 * 1024)
  byteCache.set('sys:cjk-3', makeHandle('sys:cjk-3'), twentyMiB)
  assert.equal(byteCache.customSize, 2)
  assert.equal(byteCache.customBytes, 40 * 1024 * 1024)
  assert.equal(byteCache.has('sys:cjk-1'), false)
  assert.equal(byteCache.has('sys:cjk-2'), true)
  assert.equal(byteCache.has('sys:cjk-3'), true)
  assert.deepEqual(evicted, ['sys:cjk-1'])
  assert.deepEqual(destroyed, ['sys:cjk-1'])

  destroyed.length = 0
  evicted.length = 0
  byteCache.pin('sys:cjk-2')
  byteCache.pin('sys:cjk-3')
  byteCache.pin('sys:cjk-4')
  byteCache.set('sys:cjk-4', makeHandle('sys:cjk-4'), twentyMiB)
  assert.equal(byteCache.customSize, 3)
  assert.equal(evicted.length, 0)
  assert.equal(destroyed.length, 0)
  byteCache.unpin('sys:cjk-2')
  byteCache.unpin('sys:cjk-3')
  byteCache.unpin('sys:cjk-4')
  const deferred = byteCache.evictIfNeeded()
  assert.equal(deferred, 1)
  assert.equal(byteCache.customSize, 2)
  assert.equal(byteCache.customBytes, 40 * 1024 * 1024)
  assert.deepEqual(evicted, ['sys:cjk-2'])
  assert.deepEqual(destroyed, ['sys:cjk-2'])

  destroyed.length = 0
  entryCache.clear()
  assert.equal(entryCache.size, 0)
  assert.equal(entryCache.customBytes, 0)
  assert.equal(destroyed.includes('builtin:Helvetica'), true)
  assert.equal(destroyed.includes('builtin:Helvetica-Bold'), true)
  assert.equal(destroyed.includes('sys:f1'), true)
  assert.equal(destroyed.includes('sys:f3'), true)
  assert.equal(destroyed.includes('sys:f4'), true)

  byteCache.clear()
}

async function testTransparentClientRetryOnEvictedFont(): Promise<void> {
  let reads = 0
  const transfer = createWorkerFontTransfer(async (fontId) => {
    reads += 1
    return Uint8Array.from([fontId.charCodeAt(fontId.length - 1), 1, 2, 3])
  })
  const workerOwner = {}

  let seenBuffers = 0
  await transfer(workerOwner, 'sys:fontA', async (bytes) => {
    assert.ok(bytes instanceof ArrayBuffer && bytes.byteLength === 4)
    seenBuffers += 1
  })
  assert.equal(reads, 1)
  assert.equal(seenBuffers, 1)

  await transfer(workerOwner, 'sys:fontA', async (bytes) => {
    assert.equal(bytes, undefined)
  })
  assert.equal(reads, 1)

  let attempts = 0
  const result = await transfer(workerOwner, 'sys:fontA', async (bytes) => {
    attempts += 1
    if (attempts === 1) {
      assert.equal(bytes, undefined)
      throw new MuPdfClientError('font-data-required', 'The selected font has not been loaded')
    }
    assert.ok(bytes instanceof ArrayBuffer && bytes.byteLength === 4)
    return 'recovered'
  })
  assert.equal(result, 'recovered')
  assert.equal(attempts, 2)
  assert.equal(reads, 2)

  await transfer.withFonts(workerOwner, ['sys:fontA', 'sys:fontB'], async (map) => {
    assert.equal(map.has('sys:fontA'), false)
    assert.equal(map.has('sys:fontB'), true)
  })
  let batchAttempts = 0
  const batchResult = await transfer.withFonts(workerOwner, ['sys:fontA', 'sys:fontB'], async (map) => {
    batchAttempts += 1
    if (batchAttempts === 1) {
      assert.equal(map.size, 0)
      throw new PdfWorkerError('font-data-required', 'The selected font has not been loaded')
    }
    assert.equal(map.size, 2)
    assert.equal(map.get('sys:fontA')?.byteLength, 4)
    assert.equal(map.get('sys:fontB')?.byteLength, 4)
    return 'batch-recovered'
  })
  assert.equal(batchResult, 'batch-recovered')
  assert.equal(batchAttempts, 2)

  let errorAttempts = 0
  await assert.rejects(
    () => transfer(workerOwner, 'sys:fontA', async () => {
      errorAttempts += 1
      throw new MuPdfClientError('invalid-font', 'Unsupported font')
    }),
    (err: unknown) => err instanceof MuPdfClientError && err.code === 'invalid-font',
  )
  assert.equal(errorAttempts, 1)

  const batchReads: string[] = []
  const helperTransfer = createWorkerFontTransfer(async (fontId) => {
    batchReads.push(fontId)
    return Uint8Array.from([fontId.charCodeAt(fontId.length - 1), 4, 5, 6])
  })
  const fontA: PdfFontDescriptor = { fontId: 'sys:emptyGuardA', familyName: 'EmptyGuardA', faceIndex: 0, weight: 400, style: 'normal' }
  const fontB: PdfFontDescriptor = { fontId: 'sys:batchFontB', familyName: 'BatchFontB', faceIndex: 0, weight: 400, style: 'normal' }
  const auxBold: PdfFontDescriptor = { fontId: 'sys:batchAuxBold', familyName: 'BatchAuxBold', faceIndex: 0, weight: 700, style: 'normal' }
  const { withWorkerTextFonts, withWorkerBatchTextFonts } = createPdfWorkerTextFontHelpers(
    helperTransfer,
    (record) => (record.id === 'rec-with-aux' ? [auxBold] : []),
  )
  const helperOwner = {}

  await withWorkerTextFonts(helperOwner, makeTextAnnotation('rec-empty', '', fontA), async (primaryBytes, auxFonts) => {
    assert.equal(primaryBytes, undefined)
    assert.equal(auxFonts, undefined)
  })
  assert.equal(batchReads.length, 0, 'empty-text record must not trigger font reads')

  await withWorkerTextFonts(helperOwner, makeTextAnnotation('rec-non-empty', 'Hello', fontA), async (primaryBytes) => {
    assert.ok(primaryBytes instanceof ArrayBuffer && primaryBytes.byteLength === 4)
  })
  assert.deepEqual(batchReads, ['sys:emptyGuardA'])

  const emptyRecord = makeTextAnnotation('rec-batch-empty', '', fontB)
  await withWorkerBatchTextFonts(helperOwner, [emptyRecord], async (bytesByFontId, auxByRecord) => {
    assert.equal(bytesByFontId.size, 0)
    assert.equal(auxByRecord.size, 0)
  })
  assert.deepEqual(batchReads, ['sys:emptyGuardA'])

  const recWithAux = makeTextAnnotation('rec-with-aux', 'Bold content', fontB)
  const recA = makeTextAnnotation('rec-a', 'Regular content', fontA)
  let batchHelperAttempts = 0
  const batchHelperResult = await withWorkerBatchTextFonts(helperOwner, [emptyRecord, recWithAux, recA], async (bytesByFontId, auxByRecord) => {
    batchHelperAttempts += 1
    assert.equal(auxByRecord.has(emptyRecord), false)
    assert.deepEqual(auxByRecord.get(recWithAux), [auxBold])
    assert.deepEqual(auxByRecord.get(recA), [])
    if (batchHelperAttempts === 1) {
      assert.equal(bytesByFontId.has('sys:emptyGuardA'), false)
      assert.ok(bytesByFontId.get('sys:batchFontB') instanceof ArrayBuffer)
      assert.ok(bytesByFontId.get('sys:batchAuxBold') instanceof ArrayBuffer)
      throw new PdfWorkerError('font-data-required', 'Simulated LRU eviction of fontA')
    }
    assert.ok(bytesByFontId.get('sys:emptyGuardA') instanceof ArrayBuffer)
    assert.ok(bytesByFontId.get('sys:batchFontB') instanceof ArrayBuffer)
    assert.ok(bytesByFontId.get('sys:batchAuxBold') instanceof ArrayBuffer)
    return 'batch-helper-recovered'
  })
  assert.equal(batchHelperResult, 'batch-helper-recovered')
  assert.equal(batchHelperAttempts, 2)

  // Verify built-in concurrent fetch in withWorkerFont.withFonts and no LRU self-thrashing
  // or redundant post-clear IPC reads under low ({ maxEntries: 1, maxBytes: 16 MiB }) and
  // medium ({ maxEntries: 2, maxBytes: 32 MiB }) memory-tier budgets.
  const MIB = 1024 * 1024
  assert.deepEqual(PDF_FONT_CACHE_BUDGETS.low, { maxEntries: 1, maxBytes: 16 * MIB })
  assert.deepEqual(PDF_FONT_CACHE_BUDGETS.medium, { maxEntries: 2, maxBytes: 32 * MIB })

  for (const tier of [
    { name: 'low', budget: PDF_FONT_CACHE_BUDGETS.low, fontByteLength: 4 * MIB },
    { name: 'medium', budget: PDF_FONT_CACHE_BUDGETS.medium, fontByteLength: 18 * MIB },
  ] as const) {
    let ipcReads = 0
    let inFlightReads = 0
    let maxConcurrentReads = 0
    const resolvers: Array<() => void> = []
    const cachedReader = createCachedFontReader(async (fontId) => {
      ipcReads += 1
      inFlightReads += 1
      maxConcurrentReads = Math.max(maxConcurrentReads, inFlightReads)
      await new Promise<void>((resolve) => {
        resolvers.push(resolve)
        if (resolvers.length === 2) {
          for (const done of resolvers.splice(0)) done()
        }
      })
      inFlightReads -= 1
      const payload = new Uint8Array(tier.fontByteLength)
      payload[0] = fontId.charCodeAt(fontId.length - 1)
      return payload
    }, tier.budget)

    const tierTransfer = createWorkerFontTransfer(cachedReader)
    const tierHelpers = createPdfWorkerTextFontHelpers(
      tierTransfer,
      () => [auxBold],
    )
    const owner = {}
    const multiFontRecord = makeTextAnnotation(`rec-${tier.name}`, 'Primary + Aux', fontB)

    // First edit: both missing custom fonts are fetched concurrently with exactly 2 IPC reads.
    await tierHelpers.withWorkerTextFonts(owner, multiFontRecord, async (primaryBytes, auxFonts) => {
      assert.equal(primaryBytes?.byteLength, tier.fontByteLength, `${tier.name}: expected primary font bytes`)
      assert.equal(auxFonts?.length, 1, `${tier.name}: expected 1 aux font`)
      assert.equal(auxFonts?.[0]?.data?.byteLength, tier.fontByteLength, `${tier.name}: expected aux font bytes`)
    })
    assert.equal(ipcReads, 2, `${tier.name}: first edit must perform exactly 2 IPC reads without LRU self-thrashing`)
    assert.equal(maxConcurrentReads, 2, `${tier.name}: missing fonts must be fetched concurrently via withFonts`)

    // Clear frontend cache (simulating idle eviction / tab pressure); worker still has fonts installed.
    cachedReader.clear()
    assert.equal(cachedReader.size, 0)

    // Second edit on same worker owner: 0 IPC reads because state.installed already tracks both fonts.
    await tierHelpers.withWorkerTextFonts(owner, multiFontRecord, async (primaryBytes, auxFonts) => {
      assert.equal(primaryBytes, undefined, `${tier.name}: installed primary font must not re-transfer bytes`)
      assert.equal(auxFonts?.length, 1)
      assert.equal(auxFonts?.[0]?.data, undefined, `${tier.name}: installed aux font must not re-transfer bytes`)
    })
    assert.equal(ipcReads, 2, `${tier.name}: second edit after frontend cache clear must perform 0 IPC reads`)

    // Worker rebuild (new owner): state.installed is empty so both fonts are cleanly re-read once.
    const rebuiltOwner = {}
    await tierHelpers.withWorkerTextFonts(rebuiltOwner, multiFontRecord, async (primaryBytes, auxFonts) => {
      assert.equal(primaryBytes?.byteLength, tier.fontByteLength)
      assert.equal(auxFonts?.[0]?.data?.byteLength, tier.fontByteLength)
    })
    assert.equal(ipcReads, 4, `${tier.name}: rebuilt worker owner must re-read the 2 fonts cleanly`)
  }
}

function testRealMuPdfFontPinningAndEviction(): void {
  const candidateFonts = [
    'C:/Windows/Fonts/arial.ttf',
    'C:/Windows/Fonts/arialbd.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf',
  ].filter((p) => fs.existsSync(p))
  if (candidateFonts.length < 2) return

  const fontBytesA = fs.readFileSync(candidateFonts[0]!)
  const fontBytesB = fs.readFileSync(candidateFonts[1]!)
  const pdfBytes = createSamplePdf()
  const doc = new mupdf.PDFDocument(new Uint8Array(pdfBytes))
  const fontDescriptors = new Map<string, PdfFontDescriptor>()
  const evictedIds: string[] = []
  const tightCap = Math.max(fontBytesA.byteLength, fontBytesB.byteLength) + 1024
  const state: OpenDocumentState = {
    documentId: 'real-font-eviction',
    document: doc,
    encrypted: false,
    authenticated: true,
    journalEnabled: false,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache<CachedMuPdfFont>({
      maxEntries: 8,
      maxBytes: tightCap,
      onEvict: (id) => {
        evictedIds.push(id)
        fontDescriptors.delete(id)
      },
    }),
    fontDescriptors,
  }
  try {
    openResult(state)
    const id = crypto.randomUUID()
    const descA: PdfFontDescriptor = { fontId: 'sys:font-a', familyName: 'TestFontA', faceIndex: 0, weight: 400, style: 'normal' }
    const descB: PdfFontDescriptor = { fontId: 'sys:font-b', familyName: 'TestFontB', faceIndex: 0, weight: 700, style: 'normal' }

    withOperation(state, 'Apply with primary and aux', () => {
      upsertTextAnnotation(
        state,
        makeTextAnnotation(id, 'Pinned primary and aux', descA),
        Uint8Array.from(fontBytesA).buffer,
        [{ descriptor: descB, data: Uint8Array.from(fontBytesB).buffer }],
      )
    })
    assert.ok(state.fonts.customBytes <= tightCap, 'deferred eviction must restore byte budget after unpin')
    assert.equal(state.fonts.customSize, 1)
    assert.deepEqual(evictedIds, ['sys:font-a'])
    assert.equal(state.fontDescriptors.has('sys:font-a'), false)

    assert.throws(
      () => withOperation(state, 'Reuse evicted font without bytes', () => {
        upsertTextAnnotation(state, makeTextAnnotation(id, 'Missing bytes', descA))
      }),
      (err: unknown) => err instanceof PdfWorkerError && err.code === 'font-data-required',
    )

    withOperation(state, 'Reload evicted font', () => {
      upsertTextAnnotation(state, makeTextAnnotation(id, 'Reloaded A', descA), Uint8Array.from(fontBytesA).buffer)
    })
    assert.equal(state.fonts.has('sys:font-a'), true)
    assert.equal(state.fonts.has('sys:font-b'), false)
    assert.ok(state.fonts.customBytes <= tightCap)
  } finally {
    state.fonts.clear()
    destroyObject(state.document)
  }
}

function testJournalCheckpointingAndDirtyAccuracy(): void {
  assert.equal(DEFAULT_MAX_JOURNAL_STEPS, 50)
  assert.equal(DEFAULT_SAVE_CHECKPOINT_JOURNAL_STEPS, 20)

  const pdfBytes = createSamplePdf()
  const doc = new mupdf.PDFDocument(new Uint8Array(pdfBytes))
  const state: OpenDocumentState = {
    documentId: 'journal-cap-test',
    document: doc,
    encrypted: false,
    authenticated: true,
    journalEnabled: false,
    savedJournalPosition: 0,
    maxJournalSteps: 10,
    saveCheckpointJournalSteps: 5,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
  }
  try {
    openResult(state)
    const annotId = crypto.randomUUID()
    const shrinkBefore = getShrinkStoreCalls()

    for (let i = 1; i <= 25; i += 1) {
      withOperation(state, `Edit ${i}`, () => {
        upsertTextAnnotation(state, makeTextAnnotation(annotId, `Step ${i}`))
      })
      const steps = getJournalStepCount(state)
      assert.ok(steps < 10, `journal steps must stay strictly below cap 10 after edit ${i}, got ${steps}`)
      const js = journalState(state)
      assert.equal(js.dirty, true, `dirty must remain true after edit ${i} even across checkpoints`)
    }
    assert.equal(getJournalStepCount(state), 5, 'after 25 edits with cap 10, expected 5 steps since last checkpoint')
    assert.equal(state.savedJournalPosition, null, 'mid-edit checkpoint must mark savedJournalPosition as null')
    assert.ok(getShrinkStoreCalls() >= shrinkBefore + 2, 'checkpointing must call trimStore(0)')

    // 2a. Pre-write saveDocument preserves undo history in case the subsequent disk write fails.
    const saved = saveDocument(state)
    assert.equal(saved.checkpointed, false, 'saveDocument must not discard undo history before disk write')
    assert.equal(saved.canUndo, true, 'undo history must remain intact prior to markDocumentSaved')
    assert.equal(getJournalStepCount(state), 5)

    // 2b. Post-write markDocumentSaved checkpoints when steps >= saveCheckpointJournalSteps (5 >= 5).
    const marked = markDocumentSaved(state)
    assert.equal(marked.checkpointed, true, 'markDocumentSaved must checkpoint when steps >= threshold')
    assert.equal(marked.canUndo, false)
    assert.equal(marked.canRedo, false)
    assert.equal(marked.dirty, false)
    assert.equal(getJournalStepCount(state), 0, 'journal steps must reset to 0 after post-write checkpoint')
    assert.equal(state.savedJournalPosition, 0, 'post-write checkpoint must reset savedJournalPosition to 0')

    // 3. Edits after post-write checkpoint track dirty/undo/redo accurately.
    withOperation(state, 'Edit after save checkpoint', () => {
      upsertTextAnnotation(state, makeTextAnnotation(annotId, 'Step 26'))
    })
    const afterEdit26 = mutationResult(state)
    assert.equal(afterEdit26.dirty, true)
    assert.equal(afterEdit26.canUndo, true)
    assert.equal(afterEdit26.canRedo, false)

    state.document.undo()
    const afterUndo26 = mutationResult(state)
    assert.equal(afterUndo26.dirty, false, 'undoing back to post-save checkpoint must clear dirty')
    assert.equal(afterUndo26.canUndo, false)
    assert.equal(afterUndo26.canRedo, true)

    // 4. Below-threshold save keeps recent edits undoable.
    state.document.redo()
    const smallSave = saveDocument(state)
    const smallMarked = markDocumentSaved(state)
    assert.equal(smallMarked.checkpointed, false, 'markDocumentSaved must not checkpoint when steps < threshold')
    assert.equal(smallMarked.canUndo, true)
    assert.equal(getJournalStepCount(state), 1)

    withPdfHandles((own) => {
      const reopened = own(new mupdf.PDFDocument(new Uint8Array(smallSave.data)))
      const page = own(reopened.loadPage(0))
      const annots = page.getAnnotations()
      try {
        assert.equal(annots.length, 1)
        assert.equal(annots[0]!.getContents(), 'Step 26')
      } finally {
        annots.forEach(destroyObject)
      }
    })
  } finally {
    state.fonts.clear()
    destroyObject(state.document)
  }

  // 5. 100 edits + save + markDocumentSaved with default thresholds stays bounded.
  const doc100 = new mupdf.PDFDocument(new Uint8Array(createSamplePdf()))
  const state100: OpenDocumentState = {
    documentId: 'journal-100-edits',
    document: doc100,
    encrypted: false,
    authenticated: true,
    journalEnabled: false,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
  }
  try {
    openResult(state100)
    const annotId = crypto.randomUUID()
    let maxObservedSteps = 0
    for (let i = 1; i <= 100; i += 1) {
      withOperation(state100, `Edit ${i}`, () => {
        upsertTextAnnotation(state100, makeTextAnnotation(annotId, `Edit ${i}`))
      })
      maxObservedSteps = Math.max(maxObservedSteps, getJournalStepCount(state100))
    }
    assert.ok(maxObservedSteps < DEFAULT_MAX_JOURNAL_STEPS, `max observed steps ${maxObservedSteps} must stay below ${DEFAULT_MAX_JOURNAL_STEPS}`)
    const saved100 = saveDocument(state100)
    assert.ok(saved100.data.byteLength > 0)
    markDocumentSaved(state100)
    assert.ok(getJournalStepCount(state100) < DEFAULT_SAVE_CHECKPOINT_JOURNAL_STEPS)
  } finally {
    state100.fonts.clear()
    destroyObject(state100.document)
  }

  // 6. Encrypted PDF skips journal reopening safely without losing data or crashing.
  const userPw = `pw-${crypto.randomUUID()}`
  const encDoc = new mupdf.PDFDocument(new Uint8Array(createSamplePdf(`encrypt=aes-256,user-password=${userPw},owner-password=owner-${userPw}`)))
  const encState: OpenDocumentState = {
    documentId: 'journal-encrypted',
    document: encDoc,
    encrypted: true,
    authenticated: false,
    journalEnabled: false,
    savedJournalPosition: 0,
    maxJournalSteps: 3,
    saveCheckpointJournalSteps: 2,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
  }
  try {
    assert.ok(encDoc.authenticatePassword(userPw) > 0)
    encState.authenticated = true
    openResult(encState)
    const annotId = crypto.randomUUID()
    for (let i = 1; i <= 4; i += 1) {
      withOperation(encState, `Enc edit ${i}`, () => {
        upsertTextAnnotation(encState, makeTextAnnotation(annotId, `Enc ${i}`))
      })
    }
    const encSave = saveDocument(encState)
    assert.equal(encSave.checkpointed, false)
    const encMarked = markDocumentSaved(encState)
    assert.equal(encMarked.checkpointed, false)
    assert.equal(encMarked.canUndo, true)
  } finally {
    encState.fonts.clear()
    destroyObject(encState.document)
  }
}

async function testEvictedAuxFontRethrowsAndRecoversViaWithFonts(): Promise<void> {
  const candidateFonts = [
    'C:/Windows/Fonts/arial.ttf',
    'C:/Windows/Fonts/arialbd.ttf',
    'C:/Windows/Fonts/ariali.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Oblique.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf',
  ].filter((p) => fs.existsSync(p))
  if (candidateFonts.length < 3) {
    return
  }

  const fontBytesRegular = fs.readFileSync(candidateFonts[0]!)
  const fontBytesBold = fs.readFileSync(candidateFonts[1]!)
  const fontBytesItalic = fs.readFileSync(candidateFonts[2]!)

  const primaryDesc: PdfFontDescriptor = {
    fontId: 'sys:aux-rethrow-regular',
    familyName: 'TestAuxFamily',
    faceIndex: 0,
    weight: 400,
    style: 'normal',
  }
  const auxBoldDesc: PdfFontDescriptor = {
    fontId: 'sys:aux-rethrow-bold',
    familyName: 'TestAuxFamily',
    faceIndex: 0,
    weight: 700,
    style: 'normal',
  }
  const auxItalicDesc: PdfFontDescriptor = {
    fontId: 'sys:aux-rethrow-italic',
    familyName: 'TestAuxFamily',
    faceIndex: 0,
    weight: 400,
    style: 'italic',
  }
  const fillerDesc1: PdfFontDescriptor = {
    fontId: 'sys:aux-rethrow-filler-1',
    familyName: 'FillerFamily1',
    faceIndex: 0,
    weight: 400,
    style: 'normal',
  }
  const fillerDesc2: PdfFontDescriptor = {
    fontId: 'sys:aux-rethrow-filler-2',
    familyName: 'FillerFamily2',
    faceIndex: 0,
    weight: 400,
    style: 'normal',
  }

  const fontBytesById = new Map<string, Uint8Array>([
    [primaryDesc.fontId, Uint8Array.from(fontBytesRegular)],
    [auxBoldDesc.fontId, Uint8Array.from(fontBytesBold)],
    [auxItalicDesc.fontId, Uint8Array.from(fontBytesItalic)],
  ])
  const readCounts = new Map<string, number>()
  const transfer = createWorkerFontTransfer(async (fontId) => {
    readCounts.set(fontId, (readCounts.get(fontId) ?? 0) + 1)
    const bytes = fontBytesById.get(fontId)
    if (!bytes) {
      throw new Error(`Missing test font bytes for ${fontId}`)
    }
    return bytes
  })

  const pdfBytes = createSamplePdf()
  const doc = new mupdf.PDFDocument(new Uint8Array(pdfBytes))
  const fontDescriptors = new Map<string, PdfFontDescriptor>()
  const evictedIds: string[] = []
  const state: OpenDocumentState = {
    documentId: 'aux-font-rethrow-recovery',
    document: doc,
    encrypted: false,
    authenticated: true,
    journalEnabled: false,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache<CachedMuPdfFont>({
      maxEntries: 3,
      maxBytes: 64 * 1024 * 1024,
      onEvict: (id) => {
        evictedIds.push(id)
        fontDescriptors.delete(id)
      },
    }),
    fontDescriptors,
  }

  const styledRecord: PdfTextAnnotationRecord = {
    ...makeTextAnnotation(crypto.randomUUID(), 'Regular Bold Italic', primaryDesc),
    lineSpans: [[
      { text: 'Regular ', bold: false, italic: false },
      { text: 'Bold ', bold: true, italic: false },
      { text: 'Italic', bold: false, italic: true },
    ]],
  }
  const owner = {}
  const allFontIds = [primaryDesc.fontId, auxBoldDesc.fontId, auxItalicDesc.fontId]

  const buildAuxPayloads = (bytesByFontId: Map<string, ArrayBuffer>): PdfAuxFontPayload[] => (
    [auxBoldDesc, auxItalicDesc].map((descriptor) => {
      const data = bytesByFontId.get(descriptor.fontId)
      return data ? { descriptor, data } : { descriptor }
    })
  )

  try {
    openResult(state)

    // 1. Initial load installs primary + both auxiliary fonts on worker and marks all 3 installed.
    await transfer.withFonts(owner, allFontIds, async (bytesByFontId) => {
      assert.equal(bytesByFontId.size, 3)
      withOperation(state, 'Initial styled annotation with aux fonts', () => {
        upsertTextAnnotation(
          state,
          styledRecord,
          bytesByFontId.get(primaryDesc.fontId),
          buildAuxPayloads(bytesByFontId),
        )
      })
    })
    assert.equal(state.fonts.has(primaryDesc.fontId), true)
    assert.equal(state.fonts.has(auxBoldDesc.fontId), true)
    assert.equal(state.fonts.has(auxItalicDesc.fontId), true)

    // 2. Keep primary MRU and evict both auxiliary fonts via LRU entry cap (maxEntries = 3).
    assert.ok(state.fonts.get(primaryDesc.fontId))
    const fillerAnnotId = crypto.randomUUID()
    withOperation(state, 'Load filler 1 to evict auxBold', () => {
      upsertTextAnnotation(state, makeTextAnnotation(fillerAnnotId, 'Filler 1', fillerDesc1), Uint8Array.from(fontBytesRegular).buffer)
    })
    withOperation(state, 'Load filler 2 to evict auxItalic', () => {
      upsertTextAnnotation(state, makeTextAnnotation(fillerAnnotId, 'Filler 2', fillerDesc2), Uint8Array.from(fontBytesBold).buffer)
    })
    assert.equal(state.fonts.has(primaryDesc.fontId), true, 'primary font must still be cached')
    assert.equal(state.fonts.has(auxBoldDesc.fontId), false, 'auxBold must be evicted from worker LRU')
    assert.equal(state.fonts.has(auxItalicDesc.fontId), false, 'auxItalic must be evicted from worker LRU')
    assert.deepEqual(evictedIds, [auxBoldDesc.fontId, auxItalicDesc.fontId])

    // 3. Direct applyTextAppearance with evicted aux font and data: undefined must throw font-data-required
    //    and unpin all pinned fonts in its finally block.
    assert.throws(
      () => withOperation(state, 'Direct applyTextAppearance with evicted aux', () => {
        withPdfHandles((own) => {
          const page = own(state.document.loadPage(0))
          const annot = own(page.createAnnotation('FreeText'))
          applyTextAppearance(state, page, annot, styledRecord, undefined, [
            { descriptor: auxBoldDesc },
            { descriptor: auxItalicDesc },
          ])
        })
      }),
      (err: unknown) => err instanceof PdfWorkerError && err.code === 'font-data-required',
    )
    assert.equal(state.fonts.isPinned(primaryDesc.fontId), false, 'primary font must be unpinned after throw')
    assert.equal(state.fonts.isPinned(auxBoldDesc.fontId), false, 'auxBold must be unpinned after throw')
    assert.equal(state.fonts.isPinned(auxItalicDesc.fontId), false, 'auxItalic must be unpinned after throw')

    // 4. Corrupted auxiliary font bytes (non-font-data-required) must still degrade gracefully with console.warn.
    const corruptAuxDesc: PdfFontDescriptor = {
      fontId: 'sys:aux-rethrow-corrupt',
      familyName: 'CorruptAux',
      faceIndex: 0,
      weight: 700,
      style: 'normal',
    }
    const warnMessages: unknown[][] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnMessages.push(args)
    }
    try {
      withOperation(state, 'Corrupt aux font fallback', () => {
        withPdfHandles((own) => {
          const page = own(state.document.loadPage(0))
          const annot = own(page.createAnnotation('FreeText'))
          applyTextAppearance(state, page, annot, makeTextAnnotation(crypto.randomUUID(), 'Corrupt aux fallback', primaryDesc), undefined, [
            { descriptor: corruptAuxDesc, data: Uint8Array.from([0xde, 0xad, 0xbe, 0xef]).buffer },
          ])
          page.deleteAnnotation(annot)
        })
      })
    } finally {
      console.warn = originalWarn
    }
    assert.equal(
      warnMessages.some((args) => args.includes(corruptAuxDesc.fontId)),
      true,
      'corrupted aux font must log console.warn and degrade gracefully',
    )
    assert.equal(state.fonts.isPinned(primaryDesc.fontId), false)
    assert.equal(state.fonts.isPinned(corruptAuxDesc.fontId), false)

    // 5. End-to-end withWorkerFont.withFonts: first attempt passes data: undefined for evicted aux fonts,
    //    applyTextAppearance throws font-data-required, withFonts reloads all custom fonts in one retry,
    //    and the baked /AP appearance stream embeds all 3 font resources (regular + bold + italic).
    let attempts = 0
    await transfer.withFonts(owner, allFontIds, async (bytesByFontId) => {
      attempts += 1
      if (attempts === 1) {
        assert.equal(bytesByFontId.size, 0, 'first attempt must omit bytes for fonts assumed installed')
      } else {
        assert.equal(bytesByFontId.size, 3, 'retry attempt must reload primary and both evicted aux fonts together')
      }
      withOperation(state, `Retry styled annotation attempt ${attempts}`, () => {
        upsertTextAnnotation(
          state,
          styledRecord,
          bytesByFontId.get(primaryDesc.fontId),
          buildAuxPayloads(bytesByFontId),
        )
      })
    })
    assert.equal(attempts, 2, 'withFonts must retry exactly once on evicted aux font-data-required')
    assert.equal(readCounts.get(primaryDesc.fontId), 2)
    assert.equal(readCounts.get(auxBoldDesc.fontId), 2)
    assert.equal(readCounts.get(auxItalicDesc.fontId), 2)
    assert.equal(state.fonts.has(primaryDesc.fontId), true)
    assert.equal(state.fonts.has(auxBoldDesc.fontId), true)
    assert.equal(state.fonts.has(auxItalicDesc.fontId), true)

    withPdfHandles((own) => {
      const page = own(state.document.loadPage(0))
      const annots = page.getAnnotations()
      try {
        const target = annots.find((a) => a.getName() === `WAE:${styledRecord.id}`)
        assert.ok(target, 'styled annotation must exist on page after retry')
        const annotObj = own(target.getObject())
        const ap = own(annotObj.get('AP'))
        assert.equal(ap.isDictionary(), true, 'annotation must have /AP dictionary')
        const normal = own(ap.get('N'))
        assert.equal(normal.isStream(), true, 'annotation /AP /N must be a stream')
        const resources = own(normal.get('Resources'))
        assert.equal(resources.isDictionary(), true, '/AP /N must have /Resources dictionary')
        const fontDict = own(resources.get('Font'))
        assert.equal(fontDict.isDictionary(), true, '/AP /N /Resources must have /Font dictionary')
        let fontEntryCount = 0
        fontDict.forEach(() => {
          fontEntryCount += 1
        })
        assert.ok(
          fontEntryCount >= 3,
          `expected /AP /N /Resources /Font to embed regular + bold + italic fonts (>= 3), got ${fontEntryCount}`,
        )
      } finally {
        annots.forEach(destroyObject)
      }
    })
  } finally {
    state.fonts.clear()
    destroyObject(state.document)
  }
}

async function main(): Promise<void> {
  await initializeMuPdf()
  testFontLruEvictionPinningAndBuiltins()
  await testTransparentClientRetryOnEvictedFont()
  testRealMuPdfFontPinningAndEviction()
  await testEvictedAuxFontRethrowsAndRecoversViaWithFonts()
  testJournalCheckpointingAndDirtyAccuracy()
  console.log('test-pdf-font-lru-and-journal-checkpoint: all checks passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
