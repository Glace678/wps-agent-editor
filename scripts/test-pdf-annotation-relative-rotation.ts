import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { initializeMuPdf, mupdf, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { listAnnotations, listPages, openResult } from '../src/lightweight-office/pdf/mupdf-annotations'
import { renderPage } from '../src/lightweight-office/pdf/mupdf-content'
import { rotatePages, upsertTextAnnotation, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import { denormalizeRect, pageBounds } from '../src/lightweight-office/pdf/mupdf-geometry'
import {
  validPdfResult,
  type PdfNormalizedRect,
  type PdfRotation,
  type PdfTextAnnotationRecord,
} from '../src/lightweight-office/pdf/mupdf-protocol'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'
import { withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'

interface PageSpec {
  mediaBox: [number, number, number, number]
  cropBox?: [number, number, number, number]
  pageRotate?: number
}

function buildMultiPagePdf(specs: PageSpec[], parentRotate?: number): Uint8Array {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    for (const spec of specs) {
      const pageObj = own(doc.addPage(spec.mediaBox, 0, {}, ''))
      if (spec.cropBox) {
        const crop = own(doc.newArray())
        for (const value of spec.cropBox) crop.push(own(doc.newReal(value)))
        pageObj.put('CropBox', crop)
      }
      if (spec.pageRotate !== undefined) {
        pageObj.put('Rotate', own(doc.newInteger(spec.pageRotate)))
      } else {
        pageObj.delete('Rotate')
      }
      doc.insertPage(-1, pageObj)
    }
    if (parentRotate !== undefined) {
      const root = own(doc.getTrailer().get('Root'))
      const pages = own(root.get('Pages'))
      pages.put('Rotate', own(doc.newInteger(parentRotate)))
    }
    return Uint8Array.from(own(doc.saveToBuffer('')).asUint8Array())
  })
}

function createState(pdfBytes: Uint8Array, id = 'relative-rotation-test'): OpenDocumentState {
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
  }
}

function destroyState(state: OpenDocumentState): void {
  for (const font of state.fonts.values()) font.destroy()
  state.fonts.clear()
  state.fontDescriptors.clear()
  state.document.destroy()
}

function makeTextRecord(
  pageIndex: number,
  rect: PdfNormalizedRect,
  text: string,
  options?: { id?: string; fontSize?: number; color?: string; appearanceRotation?: PdfRotation },
): PdfTextAnnotationRecord {
  return {
    id: options?.id ?? crypto.randomUUID(),
    type: 'text',
    pageIndex,
    rect,
    text,
    font: {
      fontId: 'builtin:Helvetica',
      familyName: 'Helvetica',
      faceIndex: 0,
      weight: 400,
      style: 'normal',
    },
    fontSize: options?.fontSize ?? 18,
    underline: false,
    color: options?.color ?? '#112233',
    align: 'left',
    ...(options?.appearanceRotation !== undefined ? { appearanceRotation: options.appearanceRotation } : {}),
  }
}

interface InkStats {
  count: number
  minX: number
  maxX: number
  minY: number
  maxY: number
  centroidX: number
  centroidY: number
  avgR: number
  avgG: number
  avgB: number
}

