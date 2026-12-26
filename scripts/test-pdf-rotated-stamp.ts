import assert from 'node:assert/strict'
import { initializeMuPdf, mupdf, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { createImageAnnotation, updateAnnotationGeometry, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import { readWaeRecord } from '../src/lightweight-office/pdf/mupdf-annotations'
import { denormalizeRect, pageBounds } from '../src/lightweight-office/pdf/mupdf-geometry'
import type { PdfImageAnnotationRecord, PdfNormalizedRect } from '../src/lightweight-office/pdf/mupdf-protocol'
import { withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'

interface PageSpec {
  mediaBox: [number, number, number, number]
  cropBox?: [number, number, number, number]
  pageRotate?: number
  parentRotate?: number
}

function createState(pdfBytes: Uint8Array): OpenDocumentState {
  const document = new mupdf.PDFDocument(pdfBytes)
  document.enableJournal()
  return {
    documentId: 'rotated-stamp-test',
    document,
    encrypted: false,
    authenticated: true,
    journalEnabled: true,
    fonts: new Map(),
    fontDescriptors: new Map(),
  }
}

function destroyState(state: OpenDocumentState): void {
  for (const font of state.fonts.values()) font.destroy()
  state.fonts.clear()
  state.fontDescriptors.clear()
  state.document.destroy()
}

function buildPdf(spec: PageSpec): Uint8Array {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const pageObj = own(doc.addPage(spec.mediaBox, 0, {}, ''))
    if (spec.cropBox) {
      const crop = own(doc.newArray())
      for (const value of spec.cropBox) crop.push(own(doc.newReal(value)))
      pageObj.put('CropBox', crop)
    }
    if (spec.pageRotate !== undefined) {
      pageObj.put('Rotate', own(doc.newInteger(spec.pageRotate)))
    }
    doc.insertPage(-1, pageObj)
    if (spec.parentRotate !== undefined) {
      const root = own(doc.getTrailer().get('Root'))
      const pages = own(root.get('Pages'))
      pages.put('Rotate', own(doc.newInteger(spec.parentRotate)))
    }
    return Uint8Array.from(own(doc.saveToBuffer('')).asUint8Array())
  })
}

/**
 * Build an asymmetric 40x20 RGBA PNG with 4 distinct color quadrants and a
 * transparent center patch so any 90/180/270 rotation, flip, or alpha loss
 * is unambiguously detectable.
 * - Top-Left: Red (255, 0, 0, 255)
 * - Top-Right: Green (0, 255, 0, 255)
 * - Bottom-Left: Blue (0, 0, 255, 255)
 * - Bottom-Right: Yellow (255, 255, 0, 255)
 * - Center (x in [17..22], y in [7..12]): Transparent (0, 0, 0, 0)
 */
function buildAsymmetricPng(): ArrayBuffer {
  return withPdfHandles((own) => {
    const pm = own(new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 40, 20], true))
    const px = pm.getPixels()
    for (let y = 0; y < 20; y += 1) {
      for (let x = 0; x < 40; x += 1) {
        const i = (y * 40 + x) * 4
        if (x >= 17 && x <= 22 && y >= 7 && y <= 12) {
          px[i] = 0
          px[i + 1] = 0
          px[i + 2] = 0
          px[i + 3] = 0
        } else if (y < 10 && x < 20) {
          px[i] = 255
          px[i + 1] = 0
          px[i + 2] = 0
          px[i + 3] = 255
        } else if (y < 10 && x >= 20) {
          px[i] = 0
          px[i + 1] = 255
          px[i + 2] = 0
          px[i + 3] = 255
        } else if (y >= 10 && x < 20) {
          px[i] = 0
          px[i + 1] = 0
          px[i + 2] = 255
          px[i + 3] = 255
        } else {
          px[i] = 255
          px[i + 1] = 255
          px[i + 2] = 0
          px[i + 3] = 255
        }
      }
    }
    const bytes = pm.asPNG()
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    return copy.buffer
  })
}

function samplePixel(
  pixmap: InstanceType<typeof mupdf.Pixmap>,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  fx: number,
  fy: number,
): number[] {
  const w = pixmap.getWidth()
  const h = pixmap.getHeight()
  const n = pixmap.getNumberOfComponents()
  const data = pixmap.getPixels()
  const x = Math.min(w - 1, Math.max(0, Math.floor(x0 + (x1 - x0) * fx)))
  const y = Math.min(h - 1, Math.max(0, Math.floor(y0 + (y1 - y0) * fy)))
  const i = (y * w + x) * n
  return Array.from(data.slice(i, i + n))
}

function assertColorNear(
  actual: number[],
  expected: number[],
  tolerance: number,
  message: string,
): void {
  assert.ok(actual.length >= expected.length, `${message}: expected ${expected.length} channels, got ${actual.length}`)
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(
      Math.abs(actual[i]! - expected[i]!) <= tolerance,
      `${message}: channel ${i} mismatch (actual=${JSON.stringify(actual)}, expected=${JSON.stringify(expected)})`,
    )
  }
}

