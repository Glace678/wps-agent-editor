import assert from 'node:assert/strict'
import { initializeMuPdf, mupdf, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { openResult } from '../src/lightweight-office/pdf/mupdf-annotations'
import { saveDocument } from '../src/lightweight-office/pdf/mupdf-content'
import { deletePages, insertBlankPage, reorderPages, undoJournalOperation, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import { pageBounds } from '../src/lightweight-office/pdf/mupdf-geometry'
import { destroyObject, withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'

function createStateFromBytes(documentId: string, bytes: ArrayBuffer): OpenDocumentState {
  const doc = new mupdf.PDFDocument(new Uint8Array(bytes))
  const state: OpenDocumentState = {
    documentId,
    document: doc,
    encrypted: false,
    authenticated: true,
    journalEnabled: false,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
  }
  openResult(state)
  return state
}

function disposeState(state: OpenDocumentState): void {
  for (const font of state.fonts.values()) destroyObject(font)
  destroyObject(state.document)
}

function makeRectArray(
  doc: InstanceType<typeof mupdf.PDFDocument>,
  own: <V extends { destroy(): void }>(handle: V) => V,
  rect: [number, number, number, number],
): InstanceType<typeof mupdf.PDFObject> {
  const arr = own(doc.newArray())
  for (const value of rect) {
    arr.push(own(doc.newReal(value)))
  }
  return arr
}

function readPageGeometry(doc: InstanceType<typeof mupdf.PDFDocument>, pageIndex: number): {
  width: number
  height: number
  bounds: [number, number, number, number]
  rotate: number
  text: string
} {
  return withPdfHandles((own) => {
    const page = own(doc.loadPage(pageIndex))
    const bounds = pageBounds(page)
    const pageObj = own(doc.findPage(pageIndex))
    const rotateObj = own(pageObj.getInheritable('Rotate'))
    const rotate = rotateObj.isNumber() ? rotateObj.asNumber() : 0
    const stext = own(page.toStructuredText(''))
    const text = stext.asText().trim()
    return {
      width: bounds[2] - bounds[0],
      height: bounds[3] - bounds[1],
      bounds,
      rotate,
      text,
    }
  })
}

function buildMultiSubtreeInheritedPdf(): ArrayBuffer {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const fontA = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    const fontB = own(doc.addSimpleFont(own(new mupdf.Font('Courier'))))

    const rootPages = own(doc.addObject(own(doc.newDictionary())))
    const subtreeA = own(doc.addObject(own(doc.newDictionary())))
    const subtreeB = own(doc.addObject(own(doc.newDictionary())))
    const pageA = own(doc.addObject(own(doc.newDictionary())))
    const pageB = own(doc.addObject(own(doc.newDictionary())))

    const streamA = own(doc.addStream('BT /FA 14 Tf 100 200 Td (SUBTREE_A_TEXT) Tj ET', own(doc.newDictionary())))
    const streamB = own(doc.addStream('BT /FB 14 Tf 80 200 Td (SUBTREE_B_TEXT) Tj ET', own(doc.newDictionary())))

    pageA.put('Type', own(doc.newName('Page')))
    pageA.put('Parent', subtreeA)
    pageA.put('Contents', streamA)
    pageB.put('Type', own(doc.newName('Page')))
    pageB.put('Parent', subtreeB)
    pageB.put('Contents', streamB)

    const resA = own(doc.newDictionary())
    const fontsA = own(doc.newDictionary())
    fontsA.put('FA', fontA)
    resA.put('Font', fontsA)
    const kidsA = own(doc.newArray())
    kidsA.push(pageA)
    subtreeA.put('Type', own(doc.newName('Pages')))
    subtreeA.put('Parent', rootPages)
    subtreeA.put('Kids', kidsA)
    subtreeA.put('Count', own(doc.newInteger(1)))
    subtreeA.put('MediaBox', makeRectArray(doc, own, [0, 0, 800, 600]))
    subtreeA.put('CropBox', makeRectArray(doc, own, [50, 40, 750, 560]))
    subtreeA.put('Rotate', own(doc.newInteger(90)))
    subtreeA.put('Resources', resA)

    const resB = own(doc.newDictionary())
    const fontsB = own(doc.newDictionary())
    fontsB.put('FB', fontB)
    resB.put('Font', fontsB)
    const kidsB = own(doc.newArray())
    kidsB.push(pageB)
    subtreeB.put('Type', own(doc.newName('Pages')))
    subtreeB.put('Parent', rootPages)
    subtreeB.put('Kids', kidsB)
    subtreeB.put('Count', own(doc.newInteger(1)))
    subtreeB.put('MediaBox', makeRectArray(doc, own, [0, 0, 500, 700]))
    subtreeB.put('CropBox', makeRectArray(doc, own, [20, 30, 420, 630]))
    subtreeB.put('Rotate', own(doc.newInteger(270)))
    subtreeB.put('Resources', resB)

    const rootKids = own(doc.newArray())
    rootKids.push(subtreeA)
    rootKids.push(subtreeB)
    rootPages.put('Type', own(doc.newName('Pages')))
    rootPages.put('Kids', rootKids)
    rootPages.put('Count', own(doc.newInteger(2)))

    const catalog = own(doc.addObject(own(doc.newDictionary())))
    catalog.put('Type', own(doc.newName('Catalog')))
    catalog.put('Pages', rootPages)
    const trailer = own(doc.getTrailer())
    trailer.put('Root', catalog)

    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array()).buffer
  })
}

