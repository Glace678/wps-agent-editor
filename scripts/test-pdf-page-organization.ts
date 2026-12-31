import assert from 'node:assert/strict'
import { initializeMuPdf, mupdf, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { openResult } from '../src/lightweight-office/pdf/mupdf-annotations'
import { loadOutline, loadPageLinks, saveDocument } from '../src/lightweight-office/pdf/mupdf-content'
import { deletePages, insertBlankPage, reorderPages, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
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

function countPageTypeObjects(doc: InstanceType<typeof mupdf.PDFDocument>): number {
  const total = doc.countObjects()
  let pageObjCount = 0
  for (let objNum = 1; objNum < total; objNum += 1) {
    withPdfHandles((own) => {
      const obj = own(doc.newIndirect(objNum))
      if (!obj.isDictionary()) {
        return
      }
      const typeObj = own(obj.get('Type'))
      if (typeObj.isName() && typeObj.asName() === 'Page') {
        pageObjCount += 1
      }
    })
  }
  return pageObjCount
}

function scanAllObjectsForSubstring(
  doc: InstanceType<typeof mupdf.PDFDocument>,
  needle: string,
): number[] {
  const total = doc.countObjects()
  const hits: number[] = []
  const decoder = new TextDecoder('latin1')
  for (let objNum = 1; objNum < total; objNum += 1) {
    const matched = withPdfHandles((own) => {
      const obj = own(doc.newIndirect(objNum))
      if (obj.isNull()) {
        return false
      }
      if (obj.toString(false).includes(needle)) {
        return true
      }
      if (obj.isStream()) {
        const streamBuf = own(obj.readStream())
        const decoded = decoder.decode(streamBuf.asUint8Array())
        if (decoded.includes(needle)) {
          return true
        }
      }
      return false
    })
    if (matched) {
      hits.push(objNum)
    }
  }
  return hits
}

function addTextPage(
  doc: InstanceType<typeof mupdf.PDFDocument>,
  own: <V extends { destroy(): void }>(handle: V) => V,
  fontRef: InstanceType<typeof mupdf.PDFObject>,
  text: string,
): InstanceType<typeof mupdf.PDFObject> {
  const resources = own(doc.newDictionary())
  const fonts = own(doc.newDictionary())
  fonts.put('F1', fontRef)
  resources.put('Font', fonts)
  const pageObj = own(doc.addPage([0, 0, 400, 600], 0, resources, `BT /F1 12 Tf 40 500 Td (${text}) Tj ET`))
  doc.insertPage(-1, pageObj)
  return pageObj
}

function testDeletePagesPrunesOutlinesAndPreservesNestedGroups(): void {
  const bytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    const page0 = addTextPage(doc, own, font, 'KEEP_PAGE_ZERO')
    const page1 = addTextPage(doc, own, font, 'SECRET_DELETED_PAGE_ONE_TEXT')
    const page2 = addTextPage(doc, own, font, 'KEEP_PAGE_TWO')

    const outlines = own(doc.addObject(own(doc.newDictionary())))
    const parentGroup = own(doc.addObject(own(doc.newDictionary())))
    const childKept = own(doc.addObject(own(doc.newDictionary())))
    const deletedLeaf = own(doc.addObject(own(doc.newDictionary())))
    const styledKept = own(doc.addObject(own(doc.newDictionary())))

    const parentDest = own(doc.newArray())
    parentDest.push(page1)
    parentDest.push(own(doc.newName('Fit')))
    parentGroup.put('Title', own(doc.newString('Parent Group')))
    parentGroup.put('Parent', outlines)
    parentGroup.put('Next', deletedLeaf)
    parentGroup.put('First', childKept)
    parentGroup.put('Last', childKept)
    parentGroup.put('Count', own(doc.newInteger(1)))
    parentGroup.put('Dest', parentDest)

    const childDest = own(doc.newArray())
    childDest.push(page2)
    childDest.push(own(doc.newName('Fit')))
    childKept.put('Title', own(doc.newString('Child Kept')))
    childKept.put('Parent', parentGroup)
    childKept.put('Dest', childDest)

    const leafDest = own(doc.newArray())
    leafDest.push(page1)
    leafDest.push(own(doc.newName('Fit')))
    deletedLeaf.put('Title', own(doc.newString('Deleted Leaf')))
    deletedLeaf.put('Parent', outlines)
    deletedLeaf.put('Prev', parentGroup)
    deletedLeaf.put('Next', styledKept)
    deletedLeaf.put('Dest', leafDest)

    const styledDest = own(doc.newArray())
    styledDest.push(page0)
    styledDest.push(own(doc.newName('XYZ')))
    styledDest.push(own(doc.newReal(10)))
    styledDest.push(own(doc.newReal(20)))
    styledDest.push(own(doc.newReal(1.5)))
    const colorArr = own(doc.newArray())
    colorArr.push(own(doc.newReal(0.8)))
    colorArr.push(own(doc.newReal(0.1)))
    colorArr.push(own(doc.newReal(0.2)))
    styledKept.put('Title', own(doc.newString('Styled Kept')))
    styledKept.put('Parent', outlines)
    styledKept.put('Prev', deletedLeaf)
    styledKept.put('Dest', styledDest)
    styledKept.put('C', colorArr)
    styledKept.put('F', own(doc.newInteger(2)))

    outlines.put('Type', own(doc.newName('Outlines')))
    outlines.put('First', parentGroup)
    outlines.put('Last', styledKept)
    outlines.put('Count', own(doc.newInteger(4)))

    const root = own(own(doc.getTrailer()).get('Root'))
    root.put('Outlines', outlines)

    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array()).buffer
  })

  const state = createStateFromBytes('delete-outlines', bytes)
  try {
    withOperation(state, 'Delete PDF pages', () => {
      deletePages(state, [1])
    })

    const liveOutline = loadOutline(state)
    assert.equal(liveOutline.length, 2)
    assert.equal(liveOutline[0]!.title, 'Parent Group')
    assert.equal(liveOutline[0]!.pageIndex, null)
    assert.equal(liveOutline[0]!.children.length, 1)
    assert.equal(liveOutline[0]!.children[0]!.title, 'Child Kept')
    assert.equal(liveOutline[0]!.children[0]!.pageIndex, 1)
    assert.equal(liveOutline[1]!.title, 'Styled Kept')
    assert.equal(liveOutline[1]!.pageIndex, 0)

    const saved = saveDocument(state)
    const reopenedState = createStateFromBytes('delete-outlines-reopened', saved.data)
    try {
      assert.equal(reopenedState.document.countPages(), 2)
      assert.equal(countPageTypeObjects(reopenedState.document), 2)
      assert.deepEqual(
        scanAllObjectsForSubstring(reopenedState.document, 'SECRET_DELETED_PAGE_ONE_TEXT'),
        [],
      )

      const savedOutline = loadOutline(reopenedState)
      assert.equal(savedOutline.length, 2)
      assert.equal(savedOutline[0]!.title, 'Parent Group')
      assert.equal(savedOutline[0]!.pageIndex, null)
      assert.equal(savedOutline[0]!.children[0]!.title, 'Child Kept')
      assert.equal(savedOutline[0]!.children[0]!.pageIndex, 1)
      assert.equal(savedOutline[1]!.title, 'Styled Kept')
      assert.equal(savedOutline[1]!.pageIndex, 0)

      withPdfHandles((own) => {
        const root = own(own(reopenedState.document.getTrailer()).get('Root'))
        const outlines = own(root.get('Outlines'))
        const first = own(outlines.get('First'))
        assert.equal(own(first.get('Dest')).isNull(), true)
        assert.equal(own(first.get('A')).isNull(), true)
        const second = own(first.get('Next'))
        const color = own(second.get('C'))
        assert.equal(color.isArray(), true)
        assert.equal(color.length, 3)
        const dest = own(second.get('Dest'))
        assert.equal(dest.isArray(), true)
        assert.equal(own(dest.get(1)).asName(), 'XYZ')
      })
    } finally {
      disposeState(reopenedState)
    }
  } finally {
    disposeState(state)
  }
}

