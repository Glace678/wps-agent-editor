import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { expandAxisRange } from '../../src/lightweight-office/pdf/mupdf-appearance'
import { initializeMuPdf, mupdf, type OpenDocumentState } from '../../src/lightweight-office/pdf/mupdf-engine'
import { listAnnotations } from '../../src/lightweight-office/pdf/mupdf-annotations'
import { upsertTextAnnotation, withOperation } from '../../src/lightweight-office/pdf/mupdf-edits'
import { denormalizeRect, pageBounds } from '../../src/lightweight-office/pdf/mupdf-geometry'
import type {
  PdfNormalizedRect,
  PdfRotation,
  PdfTextAlign,
  PdfTextAnnotationRecord,
} from '../../src/lightweight-office/pdf/mupdf-protocol'
import { PdfFontLruCache } from '../../src/lightweight-office/pdf/worker/font-cache'
import { withPdfHandles } from '../../src/lightweight-office/pdf/worker/handles'

const ROTATIONS: readonly PdfRotation[] = [0, 90, 180, 270]
const ALIGNS: readonly PdfTextAlign[] = ['left', 'center', 'right']
const EPSILON = 1e-4

interface PageSpec {
  mediaBox: [number, number, number, number]
  cropBox?: [number, number, number, number]
  pageRotate: PdfRotation
}

function buildSinglePagePdf(spec: PageSpec): Uint8Array {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const pageObj = own(doc.addPage(spec.mediaBox, 0, {}, ''))
    if (spec.cropBox) {
      const crop = own(doc.newArray())
      for (const value of spec.cropBox) {
        crop.push(own(doc.newReal(value)))
      }
      pageObj.put('CropBox', crop)
    }
    pageObj.put('Rotate', own(doc.newInteger(spec.pageRotate)))
    doc.insertPage(-1, pageObj)
    return Uint8Array.from(own(doc.saveToBuffer('')).asUint8Array())
  })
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

function makeSingleLineRecord(
  rect: PdfNormalizedRect,
  text: string,
  align: PdfTextAlign,
  appearanceRotation: PdfRotation,
  options?: { paragraph?: boolean; fontSize?: number },
): PdfTextAnnotationRecord {
  const fontSize = options?.fontSize ?? 16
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
    baseline: fontSize,
    paragraph: options?.paragraph ?? false,
    underline: false,
    color: '#112233',
    align,
    appearanceRotation,
  }
}

function getExpectedPageRotation(appearanceRotation: PdfRotation, relativeDelta: PdfRotation): PdfRotation {
  return ((appearanceRotation + relativeDelta) % 360) as PdfRotation
}

function inspectSingleAnnotationVisualRect(state: OpenDocumentState): {
  bounds: [number, number, number, number]
  visualRect: [number, number, number, number]
  storedRect: PdfNormalizedRect
} {
  const annots = listAnnotations(state)
  assert.equal(annots.length, 1, '期望页面上仅有 1 个标注')
  const stored = annots[0]!
  return withPdfHandles((own) => {
    const page = own(state.document.loadPage(0))
    const bounds = pageBounds(page)
    const visualRect = denormalizeRect(page, stored.rect)
    return { bounds, visualRect, storedRect: stored.rect }
  })
}

function countInkOutsideRect(
  state: OpenDocumentState,
  visualRect: [number, number, number, number],
  bounds: [number, number, number, number],
): { inside: number; outside: number } {
  return withPdfHandles((own) => {
    const page = own(state.document.loadPage(0))
    const pixmap = own(page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true))
    const pixels = pixmap.getPixels()
    const pixW = pixmap.getWidth()
    const pixH = pixmap.getHeight()
    const rx0 = Math.floor(visualRect[0] - bounds[0]) - 1
    const ry0 = Math.floor(visualRect[1] - bounds[1]) - 1
    const rx1 = Math.ceil(visualRect[2] - bounds[0]) + 1
    const ry1 = Math.ceil(visualRect[3] - bounds[1]) + 1

    let inside = 0
    let outside = 0
    for (let y = 0; y < pixH; y += 1) {
      for (let x = 0; x < pixW; x += 1) {
        const idx = (y * pixW + x) * 3
        if (pixels[idx]! < 245 || pixels[idx + 1]! < 245 || pixels[idx + 2]! < 245) {
          if (x >= rx0 && x <= rx1 && y >= ry0 && y <= ry1) {
            inside += 1
          } else {
            outside += 1
          }
        }
      }
    }
    return { inside, outside }
  })
}