function buildReverseInheritancePdf(): ArrayBuffer {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))

    const rootPages = own(doc.addObject(own(doc.newDictionary())))
    const subtreeA = own(doc.addObject(own(doc.newDictionary())))
    const subtreeB = own(doc.addObject(own(doc.newDictionary())))
    const pageA = own(doc.addObject(own(doc.newDictionary())))
    const pageB = own(doc.addObject(own(doc.newDictionary())))

    const streamA = own(doc.addStream('BT /F1 12 Tf 120 200 Td (CROPPED_ROTATED_A) Tj ET', own(doc.newDictionary())))
    const streamB = own(doc.addStream('BT /F1 12 Tf 40 650 Td (PLAIN_PAGE_B) Tj ET', own(doc.newDictionary())))

    pageA.put('Type', own(doc.newName('Page')))
    pageA.put('Parent', subtreeA)
    pageA.put('Contents', streamA)

    pageB.put('Type', own(doc.newName('Page')))
    pageB.put('Parent', subtreeB)
    pageB.put('Contents', streamB)

    const rootRes = own(doc.newDictionary())
    const rootFonts = own(doc.newDictionary())
    rootFonts.put('F1', font)
    rootRes.put('Font', rootFonts)

    const kidsA = own(doc.newArray())
    kidsA.push(pageA)
    subtreeA.put('Type', own(doc.newName('Pages')))
    subtreeA.put('Parent', rootPages)
    subtreeA.put('Kids', kidsA)
    subtreeA.put('Count', own(doc.newInteger(1)))
    subtreeA.put('MediaBox', makeRectArray(doc, own, [0, 0, 800, 600]))
    subtreeA.put('CropBox', makeRectArray(doc, own, [100, 100, 400, 400]))
    subtreeA.put('Rotate', own(doc.newInteger(180)))

    const kidsB = own(doc.newArray())
    kidsB.push(pageB)
    subtreeB.put('Type', own(doc.newName('Pages')))
    subtreeB.put('Parent', rootPages)
    subtreeB.put('Kids', kidsB)
    subtreeB.put('Count', own(doc.newInteger(1)))
    subtreeB.put('MediaBox', makeRectArray(doc, own, [0, 0, 500, 700]))

    const rootKids = own(doc.newArray())
    rootKids.push(subtreeA)
    rootKids.push(subtreeB)
    rootPages.put('Type', own(doc.newName('Pages')))
    rootPages.put('Kids', rootKids)
    rootPages.put('Count', own(doc.newInteger(2)))
    rootPages.put('Resources', rootRes)

    const catalog = own(doc.addObject(own(doc.newDictionary())))
    catalog.put('Type', own(doc.newName('Catalog')))
    catalog.put('Pages', rootPages)
    const trailer = own(doc.getTrailer())
    trailer.put('Root', catalog)

    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array()).buffer
  })
}

function buildInheritedCropBoxParentPdf(
  parentMediaBox: [number, number, number, number],
  parentCropBox: [number, number, number, number],
): ArrayBuffer {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const rootPages = own(doc.addObject(own(doc.newDictionary())))
    const page0 = own(doc.addObject(own(doc.newDictionary())))

    page0.put('Type', own(doc.newName('Page')))
    page0.put('Parent', rootPages)

    const kids = own(doc.newArray())
    kids.push(page0)
    rootPages.put('Type', own(doc.newName('Pages')))
    rootPages.put('Kids', kids)
    rootPages.put('Count', own(doc.newInteger(1)))
    rootPages.put('MediaBox', makeRectArray(doc, own, parentMediaBox))
    rootPages.put('CropBox', makeRectArray(doc, own, parentCropBox))

    const catalog = own(doc.addObject(own(doc.newDictionary())))
    catalog.put('Type', own(doc.newName('Catalog')))
    catalog.put('Pages', rootPages)
    const trailer = own(doc.getTrailer())
    trailer.put('Root', catalog)

    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array()).buffer
  })
}

