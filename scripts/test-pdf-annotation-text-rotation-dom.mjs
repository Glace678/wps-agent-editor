import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.Node = dom.window.Node
  globalThis.Element = dom.window.Element
  globalThis.Event = dom.window.Event
  globalThis.FocusEvent = dom.window.FocusEvent
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  Object.defineProperty(globalThis, 'navigator', {
    value: dom.window.navigator,
    configurable: true,
  })
  return dom
}

function makeTextAnnotation(appearanceRotation) {
  return {
    id: 'annot-rot-1',
    type: 'text',
    pageIndex: 0,
    rect: { x: 0.1, y: 0.2, width: 0.1, height: 0.45 },
    text: 'Rotated Annotation Text',
    font: {
      fontId: 'builtin:Helvetica',
      familyName: 'Helvetica',
      faceIndex: 0,
      weight: 400,
      style: 'normal',
    },
    fontSize: 16,
    underline: false,
    color: '#112233',
    align: 'left',
    ...(appearanceRotation !== undefined ? { appearanceRotation } : {}),
  }
}

async function main() {
  const dom = installDom()
  try {
    const {
      PdfAnnotationText,
      buildRotatedTextViewportStyle,
      computeTextAnnotationRelativeRotation,
    } = await import('../src/lightweight-office/editors/PdfAnnotationText.tsx')

    // 1. Verify relative rotation helper across all cardinal angles
    assert.equal(computeTextAnnotationRelativeRotation(0, 0), 0)
    assert.equal(computeTextAnnotationRelativeRotation(90, 0), 90)
    assert.equal(computeTextAnnotationRelativeRotation(180, 0), 180)
    assert.equal(computeTextAnnotationRelativeRotation(270, 0), 270)
    assert.equal(computeTextAnnotationRelativeRotation(0, 90), 270)
    assert.equal(computeTextAnnotationRelativeRotation(180, 90), 90)
    assert.equal(computeTextAnnotationRelativeRotation(90, undefined), 0)

    // 2. Verify style helper for delta = 0, 90, 180, 270
    assert.equal(buildRotatedTextViewportStyle(0, 80, 240), undefined)
    assert.deepEqual(buildRotatedTextViewportStyle(90, 80, 240), {
      width: '240px',
      height: '80px',
      transform: 'translateX(80px) rotate(90deg)',
      transformOrigin: 'top left',
    })
    assert.deepEqual(buildRotatedTextViewportStyle(180, 240, 80), {
      width: '240px',
      height: '80px',
      transform: 'translate(240px, 80px) rotate(180deg)',
      transformOrigin: 'top left',
    })
    assert.deepEqual(buildRotatedTextViewportStyle(270, 80, 240), {
      width: '240px',
      height: '80px',
      transform: 'translateY(240px) rotate(270deg)',
      transformOrigin: 'top left',
    })

    // 3. Render PdfAnnotationText in JSDOM across delta = 0, 90, 180, 270
    const container = dom.window.document.getElementById('root')
    const root = createRoot(container)
    const noop = () => {}

    // delta = 0: zero DOM structure change (no rotated wrapper, overflow-hidden on viewport)
    await act(async () => {
      root.render(
        React.createElement(PdfAnnotationText, {
          annotation: makeTextAnnotation(90),
          fontScale: 1,
          editMode: true,
          pageRotation: 90,
          boxWidthPx: 240,
          boxHeightPx: 80,
          boxPaddingPx: 4,
          onInput: noop,
          onSave: noop,
          onFinish: () => false,
        }),
      )
    })
    let viewport = container.querySelector('[data-pdf-text-viewport]')
    assert.ok(viewport, 'delta=0: viewport should render')
    assert.equal(container.querySelector('[data-pdf-text-rotated-container]'), null, 'delta=0: must not add rotated wrapper')
    assert.ok(viewport.className.includes('overflow-hidden'), 'delta=0: viewport keeps overflow-hidden')
    assert.equal(viewport.style.padding, '4px', 'delta=0: padding stays on outer viewport')

    // delta = 90, 180, 270
    const rotationCases = [
      {
        pageRotation: 90,
        appearanceRotation: 0,
        expectedDelta: '90',
        boxWidthPx: 80,
        boxHeightPx: 240,
        expectedWidth: '240px',
        expectedHeight: '80px',
        expectedTransform: 'translateX(80px) rotate(90deg)',
      },
      {
        pageRotation: 180,
        appearanceRotation: 0,
        expectedDelta: '180',
        boxWidthPx: 240,
        boxHeightPx: 80,
        expectedWidth: '240px',
        expectedHeight: '80px',
        expectedTransform: 'translate(240px, 80px) rotate(180deg)',
      },
      {
        pageRotation: 0,
        appearanceRotation: 90,
        expectedDelta: '270',
        boxWidthPx: 80,
        boxHeightPx: 240,
        expectedWidth: '240px',
        expectedHeight: '80px',
        expectedTransform: 'translateY(240px) rotate(270deg)',
      },
    ]

    for (const tc of rotationCases) {
      await act(async () => {
        root.render(
          React.createElement(PdfAnnotationText, {
            annotation: makeTextAnnotation(tc.appearanceRotation),
            fontScale: 1,
            editMode: true,
            pageRotation: tc.pageRotation,
            boxWidthPx: tc.boxWidthPx,
            boxHeightPx: tc.boxHeightPx,
            boxPaddingPx: 4,
            onInput: noop,
            onSave: noop,
            onFinish: () => false,
          }),
        )
      })
      viewport = container.querySelector('[data-pdf-text-viewport]')
      const rotated = container.querySelector('[data-pdf-text-rotated-container]')
      assert.ok(viewport, `delta=${tc.expectedDelta}: viewport should render`)
      assert.equal(viewport.getAttribute('data-relative-rotation'), tc.expectedDelta)
      assert.ok(viewport.className.includes('overflow-hidden'), `delta=${tc.expectedDelta}: default overflow-hidden`)
      assert.ok(rotated, `delta=${tc.expectedDelta}: rotated container should render`)
      assert.equal(rotated.style.width, tc.expectedWidth)
      assert.equal(rotated.style.height, tc.expectedHeight)
      assert.equal(rotated.style.transform, tc.expectedTransform)
      assert.equal(rotated.style.transformOrigin, 'top left')
      assert.equal(rotated.style.padding, '4px')
    }

    // 4. Verify editing mode on delta !== 0 switches viewport to overflow-visible so selection/input is not clipped
    const textEl = container.querySelector('.pdf-annot-text')
    assert.ok(textEl, 'expected .pdf-annot-text element')
    textEl.contentEditable = 'true'
    // JSDOM does not implement isContentEditable automatically from contentEditable string
    Object.defineProperty(textEl, 'isContentEditable', { value: true, configurable: true })
    await act(async () => {
      textEl.dispatchEvent(new dom.window.FocusEvent('focusin', { bubbles: true }))
    })
    viewport = container.querySelector('[data-pdf-text-viewport]')
    assert.ok(
      viewport.className.includes('overflow-visible') && !viewport.className.includes('overflow-hidden'),
      'delta !== 0: focusing contentEditable text must switch viewport to overflow-visible',
    )

    await act(async () => {
      textEl.dispatchEvent(new dom.window.FocusEvent('focusout', { bubbles: true }))
    })
    viewport = container.querySelector('[data-pdf-text-viewport]')
    assert.ok(
      viewport.className.includes('overflow-hidden'),
      'delta !== 0: blurring contentEditable text must restore overflow-hidden',
    )

    await act(async () => {
      root.unmount()
    })

    // 5. Verify PdfViewer.tsx clears previewUrlsRef in invalidatePagesAfterStructureChange
    // and passes pageRotation + boxWidthPx + boxHeightPx to PdfAnnotationText.
    const viewerSource = fs.readFileSync(
      path.join(repoRoot, 'src', 'lightweight-office', 'editors', 'PdfViewer.tsx'),
      'utf8',
    )
    const invalidateMatch = /const invalidatePagesAfterStructureChange = useCallback\(([\s\S]*?)\n  \}, \[([^\]]*)\]\)/.exec(viewerSource)
    assert.ok(invalidateMatch, 'expected invalidatePagesAfterStructureChange in PdfViewer.tsx')
    assert.match(
      invalidateMatch[1],
      /\bclearPreviewUrls\(\)/,
      'invalidatePagesAfterStructureChange must call clearPreviewUrls() to invalidate square image previews on rotation',
    )
    assert.match(
      invalidateMatch[1],
      /\bsetPreviewRevision\(/,
      'invalidatePagesAfterStructureChange must bump previewRevision to refetch rotated stamp previews',
    )
    assert.match(
      invalidateMatch[2],
      /\bclearPreviewUrls\b/,
      'invalidatePagesAfterStructureChange dependency array must include clearPreviewUrls',
    )

    const clearPreviewMatch = /const clearPreviewUrls = useCallback\(([\s\S]*?)\n  \}, \[\]\)/.exec(viewerSource)
    assert.ok(clearPreviewMatch, 'expected clearPreviewUrls in PdfViewer.tsx')
    assert.match(clearPreviewMatch[1], /previewUrlsRef\.current\.clear\(\)/, 'clearPreviewUrls must clear previewUrlsRef')
    assert.match(clearPreviewMatch[1], /previewRectDimsRef\.current\.clear\(\)/, 'clearPreviewUrls must clear previewRectDimsRef')

    assert.match(
      viewerSource,
      /<PdfAnnotationText[\s\S]*?pageRotation=\{page\.rotation \?\? 0\}[\s\S]*?boxWidthPx=\{annotation\.rect\.width \* canonicalWidth\}[\s\S]*?boxHeightPx=\{annotation\.rect\.height \* canonicalHeight\}/,
      'PdfViewer must pass pageRotation, boxWidthPx, and boxHeightPx to PdfAnnotationText',
    )

    console.log('test-pdf-annotation-text-rotation-dom: all DOM rotation and preview cache invalidation checks passed')
  } finally {
    dom.window.close()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
