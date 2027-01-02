import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { initializeMuPdf, mupdf, PdfWorkerError, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { deletePageImage, replacePageImage, upsertTextAnnotation, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import { readWaeRecord } from '../src/lightweight-office/pdf/mupdf-annotations'
import { normalizeRect, pageBounds } from '../src/lightweight-office/pdf/mupdf-geometry'
import type { PdfImageAnnotationRecord, PdfNormalizedRect } from '../src/lightweight-office/pdf/mupdf-protocol'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'
import { destroyObject, withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'

function createState(pdfBytes: Uint8Array): OpenDocumentState {
  const document = new mupdf.PDFDocument(pdfBytes)
  document.enableJournal()
  return {
    documentId: 'image-delete-clip-and-form-test',
    document,
    encrypted: false,
    authenticated: true,
    journalEnabled: true,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
  }
}

function destroyState(state: OpenDocumentState): void {
  state.fonts.clear()
  state.fontDescriptors.clear()
  state.document.destroy()
}

function addSolidImage(doc: InstanceType<typeof mupdf.PDFDocument>, gray: number): InstanceType<typeof mupdf.PDFObject> {
  const pm = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 8, 8], false)
  try {
    pm.clear(gray)
    const img = new mupdf.Image(pm)
    try {
      return doc.addImage(img)
    } finally {
      img.destroy()
    }
  } finally {
    pm.destroy()
  }
}

function buildSolidPng(gray: number): ArrayBuffer {
  const pm = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 8, 8], false)
  try {
    pm.clear(gray)
    const bytes = pm.asPNG()
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    return copy.buffer
  } finally {
    pm.destroy()
  }
}

function getPageImageRects(state: OpenDocumentState, pageIndex: number): PdfNormalizedRect[] {
  const page = state.document.loadPage(pageIndex)
  try {
    const bounds = pageBounds(page)
    const st = page.toStructuredText('preserve-images')
    const rects: PdfNormalizedRect[] = []
    try {
      st.walk({
        onImageBlock(bbox, _matrix, image) {
          try {
            if (bbox[2] <= bbox[0] || bbox[3] <= bbox[1]) return
            const x0 = Math.min(Math.max(bbox[0], bounds[0]), bounds[2])
            const y0 = Math.min(Math.max(bbox[1], bounds[1]), bounds[3])
            const x1 = Math.min(Math.max(bbox[2], bounds[0]), bounds[2])
            const y1 = Math.min(Math.max(bbox[3], bounds[1]), bounds[3])
            if (x1 - x0 > 0.5 && y1 - y0 > 0.5) {
              rects.push(normalizeRect(page, [x0, y0, x1, y1]))
            }
          } finally {
            destroyObject(image)
          }
        },
      })
    } finally {
      destroyObject(st)
    }
    return rects
  } finally {
    destroyObject(page)
  }
}

function getWaeAnnotationIds(state: OpenDocumentState, pageIndex: number): string[] {
  const page = state.document.loadPage(pageIndex)
  try {
    const annots = page.getAnnotations()
    const ids: string[] = []
    try {
      for (const annot of annots) {
        const record = readWaeRecord(page, pageIndex, annot, false)
        if (record) ids.push(record.id)
      }
    } finally {
      for (const annot of annots) destroyObject(annot)
    }
    return ids
  } finally {
    destroyObject(page)
  }
}

function rectsClose(a: PdfNormalizedRect, b: PdfNormalizedRect, tol = 0.025): boolean {
  return (
    Math.abs(a.x - b.x) <= tol
    && Math.abs(a.y - b.y) <= tol
    && Math.abs(a.width - b.width) <= tol
    && Math.abs(a.height - b.height) <= tol
  )
}

function makeFormXObject(
  doc: InstanceType<typeof mupdf.PDFDocument>,
  xobjEntries: Record<string, InstanceType<typeof mupdf.PDFObject>>,
  bbox: [number, number, number, number],
  streamText: string,
  matrix?: [number, number, number, number, number, number],
): InstanceType<typeof mupdf.PDFObject> {
  const res = doc.newDictionary()
  const xobjs = doc.newDictionary()
  for (const [k, v] of Object.entries(xobjEntries)) {
    xobjs.put(k, v)
  }
  res.put('XObject', xobjs)

  const dict = doc.newDictionary()
  dict.put('Type', doc.newName('XObject'))
  dict.put('Subtype', doc.newName('Form'))
  const bboxArr = doc.newArray()
  for (const v of bbox) bboxArr.push(doc.newReal(v))
  dict.put('BBox', bboxArr)
  if (matrix) {
    const matArr = doc.newArray()
    for (const v of matrix) matArr.push(doc.newReal(v))
    dict.put('Matrix', matArr)
  }
  dict.put('Resources', res)
  return doc.addStream(streamText, dict)
}