function testCrossSubtreeReorderPreservesInheritedAttributes(): void {
  const bytes = buildMultiSubtreeInheritedPdf()
  const state = createStateFromBytes('reorder-inherited', bytes)
  try {
    const before0 = readPageGeometry(state.document, 0)
    const before1 = readPageGeometry(state.document, 1)
    assert.equal(before0.rotate, 90)
    assert.equal(before1.rotate, 270)
    assert.equal(before0.width, 520)
    assert.equal(before0.height, 700)
    assert.ok(before0.text.includes('SUBTREE_A_TEXT'))
    assert.equal(before1.width, 600)
    assert.equal(before1.height, 400)
    assert.ok(before1.text.includes('SUBTREE_B_TEXT'))

    withOperation(state, 'Reorder PDF pages', () => {
      reorderPages(state, [1, 0])
    })

    const after0 = readPageGeometry(state.document, 0)
    const after1 = readPageGeometry(state.document, 1)
    assert.equal(after0.width, before1.width)
    assert.equal(after0.height, before1.height)
    assert.equal(after0.rotate, 270)
    assert.ok(after0.text.includes('SUBTREE_B_TEXT'))
    assert.equal(after1.width, before0.width)
    assert.equal(after1.height, before0.height)
    assert.equal(after1.rotate, 90)
    assert.ok(after1.text.includes('SUBTREE_A_TEXT'))
    withPdfHandles((own) => {
      const movedPageObj = own(state.document.findPage(0))
      const movedRes = own(movedPageObj.get('Resources'))
      assert.equal(movedRes.isDictionary(), true)
      const parentObj = own(movedPageObj.get('Parent'))
      const parentRes = own(parentObj.get('Resources'))
      assert.notEqual(movedRes.toString(true), parentRes.toString(true))
    })

    const saved = saveDocument(state)
    withPdfHandles((own) => {
      const reopened = own(new mupdf.PDFDocument(new Uint8Array(saved.data)))
      assert.equal(reopened.countPages(), 2)
      const saved0 = readPageGeometry(reopened, 0)
      const saved1 = readPageGeometry(reopened, 1)
      assert.equal(saved0.width, before1.width)
      assert.equal(saved0.height, before1.height)
      assert.equal(saved0.rotate, 270)
      assert.ok(saved0.text.includes('SUBTREE_B_TEXT'))
      assert.equal(saved1.width, before0.width)
      assert.equal(saved1.height, before0.height)
      assert.equal(saved1.rotate, 90)
      assert.ok(saved1.text.includes('SUBTREE_A_TEXT'))
    })

    assert.equal(state.document.canUndo(), true)
    state.document.undo()
    const undone0 = readPageGeometry(state.document, 0)
    const undone1 = readPageGeometry(state.document, 1)
    assert.equal(undone0.width, before0.width)
    assert.equal(undone0.height, before0.height)
    assert.equal(undone0.rotate, 90)
    assert.ok(undone0.text.includes('SUBTREE_A_TEXT'))
    assert.equal(undone1.width, before1.width)
    assert.equal(undone1.height, before1.height)
    assert.equal(undone1.rotate, 270)
    assert.ok(undone1.text.includes('SUBTREE_B_TEXT'))

    assert.equal(state.document.canRedo(), true)
    state.document.redo()
    assert.equal(readPageGeometry(state.document, 0).rotate, 270)

    withOperation(state, 'Probe /Resources isolation', () => {
      withPdfHandles((own) => {
        const movedPageObj = own(state.document.findPage(0))
        const movedRes = own(movedPageObj.get('Resources'))
        movedRes.put('WaeIsolationProbe', own(state.document.newInteger(1)))
        const trailer = own(state.document.getTrailer())
        const rootPages = own(trailer.get('Root', 'Pages'))
        const subtreeB = own(rootPages.get('Kids', 1))
        const subtreeBRes = own(subtreeB.get('Resources'))
        const probe = own(subtreeBRes.get('WaeIsolationProbe'))
        assert.equal(probe.isNull(), true)
      })
    })
  } finally {
    disposeState(state)
  }
}

