import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  initializeMuPdf,
  mupdf,
  PdfWorkerError,
  type OpenDocumentState,
} from '../src/lightweight-office/pdf/mupdf-engine'
import { listAnnotations, mutationResult, openResult } from '../src/lightweight-office/pdf/mupdf-annotations'
import { extractPages, extractPagesFromBuffer, saveDocument } from '../src/lightweight-office/pdf/mupdf-content'
import {
  createImageAnnotation,
  deleteAnnotation,
  mergePdf,
  replaceBodyText,
  upsertTextAnnotation,
  withOperation,
} from '../src/lightweight-office/pdf/mupdf-edits'
import type {
  PdfImageAnnotationRecord,
  PdfNormalizedRect,
  PdfTextAnnotationRecord,
} from '../src/lightweight-office/pdf/mupdf-protocol'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'
import { destroyObject, withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'
import { MAX_SAVE_BYTES, parseWaePayload, WAE_NAME_PATTERN } from '../src/lightweight-office/pdf/worker/wae-limits'

function createMultiPagePdf(pageLabels: string[], saveOptions = ''): ArrayBuffer {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    for (const label of pageLabels) {
      const page = own(
        doc.addPage(
          [0, 0, 300, 400],
          0,
          { Font: { F1: font } },
          `BT /F1 14 Tf 36 340 Td (${label}) Tj ET`,
        ),
      )
      doc.insertPage(-1, page)
    }
    const buf = own(doc.saveToBuffer(saveOptions))
    return Uint8Array.from(buf.asUint8Array()).buffer
  })
}

function buildTestPng(): ArrayBuffer {
  return withPdfHandles((own) => {
    const pm = own(new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 24, 24], true))
    const px = pm.getPixels()
    for (let i = 0; i < px.length; i += 4) {
      px[i] = 220
      px[i + 1] = 40
      px[i + 2] = 60
      px[i + 3] = 255
    }
    return Uint8Array.from(pm.asPNG()).buffer
  })
}

function makeTextRecord(
  pageIndex: number,
  text: string,
  rect: PdfNormalizedRect = { x: 0.1, y: 0.25, width: 0.65, height: 0.12 },
  id: string = crypto.randomUUID(),
): PdfTextAnnotationRecord {
  return {
    id,
    type: 'text',
    pageIndex,
    rect,
    text,
    font: {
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

function makeImageRecord(
  pageIndex: number,
  rect: PdfNormalizedRect = { x: 0.1, y: 0.55, width: 0.25, height: 0.18 },
  id: string = crypto.randomUUID(),
): PdfImageAnnotationRecord {
  return {
    id,
    type: 'image',
    pageIndex,
    rect,
    mimeType: 'image/png',
  }
}

function openState(
  pdfBytes: ArrayBuffer,
  label: string,
  options?: { userPwd?: string; ownerPasswordOnly?: boolean },
): OpenDocumentState {
  const doc = new mupdf.PDFDocument(new Uint8Array(pdfBytes))
  const needsPwd = doc.needsPassword()
  const encMeta = needsPwd ? undefined : doc.getMetaData(mupdf.Document.META_ENCRYPTION)?.trim().toLowerCase()
  const encrypted = needsPwd || Boolean(encMeta && encMeta !== 'none') || Boolean(options?.ownerPasswordOnly)
  const state: OpenDocumentState = {
    documentId: `test-${label}`,
    document: doc,
    encrypted,
    authenticated: !needsPwd,
    journalEnabled: false,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
    annotationsByPage: new Map(),
    annotationPageById: new Map(),
  }
  if (options?.userPwd) {
    assert.equal(needsPwd, true, `${label}: expected needsPassword()=true`)
    assert.ok(doc.authenticatePassword(options.userPwd) > 0, `${label}: authentication failed`)
    state.authenticated = true
    const pwd = options.userPwd
    state.password = pwd
  }
  openResult(state)
  return state
}

function destroyState(state: OpenDocumentState): void {
  state.fonts.clear()
  state.fontDescriptors.clear()
  state.annotationsByPage?.clear()
  state.annotationPageById?.clear()
  destroyObject(state.document)
}

function addStandardAnnotation(
  doc: InstanceType<typeof mupdf.PDFDocument>,
  pageIndex: number,
  contents: string,
): void {
  const page = doc.loadPage(pageIndex)
  try {
    const annot = page.createAnnotation('Text')
    try {
      annot.setRect([200, 300, 224, 324])
      annot.setContents(contents)
      annot.update()
    } finally {
      destroyObject(annot)
    }
  } finally {
    destroyObject(page)
  }
}

function inspectPageAnnotations(
  doc: InstanceType<typeof mupdf.PDFDocument>,
  pageIndex: number,
): {
  rawCount: number
  annotCount: number
  validParentRefs: boolean
  hasAppearanceStreams: number
  waeIds: string[]
  contents: string[]
  nonBlankRenders: number
} {
  let rawCount = 0
  let annotCount = 0
  let validParentRefs = true
  let hasAppearanceStreams = 0
  const waeIds: string[] = []
  const contents: string[] = []
  let nonBlankRenders = 0

  withPdfHandles((own) => {
    const pageObj = own(doc.findPage(pageIndex))
    const pageIndirect = pageObj.asIndirect()
    const annots = own(pageObj.get('Annots'))
    if (annots.isArray()) {
      rawCount = annots.length
      for (let i = 0; i < annots.length; i += 1) {
        const annotObj = own(annots.get(i))
        assert.equal(annotObj.isIndirect(), true, `page ${pageIndex} annot ${i} must be an indirect object`)
        const pRef = own(annotObj.get('P'))
        if (!pRef.isIndirect() || pRef.asIndirect() !== pageIndirect) {
          validParentRefs = false
        }
        const apObj = own(annotObj.get('AP'))
        if (apObj.isDictionary()) {
          const normalAp = own(apObj.get('N'))
          if (normalAp.isStream()) {
            hasAppearanceStreams += 1
          }
        }
        const nmObj = own(annotObj.get('NM'))
        if (nmObj.isString()) {
          const match = WAE_NAME_PATTERN.exec(nmObj.asString())
          if (match?.[1]) {
            waeIds.push(match[1])
            const waeDict = own(annotObj.get('WAE'))
            assert.equal(waeDict.isDictionary(), true, 'WAE annotation must have /WAE dict')
            const payloadObj = own(waeDict.get('Payload'))
            assert.equal(payloadObj.isString(), true, 'WAE annotation must have /WAE /Payload string')
            const payload = parseWaePayload(payloadObj.asString())
            assert.ok(payload, 'WAE Payload must parse cleanly')
            assert.equal(
              payload.id,
              match[1],
              `WAE /NM (${match[1]}) must stay in sync with /WAE Payload.id (${String(payload.id)})`,
            )
          }
        }
      }
    }
  })

  const page = doc.loadPage(pageIndex)
  try {
    const annots = page.getAnnotations()
    annotCount = annots.length
    try {
      for (const annot of annots) {
        contents.push(annot.getContents())
        const pm = annot.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, true)
        try {
          const px = pm.getPixels()
          let hasOpaquePixel = false
          for (let i = 3; i < px.length; i += 4) {
            if (px[i]! > 0) {
              hasOpaquePixel = true
              break
            }
          }
          if (hasOpaquePixel) nonBlankRenders += 1
        } finally {
          destroyObject(pm)
        }
      }
    } finally {
      annots.forEach(destroyObject)
    }
  } finally {
    destroyObject(page)
  }

  return { rawCount, annotCount, validParentRefs, hasAppearanceStreams, waeIds, contents, nonBlankRenders }
}

function pageHasDarkPixelsInRect(
  doc: InstanceType<typeof mupdf.PDFDocument>,
  pageIndex: number,
  rect: PdfNormalizedRect,
): boolean {
  const page = doc.loadPage(pageIndex)
  try {
    const pm = page.toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB, false, true)
    try {
      const w = pm.getWidth()
      const h = pm.getHeight()
      const px = pm.getPixels()
      const x0 = Math.max(0, Math.floor(rect.x * w))
      const y0 = Math.max(0, Math.floor(rect.y * h))
      const x1 = Math.min(w, Math.ceil((rect.x + rect.width) * w))
      const y1 = Math.min(h, Math.ceil((rect.y + rect.height) * h))
      let darkPixels = 0
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          const idx = (y * w + x) * 3
          if (px[idx]! < 200 || px[idx + 1]! < 200 || px[idx + 2]! < 200) {
            darkPixels += 1
          }
        }
      }
      return darkPixels > 10
    } finally {
      destroyObject(pm)
    }
  } finally {
    destroyObject(page)
  }
}

function buildRichAnnotatedSourcePdf(): {
  pdfBytes: ArrayBuffer
  freeTextId: string
  stampId: string
  bodyReplaceId: string
  bodyReplaceRect: PdfNormalizedRect
} {
  const baseBytes = createMultiPagePdf(['Original Body Text', 'Second Source Page'])
  const state = openState(baseBytes, 'rich-source')
  const freeTextId = crypto.randomUUID()
  const stampId = crypto.randomUUID()
  const bodyReplaceId = crypto.randomUUID()
  const bodyReplaceRect: PdfNormalizedRect = { x: 0.08, y: 0.08, width: 0.72, height: 0.12 }
  try {
    withOperation(state, 'Create WAE FreeText', () => {
      upsertTextAnnotation(state, makeTextRecord(0, 'WAE FreeText Note', undefined, freeTextId))
    })
    withOperation(state, 'Create WAE Stamp', () => {
      createImageAnnotation(state, makeImageRecord(0, undefined, stampId), buildTestPng())
    })
    withOperation(state, 'Replace body text with CJK', () => {
      replaceBodyText(
        state,
        0,
        bodyReplaceRect,
        makeTextRecord(0, '中文正文替换内容', bodyReplaceRect, bodyReplaceId),
      )
    })
    withOperation(state, 'Add standard PDF annotation', () => {
      addStandardAnnotation(state.document, 0, 'Standard Sticky Note')
    })
    const saved = saveDocument(state)
    return { pdfBytes: saved.data, freeTextId, stampId, bodyReplaceId, bodyReplaceRect }
  } finally {
    destroyState(state)
  }
}