test('expandAxisRange 纯函数：正向与反向阅读下 left/center/right 锚点与钳制对称', () => {
  // 未触边场景
  assert.deepEqual(expandAxisRange(200, 260, 140, 'left', 2, 598, true), [200, 340])
  assert.deepEqual(expandAxisRange(200, 260, 140, undefined, 2, 598, true), [200, 340])
  assert.deepEqual(expandAxisRange(200, 260, 140, 'right', 2, 598, true), [120, 260])
  assert.deepEqual(expandAxisRange(200, 260, 140, 'center', 2, 598, true), [160, 300])

  assert.deepEqual(expandAxisRange(200, 260, 140, 'left', 2, 598, false), [120, 260])
  assert.deepEqual(expandAxisRange(200, 260, 140, undefined, 2, 598, false), [120, 260])
  assert.deepEqual(expandAxisRange(200, 260, 140, 'right', 2, 598, false), [200, 340])
  assert.deepEqual(expandAxisRange(200, 260, 140, 'center', 2, 598, false), [160, 300])

  // 触边钳制与溢出补偿场景
  assert.deepEqual(expandAxisRange(520, 560, 150, 'left', 2, 598, true), [520, 598])
  assert.deepEqual(expandAxisRange(40, 80, 150, 'left', 2, 598, false), [2, 80])

  // right 正向触左边界后向右补偿，反向触右边界后向左补偿
  assert.deepEqual(expandAxisRange(40, 80, 150, 'right', 2, 598, true), [2, 152])
  assert.deepEqual(expandAxisRange(520, 560, 150, 'right', 2, 598, false), [448, 598])

  // center 触左边界或右边界后向另一侧补偿，超过总宽度时钳制至 [minBound, maxBound]
  assert.deepEqual(expandAxisRange(30, 70, 140, 'center', 2, 598, true), [2, 142])
  assert.deepEqual(expandAxisRange(530, 570, 140, 'center', 2, 598, false), [458, 598])
  assert.deepEqual(expandAxisRange(200, 260, 900, 'center', 2, 598, true), [2, 598])
  assert.deepEqual(expandAxisRange(200, 260, 900, 'right', 2, 598, true), [2, 598])
  assert.deepEqual(expandAxisRange(200, 260, 900, 'right', 2, 598, false), [2, 598])
})

