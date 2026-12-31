import assert from 'node:assert/strict'
import { createPdfBridgeAdapter, type UsePdfBridgeAdapterOptions } from '../src/lightweight-office/editors/use-pdf-bridge-adapter'
import type { MuPdfWorkerClient } from '../src/lightweight-office/pdf/mupdf-client'
import { textLayerForPage } from '../src/lightweight-office/pdf/mupdf-content'
import { replaceBodyText, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import { initializeMuPdf, mupdf, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import type {
  PdfMutationResult,
  PdfNormalizedRect,
  PdfPageInfo,
  PdfRotation,
  PdfTextAnnotationRecord,
  PdfTextLayer,
  PdfTextParagraph,
} from '../src/lightweight-office/pdf/mupdf-protocol'
import {
  expandBodyReplacementBounds,
  isEditablePdfBodyParagraph,
  shouldComputeBodyLetterSpacing,
} from '../src/lightweight-office/pdf/pdf-body-edit'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'
import { withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'
import type { SystemFontFace } from '../src/lightweight-office/utils/system-fonts'

const HELVETICA_FACE: SystemFontFace = {
  fontId: 'builtin:Helvetica',
  familyName: 'Helvetica',
  displayName: 'Helvetica',
  faceName: 'Helvetica',
  faceIndex: 0,
  weight: 400,
  style: 'normal',
  stretch: 100,
  embedding: 'installable',
  subsetAllowed: true,
  outlineEmbeddingAllowed: true,
}

function makeRecord(overrides: Partial<PdfTextAnnotationRecord> = {}): PdfTextAnnotationRecord {
  return {
    id: 'rec-1',
    type: 'text',
    pageIndex: 0,
    rect: { x: 0.1, y: 0.2, width: 28.68 / 595, height: 14 / 842 },
    text: 'v1.0',
    font: {
      fontId: 'builtin:Helvetica',
      familyName: 'Helvetica',
      faceIndex: 0,
      weight: 400,
      style: 'normal',
    },
    fontSize: 12,
    baseline: 10,
    underline: false,
    color: '#000000',
    align: 'left',
    ...overrides,
  }
}

function createState(pdfBytes: Uint8Array): OpenDocumentState {
  const document = new mupdf.PDFDocument(pdfBytes)
  document.enableJournal()
  return {
    documentId: 'pdf-body-edit-gate-bounds-test',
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
  for (const font of state.fonts.values()) {
    font.destroy()
  }
  state.fonts.clear()
  state.fontDescriptors.clear()
  state.document.destroy()
}

function buildPdfWithCommands(pageWidth: number, pageHeight: number, stream: string): Uint8Array {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    const pageObj = own(doc.addPage(
      [0, 0, pageWidth, pageHeight],
      0,
      { Font: { F1: font } },
      stream,
    ))
    doc.insertPage(-1, pageObj)
    return Uint8Array.from(own(doc.saveToBuffer('')).asUint8Array())
  })
}

function extractVisualRenderedText(pdfBytes: Uint8Array): string {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument(pdfBytes))
    const page = own(doc.loadPage(0))
    const displayList = own(page.toDisplayList(true))
    const stext = own(displayList.toStructuredText(''))
    return stext.asText()
  })
}

// ============================================================================
// 1. Unit tests: isEditablePdfBodyParagraph across all angle/vertical combos
// ============================================================================
{
  const angles: Array<PdfRotation | undefined> = [undefined, 0, 90, 180, 270]
  const verticals: Array<boolean | undefined> = [undefined, false, true]

  for (const angle of angles) {
    for (const vertical of verticals) {
      const expected = !vertical && (angle === undefined || angle === 0)
      assert.equal(
        isEditablePdfBodyParagraph({ angle, vertical }),
        expected,
        `isEditablePdfBodyParagraph({ angle: ${String(angle)}, vertical: ${String(vertical)} }) must be ${expected}`,
      )
    }
  }

  // Normalized angle edge cases
  assert.equal(isEditablePdfBodyParagraph({ angle: 360 as PdfRotation, vertical: false }), true)
  assert.equal(isEditablePdfBodyParagraph({ angle: -360 as PdfRotation, vertical: false }), true)
  assert.equal(isEditablePdfBodyParagraph({ angle: -90 as PdfRotation, vertical: false }), false)
  assert.equal(isEditablePdfBodyParagraph({ angle: Number.NaN as PdfRotation, vertical: false }), false)
}

