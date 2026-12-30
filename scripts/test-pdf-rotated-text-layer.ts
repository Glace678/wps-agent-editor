import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { initializeMuPdf, mupdf, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { textLayerForPage } from '../src/lightweight-office/pdf/mupdf-content'
import { rotatePages, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import { validPdfResult, type PdfTextLine } from '../src/lightweight-office/pdf/mupdf-protocol'
import { withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'

const pdfPageTextLayersPath = '../src/lightweight-office/editors/PdfPageTextLayers'
const pdfViewerPath = '../src/lightweight-office/editors/PdfViewer'

function createState(pdfBytes: Uint8Array): OpenDocumentState {
  const document = new mupdf.PDFDocument(pdfBytes)
  document.enableJournal()
  return {
    documentId: 'rotated-text-layer-test',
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

interface TestPdfOptions {
  pageRotate?: number
  parentRotate?: number
  content: string
}

function buildPdf(options: TestPdfOptions): Uint8Array {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    const pageObj = own(doc.addPage(
      [0, 0, 595, 842],
      0,
      { Font: { F1: font } },
      options.content,
    ))
    if (options.pageRotate !== undefined) {
      pageObj.put('Rotate', own(doc.newInteger(options.pageRotate)))
    } else if (options.parentRotate !== undefined) {
      pageObj.delete('Rotate')
    }
    doc.insertPage(-1, pageObj)
    if (options.parentRotate !== undefined) {
      const root = own(doc.getTrailer().get('Root'))
      const pages = own(root.get('Pages'))
      pages.put('Rotate', own(doc.newInteger(options.parentRotate)))
    }
    return Uint8Array.from(own(doc.saveToBuffer('')).asUint8Array())
  })
}

function assertValidNormalizedRect(line: PdfTextLine, label: string): void {
  assert.ok(Number.isFinite(line.x) && line.x >= 0 && line.x <= 1, `${label}: invalid x=${line.x}`)
  assert.ok(Number.isFinite(line.y) && line.y >= 0 && line.y <= 1, `${label}: invalid y=${line.y}`)
  assert.ok(Number.isFinite(line.width) && line.width > 0 && line.x + line.width <= 1.0001, `${label}: invalid width=${line.width}`)
  assert.ok(Number.isFinite(line.height) && line.height > 0 && line.y + line.height <= 1.0001, `${label}: invalid height=${line.height}`)
  assert.ok(typeof line.baseline === 'number' && Number.isFinite(line.baseline), `${label}: invalid baseline=${line.baseline}`)
}

async function main() {
  await initializeMuPdf()

  const twoLineContent = 'BT /F1 18 Tf 100 700 Td (Hello Rotated World) Tj 0 -24 Td (Second Body Line) Tj ET'

  // 1. Intrinsic /Rotate 0, 90, 180, 270 pages must all produce non-empty lines and paragraphs.
  const rotationCases: Array<{
    rotate: number
    expectedAngle: 0 | 90 | 180 | 270 | undefined
    expectedVertical: boolean | undefined
  }> = [
    { rotate: 0, expectedAngle: undefined, expectedVertical: undefined },
    { rotate: 90, expectedAngle: 90, expectedVertical: true },
    { rotate: 180, expectedAngle: 180, expectedVertical: undefined },
    { rotate: 270, expectedAngle: 270, expectedVertical: true },
  ]

  for (const testCase of rotationCases) {
    const state = createState(buildPdf({ pageRotate: testCase.rotate, content: twoLineContent }))
    try {
      const layer = textLayerForPage(state, 0)
      assert.equal(validPdfResult('loadTextLayer', layer), true, `/Rotate ${testCase.rotate}: worker protocol validation failed`)
      assert.equal(layer.lines.length, 2, `/Rotate ${testCase.rotate}: expected 2 text lines, got ${layer.lines.length}`)
      assert.ok(layer.paragraphs.length >= 1, `/Rotate ${testCase.rotate}: expected non-empty paragraphs`)

      const texts = layer.lines.map((line) => line.text)
      assert.ok(texts.includes('Hello Rotated World'), `/Rotate ${testCase.rotate}: missing first line`)
      assert.ok(texts.includes('Second Body Line'), `/Rotate ${testCase.rotate}: missing second line`)

      for (const line of layer.lines) {
        assertValidNormalizedRect(line, `/Rotate ${testCase.rotate}`)
        assert.equal(line.angle, testCase.expectedAngle, `/Rotate ${testCase.rotate}: unexpected angle`)
        assert.equal(line.vertical, testCase.expectedVertical, `/Rotate ${testCase.rotate}: unexpected vertical flag`)
        if (testCase.expectedVertical) {
          assert.ok(line.height > line.width, `/Rotate ${testCase.rotate}: expected tall vertical bounding box`)
        } else {
          assert.ok(line.width > line.height, `/Rotate ${testCase.rotate}: expected wide horizontal bounding box`)
        }
      }

      if (testCase.rotate === 0) {
        assert.equal(layer.paragraphs.length, 1, '/Rotate 0: upright two-line block must stay grouped into 1 paragraph')
        assert.equal(layer.paragraphs[0]!.lines.length, 2)
      }
    } finally {
      destroyState(state)
    }
  }

  // 2. Inherited /Rotate 90 on parent /Pages node.
  {
    const state = createState(buildPdf({ parentRotate: 90, content: twoLineContent }))
    try {
      const layer = textLayerForPage(state, 0)
      assert.equal(validPdfResult('loadTextLayer', layer), true)
      assert.equal(layer.lines.length, 2, 'inherited /Rotate 90 must retain 2 lines')
      assert.ok(layer.paragraphs.length >= 1, 'inherited /Rotate 90 must produce paragraphs')
      assert.equal(layer.lines[0]!.angle, 90)
      assert.equal(layer.lines[0]!.vertical, true)
    } finally {
      destroyState(state)
    }
  }

  // 3. Dynamic rotation via rotatePages: 0 -> 90 -> 180 -> 270 -> 0.
  {
    const state = createState(buildPdf({ content: twoLineContent }))
    try {
      const steps: Array<{ delta: 90; expectedAngle: 90 | 180 | 270 | undefined; expectedVertical: true | undefined }> = [
        { delta: 90, expectedAngle: 90, expectedVertical: true },
        { delta: 90, expectedAngle: 180, expectedVertical: undefined },
        { delta: 90, expectedAngle: 270, expectedVertical: true },
        { delta: 90, expectedAngle: undefined, expectedVertical: undefined },
      ]
      for (const step of steps) {
        withOperation(state, 'rotate page', () => {
          rotatePages(state, [0], step.delta)
        })
        const layer = textLayerForPage(state, 0)
        assert.equal(validPdfResult('loadTextLayer', layer), true)
        assert.equal(layer.lines.length, 2, `rotatePages step (angle=${step.expectedAngle ?? 0}) must preserve 2 lines`)
        assert.ok(layer.paragraphs.length >= 1, `rotatePages step (angle=${step.expectedAngle ?? 0}) must preserve paragraphs`)
        assert.equal(layer.lines[0]!.angle, step.expectedAngle)
        assert.equal(layer.lines[0]!.vertical, step.expectedVertical)
      }
    } finally {
      destroyState(state)
    }
  }

  // 4. Cardinal rotated text matrices are kept while 45-degree diagonal watermarks are skipped.
  {
    const mixedContent = [
      'BT /F1 18 Tf 100 700 Td (Upright Title) Tj ET',
      'BT /F1 18 Tf 0 1 -1 0 120 400 Tm (Vertical Up) Tj ET',
      'BT /F1 18 Tf 0 -1 1 0 220 400 Tm (Vertical Down) Tj ET',
      'BT /F1 24 Tf 0.7071 0.7071 -0.7071 0.7071 150 300 Tm (CONFIDENTIAL) Tj ET',
    ].join('\n')
    const state = createState(buildPdf({ content: mixedContent }))
    try {
      const layer = textLayerForPage(state, 0)
      assert.equal(validPdfResult('loadTextLayer', layer), true)
      const byText = new Map(layer.lines.map((line) => [line.text, line]))
      assert.ok(byText.has('Upright Title'), 'upright line must be preserved')
      assert.ok(byText.has('Vertical Up'), '90-deg CCW text matrix line must be preserved')
      assert.ok(byText.has('Vertical Down'), '90-deg CW text matrix line must be preserved')
      assert.equal(byText.has('CONFIDENTIAL'), false, '45-deg diagonal watermark must still be skipped')
      assert.equal(byText.get('Vertical Up')!.angle, 270)
      assert.equal(byText.get('Vertical Up')!.vertical, true)
      assert.equal(byText.get('Vertical Down')!.angle, 90)
      assert.equal(byText.get('Vertical Down')!.vertical, true)
      assert.ok(layer.paragraphs.length >= 3, 'distinct orientations must not merge into a single paragraph')
    } finally {
      destroyState(state)
    }
  }

  // 5. Protocol validator rejects invalid angle / vertical values.
  {
    const baseLine: PdfTextLine = { text: 'Valid', x: 0.1, y: 0.1, width: 0.2, height: 0.05 }
    assert.equal(
      validPdfResult('loadTextLayer', {
        pageIndex: 0,
        lines: [{ ...baseLine, angle: 90, vertical: true }],
        paragraphs: [],
        images: [],
      }),
      true,
    )
    assert.equal(
      validPdfResult('loadTextLayer', {
        pageIndex: 0,
        lines: [{ ...baseLine, angle: 45 }],
        paragraphs: [],
        images: [],
      }),
      false,
      'non-cardinal angle must be rejected by protocol validator',
    )
    assert.equal(
      validPdfResult('loadTextLayer', {
        pageIndex: 0,
        lines: [{ ...baseLine, vertical: 'true' }],
        paragraphs: [],
        images: [],
      }),
      false,
      'non-boolean vertical flag must be rejected by protocol validator',
    )
  }

  // 6. PdfSelectableTextLayer renders CSS writing-mode and rotation for rotated/vertical lines.
  {
    const { PdfSelectableTextLayer } = (await import(pdfPageTextLayersPath)) as {
      PdfSelectableTextLayer: React.ComponentType<{
        pageIndex: number
        lines: PdfTextLine[]
        editMode: boolean
        canonicalWidth?: number
        canonicalHeight: number
        textEntryVisible: (rect: { x: number; y: number; width: number; height: number }) => boolean
      }>
    }
    const markup = renderToStaticMarkup(
      React.createElement(PdfSelectableTextLayer, {
        pageIndex: 0,
        editMode: false,
        canonicalWidth: 842,
        canonicalHeight: 595,
        textEntryVisible: () => true,
        lines: [
          { text: 'Normal', x: 0.1, y: 0.1, width: 0.2, height: 0.03 },
          { text: 'Rot90', x: 0.8, y: 0.1, width: 0.03, height: 0.2, vertical: true, angle: 90 },
          { text: 'Rot180', x: 0.6, y: 0.8, width: 0.2, height: 0.03, angle: 180 },
          { text: 'Rot270', x: 0.1, y: 0.6, width: 0.03, height: 0.2, vertical: true, angle: 270 },
        ],
      }),
    )
    assert.match(markup, /data-pdf-text-vertical="true"[^>]*data-pdf-text-angle="90"/)
    assert.match(markup, /writing-mode:vertical-rl/)
    assert.match(markup, /data-pdf-text-angle="180"[^>]*transform:rotate\(180deg\)/)
    assert.match(markup, /data-pdf-text-vertical="true"[^>]*data-pdf-text-angle="270"[^>]*writing-mode:vertical-rl;transform:rotate\(180deg\)/)
  }

  // 7. alignPdfTextLines scales vertical lines along the Y axis using scaleY().
  {
    const { alignPdfTextLines } = (await import(pdfViewerPath)) as {
      alignPdfTextLines: (root: ParentNode) => void
    }
    let horizontalTransform = ''
    let verticalTransform = ''
    const mockRoot = {
      querySelectorAll(selector: string) {
        assert.equal(selector, '[data-pdf-text-line]')
        return [
          {
            dataset: {},
            clientWidth: 120,
            clientHeight: 20,
            querySelector: () => ({
              offsetWidth: 100,
              offsetHeight: 20,
              style: {
                get transform() { return horizontalTransform },
                set transform(v: string) { horizontalTransform = v },
              },
            }),
          },
          {
            dataset: { pdfTextVertical: 'true' },
            clientWidth: 20,
            clientHeight: 150,
            querySelector: () => ({
              offsetWidth: 20,
              offsetHeight: 100,
              style: {
                get transform() { return verticalTransform },
                set transform(v: string) { verticalTransform = v },
              },
            }),
          },
        ]
      },
    } as unknown as ParentNode

    alignPdfTextLines(mockRoot)
    assert.equal(horizontalTransform, 'scaleX(1.2)')
    assert.equal(verticalTransform, 'scaleY(1.5)')
  }

  console.log('test-pdf-rotated-text-layer: all rotated and vertical text layer cases passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