function testReverseInheritanceBlocksTargetCropBoxAndRotate(): void {
  const bytes = buildReverseInheritancePdf()
  const state = createStateFromBytes('reorder-reverse-inheritance', bytes)
  try {
    const before1 = readPageGeometry(state.document, 1)
    assert.equal(before1.width, 500)
    assert.equal(before1.height, 700)
    assert.equal(before1.rotate, 0)
    assert.ok(before1.text.includes('PLAIN_PAGE_B'))

    withOperation(state, 'Reorder PDF pages', () => {
      reorderPages(state, [1, 0])
    })

    const after0 = readPageGeometry(state.document, 0)
    assert.equal(after0.width, 500)
    assert.equal(after0.height, 700)
    assert.equal(after0.rotate, 0)
    assert.ok(after0.text.includes('PLAIN_PAGE_B'))

    const saved = saveDocument(state)
    withPdfHandles((own) => {
      const reopened = own(new mupdf.PDFDocument(new Uint8Array(saved.data)))
      const saved0 = readPageGeometry(reopened, 0)
      assert.equal(saved0.width, 500)
      assert.equal(saved0.height, 700)
      assert.equal(saved0.rotate, 0)
      assert.ok(saved0.text.includes('PLAIN_PAGE_B'))
    })

    state.document.undo()
    const undone1 = readPageGeometry(state.document, 1)
    assert.equal(undone1.width, 500)
    assert.equal(undone1.height, 700)
    assert.equal(undone1.rotate, 0)
  } finally {
    disposeState(state)
  }
}

function testInsertBlankPageWithInheritedCropBox(): void {
  const overlappingBytes = buildInheritedCropBoxParentPdf([0, 0, 800, 900], [100, 100, 500, 700])
  const overlappingState = createStateFromBytes('blank-overlapping-cropbox', overlappingBytes)
  try {
    const refGeom = readPageGeometry(overlappingState.document, 0)
    assert.equal(refGeom.width, 400)
    assert.equal(refGeom.height, 600)
    withOperation(overlappingState, 'Insert blank PDF page', () => {
      insertBlankPage(overlappingState, 1)
    })
    const blankGeom = readPageGeometry(overlappingState.document, 1)
    assert.equal(blankGeom.width, 400)
    assert.equal(blankGeom.height, 600)
    const saved = saveDocument(overlappingState)
    withPdfHandles((own) => {
      const reopened = own(new mupdf.PDFDocument(new Uint8Array(saved.data)))
      assert.equal(readPageGeometry(reopened, 1).width, 400)
      assert.equal(readPageGeometry(reopened, 1).height, 600)
    })
  } finally {
    disposeState(overlappingState)
  }

  const disjointBytes = buildInheritedCropBoxParentPdf([0, 0, 1000, 1400], [500, 700, 900, 1300])
  const disjointState = createStateFromBytes('blank-disjoint-cropbox', disjointBytes)
  try {
    withOperation(disjointState, 'Insert blank PDF page (reference size)', () => {
      insertBlankPage(disjointState, 1)
    })
    withOperation(disjointState, 'Insert blank PDF page (explicit size)', () => {
      insertBlankPage(disjointState, 2, 320, 480)
    })
    assert.equal(readPageGeometry(disjointState.document, 1).width, 400)
    assert.equal(readPageGeometry(disjointState.document, 1).height, 600)
    assert.equal(readPageGeometry(disjointState.document, 2).width, 320)
    assert.equal(readPageGeometry(disjointState.document, 2).height, 480)
  } finally {
    disposeState(disjointState)
  }
}