// ============================================================================
// 2. Unit tests: expandBodyReplacementBounds & shouldComputeBodyLetterSpacing
// ============================================================================
{
  const pageSize: Pick<PdfPageInfo, 'width' | 'height'> = { width: 595, height: 842 }
  const shortBase: PdfNormalizedRect = { x: 0.1, y: 0.2, width: 28.68 / 595, height: 14 / 842 }

  // 2a. Left-aligned short word -> long sentence expands width and clamps to [0, 1]
  const longText = 'Version 2.0 Extended Edition'
  const longRec = makeRecord({ rect: shortBase, text: longText, align: 'left' })
  const expandedLeft = expandBodyReplacementBounds(shortBase, longRec, [longText], pageSize)
  assert.equal(expandedLeft.expandedWidth, true, 'left-aligned long replacement must expand width')
  assert.equal(expandedLeft.wrappedOverflow, false, 'single line fitting page width should not overflow')
  assert.ok(expandedLeft.rect.width > shortBase.width * 3, `expected width > 3x base, got ${expandedLeft.rect.width}`)
  assert.ok(expandedLeft.rect.x === shortBase.x, 'left-aligned expansion must keep left x anchored')
  assert.ok(expandedLeft.rect.x + expandedLeft.rect.width <= 1, 'expanded rect must stay within [0, 1]')

  // 2b. Right-aligned expansion grows leftward while staying within [0, 1]
  const rightBase: PdfNormalizedRect = { x: 0.85, y: 0.2, width: 28.68 / 595, height: 14 / 842 }
  const rightRec = makeRecord({ rect: rightBase, text: longText, align: 'right' })
  const expandedRight = expandBodyReplacementBounds(rightBase, rightRec, [longText], pageSize)
  assert.equal(expandedRight.expandedWidth, true)
  assert.ok(expandedRight.rect.x < rightBase.x, 'right-aligned expansion must shift x leftward')
  assert.ok(expandedRight.rect.x >= 0 && expandedRight.rect.x + expandedRight.rect.width <= 1)

  // 2c. Center-aligned expansion grows symmetrically while staying within [0, 1]
  const centerBase: PdfNormalizedRect = { x: 0.45, y: 0.2, width: 28.68 / 595, height: 14 / 842 }
  const centerRec = makeRecord({ rect: centerBase, text: longText, align: 'center' })
  const expandedCenter = expandBodyReplacementBounds(centerBase, centerRec, [longText], pageSize)
  assert.equal(expandedCenter.expandedWidth, true)
  assert.ok(expandedCenter.rect.x < centerBase.x)
  assert.ok(expandedCenter.rect.x >= 0 && expandedCenter.rect.x + expandedCenter.rect.width <= 1)

  // 2d. Long sentence near right page edge clamps width and expands height for wrapped lines
  const nearRightBase: PdfNormalizedRect = { x: 0.78, y: 0.2, width: 28.68 / 595, height: 14 / 842 }
  const veryLongText = 'Version 2.0 Extended Edition With Multi-Line Wrapping Near Right Page Margin'
  const nearRightRec = makeRecord({ rect: nearRightBase, text: veryLongText, align: 'left' })
  const expandedWrap = expandBodyReplacementBounds(nearRightBase, nearRightRec, [veryLongText], pageSize)
  assert.equal(expandedWrap.expandedWidth, true)
  assert.equal(expandedWrap.wrappedOverflow, true, 'overflowing page width must flag wrappedOverflow')
  assert.equal(expandedWrap.expandedHeight, true, 'wrapped overflow must expand height')
  assert.ok(expandedWrap.rect.x + expandedWrap.rect.width <= 1, 'clamped width must not exceed 1')
  assert.ok(expandedWrap.rect.y + expandedWrap.rect.height <= 1, 'clamped height must not exceed 1')

  // 2e. Short text fitting inside original box does NOT expand bounds
  const wideBase: PdfNormalizedRect = { x: 0.1, y: 0.2, width: 0.3, height: 14 / 842 }
  const sameSizeRec = makeRecord({ rect: wideBase, text: 'Hello Earth' })
  const unchanged = expandBodyReplacementBounds(wideBase, sameSizeRec, ['Hello Earth'], pageSize)
  assert.equal(unchanged.expandedWidth, false)
  assert.equal(unchanged.expandedHeight, false)
  assert.equal(unchanged.wrappedOverflow, false)
  assert.deepEqual(unchanged.rect, wideBase)

  // 2f. shouldComputeBodyLetterSpacing only allows unexpanded single-line horizontal similar-length text
  const singleLinePara: Pick<PdfTextParagraph, 'vertical' | 'angle' | 'text' | 'lines'> = {
    text: 'Hello World',
    lines: [{ x: 0.1, y: 0.2, width: 0.2, height: 0.02, text: 'Hello World' }],
  }
  assert.equal(shouldComputeBodyLetterSpacing(singleLinePara, ['Hello Earth'], false), true)
  assert.equal(shouldComputeBodyLetterSpacing(singleLinePara, ['Hello Earth'], true), false)
  assert.equal(
    shouldComputeBodyLetterSpacing(singleLinePara, ['Version 2.0 Extended Edition'], false),
    false,
  )
  assert.equal(
    shouldComputeBodyLetterSpacing(singleLinePara, ['Line 1', 'Line 2'], false),
    false,
  )
  assert.equal(
    shouldComputeBodyLetterSpacing({ ...singleLinePara, angle: 90 }, ['Hello Earth'], false),
    false,
  )
  assert.equal(
    shouldComputeBodyLetterSpacing({ ...singleLinePara, vertical: true }, ['Hello Earth'], false),
    false,
  )
}