function assertUprightQuadrants(
  pixmap: InstanceType<typeof mupdf.Pixmap>,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  hasAlpha: boolean,
  label: string,
): void {
  const tl = samplePixel(pixmap, x0, y0, x1, y1, 0.2, 0.2)
  const tr = samplePixel(pixmap, x0, y0, x1, y1, 0.8, 0.2)
  const bl = samplePixel(pixmap, x0, y0, x1, y1, 0.2, 0.8)
  const br = samplePixel(pixmap, x0, y0, x1, y1, 0.8, 0.8)
  const center = samplePixel(pixmap, x0, y0, x1, y1, 0.5, 0.5)

  assertColorNear(tl, hasAlpha ? [255, 0, 0, 255] : [255, 0, 0], 15, `${label} TL (Red)`)
  assertColorNear(tr, hasAlpha ? [0, 255, 0, 255] : [0, 255, 0], 15, `${label} TR (Green)`)
  assertColorNear(bl, hasAlpha ? [0, 0, 255, 255] : [0, 0, 255], 15, `${label} BL (Blue)`)
  assertColorNear(br, hasAlpha ? [255, 255, 0, 255] : [255, 255, 0], 15, `${label} BR (Yellow)`)
  if (hasAlpha) {
    assert.ok(center[3]! <= 15, `${label} Center alpha should be transparent, got ${JSON.stringify(center)}`)
  } else {
    assertColorNear(center, [255, 255, 255], 15, `${label} Center should show white page background through alpha`)
  }
}

function verifyDocumentStamp(
  document: InstanceType<typeof mupdf.PDFDocument>,
  expectedId: string,
  expectedRect: PdfNormalizedRect,
  label: string,
): void {
  withPdfHandles((own) => {
    const page = own(document.loadPage(0))
    const bounds = pageBounds(page)
    const visualRect = denormalizeRect(page, expectedRect)
    const expectedW = visualRect[2] - visualRect[0]
    const expectedH = visualRect[3] - visualRect[1]

    const annots = page.getAnnotations()
    try {
      assert.equal(annots.length, 1, `${label}: expected 1 annotation, got ${annots.length}`)
      const annot = annots[0]!
      assert.equal(annot.getType(), 'Stamp', `${label}: expected Stamp annotation`)
      assert.ok(
        (annot.getFlags() & mupdf.PDFAnnotation.IS_PRINT) !== 0,
        `${label}: expected IS_PRINT flag on stamp annotation`,
      )

      const annotRect = annot.getRect()
      for (let i = 0; i < 4; i += 1) {
        assert.ok(
          Math.abs(annotRect[i]! - visualRect[i]!) <= 1.5,
          `${label}: annotation visual rect[${i}] mismatch: got ${annotRect[i]}, expected ${visualRect[i]}`,
        )
      }

      // 1. Verify live previewPng produced by readWaeRecord -> annotation.toPixmap
      const record = readWaeRecord(page, 0, annot, true)
      assert.ok(record && record.type === 'image', `${label}: expected WAE image record`)
      assert.equal(record.id, expectedId, `${label}: unexpected record id`)
      assert.ok(record.previewPng && record.previewPng.byteLength > 0, `${label}: expected previewPng bytes`)

      const previewImg = own(new mupdf.Image(record.previewPng))
      const previewPm = own(previewImg.toPixmap())
      const expectedAspect = expectedW / expectedH
      const actualAspect = previewPm.getWidth() / previewPm.getHeight()
      assert.ok(
        Math.abs(actualAspect - expectedAspect) / expectedAspect < 0.08,
        `${label}: previewPng aspect ratio ${actualAspect.toFixed(3)} does not match visual rect aspect ${expectedAspect.toFixed(3)} (${previewPm.getWidth()}x${previewPm.getHeight()})`,
      )
      assertUprightQuadrants(
        previewPm,
        0,
        0,
        previewPm.getWidth(),
        previewPm.getHeight(),
        previewPm.getNumberOfComponents() === 4,
        `${label} previewPng`,
      )
    } finally {
      for (const annot of annots) annot.destroy()
    }

    // 2. Verify full-page render via page.toPixmap
    const pagePm = own(page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true))
    assertUprightQuadrants(
      pagePm,
      visualRect[0] - bounds[0],
      visualRect[1] - bounds[1],
      visualRect[2] - bounds[0],
      visualRect[3] - bounds[1],
      false,
      `${label} page.toPixmap`,
    )
  })
}

