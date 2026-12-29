import assert from 'node:assert/strict'
import type { PdfTextLine } from '../src/lightweight-office/pdf/mupdf-protocol'
import { inferBlockAlign, textParagraphs } from '../src/lightweight-office/pdf/pdf-text-paragraphs'

const PAGE_WIDTH = 595
const PAGE_HEIGHT = 842
const LINE_STEP = 16 / PAGE_HEIGHT
const LINE_HEIGHT = 14 / PAGE_HEIGHT

function makeLine(
  index: number,
  text: string,
  x: number,
  width: number,
  overrides: Partial<PdfTextLine> = {},
): PdfTextLine {
  return {
    text,
    x,
    y: 0.1 + index * LINE_STEP,
    width,
    height: LINE_HEIGHT,
    fontFamily: 'Helvetica',
    fontSize: 12,
    baseline: 10,
    fontBold: false,
    fontItalic: false,
    color: '#000000',
    ...overrides,
  }
}

// 1. 3-line first-line-indented justified paragraph with a shorter final line.
const indentedJustified3: PdfTextLine[] = [
  makeLine(0, 'First line is indented and justified to the right edge.', 0.14, 0.76),
  makeLine(1, 'Second line starts at the left margin and reaches the right.', 0.10, 0.80),
  makeLine(2, 'Short final line.', 0.10, 0.40),
]
assert.equal(inferBlockAlign(indentedJustified3, PAGE_WIDTH), 'left')
const paras3 = textParagraphs(indentedJustified3, PAGE_WIDTH, PAGE_HEIGHT)
assert.equal(paras3.length, 1, '3-line indented justified paragraph must stay one group')
assert.equal(paras3[0]!.align, 'left')
assert.ok(
  Math.abs((paras3[0]!.firstLineIndent ?? 0) - (0.14 - 0.10) * PAGE_WIDTH) < 1e-6,
  `expected positive firstLineIndent ~23.8pt, got ${paras3[0]!.firstLineIndent}`,
)

// 2. 4-line first-line-indented justified paragraph with a shorter final line.
const indentedJustified4: PdfTextLine[] = [
  makeLine(0, 'First line is indented and justified to the right margin.', 0.14, 0.76),
  makeLine(1, 'Second line starts at the left margin and fills the width.', 0.10, 0.80),
  makeLine(2, 'Third line also starts at the left margin and fills width.', 0.10, 0.80),
  makeLine(3, 'Ending line.', 0.10, 0.30),
]
assert.equal(inferBlockAlign(indentedJustified4, PAGE_WIDTH), 'left')
const paras4 = textParagraphs(indentedJustified4, PAGE_WIDTH, PAGE_HEIGHT)
assert.equal(paras4.length, 1, '4-line indented justified paragraph must stay one group')
assert.equal(paras4[0]!.align, 'left')
assert.ok(
  Math.abs((paras4[0]!.firstLineIndent ?? 0) - (0.14 - 0.10) * PAGE_WIDTH) < 1e-6,
  `expected positive firstLineIndent ~23.8pt, got ${paras4[0]!.firstLineIndent}`,
)

// 3. Truly right-aligned multi-line paragraphs (varying left edges, shared right edge).
const rightAligned3: PdfTextLine[] = [
  makeLine(0, 'Invoice #1042', 0.55, 0.35),
  makeLine(1, 'Subtotal: $1,234.56', 0.40, 0.50),
  makeLine(2, 'Total: $1,300.00', 0.48, 0.42),
]
assert.equal(inferBlockAlign(rightAligned3, PAGE_WIDTH), 'right')
const rightParas = textParagraphs(rightAligned3, PAGE_WIDTH, PAGE_HEIGHT)
assert.equal(rightParas.length, 1)
assert.equal(rightParas[0]!.align, 'right')
assert.equal(rightParas[0]!.firstLineIndent, 0)

// 4. 2-line right-aligned block (lines.length < 3) must remain 'right'.
const rightAligned2: PdfTextLine[] = [
  makeLine(0, '2026-12-25', 0.65, 0.25),
  makeLine(1, 'Authorized Signature', 0.50, 0.40),
]
assert.equal(inferBlockAlign(rightAligned2, PAGE_WIDTH), 'right')
const rightAligned2Paras = textParagraphs(rightAligned2, PAGE_WIDTH, PAGE_HEIGHT)
assert.equal(rightAligned2Paras.length, 1)
assert.equal(rightAligned2Paras[0]!.align, 'right')
assert.equal(rightAligned2Paras[0]!.firstLineIndent, 0)

// 4b. 2-line right-aligned prose block with large offset (> 3 * fontSize) must remain 'right'.
const rightAlignedProse2: PdfTextLine[] = [
  makeLine(0, 'Beijing Office', 0.65, 0.25),
  makeLine(1, 'Authorized Representative', 0.50, 0.40),
]
assert.equal(inferBlockAlign(rightAlignedProse2, PAGE_WIDTH), 'right')
const rightAlignedProse2Paras = textParagraphs(rightAlignedProse2, PAGE_WIDTH, PAGE_HEIGHT)
assert.equal(rightAlignedProse2Paras.length, 1)
assert.equal(rightAlignedProse2Paras[0]!.align, 'right')
assert.equal(rightAlignedProse2Paras[0]!.firstLineIndent, 0)