function testMergeFidelityAndUndoRedo(): void {
  const source = buildRichAnnotatedSourcePdf()
  const destBase = createMultiPagePdf(['Destination Page 1'])
  const destState = openState(destBase, 'merge-dest')
  try {
    const destNoteId = crypto.randomUUID()
    withOperation(destState, 'Add destination note', () => {
      upsertTextAnnotation(destState, makeTextRecord(0, 'Dest Existing Note', undefined, destNoteId))
    })
    assert.equal(destState.document.countPages(), 1)
    assert.equal(listAnnotations(destState).length, 1)

    withOperation(destState, 'Merge annotated PDF', () => {
      mergePdf(destState, source.pdfBytes, 1)
    })
    const mergedResult = mutationResult(destState, { includePages: true, fullRebuild: true })
    assert.equal(destState.document.countPages(), 3, 'merge should add 2 source pages')
    assert.equal(mergedResult.pages?.length, 3, 'mutationResult should report 3 pages')
    const waeOnly = mergedResult.annotations.filter((a) => a.origin !== 'external')
    assert.equal(waeOnly.length, 4, 'expected 1 dest + 3 source WAE annotations')
    assert.equal(mergedResult.annotations.length, 5, 'expected 4 WAE + 1 standard external annotation')

    const page1Info = inspectPageAnnotations(destState.document, 1)
    assert.equal(page1Info.annotCount, 4, 'merged page must retain all 4 annotations (3 WAE + 1 standard Text)')
    assert.ok(page1Info.rawCount >= 4, 'merged page raw /Annots must include all grafted annotations and popups')
    assert.equal(page1Info.validParentRefs, true, 'all grafted annotations must point /P to merged page')
    assert.ok(page1Info.hasAppearanceStreams >= 3, 'WAE annotations must retain /AP /N appearance streams')
    assert.ok(page1Info.nonBlankRenders >= 3, 'grafted annotations must render non-empty pixmaps')
    assert.ok(page1Info.contents.includes('WAE FreeText Note'), 'WAE FreeText contents preserved')
    assert.ok(page1Info.contents.includes('中文正文替换内容'), 'CJK body-text replacement contents preserved')
    assert.ok(page1Info.contents.includes('Standard Sticky Note'), 'standard PDF annotation preserved')
    assert.equal(
      pageHasDarkPixelsInRect(destState.document, 1, source.bodyReplaceRect),
      true,
      'merged page must render body-text replacement without white hole',
    )

    // Undo in a single journal step must revert merged pages and annotations cleanly.
    assert.equal(destState.document.canUndo(), true, 'mergePdf must be undoable')
    destState.document.undo()
    const afterUndo = mutationResult(destState, { includePages: true, fullRebuild: true })
    assert.equal(destState.document.countPages(), 1, 'undo must restore original page count')
    assert.equal(afterUndo.annotations.length, 1, 'undo must remove merged WAE annotations')
    assert.equal(afterUndo.annotations[0]!.id, destNoteId, 'undo must preserve original destination note')

    // Redo must restore merged pages and all 4 annotations.
    assert.equal(destState.document.canRedo(), true, 'mergePdf must be redoable')
    destState.document.redo()
    const afterRedo = mutationResult(destState, { includePages: true, fullRebuild: true })
    assert.equal(destState.document.countPages(), 3, 'redo must restore merged pages')
    assert.equal(afterRedo.annotations.filter((a) => a.origin !== 'external').length, 4, 'redo must restore all WAE annotations')
    assert.equal(afterRedo.annotations.length, 5, 'redo must restore 4 WAE + 1 standard external annotation')
    const redoPage1 = inspectPageAnnotations(destState.document, 1)
    assert.equal(redoPage1.annotCount, 4, 'redo must restore all 4 annotations on merged page')
    assert.equal(redoPage1.validParentRefs, true, 'redo must keep valid /P references')

    // Merging a user-password-locked PDF must remain rejected with password-required.
    const lockUser = `u-${crypto.randomUUID().slice(0, 8)}`
    const lockOwner = `o-${crypto.randomUUID().slice(0, 8)}`
    const lockedBytes = createMultiPagePdf(
      ['Locked Page'],
      `encrypt=aes-256,user-password=${lockUser},owner-password=${lockOwner}`,
    )
    assert.throws(
      () => mergePdf(destState, lockedBytes),
      (err: unknown) => err instanceof PdfWorkerError && err.code === 'password-required',
      'user-password-locked PDF must still throw password-required on mergePdf',
    )
  } finally {
    destroyState(destState)
  }
}

function testSelfMergeUuidDeduplication(): void {
  const source = buildRichAnnotatedSourcePdf()
  const state = openState(source.pdfBytes, 'self-merge')
  try {
    const beforeAnnotations = listAnnotations(state).filter((a) => a.origin !== 'external')
    assert.equal(beforeAnnotations.length, 3, 'initial doc should have 3 WAE annotations')
    const beforeIds = new Set(beforeAnnotations.map((a) => a.id))

    withOperation(state, 'Self-merge document', () => {
      mergePdf(state, source.pdfBytes)
    })
    const merged = mutationResult(state, { includePages: true, fullRebuild: true })
    assert.equal(state.document.countPages(), 4, 'self-merge should double pages from 2 to 4')
    const mergedWae = merged.annotations.filter((a) => a.origin !== 'external')
    assert.equal(mergedWae.length, 6, 'self-merge should yield 6 WAE annotations')

    const allIds = mergedWae.map((a) => a.id)
    assert.equal(new Set(allIds).size, 6, 'every WAE annotation after self-merge must have a unique ID')

    // Page 0 keeps original IDs; page 2 has regenerated IDs synced in /NM and /WAE Payload.id.
    const page0Info = inspectPageAnnotations(state.document, 0)
    const page2Info = inspectPageAnnotations(state.document, 2)
    assert.equal(page0Info.waeIds.length, 3)
    assert.equal(page2Info.waeIds.length, 3)
    for (const regeneratedId of page2Info.waeIds) {
      assert.equal(
        beforeIds.has(regeneratedId),
        false,
        `self-merged annotation ID ${regeneratedId} must not collide with original IDs`,
      )
    }

    // Editing and deleting a regenerated annotation must not affect its original twin.
    const clonedFreeText = merged.annotations.find(
      (a): a is PdfTextAnnotationRecord => a.type === 'text' && a.pageIndex === 2 && a.text === 'WAE FreeText Note',
    )
    const originalFreeText = merged.annotations.find(
      (a): a is PdfTextAnnotationRecord => a.type === 'text' && a.pageIndex === 0 && a.text === 'WAE FreeText Note',
    )
    assert.ok(clonedFreeText && originalFreeText, 'both original and cloned FreeText must be present')
    assert.notEqual(clonedFreeText.id, originalFreeText.id)

    withOperation(state, 'Edit cloned annotation', () => {
      upsertTextAnnotation(state, { ...clonedFreeText, text: 'Edited Cloned Note' })
    })
    const afterEdit = listAnnotations(state)
    const editedClone = afterEdit.find((a) => a.id === clonedFreeText.id)
    const untouchedOriginal = afterEdit.find((a) => a.id === originalFreeText.id)
    assert.equal(editedClone?.type === 'text' ? editedClone.text : '', 'Edited Cloned Note')
    assert.equal(untouchedOriginal?.type === 'text' ? untouchedOriginal.text : '', 'WAE FreeText Note')

    withOperation(state, 'Delete cloned annotation', () => {
      deleteAnnotation(state, clonedFreeText.id)
    })
    const afterDelete = listAnnotations(state).filter((a) => a.origin !== 'external')
    assert.equal(afterDelete.length, 5, 'deleting cloned annotation must leave 5 WAE annotations')
    assert.ok(afterDelete.some((a) => a.id === originalFreeText.id), 'original twin must remain intact')
  } finally {
    destroyState(state)
  }
}

function testUnencryptedExtractPagesFidelity(): void {
  const source = buildRichAnnotatedSourcePdf()
  const state = openState(source.pdfBytes, 'extract-unencrypted')
  try {
    const journalBefore = state.document.getJournal()
    const exported = extractPages(state, [0])
    const journalAfter = state.document.getJournal()
    assert.deepEqual(journalAfter, journalBefore, 'extractPages must not mutate live document journal')
    assert.ok(exported.data.byteLength > 1024, 'exported annotated PDF must not collapse to an empty shell')

    withPdfHandles((own) => {
      const reopened = own(new mupdf.PDFDocument(new Uint8Array(exported.data)))
      assert.equal(reopened.needsPassword(), false, 'unencrypted export must not require password')
      assert.equal(reopened.countPages(), 1, 'exported PDF should have 1 page')
      const page0Info = inspectPageAnnotations(reopened, 0)
      assert.equal(page0Info.annotCount, 4, 'extracted page must retain all 4 annotations')
      assert.ok(page0Info.rawCount >= 4, 'extracted page raw /Annots must include all annotations and popups')
      assert.equal(page0Info.validParentRefs, true, 'extracted annotations must have valid /P refs')
      assert.ok(page0Info.hasAppearanceStreams >= 3, 'extracted WAE annotations must retain /AP /N streams')
      assert.ok(page0Info.nonBlankRenders >= 3, 'extracted annotations must render visibly')
      assert.ok(page0Info.contents.includes('WAE FreeText Note'))
      assert.ok(page0Info.contents.includes('中文正文替换内容'))
      assert.ok(page0Info.contents.includes('Standard Sticky Note'))
      assert.equal(
        pageHasDarkPixelsInRect(reopened, 0, source.bodyReplaceRect),
        true,
        'extracted page must render CJK body-text replacement without a blank white hole',
      )
    })
  } finally {
    destroyState(state)
  }
}