function saveDocBytes(doc: InstanceType<typeof mupdf.PDFDocument>): Uint8Array {
  const buf = doc.saveToBuffer('compress=yes')
  try {
    return Uint8Array.from(buf.asUint8Array())
  } finally {
    buf.destroy()
  }
}

function countNonWhitePixels(state: OpenDocumentState, pageIndex: number): number {
  const page = state.document.loadPage(pageIndex)
  try {
    const pm = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true)
    try {
      const pixels = pm.getPixels()
      let count = 0
      for (let i = 0; i < pixels.length; i += 3) {
        if (pixels[i] < 250 || pixels[i + 1] < 250 || pixels[i + 2] < 250) {
          count += 1
        }
      }
      return count
    } finally {
      pm.destroy()
    }
  } finally {
    destroyObject(page)
  }
}

function readPageContentsText(state: OpenDocumentState, pageIndex: number): string {
  const page = state.document.loadPage(pageIndex)
  try {
    return withPdfHandles((own) => {
      const pageObj = own(page.getObject())
      const contents = own(pageObj.get('Contents'))
      const decoder = new TextDecoder('latin1')
      const readStream = (obj: InstanceType<typeof mupdf.PDFObject>): string => {
        const buf = obj.readStream()
        try {
          return decoder.decode(buf.asUint8Array())
        } finally {
          buf.destroy()
        }
      }
      if (contents.isStream()) {
        return readStream(contents)
      }
      if (contents.isArray()) {
        const parts: string[] = []
        for (let i = 0; i < contents.length; i += 1) {
          const entry = own(contents.get(i))
          if (entry.isStream()) {
            parts.push(readStream(entry))
          }
        }
        return parts.join('\n')
      }
      return ''
    })
  } finally {
    destroyObject(page)
  }
}

function buildSharedSingleContentsFormPdf(): Uint8Array {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const im1 = own(addSolidImage(doc, 80))
    const form = own(makeFormXObject(
      doc,
      { Im1: im1 },
      [0, 0, 300, 400],
      'q 100 0 0 100 60 180 cm /Im1 Do Q',
    ))
    const sharedContents = own(doc.addStream('/Fm1 Do', {}))

    for (let p = 0; p < 2; p += 1) {
      const res = own(doc.newDictionary())
      const xobjs = own(doc.newDictionary())
      xobjs.put('Fm1', form)
      res.put('XObject', xobjs)
      const pageObj = own(doc.addPage([0, 0, 300, 400], 0, res, ''))
      pageObj.put('Contents', sharedContents)
      doc.insertPage(-1, pageObj)
    }
    return saveDocBytes(doc)
  })
}

// 1. Clipped overlapping images (re W n) + WAE annotation + undo/redo
function testClippedOverlappingImages(): void {
  const pdfBytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const im1 = own(addSolidImage(doc, 70))
    const im2 = own(addSolidImage(doc, 200))
    const res = own(doc.newDictionary())
    const xobjs = own(doc.newDictionary())
    xobjs.put('Im1', im1)
    xobjs.put('Im2', im2)
    res.put('XObject', xobjs)
    const content = [
      'q 60 200 60 60 re W n 120 0 0 100 40 180 cm /Im1 Do Q',
      'q 100 0 0 80 90 210 cm /Im2 Do Q',
    ].join('\n')
    doc.insertPage(-1, own(doc.addPage([0, 0, 300, 400], 0, res, content)))
    return saveDocBytes(doc)
  })

  const state = createState(pdfBytes)
  try {
    const before = getPageImageRects(state, 0)
    assert.equal(before.length, 2, 'clipped-overlap: expected 2 images before deletion')
    const [clippedRect, siblingRect] = before

    const noteId = crypto.randomUUID()
    withOperation(state, 'add-note', () => {
      upsertTextAnnotation(state, {
        id: noteId,
        type: 'text',
        pageIndex: 0,
        rect: { x: clippedRect.x, y: clippedRect.y, width: 0.3, height: 0.1 },
        text: 'Keep me',
        font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
        fontSize: 12,
        underline: false,
        color: '#0F6CBD',
      })
    })

    withOperation(state, 'delete-clipped', () => {
      deletePageImage(state, 0, clippedRect)
    })

    const after = getPageImageRects(state, 0)
    assert.equal(after.length, 1, 'clipped-overlap: expected 1 remaining image')
    assert.ok(rectsClose(after[0], siblingRect), 'clipped-overlap: remaining image must be the overlapping sibling')
    assert.ok(getWaeAnnotationIds(state, 0).includes(noteId), 'clipped-overlap: WAE note must remain intact')

    state.document.undo()
    assert.equal(getPageImageRects(state, 0).length, 2, 'clipped-overlap: undo must restore clipped image')
    state.document.redo()
    assert.equal(getPageImageRects(state, 0).length, 1, 'clipped-overlap: redo must remove clipped image again')
  } finally {
    destroyState(state)
  }
}