function testDeletePagesPrunesAcroFormFieldsAndCo(): void {
  const bytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    const page0 = addTextPage(doc, own, font, 'KEEP_FORM_PAGE')
    const page1 = addTextPage(doc, own, font, 'DELETED_FORM_PAGE_SECRET')

    const secretField = own(doc.addObject(own(doc.newDictionary())))
    secretField.put('Type', own(doc.newName('Annot')))
    secretField.put('Subtype', own(doc.newName('Widget')))
    secretField.put('FT', own(doc.newName('Tx')))
    secretField.put('T', own(doc.newString('SecretSSN')))
    secretField.put('V', own(doc.newString('123-45-6789')))
    secretField.put('Rect', makeRectArray(doc, own, [20, 20, 180, 50]))
    secretField.put('P', page1)

    const keptField = own(doc.addObject(own(doc.newDictionary())))
    keptField.put('Type', own(doc.newName('Annot')))
    keptField.put('Subtype', own(doc.newName('Widget')))
    keptField.put('FT', own(doc.newName('Tx')))
    keptField.put('T', own(doc.newString('KeptField')))
    keptField.put('V', own(doc.newString('SAFE_VALUE')))
    keptField.put('Rect', makeRectArray(doc, own, [20, 60, 180, 90]))
    keptField.put('P', page0)

    const sharedParent = own(doc.addObject(own(doc.newDictionary())))
    const widgetKept = own(doc.addObject(own(doc.newDictionary())))
    const widgetDeleted = own(doc.addObject(own(doc.newDictionary())))

    widgetKept.put('Type', own(doc.newName('Annot')))
    widgetKept.put('Subtype', own(doc.newName('Widget')))
    widgetKept.put('Parent', sharedParent)
    widgetKept.put('Rect', makeRectArray(doc, own, [20, 100, 180, 130]))
    widgetKept.put('P', page0)

    widgetDeleted.put('Type', own(doc.newName('Annot')))
    widgetDeleted.put('Subtype', own(doc.newName('Widget')))
    widgetDeleted.put('Parent', sharedParent)
    widgetDeleted.put('Rect', makeRectArray(doc, own, [20, 100, 180, 130]))
    widgetDeleted.put('P', page1)

    const sharedKids = own(doc.newArray())
    sharedKids.push(widgetKept)
    sharedKids.push(widgetDeleted)
    sharedParent.put('FT', own(doc.newName('Tx')))
    sharedParent.put('T', own(doc.newString('SharedGroup')))
    sharedParent.put('V', own(doc.newString('SHARED_VALUE')))
    sharedParent.put('Kids', sharedKids)

    const docHiddenField = own(doc.addObject(own(doc.newDictionary())))
    docHiddenField.put('FT', own(doc.newName('Tx')))
    docHiddenField.put('T', own(doc.newString('DocHiddenField')))
    docHiddenField.put('V', own(doc.newString('DOC_LOGIC_VALUE')))

    const page0Annots = own(doc.newArray())
    page0Annots.push(keptField)
    page0Annots.push(widgetKept)
    page0.put('Annots', page0Annots)

    const page1Annots = own(doc.newArray())
    page1Annots.push(secretField)
    page1Annots.push(widgetDeleted)
    page1.put('Annots', page1Annots)

    const fields = own(doc.newArray())
    fields.push(secretField)
    fields.push(sharedParent)
    fields.push(keptField)
    fields.push(docHiddenField)

    const co = own(doc.newArray())
    co.push(secretField)
    co.push(sharedParent)
    co.push(keptField)

    const acroForm = own(doc.addObject(own(doc.newDictionary())))
    acroForm.put('Fields', fields)
    acroForm.put('CO', co)
    acroForm.put('DA', own(doc.newString('/Helv 12 Tf 0 g')))

    const root = own(own(doc.getTrailer()).get('Root'))
    root.put('AcroForm', acroForm)

    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array()).buffer
  })

  const state = createStateFromBytes('delete-acroform', bytes)
  try {
    withOperation(state, 'Delete PDF pages', () => {
      deletePages(state, [1])
    })

    const saved = saveDocument(state)
    const reopenedState = createStateFromBytes('delete-acroform-reopened', saved.data)
    try {
      assert.equal(reopenedState.document.countPages(), 1)
      assert.equal(countPageTypeObjects(reopenedState.document), 1)
      assert.deepEqual(scanAllObjectsForSubstring(reopenedState.document, '123-45-6789'), [])
      assert.deepEqual(scanAllObjectsForSubstring(reopenedState.document, 'SecretSSN'), [])
      assert.deepEqual(scanAllObjectsForSubstring(reopenedState.document, 'DELETED_FORM_PAGE_SECRET'), [])

      withPdfHandles((own) => {
        const root = own(own(reopenedState.document.getTrailer()).get('Root'))
        const acroForm = own(root.get('AcroForm'))
        assert.equal(acroForm.isDictionary(), true)
        assert.equal(own(acroForm.get('DA')).asString(), '/Helv 12 Tf 0 g')

        const fields = own(acroForm.get('Fields'))
        assert.equal(fields.isArray(), true)
        assert.equal(fields.length, 3)

        const names: string[] = []
        for (let i = 0; i < fields.length; i += 1) {
          const field = own(fields.get(i))
          const name = own(field.get('T')).asString()
          names.push(name)
          if (name === 'SharedGroup') {
            const kids = own(field.get('Kids'))
            assert.equal(kids.isArray(), true)
            assert.equal(kids.length, 1)
          }
          if (name === 'DocHiddenField') {
            assert.equal(own(field.get('V')).asString(), 'DOC_LOGIC_VALUE')
          }
        }
        assert.deepEqual(names, ['SharedGroup', 'KeptField', 'DocHiddenField'])

        const co = own(acroForm.get('CO'))
        assert.equal(co.isArray(), true)
        assert.equal(co.length, 2)
        assert.equal(own(own(co.get(0)).get('T')).asString(), 'SharedGroup')
        assert.equal(own(own(co.get(1)).get('T')).asString(), 'KeptField')
      })
    } finally {
      disposeState(reopenedState)
    }
  } finally {
    disposeState(state)
  }
}