function buildDanglingRefsDeletePagesPdf(): ArrayBuffer {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))

    const rootPages = own(doc.addObject(own(doc.newDictionary())))
    const page0 = own(doc.addObject(own(doc.newDictionary())))
    const page1 = own(doc.addObject(own(doc.newDictionary())))
    const page2 = own(doc.addObject(own(doc.newDictionary())))

    const stream0 = own(doc.addStream('BT /F1 12 Tf 72 720 Td (PUBLIC_KEPT_PAGE_0) Tj ET', own(doc.newDictionary())))
    const stream1 = own(doc.addStream('BT /F1 12 Tf 72 720 Td (CONFIDENTIAL_FORM_PAGE_1) Tj ET', own(doc.newDictionary())))
    const stream2 = own(doc.addStream('BT /F1 12 Tf 72 720 Td (CONFIDENTIAL_OUTLINE_PAGE_2) Tj ET', own(doc.newDictionary())))

    const resources = own(doc.newDictionary())
    const fonts = own(doc.newDictionary())
    fonts.put('F1', font)
    resources.put('Font', fonts)

    for (const [pageObj, stream] of [[page0, stream0], [page1, stream1], [page2, stream2]] as const) {
      pageObj.put('Type', own(doc.newName('Page')))
      pageObj.put('Parent', rootPages)
      pageObj.put('MediaBox', makeRectArray(doc, own, [0, 0, 612, 792]))
      pageObj.put('Resources', resources)
      pageObj.put('Contents', stream)
    }

    // Page 0 links:
    // 1) /Dest pointing to deleted page 1
    const linkDestToDeleted = own(doc.addObject(own(doc.newDictionary())))
    linkDestToDeleted.put('Type', own(doc.newName('Annot')))
    linkDestToDeleted.put('Subtype', own(doc.newName('Link')))
    linkDestToDeleted.put('Rect', makeRectArray(doc, own, [72, 650, 200, 670]))
    const danglingDest = own(doc.newArray())
    danglingDest.push(page1)
    danglingDest.push(own(doc.newName('Fit')))
    linkDestToDeleted.put('Dest', danglingDest)

    // 2) /A (/S /GoTo) pointing to deleted page 1
    const linkGoToDeleted = own(doc.addObject(own(doc.newDictionary())))
    linkGoToDeleted.put('Type', own(doc.newName('Annot')))
    linkGoToDeleted.put('Subtype', own(doc.newName('Link')))
    linkGoToDeleted.put('Rect', makeRectArray(doc, own, [72, 610, 200, 630]))
    const goToDeletedAction = own(doc.newDictionary())
    goToDeletedAction.put('S', own(doc.newName('GoTo')))
    const goToDeletedDest = own(doc.newArray())
    goToDeletedDest.push(page1)
    goToDeletedDest.push(own(doc.newName('Fit')))
    goToDeletedAction.put('D', goToDeletedDest)
    linkGoToDeleted.put('A', goToDeletedAction)

    // 3) /A (/S /GoTo) pointing to kept page 0 with /Next pointing to deleted page 2
    const linkKeptWithDanglingNext = own(doc.addObject(own(doc.newDictionary())))
    linkKeptWithDanglingNext.put('Type', own(doc.newName('Annot')))
    linkKeptWithDanglingNext.put('Subtype', own(doc.newName('Link')))
    linkKeptWithDanglingNext.put('Rect', makeRectArray(doc, own, [72, 570, 200, 590]))
    const goToKeptAction = own(doc.newDictionary())
    goToKeptAction.put('S', own(doc.newName('GoTo')))
    const goToKeptDest = own(doc.newArray())
    goToKeptDest.push(page0)
    goToKeptDest.push(own(doc.newName('Fit')))
    goToKeptAction.put('D', goToKeptDest)
    const danglingNextAction = own(doc.newDictionary())
    danglingNextAction.put('S', own(doc.newName('GoTo')))
    const danglingNextDest = own(doc.newArray())
    danglingNextDest.push(page2)
    danglingNextDest.push(own(doc.newName('Fit')))
    danglingNextAction.put('D', danglingNextDest)
    goToKeptAction.put('Next', danglingNextAction)
    linkKeptWithDanglingNext.put('A', goToKeptAction)

    const page0Annots = own(doc.newArray())
    page0Annots.push(linkDestToDeleted)
    page0Annots.push(linkGoToDeleted)
    page0Annots.push(linkKeptWithDanglingNext)
    page0.put('Annots', page0Annots)

    // Page 1 AcroForm widget field referenced in /Root /AcroForm /Fields and /CO
    const secretWidget = own(doc.addObject(own(doc.newDictionary())))
    secretWidget.put('Type', own(doc.newName('Annot')))
    secretWidget.put('Subtype', own(doc.newName('Widget')))
    secretWidget.put('FT', own(doc.newName('Tx')))
    secretWidget.put('T', own(doc.newString('secret_field')))
    secretWidget.put('V', own(doc.newString('TOP_SECRET_VALUE')))
    secretWidget.put('Rect', makeRectArray(doc, own, [72, 600, 260, 624]))
    secretWidget.put('P', page1)
    const page1Annots = own(doc.newArray())
    page1Annots.push(secretWidget)
    page1.put('Annots', page1Annots)

    const acroForm = own(doc.addObject(own(doc.newDictionary())))
    const fields = own(doc.newArray())
    fields.push(secretWidget)
    acroForm.put('Fields', fields)
    const co = own(doc.newArray())
    co.push(secretWidget)
    acroForm.put('CO', co)

    // Page 2 /Outlines bookmark
    const outlinesRoot = own(doc.addObject(own(doc.newDictionary())))
    const outlineItem = own(doc.addObject(own(doc.newDictionary())))
    outlineItem.put('Title', own(doc.newString('Confidential Page 2')))
    outlineItem.put('Parent', outlinesRoot)
    const outlineDest = own(doc.newArray())
    outlineDest.push(page2)
    outlineDest.push(own(doc.newName('Fit')))
    outlineItem.put('Dest', outlineDest)
    outlinesRoot.put('Type', own(doc.newName('Outlines')))
    outlinesRoot.put('First', outlineItem)
    outlinesRoot.put('Last', outlineItem)
    outlinesRoot.put('Count', own(doc.newInteger(1)))

    const rootKids = own(doc.newArray())
    rootKids.push(page0)
    rootKids.push(page1)
    rootKids.push(page2)
    rootPages.put('Type', own(doc.newName('Pages')))
    rootPages.put('Kids', rootKids)
    rootPages.put('Count', own(doc.newInteger(3)))

    const catalog = own(doc.addObject(own(doc.newDictionary())))
    catalog.put('Type', own(doc.newName('Catalog')))
    catalog.put('Pages', rootPages)
    catalog.put('AcroForm', acroForm)
    catalog.put('Outlines', outlinesRoot)

    const trailer = own(doc.getTrailer())
    trailer.put('Root', catalog)

    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array()).buffer
  })
}