// 2. Curved clipping path (m, c, v, y, W* n) overlapping another image
function testCurvedClipOverlappingImages(): void {
  const pdfBytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const im1 = own(addSolidImage(doc, 60))
    const im2 = own(addSolidImage(doc, 180))
    const res = own(doc.newDictionary())
    const xobjs = own(doc.newDictionary())
    xobjs.put('Im1', im1)
    xobjs.put('Im2', im2)
    res.put('XObject', xobjs)
    // Rounded-box clip path spanning x=[50, 130], y=[180, 260] using m, l, c, v, y, h, W* n
    const content = [
      'q 50 180 m 130 180 l 130 200 130 240 130 260 c 90 260 50 260 v 50 220 50 180 y h W* n 160 0 0 160 20 150 cm /Im1 Do Q',
      'q 100 0 0 100 100 200 cm /Im2 Do Q',
    ].join('\n')
    doc.insertPage(-1, own(doc.addPage([0, 0, 300, 400], 0, res, content)))
    return saveDocBytes(doc)
  })

  const state = createState(pdfBytes)
  try {
    const before = getPageImageRects(state, 0)
    assert.equal(before.length, 2, 'curved-clip: expected 2 images before deletion')
    const [curvedRect, siblingRect] = before

    withOperation(state, 'delete-curved', () => {
      deletePageImage(state, 0, curvedRect)
    })

    const after = getPageImageRects(state, 0)
    assert.equal(after.length, 1, 'curved-clip: expected 1 remaining image')
    assert.ok(rectsClose(after[0], siblingRect), 'curved-clip: remaining image must be the sibling')
  } finally {
    destroyState(state)
  }
}

// 3. Completely clipped-out image (zero intersection area) does not shadow visible image
function testZeroAreaClippedImageIgnored(): void {
  const pdfBytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const im1 = own(addSolidImage(doc, 50))
    const im2 = own(addSolidImage(doc, 220))
    const res = own(doc.newDictionary())
    const xobjs = own(doc.newDictionary())
    xobjs.put('Im1', im1)
    xobjs.put('Im2', im2)
    res.put('XObject', xobjs)
    // Im2 is drawn AFTER Im1 at the exact same location, but clipped to a disjoint box [0,0,10,10].
    const content = [
      'q 100 0 0 100 80 180 cm /Im1 Do Q',
      'q 0 0 10 10 re W n 100 0 0 100 80 180 cm /Im2 Do Q',
    ].join('\n')
    doc.insertPage(-1, own(doc.addPage([0, 0, 300, 400], 0, res, content)))
    return saveDocBytes(doc)
  })

  const state = createState(pdfBytes)
  try {
    const before = getPageImageRects(state, 0)
    assert.equal(before.length, 1, 'zero-clip: only 1 visible image should exist')

    withOperation(state, 'delete-visible', () => {
      deletePageImage(state, 0, before[0])
    })

    const after = getPageImageRects(state, 0)
    assert.equal(after.length, 0, 'zero-clip: visible image must be deleted rather than clipped-out shadow')
  } finally {
    destroyState(state)
  }
}