function testEncryptedExtractPagesFidelity(): void {
  const userPwd = 'test-password'
  const ownerPwd = 'placeholder-password'

  // 1. AES-256 user-password PDF
  {
    const encryptedBytes = createMultiPagePdf(
      ['Secret Page 0', 'Secret Page 1', 'Secret Page 2'],
      `encrypt=aes-256,user-password=${userPwd},owner-password=${ownerPwd},permissions=52`,
    )
    const state = openState(encryptedBytes, 'extract-aes256-user', { userPwd })
    try {
      withOperation(state, 'Annotate encrypted pages', () => {
        upsertTextAnnotation(state, makeTextRecord(0, 'Encrypted Note P0'))
        upsertTextAnnotation(state, makeTextRecord(2, 'Encrypted Note P2'))
        addStandardAnnotation(state.document, 2, 'Encrypted Standard Note P2')
      })
      const journalBefore = state.document.getJournal()
      const exported = extractPages(state, [2, 0])
      assert.deepEqual(state.document.getJournal(), journalBefore, 'encrypted extractPages must not mutate live journal')

      withPdfHandles((own) => {
        const reopened = own(new mupdf.PDFDocument(new Uint8Array(exported.data)))
        assert.equal(reopened.needsPassword(), true, 'AES-256 export must still require user password')
        assert.ok(reopened.authenticatePassword('wrong-password-check') <= 0, 'wrong password must fail')
        assert.ok(reopened.authenticatePassword(userPwd) > 0, 'correct user password must unlock export')
        const enc = reopened.getMetaData(mupdf.Document.META_ENCRYPTION)?.trim().toLowerCase()
        assert.ok(enc && enc.includes('aes'), `expected AES encryption metadata, got: ${enc}`)
        assert.equal(reopened.hasPermission(mupdf.Document.PERMISSION_PRINT), true, 'print permission preserved')
        assert.equal(reopened.hasPermission(mupdf.Document.PERMISSION_COPY), true, 'copy permission preserved')
        assert.equal(reopened.hasPermission(mupdf.Document.PERMISSION_ANNOTATE), true, 'annotate permission preserved')
        assert.equal(reopened.countPages(), 2, 'expected 2 extracted pages')

        const p0Text = own(own(reopened.loadPage(0)).toStructuredText('')).asText()
        const p1Text = own(own(reopened.loadPage(1)).toStructuredText('')).asText()
        assert.ok(p0Text.includes('Secret Page 2'), `expected page 2 first in order, got: ${p0Text}`)
        assert.ok(p1Text.includes('Secret Page 0'), `expected page 0 second in order, got: ${p1Text}`)

        const p0Annots = inspectPageAnnotations(reopened, 0)
        const p1Annots = inspectPageAnnotations(reopened, 1)
        assert.equal(p0Annots.annotCount, 2, 'first extracted page (orig page 2) must keep both annotations')
        assert.ok(p0Annots.contents.includes('Encrypted Note P2'))
        assert.ok(p0Annots.contents.includes('Encrypted Standard Note P2'))
        assert.equal(p1Annots.annotCount, 1, 'second extracted page (orig page 0) must keep its annotation')
        assert.ok(p1Annots.contents.includes('Encrypted Note P0'))
      })
    } finally {
      destroyState(state)
    }
  }

  // 2. Owner-password-only PDF
  {
    const ownerOnlyBytes = createMultiPagePdf(
      ['Owner Page 0', 'Owner Page 1', 'Owner Page 2'],
      `encrypt=aes-256,owner-password=${ownerPwd},permissions=52`,
    )
    const state = openState(ownerOnlyBytes, 'extract-owner-only', { ownerPasswordOnly: true })
    try {
      assert.equal(state.encrypted, true, 'owner-password-only PDF must set state.encrypted=true')
      withOperation(state, 'Annotate owner-only PDF', () => {
        upsertTextAnnotation(state, makeTextRecord(1, 'Owner-Only Note P1'))
      })
      const exported = extractPages(state, [1, 0])

      withPdfHandles((own) => {
        const reopened = own(new mupdf.PDFDocument(new Uint8Array(exported.data)))
        assert.equal(reopened.needsPassword(), false, 'owner-password-only export opens without user password')
        const enc = reopened.getMetaData(mupdf.Document.META_ENCRYPTION)?.trim().toLowerCase()
        assert.ok(enc && enc !== 'none', `owner-password-only export must preserve encryption, got: ${enc}`)
        assert.equal(reopened.hasPermission(mupdf.Document.PERMISSION_PRINT), true, 'print permission preserved')
        assert.equal(reopened.hasPermission(mupdf.Document.PERMISSION_COPY), true, 'copy permission preserved')
        assert.equal(reopened.hasPermission(mupdf.Document.PERMISSION_ANNOTATE), true, 'annotate permission preserved')
        assert.equal(reopened.countPages(), 2, 'expected 2 extracted pages')

        const p0Text = own(own(reopened.loadPage(0)).toStructuredText('')).asText()
        const p1Text = own(own(reopened.loadPage(1)).toStructuredText('')).asText()
        assert.ok(p0Text.includes('Owner Page 1'), `expected page 1 first, got: ${p0Text}`)
        assert.ok(p1Text.includes('Owner Page 0'), `expected page 0 second, got: ${p1Text}`)

        const p0Annots = inspectPageAnnotations(reopened, 0)
        assert.equal(p0Annots.rawCount, 1, 'extracted owner-only page must keep annotation')
        assert.ok(p0Annots.contents.includes('Owner-Only Note P1'))
      })
    } finally {
      destroyState(state)
    }
  }

  // 3. MAX_SAVE_BYTES guard on encrypted extractPages
  {
    const mockState: OpenDocumentState = {
      documentId: 'mock-oversize',
      encrypted: true,
      authenticated: true,
      journalEnabled: true,
      savedJournalPosition: 0,
      fonts: new PdfFontLruCache(),
      fontDescriptors: new Map(),
      document: {
        countPages: () => 1,
        hasPermission: () => true,
        saveToBuffer: () => ({
          length: 0,
          asUint8Array: () => new Uint8Array(0),
          destroy: () => undefined,
        }),
      } as unknown as InstanceType<typeof mupdf.PDFDocument>,
    }
    assert.throws(
      () => extractPages(mockState, [0]),
      (err: unknown) => err instanceof PdfWorkerError && err.code === 'save-failed',
      'empty raw buffer on encrypted extractPages must throw save-failed',
    )
    assert.ok(MAX_SAVE_BYTES === 100 * 1024 * 1024, 'MAX_SAVE_BYTES must remain 100 MiB')
  }

  // 4. Copy permission denied (permissions=0) must fail closed with copy-not-permitted (#550)
  {
    const noCopyBytes = createMultiPagePdf(
      ['Protected Copy Denied 0', 'Protected Copy Denied 1'],
      `encrypt=aes-256,user-password=${userPwd},owner-password=${ownerPwd},permissions=36`,
    )
    const state = openState(noCopyBytes, 'extract-copy-denied', { userPwd })
    try {
      assert.equal(state.document.hasPermission('copy'), false)
      assert.throws(
        () => extractPages(state, [0]),
        (err: unknown) => err instanceof PdfWorkerError && err.code === 'copy-not-permitted',
        'extractPages must throw copy-not-permitted when PDF denies copy permission',
      )
    } finally {
      destroyState(state)
    }
  }
}

function testEphemeralExtractPagesFidelity(): void {
  // 1. Unencrypted PDF with unsaved edits: deferred snapshot + extractPagesFromBuffer matches in-worker fidelity.
  {
    const source = buildRichAnnotatedSourcePdf()
    const state = openState(source.pdfBytes, 'extract-ephemeral-unencrypted')
    state.documentByteLength = source.pdfBytes.byteLength
    try {
      // Below threshold stays in-worker.
      const inlineExport = extractPages(state, [0], { ephemeralThresholdBytes: source.pdfBytes.byteLength + 1024 })
      assert.equal(inlineExport.needsEphemeralExtract, undefined, 'below-threshold extractPages must stay in-worker')

      // Above threshold defers snapshot without mutating live journal.
      const journalBefore = state.document.getJournal()
      const deferred = extractPages(state, [0], { ephemeralThresholdBytes: source.pdfBytes.byteLength })
      assert.equal(deferred.needsEphemeralExtract, true, 'at/above-threshold extractPages must defer to ephemeral worker')
      assert.equal(deferred.encrypted, undefined)
      assert.deepEqual(state.document.getJournal(), journalBefore, 'deferred extractPages must not mutate live journal')

      const exported = extractPagesFromBuffer(deferred.data, [0])
      withPdfHandles((own) => {
        const reopened = own(new mupdf.PDFDocument(new Uint8Array(exported.data)))
        assert.equal(reopened.needsPassword(), false)
        assert.equal(reopened.countPages(), 1)
        const page0Info = inspectPageAnnotations(reopened, 0)
        assert.equal(page0Info.annotCount, 4, 'ephemeral extracted page must retain all 4 annotations')
        assert.ok(page0Info.contents.includes('WAE FreeText Note'))
        assert.ok(page0Info.contents.includes('中文正文替换内容'))
        assert.ok(page0Info.contents.includes('Standard Sticky Note'))
        assert.equal(
          pageHasDarkPixelsInRect(reopened, 0, source.bodyReplaceRect),
          true,
          'ephemeral extracted page must render CJK body-text replacement',
        )
      })
    } finally {
      destroyState(state)
    }
  }

  // 2. Encrypted AES-256 user-password PDF with unsaved edits: fail-closed on wrong password, preserves encryption on right password.
  {
    const userPwd = crypto.randomUUID()
    const ownerPwd = crypto.randomUUID()
    const encryptedBytes = createMultiPagePdf(
      ['Eph Secret 0', 'Eph Secret 1', 'Eph Secret 2'],
      `encrypt=aes-256,user-password=${userPwd},owner-password=${ownerPwd},permissions=52`,
    )
    const state = openState(encryptedBytes, 'extract-ephemeral-aes256', { userPwd })
    state.documentByteLength = encryptedBytes.byteLength
    try {
      withOperation(state, 'Annotate encrypted pages for ephemeral extract', () => {
        upsertTextAnnotation(state, makeTextRecord(2, 'Ephemeral Encrypted Note P2'))
      })
      const deferred = extractPages(state, [2, 0], { ephemeralThresholdBytes: 0 })
      assert.equal(deferred.needsEphemeralExtract, true)
      assert.equal(deferred.encrypted, true)

      assert.throws(
        () => extractPagesFromBuffer(deferred.data, [2, 0], { encrypted: true, password: crypto.randomUUID() }),
        (err: unknown) => err instanceof PdfWorkerError && err.code === 'password-required',
        'wrong password on ephemeral encrypted extract must fail closed',
      )

      const exported = extractPagesFromBuffer(deferred.data, [2, 0], { encrypted: true, password: userPwd })
      withPdfHandles((own) => {
        const reopened = own(new mupdf.PDFDocument(new Uint8Array(exported.data)))
        assert.equal(reopened.needsPassword(), true, 'ephemeral AES-256 export must still require user password')
        assert.ok(reopened.authenticatePassword(userPwd) > 0)
        assert.equal(reopened.countPages(), 2)
        const p0Text = own(own(reopened.loadPage(0)).toStructuredText('')).asText()
        const p1Text = own(own(reopened.loadPage(1)).toStructuredText('')).asText()
        assert.ok(p0Text.includes('Eph Secret 2'))
        assert.ok(p1Text.includes('Eph Secret 0'))
        const p0Annots = inspectPageAnnotations(reopened, 0)
        assert.ok(p0Annots.contents.includes('Ephemeral Encrypted Note P2'))
      })
    } finally {
      destroyState(state)
    }
  }

  // 3. Owner-password-only encrypted PDF works via ephemeral path without a user password.
  {
    const ownerPwd = crypto.randomUUID()
    const ownerOnlyBytes = createMultiPagePdf(
      ['Eph Owner 0', 'Eph Owner 1'],
      `encrypt=aes-256,owner-password=${ownerPwd},permissions=52`,
    )
    const state = openState(ownerOnlyBytes, 'extract-ephemeral-owner-only', { ownerPasswordOnly: true })
    state.documentByteLength = ownerOnlyBytes.byteLength
    try {
      const deferred = extractPages(state, [1], { ephemeralThresholdBytes: 0 })
      assert.equal(deferred.needsEphemeralExtract, true)
      assert.equal(deferred.encrypted, true)
      const exported = extractPagesFromBuffer(deferred.data, [1], { encrypted: true })
      withPdfHandles((own) => {
        const reopened = own(new mupdf.PDFDocument(new Uint8Array(exported.data)))
        assert.equal(reopened.needsPassword(), false)
        const enc = reopened.getMetaData(mupdf.Document.META_ENCRYPTION)?.trim().toLowerCase()
        assert.ok(enc && enc !== 'none', 'owner-only ephemeral export must preserve encryption')
        assert.equal(reopened.countPages(), 1)
        const p0Text = own(own(reopened.loadPage(0)).toStructuredText('')).asText()
        assert.ok(p0Text.includes('Eph Owner 1'))
      })
    } finally {
      destroyState(state)
    }
  }
}

