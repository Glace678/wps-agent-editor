import assert from 'node:assert/strict'
import { initializeMuPdf, mupdf, PdfWorkerError, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { createImageAnnotation, rotatePages, updateAnnotationGeometry, upsertTextAnnotation, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import { saveDocument } from '../src/lightweight-office/pdf/mupdf-content'
import { readWaeRecord } from '../src/lightweight-office/pdf/mupdf-annotations'
import { withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'
import type { PdfImageAnnotationRecord, PdfTextAnnotationRecord } from '../src/lightweight-office/pdf/mupdf-protocol'

interface AppearanceSnapshot {
  rect: [number, number, number, number]
  apBbox: [number, number, number, number]
  apStream: string
  apFontNames: string[]
  stextText: string
  stextFontNames: string[]
  stextBbox: { x: number; y: number; w: number; h: number } | null
}

function createState(): OpenDocumentState {
  const document = new mupdf.PDFDocument()
  const page = document.addPage([0, 0, 400, 500], 0, {}, '')
  document.insertPage(-1, page)
  page.destroy()
  document.enableJournal()
  return {
    documentId: 'test-update-geometry-ap',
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

function inspectFirstAnnotation(state: OpenDocumentState, pageIndex = 0): AppearanceSnapshot {
  return withPdfHandles((own) => {
    const page = own(state.document.loadPage(pageIndex))
    const annotations = page.getAnnotations()
    try {
      assert.equal(annotations.length, 1, `expected exactly one annotation on page ${pageIndex}`)
      const annotation = annotations[0]!
      const rect = annotation.getRect()
      const annotObj = own(annotation.getObject())
      const ap = own(annotObj.get('AP'))
      assert.ok(ap.isDictionary(), 'expected annotation to have an /AP dictionary')
      const normal = own(ap.get('N'))
      assert.ok(normal.isStream(), 'expected /AP/N to be a PDF stream')
      const bboxObj = own(normal.get('BBox'))
      assert.ok(bboxObj.isArray() && bboxObj.length === 4, 'expected /AP/N BBox array of length 4')
      const apBbox: [number, number, number, number] = [
        own(bboxObj.get(0)).asNumber(),
        own(bboxObj.get(1)).asNumber(),
        own(bboxObj.get(2)).asNumber(),
        own(bboxObj.get(3)).asNumber(),
      ]
      const streamBuf = own(normal.readStream())
      const apStream = streamBuf.asString()

      const apFontNames: string[] = []
      const resources = own(normal.get('Resources'))
      if (resources.isDictionary()) {
        const fontDict = own(resources.get('Font'))
        if (fontDict.isDictionary()) {
          fontDict.forEach((_val, key) => {
            const keyStr = String(key)
            const entry = own(fontDict.get(keyStr))
            const baseFont = entry.isDictionary() ? own(entry.get('BaseFont')) : null
            const name = baseFont && baseFont.isName() ? baseFont.asName() : keyStr
            apFontNames.push(name)
          })
        }
      }

      const displayList = own(annotation.toDisplayList())
      const stext = own(displayList.toStructuredText({}))
      const stextText = stext.asText()
      const parsed = JSON.parse(stext.asJSON()) as {
        blocks?: Array<{
          lines?: Array<{
            bbox?: { x: number; y: number; w: number; h: number }
            font?: { name?: string }
          }>
        }>
      }
      const stextFontNames: string[] = []
      let stextBbox: { x: number; y: number; w: number; h: number } | null = null
      for (const block of parsed.blocks ?? []) {
        for (const line of block.lines ?? []) {
          if (line.font?.name) stextFontNames.push(line.font.name)
          if (!stextBbox && line.bbox) stextBbox = line.bbox
        }
      }

      return { rect, apBbox, apStream, apFontNames, stextText, stextFontNames, stextBbox }
    } finally {
      for (const a of annotations) a.destroy()
    }
  })
}

function createStateWithPages(
  specs: Array<{
    mediaBox: [number, number, number, number]
    cropBox?: [number, number, number, number]
    rotate?: number
  }>,
): OpenDocumentState {
  const bytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    for (const spec of specs) {
      const pageObj = own(doc.addPage(spec.mediaBox, 0, {}, ''))
      if (spec.cropBox) {
        const crop = own(doc.newArray())
        for (const value of spec.cropBox) crop.push(own(doc.newReal(value)))
        pageObj.put('CropBox', crop)
      }
      if (spec.rotate !== undefined) {
        pageObj.put('Rotate', own(doc.newInteger(spec.rotate)))
      }
      doc.insertPage(-1, pageObj)
    }
    return Uint8Array.from(own(doc.saveToBuffer('')).asUint8Array())
  })
  const document = new mupdf.PDFDocument(bytes)
  document.enableJournal()
  return {
    documentId: 'test-update-geometry-ap-multi',
    document,
    encrypted: false,
    authenticated: true,
    journalEnabled: true,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
  }
}

function measureRenderedInkBounds(
  document: InstanceType<typeof mupdf.PDFDocument>,
  pageIndex: number,
): { minX: number; minY: number; maxX: number; maxY: number; width: number; height: number; inkPixels: number } {
  return withPdfHandles((own) => {
    const page = own(document.loadPage(pageIndex))
    const pixmap = own(page.toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB, false, true))
    const w = pixmap.getWidth()
    const h = pixmap.getHeight()
    const n = pixmap.getNumberOfComponents()
    const data = pixmap.getPixels()
    let minX = w
    let minY = h
    let maxX = -1
    let maxY = -1
    let inkPixels = 0
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const i = (y * w + x) * n
        if (data[i]! < 245 || data[i + 1]! < 245 || data[i + 2]! < 245) {
          inkPixels += 1
          if (x < minX) minX = x
          if (y < minY) minY = y
          if (x > maxX) maxX = x
          if (y > maxY) maxY = y
        }
      }
    }
    assert.ok(inkPixels > 0, `expected non-empty rendered ink on page ${pageIndex}`)
    return {
      minX,
      minY,
      maxX,
      maxY,
      width: maxX - minX + 1,
      height: maxY - minY + 1,
      inkPixels,
    }
  })
}