test('relativeDelta (0/90/180/270) × align (left/center/right) 共 12 组未触边锚点不变量', async () => {
  await initializeMuPdf()

  const wideText = 'SingleLineAlignmentAnchorCheck_123456'

  for (const relativeDelta of ROTATIONS) {
    const isVertical = relativeDelta === 90 || relativeDelta === 270
    // 居中放置一个小文本框，确保 4 个方向扩框均不触碰页面边界
    const initialNormRect: PdfNormalizedRect = isVertical
      ? { x: 0.45, y: 0.45, width: 0.06, height: 0.08 }
      : { x: 0.45, y: 0.45, width: 0.08, height: 0.06 }

    for (const align of ALIGNS) {
      const label = `relativeDelta=${relativeDelta}, align=${align}`
      const pageRotate = getExpectedPageRotation(0, relativeDelta)
      const pdfBytes = buildSinglePagePdf({
        mediaBox: [0, 0, 800, 800],
        pageRotate,
      })
      const state = createState(pdfBytes, `unclamped-${relativeDelta}-${align}`)
      try {
        const beforeVisual = withPdfHandles((own) => {
          const page = own(state.document.loadPage(0))
          return denormalizeRect(page, initialNormRect)
        })

        const record = makeSingleLineRecord(initialNormRect, wideText, align, 0)
        withOperation(state, `expand ${label}`, () => {
          upsertTextAnnotation(state, record)
        })

        const { bounds, visualRect } = inspectSingleAnnotationVisualRect(state)

        // 确认未触边，属于自由扩展场景
        assert.ok(visualRect[0] > bounds[0] + 2.5, `${label}: 不应触碰左边界`)
        assert.ok(visualRect[2] < bounds[2] - 2.5, `${label}: 不应触碰右边界`)
        assert.ok(visualRect[1] > bounds[1] + 2.5, `${label}: 不应触碰上边界`)
        assert.ok(visualRect[3] < bounds[3] - 2.5, `${label}: 不应触碰下边界`)

        if (relativeDelta === 0 || relativeDelta === 180) {
          // 非主轴（垂直方向）保持不变
          assert.ok(Math.abs(visualRect[1] - beforeVisual[1]) <= EPSILON, `${label}: y0 不应变化`)
          assert.ok(Math.abs(visualRect[3] - beforeVisual[3]) <= EPSILON, `${label}: y1 不应变化`)

          const oldSpan = beforeVisual[2] - beforeVisual[0]
          const newSpan = visualRect[2] - visualRect[0]
          assert.ok(newSpan > oldSpan + 100, `${label}: 水平单行应显著扩宽 (${oldSpan} -> ${newSpan})`)

          const forward = relativeDelta === 0
          if (align === 'left') {
            if (forward) {
              assert.ok(Math.abs(visualRect[0] - beforeVisual[0]) <= EPSILON, `${label}: 0° 左对齐应固定 x0`)
              assert.ok(visualRect[2] > beforeVisual[2] + 100, `${label}: 0° 左对齐应向 +x 扩展`)
            } else {
              assert.ok(Math.abs(visualRect[2] - beforeVisual[2]) <= EPSILON, `${label}: 180° 左对齐应固定 x1`)
              assert.ok(visualRect[0] < beforeVisual[0] - 100, `${label}: 180° 左对齐应向 -x 扩展`)
            }
          } else if (align === 'right') {
            if (forward) {
              assert.ok(Math.abs(visualRect[2] - beforeVisual[2]) <= EPSILON, `${label}: 0° 右对齐应固定 x1`)
              assert.ok(visualRect[0] < beforeVisual[0] - 100, `${label}: 0° 右对齐应向 -x 扩展`)
            } else {
              assert.ok(Math.abs(visualRect[0] - beforeVisual[0]) <= EPSILON, `${label}: 180° 右对齐应固定 x0`)
              assert.ok(visualRect[2] > beforeVisual[2] + 100, `${label}: 180° 右对齐应向 +x 扩展`)
            }
          } else {
            const oldMid = (beforeVisual[0] + beforeVisual[2]) / 2
            const newMid = (visualRect[0] + visualRect[2]) / 2
            assert.ok(Math.abs(newMid - oldMid) <= EPSILON, `${label}: 居中对齐应固定水平中点 (${oldMid} vs ${newMid})`)
            assert.ok(visualRect[0] < beforeVisual[0] - 50, `${label}: 居中对齐左侧应扩展`)
            assert.ok(visualRect[2] > beforeVisual[2] + 50, `${label}: 居中对齐右侧应扩展`)
          }
        } else {
          // 非主轴（水平方向）保持不变
          assert.ok(Math.abs(visualRect[0] - beforeVisual[0]) <= EPSILON, `${label}: x0 不应变化`)
          assert.ok(Math.abs(visualRect[2] - beforeVisual[2]) <= EPSILON, `${label}: x1 不应变化`)

          const oldSpan = beforeVisual[3] - beforeVisual[1]
          const newSpan = visualRect[3] - visualRect[1]
          assert.ok(newSpan > oldSpan + 100, `${label}: 垂直单行应显著扩长 (${oldSpan} -> ${newSpan})`)

          const forward = relativeDelta === 90
          if (align === 'left') {
            if (forward) {
              assert.ok(Math.abs(visualRect[1] - beforeVisual[1]) <= EPSILON, `${label}: 90° 左对齐应固定 y0`)
              assert.ok(visualRect[3] > beforeVisual[3] + 100, `${label}: 90° 左对齐应向 +y 扩展`)
            } else {
              assert.ok(Math.abs(visualRect[3] - beforeVisual[3]) <= EPSILON, `${label}: 270° 左对齐应固定 y1`)
              assert.ok(visualRect[1] < beforeVisual[1] - 100, `${label}: 270° 左对齐应向 -y 扩展`)
            }
          } else if (align === 'right') {
            if (forward) {
              assert.ok(Math.abs(visualRect[3] - beforeVisual[3]) <= EPSILON, `${label}: 90° 右对齐应固定 y1`)
              assert.ok(visualRect[1] < beforeVisual[1] - 100, `${label}: 90° 右对齐应向 -y 扩展`)
            } else {
              assert.ok(Math.abs(visualRect[1] - beforeVisual[1]) <= EPSILON, `${label}: 270° 右对齐应固定 y0`)
              assert.ok(visualRect[3] > beforeVisual[3] + 100, `${label}: 270° 右对齐应向 +y 扩展`)
            }
          } else {
            const oldMid = (beforeVisual[1] + beforeVisual[3]) / 2
            const newMid = (visualRect[1] + visualRect[3]) / 2
            assert.ok(Math.abs(newMid - oldMid) <= EPSILON, `${label}: 居中对齐应固定垂直中点 (${oldMid} vs ${newMid})`)
            assert.ok(visualRect[1] < beforeVisual[1] - 50, `${label}: 居中对齐上侧应扩展`)
            assert.ok(visualRect[3] > beforeVisual[3] + 50, `${label}: 居中对齐下侧应扩展`)
          }
        }
      } finally {
        destroyState(state)
      }
    }
  }
})