function buildRichFormMetadataOutlinePdf(saveOptions = ''): ArrayBuffer {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    const labels = ['Alpha 100', 'Beta 200', 'Gamma 300']
    const pageRefs: Array<InstanceType<typeof mupdf.PDFObject>> = []

    for (const label of labels) {
      const page = own(
        doc.addPage(
          [0, 0, 300, 400],
          0,
          { Font: { F1: font } },
          `BT /F1 14 Tf 36 340 Td (${label}) Tj ET`,
        ),
      )
      doc.insertPage(-1, page)
    }
    for (let i = 0; i < labels.length; i += 1) {
      pageRefs.push(own(doc.findPage(i)))
    }

    // 1. Cross-page parent field SharedCustomerName with 3 widgets across pages 0, 1, 2.
    const sharedParent = own(doc.addObject(own(doc.newDictionary())))
    sharedParent.put('FT', own(doc.newName('Tx')))
    sharedParent.put('T', own(doc.newString('SharedCustomerName')))
    sharedParent.put('V', own(doc.newString('Acme Corp')))
    sharedParent.put('DA', own(doc.newString('/Helv 12 Tf 0 g')))

    const sharedKids = own(doc.newArray())
    const pageAnnots: Array<InstanceType<typeof mupdf.PDFObject>> = pageRefs.map(() => own(doc.newArray()))
    for (let i = 0; i < 3; i += 1) {
      const widget = own(doc.addObject(own(doc.newDictionary())))
      widget.put('Type', own(doc.newName('Annot')))
      widget.put('Subtype', own(doc.newName('Widget')))
      const rect = own(doc.newArray())
      rect.push(own(doc.newInteger(36)))
      rect.push(own(doc.newInteger(260)))
      rect.push(own(doc.newInteger(220)))
      rect.push(own(doc.newInteger(284)))
      widget.put('Rect', rect)
      widget.put('P', pageRefs[i]!)
      widget.put('Parent', sharedParent)
      sharedKids.push(widget)
      pageAnnots[i]!.push(widget)
    }
    sharedParent.put('Kids', sharedKids)

    // 2. Same-page multi-widget group on page 0.
    const groupParent = own(doc.addObject(own(doc.newDictionary())))
    groupParent.put('FT', own(doc.newName('Btn')))
    groupParent.put('Ff', own(doc.newInteger(49152)))
    groupParent.put('T', own(doc.newString('Page0ChoiceGroup')))
    groupParent.put('V', own(doc.newName('OptA')))
    const groupKids = own(doc.newArray())
    for (let k = 0; k < 2; k += 1) {
      const child = own(doc.addObject(own(doc.newDictionary())))
      child.put('Type', own(doc.newName('Annot')))
      child.put('Subtype', own(doc.newName('Widget')))
      const rect = own(doc.newArray())
      rect.push(own(doc.newInteger(36 + k * 40)))
      rect.push(own(doc.newInteger(210)))
      rect.push(own(doc.newInteger(56 + k * 40)))
      rect.push(own(doc.newInteger(230)))
      child.put('Rect', rect)
      child.put('P', pageRefs[0]!)
      child.put('Parent', groupParent)
      groupKids.push(child)
      pageAnnots[0]!.push(child)
    }
    groupParent.put('Kids', groupKids)

    // 3. Standalone terminal widget on page 0 (no /Parent).
    const standalone = own(doc.addObject(own(doc.newDictionary())))
    standalone.put('Type', own(doc.newName('Annot')))
    standalone.put('Subtype', own(doc.newName('Widget')))
    standalone.put('FT', own(doc.newName('Tx')))
    standalone.put('T', own(doc.newString('Page0Standalone')))
    standalone.put('V', own(doc.newString('Solo Value')))
    const soloRect = own(doc.newArray())
    soloRect.push(own(doc.newInteger(36)))
    soloRect.push(own(doc.newInteger(160)))
    soloRect.push(own(doc.newInteger(220)))
    soloRect.push(own(doc.newInteger(184)))
    standalone.put('Rect', soloRect)
    standalone.put('P', pageRefs[0]!)
    pageAnnots[0]!.push(standalone)

    for (let i = 0; i < 3; i += 1) {
      pageRefs[i]!.put('Annots', pageAnnots[i]!)
    }

    const root = own(doc.getTrailer().get('Root'))

    // /AcroForm
    const acroForm = own(doc.addObject(own(doc.newDictionary())))
    const fields = own(doc.newArray())
    fields.push(sharedParent)
    fields.push(groupParent)
    fields.push(standalone)
    acroForm.put('Fields', fields)
    acroForm.put('DA', own(doc.newString('/Helv 10 Tf 0 g')))
    acroForm.put('NeedAppearances', own(doc.newBoolean(true)))
    const dr = own(doc.newDictionary())
    const drFonts = own(doc.newDictionary())
    drFonts.put('Helv', font)
    dr.put('Font', drFonts)
    acroForm.put('DR', dr)
    root.put('AcroForm', acroForm)

    // /Info
    const info = own(doc.addObject(own(doc.newDictionary())))
    info.put('Title', own(doc.newString('Quarterly Financial Report')))
    info.put('Author', own(doc.newString('WAE Test Suite')))
    own(doc.getTrailer()).put('Info', info)

    // XMP /Metadata stream
    const xmpXml = [
      '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>',
      '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
      '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
      '<rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/">',
      '<dc:title>Quarterly Financial Report XMP</dc:title>',
      '</rdf:Description>',
      '</rdf:RDF>',
      '</x:xmpmeta>',
      '<?xpacket end="w"?>',
    ].join('\n')
    const metaDict = own(doc.newDictionary())
    metaDict.put('Type', own(doc.newName('Metadata')))
    metaDict.put('Subtype', own(doc.newName('XML')))
    const metaStream = own(doc.addStream(xmpXml, metaDict))
    root.put('Metadata', metaStream)

    // /Outlines (3 top-level bookmarks pointing to pages 0, 1, 2)
    const outlinesRoot = own(doc.addObject(own(doc.newDictionary())))
    outlinesRoot.put('Type', own(doc.newName('Outlines')))
    const bookmarkTitles = ['Page 1 Alpha', 'Page 2 Beta', 'Page 3 Gamma']
    const bookmarkRefs = bookmarkTitles.map(() => own(doc.addObject(own(doc.newDictionary()))))
    for (let i = 0; i < bookmarkRefs.length; i += 1) {
      const bm = bookmarkRefs[i]!
      bm.put('Title', own(doc.newString(bookmarkTitles[i]!)))
      bm.put('Parent', outlinesRoot)
      if (i > 0) {
        bm.put('Prev', bookmarkRefs[i - 1]!)
      }
      if (i + 1 < bookmarkRefs.length) {
        bm.put('Next', bookmarkRefs[i + 1]!)
      }
      const dest = own(doc.newArray())
      dest.push(pageRefs[i]!)
      dest.push(own(doc.newName('Fit')))
      bm.put('Dest', dest)
    }
    outlinesRoot.put('First', bookmarkRefs[0]!)
    outlinesRoot.put('Last', bookmarkRefs[bookmarkRefs.length - 1]!)
    outlinesRoot.put('Count', own(doc.newInteger(bookmarkRefs.length)))
    root.put('Outlines', outlinesRoot)

    const buf = own(doc.saveToBuffer(saveOptions))
    return Uint8Array.from(buf.asUint8Array()).buffer
  })
}

function inspectXrefPagesAndLeaks(
  doc: InstanceType<typeof mupdf.PDFDocument>,
  rawBytes: ArrayBuffer,
  forbiddenTexts: readonly string[],
): { pageObjectCount: number; leakedTexts: string[] } {
  let pageObjectCount = 0
  const leaked = new Set<string>()
  const decoder = new TextDecoder('latin1')

  const rawText = decoder.decode(new Uint8Array(rawBytes))
  for (const needle of forbiddenTexts) {
    if (rawText.includes(needle)) {
      leaked.add(`raw:${needle}`)
    }
  }

  const objCount = doc.countObjects()
  for (let objNum = 1; objNum < objCount; objNum += 1) {
    withPdfHandles((own) => {
      const obj = own(doc.newIndirect(objNum))
      if (obj.isNull()) {
        return
      }
      if (obj.isDictionary()) {
        const typeObj = own(obj.get('Type'))
        if (typeObj.isName() && typeObj.asName() === 'Page') {
          pageObjectCount += 1
        }
      }
      const repr = obj.toString()
      for (const needle of forbiddenTexts) {
        if (repr.includes(needle)) {
          leaked.add(`obj(${objNum}):${needle}`)
        }
      }
      if (obj.isStream()) {
        const streamBuf = own(obj.readStream())
        const streamText = decoder.decode(streamBuf.asUint8Array())
        for (const needle of forbiddenTexts) {
          if (streamText.includes(needle)) {
            leaked.add(`stream(${objNum}):${needle}`)
          }
        }
      }
    })
  }

  return { pageObjectCount, leakedTexts: Array.from(leaked) }
}

