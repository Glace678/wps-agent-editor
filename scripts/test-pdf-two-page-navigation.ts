import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

type PdfPageLayout = 'single' | 'two'

interface PdfPageBand {
  index: number
  top: number
  bottom: number
}

interface PageVisibilityResult {
  visible: number[]
  nearest: number
  visiblePages: number[]
  renderTargets: number[]
}

interface PdfViewLayoutModule {
  stepPdfPage: (currentPage: number, direction: -1 | 1, layout: PdfPageLayout) => number
}

interface PdfPageVisibilityModule {
  computeVisiblePageRange: (
    bands: readonly PdfPageBand[],
    viewTop: number,
    viewBottom: number,
    fallbackNearest: number,
    pageCount: number,
  ) => PageVisibilityResult
}

const layoutModulePath = '../src/lightweight-office/editors/pdf-view-layout'
const visibilityModulePath = '../src/lightweight-office/editors/use-pdf-page-visibility'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function main() {
const { stepPdfPage } = (await import(layoutModulePath)) as PdfViewLayoutModule
const { computeVisiblePageRange } = (await import(visibilityModulePath)) as PdfPageVisibilityModule

function clampPage(value: number, totalPages: number): number {
  return Math.min(Math.max(Math.round(value) || 1, 1), totalPages)
}

function buildTwoPageBands(pageCount: number, pageHeight = 1000, gap = 16, padding = 16): PdfPageBand[] {
  const bands: PdfPageBand[] = []
  let cursor = padding
  for (let index = 0; index < pageCount; index += 2) {
    bands.push({ index, top: cursor, bottom: cursor + pageHeight })
    if (index + 1 < pageCount) {
      bands.push({ index: index + 1, top: cursor, bottom: cursor + pageHeight })
    }
    cursor += pageHeight + gap
  }
  return bands
}

// 1. Single-page layout stepping stays ±1
assert.equal(stepPdfPage(1, 1, 'single'), 2)
assert.equal(stepPdfPage(2, 1, 'single'), 3)
assert.equal(stepPdfPage(3, -1, 'single'), 2)
assert.equal(stepPdfPage(2, -1, 'single'), 1)

// 2. Two-page layout stepping aligns to the odd spread start page
assert.equal(stepPdfPage(1, 1, 'two'), 3, 'odd page 1 -> Next jumps to spread 3')
assert.equal(stepPdfPage(2, 1, 'two'), 3, 'even page 2 -> Next aligns to spread 3')
assert.equal(stepPdfPage(3, 1, 'two'), 5, 'odd page 3 -> Next jumps to spread 5')
assert.equal(stepPdfPage(4, 1, 'two'), 5, 'even page 4 -> Next aligns to spread 5')
assert.equal(stepPdfPage(3, -1, 'two'), 1, 'odd page 3 -> Prev jumps to spread 1')
assert.equal(stepPdfPage(4, -1, 'two'), 1, 'even page 4 -> Prev aligns to spread 1')
assert.equal(stepPdfPage(5, -1, 'two'), 3, 'odd page 5 -> Prev jumps to spread 3')
assert.equal(stepPdfPage(6, -1, 'two'), 3, 'even page 6 -> Prev aligns to spread 3')

// 3. Clamping on odd and even total page counts
// Odd total (5 pages): solo page 5 on last spread
assert.equal(clampPage(stepPdfPage(3, 1, 'two'), 5), 5)
assert.equal(clampPage(stepPdfPage(4, 1, 'two'), 5), 5)
assert.equal(clampPage(stepPdfPage(5, 1, 'two'), 5), 5)
assert.equal(clampPage(stepPdfPage(5, -1, 'two'), 5), 3)
assert.equal(clampPage(stepPdfPage(2, -1, 'two'), 5), 1)
assert.equal(clampPage(stepPdfPage(1, -1, 'two'), 5), 1)

// Even total (6 pages): page 5 -> Next clamps to 6; page 6 -> Prev jumps to 3
assert.equal(clampPage(stepPdfPage(5, 1, 'two'), 6), 6)
assert.equal(clampPage(stepPdfPage(6, -1, 'two'), 6), 3)
// Even total (2 pages): page 1 -> Next clamps to 2; page 2 -> Prev clamps to 1
assert.equal(clampPage(stepPdfPage(1, 1, 'two'), 2), 2)
assert.equal(clampPage(stepPdfPage(2, -1, 'two'), 2), 1)

// 4. Equal-distance tie-breaking in computeVisiblePageRange
{
  const bands6 = buildTwoPageBands(6)
  const viewportHeight = 800

  // Row 0 (pages 1 & 2, indices 0 & 1) at scrollTop = 0
  const keepOdd = computeVisiblePageRange(bands6, 0, viewportHeight, 0, 6)
  assert.equal(keepOdd.nearest, 0, 'odd fallbackNearest=0 stays on page 1')

  const keepEven = computeVisiblePageRange(bands6, 0, viewportHeight, 1, 6)
  assert.equal(keepEven.nearest, 1, 'even fallbackNearest=1 stays on page 2 on equal-distance tie')

  // Row 2 (pages 5 & 6, indices 4 & 5) after clamping Next from page 5 to page 6
  const row2ScrollTop = bands6[5].top - 16
  const keepLastEven = computeVisiblePageRange(bands6, row2ScrollTop, row2ScrollTop + viewportHeight, 5, 6)
  assert.equal(keepLastEven.nearest, 5, 'even fallbackNearest=5 stays on page 6 instead of snapping to page 5')

  // Free scrolling from row 0 (fallbackNearest=0 or 1) into row 1 (indices 2 & 3) still picks left/odd page 3
  const row1ScrollTop = bands6[2].top - 16
  const freeScrollFromOdd = computeVisiblePageRange(bands6, row1ScrollTop, row1ScrollTop + viewportHeight, 0, 6)
  assert.equal(freeScrollFromOdd.nearest, 2, 'free scroll to new spread picks odd left page 3')

  const freeScrollFromEven = computeVisiblePageRange(bands6, row1ScrollTop, row1ScrollTop + viewportHeight, 1, 6)
  assert.equal(freeScrollFromEven.nearest, 2, 'free scroll from even page to new spread picks odd left page 3')

  // Sub-pixel jitter within 1e-3 still preserves fallbackNearest even page
  const jitteredBands: PdfPageBand[] = [
    { index: 0, top: 16, bottom: 1016 },
    { index: 1, top: 16.0004, bottom: 1016.0004 },
  ]
  const keepEvenJitter = computeVisiblePageRange(jitteredBands, 0, viewportHeight, 1, 2)
  assert.equal(keepEvenJitter.nearest, 1, 'sub-pixel jitter (< 1e-3) preserves even fallbackNearest')
}

// 5. Source wiring guards
{
  const viewerSrc = fs.readFileSync(
    path.join(root, 'src', 'lightweight-office', 'editors', 'PdfViewer.tsx'),
    'utf8',
  )
  assert.match(
    viewerSrc,
    /onPrevPage=\{\(\) => goToPage\(stepPdfPage\(currentPageRef\.current,\s*-1,\s*layout\)\)\}/,
    'PdfViewer onPrevPage must step via stepPdfPage(..., -1, layout)',
  )
  assert.match(
    viewerSrc,
    /onNextPage=\{\(\) => goToPage\(stepPdfPage\(currentPageRef\.current,\s*1,\s*layout\)\)\}/,
    'PdfViewer onNextPage must step via stepPdfPage(..., 1, layout)',
  )

  const viewportSrc = fs.readFileSync(
    path.join(root, 'src', 'lightweight-office', 'editors', 'use-pdf-viewport.ts'),
    'utf8',
  )
  const setRefIdx = viewportSrc.indexOf('currentPageRef.current = pageNumber')
  const scrollToIdx = viewportSrc.indexOf('el.scrollTo(')
  assert.ok(setRefIdx !== -1 && scrollToIdx !== -1, 'goToPage must set currentPageRef.current and call el.scrollTo')
  assert.ok(
    setRefIdx < scrollToIdx,
    'goToPage must update currentPageRef.current before calling el.scrollTo',
  )
}

console.log('pdf two-page navigation tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
