import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  initializeMuPdf,
  mupdf,
  type OpenDocumentState,
} from '../src/lightweight-office/pdf/mupdf-engine'
import {
  listAnnotations,
  mutationResult,
  openResult,
} from '../src/lightweight-office/pdf/mupdf-annotations'
import { saveDocument } from '../src/lightweight-office/pdf/mupdf-content'
import {
  createMarkupAnnotation,
  rotatePages,
  updateAnnotationGeometry,
  updateReviewAnnotation,
  withOperation,
} from '../src/lightweight-office/pdf/mupdf-edits'
import {
  hasNoRotateFlag,
  normalizeRect,
} from '../src/lightweight-office/pdf/mupdf-geometry'
import type {
  PdfExternalAnnotationRecord,
  PdfMarkupAnnotationRecord,
  PdfNormalizedRect,
  PdfNoteAnnotationRecord,
  PdfRotation,
} from '../src/lightweight-office/pdf/mupdf-protocol'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'
import { destroyObject, withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'

const TOLERANCE = 1e-4

interface PageFixtureSpec {
  name: string
  mediaBox: [number, number, number, number]
  cropBox?: [number, number, number, number]
  rotation: PdfRotation
  userUnit?: number
}

const COMPOSITE_CASES: readonly PageFixtureSpec[] = [
  { name: 'P0-Rotate0', mediaBox: [0, 0, 595, 842], rotation: 0 },
  { name: 'CropBox-Rotate90', mediaBox: [0, 0, 595, 842], cropBox: [50, 60, 545, 782], rotation: 90 },
  { name: 'CropBox-Rotate180', mediaBox: [0, 0, 595, 842], cropBox: [50, 60, 545, 782], rotation: 180 },
  { name: 'CropBox-Rotate270', mediaBox: [0, 0, 595, 842], cropBox: [50, 60, 545, 782], rotation: 270 },
  { name: 'UserUnit2-CropBox-Rotate90', mediaBox: [0, 0, 595, 842], cropBox: [50, 60, 545, 782], rotation: 90, userUnit: 2 },
]

function buildFixturePdf(spec: PageFixtureSpec): Uint8Array {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const pageObj = own(doc.addPage(spec.mediaBox, spec.rotation, {}, ''))
    if (spec.cropBox) {
      const cropArr = own(doc.newArray())
      for (const v of spec.cropBox) cropArr.push(own(doc.newReal(v)))
      pageObj.put('CropBox', cropArr)
    }
    if (spec.userUnit !== undefined) {
      pageObj.put('UserUnit', own(doc.newReal(spec.userUnit)))
    }
    doc.insertPage(-1, pageObj)
    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array())
  })
}

function createState(pdfBytes: Uint8Array, id: string): OpenDocumentState {
  return {
    documentId: id,
    document: new mupdf.PDFDocument(pdfBytes),
    encrypted: false,
    authenticated: true,
    journalEnabled: false,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
    annotationsByPage: new Map(),
    annotationPageById: new Map(),
  }
}

function destroyState(state: OpenDocumentState): void {
  state.fonts.clear()
  state.fontDescriptors.clear()
  state.annotationsByPage?.clear()
  state.annotationPageById?.clear()
  destroyObject(state.document)
}