// ============================================================================
// 3. Real MuPDF + Bridge E2E: Rotated (90/180/270) & vertical rejection
// ============================================================================
async function runRotatedAndVerticalE2E(): Promise<void> {
  const pageWidth = 595
  const pageHeight = 842
  const pdfBytes = buildPdfWithCommands(
    pageWidth,
    pageHeight,
    [
      'BT /F1 12 Tf 1 0 0 1 80 720 Tm (HORIZ_CONTROL) Tj ET',
      'BT /F1 12 Tf 0 1 -1 0 50 500 Tm (ROTATED_90_SIDEBAR) Tj ET',
      'BT /F1 12 Tf -1 0 0 -1 300 400 Tm (ROTATED_180_INVERTED) Tj ET',
      'BT /F1 12 Tf 0 -1 1 0 520 500 Tm (ROTATED_270_LABEL) Tj ET',
    ].join('\n'),
  )
  const state = createState(pdfBytes)
  try {
    const rawLayer = textLayerForPage(state, 0)
    // Verify MuPDF actually produced 0°, 90°, 180°, 270° paragraphs from the real PDF
    const p0 = rawLayer.paragraphs.find((p) => p.text.includes('HORIZ_CONTROL'))
    const p90 = rawLayer.paragraphs.find((p) => p.text.includes('ROTATED_90_SIDEBAR'))
    const p180 = rawLayer.paragraphs.find((p) => p.text.includes('ROTATED_180_INVERTED'))
    const p270 = rawLayer.paragraphs.find((p) => p.text.includes('ROTATED_270_LABEL'))
    assert.ok(p0 && (p0.angle ?? 0) === 0, 'real PDF must contain 0-degree paragraph')
    assert.ok(p90 && (p90.angle === 90 || p90.angle === 270), 'real PDF must contain 90/270 rotated sidebar')
    assert.ok(p180 && p180.angle === 180, `real PDF must contain 180-degree paragraph, got angle=${p180?.angle}`)
    assert.ok(p270 && (p270.angle === 90 || p270.angle === 270), 'real PDF must contain 270/90 rotated label')

    // Also include a vertical CJK paragraph in the page text layer
    const verticalCjkPara: PdfTextParagraph = {
      text: '竖排正文段落',
      x: 0.88,
      y: 0.2,
      width: 0.03,
      height: 0.25,
      vertical: true,
      angle: 90,
      fontSize: 12,
      lines: [
        {
          text: '竖排正文段落',
          x: 0.88,
          y: 0.2,
          width: 0.03,
          height: 0.25,
          vertical: true,
          angle: 90,
          fontSize: 12,
        },
      ],
    }

    let replaceBodyCalls = 0
    const pagesRef = { current: [{ index: 0, width: pageWidth, height: pageHeight }] }
    const annotationsRef = { current: [] as UsePdfBridgeAdapterOptions['annotationsRef']['current'] }
    const client = {
      async loadTextLayer(pageIndex: number): Promise<PdfTextLayer> {
        const layer = textLayerForPage(state, pageIndex)
        return {
          ...layer,
          paragraphs: [...layer.paragraphs, verticalCjkPara],
          lines: [...layer.lines, ...verticalCjkPara.lines],
        }
      },
      invalidateTextLayer() {},
      async replaceBodyText(
        pageIndex: number,
        redactionRect: PdfNormalizedRect,
        record: PdfTextAnnotationRecord,
        fontData?: ArrayBuffer,
        redactionRects?: PdfNormalizedRect[],
      ): Promise<PdfMutationResult> {
        replaceBodyCalls += 1
        withOperation(state, 'replaceBodyText', () => {
          replaceBodyText(state, pageIndex, redactionRect, record, fontData, redactionRects)
        })
        return {
          annotations: [...annotationsRef.current, record],
          canUndo: true,
          canRedo: false,
          dirty: true,
        }
      },
    } as unknown as MuPdfWorkerClient

    const adapter = createPdfBridgeAdapter(() => ({
      filePath: '/test/rotated-vertical.pdf',
      pages: pagesRef.current,
      canAnnotate: true,
      canEdit: true,
      clientRef: { current: client },
      pagesRef,
      currentPageRef: { current: 1 },
      annotationsRef,
      editEpochRef: { current: 1 },
      queuedEditsRef: { current: 0 },
      mutationQueueRef: { current: Promise.resolve() },
      bodyEditedPagesRef: { current: new Set<number>() },
      forcedRerenderRef: { current: new Set<number>() },
      textLayersRef: { current: new Map<number, PdfTextLayer>() },
      setTextLayerVersion: () => {},
      setRenderDispatchTick: () => {},
      applyMutationResult: (res) => {
        annotationsRef.current = res.annotations
      },
      eligibleFontFaces: [HELVETICA_FACE],
      selectFontFace: () => HELVETICA_FACE,
      upsertText: async () => ({ annotations: [], canUndo: false, canRedo: false, dirty: false }),
      withWorkerTextFonts: async (_owner, _record, apply) => apply(undefined, undefined),
    }))

    // Virtual snapshot must expose ONLY the 0° horizontal paragraph
    const snapshot = await adapter.captureVirtualSnapshot!()
    assert.equal(snapshot.bodyParagraphs.length, 1, 'only 0-degree horizontal paragraph should be exposed')
    assert.equal(snapshot.bodyParagraphs[0]?.text, 'HORIZ_CONTROL')

    // Attempting to replace any rotated or vertical paragraph must be rejected without redaction
    const blockedTargets = [
      'ROTATED_90_SIDEBAR',
      'ROTATED_180_INVERTED',
      'ROTATED_270_LABEL',
      '竖排正文段落',
    ]
    for (const target of blockedTargets) {
      const res = await adapter.replaceText!(target, 'OVERWRITTEN')
      assert.equal(res.success, false, `replaceText(${target}) must fail`)
      assert.equal(res.changed, false, `replaceText(${target}) must not mutate`)
      assert.equal(res.error, 'UNSUPPORTED_ROTATED_OR_VERTICAL_TEXT')
      assert.equal(res.errorCode, 'UNSUPPORTED_ROTATED_OR_VERTICAL_TEXT')
    }
    assert.equal(replaceBodyCalls, 0, 'replaceBodyText must never be called for rotated/vertical paragraphs')
    assert.equal(annotationsRef.current.length, 0, 'no replacement annotations may be created')

    // Original PDF text remains untouched
    const savedBytes = Uint8Array.from(withPdfHandles((own) => own(state.document.saveToBuffer('')).asUint8Array()))
    const renderedText = extractVisualRenderedText(savedBytes)
    assert.ok(renderedText.includes('ROTATED_90_SIDEBAR'))
    assert.ok(renderedText.includes('ROTATED_180_INVERTED'))
    assert.ok(renderedText.includes('ROTATED_270_LABEL'))
    assert.ok(renderedText.includes('HORIZ_CONTROL'))
  } finally {
    destroyState(state)
  }
}