// 4. Overlapping images inside a Form XObject with /Matrix and /BBox clipping
function testFormXObjectOverlappingImages(): void {
  const pdfBytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const im1 = own(addSolidImage(doc, 80))
    const im2 = own(addSolidImage(doc, 190))
    const form = own(makeFormXObject(
      doc,
      { Im1: im1, Im2: im2 },
      [0, 0, 180, 180],
      [
        // Im1 extends past /BBox left edge, so /BBox clips it to [0, 20, 80, 100] in form space
        'q 100 0 0 80 -20 20 cm /Im1 Do Q',
        // Im2 overlaps Im1
        'q 100 0 0 80 40 50 cm /Im2 Do Q',
      ].join('\n'),
      [1, 0, 0, 1, 50, 100],
    ))
    const res = own(doc.newDictionary())
    const xobjs = own(doc.newDictionary())
    xobjs.put('Fm1', form)
    res.put('XObject', xobjs)
    doc.insertPage(-1, own(doc.addPage([0, 0, 300, 400], 0, res, '/Fm1 Do')))
    return saveDocBytes(doc)
  })

  const state = createState(pdfBytes)
  try {
    const before = getPageImageRects(state, 0)
    assert.equal(before.length, 2, 'form-overlap: expected 2 images before deletion')
    const [im1Rect, im2Rect] = before

    const noteId = crypto.randomUUID()
    withOperation(state, 'add-form-note', () => {
      upsertTextAnnotation(state, {
        id: noteId,
        type: 'text',
        pageIndex: 0,
        rect: { x: im1Rect.x, y: im1Rect.y, width: 0.3, height: 0.1 },
        text: 'Form Note',
        font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
        fontSize: 12,
        underline: false,
        color: '#0F6CBD',
      })
    })

    withOperation(state, 'delete-form-im1', () => {
      deletePageImage(state, 0, im1Rect)
    })

    const after = getPageImageRects(state, 0)
    assert.equal(after.length, 1, 'form-overlap: expected 1 remaining image')
    assert.ok(rectsClose(after[0], im2Rect), 'form-overlap: remaining image must be Im2')
    assert.ok(getWaeAnnotationIds(state, 0).includes(noteId), 'form-overlap: WAE note must remain intact')

    state.document.undo()
    assert.equal(getPageImageRects(state, 0).length, 2, 'form-overlap: undo must restore deleted Form image')
  } finally {
    destroyState(state)
  }
}

// 5. Shared Form XObject across two pages (1.3a-form-xobject-shared)
function testSharedFormXObjectAcrossPages(): void {
  const pdfBytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const im1 = own(addSolidImage(doc, 100))
    const sharedForm = own(makeFormXObject(
      doc,
      { Im1: im1 },
      [0, 0, 300, 400],
      'q 100 0 0 80 60 200 cm /Im1 Do Q',
    ))

    for (let p = 0; p < 2; p += 1) {
      const res = own(doc.newDictionary())
      const xobjs = own(doc.newDictionary())
      xobjs.put('FmShared', sharedForm)
      res.put('XObject', xobjs)
      doc.insertPage(-1, own(doc.addPage([0, 0, 300, 400], 0, res, '/FmShared Do')))
    }
    return saveDocBytes(doc)
  })

  const state = createState(pdfBytes)
  try {
    const page0Before = getPageImageRects(state, 0)
    const page1Before = getPageImageRects(state, 1)
    assert.equal(page0Before.length, 1, 'shared-pages: page 0 expected 1 image')
    assert.equal(page1Before.length, 1, 'shared-pages: page 1 expected 1 image')

    withOperation(state, 'delete-shared-p0', () => {
      deletePageImage(state, 0, page0Before[0])
    })

    const page0After = getPageImageRects(state, 0)
    const page1After = getPageImageRects(state, 1)
    assert.equal(page0After.length, 0, 'shared-pages: page 0 image must be deleted')
    assert.equal(page1After.length, 1, 'shared-pages: page 1 image must remain intact')
    assert.ok(rectsClose(page1After[0], page1Before[0]), 'shared-pages: page 1 image rect must be unchanged')
  } finally {
    destroyState(state)
  }
}