async function main(): Promise<void> {
  await initializeMuPdf()
  const pngBuffer = buildAsymmetricPng()

  const initialRect: PdfNormalizedRect = { x: 0.1, y: 0.2, width: 0.4, height: 0.15 }
  // Move and resize with flipped aspect ratio (narrow & tall) to catch width/height swap bugs.
  const movedRect: PdfNormalizedRect = { x: 0.35, y: 0.3, width: 0.22, height: 0.45 }

  const cases: Array<{ label: string; spec: PageSpec }> = [
    { label: 'omitted /Rotate', spec: { mediaBox: [0, 0, 612, 792] } },
    { label: 'direct /Rotate 0', spec: { mediaBox: [0, 0, 612, 792], pageRotate: 0 } },
    { label: 'direct /Rotate 90', spec: { mediaBox: [0, 0, 612, 792], pageRotate: 90 } },
    { label: 'direct /Rotate 180', spec: { mediaBox: [0, 0, 612, 792], pageRotate: 180 } },
    { label: 'direct /Rotate 270', spec: { mediaBox: [0, 0, 612, 792], pageRotate: 270 } },
    { label: 'negative /Rotate -90', spec: { mediaBox: [0, 0, 612, 792], pageRotate: -90 } },
    { label: 'non-canonical /Rotate 450', spec: { mediaBox: [0, 0, 612, 792], pageRotate: 450 } },
    { label: 'inherited /Pages /Rotate 90', spec: { mediaBox: [0, 0, 612, 792], parentRotate: 90 } },
    { label: 'inherited /Pages /Rotate 180', spec: { mediaBox: [0, 0, 612, 792], parentRotate: 180 } },
    { label: 'inherited /Pages /Rotate 270', spec: { mediaBox: [0, 0, 612, 792], parentRotate: 270 } },
    {
      label: 'non-zero CropBox + /Rotate 0',
      spec: { mediaBox: [0, 0, 700, 900], cropBox: [40, 60, 652, 852], pageRotate: 0 },
    },
    {
      label: 'non-zero CropBox + /Rotate 90',
      spec: { mediaBox: [0, 0, 700, 900], cropBox: [40, 60, 652, 852], pageRotate: 90 },
    },
    {
      label: 'non-zero CropBox + /Rotate 180',
      spec: { mediaBox: [0, 0, 700, 900], cropBox: [40, 60, 652, 852], pageRotate: 180 },
    },
    {
      label: 'non-zero CropBox + /Rotate 270',
      spec: { mediaBox: [0, 0, 700, 900], cropBox: [40, 60, 652, 852], pageRotate: 270 },
    },
  ]

  for (const testCase of cases) {
    const initialPdf = buildPdf(testCase.spec)
    const state = createState(initialPdf)
    try {
      const id = crypto.randomUUID()
      const record: PdfImageAnnotationRecord = {
        id,
        type: 'image',
        pageIndex: 0,
        rect: initialRect,
        mimeType: 'image/png',
      }
      withOperation(state, 'Create stamp', () => {
        createImageAnnotation(state, record, pngBuffer.slice(0))
      })
      verifyDocumentStamp(state.document, id, initialRect, `initial (${testCase.label})`)

      const updatedRecord: PdfImageAnnotationRecord = { ...record, rect: movedRect }
      withOperation(state, 'Move and resize stamp', () => {
        updateAnnotationGeometry(state, updatedRecord)
      })
      verifyDocumentStamp(state.document, id, movedRect, `moved/resized (${testCase.label})`)

      const savedBytes = withPdfHandles((own) => (
        Uint8Array.from(own(state.document.saveToBuffer('')).asUint8Array())
      ))
      withPdfHandles((own) => {
        const reopened = own(new mupdf.PDFDocument(savedBytes))
        verifyDocumentStamp(reopened, id, movedRect, `reopened (${testCase.label})`)
      })
    } finally {
      destroyState(state)
    }
  }

  // Verify undo/redo preserves upright stamp appearance on a rotated page.
  const undoPdf = buildPdf({ mediaBox: [0, 0, 612, 792], pageRotate: 90 })
  const undoState = createState(undoPdf)
  try {
    const id = crypto.randomUUID()
    const record: PdfImageAnnotationRecord = {
      id,
      type: 'image',
      pageIndex: 0,
      rect: initialRect,
      mimeType: 'image/png',
    }
    withOperation(undoState, 'Create stamp', () => {
      createImageAnnotation(undoState, record, pngBuffer.slice(0))
    })
    withOperation(undoState, 'Move stamp', () => {
      updateAnnotationGeometry(undoState, { ...record, rect: movedRect })
    })
    undoState.document.undo()
    verifyDocumentStamp(undoState.document, id, initialRect, 'after undo (/Rotate 90)')
    undoState.document.redo()
    verifyDocumentStamp(undoState.document, id, movedRect, 'after redo (/Rotate 90)')
  } finally {
    destroyState(undoState)
  }

  console.log('test-pdf-rotated-stamp: all rotation, CropBox, move/resize, reopen, and undo/redo cases passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
