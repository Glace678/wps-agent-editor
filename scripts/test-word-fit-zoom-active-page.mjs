import assert from 'node:assert/strict'
import {
  calculateFitPercent,
  selectFitTargetPage,
} from '../src/lightweight-office/components/WordViewStatusBar'

function makeRect(left, top, width, height) {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON() {
      return this
    },
  }
}

function makePage({ pageIndex, left = 0, top, width, height, offsetWidth = width, offsetHeight = height, lines = [] }) {
  const rect = makeRect(left, top, width, height)
  return {
    dataset: { pageIndex: String(pageIndex) },
    offsetWidth,
    offsetHeight,
    getBoundingClientRect: () => rect,
    querySelectorAll: (selector) => {
      if (selector.includes('.superdoc-line')) {
        return lines.map((lineRect) => ({
          getBoundingClientRect: () => lineRect,
        }))
      }
      return []
    },
  }
}

function makeEditorRoot({ containedViewport = null, subDocumentViewport = null, pages = [] }) {
  return {
    querySelector(selector) {
      if (selector === '.super-editor-container.contained') return containedViewport
      if (selector === '.superdoc__sub-document') return subDocumentViewport
      return null
    },
    querySelectorAll(selector) {
      if (selector === '.superdoc-page') return pages
      return []
    },
  }
}

function makeViewport(width, height, top = 0, left = 0) {
  const rect = makeRect(left, top, width, height)
  return {
    clientWidth: width,
    clientHeight: height,
    getBoundingClientRect: () => rect,
  }
}

// 1. Viewport-center selection: scrolled to landscape page 2 picks page 2 and computes 73% instead of 104%.
{
  const viewport = makeViewport(858, 700, 0)
  const page1 = makePage({
    pageIndex: 0,
    top: -1120,
    width: 794,
    height: 1123,
    lines: [makeRect(96, -1020, 602, 20)],
  })
  const page2 = makePage({
    pageIndex: 1,
    top: 27,
    width: 1123,
    height: 794,
    lines: [makeRect(96, 120, 931, 20)],
  })
  const root = makeEditorRoot({ containedViewport: viewport, pages: [page1, page2] })

  const selected = selectFitTargetPage(root)
  assert.ok(selected === page2, 'should select landscape page 2 intersecting viewport center')
  assert.equal(selected?.dataset.pageIndex, '1')
  assert.equal(
    calculateFitPercent(root, 'page-width', 1),
    73,
    'fit page-width on 1123px landscape page in 858px viewport should be 73%',
  )
  assert.equal(
    calculateFitPercent(root, 'text-width', 1),
    88,
    'fit text-width should measure text lines inside active landscape page 2',
  )
  assert.equal(
    calculateFitPercent(root, 'whole-page', 1),
    73,
    'fit whole-page on 1123x794 page in 858x700 viewport should be min(822/1123, 672/794) = 73%',
  )
}

// 2. Viewport-center on portrait page 1 still measures page 1 (and falls back to .superdoc__sub-document).
{
  const subDoc = makeViewport(858, 700, 0)
  const page1 = makePage({ pageIndex: 0, top: 20, width: 794, height: 1123 })
  const page2 = makePage({ pageIndex: 1, top: 1167, width: 1123, height: 794 })
  const root = makeEditorRoot({ subDocumentViewport: subDoc, pages: [page1, page2] })

  const selected = selectFitTargetPage(root)
  assert.ok(selected === page1, 'should select portrait page 1 when centered in viewport')
  assert.equal(
    calculateFitPercent(root, 'page-width', 1),
    104,
    'fit page-width on 794px portrait page in 858px viewport should be 104%',
  )
  assert.equal(
    calculateFitPercent(root, 'whole-page', 1),
    60,
    'fit whole-page on 794x1123 portrait page in 858x700 viewport should be 60%',
  )
}