// 6. Same Form XObject invoked twice on the same page (4.4-form-xobject-twice-same-page)
function testSameFormTwiceOnSamePage(): void {
  const pdfBytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const im1 = own(addSolidImage(doc, 110))
    const reuseForm = own(makeFormXObject(
      doc,
      { Im1: im1 },
      [0, 0, 100, 100],
      'q 80 0 0 80 10 10 cm /Im1 Do Q',
    ))
    const res = own(doc.newDictionary())
    const xobjs = own(doc.newDictionary())
    xobjs.put('FmReuse', reuseForm)
    res.put('XObject', xobjs)
    const content = [
      'q 1 0 0 1 20 200 cm /FmReuse Do Q',
      'q 1 0 0 1 160 200 cm /FmReuse Do Q',
    ].join('\n')
    doc.insertPage(-1, own(doc.addPage([0, 0, 300, 400], 0, res, content)))
    return saveDocBytes(doc)
  })

  const state = createState(pdfBytes)
  try {
    const before = getPageImageRects(state, 0)
    assert.equal(before.length, 2, 'twice-same-page: expected 2 images')
    const [firstRect, secondRect] = before

    withOperation(state, 'delete-first-instance', () => {
      deletePageImage(state, 0, firstRect)
    })

    const after = getPageImageRects(state, 0)
    assert.equal(after.length, 1, 'twice-same-page: expected 1 remaining image')
    assert.ok(rectsClose(after[0], secondRect), 'twice-same-page: second instance must remain intact')
  } finally {
    destroyState(state)
  }
}

// 7. Nested Form XObjects (Page -> FmOuter -> FmInner -> Im1 + Im2) shared across pages
function testNestedFormXObjectsShared(): void {
  const pdfBytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const im1 = own(addSolidImage(doc, 70))
    const im2 = own(addSolidImage(doc, 210))
    const fmInner = own(makeFormXObject(
      doc,
      { Im1: im1, Im2: im2 },
      [0, 0, 200, 200],
      [
        'q 80 0 0 80 10 10 cm /Im1 Do Q',
        'q 80 0 0 80 40 40 cm /Im2 Do Q',
      ].join('\n'),
    ))
    const fmOuter = own(makeFormXObject(
      doc,
      { FmInner: fmInner },
      [0, 0, 250, 250],
      'q 1 0 0 1 20 80 cm /FmInner Do Q',
    ))

    for (let p = 0; p < 2; p += 1) {
      const res = own(doc.newDictionary())
      const xobjs = own(doc.newDictionary())
      xobjs.put('FmOuter', fmOuter)
      res.put('XObject', xobjs)
      doc.insertPage(-1, own(doc.addPage([0, 0, 300, 400], 0, res, '/FmOuter Do')))
    }
    return saveDocBytes(doc)
  })

  const state = createState(pdfBytes)
  try {
    const p0Before = getPageImageRects(state, 0)
    const p1Before = getPageImageRects(state, 1)
    assert.equal(p0Before.length, 2, 'nested-shared: page 0 expected 2 images')
    assert.equal(p1Before.length, 2, 'nested-shared: page 1 expected 2 images')

    withOperation(state, 'delete-nested-p0', () => {
      deletePageImage(state, 0, p0Before[0])
    })

    const p0After = getPageImageRects(state, 0)
    const p1After = getPageImageRects(state, 1)
    assert.equal(p0After.length, 1, 'nested-shared: page 0 expected 1 remaining image')
    assert.ok(rectsClose(p0After[0], p0Before[1]), 'nested-shared: page 0 remaining image must be Im2')
    assert.equal(p1After.length, 2, 'nested-shared: page 1 must keep both images untouched')
  } finally {
    destroyState(state)
  }
}

// 8. Cyclic Form XObject references (FmA -> FmB -> FmA) terminate safely
function testCyclicFormXObjects(): void {
  const pdfBytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const imSolo = own(addSolidImage(doc, 130))

    const resA = own(doc.newDictionary())
    const xobjsA = own(doc.newDictionary())
    resA.put('XObject', xobjsA)
    const dictA = own(doc.newDictionary())
    dictA.put('Type', own(doc.newName('XObject')))
    dictA.put('Subtype', own(doc.newName('Form')))
    const bboxA = own(doc.newArray())
    for (const v of [0, 0, 100, 100]) bboxA.push(own(doc.newReal(v)))
    dictA.put('BBox', bboxA)
    dictA.put('Resources', resA)
    const fmA = own(doc.addStream('/FmB Do', dictA))

    const fmB = own(makeFormXObject(doc, { FmA: fmA }, [0, 0, 100, 100], '/FmA Do'))
    xobjsA.put('FmB', fmB)

    const res = own(doc.newDictionary())
    const xobjs = own(doc.newDictionary())
    xobjs.put('FmA', fmA)
    xobjs.put('ImSolo', imSolo)
    res.put('XObject', xobjs)
    const content = '/FmA Do\nq 100 0 0 80 50 180 cm /ImSolo Do Q'
    doc.insertPage(-1, own(doc.addPage([0, 0, 300, 400], 0, res, content)))
    return saveDocBytes(doc)
  })

  const state = createState(pdfBytes)
  try {
    const before = getPageImageRects(state, 0)
    assert.equal(before.length, 1, 'cyclic-form: expected 1 visible image')

    withOperation(state, 'delete-with-cyclic-form', () => {
      deletePageImage(state, 0, before[0])
    })

    const after = getPageImageRects(state, 0)
    assert.equal(after.length, 0, 'cyclic-form: non-cyclic image must be deleted safely without hanging')
  } finally {
    destroyState(state)
  }
}

