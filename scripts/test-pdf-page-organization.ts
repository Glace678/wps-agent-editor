import assert from 'node:assert/strict'
import { initializeMuPdf, mupdf, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { openResult } from '../src/lightweight-office/pdf/mupdf-annotations'
import { saveDocument } from '../src/lightweight-office/pdf/mupdf-content'
import { insertBlankPage, reorderPages, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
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

async function main(): Promise<void> {
  await initializeMuPdf()
  testCrossSubtreeReorderPreservesInheritedAttributes()
  testReverseInheritanceBlocksTargetCropBoxAndRotate()
  testInsertBlankPageWithInheritedCropBox()
  console.log('test-pdf-page-organization: all inherited attribute materialization and blank-page CropBox checks passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
