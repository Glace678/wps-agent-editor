import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  initializeMuPdf,
  mupdf,
  PdfWorkerError,
  type OpenDocumentState,
} from '../src/lightweight-office/pdf/mupdf-engine'
import { listAnnotations, mutationResult, openResult } from '../src/lightweight-office/pdf/mupdf-annotations'
import {
  extractPages,
  extractPagesFromBuffer,
  loadPageLinks,
  saveDocument,
} from '../src/lightweight-office/pdf/mupdf-content'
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

function createLinkAnnotRect(
  doc: InstanceType<typeof mupdf.PDFDocument>,
  own: <V extends { destroy(): void }>(handle: V) => V,
  rect: [number, number, number, number],
): InstanceType<typeof mupdf.PDFObject> {
  const arr = own(doc.newArray())
  for (const coord of rect) {
    arr.push(own(doc.newInteger(coord)))
  }
  return arr
}

function addLinkAnnotation(
  doc: InstanceType<typeof mupdf.PDFDocument>,
  pageObj: InstanceType<typeof mupdf.PDFObject>,
  own: <V extends { destroy(): void }>(handle: V) => V,
  rect: [number, number, number, number],
  configure: (linkDict: InstanceType<typeof mupdf.PDFObject>) => void,
): InstanceType<typeof mupdf.PDFObject> {
  const link = own(doc.addObject(own(doc.newDictionary())))
  link.put('Type', own(doc.newName('Annot')))
  link.put('Subtype', own(doc.newName('Link')))
  link.put('Rect', createLinkAnnotRect(doc, own, rect))
  link.put('P', pageObj)
  configure(link)
  const existingAnnots = own(pageObj.get('Annots'))
  const annots = existingAnnots.isArray() ? existingAnnots : own(doc.newArray())
  annots.push(link)
  if (!existingAnnots.isArray()) {
    pageObj.put('Annots', annots)
  }
  return link
}

function buildFivePageInternalLinkPdf(mode: 'none' | 'dest' | 'goto' | 'mixed'): ArrayBuffer {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    const labels = [
      'PAGE_1_PUBLIC_COVER',
      'SECRET_PAGE_2_CONFIDENTIAL',
      'SECRET_PAGE_3_TARGET',
      'SECRET_PAGE_4_CONFIDENTIAL',
      'SECRET_PAGE_5_CONFIDENTIAL',
    ]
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

    const pageRefs = labels.map((_, idx) => own(doc.findPage(idx)))

    if (mode === 'dest') {
      addLinkAnnotation(doc, pageRefs[0]!, own, [20, 200, 140, 224], (link) => {
        const dest = own(doc.newArray())
        dest.push(pageRefs[2]!)
        dest.push(own(doc.newName('Fit')))
        link.put('Dest', dest)
      })
    } else if (mode === 'goto') {
      addLinkAnnotation(doc, pageRefs[0]!, own, [20, 200, 140, 224], (link) => {
        const action = own(doc.newDictionary())
        action.put('Type', own(doc.newName('Action')))
        action.put('S', own(doc.newName('GoTo')))
        const dest = own(doc.newArray())
        dest.push(pageRefs[3]!)
        dest.push(own(doc.newName('XYZ')))
        dest.push(own(doc.newNull()))
        dest.push(own(doc.newInteger(300)))
        dest.push(own(doc.newNull()))
        action.put('D', dest)
        link.put('A', action)
      })
    } else if (mode === 'mixed') {
      // Page 0 -> Page 2 via /Dest (explicit /XYZ with nulls)
      addLinkAnnotation(doc, pageRefs[0]!, own, [20, 260, 140, 284], (link) => {
        const dest = own(doc.newArray())
        dest.push(pageRefs[2]!)
        dest.push(own(doc.newName('XYZ')))
        dest.push(own(doc.newNull()))
        dest.push(own(doc.newInteger(300)))
        dest.push(own(doc.newNull()))
        link.put('Dest', dest)
      })
      // Page 0 -> Page 2 via /A /GoTo
      addLinkAnnotation(doc, pageRefs[0]!, own, [20, 220, 140, 244], (link) => {
        const action = own(doc.newDictionary())
        action.put('S', own(doc.newName('GoTo')))
        const dest = own(doc.newArray())
        dest.push(pageRefs[2]!)
        dest.push(own(doc.newName('Fit')))
        action.put('D', dest)
        link.put('A', action)
      })
      // Page 0 -> Page 3 (unexported in [0] and [0, 2]) via /A /GoTo
      addLinkAnnotation(doc, pageRefs[0]!, own, [20, 180, 140, 204], (link) => {
        const action = own(doc.newDictionary())
        action.put('S', own(doc.newName('GoTo')))
        const dest = own(doc.newArray())
        dest.push(pageRefs[3]!)
        dest.push(own(doc.newName('Fit')))
        action.put('D', dest)
        link.put('A', action)
      })
      // Page 0 external /URI link + non-standard custom key referencing unexported page 4
      addLinkAnnotation(doc, pageRefs[0]!, own, [20, 140, 140, 164], (link) => {
        const action = own(doc.newDictionary())
        action.put('S', own(doc.newName('URI')))
        action.put('URI', own(doc.newString('https://example.com/public')))
        link.put('A', action)
        link.put('CustomPageRef', pageRefs[4]!)
      })
      // Page 2 -> Page 0 back-link via /A /GoTo
      addLinkAnnotation(doc, pageRefs[2]!, own, [20, 220, 140, 244], (link) => {
        const action = own(doc.newDictionary())
        action.put('S', own(doc.newName('GoTo')))
        const dest = own(doc.newArray())
        dest.push(pageRefs[0]!)
        dest.push(own(doc.newName('Fit')))
        action.put('D', dest)
        link.put('A', action)
      })
    }

    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array()).buffer
  })
}