// 9. replacePageImage on a clipped overlapping image
function testReplaceClippedOverlappingImage(): void {
  const pdfBytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const im1 = own(addSolidImage(doc, 70))
    const im2 = own(addSolidImage(doc, 210))
    const res = own(doc.newDictionary())
    const xobjs = own(doc.newDictionary())
    xobjs.put('Im1', im1)
    xobjs.put('Im2', im2)
    res.put('XObject', xobjs)
    const content = [
      'q 50 180 70 70 re W n 140 0 0 120 30 160 cm /Im1 Do Q',
      'q 100 0 0 80 90 200 cm /Im2 Do Q',
    ].join('\n')
    doc.insertPage(-1, own(doc.addPage([0, 0, 300, 400], 0, res, content)))
    return saveDocBytes(doc)
  })

  const state = createState(pdfBytes)
  try {
    const before = getPageImageRects(state, 0)
    assert.equal(before.length, 2, 'replace-clipped: expected 2 images before replace')
    const [targetRect, siblingRect] = before

    const replacedId = crypto.randomUUID()
    const record: PdfImageAnnotationRecord = {
      id: replacedId,
      type: 'image',
      pageIndex: 0,
      rect: targetRect,
      mimeType: 'image/png',
    }
    const pngData = buildSolidPng(150)

    withOperation(state, 'replace-clipped', () => {
      replacePageImage(state, 0, targetRect, record, pngData)
    })

    const after = getPageImageRects(state, 0)
    assert.equal(after.length, 1, 'replace-clipped: content stream should retain only the overlapping sibling')
    assert.ok(rectsClose(after[0], siblingRect), 'replace-clipped: remaining content-stream image must be sibling')
    assert.ok(getWaeAnnotationIds(state, 0).includes(replacedId), 'replace-clipped: replacement Stamp annotation must exist')
  } finally {
    destroyState(state)
  }
}

// 10. Unverified compressed inline image overlapping another image still throws image-not-isolatable
function testCompressedInlineImageOverlapGuard(): void {
  const pdfBytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const im2 = own(addSolidImage(doc, 190))
    const res = own(doc.newDictionary())
    const xobjs = own(doc.newDictionary())
    xobjs.put('Im2', im2)
    res.put('XObject', xobjs)
    // ASCIIHex-filtered 1x1 RGB inline image (has /F filter -> marked non-isolatable)
    const content = [
      'q 100 0 0 80 40 200 cm BI /W 1 /H 1 /BPC 8 /CS /RGB /F /AHx ID FF0000> EI Q',
      'q 100 0 0 80 80 220 cm /Im2 Do Q',
    ].join('\n')
    doc.insertPage(-1, own(doc.addPage([0, 0, 300, 400], 0, res, content)))
    return saveDocBytes(doc)
  })

  const state = createState(pdfBytes)
  try {
    const before = getPageImageRects(state, 0)
    assert.equal(before.length, 2, 'inline-overlap: expected 2 images before deletion')
    const [inlineRect] = before

    let caughtCode: string | null = null
    try {
      withOperation(state, 'delete-compressed-inline', () => {
        deletePageImage(state, 0, inlineRect)
      })
    } catch (err) {
      if (err instanceof PdfWorkerError) {
        caughtCode = err.code
      } else {
        throw err
      }
    }
    assert.equal(caughtCode, 'image-not-isolatable', 'inline-overlap: compressed inline overlap must throw image-not-isolatable')
    assert.equal(getPageImageRects(state, 0).length, 2, 'inline-overlap: both images must remain intact after guard')
  } finally {
    destroyState(state)
  }
}