test('relativeDelta (0/90/180/270) × align (left/center/right) 共 12 组触边边界钳制（含非零 CropBox）', async () => {
  await initializeMuPdf()

  const veryLongText = 'BoundaryClampingVerificationText_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789_EXTRA'

  for (const relativeDelta of ROTATIONS) {
    const isVertical = relativeDelta === 90 || relativeDelta === 270
    // 故意放置在靠近低端或高端边界的位置，触发单侧触边与总宽钳制
    const edgePositions: PdfNormalizedRect[] = isVertical
      ? [
          { x: 0.4, y: 0.04, width: 0.06, height: 0.08 },
          { x: 0.4, y: 0.88, width: 0.06, height: 0.08 },
        ]
      : [
          { x: 0.04, y: 0.4, width: 0.08, height: 0.06 },
          { x: 0.88, y: 0.4, width: 0.08, height: 0.06 },
        ]

    for (const align of ALIGNS) {
      for (const [posIdx, initialNormRect] of edgePositions.entries()) {
        const label = `clamp relativeDelta=${relativeDelta}, align=${align}, edge=${posIdx}`
        const pageRotate = getExpectedPageRotation(0, relativeDelta)
        const pdfBytes = buildSinglePagePdf({
          mediaBox: [0, 0, 700, 760],
          cropBox: [40, 60, 640, 660],
          pageRotate,
        })
        const state = createState(pdfBytes, `clamp-${relativeDelta}-${align}-${posIdx}`)
        try {
          const record = makeSingleLineRecord(initialNormRect, veryLongText, align, 0)
          withOperation(state, label, () => {
            upsertTextAnnotation(state, record)
          })

          const { bounds, visualRect, storedRect } = inspectSingleAnnotationVisualRect(state)

          assert.ok(storedRect.x >= 0 && storedRect.x <= 1, `${label}: storedRect.x 越界`)
          assert.ok(storedRect.y >= 0 && storedRect.y <= 1, `${label}: storedRect.y 越界`)
          assert.ok(storedRect.x + storedRect.width <= 1 + 1e-6, `${label}: storedRect 右越界`)
          assert.ok(storedRect.y + storedRect.height <= 1 + 1e-6, `${label}: storedRect 下越界`)

          if (relativeDelta === 0 || relativeDelta === 180) {
            assert.ok(visualRect[0] >= bounds[0] + 2 - EPSILON, `${label}: x0=${visualRect[0]} 低于左安全边界 ${bounds[0] + 2}`)
            assert.ok(visualRect[2] <= bounds[2] - 2 + EPSILON, `${label}: x1=${visualRect[2]} 超过右安全边界 ${bounds[2] - 2}`)
          } else {
            assert.ok(visualRect[1] >= bounds[1] + 2 - EPSILON, `${label}: y0=${visualRect[1]} 低于上安全边界 ${bounds[1] + 2}`)
            assert.ok(visualRect[3] <= bounds[3] - 2 + EPSILON, `${label}: y1=${visualRect[3]} 超过下安全边界 ${bounds[3] - 2}`)
          }
        } finally {
          destroyState(state)
        }
      }
    }
  }
})