async function measureRenderedInkInRect(
  state: OpenDocumentState,
  pageIndex: number,
  rect: PdfNormalizedRect,
): Promise<{ stats: InkStats; boxX0: number; boxY0: number; boxX1: number; boxY1: number }> {
  const page = state.document.loadPage(pageIndex)
  let targetWidth: number
  try {
    const bounds = pageBounds(page)
    targetWidth = Math.round(bounds[2] - bounds[0])
  } finally {
    page.destroy()
  }

  const rendered = await renderPage(state, pageIndex, targetWidth, 0, {
    includeWaeAnnotations: true,
    format: 'png',
  })
  assert.ok(rendered.png instanceof ArrayBuffer, 'expected PNG buffer from renderPage(includeWaeAnnotations: true)')

  return withPdfHandles((own) => {
    const image = own(new mupdf.Image(new Uint8Array(rendered.png!)))
    const pixmap = own(image.toPixmap())
    const pixW = pixmap.getWidth()
    const pixH = pixmap.getHeight()
    const n = pixmap.getNumberOfComponents()
    const pixels = pixmap.getPixels()

    const boxX0 = Math.max(0, Math.floor(rect.x * pixW))
    const boxY0 = Math.max(0, Math.floor(rect.y * pixH))
    const boxX1 = Math.min(pixW, Math.ceil((rect.x + rect.width) * pixW))
    const boxY1 = Math.min(pixH, Math.ceil((rect.y + rect.height) * pixH))

    let count = 0
    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    let maxY = -Infinity
    let sumX = 0
    let sumY = 0
    let sumR = 0
    let sumG = 0
    let sumB = 0

    for (let y = boxY0; y < boxY1; y += 1) {
      for (let x = boxX0; x < boxX1; x += 1) {
        const idx = (y * pixW + x) * n
        const r = pixels[idx]!
        const g = pixels[idx + 1]!
        const b = pixels[idx + 2]!
        if (r < 240 || g < 240 || b < 240) {
          count += 1
          if (x < minX) minX = x
          if (x > maxX) maxX = x
          if (y < minY) minY = y
          if (y > maxY) maxY = y
          sumX += x
          sumY += y
          sumR += r
          sumG += g
          sumB += b
        }
      }
    }

    assert.ok(count > 100, `expected >100 ink pixels in rendered annotation rect, got ${count}`)
    return {
      stats: {
        count,
        minX,
        maxX,
        minY,
        maxY,
        centroidX: sumX / count,
        centroidY: sumY / count,
        avgR: sumR / count,
        avgG: sumG / count,
        avgB: sumB / count,
      },
      boxX0,
      boxY0,
      boxX1,
      boxY1,
    }
  })
}

async function testListPagesReportsEffectiveRotation(): Promise<void> {
  // Control page P0 (/Rotate 0), direct /Rotate 180, -90 (-> 270), 450 (-> 90)
  const directBytes = buildMultiPagePdf([
    { mediaBox: [0, 0, 612, 792], pageRotate: 0 },
    { mediaBox: [0, 0, 612, 792], pageRotate: 180 },
    { mediaBox: [0, 0, 612, 792], pageRotate: -90 },
    { mediaBox: [0, 0, 612, 792], pageRotate: 450 },
  ])
  const directState = createState(directBytes, 'list-pages-direct')
  try {
    const opened = openResult(directState)
    assert.equal(validPdfResult('open', opened), true, 'openResult with page rotations must pass protocol validation')
    assert.deepEqual(
      opened.pages.map((p) => p.rotation),
      [0, 180, 270, 90],
      'openResult must expose normalized direct /Rotate values',
    )
    assert.deepEqual(
      listPages(directState).map((p) => p.rotation),
      [0, 180, 270, 90],
      'listPages must expose normalized direct /Rotate values',
    )
  } finally {
    destroyState(directState)
  }

  // Composite page P1 with non-zero CropBox + inherited /Pages /Rotate 90
  const inheritedBytes = buildMultiPagePdf(
    [
      { mediaBox: [0, 0, 612, 792], pageRotate: 0 },
      { mediaBox: [0, 0, 700, 900], cropBox: [40, 60, 652, 852] },
    ],
    90,
  )
  const inheritedState = createState(inheritedBytes, 'list-pages-inherited')
  try {
    const pages = listPages(inheritedState)
    assert.equal(pages.length, 2)
    assert.equal(pages[0]!.rotation, 0, 'explicit /Rotate 0 on P0 overrides inherited /Pages /Rotate 90')
    assert.equal(pages[1]!.rotation, 90, 'composite page P1 must inherit /Pages /Rotate 90')

    // Protocol rejects invalid rotation angle
    assert.equal(
      validPdfResult('open', {
        ...openResult(inheritedState),
        pages: [{ index: 0, width: 612, height: 792, rotation: 45 }],
      }),
      false,
      'validPdfResult must reject non-cardinal page rotation',
    )
  } finally {
    destroyState(inheritedState)
  }
}

