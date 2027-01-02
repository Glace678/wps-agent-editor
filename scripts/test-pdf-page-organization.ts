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

function collectAllDecompressedPdfText(doc: InstanceType<typeof mupdf.PDFDocument>): string {
  const parts: string[] = []
  const count = doc.countObjects()
  for (let objNum = 1; objNum < count; objNum += 1) {
    withPdfHandles((own) => {
      const obj = own(doc.newIndirect(objNum))
      if (obj.isNull()) {
        return
      }
      parts.push(obj.toString(true))
      if (obj.isStream()) {
        const streamBuf = own(obj.readStream())
        parts.push(Buffer.from(streamBuf.asUint8Array()).toString('latin1'))
      }
    })
  }
  return parts.join('\n')
}

function buildDanglingRefsDeletePagesPdf(): ArrayBuffer {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))

    const rootPages = own(doc.addObject(own(doc.newDictionary())))
    const page0 = own(doc.addObject(own(doc.newDictionary())))
    const page1 = own(doc.addObject(own(doc.newDictionary())))
    const page2 = own(doc.addObject(own(doc.newDictionary())))

    const res = own(doc.newDictionary())
    const fonts = own(doc.newDictionary())
    fonts.put('F1', font)
    res.put('Font', fonts)

    const stream0 = own(doc.addStream('BT /F1 12 Tf 72 720 Td (KEEP_PAGE_0_TEXT) Tj ET', own(doc.newDictionary())))
    const stream1 = own(doc.addStream('BT /F1 12 Tf 72 720 Td (SECRET_FORM_PAGE_1) Tj ET', own(doc.newDictionary())))
    const stream2 = own(doc.addStream('BT /F1 12 Tf 72 720 Td (SECRET_OUTLINE_PAGE_2) Tj ET', own(doc.newDictionary())))

    // Page 0: Link with /Dest -> page1 (should be cleared), Link with /A /GoTo -> page1 (should be cleared),
    // Link with /A /URI + /Next /GoTo -> page1 (Next should be cleared, URI kept),
    // Link with /Dest -> page0 (should be kept).
    const linkDestToDeleted = own(doc.addObject(own(doc.newDictionary())))
    linkDestToDeleted.put('Type', own(doc.newName('Annot')))
    linkDestToDeleted.put('Subtype', own(doc.newName('Link')))
    linkDestToDeleted.put('Rect', makeRectArray(doc, own, [50, 700, 150, 730]))
    const danglingDest = own(doc.newArray())
    danglingDest.push(page1)
    danglingDest.push(own(doc.newName('Fit')))
    linkDestToDeleted.put('Dest', danglingDest)

    const linkGoToDeleted = own(doc.addObject(own(doc.newDictionary())))
    linkGoToDeleted.put('Type', own(doc.newName('Annot')))
    linkGoToDeleted.put('Subtype', own(doc.newName('Link')))
    linkGoToDeleted.put('Rect', makeRectArray(doc, own, [50, 650, 150, 680]))
    const danglingAction = own(doc.newDictionary())
    danglingAction.put('S', own(doc.newName('GoTo')))
    const danglingActionDest = own(doc.newArray())
    danglingActionDest.push(page1)
    danglingActionDest.push(own(doc.newName('Fit')))
    danglingAction.put('D', danglingActionDest)
    linkGoToDeleted.put('A', danglingAction)

    const linkWithNextChain = own(doc.addObject(own(doc.newDictionary())))
    linkWithNextChain.put('Type', own(doc.newName('Annot')))
    linkWithNextChain.put('Subtype', own(doc.newName('Link')))
    linkWithNextChain.put('Rect', makeRectArray(doc, own, [50, 600, 150, 630]))
    const uriAction = own(doc.newDictionary())
    uriAction.put('S', own(doc.newName('URI')))
    uriAction.put('URI', own(doc.newString('https://example.com')))
    const nextDanglingGoTo = own(doc.newDictionary())
    nextDanglingGoTo.put('S', own(doc.newName('GoTo')))
    const nextDanglingDest = own(doc.newArray())
    nextDanglingDest.push(page1)
    nextDanglingDest.push(own(doc.newName('Fit')))
    nextDanglingGoTo.put('D', nextDanglingDest)
    uriAction.put('Next', nextDanglingGoTo)
    linkWithNextChain.put('A', uriAction)

    const linkDestToKept = own(doc.addObject(own(doc.newDictionary())))
    linkDestToKept.put('Type', own(doc.newName('Annot')))
    linkDestToKept.put('Subtype', own(doc.newName('Link')))
    linkDestToKept.put('Rect', makeRectArray(doc, own, [50, 550, 150, 580]))
    const keptDest = own(doc.newArray())
    keptDest.push(page0)
    keptDest.push(own(doc.newName('Fit')))
    linkDestToKept.put('Dest', keptDest)

    const page0Annots = own(doc.newArray())
    page0Annots.push(linkDestToDeleted)
    page0Annots.push(linkGoToDeleted)
    page0Annots.push(linkWithNextChain)
    page0Annots.push(linkDestToKept)

    // Page 1: AcroForm Widget field
    const widgetPage1 = own(doc.addObject(own(doc.newDictionary())))
    widgetPage1.put('Type', own(doc.newName('Annot')))
    widgetPage1.put('Subtype', own(doc.newName('Widget')))
    widgetPage1.put('FT', own(doc.newName('Tx')))
    widgetPage1.put('T', own(doc.newString('SecretFieldPage1')))
    widgetPage1.put('V', own(doc.newString('SECRET_FIELD_VALUE_1')))
    widgetPage1.put('Rect', makeRectArray(doc, own, [72, 650, 272, 680]))
    widgetPage1.put('P', page1)

    const page1Annots = own(doc.newArray())
    page1Annots.push(widgetPage1)

    for (const [pageObj, streamObj, annotsObj] of [
      [page0, stream0, page0Annots],
      [page1, stream1, page1Annots],
      [page2, stream2, null],
    ] as const) {
      pageObj.put('Type', own(doc.newName('Page')))
      pageObj.put('Parent', rootPages)
      pageObj.put('MediaBox', makeRectArray(doc, own, [0, 0, 612, 792]))
      pageObj.put('Resources', res)
      pageObj.put('Contents', streamObj)
      if (annotsObj !== null) {
        pageObj.put('Annots', annotsObj)
      }
    }

    const rootKids = own(doc.newArray())
    rootKids.push(page0)
    rootKids.push(page1)
    rootKids.push(page2)
    rootPages.put('Type', own(doc.newName('Pages')))
    rootPages.put('Kids', rootKids)
    rootPages.put('Count', own(doc.newInteger(3)))

    // AcroForm referencing widgetPage1 in /Fields and /CO
    const acroForm = own(doc.addObject(own(doc.newDictionary())))
    const fields = own(doc.newArray())
    fields.push(widgetPage1)
    acroForm.put('Fields', fields)
    const co = own(doc.newArray())
    co.push(widgetPage1)
    acroForm.put('CO', co)

    // Outlines referencing page2
    const outlinesRoot = own(doc.addObject(own(doc.newDictionary())))
    const outlineItem = own(doc.addObject(own(doc.newDictionary())))
    outlineItem.put('Title', own(doc.newString('Secret Chapter Page 2')))
    outlineItem.put('Parent', outlinesRoot)
    const outlineDest = own(doc.newArray())
    outlineDest.push(page2)
    outlineDest.push(own(doc.newName('Fit')))
    outlineItem.put('Dest', outlineDest)
    outlinesRoot.put('Type', own(doc.newName('Outlines')))
    outlinesRoot.put('First', outlineItem)
    outlinesRoot.put('Last', outlineItem)
    outlinesRoot.put('Count', own(doc.newInteger(1)))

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