function testInternalLinkLeakPreventionAndRemapping(): void {
  const allSecretNeedles = [
    'SECRET_PAGE_2_CONFIDENTIAL',
    'SECRET_PAGE_3_TARGET',
    'SECRET_PAGE_4_CONFIDENTIAL',
    'SECRET_PAGE_5_CONFIDENTIAL',
  ]

  // 1. Single-page extract: /Dest and /A /GoTo must not bloat output or leak pages 2-5.
  const controlPdf = buildFivePageInternalLinkPdf('none')
  const controlOut = extractPagesFromBuffer(controlPdf, [0])
  const controlBytes = controlOut.data.byteLength

  for (const mode of ['dest', 'goto'] as const) {
    const srcPdf = buildFivePageInternalLinkPdf(mode)
    const state = openState(srcPdf, `extract-single-${mode}`)
    try {
      const exported = extractPages(state, [0])
      assert.ok(
        exported.data.byteLength <= controlBytes * 3,
        `single-page ${mode} export (${exported.data.byteLength} B) must stay close to linkless control (${controlBytes} B)`,
      )
      const reopenedState = openState(exported.data, `reopen-single-${mode}`)
      try {
        assert.equal(reopenedState.document.countPages(), 1, `single-page ${mode} export must have 1 page`)
        const xrefCheck = inspectXrefPagesAndLeaks(reopenedState.document, exported.data, allSecretNeedles)
        assert.equal(xrefCheck.pageObjectCount, 1, `single-page ${mode} export must contain exactly 1 /Type /Page object`)
        assert.deepEqual(xrefCheck.leakedTexts, [], `single-page ${mode} export must not leak unexported pages`)
        const links = loadPageLinks(reopenedState, 0)
        assert.equal(links.length, 0, `dangling internal ${mode} link must be pruned on single-page extract`)
      } finally {
        destroyState(reopenedState)
      }
    } finally {
      destroyState(state)
    }
  }

  // 2. Mixed 5-page PDF: single-page extract keeps external URI, strips dangling internal links & custom page ref.
  {
    const mixedPdf = buildFivePageInternalLinkPdf('mixed')
    const exported = extractPagesFromBuffer(mixedPdf, [0])
    const reopenedState = openState(exported.data, 'reopen-mixed-single')
    try {
      assert.equal(reopenedState.document.countPages(), 1)
      const xrefCheck = inspectXrefPagesAndLeaks(reopenedState.document, exported.data, allSecretNeedles)
      assert.equal(xrefCheck.pageObjectCount, 1, 'mixed single-page export must have exactly 1 /Type /Page object')
      assert.deepEqual(xrefCheck.leakedTexts, [], 'mixed single-page export must not leak pages 2-5 or custom page ref')
      const links = loadPageLinks(reopenedState, 0)
      assert.equal(links.length, 1, 'only external URI link must remain on single-page extract')
      assert.equal(links[0]!.kind, 'external')
      if (links[0]!.kind === 'external') {
        assert.equal(links[0]!.url, 'https://example.com/public')
      }
    } finally {
      destroyState(reopenedState)
    }
  }

  // 3. Multi-page subset extract([0, 2]): internal links remap to new indices (0 -> 1, 1 -> 0), no leaks of pages 2/4/5.
  {
    const mixedPdf = buildFivePageInternalLinkPdf('mixed')
    const state = openState(mixedPdf, 'extract-subset-0-2')
    try {
      const exported = extractPages(state, [0, 2])
      const reopenedState = openState(exported.data, 'reopen-subset-0-2')
      try {
        assert.equal(reopenedState.document.countPages(), 2, 'subset [0, 2] must have 2 pages')
        const xrefCheck = inspectXrefPagesAndLeaks(reopenedState.document, exported.data, [
          'SECRET_PAGE_2_CONFIDENTIAL',
          'SECRET_PAGE_4_CONFIDENTIAL',
          'SECRET_PAGE_5_CONFIDENTIAL',
        ])
        assert.equal(xrefCheck.pageObjectCount, 2, 'subset [0, 2] must have exactly 2 /Type /Page objects')
        assert.deepEqual(xrefCheck.leakedTexts, [], 'subset [0, 2] must not leak pages 2, 4, or 5')

        const page0Links = loadPageLinks(reopenedState, 0)
        const internalP0 = page0Links.filter((l) => l.kind === 'internal')
        const externalP0 = page0Links.filter((l) => l.kind === 'external')
        assert.equal(internalP0.length, 2, 'page 0 must retain both /Dest and /A /GoTo links to exported page 2')
        for (const link of internalP0) {
          assert.equal(link.pageIndex, 1, 'page 0 link to original page 2 must resolve to pageIndex 1')
        }
        assert.equal(externalP0.length, 1, 'page 0 must retain external URI link')
        assert.equal(externalP0[0]!.url, 'https://example.com/public')

        const page1Links = loadPageLinks(reopenedState, 1)
        assert.equal(page1Links.length, 1, 'page 1 (original page 2) must retain back-link to page 0')
        assert.equal(page1Links[0]!.kind, 'internal')
        if (page1Links[0]!.kind === 'internal') {
          assert.equal(page1Links[0]!.pageIndex, 0, 'back-link must resolve to pageIndex 0')
        }
      } finally {
        destroyState(reopenedState)
      }
    } finally {
      destroyState(state)
    }
  }

  // 4. Cross-document mergePdf: 2-page PDF with bidirectional internal links + external URI merged after 1-page host.
  {
    const hostBytes = createMultiPagePdf(['HOST_PAGE_1'])
    const sourceBytes = withPdfHandles((own) => {
      const doc = own(new mupdf.PDFDocument())
      const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
      for (const label of ['MERGED_SRC_1', 'MERGED_SRC_2']) {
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
      const p0 = own(doc.findPage(0))
      const p1 = own(doc.findPage(1))

      // Source page 0 -> source page 1 via /Dest
      addLinkAnnotation(doc, p0, own, [20, 240, 140, 264], (link) => {
        const dest = own(doc.newArray())
        dest.push(p1)
        dest.push(own(doc.newName('Fit')))
        link.put('Dest', dest)
      })
      // Source page 0 -> source page 1 via /A /GoTo
      addLinkAnnotation(doc, p0, own, [20, 200, 140, 224], (link) => {
        const action = own(doc.newDictionary())
        action.put('S', own(doc.newName('GoTo')))
        const dest = own(doc.newArray())
        dest.push(p1)
        dest.push(own(doc.newName('Fit')))
        action.put('D', dest)
        link.put('A', action)
      })
      // Source page 0 external URI
      addLinkAnnotation(doc, p0, own, [20, 160, 140, 184], (link) => {
        const action = own(doc.newDictionary())
        action.put('S', own(doc.newName('URI')))
        action.put('URI', own(doc.newString('https://example.org/docs')))
        link.put('A', action)
      })
      // Source page 1 -> source page 0 via /A /GoTo
      addLinkAnnotation(doc, p1, own, [20, 200, 140, 224], (link) => {
        const action = own(doc.newDictionary())
        action.put('S', own(doc.newName('GoTo')))
        const dest = own(doc.newArray())
        dest.push(p0)
        dest.push(own(doc.newName('Fit')))
        action.put('D', dest)
        link.put('A', action)
      })

      const buf = own(doc.saveToBuffer(''))
      return Uint8Array.from(buf.asUint8Array()).buffer
    })

    const hostState = openState(hostBytes, 'merge-links-host')
    try {
      withOperation(hostState, 'Merge PDF with bidirectional internal links', () => {
        mergePdf(hostState, sourceBytes)
      })
      const saved = saveDocument(hostState)
      const reopenedState = openState(saved.data, 'merge-links-reopened')
      try {
        assert.equal(reopenedState.document.countPages(), 3, 'merged doc must have 3 pages')
        const page1Links = loadPageLinks(reopenedState, 1)
        const internalP1 = page1Links.filter((l) => l.kind === 'internal')
        const externalP1 = page1Links.filter((l) => l.kind === 'external')
        assert.equal(internalP1.length, 2, 'merged page 1 must keep both forward internal links')
        for (const link of internalP1) {
          assert.equal(link.pageIndex, 2, 'merged page 1 forward links must resolve to pageIndex 2')
        }
        assert.equal(externalP1.length, 1, 'merged page 1 must keep external URI link')
        assert.equal(externalP1[0]!.url, 'https://example.org/docs')

        const page2Links = loadPageLinks(reopenedState, 2)
        assert.equal(page2Links.length, 1, 'merged page 2 must keep backward internal link')
        assert.equal(page2Links[0]!.kind, 'internal')
        if (page2Links[0]!.kind === 'internal') {
          assert.equal(page2Links[0]!.pageIndex, 1, 'merged page 2 backward link must resolve to pageIndex 1')
        }
      } finally {
        destroyState(reopenedState)
      }
    } finally {
      destroyState(hostState)
    }
  }

  // 5. Compound /Next action chains & cyclic /Next guard.
  {
    const compoundBytes = withPdfHandles((own) => {
      const doc = own(new mupdf.PDFDocument())
      const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
      for (const label of ['COMPOUND_PAGE_1', 'SECRET_COMPOUND_PAGE_2']) {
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
      const p0 = own(doc.findPage(0))
      const p1 = own(doc.findPage(1))

      // Link A: dangling /GoTo -> p1 with /Next -> /URI (must strip /GoTo and promote /URI).
      addLinkAnnotation(doc, p0, own, [20, 260, 140, 284], (link) => {
        const nextUri = own(doc.newDictionary())
        nextUri.put('S', own(doc.newName('URI')))
        nextUri.put('URI', own(doc.newString('https://fallback.example.com/promoted')))

        const danglingGoTo = own(doc.newDictionary())
        danglingGoTo.put('S', own(doc.newName('GoTo')))
        const dest = own(doc.newArray())
        dest.push(p1)
        dest.push(own(doc.newName('Fit')))
        danglingGoTo.put('D', dest)
        danglingGoTo.put('Next', nextUri)
        link.put('A', danglingGoTo)
      })

      // Link B: valid /URI with /Next -> dangling /GoTo -> p1 (must keep /URI and strip /Next).
      addLinkAnnotation(doc, p0, own, [20, 220, 140, 244], (link) => {
        const danglingNext = own(doc.newDictionary())
        danglingNext.put('S', own(doc.newName('GoTo')))
        const dest = own(doc.newArray())
        dest.push(p1)
        dest.push(own(doc.newName('Fit')))
        danglingNext.put('D', dest)

        const primaryUri = own(doc.newDictionary())
        primaryUri.put('S', own(doc.newName('URI')))
        primaryUri.put('URI', own(doc.newString('https://primary.example.com/kept')))
        primaryUri.put('Next', danglingNext)
        link.put('A', primaryUri)
      })

      // Link C: self-looping /Next cycle on a dangling /GoTo (must terminate and be dropped).
      addLinkAnnotation(doc, p0, own, [20, 180, 140, 204], (link) => {
        const cyclicAction = own(doc.addObject(own(doc.newDictionary())))
        cyclicAction.put('S', own(doc.newName('GoTo')))
        const dest = own(doc.newArray())
        dest.push(p1)
        dest.push(own(doc.newName('Fit')))
        cyclicAction.put('D', dest)
        cyclicAction.put('Next', cyclicAction)
        link.put('A', cyclicAction)
      })

      const buf = own(doc.saveToBuffer(''))
      return Uint8Array.from(buf.asUint8Array()).buffer
    })

    const exported = extractPagesFromBuffer(compoundBytes, [0])
    const reopenedState = openState(exported.data, 'reopen-compound-next')
    try {
      assert.equal(reopenedState.document.countPages(), 1)
      const xrefCheck = inspectXrefPagesAndLeaks(reopenedState.document, exported.data, ['SECRET_COMPOUND_PAGE_2'])
      assert.equal(xrefCheck.pageObjectCount, 1, 'compound /Next export must have exactly 1 /Type /Page object')
      assert.deepEqual(xrefCheck.leakedTexts, [], 'compound /Next export must not leak unexported page 2')

      const links = loadPageLinks(reopenedState, 0)
      const urls = links
        .filter((l): l is Extract<typeof l, { kind: 'external' }> => l.kind === 'external')
        .map((l) => l.url)
        .sort()
      assert.deepEqual(urls, [
        'https://fallback.example.com/promoted',
        'https://primary.example.com/kept',
      ], 'compound /Next actions must preserve non-dangling URI branches and drop cyclic/dangling GoTo')
    } finally {
      destroyState(reopenedState)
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
  testInternalLinkLeakPreventionAndRemapping()
  console.log('PDF merge/extract annotation & encryption fidelity tests passed.')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