test('4×4 (pageRot, appRot) × align 外观渲染无溢出验证 (outside === 0)', async () => {
  await initializeMuPdf()

  const text = 'ExpandedAlignedLine_4x4'

  for (const pageRot of ROTATIONS) {
    for (const appRot of ROTATIONS) {
      const relativeDelta = (((pageRot - appRot) % 360) + 360) % 360 as PdfRotation
      const isVertical = relativeDelta === 90 || relativeDelta === 270
      const initialNormRect: PdfNormalizedRect = isVertical
        ? { x: 0.44, y: 0.44, width: 0.06, height: 0.08 }
        : { x: 0.44, y: 0.44, width: 0.08, height: 0.06 }

      for (const align of ALIGNS) {
        const label = `4x4 pageRot=${pageRot}, appRot=${appRot}, delta=${relativeDelta}, align=${align}`
        const pdfBytes = buildSinglePagePdf({
          mediaBox: [0, 0, 612, 612],
          pageRotate: pageRot,
        })
        const state = createState(pdfBytes, `matrix-${pageRot}-${appRot}-${align}`)
        try {
          const record = makeSingleLineRecord(initialNormRect, text, align, appRot)
          withOperation(state, label, () => {
            upsertTextAnnotation(state, record)
          })

          const { bounds, visualRect } = inspectSingleAnnotationVisualRect(state)
          const { inside, outside } = countInkOutsideRect(state, visualRect, bounds)

          assert.ok(inside > 50, `${label}: 标注区域内应渲染可见像素，实际 inside=${inside}`)
          assert.equal(outside, 0, `${label}: 标注区域外不应有任何溢出像素，实际 outside=${outside}`)
        } finally {
          destroyState(state)
        }
      }
    }
  }
})

test('多行段落文本框 (!isBodySingleLine) 不触发单行扩宽且各旋转角行为不变', async () => {
  await initializeMuPdf()

  const paragraphText = 'Multi line paragraph text that must wrap instead of expanding width'

  for (const relativeDelta of ROTATIONS) {
    const isVertical = relativeDelta === 90 || relativeDelta === 270
    const initialNormRect: PdfNormalizedRect = isVertical
      ? { x: 0.35, y: 0.35, width: 0.16, height: 0.15 }
      : { x: 0.35, y: 0.35, width: 0.15, height: 0.16 }

    for (const align of ALIGNS) {
      const label = `paragraph relativeDelta=${relativeDelta}, align=${align}`
      const pageRotate = getExpectedPageRotation(0, relativeDelta)
      const pdfBytes = buildSinglePagePdf({
        mediaBox: [0, 0, 600, 600],
        pageRotate,
      })
      const state = createState(pdfBytes, `para-${relativeDelta}-${align}`)
      try {
        const beforeVisual = withPdfHandles((own) => {
          const page = own(state.document.loadPage(0))
          return denormalizeRect(page, initialNormRect)
        })

        const record = makeSingleLineRecord(initialNormRect, paragraphText, align, 0, {
          paragraph: true,
        })
        withOperation(state, label, () => {
          upsertTextAnnotation(state, record)
        })

        const { visualRect } = inspectSingleAnnotationVisualRect(state)
        if (relativeDelta === 0 || relativeDelta === 180) {
          assert.ok(Math.abs(visualRect[0] - beforeVisual[0]) <= EPSILON, `${label}: 多行段落不应扩宽 x0`)
          assert.ok(Math.abs(visualRect[2] - beforeVisual[2]) <= EPSILON, `${label}: 多行段落不应扩宽 x1`)
        } else {
          assert.ok(Math.abs(visualRect[1] - beforeVisual[1]) <= EPSILON, `${label}: 多行段落不应扩宽 y0`)
          assert.ok(Math.abs(visualRect[3] - beforeVisual[3]) <= EPSILON, `${label}: 多行段落不应扩宽 y1`)
        }
      } finally {
        destroyState(state)
      }
    }
  }
})