function buildPartialDeleteHierarchicalFormAndOutlinesPdf(): ArrayBuffer {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))

    const rootPages = own(doc.addObject(own(doc.newDictionary())))
    const page0 = own(doc.addObject(own(doc.newDictionary())))
    const page1 = own(doc.addObject(own(doc.newDictionary())))
    const page2 = own(doc.addObject(own(doc.newDictionary())))

    const res = own(doc.newDictionary())
    const fonts = own(doc.newDictionary())
    fonts.put('F1', font)
    res.put('Font', fonts)

    const stream0 = own(doc.addStream('BT /F1 12 Tf 72 720 Td (KEPT_FIRST_PAGE) Tj ET', own(doc.newDictionary())))
    const stream1 = own(doc.addStream('BT /F1 12 Tf 72 720 Td (DELETED_MIDDLE_PAGE) Tj ET', own(doc.newDictionary())))
    const stream2 = own(doc.addStream('BT /F1 12 Tf 72 720 Td (KEPT_LAST_PAGE) Tj ET', own(doc.newDictionary())))

    // Parent field with one widget on page0 (kept) and one widget on page1 (deleted)
    const parentField = own(doc.addObject(own(doc.newDictionary())))
    parentField.put('FT', own(doc.newName('Tx')))
    parentField.put('T', own(doc.newString('GroupField')))

    const childKept = own(doc.addObject(own(doc.newDictionary())))
    childKept.put('Type', own(doc.newName('Annot')))
    childKept.put('Subtype', own(doc.newName('Widget')))
    childKept.put('Parent', parentField)
    childKept.put('Rect', makeRectArray(doc, own, [72, 650, 200, 680]))
    childKept.put('P', page0)

    const childDeleted = own(doc.addObject(own(doc.newDictionary())))
    childDeleted.put('Type', own(doc.newName('Annot')))
    childDeleted.put('Subtype', own(doc.newName('Widget')))
    childDeleted.put('Parent', parentField)
    childDeleted.put('Rect', makeRectArray(doc, own, [72, 650, 200, 680]))
    childDeleted.put('P', page1)

    const parentKids = own(doc.newArray())
    parentKids.push(childKept)
    parentKids.push(childDeleted)
    parentField.put('Kids', parentKids)

    const page0Annots = own(doc.newArray())
    page0Annots.push(childKept)
    const page1Annots = own(doc.newArray())
    page1Annots.push(childDeleted)

    for (const [pageObj, streamObj, annotsObj] of [
      [page0, stream0, page0Annots],
      [page1, stream1, page1Annots],
      [page2, stream2, null],
    ] as const) {
      pageObj.put('Type', own(doc.newName('Page')))
      pageObj.put('Parent', rootPages)
      pageObj.put('MediaBox', makeRectArray(doc, own, [0, 0, 612, 792]))
      pageObj.put('Resources', res)
      pageObj.put('Contents', streamObj)
      if (annotsObj !== null) {
        pageObj.put('Annots', annotsObj)
      }
    }

    const rootKids = own(doc.newArray())
    rootKids.push(page0)
    rootKids.push(page1)
    rootKids.push(page2)
    rootPages.put('Type', own(doc.newName('Pages')))
    rootPages.put('Kids', rootKids)
    rootPages.put('Count', own(doc.newInteger(3)))

    const acroForm = own(doc.addObject(own(doc.newDictionary())))
    const fields = own(doc.newArray())
    fields.push(parentField)
    acroForm.put('Fields', fields)
    const co = own(doc.newArray())
    co.push(parentField)
    co.push(childDeleted)
    acroForm.put('CO', co)

    // Outlines: item0 -> page1 (deleted), item1 -> page2 (kept, remapped to index 1)
    const outlinesRoot = own(doc.addObject(own(doc.newDictionary())))
    const item0 = own(doc.addObject(own(doc.newDictionary())))
    const item1 = own(doc.addObject(own(doc.newDictionary())))
    item0.put('Title', own(doc.newString('Deleted Middle Bookmark')))
    item0.put('Parent', outlinesRoot)
    item0.put('Next', item1)
    const dest0 = own(doc.newArray())
    dest0.push(page1)
    dest0.push(own(doc.newName('Fit')))
    item0.put('Dest', dest0)

    item1.put('Title', own(doc.newString('Kept Last Bookmark')))
    item1.put('Parent', outlinesRoot)
    item1.put('Prev', item0)
    const dest1 = own(doc.newArray())
    dest1.push(page2)
    dest1.push(own(doc.newName('Fit')))
    item1.put('Dest', dest1)

    outlinesRoot.put('Type', own(doc.newName('Outlines')))
    outlinesRoot.put('First', item0)
    outlinesRoot.put('Last', item1)
    outlinesRoot.put('Count', own(doc.newInteger(2)))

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