// 11. Shared single indirect /Contents stream across pages with Form XObject delete + save/reopen + undo/redo
function testSharedSingleContentsFormDelete(): void {
  const pdfBytes = buildSharedSingleContentsFormPdf()
  const state = createState(pdfBytes)
  try {
    const p0Before = getPageImageRects(state, 0)
    const p1Before = getPageImageRects(state, 1)
    assert.equal(p0Before.length, 1, 'shared-single-delete: page 0 expected 1 image before deletion')
    assert.equal(p1Before.length, 1, 'shared-single-delete: page 1 expected 1 image before deletion')
    const p1PixelsBefore = countNonWhitePixels(state, 1)
    assert.ok(p1PixelsBefore > 0, 'shared-single-delete: page 1 must render non-white pixels before deletion')

    withOperation(state, 'delete-shared-contents-form', () => {
      deletePageImage(state, 0, p0Before[0])
    })

    const savedBytes = saveDocBytes(state.document)
    const reopened = createState(savedBytes)
    try {
      const p0After = getPageImageRects(reopened, 0)
      const p1After = getPageImageRects(reopened, 1)
      const p1PixelsAfter = countNonWhitePixels(reopened, 1)
      const p1Contents = readPageContentsText(reopened, 1)

      assert.equal(p0After.length, 0, 'shared-single-delete: page 0 image must be deleted after reopen')
      assert.equal(p1After.length, 1, 'shared-single-delete: page 1 image must remain intact after reopen')
      assert.ok(rectsClose(p1After[0], p1Before[0]), 'shared-single-delete: page 1 image rect must be unchanged')
      assert.equal(p1PixelsAfter, p1PixelsBefore, 'shared-single-delete: page 1 rendered pixels must remain unchanged')
      assert.ok(!p1Contents.includes('WaeFm1'), 'shared-single-delete: page 1 /Contents must not reference WaeFm1')
    } finally {
      destroyState(reopened)
    }

    state.document.undo()
    assert.equal(getPageImageRects(state, 0).length, 1, 'shared-single-delete: undo must restore page 0 image')
    assert.equal(getPageImageRects(state, 1).length, 1, 'shared-single-delete: undo must keep page 1 image intact')

    state.document.redo()
    assert.equal(getPageImageRects(state, 0).length, 0, 'shared-single-delete: redo must remove page 0 image again')
    assert.equal(getPageImageRects(state, 1).length, 1, 'shared-single-delete: redo must keep page 1 image intact')
  } finally {
    destroyState(state)
  }
}

// 12. Shared single indirect /Contents stream across pages with Form XObject replace + save/reopen
function testSharedSingleContentsFormReplace(): void {
  const pdfBytes = buildSharedSingleContentsFormPdf()
  const state = createState(pdfBytes)
  try {
    const p0Before = getPageImageRects(state, 0)
    const p1Before = getPageImageRects(state, 1)
    assert.equal(p0Before.length, 1, 'shared-single-replace: page 0 expected 1 image before replace')
    assert.equal(p1Before.length, 1, 'shared-single-replace: page 1 expected 1 image before replace')
    const p1PixelsBefore = countNonWhitePixels(state, 1)
    assert.ok(p1PixelsBefore > 0, 'shared-single-replace: page 1 must render non-white pixels before replace')

    const replacedId = crypto.randomUUID()
    const record: PdfImageAnnotationRecord = {
      id: replacedId,
      type: 'image',
      pageIndex: 0,
      rect: p0Before[0],
      mimeType: 'image/png',
    }
    const pngData = buildSolidPng(160)

    withOperation(state, 'replace-shared-contents-form', () => {
      replacePageImage(state, 0, p0Before[0], record, pngData)
    })

    const savedBytes = saveDocBytes(state.document)
    const reopened = createState(savedBytes)
    try {
      const p0After = getPageImageRects(reopened, 0)
      const p1After = getPageImageRects(reopened, 1)
      const p1PixelsAfter = countNonWhitePixels(reopened, 1)
      const p1Contents = readPageContentsText(reopened, 1)

      assert.equal(p0After.length, 0, 'shared-single-replace: page 0 content-stream image must be removed')
      assert.ok(
        getWaeAnnotationIds(reopened, 0).includes(replacedId),
        'shared-single-replace: page 0 must contain replacement Stamp annotation after reopen',
      )
      assert.equal(p1After.length, 1, 'shared-single-replace: page 1 image must remain intact after reopen')
      assert.ok(rectsClose(p1After[0], p1Before[0]), 'shared-single-replace: page 1 image rect must be unchanged')
      assert.equal(p1PixelsAfter, p1PixelsBefore, 'shared-single-replace: page 1 rendered pixels must remain unchanged')
      assert.ok(!p1Contents.includes('WaeFm1'), 'shared-single-replace: page 1 /Contents must not reference WaeFm1')
    } finally {
      destroyState(reopened)
    }
  } finally {
    destroyState(state)
  }
}