function buildPartialRetentionDeletePagesPdf(): ArrayBuffer {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))

    const rootPages = own(doc.addObject(own(doc.newDictionary())))
    const page0 = own(doc.addObject(own(doc.newDictionary())))
    const page1 = own(doc.addObject(own(doc.newDictionary())))
    const page2 = own(doc.addObject(own(doc.newDictionary())))

    const resources = own(doc.newDictionary())
    const fonts = own(doc.newDictionary())
    fonts.put('F1', font)
    resources.put('Font', fonts)

    const pageTexts = ['KEPT_PAGE_0', 'DELETED_PAGE_1_SECRET', 'KEPT_PAGE_2'] as const
    const pages = [page0, page1, page2] as const
    for (let i = 0; i < pages.length; i += 1) {
      const pageObj = pages[i]!
      const stream = own(doc.addStream(`BT /F1 12 Tf 72 720 Td (${pageTexts[i]}) Tj ET`, own(doc.newDictionary())))
      pageObj.put('Type', own(doc.newName('Page')))
      pageObj.put('Parent', rootPages)
      pageObj.put('MediaBox', makeRectArray(doc, own, [0, 0, 612, 792]))
      pageObj.put('Resources', resources)
      pageObj.put('Contents', stream)
    }

    // Parent field with one widget on kept page 0 and one widget on deleted page 1
    const parentField = own(doc.addObject(own(doc.newDictionary())))
    parentField.put('FT', own(doc.newName('Tx')))
    parentField.put('T', own(doc.newString('shared_parent')))

    const keptWidget = own(doc.addObject(own(doc.newDictionary())))
    keptWidget.put('Type', own(doc.newName('Annot')))
    keptWidget.put('Subtype', own(doc.newName('Widget')))
    keptWidget.put('Rect', makeRectArray(doc, own, [72, 600, 200, 624]))
    keptWidget.put('Parent', parentField)
    keptWidget.put('P', page0)

    const deletedWidget = own(doc.addObject(own(doc.newDictionary())))
    deletedWidget.put('Type', own(doc.newName('Annot')))
    deletedWidget.put('Subtype', own(doc.newName('Widget')))
    deletedWidget.put('Rect', makeRectArray(doc, own, [72, 560, 200, 584]))
    deletedWidget.put('Parent', parentField)
    deletedWidget.put('P', page1)

    const fieldKids = own(doc.newArray())
    fieldKids.push(keptWidget)
    fieldKids.push(deletedWidget)
    parentField.put('Kids', fieldKids)

    const page0Annots = own(doc.newArray())
    page0Annots.push(keptWidget)
    page0.put('Annots', page0Annots)

    const page1Annots = own(doc.newArray())
    page1Annots.push(deletedWidget)
    page1.put('Annots', page1Annots)

    const acroForm = own(doc.addObject(own(doc.newDictionary())))
    const fields = own(doc.newArray())
    fields.push(parentField)
    acroForm.put('Fields', fields)
    const co = own(doc.newArray())
    co.push(parentField)
    co.push(deletedWidget)
    acroForm.put('CO', co)

    // Outlines: bookmark to page 0 (kept), page 1 (deleted), page 2 (remapped to 1)
    const outlinesRoot = own(doc.addObject(own(doc.newDictionary())))
    const item0 = own(doc.addObject(own(doc.newDictionary())))
    const item1 = own(doc.addObject(own(doc.newDictionary())))
    const item2 = own(doc.addObject(own(doc.newDictionary())))

    const items = [
      { obj: item0, title: 'Keep Page 0', page: page0 },
      { obj: item1, title: 'Delete Page 1', page: page1 },
      { obj: item2, title: 'Remap Page 2', page: page2 },
    ] as const
    for (let i = 0; i < items.length; i += 1) {
      const entry = items[i]!
      entry.obj.put('Title', own(doc.newString(entry.title)))
      entry.obj.put('Parent', outlinesRoot)
      if (i > 0) {
        entry.obj.put('Prev', items[i - 1]!.obj)
      }
      if (i + 1 < items.length) {
        entry.obj.put('Next', items[i + 1]!.obj)
      }
      const dest = own(doc.newArray())
      dest.push(entry.page)
      dest.push(own(doc.newName('Fit')))
      entry.obj.put('Dest', dest)
    }
    outlinesRoot.put('Type', own(doc.newName('Outlines')))
    outlinesRoot.put('First', item0)
    outlinesRoot.put('Last', item2)
    outlinesRoot.put('Count', own(doc.newInteger(3)))

    const rootKids = own(doc.newArray())
    rootKids.push(page0)
    rootKids.push(page1)
    rootKids.push(page2)
    rootPages.put('Type', own(doc.newName('Pages')))
    rootPages.put('Kids', rootKids)
    rootPages.put('Count', own(doc.newInteger(3)))

    const catalog = own(doc.addObject(own(doc.newDictionary())))
    catalog.put('Type', own(doc.newName('Catalog')))
    catalog.put('Pages', rootPages)
    catalog.put('AcroForm', acroForm)
    catalog.put('Outlines', outlinesRoot)

    const trailer = own(doc.getTrailer())
    trailer.put('Root', catalog)

    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array()).buffer
  })
}