function testDeletePagesPrunesDanglingPageLinks(): void {
  const bytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    const page0 = addTextPage(doc, own, font, 'LINK_HOST_PAGE')
    const page1 = addTextPage(doc, own, font, 'DELETED_LINK_TARGET_SECRET')
    const page2 = addTextPage(doc, own, font, 'KEPT_LINK_TARGET_PAGE')

    const danglingDestLink = own(doc.addObject(own(doc.newDictionary())))
    const danglingDest = own(doc.newArray())
    danglingDest.push(page1)
    danglingDest.push(own(doc.newName('Fit')))
    danglingDestLink.put('Type', own(doc.newName('Annot')))
    danglingDestLink.put('Subtype', own(doc.newName('Link')))
    danglingDestLink.put('Rect', makeRectArray(doc, own, [20, 400, 120, 430]))
    danglingDestLink.put('Dest', danglingDest)

    const danglingGoToLink = own(doc.addObject(own(doc.newDictionary())))
    const goToAction = own(doc.newDictionary())
    const goToDest = own(doc.newArray())
    goToDest.push(page1)
    goToDest.push(own(doc.newName('Fit')))
    goToAction.put('S', own(doc.newName('GoTo')))
    goToAction.put('D', goToDest)
    danglingGoToLink.put('Type', own(doc.newName('Annot')))
    danglingGoToLink.put('Subtype', own(doc.newName('Link')))
    danglingGoToLink.put('Rect', makeRectArray(doc, own, [20, 350, 120, 380]))
    danglingGoToLink.put('A', goToAction)

    const keptInternalLink = own(doc.addObject(own(doc.newDictionary())))
    const keptDest = own(doc.newArray())
    keptDest.push(page2)
    keptDest.push(own(doc.newName('Fit')))
    keptInternalLink.put('Type', own(doc.newName('Annot')))
    keptInternalLink.put('Subtype', own(doc.newName('Link')))
    keptInternalLink.put('Rect', makeRectArray(doc, own, [20, 300, 120, 330]))
    keptInternalLink.put('Dest', keptDest)

    const externalLink = own(doc.addObject(own(doc.newDictionary())))
    const uriAction = own(doc.newDictionary())
    uriAction.put('S', own(doc.newName('URI')))
    uriAction.put('URI', own(doc.newString('https://example.com/kept')))
    externalLink.put('Type', own(doc.newName('Annot')))
    externalLink.put('Subtype', own(doc.newName('Link')))
    externalLink.put('Rect', makeRectArray(doc, own, [20, 250, 120, 280]))
    externalLink.put('A', uriAction)

    const waeNote = own(doc.addObject(own(doc.newDictionary())))
    const waeMeta = own(doc.newDictionary())
    waeMeta.put('id', own(doc.newString('wae-note-1')))
    waeNote.put('Type', own(doc.newName('Annot')))
    waeNote.put('Subtype', own(doc.newName('Text')))
    waeNote.put('Rect', makeRectArray(doc, own, [20, 200, 60, 240]))
    waeNote.put('WAE', waeMeta)

    const annots = own(doc.newArray())
    annots.push(danglingDestLink)
    annots.push(danglingGoToLink)
    annots.push(keptInternalLink)
    annots.push(externalLink)
    annots.push(waeNote)
    page0.put('Annots', annots)

    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array()).buffer
  })

  const state = createStateFromBytes('delete-links', bytes)
  try {
    withOperation(state, 'Delete PDF pages', () => {
      deletePages(state, [1])
    })

    const liveLinks = loadPageLinks(state, 0)
    assert.equal(liveLinks.length, 2)
    assert.equal(liveLinks[0]!.kind, 'internal')
    if (liveLinks[0]!.kind === 'internal') {
      assert.equal(liveLinks[0]!.pageIndex, 1)
    }
    assert.equal(liveLinks[1]!.kind, 'external')
    if (liveLinks[1]!.kind === 'external') {
      assert.equal(liveLinks[1]!.url, 'https://example.com/kept')
    }

    const saved = saveDocument(state)
    const reopenedState = createStateFromBytes('delete-links-reopened', saved.data)
    try {
      assert.equal(reopenedState.document.countPages(), 2)
      assert.equal(countPageTypeObjects(reopenedState.document), 2)
      assert.deepEqual(
        scanAllObjectsForSubstring(reopenedState.document, 'DELETED_LINK_TARGET_SECRET'),
        [],
      )

      const savedLinks = loadPageLinks(reopenedState, 0)
      assert.equal(savedLinks.length, 2)
      assert.equal(savedLinks[0]!.kind, 'internal')
      assert.equal(savedLinks[1]!.kind, 'external')

      withPdfHandles((own) => {
        const page0Obj = own(reopenedState.document.findPage(0))
        const annots = own(page0Obj.get('Annots'))
        assert.equal(annots.isArray(), true)
        assert.equal(annots.length, 3)
        const third = own(annots.get(2))
        assert.equal(own(third.get('Subtype')).asName(), 'Text')
        assert.equal(own(third.get('WAE', 'id')).asString(), 'wae-note-1')
      })
    } finally {
      disposeState(reopenedState)
    }
  } finally {
    disposeState(state)
  }
}