async function testFreeTextGeometryUpdatePreservesCustomAppearance(): Promise<void> {
  const state = createState()
  try {
    const initialRecord: PdfTextAnnotationRecord = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      type: 'text',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.1, width: 0.6, height: 0.12 },
      text: 'Bold Right',
      font: {
        fontId: 'builtin:Helvetica-Bold',
        familyName: 'Helvetica',
        faceIndex: 0,
        weight: 700,
        style: 'normal',
      },
      fontSize: 16,
      underline: true,
      color: '#1a4fd6',
      align: 'right',
    }

    withOperation(state, 'Insert styled FreeText', () => {
      upsertTextAnnotation(state, initialRecord)
    })

    const before = inspectFirstAnnotation(state)
    assert.ok(before.stextText.includes('Bold Right'), `expected text in initial appearance, got: ${JSON.stringify(before.stextText)}`)
    assert.ok(
      before.apFontNames.some((name) => /Bold/i.test(name)) || before.stextFontNames.some((name) => /Bold/i.test(name)),
      `expected bold font in initial /AP/N, got apFonts=${JSON.stringify(before.apFontNames)} stextFonts=${JSON.stringify(before.stextFontNames)}`,
    )
    assert.match(before.apStream, /\bS\b/, 'expected underline stroke operator in initial /AP/N stream')
    assert.ok(before.stextBbox, 'expected text bounding box in initial appearance')
    const initialCenterX = (before.rect[0] + before.rect[2]) / 2
    assert.ok(
      before.stextBbox.x > initialCenterX,
      `expected right-aligned text in initial appearance (text x=${before.stextBbox.x} > rect center=${initialCenterX})`,
    )

    // Move and resize the FreeText annotation via updateAnnotationGeometry.
    const movedRecord: PdfTextAnnotationRecord = {
      ...initialRecord,
      rect: { x: 0.2, y: 0.35, width: 0.7, height: 0.16 },
    }
    withOperation(state, 'Move and resize FreeText', () => {
      updateAnnotationGeometry(state, movedRecord)
    })

    const after = inspectFirstAnnotation(state)
    // 1. Updated bounds reflect the new rectangle (page is 400x500).
    assert.ok(Math.abs(after.rect[0] - 80) < 1, `expected rect[0] ~80, got ${after.rect[0]}`)
    assert.ok(Math.abs(after.rect[1] - 175) < 1, `expected rect[1] ~175, got ${after.rect[1]}`)
    assert.ok(Math.abs(after.rect[2] - 360) < 1, `expected rect[2] ~360, got ${after.rect[2]}`)
    assert.ok(Math.abs(after.rect[3] - 255) < 1, `expected rect[3] ~255, got ${after.rect[3]}`)

    // 2. Text content is preserved.
    assert.ok(after.stextText.includes('Bold Right'), `expected text in updated appearance, got: ${JSON.stringify(after.stextText)}`)

    // 3. Bold typography is preserved (not reverted to plain Helvetica /Helv).
    assert.ok(
      after.apFontNames.some((name) => /Bold/i.test(name)) || after.stextFontNames.some((name) => /Bold/i.test(name)),
      `expected bold font to be preserved after updateAnnotationGeometry, got apFonts=${JSON.stringify(after.apFontNames)} stextFonts=${JSON.stringify(after.stextFontNames)}`,
    )
    assert.ok(
      !after.apFontNames.every((name) => name === 'Helvetica'),
      `expected /AP/N not to revert to plain Helvetica, got ${JSON.stringify(after.apFontNames)}`,
    )

    // 4. Underline stroke path is preserved in /AP/N.
    assert.match(after.apStream, /\bS\b/, `expected underline stroke operator to be preserved in /AP/N, got:\n${after.apStream}`)

    // 5. Right alignment is preserved relative to the updated rectangle.
    assert.ok(after.stextBbox, 'expected text bounding box in updated appearance')
    const movedCenterX = (after.rect[0] + after.rect[2]) / 2
    assert.ok(
      after.stextBbox.x > movedCenterX,
      `expected right-aligned text after geometry update (text x=${after.stextBbox.x} > rect center=${movedCenterX})`,
    )
    assert.ok(
      Math.abs((after.stextBbox.x + after.stextBbox.w) - after.rect[2]) < 20,
      `expected right edge of text (${after.stextBbox.x + after.stextBbox.w}) near updated rect right (${after.rect[2]})`,
    )
  } finally {
    destroyState(state)
  }
}