function collectDecompressedPdfText(doc: InstanceType<typeof mupdf.PDFDocument>): string {
  return withPdfHandles((own) => {
    const decompressed = own(doc.saveToBuffer('decompress=yes'))
    return Buffer.from(decompressed.asUint8Array()).toString('latin1')
  })
}

function testDeletePagesPrunesDanglingAcroFormOutlinesAndLinks(): void {
  const bytes = buildDanglingRefsDeletePagesPdf()
  const state = createStateFromBytes('delete-pages-dangling-refs', bytes)
  try {
    assert.equal(state.document.countPages(), 3)
    withOperation(state, 'Delete PDF pages', () => {
      deletePages(state, [1, 2])
    })

    const saved = saveDocument(state)
    withPdfHandles((own) => {
      const reopened = own(new mupdf.PDFDocument(new Uint8Array(saved.data)))
      assert.equal(reopened.countPages(), 1)
      assert.ok(readPageGeometry(reopened, 0).text.includes('PUBLIC_KEPT_PAGE_0'))

      const serialized = collectDecompressedPdfText(reopened)
      assert.equal(serialized.includes('CONFIDENTIAL_FORM_PAGE_1'), false, 'Deleted page 1 text must not remain in saved PDF')
      assert.equal(serialized.includes('CONFIDENTIAL_OUTLINE_PAGE_2'), false, 'Deleted page 2 text must not remain in saved PDF')
      assert.equal(serialized.includes('TOP_SECRET_VALUE'), false, 'Deleted page 1 form value must not remain in saved PDF')

      const trailer = own(reopened.getTrailer())
      const root = own(trailer.get('Root'))
      const acroForm = own(root.get('AcroForm'))
      assert.equal(acroForm.isNull(), true, '/Root /AcroForm must be removed when all fields are deleted')

      const outlines = reopened.loadOutline()
      assert.equal(Array.isArray(outlines) ? outlines.length : 0, 0, '/Root /Outlines must be empty after deleting bookmarked page')

      const keptPage0 = own(reopened.findPage(0))
      const annots = own(keptPage0.get('Annots'))
      assert.equal(annots.isArray(), true)
      assert.equal(annots.length, 3)

      const annot0 = own(annots.get(0))
      assert.equal(own(annot0.get('Dest')).isNull(), true, 'Dangling /Dest to deleted page 1 must be removed')

      const annot1 = own(annots.get(1))
      assert.equal(own(annot1.get('A')).isNull(), true, 'Dangling /A /GoTo to deleted page 1 must be removed')

      const annot2 = own(annots.get(2))
      const action2 = own(annot2.get('A'))
      assert.equal(action2.isDictionary(), true, 'Valid /A /GoTo to kept page 0 must be preserved')
      assert.equal(own(action2.get('Next')).isNull(), true, 'Dangling /Next /GoTo to deleted page 2 must be removed')
    })

    // Undo must restore all 3 pages along with AcroForm, Outlines, and Link targets
    undoJournalOperation(state)
    assert.equal(state.document.countPages(), 3)
    withPdfHandles((own) => {
      const trailer = own(state.document.getTrailer())
      const root = own(trailer.get('Root'))
      const acroForm = own(root.get('AcroForm'))
      assert.equal(acroForm.isDictionary(), true, 'Undo must restore /Root /AcroForm')
      const fields = own(acroForm.get('Fields'))
      assert.equal(fields.isArray(), true)
      assert.equal(fields.length, 1, 'Undo must restore original AcroForm field')

      const outlines = state.document.loadOutline()
      assert.equal(Array.isArray(outlines) ? outlines.length : 0, 1, 'Undo must restore original /Outlines bookmark')

      const restoredPage0 = own(state.document.findPage(0))
      const annots = own(restoredPage0.get('Annots'))
      const annot0 = own(annots.get(0))
      assert.equal(own(annot0.get('Dest')).isArray(), true, 'Undo must restore original /Dest on page 0 link')
    })
  } finally {
    disposeState(state)
  }
}

