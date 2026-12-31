import assert from 'node:assert/strict'
import { initializeMuPdf, mupdf, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { renderPage } from '../src/lightweight-office/pdf/mupdf-content'
import { replaceBodyText, upsertTextAnnotation, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import { denormalizeRect, pageBounds, rotationMatrix } from '../src/lightweight-office/pdf/mupdf-geometry'
import type { PdfNormalizedRect, PdfRotation, PdfTextAnnotationRecord } from '../src/lightweight-office/pdf/mupdf-protocol'
import { withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'

interface StructuredChar {
  c: string
  quad: [number, number, number, number, number, number, number, number]
}

interface StructuredLine {
  bbox: { x: number; y: number; w: number; h: number }
  wmode: number
  text: string
  chars?: StructuredChar[]
}

interface StructuredBlock {
  type: string
  bbox: { x: number; y: number; w: number; h: number }
  lines?: StructuredLine[]
}

interface StructuredTextJson {
  blocks: StructuredBlock[]
}

function createState(pdfBytes: Uint8Array): OpenDocumentState {
  const document = new mupdf.PDFDocument(pdfBytes)
  document.enableJournal()
  return {
    documentId: 'rotated-appearance-test',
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
  for (const font of state.fonts.values()) font.destroy()
  state.fonts.clear()
  state.fontDescriptors.clear()
  state.document.destroy()
}

interface PageSpec {
  mediaBox: [number, number, number, number]
  cropBox?: [number, number, number, number]
  pageRotate?: number
  parentRotate?: number
  bodyText?: string
}

function buildPdf(spec: PageSpec): Uint8Array {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = spec.bodyText ? own(doc.addSimpleFont(own(new mupdf.Font('Helvetica')))) : undefined
    const pageObj = own(doc.addPage(
      spec.mediaBox,
      0,
      font ? { Font: { F1: font } } : {},
      spec.bodyText
        ? `BT /F1 18 Tf ${spec.mediaBox[0] + 100} ${spec.mediaBox[1] + 400} Td (${spec.bodyText}) Tj ET`
        : '',
    ))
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

function makeRecord(rect: PdfNormalizedRect, text: string, fontSize = 18): PdfTextAnnotationRecord {
  return {
    id: crypto.randomUUID(),
    type: 'text',
    pageIndex: 0,
    rect,
    text,
    font: {
      fontId: 'builtin:Helvetica',
      familyName: 'Helvetica',
      faceIndex: 0,
      weight: 400,
      style: 'normal',
    },
    fontSize,
    underline: false,
    color: '#112233',
    align: 'left',
  }
}

/**
 * Render the page (including annotations) via MuPDF's visual-space DisplayList
 * and extract structured text with per-character quads in visual page space.
 */
function inspectRenderedPage(
  pdfBytes: Uint8Array,
  expectedRect: PdfNormalizedRect,
  expectedText: string,
  label: string,
): void {
  withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument(pdfBytes))
    const page = own(doc.loadPage(0))
    const bounds = pageBounds(page)
    const visualRect = denormalizeRect(page, expectedRect)
    const expectedWidth = visualRect[2] - visualRect[0]
    const expectedHeight = visualRect[3] - visualRect[1]

    // 1. Check annotation /Rect in visual coordinates matches our requested rect.
    const annots = page.getAnnotations()
    try {
      assert.equal(annots.length, 1, `${label}: expected 1 annotation, got ${annots.length}`)
      const annotRect = annots[0].getRect()
      for (let i = 0; i < 4; i++) {
        assert.ok(
          Math.abs(annotRect[i] - visualRect[i]) <= 1.5,
          `${label}: annotation visual rect[${i}] mismatch: got ${annotRect[i]}, expected ${visualRect[i]}`,
        )
      }
    } finally {
      for (const annot of annots) annot.destroy()
    }

    // 2. Render full page (with annotations) to a DisplayList and extract structured text.
    const list = own(page.toDisplayList(true))
    const stext = own(list.toStructuredText('preserve-whitespace'))
    const rawJson = stext.asJSON(1)
    const parsed = JSON.parse(rawJson) as StructuredTextJson
    const textLines = parsed.blocks
      .filter((b) => b.type === 'text')
      .flatMap((b) => b.lines ?? [])

    const matchingLine = textLines.find((line) => line.text.includes(expectedText))
    assert.ok(
      matchingLine,
      `${label}: expected rendered text "${expectedText}" in structured text, got lines: ${JSON.stringify(textLines.map((l) => l.text))}`,
    )

    // 3. Verify upright, horizontal left-to-right orientation and placement inside visualRect.
    // Note: StructuredText coordinates are relative to the page visual bounds origin (0, 0) -> (pageW, pageH)
    // or page bounds depending on MuPDF version; check using pageBounds offset.
    const lineBbox = matchingLine.bbox
    // On non-zero CropBox, MuPDF's StructuredText uses page visual coordinates (shifted by bounds[0], bounds[1] or starting at 0).
    // Verify via the actual page bounds: in MuPDF 1.28.1, page.toDisplayList() uses visual coordinates starting at bounds[0..1].
    const tol = 6
    const insideDirect = (
      lineBbox.x >= visualRect[0] - tol
      && lineBbox.y >= visualRect[1] - tol
      && lineBbox.x + lineBbox.w <= visualRect[2] + tol
      && lineBbox.y + lineBbox.h <= visualRect[3] + tol
    )
    const insideZeroOrigin = (
      lineBbox.x >= (visualRect[0] - bounds[0]) - tol
      && lineBbox.y >= (visualRect[1] - bounds[1]) - tol
      && lineBbox.x + lineBbox.w <= (visualRect[2] - bounds[0]) + tol
      && lineBbox.y + lineBbox.h <= (visualRect[3] - bounds[1]) + tol
    )
    assert.ok(
      insideDirect || insideZeroOrigin,
      `${label}: rendered text bbox ${JSON.stringify(lineBbox)} falls outside visual rect ${JSON.stringify(visualRect)} (page bounds ${JSON.stringify(bounds)})`,
    )

    // For horizontal text "Rotated Appearance Check" at 18pt, line width (~210pt) must be much wider than height (~18-24pt).
    assert.ok(
      lineBbox.w > lineBbox.h * 3,
      `${label}: text bbox aspect ratio indicates sideways/squashed rendering: w=${lineBbox.w.toFixed(2)}, h=${lineBbox.h.toFixed(2)} (expectedRect ${expectedWidth.toFixed(1)}x${expectedHeight.toFixed(1)})`,
    )
    assert.ok(
      lineBbox.h >= 12 && lineBbox.h <= 32,
      `${label}: unexpected rendered text height ${lineBbox.h.toFixed(2)}pt for 18pt font (squashed or stretched)`,
    )
    assert.ok(
      lineBbox.w >= 140 && lineBbox.w <= 280,
      `${label}: unexpected rendered text width ${lineBbox.w.toFixed(2)}pt for 18pt font (squashed or stretched)`,
    )

    // 4. Verify upright non-inverted rendering via pixmap ink distribution:
    // Render the page at 1x and verify ink pixels exist inside the target visual rect
    // and NOT only in a squashed/misplaced strip.
    const pixmap = own(page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true))
    const pixels = pixmap.getPixels()
    const pixW = pixmap.getWidth()
    const pixH = pixmap.getHeight()
    const rx0 = Math.max(0, Math.floor(visualRect[0] - bounds[0]))
    const ry0 = Math.max(0, Math.floor(visualRect[1] - bounds[1]))
    const rx1 = Math.min(pixW, Math.ceil(visualRect[2] - bounds[0]))
    const ry1 = Math.min(pixH, Math.ceil(visualRect[3] - bounds[1]))

    let minInkX = Infinity
    let maxInkX = -Infinity
    let minInkY = Infinity
    let maxInkY = -Infinity
    let inkCount = 0
    for (let y = ry0; y < ry1; y++) {
      for (let x = rx0; x < rx1; x++) {
        const idx = (y * pixW + x) * 3
        if (pixels[idx] < 240 || pixels[idx + 1] < 240 || pixels[idx + 2] < 240) {
          inkCount++
          if (x < minInkX) minInkX = x
          if (x > maxInkX) maxInkX = x
          if (y < minInkY) minInkY = y
          if (y > maxInkY) maxInkY = y
        }
      }
    }
    assert.ok(inkCount > 100, `${label}: expected visible rendered ink inside visual rect, got ${inkCount} pixels`)
    const inkW = maxInkX - minInkX
    const inkH = maxInkY - minInkY
    assert.ok(
      inkW > inkH * 3,
      `${label}: rendered ink span ${inkW}x${inkH} is not horizontal/unstretched inside visual rect`,
    )
    assert.ok(
      inkH >= 10 && inkH <= 30,
      `${label}: rendered ink height ${inkH}px out of expected range for 18pt text`,
    )
    // Verify text is drawn near the top of the box (not upside-down at the bottom edge of a 60pt box).
    const topOffset = minInkY - ry0
    const bottomOffset = ry1 - maxInkY
    assert.ok(
      topOffset < bottomOffset,
      `${label}: rendered ink appears inverted/bottom-aligned (topOffset=${topOffset}px, bottomOffset=${bottomOffset}px)`,
    )
  })
}

function buildBlackFilledPdf(spec: PageSpec): Uint8Array {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const [mx0, my0, mx1, my1] = spec.mediaBox
    const fillStream = `0 0 0 rg ${mx0} ${my0} ${mx1 - mx0} ${my1 - my0} re f`
    const pageObj = own(doc.addPage(spec.mediaBox, 0, {}, fillStream))
    if (spec.cropBox) {
      const crop = own(doc.newArray())
      for (const value of spec.cropBox) {
        crop.push(own(doc.newReal(value)))
      }
      pageObj.put('CropBox', crop)
    }
    if (spec.pageRotate !== undefined) {
      pageObj.put('Rotate', own(doc.newInteger(spec.pageRotate)))
    }
    doc.insertPage(-1, pageObj)
    return Uint8Array.from(own(doc.saveToBuffer('')).asUint8Array())
  })
}