async function testStampImageGeometryUpdateStillWorks(): Promise<void> {
  const state = createState()
  try {
    const png1x1 = Uint8Array.from([
      137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
      0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 144, 119, 83, 222,
      0, 0, 0, 12, 73, 68, 65, 84, 8, 215, 99, 248, 207, 192, 0, 0, 3, 1, 1, 0, 24, 221, 141, 176,
      0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    ])
    const imageRecord: PdfImageAnnotationRecord = {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      type: 'image',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    }

    withOperation(state, 'Create Stamp image', () => {
      createImageAnnotation(state, imageRecord, png1x1.buffer.slice(0))
    })

    const movedImage: PdfImageAnnotationRecord = {
      ...imageRecord,
      rect: { x: 0.4, y: 0.5, width: 0.3, height: 0.25 },
    }
    withOperation(state, 'Move Stamp image', () => {
      updateAnnotationGeometry(state, movedImage)
    })

    withPdfHandles((own) => {
      const page = own(state.document.loadPage(0))
      const annotations = page.getAnnotations()
      try {
        assert.equal(annotations.length, 1)
        const annot = annotations[0]!
        assert.equal(annot.getType(), 'Stamp')
        const rect = annot.getRect()
        assert.ok(Math.abs(rect[0] - 160) < 1, `expected stamp rect[0] ~160, got ${rect[0]}`)
        assert.ok(Math.abs(rect[1] - 250) < 1, `expected stamp rect[1] ~250, got ${rect[1]}`)
        assert.ok(Math.abs(rect[2] - 280) < 1, `expected stamp rect[2] ~280, got ${rect[2]}`)
        assert.ok(Math.abs(rect[3] - 375) < 1, `expected stamp rect[3] ~375, got ${rect[3]}`)

        const record = readWaeRecord(page, 0, annot, false)
        assert.ok(record && record.type === 'image')
        assert.equal(record.id, imageRecord.id)
        assert.ok(Math.abs(record.rect.x - 0.4) < 1e-3)
        assert.ok(Math.abs(record.rect.y - 0.5) < 1e-3)
      } finally {
        for (const a of annotations) a.destroy()
      }
    })
  } finally {
    destroyState(state)
  }
}