function testDeletePagesPreservesKeptWidgetsAndRemapsOutlines(): void {
  const bytes = buildPartialRetentionDeletePagesPdf()
  const state = createStateFromBytes('delete-pages-partial-retention', bytes)
  try {
    withOperation(state, 'Delete middle PDF page', () => {
      deletePages(state, [1])
    })

    const saved = saveDocument(state)
    withPdfHandles((own) => {
      const reopened = own(new mupdf.PDFDocument(new Uint8Array(saved.data)))
      assert.equal(reopened.countPages(), 2)
      const serialized = collectDecompressedPdfText(reopened)
      assert.equal(serialized.includes('DELETED_PAGE_1_SECRET'), false, 'Deleted middle page text must not remain in saved PDF')

      const trailer = own(reopened.getTrailer())
      const root = own(trailer.get('Root'))
      const acroForm = own(root.get('AcroForm'))
      assert.equal(acroForm.isDictionary(), true, 'AcroForm must remain when kept page still has a widget')
      const fields = own(acroForm.get('Fields'))
      assert.equal(fields.isArray(), true)
      assert.equal(fields.length, 1)
      const parentField = own(fields.get(0))
      const kids = own(parentField.get('Kids'))
      assert.equal(kids.isArray(), true)
      assert.equal(kids.length, 1, 'Only kept page widget must remain under parent field /Kids')
      const co = own(acroForm.get('CO'))
      assert.equal(co.isArray(), true)
      assert.equal(co.length, 1, 'Deleted widget must be pruned from /AcroForm /CO while keeping parent field')

      const outlines = reopened.loadOutline() as Array<{ title?: string; page?: number }> | null
      assert.ok(Array.isArray(outlines))
      assert.equal(outlines.length, 2)
      assert.equal(outlines[0]?.title, 'Keep Page 0')
      assert.equal(outlines[0]?.page, 0)
      assert.equal(outlines[1]?.title, 'Remap Page 2')
      assert.equal(outlines[1]?.page, 1)
    })
  } finally {
    disposeState(state)
  }
}

async function main(): Promise<void> {
  await initializeMuPdf()
  testCrossSubtreeReorderPreservesInheritedAttributes()
  testReverseInheritanceBlocksTargetCropBoxAndRotate()
  testInsertBlankPageWithInheritedCropBox()
  testDeletePagesPrunesDanglingAcroFormOutlinesAndLinks()
  testDeletePagesPreservesKeptWidgetsAndRemapsOutlines()
  console.log('test-pdf-page-organization: all page organization and deletePages dangling-ref checks passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