function testDeletePagesPrunesNamedDestsAndOpenAction(): void {
  const bytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    const page0 = addTextPage(doc, own, font, 'NAMED_DEST_KEEP_0')
    const page1 = addTextPage(doc, own, font, 'NAMED_DEST_SECRET_1')
    addTextPage(doc, own, font, 'NAMED_DEST_KEEP_2')

    const destA = own(doc.newArray())
    destA.push(page0)
    destA.push(own(doc.newName('Fit')))
    const destBVal = own(doc.newDictionary())
    const destBArr = own(doc.newArray())
    destBArr.push(page1)
    destBArr.push(own(doc.newName('Fit')))
    destBVal.put('D', destBArr)

    const kid1Names = own(doc.newArray())
    kid1Names.push(own(doc.newString('dest_a_keep')))
    kid1Names.push(destA)
    kid1Names.push(own(doc.newString('dest_b_del')))
    kid1Names.push(destBVal)
    const kid1Limits = own(doc.newArray())
    kid1Limits.push(own(doc.newString('dest_a_keep')))
    kid1Limits.push(own(doc.newString('dest_b_del')))
    const kid1 = own(doc.addObject(own(doc.newDictionary())))
    kid1.put('Names', kid1Names)
    kid1.put('Limits', kid1Limits)

    const destC = own(doc.newArray())
    destC.push(page1)
    destC.push(own(doc.newName('Fit')))
    const destD = own(doc.newArray())
    destD.push(page1)
    destD.push(own(doc.newName('Fit')))
    const kid2Names = own(doc.newArray())
    kid2Names.push(own(doc.newString('dest_c_del')))
    kid2Names.push(destC)
    kid2Names.push(own(doc.newString('dest_d_del')))
    kid2Names.push(destD)
    const kid2Limits = own(doc.newArray())
    kid2Limits.push(own(doc.newString('dest_c_del')))
    kid2Limits.push(own(doc.newString('dest_d_del')))
    const kid2 = own(doc.addObject(own(doc.newDictionary())))
    kid2.put('Names', kid2Names)
    kid2.put('Limits', kid2Limits)

    const destsTreeKids = own(doc.newArray())
    destsTreeKids.push(kid1)
    destsTreeKids.push(kid2)
    const destsTree = own(doc.addObject(own(doc.newDictionary())))
    destsTree.put('Kids', destsTreeKids)

    const namesDict = own(doc.newDictionary())
    namesDict.put('Dests', destsTree)

    const openAction = own(doc.newDictionary())
    openAction.put('S', own(doc.newName('GoTo')))
    openAction.put('D', own(doc.newString('dest_b_del')))

    const outlines = own(doc.addObject(own(doc.newDictionary())))
    const itemDel = own(doc.addObject(own(doc.newDictionary())))
    const itemKeep = own(doc.addObject(own(doc.newDictionary())))
    itemDel.put('Title', own(doc.newString('Named Deleted')))
    itemDel.put('Parent', outlines)
    itemDel.put('Next', itemKeep)
    itemDel.put('Dest', own(doc.newString('dest_c_del')))
    itemKeep.put('Title', own(doc.newString('Named Kept')))
    itemKeep.put('Parent', outlines)
    itemKeep.put('Prev', itemDel)
    itemKeep.put('Dest', own(doc.newString('dest_a_keep')))
    outlines.put('Type', own(doc.newName('Outlines')))
    outlines.put('First', itemDel)
    outlines.put('Last', itemKeep)
    outlines.put('Count', own(doc.newInteger(2)))

    const namedLink1 = own(doc.addObject(own(doc.newDictionary())))
    const namedAction1 = own(doc.newDictionary())
    namedAction1.put('S', own(doc.newName('GoTo')))
    namedAction1.put('D', own(doc.newString('dest_b_del')))
    namedLink1.put('Type', own(doc.newName('Annot')))
    namedLink1.put('Subtype', own(doc.newName('Link')))
    namedLink1.put('Rect', makeRectArray(doc, own, [20, 300, 120, 330]))
    namedLink1.put('A', namedAction1)

    const page0Annots = own(doc.newArray())
    page0Annots.push(namedLink1)
    page0.put('Annots', page0Annots)

    const root = own(own(doc.getTrailer()).get('Root'))
    root.put('Names', namesDict)
    root.put('OpenAction', openAction)
    root.put('Outlines', outlines)

    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array()).buffer
  })

  const state = createStateFromBytes('delete-named-dests', bytes)
  try {
    withOperation(state, 'Delete PDF pages', () => {
      deletePages(state, [1])
    })

    const saved = saveDocument(state)
    const reopenedState = createStateFromBytes('delete-named-dests-reopened', saved.data)
    try {
      assert.equal(reopenedState.document.countPages(), 2)
      assert.equal(countPageTypeObjects(reopenedState.document), 2)
      assert.deepEqual(
        scanAllObjectsForSubstring(reopenedState.document, 'NAMED_DEST_SECRET_1'),
        [],
      )

      const outline = loadOutline(reopenedState)
      assert.equal(outline.length, 1)
      assert.equal(outline[0]!.title, 'Named Kept')
      assert.equal(outline[0]!.pageIndex, 0)
      assert.deepEqual(loadPageLinks(reopenedState, 0), [])

      withPdfHandles((own) => {
        const root = own(own(reopenedState.document.getTrailer()).get('Root'))
        assert.equal(own(root.get('OpenAction')).isNull(), true)

        const destsTree = own(root.get('Names', 'Dests'))
        const kids = own(destsTree.get('Kids'))
        assert.equal(kids.isArray(), true)
        assert.equal(kids.length, 1)
        const survivingKid = own(kids.get(0))
        const limits = own(survivingKid.get('Limits'))
        assert.equal(limits.isArray(), true)
        assert.equal(own(limits.get(0)).asString(), 'dest_a_keep')
        assert.equal(own(limits.get(1)).asString(), 'dest_a_keep')

        const page0Obj = own(reopenedState.document.findPage(0))
        assert.equal(own(page0Obj.get('Annots')).isNull(), true)
      })
    } finally {
      disposeState(reopenedState)
    }
  } finally {
    disposeState(state)
  }

  // Also verify PDF 1.1 /Root /Dests dictionary pruning with direct OpenAction.
  const legacyBytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    const page0 = addTextPage(doc, own, font, 'LEGACY_DEST_KEEP_0')
    const page1 = addTextPage(doc, own, font, 'LEGACY_DEST_SECRET_1')

    const legacyDests = own(doc.newDictionary())
    const legacyDelArr = own(doc.newArray())
    legacyDelArr.push(page1)
    legacyDelArr.push(own(doc.newName('Fit')))
    const legacyKeepArr = own(doc.newArray())
    legacyKeepArr.push(page0)
    legacyKeepArr.push(own(doc.newName('Fit')))
    legacyDests.put('legacy_del', legacyDelArr)
    legacyDests.put('legacy_keep', legacyKeepArr)

    const directOpenAction = own(doc.newArray())
    directOpenAction.push(page1)
    directOpenAction.push(own(doc.newName('Fit')))

    const namedLink = own(doc.addObject(own(doc.newDictionary())))
    namedLink.put('Type', own(doc.newName('Annot')))
    namedLink.put('Subtype', own(doc.newName('Link')))
    namedLink.put('Rect', makeRectArray(doc, own, [20, 240, 120, 270]))
    namedLink.put('Dest', own(doc.newName('legacy_del')))
    const page0Annots = own(doc.newArray())
    page0Annots.push(namedLink)
    page0.put('Annots', page0Annots)

    const root = own(own(doc.getTrailer()).get('Root'))
    root.put('Dests', legacyDests)
    root.put('OpenAction', directOpenAction)

    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array()).buffer
  })

  const legacyState = createStateFromBytes('delete-legacy-dests', legacyBytes)
  try {
    withOperation(legacyState, 'Delete PDF pages', () => {
      deletePages(legacyState, [1])
    })
    const saved = saveDocument(legacyState)
    const reopened = createStateFromBytes('delete-legacy-dests-reopened', saved.data)
    try {
      assert.equal(reopened.document.countPages(), 1)
      assert.equal(countPageTypeObjects(reopened.document), 1)
      assert.deepEqual(scanAllObjectsForSubstring(reopened.document, 'LEGACY_DEST_SECRET_1'), [])
      assert.deepEqual(loadPageLinks(reopened, 0), [])
      withPdfHandles((own) => {
        const root = own(own(reopened.document.getTrailer()).get('Root'))
        assert.equal(own(root.get('OpenAction')).isNull(), true)
        const legacyDests = own(root.get('Dests'))
        assert.equal(own(legacyDests.get('legacy_del')).isNull(), true)
        assert.equal(own(legacyDests.get('legacy_keep')).isArray(), true)
      })
    } finally {
      disposeState(reopened)
    }
  } finally {
    disposeState(legacyState)
  }
}

