import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { getShrinkStoreCalls, initializeMuPdf, mupdf, PdfWorkerError, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { mutationResult, openResult } from '../src/lightweight-office/pdf/mupdf-annotations'
import { optimizeSavedPdfBuffer, saveDocument } from '../src/lightweight-office/pdf/mupdf-content'
import { upsertTextAnnotation, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import type { PdfTextAnnotationRecord } from '../src/lightweight-office/pdf/mupdf-protocol'
import { destroyObject, withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'
import { MAX_SAVE_BYTES } from '../src/lightweight-office/pdf/worker/wae-limits'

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

function verifySaveUndoRedo(label: string, pdfBytes: ArrayBuffer, password?: string): void {
  const doc = new mupdf.PDFDocument(new Uint8Array(pdfBytes))
  const state: OpenDocumentState = {
    documentId: `test-${label}`,
    document: doc,
    encrypted: Boolean(password),
    authenticated: !password,
    journalEnabled: false,
    fonts: new Map(),
    fontDescriptors: new Map(),
  }

  try {
    if (password) {
      assert.equal(doc.needsPassword(), true, `${label}: expected encrypted PDF to require password`)
      assert.ok(doc.authenticatePassword(password) > 0, `${label}: failed to authenticate encrypted PDF`)
      state.authenticated = true
    }

    const opened = openResult(state)
    assert.equal(opened.canAnnotate, true, `${label}: expected document to be annotatable`)
    assert.equal(opened.encrypted, Boolean(password), `${label}: encrypted flag mismatch`)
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
        assert.ok(reopened.authenticatePassword(password) > 0, `${label}: saved encrypted PDF must unlock with password`)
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
    fonts: new Map(),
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
    fonts: new Map(),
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

  // 3. Encrypted saves ignore ephemeralThresholdBytes and stay on direct encrypt=keep path.
  const encDoc = new mupdf.PDFDocument(new Uint8Array(encryptedBytes))
  const encState: OpenDocumentState = {
    documentId: 'test-encrypted-no-ephemeral',
    document: encDoc,
    encrypted: true,
    authenticated: false,
    journalEnabled: false,
    fonts: new Map(),
    fontDescriptors: new Map(),
  }
  try {
    assert.ok(encDoc.authenticatePassword(password) > 0)
    encState.authenticated = true
    openResult(encState)
    const encSaved = saveDocument(encState, { ephemeralThresholdBytes: 0 })
    assert.equal(encSaved.needsOptimization, undefined, 'encrypted save must never defer to ephemeral worker')
    assert.equal(new TextDecoder().decode(encSaved.data.slice(0, 5)), '%PDF-')
  } finally {
    for (const font of encState.fonts.values()) destroyObject(font)
    destroyObject(encState.document)
  }
}

async function main(): Promise<void> {
  await initializeMuPdf()

  const unencryptedBytes = createSamplePdf()
  verifySaveUndoRedo('unencrypted', unencryptedBytes)

  const userPassword = `user-${crypto.randomUUID()}`
  const ownerPassword = `owner-${crypto.randomUUID()}`
  const encryptedBytes = createSamplePdf(
    `encrypt=aes-256,user-password=${userPassword},owner-password=${ownerPassword}`,
  )
  verifySaveUndoRedo('aes-256-encrypted', encryptedBytes, userPassword)

  verifyErrorGuardsAndNoLiveMutation()
  verifyStagedBufferCleanupAndEphemeralSplit(unencryptedBytes, encryptedBytes, userPassword)

  console.log('test-pdf-save-undo: all unencrypted, AES-256 encrypted, staged/ephemeral, and guard checks passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