function testDeletePagesPrunesDanglingAcroFormOutlinesAndLinksWithUndo(): void {
  const bytes = buildDanglingRefsDeletePagesPdf()
  const state = createStateFromBytes('delete-pages-dangling-refs', bytes)
  try {
    assert.equal(state.document.countPages(), 3)
    const initialOutline = state.document.loadOutline() as Array<{ title?: string; page?: number }> | null
    assert.equal(Array.isArray(initialOutline) ? initialOutline.length : 0, 1)

    withOperation(state, 'Delete PDF pages', () => {
      deletePages(state, [1, 2])
    }, 'assemble')

    const saved = saveDocument(state)
    withPdfHandles((own) => {
      const reopened = own(new mupdf.PDFDocument(new Uint8Array(saved.data)))
      assert.equal(reopened.countPages(), 1)
      assert.ok(readPageGeometry(reopened, 0).text.includes('KEEP_PAGE_0_TEXT'))

      // Verify deleted pages' secret text is completely gone from raw bytes and all PDF objects/streams
      const rawBytesText = Buffer.from(new Uint8Array(saved.data)).toString('latin1')
      const allObjectText = collectAllDecompressedPdfText(reopened)
      assert.equal(rawBytesText.includes('SECRET_FORM_PAGE_1'), false, 'raw saved PDF must not contain deleted page 1 text')
      assert.equal(rawBytesText.includes('SECRET_OUTLINE_PAGE_2'), false, 'raw saved PDF must not contain deleted page 2 text')
      assert.equal(allObjectText.includes('SECRET_FORM_PAGE_1'), false, 'decompressed PDF objects must not contain deleted page 1 text')
      assert.equal(allObjectText.includes('SECRET_OUTLINE_PAGE_2'), false, 'decompressed PDF objects must not contain deleted page 2 text')
      assert.equal(allObjectText.includes('SECRET_FIELD_VALUE_1'), false, 'decompressed PDF objects must not contain deleted widget value')

      // Verify /AcroForm and /Outlines are pruned to 0
      const root = own(reopened.getTrailer().get('Root'))
      const acroForm = own(root.get('AcroForm'))
      assert.equal(acroForm.isNull(), true, '/AcroForm should be removed when no fields remain')
      const outlinesObj = own(root.get('Outlines'))
      assert.equal(outlinesObj.isNull(), true, '/Outlines should be removed when no bookmarks remain')
      const reopenedOutline = reopened.loadOutline() as Array<unknown> | null
      assert.equal(Array.isArray(reopenedOutline) ? reopenedOutline.length : 0, 0)

      // Verify page 0 link annotations: dangling /Dest, /A, and /Next cleared; kept /Dest preserved
      const keptPage0Obj = own(reopened.findPage(0))
      const keptPage0Num = keptPage0Obj.asIndirect()
      const annots = own(keptPage0Obj.get('Annots'))
      assert.equal(annots.isArray(), true)
      assert.equal(annots.length, 4)

      const link0 = own(annots.get(0))
      assert.equal(own(link0.get('Dest')).isNull(), true, 'dangling /Dest on page 0 must be deleted')

      const link1 = own(annots.get(1))
      assert.equal(own(link1.get('A')).isNull(), true, 'dangling /A /GoTo on page 0 must be deleted')

      const link2 = own(annots.get(2))
      const link2Action = own(link2.get('A'))
      assert.equal(link2Action.isDictionary(), true, 'valid /URI action should be preserved')
      assert.equal(own(link2Action.get('S')).asName(), 'URI')
      assert.equal(own(link2Action.get('Next')).isNull(), true, 'dangling /Next /GoTo must be deleted')

      const link3 = own(annots.get(3))
      const link3Dest = own(link3.get('Dest'))
      assert.equal(link3Dest.isArray(), true, 'valid /Dest pointing to kept page 0 should be preserved')
      assert.equal(own(link3Dest.get(0)).asIndirect(), keptPage0Num)
    })

    // Undo and verify complete restoration of pages, AcroForm fields, Outlines, and Link /Dest
    undoJournalOperation(state)
    assert.equal(state.document.countPages(), 3)
    assert.ok(readPageGeometry(state.document, 1).text.includes('SECRET_FORM_PAGE_1'))
    assert.ok(readPageGeometry(state.document, 2).text.includes('SECRET_OUTLINE_PAGE_2'))
    const restoredOutline = state.document.loadOutline() as Array<{ title?: string; page?: number }> | null
    assert.equal(Array.isArray(restoredOutline) ? restoredOutline.length : 0, 1)
    assert.equal(restoredOutline?.[0]?.title, 'Secret Chapter Page 2')
    withPdfHandles((own) => {
      const root = own(state.document.getTrailer().get('Root'))
      const acroForm = own(root.get('AcroForm'))
      assert.equal(acroForm.isDictionary(), true, '/AcroForm must be restored on undo')
      const fields = own(acroForm.get('Fields'))
      assert.equal(fields.isArray(), true)
      assert.equal(fields.length, 1)
      const page0Obj = own(state.document.findPage(0))
      const annots = own(page0Obj.get('Annots'))
      const link0 = own(annots.get(0))
      assert.equal(own(link0.get('Dest')).isArray(), true, 'page 0 link /Dest must be restored on undo')
    })
  } finally {
    disposeState(state)
  }
}