// 4c. 2-line first-line-indented (24pt) right-edge-aligned Chinese & English body paragraphs.
const indent24 = 24 / PAGE_WIDTH
const indentedTwoLineZh: PdfTextLine[] = [
  makeLine(0, '根据双方友好协商，本合同自签署之日起正式生效执行。', 0.10 + indent24, 0.80 - indent24),
  makeLine(1, '任何一方如需变更合同条款，须提前十五个工作日书面通知对方。', 0.10, 0.80),
]
assert.equal(inferBlockAlign(indentedTwoLineZh, PAGE_WIDTH), 'left')
const paras2Zh = textParagraphs(indentedTwoLineZh, PAGE_WIDTH, PAGE_HEIGHT)
assert.equal(paras2Zh.length, 1, '2-line indented Chinese paragraph must stay one group')
assert.equal(paras2Zh[0]!.align, 'left')
assert.ok(
  Math.abs((paras2Zh[0]!.firstLineIndent ?? 0) - 24) < 1e-6,
  `expected firstLineIndent ~24pt for Chinese 2-line paragraph, got ${paras2Zh[0]!.firstLineIndent}`,
)

const indentedTwoLineEn: PdfTextLine[] = [
  makeLine(0, 'This agreement shall take effect upon execution by both parties.', 0.10 + indent24, 0.80 - indent24),
  makeLine(1, 'Any amendment must be confirmed in writing with prior notice to all sides.', 0.10, 0.80),
]
assert.equal(inferBlockAlign(indentedTwoLineEn, PAGE_WIDTH), 'left')
const paras2En = textParagraphs(indentedTwoLineEn, PAGE_WIDTH, PAGE_HEIGHT)
assert.equal(paras2En.length, 1, '2-line indented English paragraph must stay one group')
assert.equal(paras2En[0]!.align, 'left')
assert.ok(
  Math.abs((paras2En[0]!.firstLineIndent ?? 0) - 24) < 1e-6,
  `expected firstLineIndent ~24pt for English 2-line paragraph, got ${paras2En[0]!.firstLineIndent}`,
)

// 5. Centered multi-line paragraphs (shared midpoints).
const centered3: PdfTextLine[] = [
  makeLine(0, 'Annual Report', 0.30, 0.40),
  makeLine(1, 'Financial Summary and Key Metrics', 0.15, 0.70),
  makeLine(2, 'Fiscal Year 2026', 0.25, 0.50),
]
assert.equal(inferBlockAlign(centered3, PAGE_WIDTH), 'center')
const centeredParas = textParagraphs(centered3, PAGE_WIDTH, PAGE_HEIGHT)
assert.equal(centeredParas.length, 1)
assert.equal(centeredParas[0]!.align, 'center')

// Centered block where body lines happen to share the same left edge and line 0 is narrower.
const centeredEqualBody: PdfTextLine[] = [
  makeLine(0, 'Title', 0.35, 0.30),
  makeLine(1, 'Equal width centered body line one', 0.20, 0.60),
  makeLine(2, 'Equal width centered body line two', 0.20, 0.60),
]
assert.equal(inferBlockAlign(centeredEqualBody, PAGE_WIDTH), 'center')

// 6. Standard left-aligned multi-line paragraph (shared left edge).
const leftAligned3: PdfTextLine[] = [
  makeLine(0, 'Standard left-aligned first line.', 0.10, 0.62),
  makeLine(1, 'Standard left-aligned second line with more words.', 0.10, 0.74),
  makeLine(2, 'Short ending.', 0.10, 0.28),
]
assert.equal(inferBlockAlign(leftAligned3, PAGE_WIDTH), 'left')
const leftParas = textParagraphs(leftAligned3, PAGE_WIDTH, PAGE_HEIGHT)
assert.equal(leftParas.length, 1)
assert.equal(leftParas[0]!.align, 'left')
assert.equal(leftParas[0]!.firstLineIndent, 0)

// 7. Single-line numeric vs text alignment, missing fontSize fallback, and pageWidth <= 0 guard.
assert.equal(inferBlockAlign([makeLine(0, '1,234.50', 0.70, 0.20)], PAGE_WIDTH), 'right')
assert.equal(inferBlockAlign([makeLine(0, 'Summary', 0.10, 0.20)], PAGE_WIDTH), 'left')
assert.equal(
  inferBlockAlign(
    indentedJustified3.map((line) => ({ ...line, fontSize: undefined })),
    PAGE_WIDTH,
  ),
  'left',
)
assert.equal(inferBlockAlign(indentedJustified3, 0), 'left')

console.log('pdf-text-paragraphs alignment regression tests: ok')