async function testSecondaryEditAfterRotatePagesPreservesOrientation(): Promise<void> {
  const pageCases: Array<{
    label: string
    spec: PageSpec
    parentRotate?: number
    initialRotation: PdfRotation
  }> = [
    {
      label: 'P0 control (/Rotate 0)',
      spec: { mediaBox: [0, 0, 612, 792], pageRotate: 0 },
      initialRotation: 0,
    },
    {
      label: 'P1 composite (CropBox + inherited /Rotate 90)',
      spec: { mediaBox: [0, 0, 700, 900], cropBox: [40, 60, 652, 852] },
      parentRotate: 90,
      initialRotation: 90,
    },
  ]

  const deltas: Array<90 | 180 | 270> = [90, 180, 270]
  const initialNormRect: PdfNormalizedRect = { x: 0.1, y: 0.2, width: 0.45, height: 0.1 }

  for (const pageCase of pageCases) {
    for (const delta of deltas) {
      const label = `${pageCase.label} + rotatePages(+${delta})`
      const pdfBytes = buildMultiPagePdf([pageCase.spec], pageCase.parentRotate)
      const state = createState(pdfBytes, `secondary-edit-${delta}`)
      try {
        // Seed incremental index via openResult
        const opened = openResult(state)
        assert.equal(opened.pages[0]!.rotation, pageCase.initialRotation, `${label}: initial page rotation`)

        const annotId = crypto.randomUUID()
        const initialRecord = makeTextRecord(0, initialNormRect, 'Rotated Text Line', {
          id: annotId,
          fontSize: 18,
          color: '#112233',
        })
        withOperation(state, 'create text', () => {
          upsertTextAnnotation(state, initialRecord)
        })

        // Persist page rotation
        withOperation(state, `rotate +${delta}`, () => {
          rotatePages(state, [0], delta)
        })

        const expectedPageRotation = ((pageCase.initialRotation + delta) % 360) as PdfRotation
        const pagesAfterRotate = listPages(state)
        assert.equal(pagesAfterRotate[0]!.rotation, expectedPageRotation, `${label}: listPages rotation updated`)

        const annotsAfterRotate = listAnnotations(state)
        assert.equal(annotsAfterRotate.length, 1)
        const rotatedRecord = annotsAfterRotate[0]!
        assert.equal(rotatedRecord.type, 'text')
        assert.equal(
          rotatedRecord.appearanceRotation,
          pageCase.initialRotation,
          `${label}: rotatePages must preserve original appearanceRotation`,
        )

        // Secondary edit: update text, fontSize, and color WITHOUT passing appearanceRotation
        const editedInput: PdfTextAnnotationRecord = {
          ...rotatedRecord,
          text: 'Updated Text Line',
          fontSize: 20,
          color: '#cc1122',
          appearanceRotation: undefined,
        }
        withOperation(state, 'secondary text edit', () => {
          upsertTextAnnotation(state, editedInput)
        })

        const annotsAfterEdit = listAnnotations(state)
        assert.equal(annotsAfterEdit.length, 1)
        const updatedRecord = annotsAfterEdit[0]!
        assert.equal(updatedRecord.type, 'text')
        assert.equal(
          updatedRecord.appearanceRotation,
          pageCase.initialRotation,
          `${label}: secondary upsertTextAnnotation must preserve appearanceRotation instead of resetting to ${expectedPageRotation}`,
        )

        // Save and reopen to verify persisted PDF appearance
        const savedBytes = withPdfHandles((own) => (
          Uint8Array.from(own(state.document.saveToBuffer('')).asUint8Array())
        ))
        const reopened = createState(savedBytes, `reopened-${delta}`)
        try {
          const reopenedPages = listPages(reopened)
          assert.equal(reopenedPages[0]!.rotation, expectedPageRotation, `${label}: reopened page rotation`)

          const reopenedAnnots = listAnnotations(reopened)
          assert.equal(reopenedAnnots.length, 1)
          const persisted = reopenedAnnots[0]!
          assert.equal(persisted.type, 'text')
          assert.equal(persisted.appearanceRotation, pageCase.initialRotation, `${label}: persisted appearanceRotation`)

          // Verify structured text is a single un-squashed line in the rotated orientation
          withPdfHandles((own) => {
            const page = own(reopened.document.loadPage(0))
            const list = own(page.toDisplayList(true))
            const stext = own(list.toStructuredText('preserve-whitespace'))
            const parsed = JSON.parse(stext.asJSON(1)) as {
              blocks: Array<{ type: string; lines?: Array<{ text: string; bbox: { x: number; y: number; w: number; h: number } }> }>
            }
            const lines = parsed.blocks.filter((b) => b.type === 'text').flatMap((b) => b.lines ?? [])
            const matching = lines.find((line) => line.text.includes('Updated Text Line'))
            assert.ok(matching, `${label}: expected single updated text line in saved PDF, got ${JSON.stringify(lines.map((l) => l.text))}`)

            const visualRect = denormalizeRect(page, persisted.rect)
            if (delta === 90 || delta === 270) {
              assert.ok(
                matching.bbox.h > matching.bbox.w * 3,
                `${label}: expected vertical rotated line (h >> w), got ${JSON.stringify(matching.bbox)} inside visualRect ${JSON.stringify(visualRect)}`,
              )
            } else {
              assert.ok(
                matching.bbox.w > matching.bbox.h * 3,
                `${label}: expected horizontal 180-deg line (w >> h), got ${JSON.stringify(matching.bbox)} inside visualRect ${JSON.stringify(visualRect)}`,
              )
            }
          })

          // Verify rendered PNG pixels via renderPage(includeWaeAnnotations: true)
          const { stats, boxX0, boxY0, boxX1, boxY1 } = await measureRenderedInkInRect(reopened, 0, persisted.rect)
          const inkW = stats.maxX - stats.minX
          const inkH = stats.maxY - stats.minY
          const boxMidX = (boxX0 + boxX1) / 2
          const boxMidY = (boxY0 + boxY1) / 2

          // Color check (#cc1122 -> red dominant)
          assert.ok(
            stats.avgR > stats.avgG + 40 && stats.avgR > stats.avgB + 40,
            `${label}: expected updated red ink color, got avg RGB (${stats.avgR.toFixed(1)}, ${stats.avgG.toFixed(1)}, ${stats.avgB.toFixed(1)})`,
          )

          if (delta === 90) {
            assert.ok(inkH > inkW * 3, `${label}: rendered ink ${inkW}x${inkH} should be tall (not squashed)`)
            assert.ok(
              stats.centroidX > boxMidX,
              `${label}: 90-deg CW text top edge maps to right side of box (centroidX=${stats.centroidX.toFixed(1)} > midX=${boxMidX.toFixed(1)})`,
            )
          } else if (delta === 270) {
            assert.ok(inkH > inkW * 3, `${label}: rendered ink ${inkW}x${inkH} should be tall (not squashed)`)
            assert.ok(
              stats.centroidX < boxMidX,
              `${label}: 270-deg CW text top edge maps to left side of box (centroidX=${stats.centroidX.toFixed(1)} < midX=${boxMidX.toFixed(1)})`,
            )
          } else {
            assert.ok(inkW > inkH * 3, `${label}: rendered ink ${inkW}x${inkH} should be wide for 180-deg rotation`)
            assert.ok(
              stats.centroidY > boxMidY,
              `${label}: 180-deg text top edge maps to bottom side of box (centroidY=${stats.centroidY.toFixed(1)} > midY=${boxMidY.toFixed(1)})`,
            )
          }
        } finally {
          destroyState(reopened)
        }
      } finally {
        destroyState(state)
      }
    }
  }
}

async function main(): Promise<void> {
  await initializeMuPdf()
  await testListPagesReportsEffectiveRotation()
  await testSecondaryEditAfterRotatePagesPreservesOrientation()
  console.log('test-pdf-annotation-relative-rotation: all backend rotation and secondary edit checks passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