function assertClose(actual: number, expected: number, tol: number, label: string): void {
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${label}: expected ${expected}, got ${actual} (diff=${Math.abs(actual - expected)})`,
  )
}

function assertRectClose(actual: PdfNormalizedRect, expected: PdfNormalizedRect, tol: number, label: string): void {
  assertClose(actual.x, expected.x, tol, `${label}.x`)
  assertClose(actual.y, expected.y, tol, `${label}.y`)
  assertClose(actual.width, expected.width, tol, `${label}.width`)
  assertClose(actual.height, expected.height, tol, `${label}.height`)
}

function computeIoU(a: PdfNormalizedRect, b: PdfNormalizedRect): number {
  const ax1 = a.x + a.width
  const ay1 = a.y + a.height
  const bx1 = b.x + b.width
  const by1 = b.y + b.height
  const interW = Math.max(0, Math.min(ax1, bx1) - Math.max(a.x, b.x))
  const interH = Math.max(0, Math.min(ay1, by1) - Math.max(a.y, b.y))
  const interArea = interW * interH
  const unionArea = a.width * a.height + b.width * b.height - interArea
  return unionArea > 0 ? interArea / unionArea : 0
}

function inspectFirstTextAnnotation(state: OpenDocumentState, pageIndex: number): {
  renderedBounds: PdfNormalizedRect
  noRotate: boolean
} {
  const page = state.document.loadPage(pageIndex)
  try {
    const annots = page.getAnnotations()
    try {
      const textAnnot = annots.find((a) => a.getType() === 'Text')
      assert.ok(textAnnot, 'expected a Text annotation on page')
      return {
        renderedBounds: normalizeRect(page, textAnnot.getBounds()),
        noRotate: hasNoRotateFlag(textAnnot),
      }
    } finally {
      annots.forEach(destroyObject)
    }
  } finally {
    destroyObject(page)
  }
}

async function testCompositePageRoundTrips(): Promise<void> {
  for (const spec of COMPOSITE_CASES) {
    const bytes = buildFixturePdf(spec)
    const state = createState(bytes, `note-${spec.name}`)
    try {
      openResult(state)

      const noteId = crypto.randomUUID()
      const initialTarget: PdfNormalizedRect = { x: 0.3, y: 0.3, width: 0.05, height: 0.04 }
      const noteRecord: PdfNoteAnnotationRecord = {
        id: noteId,
        type: 'note',
        pageIndex: 0,
        rect: initialTarget,
        color: '#ffe066',
        opacity: 1,
        contents: `Note on ${spec.name}`,
        author: 'Tester',
        icon: 'Comment',
        origin: 'wae',
      }

      // 1. Create note and verify rendered icon bounds match read-back rect and target top-left
      withOperation(state, 'Create note', () => {
        createMarkupAnnotation(state, noteRecord)
      })
      const afterCreate = mutationResult(state)
      const created = afterCreate.annotations.find(
        (r): r is PdfNoteAnnotationRecord => r.id === noteId && r.type === 'note',
      )
      assert.ok(created, `${spec.name}: created note must be returned`)
      const createdInspect = inspectFirstTextAnnotation(state, 0)
      assert.equal(createdInspect.noRotate, true, `${spec.name}: IS_NO_ROTATE flag must be preserved`)
      assertRectClose(created.rect, createdInspect.renderedBounds, TOLERANCE, `${spec.name} after create`)
      assertClose(created.rect.x, initialTarget.x, TOLERANCE, `${spec.name} create target x`)
      assertClose(created.rect.y, initialTarget.y, TOLERANCE, `${spec.name} create target y`)

      // 2. Drag / move via updateAnnotationGeometry
      const dragTarget: PdfNormalizedRect = {
        x: 0.6,
        y: 0.55,
        width: created.rect.width,
        height: created.rect.height,
      }
      withOperation(state, 'Drag note', () => {
        updateAnnotationGeometry(state, { ...created, rect: dragTarget })
      })
      const afterDrag = mutationResult(state)
      const dragged = afterDrag.annotations.find(
        (r): r is PdfNoteAnnotationRecord => r.id === noteId && r.type === 'note',
      )
      assert.ok(dragged, `${spec.name}: dragged note must exist`)
      const draggedInspect = inspectFirstTextAnnotation(state, 0)
      assert.equal(draggedInspect.noRotate, true, `${spec.name}: IS_NO_ROTATE preserved after drag`)
      assertRectClose(dragged.rect, draggedInspect.renderedBounds, TOLERANCE, `${spec.name} after drag`)
      assertClose(dragged.rect.x, dragTarget.x, TOLERANCE, `${spec.name} drag target x`)
      assertClose(dragged.rect.y, dragTarget.y, TOLERANCE, `${spec.name} drag target y`)

      // 3. Edit + move via updateReviewAnnotation, then save and reopen
      const editTarget: PdfNormalizedRect = {
        x: 0.2,
        y: 0.7,
        width: dragged.rect.width,
        height: dragged.rect.height,
      }
      withOperation(state, 'Edit note', () => {
        updateReviewAnnotation(state, noteId, { contents: `Updated ${spec.name}`, rect: editTarget }, 0)
      })
      const saved = saveDocument(state)
      const reopened = createState(new Uint8Array(saved.data), `reopen-${spec.name}`)
      try {
        const reopenedOpen = openResult(reopened)
        const reopenedNote = reopenedOpen.annotations.find(
          (r): r is PdfNoteAnnotationRecord => r.id === noteId && r.type === 'note',
        )
        assert.ok(reopenedNote, `${spec.name}: reopened note must exist`)
        assert.equal(reopenedNote.contents, `Updated ${spec.name}`)
        const reopenedInspect = inspectFirstTextAnnotation(reopened, 0)
        assert.equal(reopenedInspect.noRotate, true, `${spec.name}: IS_NO_ROTATE preserved after save/reopen`)
        assertRectClose(reopenedNote.rect, reopenedInspect.renderedBounds, TOLERANCE, `${spec.name} after save/reopen`)
        assertClose(reopenedNote.rect.x, editTarget.x, TOLERANCE, `${spec.name} reopened target x`)
        assertClose(reopenedNote.rect.y, editTarget.y, TOLERANCE, `${spec.name} reopened target y`)
      } finally {
        destroyState(reopened)
      }
    } finally {
      destroyState(state)
    }
  }
}

async function testCreateAtZeroThenRotatePages(): Promise<void> {
  const bytes = buildFixturePdf({ name: 'R0-then-rotate', mediaBox: [0, 0, 595, 842], rotation: 0 })
  const state = createState(bytes, 'rotate-after-create')
  try {
    openResult(state)
    const noteId = crypto.randomUUID()
    withOperation(state, 'Create note at R0', () => {
      createMarkupAnnotation(state, {
        id: noteId,
        type: 'note',
        pageIndex: 0,
        rect: { x: 0.3, y: 0.3, width: 0.05, height: 0.04 },
        color: '#8ce99a',
        opacity: 1,
        contents: 'Created before page rotation',
        icon: 'Comment',
        origin: 'wae',
      })
    })

    withOperation(state, 'Rotate page 90', () => {
      rotatePages(state, [0], 90)
    }, 'assemble')

    const saved = saveDocument(state)
    const reopened = createState(new Uint8Array(saved.data), 'rotate-after-create-reopen')
    try {
      const reopenedOpen = openResult(reopened)
      assert.equal(reopenedOpen.pages[0]?.rotation, 90)
      const note = reopenedOpen.annotations.find(
        (r): r is PdfNoteAnnotationRecord => r.id === noteId && r.type === 'note',
      )
      assert.ok(note, 'note must survive rotatePages(90) and save/reopen')
      const inspect = inspectFirstTextAnnotation(reopened, 0)
      assert.equal(inspect.noRotate, true, 'IS_NO_ROTATE must remain set after rotatePages')
      const iou = computeIoU(note.rect, inspect.renderedBounds)
      assert.ok(iou >= 0.95, `expected IoU >= 0.95 after rotatePages(90), got ${iou}`)
    } finally {
      destroyState(reopened)
    }
  } finally {
    destroyState(state)
  }
}

async function testThirdPartyRotatedNoRotateNote(): Promise<void> {
  for (const rotation of [90, 180, 270] as const) {
    const pdfBytes = withPdfHandles((own) => {
      const doc = own(new mupdf.PDFDocument())
      const pageObj = own(doc.addPage([0, 0, 595, 842], rotation, {}, ''))
      const cropArr = own(doc.newArray())
      for (const v of [40, 50, 555, 792]) cropArr.push(own(doc.newReal(v)))
      pageObj.put('CropBox', cropArr)
      doc.insertPage(-1, pageObj)

      const page = own(doc.loadPage(0))
      const extNote = own(page.createAnnotation('Text'))
      extNote.setRect([200, 180, 224, 204])
      extNote.setFlags(extNote.getFlags() | mupdf.PDFAnnotation.IS_NO_ROTATE)
      extNote.setContents(`Third-party note R${rotation}`)
      extNote.setAuthor('ExternalAuthor')
      extNote.update()

      const buf = own(doc.saveToBuffer(''))
      return Uint8Array.from(buf.asUint8Array())
    })

    const state = createState(pdfBytes, `ext-note-r${rotation}`)
    try {
      const opened = openResult(state)
      const ext = opened.annotations.find(
        (r): r is PdfExternalAnnotationRecord => r.type === 'external' && r.subtype === 'Text',
      )
      assert.ok(ext, `R${rotation}: third-party Text annotation must be discovered`)
      assert.equal(ext.contents, `Third-party note R${rotation}`)
      const inspect = inspectFirstTextAnnotation(state, 0)
      assert.equal(inspect.noRotate, true, `R${rotation}: external note must keep IS_NO_ROTATE`)
      const iou = computeIoU(ext.rect, inspect.renderedBounds)
      assert.ok(iou >= 0.95, `R${rotation}: expected external note IoU >= 0.95, got ${iou}`)
    } finally {
      destroyState(state)
    }
  }
}

async function testNonNoRotateAnnotationsUnaffected(): Promise<void> {
  const bytes = buildFixturePdf({
    name: 'CropBox-Rotate90-Markup',
    mediaBox: [0, 0, 595, 842],
    cropBox: [50, 60, 545, 782],
    rotation: 90,
  })
  const state = createState(bytes, 'non-no-rotate-markup')
  try {
    openResult(state)
    const hlId = crypto.randomUUID()
    const hlRecord: PdfMarkupAnnotationRecord = {
      id: hlId,
      type: 'highlight',
      pageIndex: 0,
      rect: { x: 0.2, y: 0.25, width: 0.3, height: 0.05 },
      quadPoints: [[0.2, 0.25, 0.5, 0.25, 0.2, 0.3, 0.5, 0.3]],
      color: '#ffe066',
      opacity: 0.4,
      contents: 'Rotated highlight',
      origin: 'wae',
    }
    withOperation(state, 'Create highlight', () => {
      createMarkupAnnotation(state, hlRecord)
    })
    const hl = listAnnotations(state).find((r) => r.id === hlId)
    assert.ok(hl && hl.type === 'highlight')
    assert.equal(hl.quadPoints.length, 1)
    for (let i = 0; i < 8; i += 1) {
      assertClose(hl.quadPoints[0]![i]!, hlRecord.quadPoints[0]![i]!, TOLERANCE, `highlight quad[${i}]`)
    }
    const page = state.document.loadPage(0)
    try {
      const annots = page.getAnnotations()
      try {
        const hlAnnot = annots.find((a) => a.getType() === 'Highlight')
        assert.ok(hlAnnot, 'expected Highlight annotation on page')
        assert.equal(hasNoRotateFlag(hlAnnot), false, 'Highlight must not have IS_NO_ROTATE')
        assertRectClose(hl.rect, normalizeRect(page, hlAnnot.getBounds()), TOLERANCE, 'highlight rect matches getBounds()')
      } finally {
        annots.forEach(destroyObject)
      }
    } finally {
      destroyObject(page)
    }
  } finally {
    destroyState(state)
  }
}

async function main(): Promise<void> {
  await initializeMuPdf()
  await testCompositePageRoundTrips()
  await testCreateAtZeroThenRotatePages()
  await testThirdPartyRotatedNoRotateNote()
  await testNonNoRotateAnnotationsUnaffected()
  console.log('test-pdf-note-no-rotate-bounds: ok')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