async function testUncachedCustomFontThrowsInsteadOfCorrupting(): Promise<void> {
  const state = createState()
  try {
    const initialRecord: PdfTextAnnotationRecord = {
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      type: 'text',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.1, width: 0.5, height: 0.1 },
      text: 'Custom font note',
      font: {
        fontId: 'builtin:Helvetica-Bold',
        familyName: 'Helvetica',
        faceIndex: 0,
        weight: 700,
        style: 'normal',
      },
      fontSize: 14,
      underline: false,
      color: '#111111',
      align: 'left',
    }
    withOperation(state, 'Insert initial text', () => {
      upsertTextAnnotation(state, initialRecord)
    })

    const uncachedCustomFontRecord: PdfTextAnnotationRecord = {
      ...initialRecord,
      rect: { x: 0.2, y: 0.2, width: 0.5, height: 0.1 },
      font: {
        fontId: 'sys:uncached-custom-font',
        familyName: 'UncachedCustomFont',
        faceIndex: 0,
        weight: 400,
        style: 'normal',
      },
    }

    assert.throws(
      () => {
        withOperation(state, 'Move with uncached custom font', () => {
          updateAnnotationGeometry(state, uncachedCustomFontRecord)
        })
      },
      (error: unknown) => error instanceof PdfWorkerError && error.code === 'font-data-required',
      'expected font-data-required error when updating geometry with an uncached custom font',
    )
  } finally {
    destroyState(state)
  }
}