function assertSinglePageRichExtractFidelity(
  exportedBytes: ArrayBuffer,
  label: string,
  userPwd?: string,
): void {
  withPdfHandles((own) => {
    const reopened = own(new mupdf.PDFDocument(new Uint8Array(exportedBytes)))
    if (userPwd) {
      assert.equal(reopened.needsPassword(), true, `${label}: expected encrypted export`)
      assert.ok(reopened.authenticatePassword(userPwd) > 0, `${label}: password authentication failed`)
    } else {
      assert.equal(reopened.needsPassword(), false, `${label}: expected unencrypted export`)
    }

    assert.equal(reopened.countPages(), 1, `${label}: logical page count must be 1`)
    const xrefCheck = inspectXrefPagesAndLeaks(reopened, exportedBytes, ['Beta 200', 'Gamma 300'])
    assert.equal(xrefCheck.pageObjectCount, 1, `${label}: total /Type /Page xref objects must be 1`)
    assert.deepEqual(xrefCheck.leakedTexts, [], `${label}: exported PDF must not leak unexported page text`)

    const page0Text = own(own(reopened.loadPage(0)).toStructuredText('')).asText()
    assert.ok(page0Text.includes('Alpha 100'), `${label}: exported page 0 text must be preserved`)

    // Verify /Info Title
    const info = own(own(reopened.getTrailer()).get('Info'))
    assert.equal(info.isDictionary(), true, `${label}: trailer /Info must exist`)
    const titleObj = own(info.get('Title'))
    assert.equal(titleObj.isString(), true, `${label}: /Info /Title must be a string`)
    assert.equal(titleObj.asString(), 'Quarterly Financial Report', `${label}: /Info /Title must match`)

    // Verify XMP /Metadata
    const root = own(own(reopened.getTrailer()).get('Root'))
    assert.equal(root.isDictionary(), true, `${label}: /Root must exist`)
    const metaObj = own(root.get('Metadata'))
    assert.equal(metaObj.isStream(), true, `${label}: /Root /Metadata stream must exist`)
    const metaText = new TextDecoder('utf-8').decode(own(metaObj.readStream()).asUint8Array())
    assert.ok(
      metaText.includes('Quarterly Financial Report XMP'),
      `${label}: XMP /Metadata content must match`,
    )

    // Verify /Outlines retains page 0 bookmark and no invalid destinations
    const outline = reopened.loadOutline() as Array<{ title?: string; page?: number }> | null
    assert.ok(Array.isArray(outline) && outline.length === 1, `${label}: expected 1 surviving outline item`)
    assert.equal(outline[0]!.title, 'Page 1 Alpha', `${label}: outline title must match page 0 bookmark`)
    assert.equal(outline[0]!.page, 0, `${label}: outline must point to exported page 0`)

    // Collect page 0 widget indirect numbers
    const page0Obj = own(reopened.findPage(0))
    const page0Annots = own(page0Obj.get('Annots'))
    assert.equal(page0Annots.isArray(), true, `${label}: page 0 /Annots must be an array`)
    const page0AnnotIndirects = new Set<number>()
    for (let i = 0; i < page0Annots.length; i += 1) {
      const a = own(page0Annots.get(i))
      assert.equal(a.isIndirect(), true, `${label}: page 0 annot ${i} must be indirect`)
      page0AnnotIndirects.add(a.asIndirect())
    }
    assert.equal(page0AnnotIndirects.size, 4, `${label}: page 0 must have 4 widgets (1 shared + 2 group + 1 standalone)`)

    // Verify /Root /AcroForm and filtered /Fields
    const acroForm = own(root.get('AcroForm'))
    assert.equal(acroForm.isDictionary(), true, `${label}: /Root /AcroForm must exist`)
    const fields = own(acroForm.get('Fields'))
    assert.equal(fields.isArray(), true, `${label}: /AcroForm /Fields must be an array`)
    assert.equal(fields.length, 3, `${label}: expected 3 top-level fields (SharedCustomerName, Page0ChoiceGroup, Page0Standalone)`)

    const fieldsByName = new Map<string, InstanceType<typeof mupdf.PDFObject>>()
    for (let i = 0; i < fields.length; i += 1) {
      const f = own(fields.get(i))
      assert.equal(f.isDictionary(), true, `${label}: field ${i} must be a dict`)
      const nameObj = own(f.get('T'))
      assert.equal(nameObj.isString(), true, `${label}: field ${i} must have /T name`)
      fieldsByName.set(nameObj.asString(), f)
    }

    const sharedField = fieldsByName.get('SharedCustomerName')
    assert.ok(sharedField, `${label}: SharedCustomerName field must exist`)
    assert.equal(own(sharedField.get('V')).asString(), 'Acme Corp', `${label}: SharedCustomerName /V must be preserved`)
    const sharedKids = own(sharedField.get('Kids'))
    assert.equal(sharedKids.isArray(), true, `${label}: SharedCustomerName /Kids must be an array`)
    assert.equal(sharedKids.length, 1, `${label}: SharedCustomerName /Kids must contain only page 0 widget`)
    const sharedKid0 = own(sharedKids.get(0))
    assert.equal(sharedKid0.isIndirect(), true)
    assert.equal(page0AnnotIndirects.has(sharedKid0.asIndirect()), true, `${label}: SharedCustomerName kid must be on page 0`)
    assert.equal(
      own(sharedKid0.get('Parent')).asIndirect(),
      sharedField.asIndirect(),
      `${label}: SharedCustomerName kid /Parent must point to rebuilt parent`,
    )

    const groupField = fieldsByName.get('Page0ChoiceGroup')
    assert.ok(groupField, `${label}: Page0ChoiceGroup field must exist`)
    assert.equal(own(groupField.get('V')).asName(), 'OptA', `${label}: Page0ChoiceGroup /V must be preserved`)
    const groupKids = own(groupField.get('Kids'))
    assert.equal(groupKids.isArray(), true)
    assert.equal(groupKids.length, 2, `${label}: Page0ChoiceGroup must keep both same-page kids`)
    for (let k = 0; k < 2; k += 1) {
      const kid = own(groupKids.get(k))
      assert.equal(page0AnnotIndirects.has(kid.asIndirect()), true, `${label}: group kid ${k} must be on page 0`)
      assert.equal(own(kid.get('Parent')).asIndirect(), groupField.asIndirect(), `${label}: group kid ${k} /Parent must point to groupField`)
    }

    const soloField = fieldsByName.get('Page0Standalone')
    assert.ok(soloField, `${label}: Page0Standalone field must exist`)
    assert.equal(own(soloField.get('V')).asString(), 'Solo Value', `${label}: Page0Standalone /V must be preserved`)
    assert.equal(page0AnnotIndirects.has(soloField.asIndirect()), true, `${label}: Page0Standalone must be on page 0`)
  })
}