function assertExactRotationMatrices(): void {
  assert.deepEqual(rotationMatrix(0, 2), [2, 0, 0, 2, 0, 0])
  assert.deepEqual(rotationMatrix(90, 2), [0, 2, -2, 0, 0, 0])
  assert.deepEqual(rotationMatrix(180, 2), [-2, 0, 0, -2, 0, 0])
  assert.deepEqual(rotationMatrix(270, 2), [0, -2, 2, 0, 0, 0])

  for (const rotation of [0, 90, 180, 270] as const) {
    for (const zeroScale of [0, -0]) {
      const matrix = rotationMatrix(rotation, zeroScale)
      for (const entry of matrix) {
        assert.equal(entry, 0, `rotationMatrix(${rotation}, ${Object.is(zeroScale, -0) ? '-0' : '0'}) must return 0`)
        assert.equal(Object.is(entry, -0), false, `rotationMatrix(${rotation}, zero) must not contain -0`)
      }
    }
  }
}

async function assertRotatedRenderNoWhiteBorder(
  label: string,
  spec: PageSpec,
  targetWidth: number,
  expectedDimensions: Record<PdfRotation, { width: number; height: number }>,
): Promise<void> {
  const pdfBytes = buildBlackFilledPdf(spec)
  const state = createState(pdfBytes)
  try {
    for (const rotation of [0, 90, 180, 270] as const) {
      const rendered = await renderPage(state, 0, targetWidth, rotation, { format: 'png' })
      const expected = expectedDimensions[rotation]
      assert.equal(
        rendered.width,
        expected.width,
        `${label} (view rotation ${rotation}): expected width ${expected.width}, got ${rendered.width}`,
      )
      assert.equal(
        rendered.height,
        expected.height,
        `${label} (view rotation ${rotation}): expected height ${expected.height}, got ${rendered.height}`,
      )
      assert.ok(rendered.png && rendered.png.byteLength > 0, `${label} (view rotation ${rotation}): expected non-empty PNG`)

      withPdfHandles((own) => {
        const image = own(new mupdf.Image(new Uint8Array(rendered.png!)))
        const pixmap = own(image.toPixmap())
        const width = pixmap.getWidth()
        const height = pixmap.getHeight()
        const components = pixmap.getNumberOfComponents()
        const pixels = pixmap.getPixels()

        assert.equal(width, expected.width, `${label} (view rotation ${rotation}): decoded PNG width mismatch`)
        assert.equal(height, expected.height, `${label} (view rotation ${rotation}): decoded PNG height mismatch`)

        const isPureWhite = (x: number, y: number): boolean => {
          const offset = (y * width + x) * components
          return pixels[offset] === 255 && pixels[offset + 1] === 255 && pixels[offset + 2] === 255
        }

        let topWhite = 0
        let bottomWhite = 0
        let leftWhite = 0
        let rightWhite = 0
        for (let x = 0; x < width; x += 1) {
          if (isPureWhite(x, 0)) {
            topWhite += 1
          }
          if (isPureWhite(x, height - 1)) {
            bottomWhite += 1
          }
        }
        for (let y = 0; y < height; y += 1) {
          if (isPureWhite(0, y)) {
            leftWhite += 1
          }
          if (isPureWhite(width - 1, y)) {
            rightWhite += 1
          }
        }
        assert.deepEqual(
          { topWhite, bottomWhite, leftWhite, rightWhite },
          { topWhite: 0, bottomWhite: 0, leftWhite: 0, rightWhite: 0 },
          `${label} (view rotation ${rotation}): detected pure-white 1px border seam`,
        )
      })
    }
  } finally {
    destroyState(state)
  }
}