async function testRotatedControlPageResizeRebuildsAppearanceAndPersists(): Promise<void> {
  const specs = [{ mediaBox: [0, 0, 600, 800] as [number, number, number, number], rotate: 0 }]
  const state = createStateWithPages(specs)
  const refState = createStateWithPages(specs)
  try {
    const initialRecord: PdfTextAnnotationRecord = {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      type: 'text',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.1, width: 0.35, height: 0.08 },
      text: 'Rotated Resize Check',
      font: {
        fontId: 'builtin:Helvetica-Bold',
        familyName: 'Helvetica',
        faceIndex: 0,
        weight: 700,
        style: 'normal',
      },
      fontSize: 16,
      underline: false,
      color: '#1a4fd6',
      align: 'left',
    }
    const resizedRecord: PdfTextAnnotationRecord = {
      ...initialRecord,
      rect: { x: 0.12, y: 0.18, width: 0.45, height: 0.32 },
    }

    withOperation(state, 'Insert FreeText on P0', () => {
      upsertTextAnnotation(state, initialRecord)
    })
    withOperation(state, 'Rotate P0 by 90', () => {
      rotatePages(state, [0], 90)
    })
    withOperation(state, 'Non-uniform resize FreeText via updateAnnotationGeometry', () => {
      updateAnnotationGeometry(state, resizedRecord)
    })

    // Build reference using upsertTextAnnotation on an identical rotated page.
    withOperation(refState, 'Insert FreeText on ref P0', () => {
      upsertTextAnnotation(refState, initialRecord)
    })
    withOperation(refState, 'Rotate ref P0 by 90', () => {
      rotatePages(refState, [0], 90)
    })
    withOperation(refState, 'Resize ref FreeText via upsertTextAnnotation', () => {
      upsertTextAnnotation(refState, resizedRecord)
    })

    const after = inspectFirstAnnotation(state, 0)
    const rectW = after.rect[2] - after.rect[0]
    const rectH = after.rect[3] - after.rect[1]
    const bboxW = after.apBbox[2] - after.apBbox[0]
    const bboxH = after.apBbox[3] - after.apBbox[1]
    // Page is rotated 90° relative to appearanceRotation=0, so /AP/N BBox swaps width and height.
    assert.ok(
      Math.abs(bboxW - rectH) < 1,
      `expected /AP/N BBox width (${bboxW}) to match swapped /Rect height (${rectH}) within 1pt`,
    )
    assert.ok(
      Math.abs(bboxH - rectW) < 1,
      `expected /AP/N BBox height (${bboxH}) to match swapped /Rect width (${rectW}) within 1pt`,
    )

    const actualInk = measureRenderedInkBounds(state.document, 0)
    const refInk = measureRenderedInkBounds(refState.document, 0)
    assert.ok(
      Math.abs(actualInk.width - refInk.width) <= 2 && Math.abs(actualInk.height - refInk.height) <= 2,
      `expected no non-uniform glyph distortion vs upsertTextAnnotation: actual=${JSON.stringify(actualInk)}, ref=${JSON.stringify(refInk)}`,
    )
    assert.ok(
      Math.abs(actualInk.inkPixels - refInk.inkPixels) <= Math.max(20, refInk.inkPixels * 0.02),
      `expected rendered ink pixel count to match reference: actual=${actualInk.inkPixels}, ref=${refInk.inkPixels}`,
    )

    // Save and reopen to verify persistence.
    const saved = saveDocument(state)
    const reopenedDoc = new mupdf.PDFDocument(new Uint8Array(saved.data))
    const reopenedState: OpenDocumentState = {
      documentId: 'reopened-p0',
      document: reopenedDoc,
      encrypted: false,
      authenticated: true,
      journalEnabled: false,
      savedJournalPosition: 0,
      fonts: new PdfFontLruCache(),
      fontDescriptors: new Map(),
    }
    try {
      const reopened = inspectFirstAnnotation(reopenedState, 0)
      const reopenedBboxW = reopened.apBbox[2] - reopened.apBbox[0]
      const reopenedBboxH = reopened.apBbox[3] - reopened.apBbox[1]
      const reopenedRectW = reopened.rect[2] - reopened.rect[0]
      const reopenedRectH = reopened.rect[3] - reopened.rect[1]
      assert.ok(
        Math.abs(reopenedBboxW - reopenedRectH) < 1 && Math.abs(reopenedBboxH - reopenedRectW) < 1,
        `expected reopened /AP/N BBox (${reopenedBboxW}x${reopenedBboxH}) to match swapped /Rect (${reopenedRectH}x${reopenedRectW})`,
      )
      const reopenedInk = measureRenderedInkBounds(reopenedDoc, 0)
      assert.ok(
        Math.abs(reopenedInk.width - actualInk.width) <= 2 && Math.abs(reopenedInk.height - actualInk.height) <= 2,
        `expected reopened render to match pre-save render: reopened=${JSON.stringify(reopenedInk)}, before=${JSON.stringify(actualInk)}`,
      )
    } finally {
      destroyState(reopenedState)
    }
  } finally {
    destroyState(state)
    destroyState(refState)
  }
}