function testCrossPageWidgetLeakAndStructurePreservation(): void {
  const userPwd = 'acro-user-pwd'
  const ownerPwd = 'acro-owner-pwd'

  // 1. Unencrypted single-page extract via both extractPages and extractPagesFromBuffer.
  {
    const rawPdf = buildRichFormMetadataOutlinePdf()
    const state = openState(rawPdf, 'rich-acroform-unencrypted')
    try {
      const viaState = extractPages(state, [0])
      assertSinglePageRichExtractFidelity(viaState.data, 'unencrypted extractPages([0])')

      const viaBuffer = extractPagesFromBuffer(rawPdf, [0])
      assertSinglePageRichExtractFidelity(viaBuffer.data, 'unencrypted extractPagesFromBuffer([0])')

      // 2. Two-page extract [0, 1]: both widgets under SharedCustomerName must share the same rebuilt parent.
      const twoPage = extractPages(state, [0, 1])
      withPdfHandles((own) => {
        const reopened = own(new mupdf.PDFDocument(new Uint8Array(twoPage.data)))
        assert.equal(reopened.countPages(), 2, 'two-page extract must have 2 logical pages')
        const xrefCheck = inspectXrefPagesAndLeaks(reopened, twoPage.data, ['Gamma 300'])
        assert.equal(xrefCheck.pageObjectCount, 2, 'two-page extract must have exactly 2 /Type /Page objects')
        assert.deepEqual(xrefCheck.leakedTexts, [], 'two-page extract must not leak page 3 text')

        const root = own(own(reopened.getTrailer()).get('Root'))
        const acroForm = own(root.get('AcroForm'))
        const fields = own(acroForm.get('Fields'))
        let sharedField: InstanceType<typeof mupdf.PDFObject> | null = null
        for (let i = 0; i < fields.length; i += 1) {
          const f = own(fields.get(i))
          const t = own(f.get('T'))
          if (t.isString() && t.asString() === 'SharedCustomerName') {
            sharedField = f
            break
          }
        }
        assert.ok(sharedField, 'two-page extract must retain SharedCustomerName')
        const kids = own(sharedField.get('Kids'))
        assert.equal(kids.isArray(), true)
        assert.equal(kids.length, 2, 'SharedCustomerName must have 2 kids for pages [0, 1]')
        const kid0Parent = own(own(kids.get(0)).get('Parent')).asIndirect()
        const kid1Parent = own(own(kids.get(1)).get('Parent')).asIndirect()
        assert.equal(kid0Parent, sharedField.asIndirect(), 'kid 0 must point to rebuilt shared parent')
        assert.equal(kid1Parent, sharedField.asIndirect(), 'kid 1 must point to the exact same rebuilt shared parent')
      })
    } finally {
      destroyState(state)
    }
  }

  // 3. AES-256 encrypted (copy=true) single-page extract via both extractPages and extractPagesFromBuffer.
  {
    const encPdf = buildRichFormMetadataOutlinePdf(
      `encrypt=aes-256,user-password=${userPwd},owner-password=${ownerPwd},permissions=52`,
    )
    const state = openState(encPdf, 'rich-acroform-encrypted', { userPwd })
    try {
      const viaState = extractPages(state, [0])
      assertSinglePageRichExtractFidelity(viaState.data, 'encrypted extractPages([0])', userPwd)

      const viaBuffer = extractPagesFromBuffer(encPdf, [0], { encrypted: true, password: userPwd })
      assertSinglePageRichExtractFidelity(viaBuffer.data, 'encrypted extractPagesFromBuffer([0])', userPwd)
    } finally {
      destroyState(state)
    }
  }

  // 4. Malformed self-loop /Parent on a Widget must not infinite-loop or crash in either path.
  {
    const buildSelfLoopPdf = (saveOptions = ''): ArrayBuffer => withPdfHandles((own) => {
      const doc = own(new mupdf.PDFDocument())
      const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
      for (const label of ['Loop Page 0', 'Loop Page 1']) {
        const page = own(
          doc.addPage(
            [0, 0, 300, 400],
            0,
            { Font: { F1: font } },
            `BT /F1 14 Tf 36 340 Td (${label}) Tj ET`,
          ),
        )
        doc.insertPage(-1, page)
      }
      const page0 = own(doc.findPage(0))
      const selfLoopWidget = own(doc.addObject(own(doc.newDictionary())))
      selfLoopWidget.put('Type', own(doc.newName('Annot')))
      selfLoopWidget.put('Subtype', own(doc.newName('Widget')))
      selfLoopWidget.put('FT', own(doc.newName('Tx')))
      selfLoopWidget.put('T', own(doc.newString('SelfLoopField')))
      const rect = own(doc.newArray())
      rect.push(own(doc.newInteger(20)))
      rect.push(own(doc.newInteger(20)))
      rect.push(own(doc.newInteger(120)))
      rect.push(own(doc.newInteger(40)))
      selfLoopWidget.put('Rect', rect)
      selfLoopWidget.put('P', page0)
      selfLoopWidget.put('Parent', selfLoopWidget)

      const annots = own(doc.newArray())
      annots.push(selfLoopWidget)
      page0.put('Annots', annots)

      const root = own(doc.getTrailer().get('Root'))
      const acroForm = own(doc.addObject(own(doc.newDictionary())))
      const fields = own(doc.newArray())
      fields.push(selfLoopWidget)
      acroForm.put('Fields', fields)
      root.put('AcroForm', acroForm)

      const buf = own(doc.saveToBuffer(saveOptions))
      return Uint8Array.from(buf.asUint8Array()).buffer
    })

    const openRawState = (pdfBytes: ArrayBuffer, label: string, pwd?: string): OpenDocumentState => {
      const doc = new mupdf.PDFDocument(new Uint8Array(pdfBytes))
      if (pwd) {
        assert.ok(doc.authenticatePassword(pwd) > 0, `${label}: authentication failed`)
      }
      return {
        documentId: `test-${label}`,
        document: doc,
        encrypted: Boolean(pwd),
        authenticated: true,
        ...(pwd ? { password: pwd } : {}),
        journalEnabled: false,
        savedJournalPosition: 0,
        fonts: new PdfFontLruCache(),
        fontDescriptors: new Map(),
      }
    }

    const unencLoop = buildSelfLoopPdf()
    const unencBufOut = extractPagesFromBuffer(unencLoop, [0])
    withPdfHandles((own) => {
      const reopened = own(new mupdf.PDFDocument(new Uint8Array(unencBufOut.data)))
      assert.equal(reopened.countPages(), 1, 'self-loop unencrypted buffer extract must produce 1 page')
    })
    const unencState = openRawState(unencLoop, 'self-loop-unencrypted')
    try {
      const out = extractPages(unencState, [0])
      withPdfHandles((own) => {
        const reopened = own(new mupdf.PDFDocument(new Uint8Array(out.data)))
        assert.equal(reopened.countPages(), 1, 'self-loop unencrypted extract must produce 1 page')
      })
    } finally {
      destroyState(unencState)
    }

    const encLoop = buildSelfLoopPdf(
      `encrypt=aes-256,user-password=${userPwd},owner-password=${ownerPwd},permissions=52`,
    )
    const encBufOut = extractPagesFromBuffer(encLoop, [0], { encrypted: true, password: userPwd })
    withPdfHandles((own) => {
      const reopened = own(new mupdf.PDFDocument(new Uint8Array(encBufOut.data)))
      assert.ok(reopened.authenticatePassword(userPwd) > 0)
      assert.equal(reopened.countPages(), 1, 'self-loop encrypted buffer extract must produce 1 page')
    })
    const encState = openRawState(encLoop, 'self-loop-encrypted', userPwd)
    try {
      const out = extractPages(encState, [0])
      withPdfHandles((own) => {
        const reopened = own(new mupdf.PDFDocument(new Uint8Array(out.data)))
        assert.ok(reopened.authenticatePassword(userPwd) > 0)
        assert.equal(reopened.countPages(), 1, 'self-loop encrypted extract must produce 1 page')
      })
    } finally {
      destroyState(encState)
    }
  }
}

function testMergeEncryptionAndPermissionGates(): void {
  const destBase = createMultiPagePdf(['Destination Page 1'])
  const destState = openState(destBase, 'merge-security-dest')
  try {
    const initialPages = destState.document.countPages()
    const initialEnc = destState.document.getMetaData(mupdf.Document.META_ENCRYPTION)?.trim().toLowerCase() ?? ''
    const initialJournal = destState.document.getJournal()

    // 1. [1A Owner-Only Deny-All]: AES-256 owner-password-only with permissions=0
    //    needsPassword() returns false, so mergePdf must reject via META_ENCRYPTION.
    const denyAllOwner = `o-${crypto.randomUUID().slice(0, 8)}`
    const ownerDenyAllBytes = createMultiPagePdf(
      ['Page 1 Secret Content: Alpha 100'],
      `encrypt=aes-256,owner-password=${denyAllOwner},permissions=0`,
    )
    withPdfHandles((own) => {
      const probe = own(new mupdf.PDFDocument(new Uint8Array(ownerDenyAllBytes)))
      assert.equal(probe.needsPassword(), false, 'owner-only deny-all PDF opens without user password')
      assert.equal(probe.hasPermission('copy'), false, 'owner-only deny-all PDF denies copy')
      assert.equal(probe.hasPermission('assemble'), false, 'owner-only deny-all PDF denies assemble')
    })
    assert.throws(
      () => {
        withOperation(destState, 'Merge owner-only deny-all PDF', () => {
          mergePdf(destState, ownerDenyAllBytes)
        })
      },
      (err: unknown) => err instanceof PdfWorkerError && err.code === 'password-required',
      'owner-only deny-all encrypted PDF must be rejected with password-required',
    )
    assert.equal(destState.document.countPages(), initialPages, 'rejected deny-all merge must not add pages')
    assert.equal(
      destState.document.getMetaData(mupdf.Document.META_ENCRYPTION)?.trim().toLowerCase() ?? '',
      initialEnc,
      'rejected deny-all merge must not alter destination encryption metadata',
    )
    assert.deepEqual(
      destState.document.getJournal(),
      initialJournal,
      'rejected deny-all merge must leave undo journal unchanged',
    )

    // 2. Owner-password-only with permissions=-1 (all permissions granted):
    //    must still be rejected to prevent silent plaintext downgrade.
    const allowAllOwner = `o-${crypto.randomUUID().slice(0, 8)}`
    const ownerAllowAllBytes = createMultiPagePdf(
      ['Owner Allow-All Secret Page'],
      `encrypt=aes-256,owner-password=${allowAllOwner},permissions=-1`,
    )
    withPdfHandles((own) => {
      const probe = own(new mupdf.PDFDocument(new Uint8Array(ownerAllowAllBytes)))
      assert.equal(probe.needsPassword(), false, 'owner-only allow-all PDF opens without user password')
      assert.equal(probe.hasPermission('copy'), true, 'owner-only allow-all PDF grants copy')
      assert.equal(probe.hasPermission('assemble'), true, 'owner-only allow-all PDF grants assemble')
    })
    assert.throws(
      () => {
        withOperation(destState, 'Merge owner-only allow-all PDF', () => {
          mergePdf(destState, ownerAllowAllBytes)
        })
      },
      (err: unknown) => err instanceof PdfWorkerError && err.code === 'password-required',
      'owner-only allow-all encrypted PDF must be rejected to prevent silent plaintext downgrade',
    )
    assert.equal(destState.document.countPages(), initialPages, 'rejected allow-all merge must not add pages')
    assert.deepEqual(
      destState.document.getJournal(),
      initialJournal,
      'rejected allow-all merge must leave undo journal unchanged',
    )
  } finally {
    destroyState(destState)
  }

  // 3. Target document with annotate=true but assemble=false (permissions=32):
  //    mergePdf must fail closed with annotation-denied and leave target untouched.
  const targetOwner = `o-${crypto.randomUUID().slice(0, 8)}`
  const assembleDeniedTargetBytes = createMultiPagePdf(
    ['Target Annotate-Only Page'],
    `encrypt=aes-256,owner-password=${targetOwner},permissions=32`,
  )
  const plainSourceBytes = createMultiPagePdf(['Plain Source Page'])
  const targetState = openState(assembleDeniedTargetBytes, 'merge-target-assemble-denied', {
    ownerPasswordOnly: true,
  })
  try {
    assert.equal(targetState.document.hasPermission('annotate'), true, 'permissions=32 must allow annotate')
    assert.equal(targetState.document.hasPermission('assemble'), false, 'permissions=32 must deny assemble')
    const targetPagesBefore = targetState.document.countPages()
    const targetJournalBefore = targetState.document.getJournal()
    assert.throws(
      () => {
        withOperation(targetState, 'Merge into assemble-denied target', () => {
          mergePdf(targetState, plainSourceBytes)
        })
      },
      (err: unknown) => err instanceof PdfWorkerError && err.code === 'assemble-denied',
      'mergePdf must reject when destination document lacks assemble permission',
    )
    assert.equal(
      targetState.document.countPages(),
      targetPagesBefore,
      'rejected target assemble-denied merge must not add pages',
    )
    assert.deepEqual(
      targetState.document.getJournal(),
      targetJournalBefore,
      'rejected target assemble-denied merge must leave undo journal unchanged',
    )
  } finally {
    destroyState(targetState)
  }
}

function countRedAndBluePixelsInRect(
  doc: InstanceType<typeof mupdf.PDFDocument>,
  pageIndex: number,
  rect: PdfNormalizedRect,
): { redPx: number; bluePx: number } {
  const page = doc.loadPage(pageIndex)
  try {
    const pm = page.toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB, false, true)
    try {
      const w = pm.getWidth()
      const h = pm.getHeight()
      const px = pm.getPixels()
      const x0 = Math.max(0, Math.floor(rect.x * w))
      const y0 = Math.max(0, Math.floor(rect.y * h))
      const x1 = Math.min(w, Math.ceil((rect.x + rect.width) * w))
      const y1 = Math.min(h, Math.ceil((rect.y + rect.height) * h))
      let redPx = 0
      let bluePx = 0
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          const idx = (y * w + x) * 3
          const r = px[idx]!
          const g = px[idx + 1]!
          const b = px[idx + 2]!
          if (r > 150 && g < 100 && b < 100) {
            redPx += 1
          } else if (b > 150 && r < 100 && g < 100) {
            bluePx += 1
          }
        }
      }
      return { redPx, bluePx }
    } finally {
      destroyObject(pm)
    }
  } finally {
    destroyObject(page)
  }
}