function testDeletePagesUndoRedoAtomicity(): void {
  const bytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    const page0 = addTextPage(doc, own, font, 'UNDO_KEEP_PAGE_0')
    const page1 = addTextPage(doc, own, font, 'UNDO_SECRET_PAGE_1')

    const outlines = own(doc.addObject(own(doc.newDictionary())))
    const item0 = own(doc.addObject(own(doc.newDictionary())))
    const item1 = own(doc.addObject(own(doc.newDictionary())))
    const d0 = own(doc.newArray())
    d0.push(page0)
    d0.push(own(doc.newName('Fit')))
    const d1 = own(doc.newArray())
    d1.push(page1)
    d1.push(own(doc.newName('Fit')))
    item0.put('Title', own(doc.newString('Intro')))
    item0.put('Parent', outlines)
    item0.put('Next', item1)
    item0.put('Dest', d0)
    item1.put('Title', own(doc.newString('Confidential')))
    item1.put('Parent', outlines)
    item1.put('Prev', item0)
    item1.put('Dest', d1)
    outlines.put('Type', own(doc.newName('Outlines')))
    outlines.put('First', item0)
    outlines.put('Last', item1)
    outlines.put('Count', own(doc.newInteger(2)))

    const linkToPage1 = own(doc.addObject(own(doc.newDictionary())))
    const linkDest = own(doc.newArray())
    linkDest.push(page1)
    linkDest.push(own(doc.newName('Fit')))
    linkToPage1.put('Type', own(doc.newName('Annot')))
    linkToPage1.put('Subtype', own(doc.newName('Link')))
    linkToPage1.put('Rect', makeRectArray(doc, own, [20, 300, 140, 330]))
    linkToPage1.put('Dest', linkDest)
    const p0Annots = own(doc.newArray())
    p0Annots.push(linkToPage1)
    page0.put('Annots', p0Annots)

    const secretField = own(doc.addObject(own(doc.newDictionary())))
    secretField.put('Type', own(doc.newName('Annot')))
    secretField.put('Subtype', own(doc.newName('Widget')))
    secretField.put('FT', own(doc.newName('Tx')))
    secretField.put('T', own(doc.newString('SecretSSN')))
    secretField.put('V', own(doc.newString('123-45-6789')))
    secretField.put('Rect', makeRectArray(doc, own, [20, 40, 160, 70]))
    secretField.put('P', page1)
    const p1Annots = own(doc.newArray())
    p1Annots.push(secretField)
    page1.put('Annots', p1Annots)

    const fields = own(doc.newArray())
    fields.push(secretField)
    const acroForm = own(doc.addObject(own(doc.newDictionary())))
    acroForm.put('Fields', fields)

    const root = own(own(doc.getTrailer()).get('Root'))
    root.put('Outlines', outlines)
    root.put('AcroForm', acroForm)

    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array()).buffer
  })

  const state = createStateFromBytes('delete-undo-redo', bytes)
  try {
    withOperation(state, 'Delete PDF pages', () => {
      deletePages(state, [1])
    })

    assert.equal(state.document.countPages(), 1)
    assert.equal(loadOutline(state).length, 1)
    assert.equal(loadOutline(state)[0]!.title, 'Intro')
    assert.equal(loadPageLinks(state, 0).length, 0)

    assert.equal(state.document.canUndo(), true)
    state.document.undo()

    assert.equal(state.document.countPages(), 2)
    assert.ok(readPageGeometry(state.document, 1).text.includes('UNDO_SECRET_PAGE_1'))
    const undoneOutline = loadOutline(state)
    assert.equal(undoneOutline.length, 2)
    assert.equal(undoneOutline[1]!.title, 'Confidential')
    assert.equal(undoneOutline[1]!.pageIndex, 1)
    const undoneLinks = loadPageLinks(state, 0)
    assert.equal(undoneLinks.length, 1)
    assert.equal(undoneLinks[0]!.kind, 'internal')
    withPdfHandles((own) => {
      const root = own(own(state.document.getTrailer()).get('Root'))
      const fields = own(root.get('AcroForm', 'Fields'))
      assert.equal(fields.isArray(), true)
      assert.equal(fields.length, 1)
      assert.equal(own(own(fields.get(0)).get('V')).asString(), '123-45-6789')
    })

    assert.equal(state.document.canRedo(), true)
    state.document.redo()

    assert.equal(state.document.countPages(), 1)
    assert.equal(loadOutline(state).length, 1)
    assert.equal(loadPageLinks(state, 0).length, 0)

    const saved = saveDocument(state)
    const reopenedState = createStateFromBytes('delete-undo-redo-reopened', saved.data)
    try {
      assert.equal(reopenedState.document.countPages(), 1)
      assert.equal(countPageTypeObjects(reopenedState.document), 1)
      assert.deepEqual(scanAllObjectsForSubstring(reopenedState.document, 'UNDO_SECRET_PAGE_1'), [])
      assert.deepEqual(scanAllObjectsForSubstring(reopenedState.document, '123-45-6789'), [])
    } finally {
      disposeState(reopenedState)
    }
  } finally {
    disposeState(state)
  }
}

