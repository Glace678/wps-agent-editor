import assert from 'node:assert/strict'
import { initializeMuPdf, mupdf, PdfWorkerError, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { createImageAnnotation, updateAnnotationGeometry, upsertTextAnnotation, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import { listAnnotations, readWaeRecord } from '../src/lightweight-office/pdf/mupdf-annotations'
import { renderPage } from '../src/lightweight-office/pdf/mupdf-content'
import { denormalizeRect } from '../src/lightweight-office/pdf/mupdf-geometry'
import { withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'
import type {
  PdfExternalAnnotationRecord,
  PdfImageAnnotationRecord,
  PdfNormalizedRect,
  PdfTextAnnotationRecord,
} from '../src/lightweight-office/pdf/mupdf-protocol'

interface AppearanceSnapshot {
  rect: [number, number, number, number]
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

function inspectFirstAnnotation(state: OpenDocumentState): AppearanceSnapshot {
  return withPdfHandles((own) => {
    const page = own(state.document.loadPage(0))
    const annotations = page.getAnnotations()
    try {
      assert.equal(annotations.length, 1, 'expected exactly one annotation on page 0')
      const annotation = annotations[0]!
      const rect = annotation.getRect()
      const annotObj = own(annotation.getObject())
      const ap = own(annotObj.get('AP'))
      assert.ok(ap.isDictionary(), 'expected annotation to have an /AP dictionary')
      const normal = own(ap.get('N'))
      assert.ok(normal.isStream(), 'expected /AP/N to be a PDF stream')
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

      return { rect, apStream, apFontNames, stextText, stextFontNames, stextBbox }
    } finally {
      for (const a of annotations) a.destroy()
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

function openStateFromBytes(pdfBytes: Uint8Array, documentId: string): OpenDocumentState {
  const document = new mupdf.PDFDocument(pdfBytes)
  document.enableJournal()
  return {
    documentId,
    document,
    encrypted: false,
    authenticated: true,
    journalEnabled: true,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
  }
}

function saveStateToBytes(state: OpenDocumentState): Uint8Array {
  return withPdfHandles((own) => {
    const buf = own(state.document.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array())
  })
}

function readFirstAnnotationApStream(state: OpenDocumentState, pageIndex: number): string | null {
  return withPdfHandles((own) => {
    const page = own(state.document.loadPage(pageIndex))
    const annotations = page.getAnnotations()
    try {
      assert.equal(annotations.length, 1, `expected exactly one annotation on page ${pageIndex}`)
      const annotObj = own(annotations[0]!.getObject())
      const ap = own(annotObj.get('AP'))
      if (!ap.isDictionary()) return null
      const normal = own(ap.get('N'))
      if (!normal.isStream()) return null
      return own(normal.readStream()).asString()
    } finally {
      for (const a of annotations) a.destroy()
    }
  })
}

interface RenderedInkMetrics {
  nonWhitePixels: number
  normalizedBounds: PdfNormalizedRect | null
}

async function measureRenderedInk(state: OpenDocumentState, pageIndex: number, targetWidth = 400): Promise<RenderedInkMetrics> {
  const rendered = await renderPage(state, pageIndex, targetWidth, 0)
  assert.ok(rendered.rgba, `expected RGBA render output for page ${pageIndex}`)
  const bytes = new Uint8Array(rendered.rgba)
  const { width, height } = rendered
  let nonWhitePixels = 0
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4
      if (bytes[idx]! < 245 || bytes[idx + 1]! < 245 || bytes[idx + 2]! < 245) {
        nonWhitePixels += 1
        if (x < minX) minX = x
        if (y < minY) minY = y
        if (x > maxX) maxX = x
        if (y > maxY) maxY = y
      }
    }
  }
  if (nonWhitePixels === 0) {
    return { nonWhitePixels: 0, normalizedBounds: null }
  }
  return {
    nonWhitePixels,
    normalizedBounds: {
      x: minX / width,
      y: minY / height,
      width: (maxX - minX + 1) / width,
      height: (maxY - minY + 1) / height,
    },
  }
}

function assertNormalizedRectClose(
  actual: PdfNormalizedRect | null,
  expected: PdfNormalizedRect,
  tolerance: number,
  label: string,
): void {
  assert.ok(actual, `${label}: expected non-empty rendered ink bounds`)
  assert.ok(
    Math.abs(actual.x - expected.x) < tolerance,
    `${label}: x mismatch actual=${actual.x.toFixed(4)} expected=${expected.x.toFixed(4)}`,
  )
  assert.ok(
    Math.abs(actual.y - expected.y) < tolerance,
    `${label}: y mismatch actual=${actual.y.toFixed(4)} expected=${expected.y.toFixed(4)}`,
  )
  assert.ok(
    Math.abs(actual.width - expected.width) < tolerance,
    `${label}: width mismatch actual=${actual.width.toFixed(4)} expected=${expected.width.toFixed(4)}`,
  )
  assert.ok(
    Math.abs(actual.height - expected.height) < tolerance,
    `${label}: height mismatch actual=${actual.height.toFixed(4)} expected=${expected.height.toFixed(4)}`,
  )
}

function createExternalFreeTextFixturePdf(options: {
  mediaBox: [number, number, number, number]
  cropBox?: [number, number, number, number]
  rotate?: 0 | 90 | 180 | 270
  userUnit?: number
  initialRect: PdfNormalizedRect
  customApStream?: string
}): Uint8Array {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const pageObj = own(doc.addPage(options.mediaBox, options.rotate ?? 0, {}, ''))
    if (options.cropBox) {
      const crop = own(doc.newArray())
      for (const value of options.cropBox) crop.push(value)
      pageObj.put('CropBox', crop)
    }
    if (options.userUnit !== undefined) {
      pageObj.put('UserUnit', options.userUnit)
    }
    doc.insertPage(-1, pageObj)

    const page = own(doc.loadPage(0))
    const rawRect = denormalizeRect(page, options.initialRect)
    if (options.customApStream !== undefined) {
      const annot = own(page.createAnnotation('FreeText'))
      annot.setRect(rawRect)
      annot.setContents('External FreeText')
      annot.setColor([0.92, 0.35, 0.15])
      const resources = own(doc.newDictionary())
      const streamBuf = own(new mupdf.Buffer())
      streamBuf.writeLine(options.customApStream)
      annot.setAppearance(null, null, [1, 0, 0, 1, 0, 0], [0, 0, 120, 40], resources, streamBuf)
    } else {
      // Build a raw FreeText annotation dictionary with no /AP entry so saveToBuffer
      // preserves the missing appearance stream (matching third-party PDFs without /AP).
      const mediaH = options.mediaBox[3] - options.mediaBox[1]
      const pdfRect = own(doc.newArray())
      pdfRect.push(rawRect[0])
      pdfRect.push(options.mediaBox[1] + mediaH - rawRect[3])
      pdfRect.push(rawRect[2])
      pdfRect.push(options.mediaBox[1] + mediaH - rawRect[1])
      const colorArr = own(doc.newArray())
      colorArr.push(0.92)
      colorArr.push(0.35)
      colorArr.push(0.15)
      const annotDict = own(doc.newDictionary())
      annotDict.put('Type', own(doc.newName('Annot')))
      annotDict.put('Subtype', own(doc.newName('FreeText')))
      annotDict.put('Rect', pdfRect)
      annotDict.put('Contents', own(doc.newString('External FreeText')))
      annotDict.put('DA', own(doc.newString('0 0 0 rg /Helv 12 Tf')))
      annotDict.put('C', colorArr)
      const annotRef = own(doc.addObject(annotDict))
      const annotsArr = own(doc.newArray())
      annotsArr.push(annotRef)
      pageObj.put('Annots', annotsArr)
    }

    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array())
  })
}

async function testExternalFreeTextPreservesCustomAppearance(): Promise<void> {
  const customApStream = '0.92 0.35 0.15 rg 0 0 120 40 re f 0.12 0.24 0.78 RG 2 w 1 1 118 38 re S'
  const cases: Array<{
    name: string
    mediaBox: [number, number, number, number]
    cropBox?: [number, number, number, number]
    rotate?: 0 | 90 | 180 | 270
    userUnit?: number
    initialRect: PdfNormalizedRect
    targetRect: PdfNormalizedRect
  }> = [
    {
      name: 'control page (Rotate=0)',
      mediaBox: [0, 0, 400, 500],
      rotate: 0,
      initialRect: { x: 0.1, y: 0.15, width: 0.3, height: 0.1 },
      targetRect: { x: 0.45, y: 0.55, width: 0.3, height: 0.1 },
    },
    {
      name: 'negative-origin CropBox + Rotate=90 page',
      mediaBox: [-120, -80, 480, 520],
      cropBox: [-80, -40, 320, 460],
      rotate: 90,
      initialRect: { x: 0.12, y: 0.18, width: 0.24, height: 0.16 },
      targetRect: { x: 0.48, y: 0.42, width: 0.24, height: 0.16 },
    },
    {
      name: 'UserUnit=2 + Rotate=90 page',
      mediaBox: [0, 0, 400, 500],
      rotate: 90,
      userUnit: 2,
      initialRect: { x: 0.15, y: 0.2, width: 0.25, height: 0.15 },
      targetRect: { x: 0.5, y: 0.45, width: 0.25, height: 0.15 },
    },
  ]

  for (const testCase of cases) {
    const initialBytes = createExternalFreeTextFixturePdf({
      mediaBox: testCase.mediaBox,
      cropBox: testCase.cropBox,
      rotate: testCase.rotate,
      userUnit: testCase.userUnit,
      initialRect: testCase.initialRect,
      customApStream,
    })

    const state = openStateFromBytes(initialBytes, `ext-ft-${testCase.name}`)
    let reopened: OpenDocumentState | null = null
    try {
      const annotations = listAnnotations(state, false)
      assert.equal(annotations.length, 1, `${testCase.name}: expected 1 external annotation`)
      const extRecord = annotations[0]!
      assert.equal(extRecord.type, 'external', `${testCase.name}: expected external annotation`)
      assert.equal(extRecord.subtype, 'FreeText', `${testCase.name}: expected FreeText subtype`)

      const beforeApStream = readFirstAnnotationApStream(state, 0)
      assert.ok(beforeApStream && beforeApStream.includes('0.92 0.35 0.15 rg'), `${testCase.name}: expected custom /AP/N stream before move`)
      const beforeInk = await measureRenderedInk(state, 0)
      assert.ok(beforeInk.nonWhitePixels > 500, `${testCase.name}: expected substantial filled ink before move, got ${beforeInk.nonWhitePixels}`)
      assertNormalizedRectClose(beforeInk.normalizedBounds, testCase.initialRect, 0.01, `${testCase.name} before move`)

      const movedRecord: PdfExternalAnnotationRecord = {
        ...extRecord,
        rect: testCase.targetRect,
      }
      withOperation(state, `Move external FreeText (${testCase.name})`, () => {
        updateAnnotationGeometry(state, movedRecord)
      })

      const inMemoryApStream = readFirstAnnotationApStream(state, 0)
      assert.equal(inMemoryApStream, beforeApStream, `${testCase.name}: /AP/N stream must not be overwritten in memory`)
      const inMemoryInk = await measureRenderedInk(state, 0)
      assert.ok(
        Math.abs(inMemoryInk.nonWhitePixels - beforeInk.nonWhitePixels) / beforeInk.nonWhitePixels < 0.05,
        `${testCase.name}: in-memory non-white pixel count changed unexpectedly (${beforeInk.nonWhitePixels} -> ${inMemoryInk.nonWhitePixels})`,
      )
      assertNormalizedRectClose(inMemoryInk.normalizedBounds, testCase.targetRect, 0.01, `${testCase.name} in-memory after move`)

      const savedBytes = saveStateToBytes(state)
      reopened = openStateFromBytes(savedBytes, `ext-ft-reopened-${testCase.name}`)

      const reopenedApStream = readFirstAnnotationApStream(reopened, 0)
      assert.equal(reopenedApStream, beforeApStream, `${testCase.name}: /AP/N stream must be preserved after save and reopen`)
      const reopenedInk = await measureRenderedInk(reopened, 0)
      assert.ok(
        Math.abs(reopenedInk.nonWhitePixels - beforeInk.nonWhitePixels) / beforeInk.nonWhitePixels < 0.05,
        `${testCase.name}: reopened non-white pixel count changed unexpectedly (${beforeInk.nonWhitePixels} -> ${reopenedInk.nonWhitePixels})`,
      )
      assertNormalizedRectClose(reopenedInk.normalizedBounds, testCase.targetRect, 0.01, `${testCase.name} reopened after move`)
    } finally {
      if (reopened) destroyState(reopened)
      destroyState(state)
    }
  }
}

async function testExternalFreeTextWithoutAppearanceStillRebuilds(): Promise<void> {
  const initialRect: PdfNormalizedRect = { x: 0.1, y: 0.15, width: 0.35, height: 0.1 }
  const targetRect: PdfNormalizedRect = { x: 0.4, y: 0.5, width: 0.35, height: 0.1 }
  const initialBytes = createExternalFreeTextFixturePdf({
    mediaBox: [0, 0, 400, 500],
    rotate: 0,
    initialRect,
  })

  const state = openStateFromBytes(initialBytes, 'ext-ft-missing-ap')
  let reopened: OpenDocumentState | null = null
  try {
    assert.equal(readFirstAnnotationApStream(state, 0), null, 'expected fixture external FreeText to have no /AP/N before move')
    const annotations = listAnnotations(state, false)
    assert.equal(annotations.length, 1)
    const extRecord = annotations[0]!
    assert.equal(extRecord.type, 'external')
    assert.equal(extRecord.subtype, 'FreeText')

    withOperation(state, 'Move external FreeText without /AP', () => {
      updateAnnotationGeometry(state, {
        ...extRecord,
        rect: targetRect,
      })
    })

    const savedBytes = saveStateToBytes(state)
    reopened = openStateFromBytes(savedBytes, 'ext-ft-missing-ap-reopened')

    const rebuiltApStream = readFirstAnnotationApStream(reopened, 0)
    assert.ok(rebuiltApStream && rebuiltApStream.length > 0, 'expected update() to generate a renderable /AP/N stream when missing')
    const reopenedInk = await measureRenderedInk(reopened, 0)
    assert.ok(reopenedInk.nonWhitePixels > 0, 'expected rebuilt external FreeText to render visible pixels')
    assert.ok(reopenedInk.normalizedBounds, 'expected ink bounds for rebuilt external FreeText')
    assert.ok(
      reopenedInk.normalizedBounds.x >= targetRect.x - 0.02
      && reopenedInk.normalizedBounds.y >= targetRect.y - 0.02
      && reopenedInk.normalizedBounds.x + reopenedInk.normalizedBounds.width <= targetRect.x + targetRect.width + 0.02
      && reopenedInk.normalizedBounds.y + reopenedInk.normalizedBounds.height <= targetRect.y + targetRect.height + 0.02,
      `expected rebuilt ink bounds ${JSON.stringify(reopenedInk.normalizedBounds)} inside target rect ${JSON.stringify(targetRect)}`,
    )
  } finally {
    if (reopened) destroyState(reopened)
    destroyState(state)
  }
}

async function main(): Promise<void> {
  await initializeMuPdf()
  await testFreeTextGeometryUpdatePreservesCustomAppearance()
  await testStampImageGeometryUpdateStillWorks()
  await testUncachedCustomFontThrowsInsteadOfCorrupting()
  await testExternalFreeTextPreservesCustomAppearance()
  await testExternalFreeTextWithoutAppearanceStillRebuilds()
  console.log('PASS: FreeText geometry update preserves custom appearance')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