interface AcroFormFixtureField {
  name: string
  value: string
  rect: [number, number, number, number]
  da?: string
  q?: number
  parentName?: string
  midParentName?: string
  midParentDa?: string
}

function buildAcroFormPdfFixture(options: {
  pageLabel: string
  fonts: Record<string, string>
  defaultDa?: string
  defaultQ?: number
  needAppearances?: boolean
  sigFlags?: number
  shareDrWithPageResources?: boolean
  fields: readonly AcroFormFixtureField[]
}): ArrayBuffer {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const fontObjects = new Map<string, InstanceType<typeof mupdf.PDFObject>>()
    for (const [fontKey, fontName] of Object.entries(options.fonts)) {
      fontObjects.set(fontKey, own(doc.addSimpleFont(own(new mupdf.Font(fontName)))))
    }
    const pageFont = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    const page = own(
      doc.addPage(
        [0, 0, 300, 400],
        0,
        { Font: { PageF1: pageFont } },
        `BT /PageF1 12 Tf 24 370 Td (${options.pageLabel}) Tj ET`,
      ),
    )
    doc.insertPage(-1, page)

    const pageObj = own(doc.findPage(0))
    const annots = own(doc.newArray())
    const topFields = own(doc.newArray())

    for (const spec of options.fields) {
      const widget = own(doc.addObject(own(doc.newDictionary())))
      widget.put('Type', own(doc.newName('Annot')))
      widget.put('Subtype', own(doc.newName('Widget')))
      const rect = own(doc.newArray())
      for (const coord of spec.rect) {
        rect.push(own(doc.newInteger(coord)))
      }
      widget.put('Rect', rect)
      widget.put('P', pageObj)
      if (spec.da !== undefined) {
        widget.put('DA', own(doc.newString(spec.da)))
      }
      if (spec.q !== undefined) {
        widget.put('Q', own(doc.newInteger(spec.q)))
      }

      if (spec.parentName) {
        const rootParent = own(doc.addObject(own(doc.newDictionary())))
        rootParent.put('FT', own(doc.newName('Tx')))
        rootParent.put('T', own(doc.newString(spec.parentName)))
        if (!spec.midParentName) {
          rootParent.put('V', own(doc.newString(spec.value)))
          const kids = own(doc.newArray())
          kids.push(widget)
          rootParent.put('Kids', kids)
          widget.put('Parent', rootParent)
        } else {
          const midParent = own(doc.addObject(own(doc.newDictionary())))
          midParent.put('T', own(doc.newString(spec.midParentName)))
          midParent.put('V', own(doc.newString(spec.value)))
          if (spec.midParentDa !== undefined) {
            midParent.put('DA', own(doc.newString(spec.midParentDa)))
          }
          midParent.put('Parent', rootParent)
          const midKids = own(doc.newArray())
          midKids.push(widget)
          midParent.put('Kids', midKids)
          widget.put('Parent', midParent)

          const rootKids = own(doc.newArray())
          rootKids.push(midParent)
          rootParent.put('Kids', rootKids)
        }
        topFields.push(rootParent)
      } else {
        widget.put('FT', own(doc.newName('Tx')))
        widget.put('T', own(doc.newString(spec.name)))
        widget.put('V', own(doc.newString(spec.value)))
        topFields.push(widget)
      }
      annots.push(widget)
    }

    pageObj.put('Annots', annots)

    const drFonts = own(doc.addObject(own(doc.newDictionary())))
    for (const [fontKey, fontObj] of fontObjects.entries()) {
      drFonts.put(fontKey, fontObj)
    }
    const dr = own(doc.addObject(own(doc.newDictionary())))
    dr.put('Font', drFonts)

    if (options.shareDrWithPageResources) {
      drFonts.put('PageF1', pageFont)
      pageObj.put('Resources', dr)
    }

    const acroForm = own(doc.addObject(own(doc.newDictionary())))
    acroForm.put('Fields', topFields)
    acroForm.put('DR', dr)
    if (options.defaultDa !== undefined) {
      acroForm.put('DA', own(doc.newString(options.defaultDa)))
    }
    if (options.defaultQ !== undefined) {
      acroForm.put('Q', own(doc.newInteger(options.defaultQ)))
    }
    if (options.needAppearances !== undefined) {
      acroForm.put('NeedAppearances', own(doc.newBoolean(options.needAppearances)))
    }
    if (options.sigFlags !== undefined) {
      acroForm.put('SigFlags', own(doc.newInteger(options.sigFlags)))
    }

    const root = own(doc.getTrailer().get('Root'))
    root.put('AcroForm', acroForm)

    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array()).buffer
  })
}

function collectDictKeys(dict: InstanceType<typeof mupdf.PDFObject>): string[] {
  const keys: string[] = []
  withPdfHandles((own) => {
    dict.forEach((val, key) => {
      own(val)
      if (typeof key === 'string') {
        keys.push(key)
      }
    })
  })
  return keys.sort()
}