// 3. Gap overlap fallback: viewport center lands in gap between pages -> picks page with larger visible vertical overlap.
{
  const viewport = makeViewport(858, 700, 0) // centerY = 350
  const page1 = makePage({ pageIndex: 0, top: -790, width: 794, height: 1123 }) // bottom = 333 -> overlap 333
  const page2 = makePage({ pageIndex: 1, top: 357, width: 1123, height: 794 }) // bottom = 1151 -> overlap 343
  const root = makeEditorRoot({ containedViewport: viewport, pages: [page1, page2] })

  const selected = selectFitTargetPage(root)
  assert.ok(selected === page2, 'gap fallback should pick page 2 with larger vertical overlap (343 > 333)')
  assert.equal(selected?.dataset.pageIndex, '1')
}

// 4. Book-spread tie breaking: two pages share the same vertical band -> picks wider page to prevent overflow.
{
  const viewport = makeViewport(1200, 700, 0) // centerY = 350
  const leftPortrait = makePage({ pageIndex: 0, left: 20, top: 60, width: 397, height: 562 })
  const rightLandscape = makePage({ pageIndex: 1, left: 441, top: 60, width: 562, height: 397 })
  const root = makeEditorRoot({ containedViewport: viewport, pages: [leftPortrait, rightLandscape] })

  const selectedCenter = selectFitTargetPage(root)
  assert.ok(selectedCenter === rightLandscape, 'book-spread center tie must pick the wider landscape page')

  // Also verify tie-breaking in overlap fallback when viewport center falls above both pages in a gap.
  const gapViewport = makeViewport(1200, 300, 0) // centerY = 150 (in gap above top=180)
  const spreadLeft = makePage({ pageIndex: 0, left: 20, top: 180, width: 397, height: 400 })
  const spreadRight = makePage({ pageIndex: 1, left: 441, top: 180, width: 562, height: 400 })
  const gapRoot = makeEditorRoot({ containedViewport: gapViewport, pages: [spreadLeft, spreadRight] })

  const selectedGap = selectFitTargetPage(gapRoot)
  assert.ok(selectedGap === spreadRight, 'book-spread overlap tie must pick the wider landscape page')
}

// 5. Empty-viewport fallback: all pages scrolled outside viewport -> falls back to first valid page.
{
  const viewport = makeViewport(858, 700, 0)
  const zeroPage = makePage({ pageIndex: 0, top: 0, width: 0, height: 0 })
  const offscreenPage1 = makePage({ pageIndex: 1, top: 2000, width: 794, height: 1123 })
  const offscreenPage2 = makePage({ pageIndex: 2, top: 3200, width: 1123, height: 794 })
  const root = makeEditorRoot({ containedViewport: viewport, pages: [zeroPage, offscreenPage1, offscreenPage2] })

  const selected = selectFitTargetPage(root)
  assert.ok(selected === offscreenPage1, 'empty viewport should skip zero-sized pages and fall back to first valid page')
}

// 6. Invalid viewport or no valid pages returns null.
{
  const validPage = makePage({ pageIndex: 0, top: 10, width: 794, height: 1123 })
  const noViewportRoot = makeEditorRoot({ pages: [validPage] })
  assert.equal(selectFitTargetPage(noViewportRoot), null, 'missing viewport must return null')
  assert.equal(calculateFitPercent(noViewportRoot, 'page-width', 1), null)

  const zeroViewportRoot = makeEditorRoot({
    containedViewport: makeViewport(0, 0, 0),
    pages: [validPage],
  })
  assert.equal(selectFitTargetPage(zeroViewportRoot), null, 'zero-sized viewport must return null')

  const zeroPagesRoot = makeEditorRoot({
    containedViewport: makeViewport(858, 700, 0),
    pages: [
      makePage({ pageIndex: 0, top: 0, width: 0, height: 1123 }),
      makePage({ pageIndex: 1, top: 0, width: 794, height: 0 }),
    ],
  })
  assert.equal(selectFitTargetPage(zeroPagesRoot), null, 'all zero-sized pages must return null')
  assert.equal(calculateFitPercent(zeroPagesRoot, 'whole-page', 1), null)
}

console.log('PASS WordViewStatusBar fit zoom active visible page unit tests')