// 13. Shared /Contents array element across pages with Form XObject delete + adjacent stream preserved
function testSharedArrayContentsFormDelete(): void {
  const pdfBytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const imForm = own(addSolidImage(doc, 70))
    const imExtra = own(addSolidImage(doc, 180))
    const form = own(makeFormXObject(
      doc,
      { ImForm: imForm },
      [0, 0, 300, 400],
      'q 80 0 0 80 40 240 cm /ImForm Do Q',
    ))
    const sharedFormStream = own(doc.addStream('/Fm1 Do', {}))
    const extraStream = own(doc.addStream('q 80 0 0 80 160 80 cm /ImExtra Do Q', {}))
    const sharedArray = own(doc.newArray())
    sharedArray.push(sharedFormStream)
    sharedArray.push(extraStream)
    const sharedArrayRef = own(doc.addObject(sharedArray))

    for (let p = 0; p < 2; p += 1) {
      const res = own(doc.newDictionary())
      const xobjs = own(doc.newDictionary())
      xobjs.put('Fm1', form)
      xobjs.put('ImExtra', imExtra)
      res.put('XObject', xobjs)
      const pageObj = own(doc.addPage([0, 0, 300, 400], 0, res, ''))
      pageObj.put('Contents', sharedArrayRef)
      doc.insertPage(-1, pageObj)
    }
    return saveDocBytes(doc)
  })

  const state = createState(pdfBytes)
  try {
    const p0Before = getPageImageRects(state, 0)
    const p1Before = getPageImageRects(state, 1)
    assert.equal(p0Before.length, 2, 'shared-array-delete: page 0 expected 2 images before deletion')
    assert.equal(p1Before.length, 2, 'shared-array-delete: page 1 expected 2 images before deletion')
    const [formRect, extraRect] = p0Before
    const p1PixelsBefore = countNonWhitePixels(state, 1)
    assert.ok(p1PixelsBefore > 0, 'shared-array-delete: page 1 must render non-white pixels before deletion')

    withOperation(state, 'delete-shared-array-form', () => {
      deletePageImage(state, 0, formRect)
    })

    const savedBytes = saveDocBytes(state.document)
    const reopened = createState(savedBytes)
    try {
      const p0After = getPageImageRects(reopened, 0)
      const p1After = getPageImageRects(reopened, 1)
      const p1PixelsAfter = countNonWhitePixels(reopened, 1)
      const p1Contents = readPageContentsText(reopened, 1)

      assert.equal(p0After.length, 1, 'shared-array-delete: page 0 must keep adjacent array stream image')
      assert.ok(rectsClose(p0After[0], extraRect), 'shared-array-delete: page 0 remaining image must be ImExtra')
      assert.equal(p1After.length, 2, 'shared-array-delete: page 1 must keep both images intact after reopen')
      assert.ok(rectsClose(p1After[0], p1Before[0]), 'shared-array-delete: page 1 Form image rect must be unchanged')
      assert.ok(rectsClose(p1After[1], p1Before[1]), 'shared-array-delete: page 1 extra image rect must be unchanged')
      assert.equal(p1PixelsAfter, p1PixelsBefore, 'shared-array-delete: page 1 rendered pixels must remain unchanged')
      assert.ok(!p1Contents.includes('WaeFm1'), 'shared-array-delete: page 1 /Contents must not reference WaeFm1')
    } finally {
      destroyState(reopened)
    }
  } finally {
    destroyState(state)
  }
}

async function main(): Promise<void> {
  await initializeMuPdf()
  testClippedOverlappingImages()
  testCurvedClipOverlappingImages()
  testZeroAreaClippedImageIgnored()
  testFormXObjectOverlappingImages()
  testSharedFormXObjectAcrossPages()
  testSameFormTwiceOnSamePage()
  testNestedFormXObjectsShared()
  testCyclicFormXObjects()
  testReplaceClippedOverlappingImage()
  testCompressedInlineImageOverlapGuard()
  testSharedSingleContentsFormDelete()
  testSharedSingleContentsFormReplace()
  testSharedArrayContentsFormDelete()
  console.log('test-pdf-image-delete-clip-and-form: all 13 regression cases passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