function testDualAcroFormMergeResourcesFlagsAndDefaults(): void {
  // (a) + (b): 双表单不同 /DR /Font、/NeedAppearances false+true、/SigFlags 按位或、
  // 共享页面 /Resources 不被污染，以及继承源 /AcroForm /DA 与 /Q 固化与渲染像素验证。
  {
    const hostBytes = buildAcroFormPdfFixture({
      pageLabel: 'Host Form Page',
      fonts: { HostHelv: 'Helvetica' },
      defaultDa: '/HostHelv 16 Tf 0 0 1 rg',
      defaultQ: 0,
      needAppearances: false,
      sigFlags: 1,
      shareDrWithPageResources: true,
      fields: [
        {
          name: 'HostField',
          value: 'HOST BLUE TEXT',
          rect: [30, 260, 270, 310],
        },
      ],
    })
    const srcBytes = buildAcroFormPdfFixture({
      pageLabel: 'Source Form Page',
      fonts: { SrcCourier: 'Courier-Bold' },
      defaultDa: '/SrcCourier 16 Tf 1 0 0 rg',
      defaultQ: 2,
      needAppearances: true,
      sigFlags: 2,
      fields: [
        {
          name: 'SrcStandalone',
          value: 'SRC RED SOLO',
          rect: [30, 260, 270, 310],
        },
        {
          name: 'SrcChildWidget',
          parentName: 'SrcRootParent',
          value: 'SRC RED TREE',
          rect: [30, 180, 270, 230],
        },
        {
          name: 'SrcMidWidget',
          parentName: 'SrcMidRoot',
          midParentName: 'SrcMidExplicit',
          midParentDa: '/SrcCourier 14 Tf 0 0.5 0 rg',
          value: 'MID EXPLICIT',
          rect: [30, 100, 270, 150],
        },
      ],
    })

    const state = openState(hostBytes, 'dual-acroform-dr-flags-da-q')
    try {
      withOperation(state, 'Merge second AcroForm PDF', () => {
        mergePdf(state, srcBytes)
      })
      const saved = saveDocument(state)

      withPdfHandles((own) => {
        const reopened = own(new mupdf.PDFDocument(new Uint8Array(saved.data)))
        assert.equal(reopened.countPages(), 2, '合并后应包含 2 页')

        const root = own(own(reopened.getTrailer()).get('Root'))
        const acroForm = own(root.get('AcroForm'))
        assert.equal(acroForm.isDictionary(), true, '合并后应存在 /AcroForm')

        // 校验 /DR /Font 并集且宿主页面共享 /Resources /Font 未被污染
        const dr = own(acroForm.get('DR'))
        assert.equal(dr.isDictionary(), true, '/AcroForm /DR 应存在')
        const drFonts = own(dr.get('Font'))
        assert.equal(drFonts.isDictionary(), true, '/AcroForm /DR /Font 应存在')
        const drFontKeys = collectDictKeys(drFonts)
        assert.ok(drFontKeys.includes('HostHelv'), '合并后 /DR /Font 必须保留宿主字体 HostHelv')
        assert.ok(drFontKeys.includes('SrcCourier'), '合并后 /DR /Font 必须保留源字体 SrcCourier')

        const page0Resources = own(own(reopened.findPage(0)).get('Resources'))
        const page0Fonts = own(page0Resources.get('Font'))
        assert.equal(
          collectDictKeys(page0Fonts).includes('SrcCourier'),
          false,
          '修改 /AcroForm /DR 不得污染宿主页面共享的 /Resources /Font',
        )

        // 校验 /NeedAppearances 布尔或与 /SigFlags 按位或
        const needApp = own(acroForm.get('NeedAppearances'))
        assert.equal(needApp.isBoolean() && needApp.asBoolean(), true, '/NeedAppearances 应合并为 true')
        const sigFlags = own(acroForm.get('SigFlags'))
        assert.equal(sigFlags.isNumber() ? sigFlags.asNumber() : -1, 3, '/SigFlags 应按位或合并为 3')

        // 校验宿主 /AcroForm 顶层 /DA 与 /Q 未被源覆盖
        assert.equal(own(acroForm.get('DA')).asString(), '/HostHelv 16 Tf 0 0 1 rg')
        assert.equal(own(acroForm.get('Q')).asNumber(), 0)

        // 校验各顶层字段固化的 /DA 与 /Q 以及中间父字段显式 /DA 不被覆盖
        const fields = own(acroForm.get('Fields'))
        assert.equal(fields.isArray(), true)
        assert.equal(fields.length, 4, '应包含 1 个宿主字段 + 3 个合入顶层字段')

        const fieldsByName = new Map<string, InstanceType<typeof mupdf.PDFObject>>()
        for (let i = 0; i < fields.length; i += 1) {
          const f = own(fields.get(i))
          fieldsByName.set(own(f.get('T')).asString(), f)
        }

        const hostField = fieldsByName.get('HostField')
        assert.ok(hostField)
        assert.equal(own(hostField.get('DA')).isNull(), true, '宿主字段自身不应被写入源 /DA')

        const srcSolo = fieldsByName.get('SrcStandalone')
        assert.ok(srcSolo)
        assert.equal(own(srcSolo.get('DA')).asString(), '/SrcCourier 16 Tf 1 0 0 rg', '合入独立 Widget 应固化源 /DA')
        assert.equal(own(srcSolo.get('Q')).asNumber(), 2, '合入独立 Widget 应固化源 /Q')

        const srcRoot = fieldsByName.get('SrcRootParent')
        assert.ok(srcRoot)
        assert.equal(own(srcRoot.get('DA')).asString(), '/SrcCourier 16 Tf 1 0 0 rg', '合入根父字段应固化源 /DA')
        assert.equal(own(srcRoot.get('Q')).asNumber(), 2, '合入根父字段应固化源 /Q')

        const srcMidRoot = fieldsByName.get('SrcMidRoot')
        assert.ok(srcMidRoot)
        assert.equal(own(srcMidRoot.get('DA')).asString(), '/SrcCourier 16 Tf 1 0 0 rg')
        const midKids = own(srcMidRoot.get('Kids'))
        const midParent = own(midKids.get(0))
        assert.equal(
          own(midParent.get('DA')).asString(),
          '/SrcCourier 14 Tf 0 0.5 0 rg',
          '中间父字段已显式声明的 /DA 不得被覆盖',
        )

        // 像素渲染校验：宿主页保持蓝字，合入页保持红字（rect [30, 260, 270, 310] 在 300x400 页的顶部坐标系为 y: 90..140）
        const fieldBox: PdfNormalizedRect = { x: 0.08, y: 0.21, width: 0.84, height: 0.16 }
        const hostPixels = countRedAndBluePixelsInRect(reopened, 0, fieldBox)
        assert.ok(
          hostPixels.bluePx > 0 && hostPixels.redPx === 0,
          `宿主页字段应保持蓝字，实际: bluePx=${hostPixels.bluePx}, redPx=${hostPixels.redPx}`,
        )

        const mergedSoloPixels = countRedAndBluePixelsInRect(reopened, 1, fieldBox)
        assert.ok(
          mergedSoloPixels.redPx > 0 && mergedSoloPixels.bluePx === 0,
          `合入页独立字段应维持红字，实际: redPx=${mergedSoloPixels.redPx}, bluePx=${mergedSoloPixels.bluePx}`,
        )

        const treeFieldBox: PdfNormalizedRect = { x: 0.08, y: 0.41, width: 0.84, height: 0.16 }
        const mergedTreePixels = countRedAndBluePixelsInRect(reopened, 1, treeFieldBox)
        assert.ok(
          mergedTreePixels.redPx > 0 && mergedTreePixels.bluePx === 0,
          `合入页父子字段应维持红字，实际: redPx=${mergedTreePixels.redPx}, bluePx=${mergedTreePixels.bluePx}`,
        )
      })
    } finally {
      destroyState(state)
    }
  }

  // (c): 双表单 /DR /Font 同名键冲突（含 /F1 与 /F10 前缀、F1_m1 预占、小数/0字号及注释边界）
  {
    const hostBytes = buildAcroFormPdfFixture({
      pageLabel: 'Host Font Collision',
      fonts: { F1: 'Helvetica', F1_m1: 'Times-Roman' },
      defaultDa: '/F1 14 Tf 0 0 1 rg',
      needAppearances: true,
      fields: [
        {
          name: 'HostF1Field',
          value: 'HOST F1',
          rect: [30, 260, 270, 310],
          da: '/F1 12 Tf 0 0 1 rg',
        },
      ],
    })
    const srcBytes = buildAcroFormPdfFixture({
      pageLabel: 'Src Font Collision',
      fonts: { F1: 'Courier-Bold', F10: 'Times-Bold' },
      defaultDa: '/F1 12.5 Tf 1 0 0 rg',
      needAppearances: true,
      fields: [
        {
          name: 'SrcInheritedF1',
          value: 'SRC INHERITED F1',
          rect: [30, 260, 270, 310],
        },
        {
          name: 'SrcDirectF1ZeroAndComment',
          value: 'SRC ZERO',
          rect: [30, 190, 270, 240],
          da: '% /F1 9 Tf\n/F1 0 Tf 1 0 0 rg',
        },
        {
          name: 'SrcDirectF10',
          value: 'SRC F10',
          rect: [30, 120, 270, 170],
          da: '/F10 12 Tf 0 0 0 rg',
        },
      ],
    })

    const state = openState(hostBytes, 'dual-acroform-font-collision')
    try {
      withOperation(state, 'Merge conflicting font keys PDF', () => {
        mergePdf(state, srcBytes)
      })
      const saved = saveDocument(state)

      withPdfHandles((own) => {
        const reopened = own(new mupdf.PDFDocument(new Uint8Array(saved.data)))
        const root = own(own(reopened.getTrailer()).get('Root'))
        const acroForm = own(root.get('AcroForm'))
        const drFonts = own(own(acroForm.get('DR')).get('Font'))
        const fontKeys = collectDictKeys(drFonts)

        assert.ok(fontKeys.includes('F1'), '宿主 F1 必须保留')
        assert.ok(fontKeys.includes('F1_m1'), '宿主已占用的 F1_m1 必须保留')
        assert.ok(fontKeys.includes('F1_m2'), '冲突源字体 F1 应避开 F1_m1 生成别名 F1_m2')
        assert.ok(fontKeys.includes('F10'), '非冲突源字体 F10 应直接保留原名')

        // 校验宿主 F1 仍为 Helvetica，新别名 F1_m2 为 Courier-Bold
        assert.equal(own(own(drFonts.get('F1')).get('BaseFont')).asName(), 'Helvetica')
        assert.equal(own(own(drFonts.get('F1_m2')).get('BaseFont')).asName(), 'Courier-Bold')

        const fields = own(acroForm.get('Fields'))
        const fieldsByName = new Map<string, InstanceType<typeof mupdf.PDFObject>>()
        for (let i = 0; i < fields.length; i += 1) {
          const f = own(fields.get(i))
          fieldsByName.set(own(f.get('T')).asString(), f)
        }

        assert.equal(
          own(fieldsByName.get('HostF1Field')!.get('DA')).asString(),
          '/F1 12 Tf 0 0 1 rg',
          '宿主字段 /DA 不应被字体别名改写影响',
        )
        assert.equal(
          own(fieldsByName.get('SrcInheritedF1')!.get('DA')).asString(),
          '/F1_m2 12.5 Tf 1 0 0 rg',
          '合入继承字段 /DA 应固化并改写为 /F1_m2',
        )
        assert.equal(
          own(fieldsByName.get('SrcDirectF1ZeroAndComment')!.get('DA')).asString(),
          '% /F1 9 Tf\n/F1_m2 0 Tf 1 0 0 rg',
          '注释中的 /F1 不应被替换，实际 Tf 操作符中的 /F1 0 Tf 应改写为 /F1_m2',
        )
        assert.equal(
          own(fieldsByName.get('SrcDirectF10')!.get('DA')).asString(),
          '/F10 12 Tf 0 0 0 rg',
          '/F1 别名改写不得误伤 /F10 前缀',
        )
      })
    } finally {
      destroyState(state)
    }
  }

  // (d): 对照组 —— 无表单宿主合入含表单源文档，以及含表单宿主合入无表单源文档。
  {
    const plainBytes = createMultiPagePdf(['Plain Page Only'])
    const formBytes = buildAcroFormPdfFixture({
      pageLabel: 'Single Form Page',
      fonts: { SoloFont: 'Courier' },
      defaultDa: '/SoloFont 12 Tf 1 0 0 rg',
      defaultQ: 1,
      needAppearances: true,
      sigFlags: 2,
      fields: [
        {
          name: 'SoloField',
          value: 'SOLO',
          rect: [30, 260, 270, 310],
        },
      ],
    })

    // d1: 无表单宿主 + 含表单源
    const plainHostState = openState(plainBytes, 'control-plain-host-form-src')
    try {
      withOperation(plainHostState, 'Merge form PDF into plain host', () => {
        mergePdf(plainHostState, formBytes)
      })
      const saved = saveDocument(plainHostState)
      withPdfHandles((own) => {
        const reopened = own(new mupdf.PDFDocument(new Uint8Array(saved.data)))
        const acroForm = own(own(own(reopened.getTrailer()).get('Root')).get('AcroForm'))
        assert.equal(acroForm.isDictionary(), true, '无表单宿主合入含表单源后应创建 /AcroForm')
        assert.deepEqual(collectDictKeys(own(own(acroForm.get('DR')).get('Font'))), ['SoloFont'])
        assert.equal(own(acroForm.get('DA')).asString(), '/SoloFont 12 Tf 1 0 0 rg')
        assert.equal(own(acroForm.get('Q')).asNumber(), 1)
        assert.equal(own(acroForm.get('NeedAppearances')).asBoolean(), true)
        assert.equal(own(acroForm.get('SigFlags')).asNumber(), 2)
        const field0 = own(own(acroForm.get('Fields')).get(0))
        assert.equal(own(field0.get('DA')).isNull(), true, '无表单宿主新建 /AcroForm 时无需冗余固化字段 /DA')
      })
    } finally {
      destroyState(plainHostState)
    }

    // d2: 含表单宿主 + 无表单源
    const formHostState = openState(formBytes, 'control-form-host-plain-src')
    try {
      withOperation(formHostState, 'Merge plain PDF into form host', () => {
        mergePdf(formHostState, plainBytes)
      })
      const saved = saveDocument(formHostState)
      withPdfHandles((own) => {
        const reopened = own(new mupdf.PDFDocument(new Uint8Array(saved.data)))
        assert.equal(reopened.countPages(), 2)
        const acroForm = own(own(own(reopened.getTrailer()).get('Root')).get('AcroForm'))
        assert.equal(acroForm.isDictionary(), true, '含表单宿主合入无表单源后应保留原 /AcroForm')
        assert.deepEqual(collectDictKeys(own(own(acroForm.get('DR')).get('Font'))), ['SoloFont'])
        assert.equal(own(acroForm.get('DA')).asString(), '/SoloFont 12 Tf 1 0 0 rg')
        assert.equal(own(acroForm.get('Q')).asNumber(), 1)
        assert.equal(own(acroForm.get('NeedAppearances')).asBoolean(), true)
        assert.equal(own(acroForm.get('SigFlags')).asNumber(), 2)
      })
    } finally {
      destroyState(formHostState)
    }
  }
}

async function main(): Promise<void> {
  await initializeMuPdf()
  testMergeFidelityAndUndoRedo()
  testMergeEncryptionAndPermissionGates()
  testSelfMergeUuidDeduplication()
  testUnencryptedExtractPagesFidelity()
  testEncryptedExtractPagesFidelity()
  testEphemeralExtractPagesFidelity()
  testCrossPageWidgetLeakAndStructurePreservation()
  testDualAcroFormMergeResourcesFlagsAndDefaults()
  console.log('PDF merge/extract annotation & encryption fidelity tests passed.')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
