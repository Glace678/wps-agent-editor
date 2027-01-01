import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import type { FileStatInfo } from '../src/types/file'
import { getShrinkStoreCalls, initializeMuPdf, mupdf, PdfWorkerError, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { canRedoJournal, journalState, mutationResult, openResult } from '../src/lightweight-office/pdf/mupdf-annotations'
import { optimizeSavedPdfBuffer, saveDocument } from '../src/lightweight-office/pdf/mupdf-content'
import { beginJournalBatch, endJournalBatch, undoJournalOperation, upsertTextAnnotation, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import type { PdfTextAnnotationRecord } from '../src/lightweight-office/pdf/mupdf-protocol'
import { destroyObject, withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'
import { MAX_SAVE_BYTES } from '../src/lightweight-office/pdf/worker/wae-limits'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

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

function countPageAnnotations(doc: InstanceType<typeof mupdf.PDFDocument>, pageIndex: number): number {
  const page = doc.loadPage(pageIndex)
  try {
    const annots = page.getAnnotations()
    try {
      return annots.length
    } finally {
      annots.forEach(destroyObject)
    }
  } finally {
    destroyObject(page)
  }
}

function readFirstAnnotationContents(doc: InstanceType<typeof mupdf.PDFDocument>, pageIndex: number): string {
  const page = doc.loadPage(pageIndex)
  try {
    const annots = page.getAnnotations()
    try {
      assert.equal(annots.length, 1, 'expected exactly 1 annotation on saved page')
      return annots[0]!.getContents()
    } finally {
      annots.forEach(destroyObject)
    }
  } finally {
    destroyObject(page)
  }
}

function makeTextAnnotation(text: string): PdfTextAnnotationRecord {
  return {
    id: crypto.randomUUID(),
    type: 'text',
    pageIndex: 0,
    rect: { x: 0.1, y: 0.2, width: 0.6, height: 0.15 },
    text,
    font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
    fontSize: 14,
    underline: false,
    color: '#112233',
    align: 'left',
  }
}

function verifySaveUndoRedo(
  label: string,
  pdfBytes: ArrayBuffer,
  password?: string,
  options?: { ownerPasswordOnly?: boolean },
): void {
  const doc = new mupdf.PDFDocument(new Uint8Array(pdfBytes))
  const isEncrypted = Boolean(password || options?.ownerPasswordOnly)
  const state: OpenDocumentState = {
    documentId: `test-${label}`,
    document: doc,
    encrypted: isEncrypted,
    authenticated: !password,
    journalEnabled: false,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
  }

  try {
    if (password) {
      assert.equal(doc.needsPassword(), true, `${label}: expected encrypted PDF to require password`)
      assert.ok(doc.authenticatePassword(password) > 0, `${label}: failed to authenticate encrypted PDF`)
      state.authenticated = true
      const pwd = password
      state.password = pwd
    }

    const opened = openResult(state)
    assert.equal(opened.canAnnotate, true, `${label}: expected document to be annotatable`)
    assert.equal(opened.encrypted, isEncrypted, `${label}: encrypted flag mismatch`)
    assert.equal(countPageAnnotations(state.document, 0), 0, `${label}: expected 0 initial annotations`)

    const noteText = `Saved note (${label})`
    const annotation = makeTextAnnotation(noteText)
    withOperation(state, 'Add FreeText annotation', () => {
      upsertTextAnnotation(state, annotation)
    })

    const afterEdit = mutationResult(state)
    assert.equal(countPageAnnotations(state.document, 0), 1, `${label}: expected 1 annotation after edit`)
    assert.equal(afterEdit.canUndo, true, `${label}: expected canUndo=true after edit`)
    assert.equal(afterEdit.dirty, true, `${label}: expected dirty=true after edit`)
    assert.equal(afterEdit.canRedo, false, `${label}: expected canRedo=false after edit`)

    // Save the document and verify the live journal remains intact.
    const saved = saveDocument(state)
    assert.ok(saved.data.byteLength > 0, `${label}: expected non-empty saved PDF`)
    assert.equal(new TextDecoder().decode(saved.data.slice(0, 5)), '%PDF-', `${label}: expected PDF header`)

    // Undo after save must remove the annotation and restore clean journal flags.
    assert.equal(state.document.canUndo(), true, `${label}: expected canUndo=true immediately after save`)
    state.document.undo()
    const afterUndo = mutationResult(state)
    assert.equal(
      countPageAnnotations(state.document, 0),
      0,
      `${label}: expected 0 annotations on page after undo following save`,
    )
    assert.equal(afterUndo.annotations.length, 0, `${label}: expected 0 WAE annotations after undo`)
    assert.equal(afterUndo.canUndo, false, `${label}: expected canUndo=false after undo`)
    assert.equal(afterUndo.dirty, false, `${label}: expected dirty=false after undo`)
    assert.equal(afterUndo.canRedo, true, `${label}: expected canRedo=true after undo`)

    // Redo immediately after undo must restore the annotation and dirty/canUndo flags.
    state.document.redo()
    const afterRedo = mutationResult(state)
    assert.equal(
      countPageAnnotations(state.document, 0),
      1,
      `${label}: expected 1 annotation on page after redo`,
    )
    assert.equal(afterRedo.annotations.length, 1, `${label}: expected 1 WAE annotation after redo`)
    assert.equal(afterRedo.canUndo, true, `${label}: expected canUndo=true after redo`)
    assert.equal(afterRedo.dirty, true, `${label}: expected dirty=true after redo`)
    assert.equal(afterRedo.canRedo, false, `${label}: expected canRedo=false after redo`)

    // Reopen saved bytes in an independent PDFDocument instance and verify persistence.
    withPdfHandles((own) => {
      const reopened = own(new mupdf.PDFDocument(new Uint8Array(saved.data)))
      if (password) {
        assert.equal(reopened.needsPassword(), true, `${label}: saved encrypted PDF must still require password`)
        assert.ok(
          reopened.authenticatePassword(`wrong-${crypto.randomUUID()}`) <= 0,
          `${label}: saved encrypted PDF must reject incorrect password`,
        )
        assert.ok(reopened.authenticatePassword(password) > 0, `${label}: saved encrypted PDF must unlock with password`)
      } else if (options?.ownerPasswordOnly) {
        assert.equal(reopened.needsPassword(), false, `${label}: owner-password-only PDF should open without user password`)
        const encryption = reopened.getMetaData(mupdf.Document.META_ENCRYPTION)?.trim().toLowerCase()
        assert.ok(encryption && encryption !== 'none', `${label}: expected encryption metadata to be preserved, got ${encryption}`)
      } else {
        assert.equal(reopened.needsPassword(), false, `${label}: saved unencrypted PDF must not require password`)
      }
      assert.equal(reopened.countPages(), 1, `${label}: expected 1 page in reopened PDF`)
      assert.equal(readFirstAnnotationContents(reopened, 0), noteText, `${label}: persisted annotation text mismatch`)
    })
  } finally {
    for (const font of state.fonts.values()) destroyObject(font)
    destroyObject(state.document)
  }
}

function verifyErrorGuardsAndNoLiveMutation(): void {
  const destroyed: string[] = []
  const makeMockBuffer = (length: number, tag: string) => ({
    length,
    asUint8Array: () => new Uint8Array(length),
    destroy: () => { destroyed.push(tag) },
  })

  const makeMockState = (encrypted: boolean, saveToBufferImpl: (options: string) => unknown): OpenDocumentState => ({
    documentId: 'mock-doc',
    encrypted,
    authenticated: true,
    journalEnabled: true,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
    document: {
      beginImplicitOperation() {
        throw new Error('saveDocument must never call beginImplicitOperation on live state.document')
      },
      subsetFonts() {
        throw new Error('saveDocument must never call subsetFonts on live state.document')
      },
      endOperation() {
        throw new Error('saveDocument must never call endOperation on live state.document')
      },
      abandonOperation() {
        throw new Error('saveDocument must never call abandonOperation on live state.document')
      },
      saveToBuffer(options: string) {
        assert.ok(!options.includes('garbage=deduplicate'), `live saveToBuffer must not pass garbage=deduplicate: ${options}`)
        return saveToBufferImpl(options)
      },
    } as unknown as InstanceType<typeof mupdf.PDFDocument>,
  })

  // Empty buffer -> save-failed and buffer destroyed
  destroyed.length = 0
  assert.throws(
    () => saveDocument(makeMockState(true, (options) => {
      assert.equal(options, 'compress=yes,compress-fonts=yes,encrypt=keep')
      return makeMockBuffer(0, 'empty-encrypted')
    })),
    (err: unknown) => err instanceof PdfWorkerError && err.code === 'save-failed',
  )
  assert.deepEqual(destroyed, ['empty-encrypted'])

  // Oversized buffer -> pdf-too-large and buffer destroyed
  destroyed.length = 0
  assert.throws(
    () => saveDocument(makeMockState(true, () => makeMockBuffer(MAX_SAVE_BYTES + 1, 'oversized-encrypted'))),
    (err: unknown) => err instanceof PdfWorkerError && err.code === 'pdf-too-large',
  )
  assert.deepEqual(destroyed, ['oversized-encrypted'])

  // Empty raw buffer on unencrypted path -> save-failed and buffer destroyed
  destroyed.length = 0
  assert.throws(
    () => saveDocument(makeMockState(false, (options) => {
      assert.equal(options, 'compress=yes,compress-fonts=yes')
      return makeMockBuffer(0, 'empty-unencrypted')
    })),
    (err: unknown) => err instanceof PdfWorkerError && err.code === 'save-failed',
  )
  assert.deepEqual(destroyed, ['empty-unencrypted'])

  // Empty buffer passed to optimizeSavedPdfBuffer -> save-failed
  assert.throws(
    () => optimizeSavedPdfBuffer(new ArrayBuffer(0)),
    (err: unknown) => err instanceof PdfWorkerError && err.code === 'save-failed',
  )
}

function verifyStagedBufferCleanupAndEphemeralSplit(pdfBytes: ArrayBuffer, encryptedBytes: ArrayBuffer, password: string): void {
  // 1. Staged in-worker save calls trimStore(0) before and after serialization, and
  //    returns a clean PDF while preserving undo/redo.
  const doc = new mupdf.PDFDocument(new Uint8Array(pdfBytes))
  const state: OpenDocumentState = {
    documentId: 'test-staged-ephemeral',
    document: doc,
    encrypted: false,
    authenticated: true,
    journalEnabled: false,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
  }
  try {
    openResult(state)
    const noteText = 'Ephemeral worker subsetted note'
    withOperation(state, 'Add note', () => {
      upsertTextAnnotation(state, makeTextAnnotation(noteText))
    })

    const shrinksBeforeStaged = getShrinkStoreCalls()
    const stagedSaved = saveDocument(state, { ephemeralThresholdBytes: 1024 * 1024 })
    const shrinksAfterStaged = getShrinkStoreCalls()
    assert.equal(stagedSaved.needsOptimization, undefined, 'below-threshold save must optimize in-worker')
    assert.ok(shrinksAfterStaged - shrinksBeforeStaged >= 2, 'saveDocument must call trimStore(0) before and after serialization')

    // 2. Above-threshold unencrypted save returns raw snapshot with needsOptimization=true
    //    and optimizeSavedPdfBuffer() produces a valid deduplicated/subsetted PDF.
    const shrinksBeforeRaw = getShrinkStoreCalls()
    const rawSaved = saveDocument(state, { ephemeralThresholdBytes: 0 })
    const shrinksAfterRaw = getShrinkStoreCalls()
    assert.equal(rawSaved.needsOptimization, true, 'above-threshold unencrypted save must defer optimization')
    assert.ok(shrinksAfterRaw - shrinksBeforeRaw >= 2, 'raw snapshot save must call trimStore(0) before and after')
    assert.equal(new TextDecoder().decode(rawSaved.data.slice(0, 5)), '%PDF-')

    const shrinksBeforeOpt = getShrinkStoreCalls()
    const optimized = optimizeSavedPdfBuffer(rawSaved.data)
    const shrinksAfterOpt = getShrinkStoreCalls()
    assert.equal(optimized.needsOptimization, undefined)
    assert.ok(shrinksAfterOpt - shrinksBeforeOpt >= 2, 'optimizeSavedPdfBuffer must call trimStore(0) before and after')
    assert.equal(new TextDecoder().decode(optimized.data.slice(0, 5)), '%PDF-')

    // Live undo/redo must still work after both staged and ephemeral-split saves.
    assert.equal(state.document.canUndo(), true)
    state.document.undo()
    assert.equal(countPageAnnotations(state.document, 0), 0)
    state.document.redo()
    assert.equal(countPageAnnotations(state.document, 0), 1)

    withPdfHandles((own) => {
      const reopened = own(new mupdf.PDFDocument(new Uint8Array(optimized.data)))
      assert.equal(reopened.countPages(), 1)
      assert.equal(readFirstAnnotationContents(reopened, 0), noteText)
    })
  } finally {
    for (const font of state.fonts.values()) destroyObject(font)
    destroyObject(state.document)
  }

  // 3. Encrypted saves honor ephemeralThresholdBytes, optimize with encrypt=keep,
  //    reject wrong passwords explicitly, and support skipSubsetting safe fallback.
  const encDoc = new mupdf.PDFDocument(new Uint8Array(encryptedBytes))
  const encState: OpenDocumentState = {
    documentId: 'test-encrypted-ephemeral',
    document: encDoc,
    encrypted: true,
    authenticated: false,
    journalEnabled: false,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
  }
  try {
    assert.ok(encDoc.authenticatePassword(password) > 0)
    encState.authenticated = true
    const pwd = password
    encState.password = pwd
    openResult(encState)
    const encNote = 'Encrypted ephemeral note'
    withOperation(encState, 'Add encrypted note', () => {
      upsertTextAnnotation(encState, makeTextAnnotation(encNote))
    })

    const encRawSaved = saveDocument(encState, { ephemeralThresholdBytes: 0 })
    assert.equal(encRawSaved.needsOptimization, true, 'above-threshold encrypted save must offload to ephemeral worker')
    assert.equal(new TextDecoder().decode(encRawSaved.data.slice(0, 5)), '%PDF-')

    // Wrong password in ephemeral optimization must fail explicitly without emitting unencrypted bytes.
    assert.throws(
      () => optimizeSavedPdfBuffer(encRawSaved.data, { encrypted: true, password: `wrong-${crypto.randomUUID()}` }),
      (err: unknown) => err instanceof PdfWorkerError && err.code === 'optimize-auth-failed',
    )

    // Correct password in ephemeral optimization preserves encryption and annotation.
    const encOptimized = optimizeSavedPdfBuffer(encRawSaved.data, { encrypted: true, password: pwd })
    assert.equal(encOptimized.needsOptimization, undefined)
    assert.equal(new TextDecoder().decode(encOptimized.data.slice(0, 5)), '%PDF-')
    withPdfHandles((own) => {
      const reopened = own(new mupdf.PDFDocument(new Uint8Array(encOptimized.data)))
      assert.equal(reopened.needsPassword(), true, 'ephemeral-optimized encrypted PDF must still require password')
      assert.ok(reopened.authenticatePassword(`wrong-${crypto.randomUUID()}`) <= 0)
      assert.ok(reopened.authenticatePassword(password) > 0)
      assert.equal(reopened.hasPermission('annotate'), true)
      assert.equal(readFirstAnnotationContents(reopened, 0), encNote)
    })

    // skipSubsetting returns raw encrypted buffer without calling subsetFonts().
    const originalSubset = mupdf.PDFDocument.prototype.subsetFonts
    let subsetCalled = false
    mupdf.PDFDocument.prototype.subsetFonts = function (...args: unknown[]) {
      subsetCalled = true
      return originalSubset.apply(this, args as [])
    }
    try {
      const fallbackSaved = saveDocument(encState, { skipSubsetting: true })
      assert.equal(subsetCalled, false, 'skipSubsetting must not invoke subsetFonts() in main worker')
      assert.equal(fallbackSaved.needsOptimization, undefined)
      withPdfHandles((own) => {
        const reopened = own(new mupdf.PDFDocument(new Uint8Array(fallbackSaved.data)))
        assert.equal(reopened.needsPassword(), true)
        assert.ok(reopened.authenticatePassword(password) > 0)
        assert.equal(readFirstAnnotationContents(reopened, 0), encNote)
      })
    } finally {
      mupdf.PDFDocument.prototype.subsetFonts = originalSubset
    }
  } finally {
    for (const font of encState.fonts.values()) destroyObject(font)
    destroyObject(encState.document)
  }
}

function findSubsetTestFont(): { fontPath: string; isCjk: boolean; sampleText: string } {
  const cjkCandidates = [
    '/usr/share/fonts/opentype/ipafont-gothic/ipag.ttf',
    'C:/Windows/Fonts/Deng.ttf',
    'C:/Windows/Fonts/simhei.ttf',
  ]
  for (const candidate of cjkCandidates) {
    if (fs.existsSync(candidate)) {
      return { fontPath: candidate, isCjk: true, sampleText: '中' }
    }
  }
  const fallbackCandidates = [
    path.join(REPO_ROOT, 'node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf'),
    'C:/Windows/Fonts/arial.ttf',
  ]
  for (const fallbackFont of fallbackCandidates) {
    if (fs.existsSync(fallbackFont)) {
      return { fontPath: fallbackFont, isCjk: false, sampleText: 'A' }
    }
  }
  throw new Error('Expected a TrueType font fixture for PDF subsetting test')
}

function readFirstAnnotationAppearanceText(doc: InstanceType<typeof mupdf.PDFDocument>, pageIndex: number): string {
  const page = doc.loadPage(pageIndex)
  try {
    const annots = page.getAnnotations()
    try {
      assert.equal(annots.length, 1, 'expected exactly 1 annotation on saved page')
      const list = annots[0]!.toDisplayList()
      try {
        const stext = list.toStructuredText({})
        try {
          return stext.asText()
        } finally {
          destroyObject(stext)
        }
      } finally {
        destroyObject(list)
      }
    } finally {
      annots.forEach(destroyObject)
    }
  } finally {
    destroyObject(page)
  }
}

function verifyEncryptedFontSubsetting(userPassword: string, ownerPassword: string): void {
  const { fontPath, isCjk, sampleText } = findSubsetTestFont()
  const fontBytes = Uint8Array.from(fs.readFileSync(fontPath)).buffer

  const runEmbeddedFontSave = (encrypted: boolean) => {
    const pdfBytes = encrypted
      ? createSamplePdf(`encrypt=aes-256,user-password=${userPassword},owner-password=${ownerPassword}`)
      : createSamplePdf()
    const doc = new mupdf.PDFDocument(new Uint8Array(pdfBytes))
    const state: OpenDocumentState = {
      documentId: encrypted ? 'subset-encrypted' : 'subset-unencrypted',
      document: doc,
      encrypted,
      authenticated: !encrypted,
      journalEnabled: false,
      savedJournalPosition: 0,
      fonts: new PdfFontLruCache(),
      fontDescriptors: new Map(),
    }
    try {
      if (encrypted) {
        assert.ok(doc.authenticatePassword(userPassword) > 0)
        state.authenticated = true
        const pwd = userPassword
        state.password = pwd
      }
      openResult(state)
      const annot: PdfTextAnnotationRecord = {
        id: crypto.randomUUID(),
        type: 'text',
        pageIndex: 0,
        rect: { x: 0.1, y: 0.2, width: 0.5, height: 0.15 },
        text: sampleText,
        font: { fontId: 'sys:subset-test-font', familyName: 'SubsetTestFont', faceIndex: 0, weight: 400, style: 'normal' },
        fontSize: 16,
        underline: false,
        color: '#112233',
        align: 'left',
      }
      withOperation(state, 'Add embedded font annotation', () => {
        upsertTextAnnotation(state, annot, fontBytes.slice(0))
      })

      let rawBytes = 0
      const rawBuf = state.document.saveToBuffer(
        encrypted ? 'compress=yes,compress-fonts=yes,encrypt=keep' : 'compress=yes,compress-fonts=yes',
      )
      try {
        rawBytes = rawBuf.length
      } finally {
        destroyObject(rawBuf)
      }

      const saved = saveDocument(state)

      // Post-save undo/redo journal must remain intact on the live document.
      assert.equal(state.document.canUndo(), true, `${state.documentId}: expected canUndo=true after subsetting save`)
      state.document.undo()
      assert.equal(countPageAnnotations(state.document, 0), 0, `${state.documentId}: expected undo to remove annotation`)
      state.document.redo()
      assert.equal(countPageAnnotations(state.document, 0), 1, `${state.documentId}: expected redo to restore annotation`)

      return { savedBytes: saved.data, rawBytes }
    } finally {
      for (const font of state.fonts.values()) destroyObject(font)
      destroyObject(state.document)
    }
  }

  const unencrypted = runEmbeddedFontSave(false)
  const encrypted = runEmbeddedFontSave(true)

  assert.ok(
    encrypted.savedBytes.byteLength < encrypted.rawBytes * 0.5,
    `expected encrypted subsetted PDF (${encrypted.savedBytes.byteLength} B) to be <50% of raw unsubsetted size (${encrypted.rawBytes} B)`,
  )
  if (isCjk && fontBytes.byteLength > 1_000_000) {
    assert.ok(
      encrypted.savedBytes.byteLength < 250_000,
      `expected encrypted 1-char CJK subsetted PDF to be <250 KiB, got ${encrypted.savedBytes.byteLength} B (raw ${encrypted.rawBytes} B)`,
    )
    assert.ok(
      encrypted.savedBytes.byteLength < encrypted.rawBytes * 0.05,
      `expected >20x size reduction for encrypted CJK font (${encrypted.savedBytes.byteLength} B vs ${encrypted.rawBytes} B)`,
    )
  }
  assert.ok(
    encrypted.savedBytes.byteLength <= unencrypted.savedBytes.byteLength * 2 + 32_768,
    `expected encrypted subsetted PDF (${encrypted.savedBytes.byteLength} B) to be comparable to unencrypted (${unencrypted.savedBytes.byteLength} B)`,
  )

  withPdfHandles((own) => {
    const reopened = own(new mupdf.PDFDocument(new Uint8Array(encrypted.savedBytes)))
    assert.equal(reopened.needsPassword(), true, 'subsetted encrypted PDF must still require password')
    assert.ok(reopened.authenticatePassword(`wrong-${crypto.randomUUID()}`) <= 0, 'subsetted encrypted PDF must reject wrong password')
    assert.ok(reopened.authenticatePassword(userPassword) > 0, 'subsetted encrypted PDF must unlock with original password')
    assert.equal(readFirstAnnotationContents(reopened, 0), sampleText)
    const appearanceText = readFirstAnnotationAppearanceText(reopened, 0)
    assert.ok(appearanceText.includes(sampleText), `expected rendered glyph ${JSON.stringify(sampleText)}, got ${JSON.stringify(appearanceText)}`)
  })
}

function verifySubsetAndAuthFallbacks(userPassword: string, ownerPassword: string): void {
  const warnings: unknown[][] = []
  const originalWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args) }
  const originalSubsetFonts = mupdf.PDFDocument.prototype.subsetFonts

  try {
    // 1. Both unencrypted and encrypted saves fall back to valid rawBuffer when subsetFonts() throws.
    mupdf.PDFDocument.prototype.subsetFonts = () => {
      throw new Error('simulated malformed embedded font')
    }
    for (const encrypted of [false, true]) {
      warnings.length = 0
      const pdfBytes = encrypted
        ? createSamplePdf(`encrypt=aes-256,user-password=${userPassword},owner-password=${ownerPassword}`)
        : createSamplePdf()
      const doc = new mupdf.PDFDocument(new Uint8Array(pdfBytes))
      const state: OpenDocumentState = {
        documentId: `fallback-subset-${encrypted}`,
        document: doc,
        encrypted,
        authenticated: !encrypted,
        journalEnabled: false,
        savedJournalPosition: 0,
        fonts: new PdfFontLruCache(),
        fontDescriptors: new Map(),
      }
      try {
        if (encrypted) {
          assert.ok(doc.authenticatePassword(userPassword) > 0)
          state.authenticated = true
          const pwd = userPassword
          state.password = pwd
        }
        openResult(state)
        const noteText = `Fallback subset note (${encrypted})`
        withOperation(state, 'Add note before subset failure', () => {
          upsertTextAnnotation(state, makeTextAnnotation(noteText))
        })

        const saved = saveDocument(state)
        assert.ok(saved.data.byteLength > 0, 'fallback save must return non-empty PDF')
        assert.equal(new TextDecoder().decode(saved.data.slice(0, 5)), '%PDF-')
        assert.ok(warnings.length >= 1, 'expected a warning to be logged on subsetFonts() fallback')

        // Live journal remains intact after fallback save.
        assert.equal(state.document.canUndo(), true)
        state.document.undo()
        assert.equal(countPageAnnotations(state.document, 0), 0)
        state.document.redo()
        assert.equal(countPageAnnotations(state.document, 0), 1)

        withPdfHandles((own) => {
          const reopened = own(new mupdf.PDFDocument(new Uint8Array(saved.data)))
          if (encrypted) {
            assert.equal(reopened.needsPassword(), true)
            assert.ok(reopened.authenticatePassword(userPassword) > 0)
          }
          assert.equal(readFirstAnnotationContents(reopened, 0), noteText)
        })
      } finally {
        for (const font of state.fonts.values()) destroyObject(font)
        destroyObject(state.document)
      }
    }

    // 2. Scratch authentication failure falls back to valid rawBuffer without leaking password in warnings.
    mupdf.PDFDocument.prototype.subsetFonts = originalSubsetFonts
    warnings.length = 0
    const encryptedBytes = createSamplePdf(
      `encrypt=aes-256,user-password=${userPassword},owner-password=${ownerPassword}`,
    )
    const doc = new mupdf.PDFDocument(new Uint8Array(encryptedBytes))
    const wrongSecret = `wrong-${crypto.randomUUID()}`
    const state: OpenDocumentState = {
      documentId: 'fallback-auth-failure',
      document: doc,
      encrypted: true,
      authenticated: false,
      journalEnabled: false,
      savedJournalPosition: 0,
      fonts: new PdfFontLruCache(),
      fontDescriptors: new Map(),
    }
    try {
      assert.ok(doc.authenticatePassword(userPassword) > 0)
      state.authenticated = true
      const badPwd = wrongSecret
      state.password = badPwd
      openResult(state)
      const noteText = 'Auth fallback note'
      withOperation(state, 'Add note before auth fallback', () => {
        upsertTextAnnotation(state, makeTextAnnotation(noteText))
      })

      const saved = saveDocument(state)
      assert.equal(new TextDecoder().decode(saved.data.slice(0, 5)), '%PDF-')
      assert.ok(warnings.length >= 1, 'expected a warning on scratch auth failure fallback')
      const serializedWarnings = warnings.map((args) => args.map(String).join(' ')).join('\n')
      assert.ok(!serializedWarnings.includes(wrongSecret), 'warning must never leak retained password')
      assert.ok(!serializedWarnings.includes(userPassword), 'warning must never leak user password')

      withPdfHandles((own) => {
        const reopened = own(new mupdf.PDFDocument(new Uint8Array(saved.data)))
        assert.equal(reopened.needsPassword(), true)
        assert.ok(reopened.authenticatePassword(userPassword) > 0)
        assert.equal(readFirstAnnotationContents(reopened, 0), noteText)
      })
    } finally {
      for (const font of state.fonts.values()) destroyObject(font)
      destroyObject(state.document)
    }
  } finally {
    mupdf.PDFDocument.prototype.subsetFonts = originalSubsetFonts
    console.warn = originalWarn
  }
}

function verifyRawBufferDestroyedBeforeFinalBuffer(userPassword: string, ownerPassword: string): void {
  const originalSaveToBuffer = mupdf.PDFDocument.prototype.saveToBuffer
  const originalBufferDestroy = mupdf.Buffer.prototype.destroy

  for (const encrypted of [false, true]) {
    const pdfBytes = encrypted
      ? createSamplePdf(`encrypt=aes-256,user-password=${userPassword},owner-password=${ownerPassword}`)
      : createSamplePdf()
    const doc = new mupdf.PDFDocument(new Uint8Array(pdfBytes))
    const state: OpenDocumentState = {
      documentId: `buffer-order-${encrypted}`,
      document: doc,
      encrypted,
      authenticated: !encrypted,
      journalEnabled: false,
      savedJournalPosition: 0,
      fonts: new PdfFontLruCache(),
      fontDescriptors: new Map(),
    }
    const events: string[] = []
    let rawBufRef: InstanceType<typeof mupdf.Buffer> | undefined

    try {
      if (encrypted) {
        assert.ok(doc.authenticatePassword(userPassword) > 0)
        state.authenticated = true
        const pwd = userPassword
        state.password = pwd
      }
      openResult(state)

      mupdf.PDFDocument.prototype.saveToBuffer = function (
        this: InstanceType<typeof mupdf.PDFDocument>,
        options: string,
      ) {
        const result = originalSaveToBuffer.call(this, options)
        if (this === state.document) {
          rawBufRef = result
          events.push(`live-save:${options}`)
        } else {
          events.push(`scratch-save:${options}`)
        }
        return result
      }
      mupdf.Buffer.prototype.destroy = function (this: InstanceType<typeof mupdf.Buffer>) {
        if (this === rawBufRef) {
          events.push('raw-destroy')
        }
        return originalBufferDestroy.call(this)
      }

      const saved = saveDocument(state)
      assert.equal(new TextDecoder().decode(saved.data.slice(0, 5)), '%PDF-')
      assert.deepEqual(
        events,
        encrypted
          ? [
              'live-save:compress=yes,compress-fonts=yes,encrypt=keep',
              'raw-destroy',
              'scratch-save:compress=yes,compress-fonts=yes,encrypt=keep,garbage=deduplicate',
            ]
          : [
              'live-save:compress=yes,compress-fonts=yes',
              'raw-destroy',
              'scratch-save:compress=yes,compress-fonts=yes,garbage=deduplicate',
            ],
        `expected rawBuffer to be destroyed before finalBuffer allocation (encrypted=${encrypted})`,
      )
    } finally {
      mupdf.PDFDocument.prototype.saveToBuffer = originalSaveToBuffer
      mupdf.Buffer.prototype.destroy = originalBufferDestroy
      for (const font of state.fonts.values()) destroyObject(font)
      destroyObject(state.document)
    }
  }
}

async function verifyPostSaveMarkSavedFailureFallback(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-pdf-mark-saved-fallback-'))
  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>', {
    url: 'http://localhost/',
  })

  const savedGlobals: Array<[string, PropertyDescriptor | undefined]> = []
  const globalsToPatch: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(globalsToPatch)) {
    savedGlobals.push([key, Object.getOwnPropertyDescriptor(globalThis, key)])
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const { configureTauriBindings, desktopApi } = await import('../src/platform')
  const { useEditorStore } = await import('../src/stores/editor.store')
  const { usePdfSave } = await import('../src/lightweight-office/editors/use-pdf-save')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')

  const pdfPath = path.join(tempDir, 'doc.pdf')
  fs.writeFileSync(pdfPath, '%PDF-1.4 initial')

  const statTempFile = (target: string): FileStatInfo => {
    const extension = path.extname(target).slice(1).toLowerCase()
    try {
      const info = fs.statSync(target)
      return {
        exists: true,
        size: info.size,
        modifiedAt: Math.trunc(info.mtimeMs),
        createdAt: Math.trunc(info.birthtimeMs),
        extension,
      }
    } catch {
      return { exists: false, size: 0, modifiedAt: 0, createdAt: 0, extension }
    }
  }

  const originalAlert = dom.window.alert
  const originalConfirm = dom.window.confirm
  const originalWarn = console.warn
  const alerts: string[] = []
  const warnings: unknown[][] = []
  dom.window.alert = (message?: string) => { alerts.push(String(message ?? '')) }
  dom.window.confirm = () => false
  console.warn = (...args: unknown[]) => { warnings.push(args) }

  const grantToPath = new Map<string, string>()
  let failBinaryWrite: Error | null = null
  let onBinaryWrite: (() => void) | null = null

  configureTauriBindings({
    invoke: async <T,>(command: string, args?: unknown, options?: { headers?: Record<string, string> }): Promise<T> => {
      if (command === 'files_stat') {
        const payload = (args ?? {}) as { path: string }
        return statTempFile(payload.path) as unknown as T
      }
      if (command === 'files_select_save_file') {
        grantToPath.set('grant-doc', pdfPath)
        return { path: pdfPath, grantId: 'grant-doc' } as unknown as T
      }
      if (command === 'documents_save_binary') {
        if (failBinaryWrite) throw failBinaryWrite
        const grantId = options?.headers?.['x-wae-grant-id'] ?? ''
        const target = grantToPath.get(grantId)
        assert.ok(target, `expected active grant for binary save, got ${grantId}`)
        const bytes = args instanceof Uint8Array ? args : new Uint8Array(args as ArrayBuffer)
        fs.writeFileSync(target, Buffer.from(bytes))
        onBinaryWrite?.()
        return undefined as unknown as T
      }
      if (command === 'app_dialog_alert') {
        const payload = (args ?? {}) as { message?: string }
        dom.window.alert(payload.message ?? '')
        return undefined as unknown as T
      }
      if (command === 'app_dialog_confirm') {
        const payload = (args ?? {}) as { message?: string }
        return Boolean(dom.window.confirm(payload.message ?? '')) as unknown as T
      }
      throw new Error(`Unexpected Tauri command: ${command}`)
    },
  })

  const rootEl = dom.window.document.querySelector('#host')!
  const reactRoot = createRoot(rootEl)

  let registeredSave: (() => Promise<void>) | null = null
  let saveAsDoc: (() => Promise<void>) | null = null
  let markSavedImpl: () => Promise<{ canUndo: boolean; canRedo: boolean; dirty: boolean }> = async () => {
    throw new Error('simulated worker crash during markSaved')
  }

  const makeClient = () => ({
    isDegraded: false,
    save: async () => ({
      data: new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]).buffer,
      journalPosition: 1,
      journalEpoch: 0,
    }),
    markSaved: async () => markSavedImpl(),
  })

  const clientRef = { current: makeClient() as never }
  const dirtyRef = { current: true }
  const baselineRef = { current: statTempFile(pdfPath) as FileStatInfo | null }
  const editEpochRef = { current: 1 }
  const queuedEditsRef = { current: 0 }
  const mutationQueueRef = { current: Promise.resolve() }
  const saveSuccessCalls: Array<string | undefined> = []

  function Harness() {
    const api = usePdfSave({
      filePath: pdfPath,
      language: 'en',
      hasSignatures: false,
      clientRef,
      dirtyRef,
      baselineRef,
      editEpochRef,
      queuedEditsRef,
      mutationQueueRef,
      hasUncommittedText: () => false,
      discardFreshAnnotations: () => {},
      blurActiveTextEditor: () => {},
      flushBodyDrafts: () => {},
      preserveViewForReload: () => {},
      requestReload: () => {},
      onSaveSuccess: (savedPath?: string) => {
        saveSuccessCalls.push(savedPath)
      },
      onRegisterSave: (fn) => { registeredSave = fn },
    })
    saveAsDoc = api.saveAsDocument
    return null
  }

  const resetCase = () => {
    clientRef.current = makeClient() as never
    dirtyRef.current = true
    baselineRef.current = statTempFile(pdfPath)
    editEpochRef.current = 1
    queuedEditsRef.current = 0
    mutationQueueRef.current = Promise.resolve()
    saveSuccessCalls.length = 0
    alerts.length = 0
    warnings.length = 0
    failBinaryWrite = null
    onBinaryWrite = null
    markSavedImpl = async () => {
      throw new Error('simulated worker crash during markSaved')
    }
    grantToPath.set('grant-doc', pdfPath)
    desktopApi.files.registerGrant({ path: pdfPath, grantId: 'grant-doc' })
    useEditorStore.setState({ currentFile: pdfPath, isDirty: true })
  }

  try {
    resetCase()
    await act(async () => {
      reactRoot.render(createElement(Harness))
    })
    assert.ok(registeredSave, 'usePdfSave must register saveDocument')
    assert.ok(saveAsDoc, 'usePdfSave must expose saveAsDocument')

    // 1. saveDocument: markSaved rejects with no concurrent edits -> clean fallback succeeds without alert
    await act(async () => {
      await registeredSave!()
    })
    assert.equal(dirtyRef.current, false, 'saveDocument: dirtyRef must be cleared on clean epoch fallback')
    assert.deepEqual(saveSuccessCalls, [undefined], 'saveDocument: onSaveSuccess must fire when markSaved fails after commit')
    assert.deepEqual(alerts, [], 'saveDocument: must not show alertDialog when markSaved fails after disk commit')
    assert.ok(
      warnings.some((args) => String(args[0]).includes('[PdfViewer] Post-save markSaved failed:')),
      'saveDocument: must log warning when markSaved fails',
    )

    // 2. saveDocument: markSaved rejects with concurrent edit arriving during markSaved -> stays dirty
    resetCase()
    markSavedImpl = async () => {
      editEpochRef.current += 1
      throw new Error('simulated worker timeout during markSaved')
    }
    await act(async () => {
      await registeredSave!()
    })
    assert.equal(dirtyRef.current, true, 'saveDocument: dirtyRef must remain true when concurrent edit arrives during markSaved')
    assert.deepEqual(saveSuccessCalls, [], 'saveDocument: onSaveSuccess must be skipped when concurrent edit arrived')
    assert.deepEqual(alerts, [], 'saveDocument: must not show alertDialog when markSaved fails with concurrent edit')

    // 3. saveDocument: markSaved rejects with queued edits still pending -> stays dirty
    resetCase()
    onBinaryWrite = () => {
      queuedEditsRef.current = 1
    }
    await act(async () => {
      await registeredSave!()
    })
    assert.equal(dirtyRef.current, true, 'saveDocument: dirtyRef must remain true when queuedEditsRef > 0')
    assert.deepEqual(saveSuccessCalls, [], 'saveDocument: onSaveSuccess must be skipped when queuedEditsRef > 0')
    assert.deepEqual(alerts, [], 'saveDocument: must not show alertDialog when queuedEditsRef > 0')

    // 4. saveDocument: document switches (!current()) during markSaved before rejection -> no state pollution
    resetCase()
    markSavedImpl = async () => {
      clientRef.current = null as never
      throw new Error('worker disposed on document switch')
    }
    await act(async () => {
      await registeredSave!()
    })
    assert.equal(dirtyRef.current, true, 'saveDocument: must not clear dirtyRef after document switch')
    assert.deepEqual(saveSuccessCalls, [], 'saveDocument: must not fire onSaveSuccess after document switch')
    assert.deepEqual(alerts, [], 'saveDocument: must not alert after document switch')

    // 5. saveAsDocument (same-path overwrite): markSaved rejects with no concurrent edits -> clean fallback succeeds
    resetCase()
    await act(async () => {
      await saveAsDoc!()
    })
    assert.equal(dirtyRef.current, false, 'saveAsDocument: dirtyRef must be cleared on clean epoch fallback')
    assert.deepEqual(saveSuccessCalls, [undefined], 'saveAsDocument: onSaveSuccess must fire when markSaved fails after commit')
    assert.deepEqual(alerts, [], 'saveAsDocument: must not show alertDialog when markSaved fails after disk commit')
    assert.ok(
      warnings.some((args) => String(args[0]).includes('[PdfViewer] Post-save markSaved failed:')),
      'saveAsDocument: must log warning when markSaved fails',
    )

    // 6. saveAsDocument (same-path overwrite): markSaved rejects with concurrent edit -> stays dirty
    resetCase()
    markSavedImpl = async () => {
      editEpochRef.current += 1
      throw new Error('simulated worker crash during saveAs markSaved')
    }
    await act(async () => {
      await saveAsDoc!()
    })
    assert.equal(dirtyRef.current, true, 'saveAsDocument: dirtyRef must remain true when concurrent edit arrives')
    assert.deepEqual(saveSuccessCalls, [], 'saveAsDocument: onSaveSuccess must be skipped when concurrent edit arrives')
    assert.deepEqual(alerts, [], 'saveAsDocument: must not show alertDialog when markSaved fails')

    // 7. saveAsDocument (same-path overwrite): document switches during markSaved before rejection -> no state pollution
    resetCase()
    markSavedImpl = async () => {
      clientRef.current = null as never
      throw new Error('worker disposed during saveAs markSaved')
    }
    await act(async () => {
      await saveAsDoc!()
    })
    assert.equal(dirtyRef.current, true, 'saveAsDocument: must not clear dirtyRef after document switch')
    assert.deepEqual(saveSuccessCalls, [], 'saveAsDocument: must not fire onSaveSuccess after document switch')
    assert.deepEqual(alerts, [], 'saveAsDocument: must not alert after document switch')

    // 8. Pre-commit disk write failure still rejects, alerts, and preserves dirty state
    resetCase()
    failBinaryWrite = new Error('simulated disk full error')
    await assert.rejects(
      async () => {
        await act(async () => {
          await registeredSave!()
        })
      },
      /simulated disk full error/,
    )
    assert.equal(dirtyRef.current, true, 'pre-commit saveFileBuffer failure must keep dirtyRef=true')
    assert.deepEqual(saveSuccessCalls, [], 'pre-commit saveFileBuffer failure must not call onSaveSuccess')
    assert.equal(alerts.length, 1, 'pre-commit saveFileBuffer failure must show alertDialog')

    await act(async () => {
      reactRoot.unmount()
    })
  } finally {
    desktopApi.files.forgetGrant(pdfPath)
    configureTauriBindings(undefined)
    dom.window.alert = originalAlert
    dom.window.confirm = originalConfirm
    console.warn = originalWarn
    for (const [key, desc] of savedGlobals) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

function verifyBatchJournalAtomicityAndRollbackRedoIsolation(pdfBytes: ArrayBuffer): void {
  const doc = new mupdf.PDFDocument(new Uint8Array(pdfBytes))
  const state: OpenDocumentState = {
    documentId: 'test-pdf-batch-journal-isolation',
    document: doc,
    encrypted: false,
    authenticated: true,
    journalEnabled: false,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
  }

  try {
    openResult(state)
    assert.equal(countPageAnnotations(state.document, 0), 0)

    // Batch 1: 2 steps wrapped in beginJournalBatch/endJournalBatch must merge into 1 journal op.
    beginJournalBatch(state)
    withOperation(state, 'Batch 1 step 1', () => {
      upsertTextAnnotation(state, makeTextAnnotation('B1-STEP-1'))
    })
    withOperation(state, 'Batch 1 step 2', () => {
      upsertTextAnnotation(state, makeTextAnnotation('B1-STEP-2'))
    })
    endJournalBatch(state)

    assert.equal(countPageAnnotations(state.document, 0), 2)
    assert.equal(state.document.getJournal().steps.length, 1, '2-step Batch 1 must merge into 1 compound journal op')
    assert.equal(journalState(state).canUndo, true)
    assert.equal(journalState(state).canRedo, false)

    // Single undo() must revert the entire 2-step Batch 1 back to 0 annotations.
    undoJournalOperation(state)
    assert.equal(countPageAnnotations(state.document, 0), 0, '1x undo must revert entire 2-step Batch 1')
    assert.equal(journalState(state).canUndo, false)
    assert.equal(journalState(state).canRedo, true)

    // Redo restores Batch 1 cleanly.
    assert.equal(canRedoJournal(state), true)
    state.document.redo()
    assert.equal(countPageAnnotations(state.document, 0), 2)
    assert.equal(journalState(state).canRedo, false)

    // Batch 2: 1 step mutates, then fails and rolls back with discardRedo + rollbackActiveBatch.
    beginJournalBatch(state)
    withOperation(state, 'Batch 2 partial step', () => {
      upsertTextAnnotation(state, makeTextAnnotation('B2-FAILED-PARTIAL'))
    })
    assert.equal(countPageAnnotations(state.document, 0), 3)

    const rollbackOutcome = undoJournalOperation(state, {
      discardRedo: true,
      rollbackActiveBatch: true,
    })
    endJournalBatch(state)

    assert.equal(rollbackOutcome.batchRolledBack, true)
    assert.equal(countPageAnnotations(state.document, 0), 2, 'Batch 2 rollback must preserve Batch 1 annotations')
    assert.equal(journalState(state).canRedo, false, 'Batch 2 rollback must leave canRedo === false')
    assert.equal(canRedoJournal(state), false, 'canRedoJournal must block replaying failed Batch 2')
    assert.equal(journalState(state).canUndo, true, 'Batch 1 must remain undoable after Batch 2 rollback')

    // Undoing Batch 1 in 1 step still works, and redoing Batch 1 stops before failed Batch 2.
    undoJournalOperation(state)
    assert.equal(countPageAnnotations(state.document, 0), 0)
    assert.equal(canRedoJournal(state), true, 'Batch 1 remains redoable after user undoes Batch 1')
    state.document.redo()
    assert.equal(countPageAnnotations(state.document, 0), 2)
    assert.equal(canRedoJournal(state), false, 'redo ceiling must still block failed Batch 2 after redoing Batch 1')
  } finally {
    for (const font of state.fonts.values()) destroyObject(font)
    destroyObject(state.document)
  }
}

function verifyActiveBatchBoundaryGuardAndIdempotentRollback(pdfBytes: ArrayBuffer): void {
  const doc = new mupdf.PDFDocument(new Uint8Array(pdfBytes))
  const state: OpenDocumentState = {
    documentId: 'test-pdf-active-batch-boundary-guard',
    document: doc,
    encrypted: false,
    authenticated: true,
    journalEnabled: false,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
  }

  try {
    openResult(state)
    assert.equal(countPageAnnotations(state.document, 0), 0)

    // Pre-batch user edit at journal position 1.
    withOperation(state, 'Pre-batch user annotation', () => {
      upsertTextAnnotation(state, makeTextAnnotation('USER-PRE-BATCH'))
    })
    assert.equal(countPageAnnotations(state.document, 0), 1)
    assert.equal(state.document.getJournal().position, 1)
    assert.equal(journalState(state).canUndo, true)

    // 1. Empty-batch guard: rollbackActiveBatch on an empty active batch must not cross journalBatchStartPosition.
    beginJournalBatch(state)
    const emptyRollback = undoJournalOperation(state, {
      discardRedo: true,
      rollbackActiveBatch: true,
    })
    endJournalBatch(state)

    assert.equal(emptyRollback.batchRolledBack, true, 'empty active batch rollback must return batchRolledBack === true')
    assert.equal(state.document.getJournal().position, 1, 'empty active batch rollback must preserve journal position 1')
    assert.equal(countPageAnnotations(state.document, 0), 1, 'empty active batch rollback must preserve pre-batch user annotation')
    assert.equal(journalState(state).canUndo, true, 'pre-batch user edit must remain undoable after empty-batch rollback')

    // 2. Double-rollback idempotency: rolling back an active batch twice must undo only the batch and keep pre-batch edit intact.
    beginJournalBatch(state)
    withOperation(state, 'In-batch annotation', () => {
      upsertTextAnnotation(state, makeTextAnnotation('AGENT-IN-BATCH'))
    })
    assert.equal(countPageAnnotations(state.document, 0), 2)

    const firstRollback = undoJournalOperation(state, {
      discardRedo: true,
      rollbackActiveBatch: true,
    })
    const secondRollback = undoJournalOperation(state, {
      discardRedo: true,
      rollbackActiveBatch: true,
    })
    endJournalBatch(state)

    assert.equal(firstRollback.batchRolledBack, true, 'first active batch rollback must return batchRolledBack === true')
    assert.equal(secondRollback.batchRolledBack, true, 'second active batch rollback must be idempotent and return batchRolledBack === true')
    assert.equal(state.document.getJournal().position, 1, 'double active batch rollback must stop at journalBatchStartPosition')
    assert.equal(countPageAnnotations(state.document, 0), 1, 'in-batch annotation must be undone while pre-batch annotation remains')
    assert.equal(canRedoJournal(state), false, 'failed batch must not remain redoable after double rollback')
    assert.equal(journalState(state).canUndo, true, 'pre-batch user edit must remain undoable after double rollback')
  } finally {
    for (const font of state.fonts.values()) {
      destroyObject(font)
    }
    destroyObject(state.document)
  }
}

async function main(): Promise<void> {
  await initializeMuPdf()

  const unencryptedBytes = createSamplePdf()
  verifySaveUndoRedo('unencrypted', unencryptedBytes)
  verifyBatchJournalAtomicityAndRollbackRedoIsolation(unencryptedBytes)
  verifyActiveBatchBoundaryGuardAndIdempotentRollback(unencryptedBytes)

  const userPassword = `user-${crypto.randomUUID()}`
  const ownerPassword = `owner-${crypto.randomUUID()}`
  const encryptedBytes = createSamplePdf(
    `encrypt=aes-256,user-password=${userPassword},owner-password=${ownerPassword}`,
  )
  verifySaveUndoRedo('aes-256-encrypted', encryptedBytes, userPassword)

  const ownerOnlyBytes = createSamplePdf(
    `encrypt=aes-256,owner-password=${ownerPassword}`,
  )
  verifySaveUndoRedo('aes-256-owner-only', ownerOnlyBytes, undefined, { ownerPasswordOnly: true })

  verifyEncryptedFontSubsetting(userPassword, ownerPassword)
  verifySubsetAndAuthFallbacks(userPassword, ownerPassword)
  verifyRawBufferDestroyedBeforeFinalBuffer(userPassword, ownerPassword)
  verifyErrorGuardsAndNoLiveMutation()
  verifyStagedBufferCleanupAndEphemeralSplit(unencryptedBytes, encryptedBytes, userPassword)
  await verifyPostSaveMarkSavedFailureFallback()

  console.log('test-pdf-save-undo: all unencrypted, AES-256 encrypted, font subsetting, staged/ephemeral, fallback, guard, and markSaved isolation checks passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