function testDeletePagesEncryptedPdfCompatibility(): void {
  const userPwd = 'user-secret-123'
  const ownerPwd = 'owner-secret-456'
  const encryptedBytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    const page0 = addTextPage(doc, own, font, 'ENCRYPTED_KEEP_PAGE_0')
    const page1 = addTextPage(doc, own, font, 'ENCRYPTED_SECRET_PAGE_1')

    const outlines = own(doc.addObject(own(doc.newDictionary())))
    const itemDel = own(doc.addObject(own(doc.newDictionary())))
    const destDel = own(doc.newArray())
    destDel.push(page1)
    destDel.push(own(doc.newName('Fit')))
    itemDel.put('Title', own(doc.newString('Encrypted Secret')))
    itemDel.put('Parent', outlines)
    itemDel.put('Dest', destDel)
    outlines.put('Type', own(doc.newName('Outlines')))
    outlines.put('First', itemDel)
    outlines.put('Last', itemDel)
    outlines.put('Count', own(doc.newInteger(1)))

    const linkDel = own(doc.addObject(own(doc.newDictionary())))
    const linkDest = own(doc.newArray())
    linkDest.push(page1)
    linkDest.push(own(doc.newName('Fit')))
    linkDel.put('Type', own(doc.newName('Annot')))
    linkDel.put('Subtype', own(doc.newName('Link')))
    linkDel.put('Rect', makeRectArray(doc, own, [20, 300, 120, 330]))
    linkDel.put('Dest', linkDest)
    const p0Annots = own(doc.newArray())
    p0Annots.push(linkDel)
    page0.put('Annots', p0Annots)

    const root = own(own(doc.getTrailer()).get('Root'))
    root.put('Outlines', outlines)

    const buf = own(
      doc.saveToBuffer(`encrypt=aes-256,user-password=${userPwd},owner-password=${ownerPwd},permissions=-1`),
    )
    return Uint8Array.from(buf.asUint8Array()).buffer
  })

  const encDoc = new mupdf.PDFDocument(new Uint8Array(encryptedBytes))
  assert.equal(encDoc.needsPassword(), true)
  assert.ok(encDoc.authenticatePassword(userPwd) > 0)
  const state: OpenDocumentState = {
    documentId: 'delete-encrypted',
    document: encDoc,
    encrypted: true,
    authenticated: true,
    password: userPwd,
    journalEnabled: false,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
  }
  openResult(state)
  try {
    withOperation(state, 'Delete encrypted PDF page', () => {
      deletePages(state, [1])
    }, 'assemble')

    const saved = saveDocument(state)
    withPdfHandles((own) => {
      const reopened = own(new mupdf.PDFDocument(new Uint8Array(saved.data)))
      assert.equal(reopened.needsPassword(), true)
      assert.ok(reopened.authenticatePassword(userPwd) > 0)
      assert.equal(reopened.countPages(), 1)
      assert.equal(countPageTypeObjects(reopened), 1)
      assert.deepEqual(scanAllObjectsForSubstring(reopened, 'ENCRYPTED_SECRET_PAGE_1'), [])
    })
  } finally {
    disposeState(state)
  }
}

