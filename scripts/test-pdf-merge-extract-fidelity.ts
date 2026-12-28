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
      (err: unknown) => err instanceof PdfWorkerError && err.code === 'annotation-denied',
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

async function main(): Promise<void> {
  await initializeMuPdf()
  testMergeFidelityAndUndoRedo()
  testMergeEncryptionAndPermissionGates()
  testSelfMergeUuidDeduplication()
  testUnencryptedExtractPagesFidelity()
  testEncryptedExtractPagesFidelity()
  testEphemeralExtractPagesFidelity()
  console.log('PDF merge/extract annotation & encryption fidelity tests passed.')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