function testDeletePagesPreservesKeptHierarchicalFormAndRemappedOutlines(): void {
  const bytes = buildPartialDeleteHierarchicalFormAndOutlinesPdf()
  const state = createStateFromBytes('delete-pages-partial-preserve', bytes)
  try {
    withOperation(state, 'Delete PDF pages', () => {
      deletePages(state, [1])
    }, 'assemble')

    const saved = saveDocument(state)
    withPdfHandles((own) => {
      const reopened = own(new mupdf.PDFDocument(new Uint8Array(saved.data)))
      assert.equal(reopened.countPages(), 2)
      assert.ok(readPageGeometry(reopened, 0).text.includes('KEPT_FIRST_PAGE'))
      assert.ok(readPageGeometry(reopened, 1).text.includes('KEPT_LAST_PAGE'))

      const allObjectText = collectAllDecompressedPdfText(reopened)
      assert.equal(allObjectText.includes('DELETED_MIDDLE_PAGE'), false)

      // Parent field preserved with only the kept child widget; /CO retains parentField only
      const root = own(reopened.getTrailer().get('Root'))
      const acroForm = own(root.get('AcroForm'))
      assert.equal(acroForm.isDictionary(), true)
      const fields = own(acroForm.get('Fields'))
      assert.equal(fields.isArray(), true)
      assert.equal(fields.length, 1)
      const parentField = own(fields.get(0))
      const kids = own(parentField.get('Kids'))
      assert.equal(kids.isArray(), true)
      assert.equal(kids.length, 1)
      const co = own(acroForm.get('CO'))
      assert.equal(co.isArray(), true)
      assert.equal(co.length, 1)
      assert.equal(own(co.get(0)).asIndirect(), parentField.asIndirect())

      // Outline keeps only the bookmark for old page 2, remapped to new page 1
      const outline = reopened.loadOutline() as Array<{ title?: string; page?: number }> | null
      assert.equal(Array.isArray(outline), true)
      assert.equal(outline?.length, 1)
      assert.equal(outline?.[0]?.title, 'Kept Last Bookmark')
      assert.equal(outline?.[0]?.page, 1)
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
  testDeletePagesPrunesDanglingAcroFormOutlinesAndLinksWithUndo()
  testDeletePagesPreservesKeptHierarchicalFormAndRemappedOutlines()
  console.log('test-pdf-page-organization: all inherited attribute materialization, blank-page CropBox, and deletePages dangling-ref cleanup checks passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