async function main(): Promise<void> {
  await initializeMuPdf()

  const text = 'Rotated Appearance Check'
  // A wide horizontal box (width >> height) in normalized visual page coordinates.
  const normRect: PdfNormalizedRect = { x: 0.1, y: 0.2, width: 0.45, height: 0.1 }

  const cases: Array<{ label: string; spec: PageSpec }> = [
    { label: 'direct /Rotate 0', spec: { mediaBox: [0, 0, 612, 792], pageRotate: 0 } },
    { label: 'direct /Rotate 90', spec: { mediaBox: [0, 0, 612, 792], pageRotate: 90 } },
    { label: 'direct /Rotate 180', spec: { mediaBox: [0, 0, 612, 792], pageRotate: 180 } },
    { label: 'direct /Rotate 270', spec: { mediaBox: [0, 0, 612, 792], pageRotate: 270 } },
    { label: 'negative /Rotate -90', spec: { mediaBox: [0, 0, 612, 792], pageRotate: -90 } },
    { label: 'non-canonical /Rotate 450', spec: { mediaBox: [0, 0, 612, 792], pageRotate: 450 } },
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
    {
      label: 'inherited /Pages /Rotate 90',
      spec: { mediaBox: [0, 0, 612, 792], parentRotate: 90 },
    },
    {
      label: 'inherited /Pages /Rotate 180',
      spec: { mediaBox: [0, 0, 612, 792], parentRotate: 180 },
    },
    {
      label: 'inherited /Pages /Rotate 270',
      spec: { mediaBox: [0, 0, 612, 792], parentRotate: 270 },
    },
  ]

  for (const testCase of cases) {
    const initialPdf = buildPdf(testCase.spec)
    const state = createState(initialPdf)
    try {
      const record = makeRecord(normRect, text)
      withOperation(state, 'upsert text', () => {
        upsertTextAnnotation(state, record)
      })
      const savedBytes = withPdfHandles((own) => (
        Uint8Array.from(own(state.document.saveToBuffer('')).asUint8Array())
      ))
      inspectRenderedPage(savedBytes, normRect, text, `FreeText (${testCase.label})`)
    } finally {
      destroyState(state)
    }
  }

  // Also verify replaceBodyText on a rotated page with inherited /Rotate 90.
  const bodyPdf = buildPdf({
    mediaBox: [0, 0, 612, 792],
    parentRotate: 90,
    bodyText: 'Original Body Line',
  })
  const bodyState = createState(bodyPdf)
  try {
    const replacementRecord = makeRecord(normRect, text)
    withOperation(bodyState, 'replace body text', () => {
      replaceBodyText(bodyState, 0, normRect, replacementRecord)
    })
    const savedBodyBytes = withPdfHandles((own) => (
      Uint8Array.from(own(bodyState.document.saveToBuffer('')).asUint8Array())
    ))
    inspectRenderedPage(savedBodyBytes, normRect, text, 'replaceBodyText (inherited /Rotate 90)')
  } finally {
    destroyState(bodyState)
  }

  assertExactRotationMatrices()
  await assertRotatedRenderNoWhiteBorder(
    'control black page (/Rotate 0)',
    { mediaBox: [0, 0, 600, 440], pageRotate: 0 },
    1000,
    {
      0: { width: 1000, height: 734 },
      90: { width: 1000, height: 1364 },
      180: { width: 1000, height: 734 },
      270: { width: 1000, height: 1364 },
    },
  )
  await assertRotatedRenderNoWhiteBorder(
    'composite black page (non-zero CropBox + /Rotate 90)',
    { mediaBox: [0, 0, 700, 900], cropBox: [40, 60, 640, 500], pageRotate: 90 },
    1000,
    {
      0: { width: 1000, height: 1364 },
      90: { width: 1000, height: 734 },
      180: { width: 1000, height: 1364 },
      270: { width: 1000, height: 734 },
    },
  )

  console.log('test-pdf-rotated-appearance: all rotation and CropBox cases passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
