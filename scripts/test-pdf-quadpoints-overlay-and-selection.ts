import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  initializeMuPdf,
  mupdf,
  type OpenDocumentState,
} from '../src/lightweight-office/pdf/mupdf-engine'
import { listAnnotations, openResult } from '../src/lightweight-office/pdf/mupdf-annotations'
import { renderPage, saveDocument, textLayerForPage } from '../src/lightweight-office/pdf/mupdf-content'
import { createMarkupAnnotation, rotatePages, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import {
  pdfCanonicalToViewRect,
  pdfQuadPolygonPoints,
  pdfQuadStrikeoutSegment,
  pdfQuadToRect,
  pdfQuadUnderlineSegment,
  pdfRectToOrientedQuad,
  pdfSelectionViewRectToCanonicalQuad,
  pdfViewToCanonicalPoint,
  pdfViewToCanonicalRect,
  resolvePdfTextAngleForRect,
} from '../src/lightweight-office/pdf/pdf-coordinates'
import type {
  PdfAnnotationRecord,
  PdfExternalAnnotationRecord,
  PdfMarkupAnnotationRecord,
  PdfNormalizedQuad,
  PdfNormalizedRect,
  PdfNoteAnnotationRecord,
  PdfRotation,
} from '../src/lightweight-office/pdf/mupdf-protocol'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'
import { destroyObject, withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'
import {
  hitTestReviewMarkupAtPoint,
  PdfReviewAnnotationOverlay,
} from '../src/lightweight-office/editors/PdfAnnotationSidebar'

const EPSILON = 1e-6

function assertClose(actual: number, expected: number, label: string, tolerance = EPSILON): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${expected} (±${tolerance}), got ${actual}`,
  )
}

function createState(pdfBytes: Uint8Array, id: string): OpenDocumentState {
  const document = new mupdf.PDFDocument(pdfBytes)
  document.enableJournal()
  return {
    documentId: id,
    document,
    encrypted: false,
    authenticated: true,
    journalEnabled: true,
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

function buildCompositeTestPdf(): Uint8Array {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))

    // P0: Control page (Rotate 0, upright horizontal text)
    const p0 = own(
      doc.addPage(
        [0, 0, 595, 842],
        0,
        { Font: { F1: font } },
        'BT /F1 18 Tf 100 700 Td (Control Page Horizontal Text) Tj ET',
      ),
    )
    doc.insertPage(-1, p0)

    // P1: Composite page (CropBox [100, 140, 540, 820] + Rotate 90 => angle=90 vertical text)
    const p1 = own(
      doc.addPage(
        [0, 0, 640, 960],
        0,
        { Font: { F1: font } },
        'BT /F1 18 Tf 150 500 Td (Composite CropBox Rotate 90 Text) Tj ET',
      ),
    )
    const cropBox = own(doc.newArray())
    for (const value of [100, 140, 540, 820]) {
      cropBox.push(own(doc.newReal(value)))
    }
    p1.put('CropBox', cropBox)
    p1.put('Rotate', own(doc.newInteger(90)))
    doc.insertPage(-1, p1)

    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array())
  })
}

interface PixelEnvelope {
  count: number
  minX: number
  maxX: number
  minY: number
  maxY: number
  pixelWidth: number
  pixelHeight: number
  orientation: 'horizontal' | 'vertical'
}

function measureColorEnvelope(
  rgba: ArrayBuffer,
  width: number,
  height: number,
  predicate: (r: number, g: number, b: number) => boolean,
): PixelEnvelope {
  const bytes = new Uint8Array(rgba)
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1
  let count = 0
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4
      if (predicate(bytes[idx]!, bytes[idx + 1]!, bytes[idx + 2]!)) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
        count += 1
      }
    }
  }
  assert.ok(count > 0, 'expected non-empty rendered annotation pixels')
  const pixelWidth = maxX - minX + 1
  const pixelHeight = maxY - minY + 1
  return {
    count,
    minX: minX / width,
    maxX: maxX / width,
    minY: minY / height,
    maxY: maxY / height,
    pixelWidth,
    pixelHeight,
    orientation: pixelHeight > pixelWidth ? 'vertical' : 'horizontal',
  }
}

function parseSvgLine(markup: string): { x1: number; y1: number; x2: number; y2: number } {
  const match = markup.match(/<line[^>]*x1="([^"]+)"[^>]*y1="([^"]+)"[^>]*x2="([^"]+)"[^>]*y2="([^"]+)"/)
  assert.ok(match, `expected <line> element in SVG markup: ${markup}`)
  return {
    x1: Number(match[1]) / 100,
    y1: Number(match[2]) / 100,
    x2: Number(match[3]) / 100,
    y2: Number(match[4]) / 100,
  }
}

function testPureQuadGeometry(): void {
  const rect: PdfNormalizedRect = { x: 0.2, y: 0.3, width: 0.4, height: 0.05 }

  // 1. Oriented quad + underline/strikeout segments for 0 / 90 / 180 / 270
  {
    const q0 = pdfRectToOrientedQuad(rect, 0)
    const ul0 = pdfQuadUnderlineSegment(q0, 0)
    const so0 = pdfQuadStrikeoutSegment(q0)
    assertClose(ul0.x1, 0.2, 'angle=0 ul.x1')
    assertClose(ul0.y1, 0.35, 'angle=0 ul.y1')
    assertClose(ul0.x2, 0.6, 'angle=0 ul.x2')
    assertClose(ul0.y2, 0.35, 'angle=0 ul.y2')
    assertClose(so0.y1, 0.325, 'angle=0 so.y1')
    assertClose(so0.y2, 0.325, 'angle=0 so.y2')

    const vRect: PdfNormalizedRect = { x: 0.5, y: 0.1, width: 0.04, height: 0.5 }
    const q90 = pdfRectToOrientedQuad(vRect, 90)
    const ul90 = pdfQuadUnderlineSegment(q90, 0)
    const so90 = pdfQuadStrikeoutSegment(q90)
    assertClose(ul90.x1, 0.5, 'angle=90 ul.x1 (left baseline)')
    assertClose(ul90.x2, 0.5, 'angle=90 ul.x2 (left baseline)')
    assertClose(ul90.y1, 0.1, 'angle=90 ul.y1')
    assertClose(ul90.y2, 0.6, 'angle=90 ul.y2')
    assertClose(so90.x1, 0.52, 'angle=90 so.x1')
    assertClose(so90.x2, 0.52, 'angle=90 so.x2')
    assertClose(so90.y1, 0.1, 'angle=90 so.y1')
    assertClose(so90.y2, 0.6, 'angle=90 so.y2')

    const q180 = pdfRectToOrientedQuad(rect, 180)
    const ul180 = pdfQuadUnderlineSegment(q180, 0)
    assertClose(ul180.y1, 0.3, 'angle=180 ul.y1 (top baseline)')
    assertClose(ul180.y2, 0.3, 'angle=180 ul.y2 (top baseline)')
    assertClose(ul180.x1, 0.6, 'angle=180 ul.x1')
    assertClose(ul180.x2, 0.2, 'angle=180 ul.x2')

    const q270 = pdfRectToOrientedQuad(vRect, 270)
    const ul270 = pdfQuadUnderlineSegment(q270, 0)
    assertClose(ul270.x1, 0.54, 'angle=270 ul.x1 (right baseline)')
    assertClose(ul270.x2, 0.54, 'angle=270 ul.x2 (right baseline)')
    assertClose(ul270.y1, 0.6, 'angle=270 ul.y1')
    assertClose(ul270.y2, 0.1, 'angle=270 ul.y2')
  }

  // 2. Non-axis-aligned skewed quad polygon order and underline/strikeout vectors
  {
    const skewed: PdfNormalizedQuad = [0.2, 0.2, 0.5, 0.3, 0.15, 0.3, 0.45, 0.4]
    const poly = pdfQuadPolygonPoints(skewed)
    assert.deepEqual(poly, [
      { x: 0.2, y: 0.2 },
      { x: 0.5, y: 0.3 },
      { x: 0.45, y: 0.4 },
      { x: 0.15, y: 0.3 },
    ])
    const ul = pdfQuadUnderlineSegment(skewed, 0)
    assertClose(ul.x1, 0.15, 'skewed ul.x1')
    assertClose(ul.y1, 0.3, 'skewed ul.y1')
    assertClose(ul.x2, 0.45, 'skewed ul.x2')
    assertClose(ul.y2, 0.4, 'skewed ul.y2')
    const so = pdfQuadStrikeoutSegment(skewed)
    assertClose(so.x1, 0.175, 'skewed so.x1')
    assertClose(so.y1, 0.25, 'skewed so.y1')
    assertClose(so.x2, 0.475, 'skewed so.x2')
    assertClose(so.y2, 0.35, 'skewed so.y2')
  }

  // 3. View rotation + text angle round-trip across all 16 cardinal combinations
  const rotations: PdfRotation[] = [0, 90, 180, 270]
  for (const viewRotation of rotations) {
    for (const textAngle of rotations) {
      const canonicalRect: PdfNormalizedRect = { x: 0.15, y: 0.25, width: 0.3, height: 0.08 }
      const viewRect = pdfCanonicalToViewRect(canonicalRect, viewRotation)
      const quad = pdfSelectionViewRectToCanonicalQuad(viewRect, viewRotation, textAngle)
      const expected = pdfRectToOrientedQuad(canonicalRect, textAngle)
      for (let i = 0; i < 8; i += 1) {
        assertClose(quad[i]!, expected[i]!, `view=${viewRotation},text=${textAngle},q[${i}]`)
      }
    }
    // Fallback without textAngle preserves viewport upright orientation inverse-rotated to canonical
    const viewRect: PdfNormalizedRect = { x: 0.1, y: 0.2, width: 0.5, height: 0.05 }
    const fallbackQuad = pdfSelectionViewRectToCanonicalQuad(viewRect, viewRotation)
    const canonicalBounds = pdfViewToCanonicalRect(viewRect, viewRotation)
    const expectedAngle = (((360 - viewRotation) % 360) as PdfRotation)
    const expectedQuad = pdfRectToOrientedQuad(canonicalBounds, expectedAngle)
    for (let i = 0; i < 8; i += 1) {
      assertClose(fallbackQuad[i]!, expectedQuad[i]!, `fallback view=${viewRotation},q[${i}]`)
    }
  }

  // 4. resolvePdfTextAngleForRect picks largest overlap and handles implicit upright / vertical
  {
    const lines = [
      { x: 0.1, y: 0.1, width: 0.5, height: 0.04 },
      { x: 0.7, y: 0.1, width: 0.04, height: 0.6, angle: 90 as PdfRotation, vertical: true },
      { x: 0.8, y: 0.1, width: 0.04, height: 0.6, angle: 270 as PdfRotation, vertical: true },
      { x: 0.1, y: 0.8, width: 0.5, height: 0.04, angle: 180 as PdfRotation },
      { x: 0.9, y: 0.1, width: 0.04, height: 0.5, vertical: true },
    ]
    assert.equal(resolvePdfTextAngleForRect({ x: 0.15, y: 0.105, width: 0.2, height: 0.03 }, lines), 0)
    assert.equal(resolvePdfTextAngleForRect({ x: 0.705, y: 0.2, width: 0.03, height: 0.2 }, lines), 90)
    assert.equal(resolvePdfTextAngleForRect({ x: 0.805, y: 0.2, width: 0.03, height: 0.2 }, lines), 270)
    assert.equal(resolvePdfTextAngleForRect({ x: 0.2, y: 0.805, width: 0.2, height: 0.03 }, lines), 180)
    assert.equal(resolvePdfTextAngleForRect({ x: 0.905, y: 0.2, width: 0.03, height: 0.2 }, lines), 90)
    assert.equal(resolvePdfTextAngleForRect({ x: 0.4, y: 0.5, width: 0.05, height: 0.05 }, lines), undefined)
  }
}

function testOverlaySsrRendering(): void {
  const skewedQuad: PdfNormalizedQuad = [0.2, 0.2, 0.5, 0.3, 0.15, 0.3, 0.45, 0.4]
  const highlightRecord: PdfMarkupAnnotationRecord = {
    id: 'hl-skew',
    type: 'highlight',
    pageIndex: 0,
    rect: pdfQuadToRect(skewedQuad),
    quadPoints: [skewedQuad],
    color: '#ffe066',
    opacity: 0.4,
    contents: '',
    origin: 'wae',
  }
  const hlMarkup = renderToStaticMarkup(
    React.createElement(PdfReviewAnnotationOverlay, {
      annotation: highlightRecord,
      selected: false,
      pointerEnabled: true,
      editMode: false,
      onSelect: () => {},
    }),
  )
  assert.match(hlMarkup, /<svg[^>]*class="[^"]*pointer-events-none[^"]*"/)
  assert.match(hlMarkup, /<polygon[^>]*points="20,20 50,30 45,40 15,30"/)
  // Browse mode keeps hit targets pointer-events: none so text drag-selection is never blocked
  assert.match(hlMarkup, /pointer-events:none/)
  assert.doesNotMatch(hlMarkup, /pointer-events:auto/)

  for (const kind of ['underline', 'strikeout'] as const) {
    const browseMarkup = renderToStaticMarkup(
      React.createElement(PdfReviewAnnotationOverlay, {
        annotation: { ...highlightRecord, id: `browse-${kind}`, type: kind },
        selected: false,
        pointerEnabled: true,
        editMode: false,
        onSelect: () => {},
      }),
    )
    assert.match(browseMarkup, /pointer-events:none/, `browse ${kind} must not intercept text selection`)
    assert.doesNotMatch(browseMarkup, /pointer-events:auto/, `browse ${kind} must not enable quad pointer-events`)

    const editMarkup = renderToStaticMarkup(
      React.createElement(PdfReviewAnnotationOverlay, {
        annotation: { ...highlightRecord, id: `edit-${kind}`, type: kind },
        selected: false,
        pointerEnabled: true,
        editMode: true,
        onSelect: () => {},
      }),
    )
    assert.match(editMarkup, /pointer-events:auto/, `edit ${kind} should enable quad pointer-events`)
  }
}

function testReviewMarkupHitTest(): void {
  const bottomHighlightRect: PdfNormalizedRect = { x: 0.1, y: 0.2, width: 0.35, height: 0.06 }
  const topUnderlineRect: PdfNormalizedRect = { x: 0.25, y: 0.21, width: 0.3, height: 0.04 }
  const strikeoutRect: PdfNormalizedRect = { x: 0.15, y: 0.5, width: 0.4, height: 0.05 }
  const skewedQuad: PdfNormalizedQuad = [0.2, 0.7, 0.5, 0.8, 0.15, 0.8, 0.45, 0.9]
  const fallbackRect: PdfNormalizedRect = { x: 0.65, y: 0.15, width: 0.2, height: 0.05 }

  const bottomHighlight: PdfMarkupAnnotationRecord = {
    id: 'hl-bottom',
    type: 'highlight',
    pageIndex: 0,
    rect: bottomHighlightRect,
    quadPoints: [pdfRectToOrientedQuad(bottomHighlightRect, 0)],
    color: '#ffe066',
    opacity: 0.4,
    contents: 'bottom',
    origin: 'wae',
  }
  const topUnderline: PdfMarkupAnnotationRecord = {
    id: 'ul-top',
    type: 'underline',
    pageIndex: 0,
    rect: topUnderlineRect,
    quadPoints: [pdfRectToOrientedQuad(topUnderlineRect, 0)],
    color: '#0000ff',
    opacity: 1,
    contents: 'top',
    origin: 'wae',
  }
  const strikeout: PdfMarkupAnnotationRecord = {
    id: 'so-mid',
    type: 'strikeout',
    pageIndex: 0,
    rect: strikeoutRect,
    quadPoints: [pdfRectToOrientedQuad(strikeoutRect, 0)],
    color: '#ff0000',
    opacity: 1,
    contents: 'strikeout',
    origin: 'wae',
  }
  const skewedHighlight: PdfMarkupAnnotationRecord = {
    id: 'hl-skewed',
    type: 'highlight',
    pageIndex: 0,
    rect: pdfQuadToRect(skewedQuad),
    quadPoints: [skewedQuad],
    color: '#ffe066',
    opacity: 0.4,
    contents: 'skewed',
    origin: 'wae',
  }
  const externalRectFallback: PdfExternalAnnotationRecord = {
    id: 'ext-fallback',
    type: 'external',
    subtype: 'Highlight',
    pageIndex: 0,
    rect: fallbackRect,
    quadPoints: [],
    color: '#ffe066',
    opacity: 0.4,
    contents: 'external without quads',
    origin: 'external',
  }
  const noteOverlay: PdfNoteAnnotationRecord = {
    id: 'note-ignored',
    type: 'note',
    pageIndex: 0,
    rect: bottomHighlightRect,
    color: '#ffd43b',
    opacity: 1,
    contents: 'sticky note',
    origin: 'wae',
  }
  const externalFreeText: PdfExternalAnnotationRecord = {
    id: 'ext-freetext-ignored',
    type: 'external',
    subtype: 'FreeText',
    pageIndex: 0,
    rect: strikeoutRect,
    color: '#111111',
    opacity: 1,
    contents: 'freetext',
    origin: 'external',
  }

  const annotations: PdfAnnotationRecord[] = [
    bottomHighlight,
    topUnderline,
    strikeout,
    skewedHighlight,
    externalRectFallback,
    noteOverlay,
    externalFreeText,
  ]

  // 1. Overlapping markups return the topmost (last-drawn) markup; non-markup records are ignored
  assert.equal(hitTestReviewMarkupAtPoint(annotations, { x: 0.3, y: 0.23 })?.id, 'ul-top')
  assert.equal(hitTestReviewMarkupAtPoint(annotations, { x: 0.15, y: 0.23 })?.id, 'hl-bottom')
  assert.equal(hitTestReviewMarkupAtPoint(annotations, { x: 0.35, y: 0.525 })?.id, 'so-mid')
  assert.equal(hitTestReviewMarkupAtPoint(annotations, { x: 0.75, y: 0.175 })?.id, 'ext-fallback')
  assert.equal(hitTestReviewMarkupAtPoint(annotations, { x: 0.02, y: 0.02 }), null)
  assert.equal(hitTestReviewMarkupAtPoint(annotations, { x: -0.1, y: 0.23 }), null)
  assert.equal(hitTestReviewMarkupAtPoint(annotations, { x: Number.NaN, y: 0.23 }), null)

  // 2. Skewed quad: inside polygon hits, AABB corner outside polygon misses
  assert.equal(hitTestReviewMarkupAtPoint(annotations, { x: 0.325, y: 0.8 })?.id, 'hl-skewed')
  assert.equal(hitTestReviewMarkupAtPoint(annotations, { x: 0.48, y: 0.71 }), null)

  // 3. Normal (0°) and rotated (90°/180°/270°) page view coordinates round-trip into canonical hits
  const targets: Array<{ id: string; rect: PdfNormalizedRect }> = [
    { id: 'hl-bottom', rect: { x: 0.12, y: 0.21, width: 0.08, height: 0.04 } },
    { id: 'ul-top', rect: topUnderlineRect },
    { id: 'so-mid', rect: strikeoutRect },
    { id: 'ext-fallback', rect: fallbackRect },
  ]
  for (const rotation of [0, 90, 180, 270] as const) {
    for (const target of targets) {
      const viewRect = pdfCanonicalToViewRect(target.rect, rotation)
      const viewClickPoint = {
        x: viewRect.x + viewRect.width / 2,
        y: viewRect.y + viewRect.height / 2,
      }
      const canonicalClickPoint = pdfViewToCanonicalPoint(viewClickPoint, rotation)
      const hit = hitTestReviewMarkupAtPoint(annotations, canonicalClickPoint)
      assert.equal(
        hit?.id,
        target.id,
        `rotation=${rotation}: expected view click (${viewClickPoint.x.toFixed(3)}, ${viewClickPoint.y.toFixed(3)}) to hit ${target.id}`,
      )
    }
    const emptyViewRect = pdfCanonicalToViewRect({ x: 0.9, y: 0.9, width: 0.05, height: 0.05 }, rotation)
    const emptyCanonicalPoint = pdfViewToCanonicalPoint(
      { x: emptyViewRect.x + emptyViewRect.width / 2, y: emptyViewRect.y + emptyViewRect.height / 2 },
      rotation,
    )
    assert.equal(
      hitTestReviewMarkupAtPoint(annotations, emptyCanonicalPoint),
      null,
      `rotation=${rotation}: expected empty area click to return null`,
    )
  }
}

async function testEndToEndMuPdfAlignment(): Promise<void> {
  await initializeMuPdf()
  const state = createState(buildCompositeTestPdf(), 'quad-e2e')
  try {
    // Part A: Control page P0 rotated 0 -> 90 -> 180 -> 270
    const p0Layer = textLayerForPage(state, 0)
    const p0Line = p0Layer.lines[0]!
    const p0Rect: PdfNormalizedRect = {
      x: p0Line.x,
      y: p0Line.y,
      width: p0Line.width,
      height: p0Line.height,
    }
    const p0Quad = pdfSelectionViewRectToCanonicalQuad(
      p0Rect,
      0,
      resolvePdfTextAngleForRect(p0Rect, p0Layer.lines),
    )

    const ulId = crypto.randomUUID()
    const soId = crypto.randomUUID()
    withOperation(state, 'Create P0 underline and strikeout', () => {
      createMarkupAnnotation(state, {
        id: ulId,
        type: 'underline',
        pageIndex: 0,
        rect: p0Rect,
        quadPoints: [p0Quad],
        color: '#0000ff',
        opacity: 1,
        contents: '',
        origin: 'wae',
      })
      createMarkupAnnotation(state, {
        id: soId,
        type: 'strikeout',
        pageIndex: 0,
        rect: p0Rect,
        quadPoints: [p0Quad],
        color: '#ff0000',
        opacity: 1,
        contents: '',
        origin: 'wae',
      })
    })

    for (const rot of [0, 90, 180, 270] as const) {
      if (rot > 0) {
        withOperation(state, `Rotate P0 to ${rot}`, () => {
          rotatePages(state, [0], 90)
        })
      }
      const saved = saveDocument(state)
      const reopened = createState(new Uint8Array(saved.data), `reopen-p0-${rot}`)
      try {
        const opened = openResult(reopened)
        const p0Annots = opened.annotations.filter((a) => a.pageIndex === 0)
        const ulAnnot = p0Annots.find((a) => a.id === ulId) as PdfMarkupAnnotationRecord | undefined
        const soAnnot = p0Annots.find((a) => a.id === soId) as PdfMarkupAnnotationRecord | undefined
        assert.ok(ulAnnot && soAnnot, `P0 rot=${rot}: missing persisted annotations`)

        const ulMarkup = renderToStaticMarkup(
          React.createElement(PdfReviewAnnotationOverlay, {
            annotation: ulAnnot,
            selected: false,
            pointerEnabled: true,
            editMode: false,
            onSelect: () => {},
          }),
        )
        const soMarkup = renderToStaticMarkup(
          React.createElement(PdfReviewAnnotationOverlay, {
            annotation: soAnnot,
            selected: false,
            pointerEnabled: true,
            editMode: false,
            onSelect: () => {},
          }),
        )
        const ulLine = parseSvgLine(ulMarkup)
        const soLine = parseSvgLine(soMarkup)

        const rendered = await renderPage(reopened, 0, 600, 0, { includeWaeAnnotations: true })
        assert.ok(rendered.rgba)
        const blueEnv = measureColorEnvelope(
          rendered.rgba,
          rendered.width,
          rendered.height,
          (r, g, b) => b > 180 && r < 80 && g < 80,
        )
        const redEnv = measureColorEnvelope(
          rendered.rgba,
          rendered.width,
          rendered.height,
          (r, g, b) => r > 180 && g < 80 && b < 80,
        )

        const expectedOrientation = rot === 90 || rot === 270 ? 'vertical' : 'horizontal'
        assert.equal(blueEnv.orientation, expectedOrientation, `P0 rot=${rot}: MuPDF underline orientation`)
        assert.equal(redEnv.orientation, expectedOrientation, `P0 rot=${rot}: MuPDF strikeout orientation`)

        const ulDomOrientation = Math.abs(ulLine.y2 - ulLine.y1) > Math.abs(ulLine.x2 - ulLine.x1)
          ? 'vertical'
          : 'horizontal'
        const soDomOrientation = Math.abs(soLine.y2 - soLine.y1) > Math.abs(soLine.x2 - soLine.x1)
          ? 'vertical'
          : 'horizontal'
        assert.equal(ulDomOrientation, expectedOrientation, `P0 rot=${rot}: SVG underline orientation`)
        assert.equal(soDomOrientation, expectedOrientation, `P0 rot=${rot}: SVG strikeout orientation`)

        // Compare SVG segment midpoints & spans against MuPDF baked pixel envelopes
        const ulMidX = (ulLine.x1 + ulLine.x2) / 2
        const ulMidY = (ulLine.y1 + ulLine.y2) / 2
        const soMidX = (soLine.x1 + soLine.x2) / 2
        const soMidY = (soLine.y1 + soLine.y2) / 2
        assertClose(ulMidX, (blueEnv.minX + blueEnv.maxX) / 2, `P0 rot=${rot}: UL midX`, 0.015)
        assertClose(ulMidY, (blueEnv.minY + blueEnv.maxY) / 2, `P0 rot=${rot}: UL midY`, 0.015)
        assertClose(soMidX, (redEnv.minX + redEnv.maxX) / 2, `P0 rot=${rot}: SO midX`, 0.015)
        assertClose(soMidY, (redEnv.minY + redEnv.maxY) / 2, `P0 rot=${rot}: SO midY`, 0.015)
      } finally {
        destroyState(reopened)
      }
    }

    // Part B: Composite page P1 (CropBox [100,140,540,820] + Rotate 90, angle=90 vertical text)
    // Verify selection-based creation under all temporary view rotations 0 / 90 / 180 / 270
    const p1Layer = textLayerForPage(state, 1)
    assert.equal(p1Layer.lines.length, 1)
    const p1Line = p1Layer.lines[0]!
    assert.equal(p1Line.angle, 90, 'P1 text line should have angle=90')
    const p1CanonicalRect: PdfNormalizedRect = {
      x: p1Line.x,
      y: p1Line.y,
      width: p1Line.width,
      height: p1Line.height,
    }

    for (const viewRotation of [0, 90, 180, 270] as const) {
      const p1State = createState(buildCompositeTestPdf(), `p1-view-${viewRotation}`)
      try {
        const viewRect = pdfCanonicalToViewRect(p1CanonicalRect, viewRotation)
        const canonical = pdfViewToCanonicalRect(viewRect, viewRotation)
        const textAngle = resolvePdfTextAngleForRect(canonical, p1Layer.lines)
        assert.equal(textAngle, 90, `P1 view=${viewRotation}: resolved text angle must be 90`)
        const quad = pdfSelectionViewRectToCanonicalQuad(viewRect, viewRotation, textAngle)

        const p1UlId = crypto.randomUUID()
        const p1SoId = crypto.randomUUID()
        withOperation(p1State, 'Create P1 markups', () => {
          createMarkupAnnotation(p1State, {
            id: p1UlId,
            type: 'underline',
            pageIndex: 1,
            rect: canonical,
            quadPoints: [quad],
            color: '#0000ff',
            opacity: 1,
            contents: '',
            origin: 'wae',
          })
          createMarkupAnnotation(p1State, {
            id: p1SoId,
            type: 'strikeout',
            pageIndex: 1,
            rect: canonical,
            quadPoints: [quad],
            color: '#ff0000',
            opacity: 1,
            contents: '',
            origin: 'wae',
          })
        })

        const saved = saveDocument(p1State)
        const reopened = createState(new Uint8Array(saved.data), `p1-reopen-${viewRotation}`)
        try {
          const annots = listAnnotations(reopened, false).filter((a) => a.pageIndex === 1)
          const ulAnnot = annots.find((a) => a.id === p1UlId) as PdfMarkupAnnotationRecord | undefined
          const soAnnot = annots.find((a) => a.id === p1SoId) as PdfMarkupAnnotationRecord | undefined
          assert.ok(ulAnnot && soAnnot, `P1 view=${viewRotation}: persisted annotations missing`)

          const rendered = await renderPage(reopened, 1, 600, 0, { includeWaeAnnotations: true })
          assert.ok(rendered.rgba)
          const blueEnv = measureColorEnvelope(
            rendered.rgba,
            rendered.width,
            rendered.height,
            (r, g, b) => b > 180 && r < 80 && g < 80,
          )
          const redEnv = measureColorEnvelope(
            rendered.rgba,
            rendered.width,
            rendered.height,
            (r, g, b) => r > 180 && g < 80 && b < 80,
          )

          assert.equal(blueEnv.orientation, 'vertical', `P1 view=${viewRotation}: UL must be vertical`)
          assert.equal(redEnv.orientation, 'vertical', `P1 view=${viewRotation}: SO must be vertical`)
          assert.ok(
            blueEnv.pixelHeight > blueEnv.pixelWidth * 20,
            `P1 view=${viewRotation}: UL must span full text length, got ${blueEnv.pixelWidth}x${blueEnv.pixelHeight}`,
          )
          assert.ok(
            redEnv.pixelHeight > redEnv.pixelWidth * 20,
            `P1 view=${viewRotation}: SO must span full text length, got ${redEnv.pixelWidth}x${redEnv.pixelHeight}`,
          )
          assertClose(blueEnv.maxY - blueEnv.minY, p1Line.height, `P1 view=${viewRotation}: UL span`, 0.03)
          assertClose(redEnv.maxY - redEnv.minY, p1Line.height, `P1 view=${viewRotation}: SO span`, 0.03)

          // Verify SVG overlay aligns with MuPDF baked pixels
          const ulLine = parseSvgLine(
            renderToStaticMarkup(
              React.createElement(PdfReviewAnnotationOverlay, {
                annotation: ulAnnot,
                selected: false,
                pointerEnabled: true,
                editMode: false,
                onSelect: () => {},
              }),
            ),
          )
          const soLine = parseSvgLine(
            renderToStaticMarkup(
              React.createElement(PdfReviewAnnotationOverlay, {
                annotation: soAnnot,
                selected: false,
                pointerEnabled: true,
                editMode: false,
                onSelect: () => {},
              }),
            ),
          )
          assertClose((ulLine.x1 + ulLine.x2) / 2, (blueEnv.minX + blueEnv.maxX) / 2, `P1 view=${viewRotation}: UL x`, 0.015)
          assertClose((soLine.x1 + soLine.x2) / 2, (redEnv.minX + redEnv.maxX) / 2, `P1 view=${viewRotation}: SO x`, 0.015)
        } finally {
          destroyState(reopened)
        }
      } finally {
        destroyState(p1State)
      }
    }
  } finally {
    destroyState(state)
  }
}

async function main(): Promise<void> {
  testPureQuadGeometry()
  testOverlaySsrRendering()
  testReviewMarkupHitTest()
  await testEndToEndMuPdfAlignment()
  console.log('test-pdf-quadpoints-overlay-and-selection: ok')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
