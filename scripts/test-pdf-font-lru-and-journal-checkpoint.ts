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
import { saveDocument } from '../src/lightweight-office/pdf/mupdf-content'
import { upsertTextAnnotation, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import { MuPdfClientError } from '../src/lightweight-office/pdf/mupdf-client'
import type { PdfFontDescriptor, PdfTextAnnotationRecord } from '../src/lightweight-office/pdf/mupdf-protocol'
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

function testConcurrentSaveJournalSyncAndDivergence(): void {
  const annotId = crypto.randomUUID()

  // 1. Concurrent save sequence: Edit 1 -> saveDocument -> Edit 2 during disk write -> markDocumentSaved
  {
    const doc = new mupdf.PDFDocument(new Uint8Array(createSamplePdf()))
    const state: OpenDocumentState = {
      documentId: 'concurrent-save-sync',
      document: doc,
      encrypted: false,
      authenticated: true,
      journalEnabled: false,
      savedJournalPosition: 0,
      journalEpoch: 0,
      // Threshold 2 would checkpoint if markDocumentSaved ignored journalPosition !== currentPosition.
      saveCheckpointJournalSteps: 2,
      fonts: new PdfFontLruCache(),
      fontDescriptors: new Map(),
    }
    try {
      openResult(state)
      withOperation(state, 'Edit 1', () => {
        upsertTextAnnotation(state, makeTextAnnotation(annotId, 'Edit 1'))
      })
      const saved = saveDocument(state)
      assert.equal(saved.journalPosition, 1, 'saveDocument must capture exact journalPosition')
      assert.equal(saved.journalEpoch, 0, 'saveDocument must capture exact journalEpoch')

      // Edit 2 happens while disk write is in flight.
      withOperation(state, 'Edit 2', () => {
        upsertTextAnnotation(state, makeTextAnnotation(annotId, 'Edit 2'))
      })
      assert.equal(state.document.getJournal().position, 2)

      // Completing save records position 1 without checkpointing newer Edit 2.
      const marked = markDocumentSaved(state, {
        journalPosition: saved.journalPosition,
        journalEpoch: saved.journalEpoch,
      })
      assert.equal(marked.checkpointed, false, 'must not checkpoint when newer unsaved edits exist')
      assert.equal(state.savedJournalPosition, 1, 'savedJournalPosition must advance to saved position 1')
      assert.equal(marked.dirty, true, 'document must remain dirty because Edit 2 is unsaved')

      // Undoing Edit 2 returns memory to disk state (position 1) -> clean.
      state.document.undo()
      const afterUndo2 = mutationResult(state)
      assert.equal(afterUndo2.dirty, false, 'undoing Edit 2 must report dirty === false')

      // Undoing Edit 1 diverges from disk state (position 0 vs saved 1) -> dirty.
      state.document.undo()
      const afterUndo1 = mutationResult(state)
      assert.equal(afterUndo1.dirty, true, 'undoing Edit 1 must report dirty === true')

      // Redoing Edit 1 returns to saved position 1 -> clean again.
      state.document.redo()
      const afterRedo1 = mutationResult(state)
      assert.equal(afterRedo1.dirty, false, 'redoing Edit 1 must restore dirty === false')
    } finally {
      state.fonts.clear()
      destroyObject(state.document)
    }
  }

  // 2. Mid-session checkpoint during in-flight disk write invalidates savedJournalPosition.
  {
    const doc = new mupdf.PDFDocument(new Uint8Array(createSamplePdf()))
    const state: OpenDocumentState = {
      documentId: 'concurrent-save-checkpoint',
      document: doc,
      encrypted: false,
      authenticated: true,
      journalEnabled: false,
      savedJournalPosition: 0,
      journalEpoch: 0,
      maxJournalSteps: 3,
      fonts: new PdfFontLruCache(),
      fontDescriptors: new Map(),
    }
    try {
      openResult(state)
      withOperation(state, 'Edit 1', () => {
        upsertTextAnnotation(state, makeTextAnnotation(annotId, 'Edit 1'))
      })
      const saved = saveDocument(state)
      assert.equal(saved.journalPosition, 1)
      assert.equal(saved.journalEpoch, 0)

      // Trigger a mid-session checkpoint while disk write is in flight.
      withOperation(state, 'Edit 2', () => {
        upsertTextAnnotation(state, makeTextAnnotation(annotId, 'Edit 2'))
      })
      withOperation(state, 'Edit 3', () => {
        upsertTextAnnotation(state, makeTextAnnotation(annotId, 'Edit 3'))
      })
      assert.equal(state.journalEpoch, 1, 'mid-session checkpoint must increment journalEpoch')

      const marked = markDocumentSaved(state, {
        journalPosition: saved.journalPosition,
        journalEpoch: saved.journalEpoch,
      })
      assert.equal(marked.checkpointed, false)
      assert.equal(state.savedJournalPosition, null, 'epoch mismatch must leave savedJournalPosition === null')
      assert.equal(marked.dirty, true, 'epoch mismatch must leave dirty === true')
    } finally {
      state.fonts.clear()
      destroyObject(state.document)
    }
  }

  // 3. Undo-branch divergence during in-flight disk write invalidates savedJournalPosition.
  {
    const doc = new mupdf.PDFDocument(new Uint8Array(createSamplePdf()))
    const state: OpenDocumentState = {
      documentId: 'concurrent-save-divergence',
      document: doc,
      encrypted: false,
      authenticated: true,
      journalEnabled: false,
      savedJournalPosition: 0,
      journalEpoch: 0,
      fonts: new PdfFontLruCache(),
      fontDescriptors: new Map(),
    }
    try {
      openResult(state)
      withOperation(state, 'Edit 1', () => {
        upsertTextAnnotation(state, makeTextAnnotation(annotId, 'Edit 1'))
      })
      const saved = saveDocument(state)
      assert.equal(saved.journalPosition, 1)
      assert.equal(saved.journalEpoch, 0)

      // Undo Edit 1 and apply a different Edit 2 on a diverged branch while disk write is in flight.
      state.document.undo()
      withOperation(state, 'Edit 2 diverged', () => {
        upsertTextAnnotation(state, makeTextAnnotation(annotId, 'Edit 2 diverged'))
      })
      assert.equal(state.document.getJournal().position, 1)
      assert.ok((state.journalEpoch ?? 0) > 0, 'undo-branch divergence must increment journalEpoch')

      const marked = markDocumentSaved(state, {
        journalPosition: saved.journalPosition,
        journalEpoch: saved.journalEpoch,
      })
      assert.equal(marked.checkpointed, false)
      assert.equal(state.savedJournalPosition, null, 'undo-branch divergence must leave savedJournalPosition === null')
      assert.equal(marked.dirty, true, 'undo-branch divergence must leave dirty === true')

      // A subsequent save on the new branch captures the new epoch and succeeds cleanly.
      const saved2 = saveDocument(state)
      assert.equal(saved2.journalPosition, 1)
      assert.equal(saved2.journalEpoch, state.journalEpoch)
      const marked2 = markDocumentSaved(state, {
        journalPosition: saved2.journalPosition,
        journalEpoch: saved2.journalEpoch,
      })
      assert.equal(state.savedJournalPosition, 1)
      assert.equal(marked2.dirty, false)
    } finally {
      state.fonts.clear()
      destroyObject(state.document)
    }
  }
}

async function main(): Promise<void> {
  await initializeMuPdf()
  testFontLruEvictionPinningAndBuiltins()
  await testTransparentClientRetryOnEvictedFont()
  testRealMuPdfFontPinningAndEviction()
  testJournalCheckpointingAndDirtyAccuracy()
  testConcurrentSaveJournalSyncAndDivergence()
  console.log('test-pdf-font-lru-and-journal-checkpoint: all checks passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