async function testRotatedCompositeCropBoxPageResizePreservesAppearanceRotation(): Promise<void> {
  const state = createStateWithPages([
    { mediaBox: [0, 0, 600, 800], rotate: 0 },
    { mediaBox: [0, 0, 612, 792], cropBox: [100, 140, 540, 740], rotate: 90 },
  ])
  try {
    const initialRecord: PdfTextAnnotationRecord = {
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      type: 'text',
      pageIndex: 1,
      rect: { x: 0.12, y: 0.15, width: 0.36, height: 0.1 },
      text: 'Composite CropBox Page',
      font: {
        fontId: 'builtin:Helvetica-Bold',
        familyName: 'Helvetica',
        faceIndex: 0,
        weight: 700,
        style: 'normal',
      },
      fontSize: 14,
      underline: false,
      color: '#0f172a',
      align: 'left',
    }
    withOperation(state, 'Insert FreeText on P1', () => {
      upsertTextAnnotation(state, initialRecord)
    })
    withOperation(state, 'Rotate P1 by 90', () => {
      rotatePages(state, [1], 90)
    })

    // Omit appearanceRotation on update to verify resolveExistingTextAppearanceRotation preserves 90.
    const resizedRecord: PdfTextAnnotationRecord = {
      ...initialRecord,
      rect: { x: 0.15, y: 0.22, width: 0.5, height: 0.28 },
    }
    withOperation(state, 'Resize FreeText on rotated P1', () => {
      updateAnnotationGeometry(state, resizedRecord)
    })

    const after = inspectFirstAnnotation(state, 1)
    const rectW = after.rect[2] - after.rect[0]
    const rectH = after.rect[3] - after.rect[1]
    const bboxW = after.apBbox[2] - after.apBbox[0]
    const bboxH = after.apBbox[3] - after.apBbox[1]
    assert.ok(
      Math.abs(bboxW - rectH) < 1,
      `expected P1 /AP/N BBox width (${bboxW}) to match swapped /Rect height (${rectH}) within 1pt`,
    )
    assert.ok(
      Math.abs(bboxH - rectW) < 1,
      `expected P1 /AP/N BBox height (${bboxH}) to match swapped /Rect width (${rectW}) within 1pt`,
    )

    withPdfHandles((own) => {
      const page = own(state.document.loadPage(1))
      const annotations = page.getAnnotations()
      try {
        assert.equal(annotations.length, 1)
        const stored = readWaeRecord(page, 1, annotations[0]!, false)
        assert.ok(stored && stored.type === 'text', 'expected stored WAE text record on P1')
        assert.equal(stored.appearanceRotation, 90, `expected appearanceRotation to remain 90, got ${stored.appearanceRotation}`)
      } finally {
        for (const a of annotations) a.destroy()
      }
    })
  } finally {
    destroyState(state)
  }
}

async function testRotatedUncachedCustomFontThrowsFontDataRequired(): Promise<void> {
  const state = createStateWithPages([{ mediaBox: [0, 0, 600, 800], rotate: 0 }])
  try {
    const initialRecord: PdfTextAnnotationRecord = {
      id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      type: 'text',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.1, width: 0.4, height: 0.1 },
      text: 'Rotated Custom Font',
      font: {
        fontId: 'builtin:Helvetica-Bold',
        familyName: 'Helvetica',
        faceIndex: 0,
        weight: 700,
        style: 'normal',
      },
      fontSize: 14,
      underline: false,
      color: '#111111',
      align: 'left',
    }
    withOperation(state, 'Insert initial text', () => {
      upsertTextAnnotation(state, initialRecord)
    })
    withOperation(state, 'Rotate P0 by 90', () => {
      rotatePages(state, [0], 90)
    })

    const uncachedCustomFontRecord: PdfTextAnnotationRecord = {
      ...initialRecord,
      rect: { x: 0.2, y: 0.25, width: 0.45, height: 0.22 },
      font: {
        fontId: 'sys:uncached-custom-font',
        familyName: 'UncachedCustomFont',
        faceIndex: 0,
        weight: 400,
        style: 'normal',
      },
    }

    assert.throws(
      () => {
        withOperation(state, 'Resize rotated FreeText with uncached custom font', () => {
          updateAnnotationGeometry(state, uncachedCustomFontRecord)
        })
      },
      (error: unknown) => error instanceof PdfWorkerError && error.code === 'font-data-required',
      'expected font-data-required error when updating rotated geometry with an uncached custom font',
    )
  } finally {
    destroyState(state)
  }
}

async function main(): Promise<void> {
  await initializeMuPdf()
  await testFreeTextGeometryUpdatePreservesCustomAppearance()
  await testStampImageGeometryUpdateStillWorks()
  await testUncachedCustomFontThrowsInsteadOfCorrupting()
  await testRotatedControlPageResizeRebuildsAppearanceAndPersists()
  await testRotatedCompositeCropBoxPageResizePreservesAppearanceRotation()
  await testRotatedUncachedCustomFontThrowsFontDataRequired()
  console.log('PASS: FreeText geometry update preserves custom appearance (including rotated pages)')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