// ============================================================================
// 4. Real MuPDF + Bridge E2E: 0° short word -> long sentence bounds expansion
// ============================================================================
async function runBoundsExpansionE2E(): Promise<void> {
  const pageWidth = 595
  const pageHeight = 842
  // "v1.0" at 12pt Helvetica is ~22-28pt wide; "v1.00" is ~28.68pt wide
  const pdfBytes = buildPdfWithCommands(
    pageWidth,
    pageHeight,
    [
      'BT /F1 12 Tf 1 0 0 1 80 720 Tm (v1.00) Tj ET',
      'BT /F1 12 Tf 1 0 0 1 460 620 Tm (Tag2) Tj ET',
    ].join('\n'),
  )
  const state = createState(pdfBytes)
  try {
    const initialLayer = textLayerForPage(state, 0)
    const p1 = initialLayer.paragraphs.find((p) => p.text === 'v1.00')
    const p2 = initialLayer.paragraphs.find((p) => p.text === 'Tag2')
    assert.ok(p1, 'initial PDF must contain v1.00')
    assert.ok(p2, 'initial PDF must contain Tag2')
    assert.equal(p2.align, 'left', 'Tag2 must be left-aligned')
    const origWidthPt = p1.width * pageWidth
    assert.ok(origWidthPt > 20 && origWidthPt < 40, `expected short word ~28.68pt, got ${origWidthPt.toFixed(2)}pt`)

    const capturedCalls: Array<{ redactionRect: PdfNormalizedRect; record: PdfTextAnnotationRecord }> = []
    const pagesRef = { current: [{ index: 0, width: pageWidth, height: pageHeight }] }
    const annotationsRef = { current: [] as UsePdfBridgeAdapterOptions['annotationsRef']['current'] }
    const client = {
      async loadTextLayer(pageIndex: number): Promise<PdfTextLayer> {
        return textLayerForPage(state, pageIndex)
      },
      invalidateTextLayer() {},
      async replaceBodyText(
        pageIndex: number,
        redactionRect: PdfNormalizedRect,
        record: PdfTextAnnotationRecord,
        fontData?: ArrayBuffer,
        redactionRects?: PdfNormalizedRect[],
      ): Promise<PdfMutationResult> {
        capturedCalls.push({ redactionRect: { ...redactionRect }, record: { ...record, rect: { ...record.rect } } })
        withOperation(state, 'replaceBodyText', () => {
          replaceBodyText(state, pageIndex, redactionRect, record, fontData, redactionRects)
        })
        return {
          annotations: [...annotationsRef.current, record],
          canUndo: true,
          canRedo: false,
          dirty: true,
        }
      },
    } as unknown as MuPdfWorkerClient

    const adapter = createPdfBridgeAdapter(() => ({
      filePath: '/test/bounds-expand.pdf',
      pages: pagesRef.current,
      canAnnotate: true,
      canEdit: true,
      clientRef: { current: client },
      pagesRef,
      currentPageRef: { current: 1 },
      annotationsRef,
      editEpochRef: { current: 1 },
      queuedEditsRef: { current: 0 },
      mutationQueueRef: { current: Promise.resolve() },
      bodyEditedPagesRef: { current: new Set<number>() },
      forcedRerenderRef: { current: new Set<number>() },
      textLayersRef: { current: new Map<number, PdfTextLayer>() },
      setTextLayerVersion: () => {},
      setRenderDispatchTick: () => {},
      applyMutationResult: (res) => {
        annotationsRef.current = res.annotations
      },
      eligibleFontFaces: [HELVETICA_FACE],
      selectFontFace: () => HELVETICA_FACE,
      upsertText: async () => ({ annotations: [], canUndo: false, canRedo: false, dirty: false }),
      withWorkerTextFonts: async (_owner, _record, apply) => apply(undefined, undefined),
    }))

    // 4a. Replace short word with long sentence -> horizontal expansion, no negative tracking
    const longSentence = 'Version 2.0 Extended Edition'
    const res1 = await adapter.replaceText!('v1.00', longSentence)
    assert.equal(res1.success, true, `res1 failed: ${JSON.stringify(res1)}`)
    assert.equal(res1.changed, true)
    assert.equal(capturedCalls.length, 1)
    const call1 = capturedCalls[0]
    assert.ok(
      call1.record.rect.width > call1.redactionRect.width * 3,
      `expected expanded width > 3x redactionRect.width, got ${call1.record.rect.width} vs ${call1.redactionRect.width}`,
    )
    assert.equal(
      call1.record.letterSpacingPt,
      undefined,
      'long replacement must not receive negative letterSpacingPt from short source box',
    )
    assert.ok(call1.record.rect.x + call1.record.rect.width <= 1)

    // 4b. Replace near right margin with very long sentence -> clamped width + wrapped height expansion
    const wrapSentence = 'Version 2.0 Extended Edition With Multi-Line Wrapping'
    const res2 = await adapter.replaceText!('Tag2', wrapSentence)
    assert.equal(res2.success, true)
    assert.equal(res2.changed, true)
    assert.equal(capturedCalls.length, 2)
    const call2 = capturedCalls[1]
    assert.ok(call2.record.rect.width > call2.redactionRect.width)
    assert.ok(call2.record.rect.height > call2.redactionRect.height, 'wrapped replacement near margin must expand height')
    assert.equal(call2.record.paragraph, true, 'wrapped overflow must enable paragraph wrapping')
    assert.equal(call2.record.letterSpacingPt, undefined)
    assert.ok(call2.record.rect.x + call2.record.rect.width <= 1)
    assert.ok(call2.record.rect.y + call2.record.rect.height <= 1)

    // Save, reopen, render, and verify all replaced text is extracted without clipping
    const savedBytes = Uint8Array.from(withPdfHandles((own) => own(state.document.saveToBuffer('')).asUint8Array()))
    const renderedText = extractVisualRenderedText(savedBytes).replace(/\s+/g, ' ')
    assert.ok(
      renderedText.includes(longSentence),
      `reopened PDF must render "${longSentence}" without clipping, got: ${renderedText}`,
    )
    for (const token of ['Version', '2.0', 'Extended', 'Edition', 'With', 'Multi-Line', 'Wrapping']) {
      assert.ok(
        renderedText.includes(token),
        `reopened PDF must render wrapped token "${token}" without clipping, got: ${renderedText}`,
      )
    }
    assert.ok(!renderedText.includes('v1.00'), 'original v1.00 must be redacted')
    assert.ok(!renderedText.includes('Tag2'), 'original Tag2 must be redacted')
  } finally {
    destroyState(state)
  }
}

async function main(): Promise<void> {
  await initializeMuPdf()
  await runRotatedAndVerticalE2E()
  await runBoundsExpansionE2E()
  console.log('pdf-body-edit gate and bounds tests: ok')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