function testDeletePagesMalformedCyclesSafe(): void {
  const bytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    const page0 = addTextPage(doc, own, font, 'CYCLE_KEEP_PAGE_0')
    const page1 = addTextPage(doc, own, font, 'CYCLE_DELETE_PAGE_1')

    const outlines = own(doc.addObject(own(doc.newDictionary())))
    const nodeA = own(doc.addObject(own(doc.newDictionary())))
    const nodeB = own(doc.addObject(own(doc.newDictionary())))
    const dest0 = own(doc.newArray())
    dest0.push(page0)
    dest0.push(own(doc.newName('Fit')))
    const dest1 = own(doc.newArray())
    dest1.push(page1)
    dest1.push(own(doc.newName('Fit')))
    nodeA.put('Title', own(doc.newString('Cycle A')))
    nodeA.put('Parent', outlines)
    nodeA.put('Next', nodeB)
    nodeA.put('Dest', dest0)
    nodeB.put('Title', own(doc.newString('Cycle B')))
    nodeB.put('Parent', outlines)
    nodeB.put('Next', nodeA)
    nodeB.put('Dest', dest1)
    outlines.put('Type', own(doc.newName('Outlines')))
    outlines.put('First', nodeA)
    outlines.put('Last', nodeB)
    outlines.put('Count', own(doc.newInteger(2)))

    const cyclicField = own(doc.addObject(own(doc.newDictionary())))
    cyclicField.put('Type', own(doc.newName('Annot')))
    cyclicField.put('Subtype', own(doc.newName('Widget')))
    cyclicField.put('FT', own(doc.newName('Tx')))
    cyclicField.put('T', own(doc.newString('SelfParentField')))
    cyclicField.put('Parent', cyclicField)
    cyclicField.put('P', page1)
    const p1Annots = own(doc.newArray())
    p1Annots.push(cyclicField)
    page1.put('Annots', p1Annots)

    const fields = own(doc.newArray())
    fields.push(cyclicField)
    const acroForm = own(doc.addObject(own(doc.newDictionary())))
    acroForm.put('Fields', fields)

    const root = own(own(doc.getTrailer()).get('Root'))
    root.put('Outlines', outlines)
    root.put('AcroForm', acroForm)

    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array()).buffer
  })

  const malformedDoc = new mupdf.PDFDocument(new Uint8Array(bytes))
  malformedDoc.enableJournal()
  const state: OpenDocumentState = {
    documentId: 'delete-malformed-cycles',
    document: malformedDoc,
    encrypted: false,
    authenticated: true,
    journalEnabled: true,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
  }
  try {
    withOperation(state, 'Delete PDF page with malformed cycles', () => {
      deletePages(state, [1])
    })

    assert.equal(state.document.countPages(), 1)
    const outline = loadOutline(state)
    assert.equal(outline.length, 1)
    assert.equal(outline[0]!.title, 'Cycle A')

    const saved = saveDocument(state)
    withPdfHandles((own) => {
      const reopened = own(new mupdf.PDFDocument(new Uint8Array(saved.data)))
      assert.equal(reopened.countPages(), 1)
      assert.equal(countPageTypeObjects(reopened), 1)
      assert.deepEqual(scanAllObjectsForSubstring(reopened, 'CYCLE_DELETE_PAGE_1'), [])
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
  testDeletePagesPrunesOutlinesAndPreservesNestedGroups()
  testDeletePagesPrunesAcroFormFieldsAndCo()
  testDeletePagesPrunesDanglingPageLinks()
  testDeletePagesPrunesNamedDestsAndOpenAction()
  testDeletePagesUndoRedoAtomicity()
  testDeletePagesEncryptedPdfCompatibility()
  testDeletePagesMalformedCyclesSafe()
  console.log('test-pdf-page-organization: all page organization and deletePages reference pruning checks passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
