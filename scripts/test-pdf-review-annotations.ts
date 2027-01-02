import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  initializeMuPdf,
  mupdf,
  type OpenDocumentState,
} from '../src/lightweight-office/pdf/mupdf-engine'
import {
  listAnnotations,
  mutationResult,
  openResult,
} from '../src/lightweight-office/pdf/mupdf-annotations'
import { renderPage, saveDocument, searchDocumentText } from '../src/lightweight-office/pdf/mupdf-content'
import {
  createMarkupAnnotation,
  deleteAnnotation,
  updateReviewAnnotation,
  upsertTextAnnotation,
  withOperation,
} from '../src/lightweight-office/pdf/mupdf-edits'
import {
  isPdfMutationResult,
  type PdfExternalAnnotationRecord,
  type PdfMarkupAnnotationRecord,
  type PdfNoteAnnotationRecord,
  type PdfTextAnnotationRecord,
} from '../src/lightweight-office/pdf/mupdf-protocol'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'
import { destroyObject, withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'
import type { PdfAnnotationSidebarHandle } from '../src/lightweight-office/editors/PdfAnnotationSidebar'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function createSamplePdfWithThirdPartyAnnotations(): Uint8Array {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    const pageObj = own(
      doc.addPage(
        [0, 0, 400, 500],
        0,
        { Font: { F1: font } },
        'BT /F1 12 Tf 40 440 Td (Review this PDF sentence carefully.) Tj ET',
      ),
    )
    doc.insertPage(-1, pageObj)

    const page = own(doc.loadPage(0))

    // 1. Third-party Highlight
    const hl = own(page.createAnnotation('Highlight'))
    hl.setQuadPoints([[40, 48, 220, 48, 40, 64, 220, 64]])
    hl.setColor([1, 0.9, 0.2])
    hl.setOpacity(0.45)
    hl.setContents('External highlight comment')
    hl.setAuthor('Alice')
    hl.update()

    // 2. Third-party Underline
    const ul = own(page.createAnnotation('Underline'))
    ul.setQuadPoints([[40, 80, 180, 80, 40, 96, 180, 96]])
    ul.setColor([0.1, 0.5, 0.9])
    ul.setContents('External underline')
    ul.update()

    // 3. Third-party StrikeOut
    const so = own(page.createAnnotation('StrikeOut'))
    so.setQuadPoints([[40, 110, 160, 110, 40, 126, 160, 126]])
    so.setColor([0.9, 0.2, 0.2])
    so.setContents('External strikeout')
    so.update()

    // 4. Third-party Sticky Note (Text)
    const note = own(page.createAnnotation('Text'))
    note.setRect([300, 50, 324, 74])
    note.setColor([1, 0.85, 0.3])
    note.setContents('External sticky note')
    note.setAuthor('Bob')
    note.update()

    // 5. Third-party FreeText (without WAE metadata)
    const ft = own(page.createAnnotation('FreeText'))
    ft.setRect([40, 160, 220, 200])
    ft.setColor([0.2, 0.2, 0.8])
    ft.setContents('External FreeText callout')
    ft.update()

    // 6. Unsupported third-party Ink (must remain rasterized on page bitmap, not in interactive list)
    const ink = own(page.createAnnotation('Ink'))
    ink.setColor([0.9, 0.1, 0.1])
    ink.setBorderWidth(6)
    ink.setInkList([[[50, 260], [180, 260], [180, 300]]])
    ink.update()

    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array())
  })
}

function createState(pdfBytes: Uint8Array, id: string): OpenDocumentState {
  return {
    documentId: id,
    document: new mupdf.PDFDocument(pdfBytes),
    encrypted: false,
    authenticated: true,
    journalEnabled: false,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
    annotationsByPage: new Map(),
    annotationPageById: new Map(),
  }
}

function destroyState(state: OpenDocumentState): void {
  state.fonts.clear()
  state.fontDescriptors.clear()
  state.annotationsByPage?.clear()
  state.annotationPageById?.clear()
  destroyObject(state.document)
}

function countNonWhitePixels(rgba: ArrayBuffer): number {
  const bytes = new Uint8Array(rgba)
  let count = 0
  for (let i = 0; i < bytes.length; i += 4) {
    if (bytes[i]! < 245 || bytes[i + 1]! < 245 || bytes[i + 2]! < 245) {
      count += 1
    }
  }
  return count
}

function countReddishPixelsInBand(
  rgba: ArrayBuffer,
  width: number,
  height: number,
  yStartFrac: number,
  yEndFrac: number,
): number {
  const bytes = new Uint8Array(rgba)
  const y0 = Math.floor(height * yStartFrac)
  const y1 = Math.min(height, Math.ceil(height * yEndFrac))
  let count = 0
  for (let y = y0; y < y1; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4
      const r = bytes[idx]!
      const g = bytes[idx + 1]!
      const b = bytes[idx + 2]!
      if (r > 160 && g < 110 && b < 110) count += 1
    }
  }
  return count
}

async function main(): Promise<void> {
  await initializeMuPdf()

  // 1. Third-party discovery & non-double-rendering
  const sampleBytes = createSamplePdfWithThirdPartyAnnotations()
  const state = createState(sampleBytes, 'review-test')

  try {
    const opened = openResult(state)
    assert.equal(opened.canAnnotate, true)
    assert.equal(opened.annotations.length, 5, 'expected 5 supported third-party annotations (Ink excluded)')

    const externalRecords = opened.annotations.filter(
      (record): record is PdfExternalAnnotationRecord => record.type === 'external',
    )
    assert.equal(externalRecords.length, 5, 'all 5 third-party annotations should be typed external')
    for (const ext of externalRecords) {
      assert.equal(ext.origin, 'external')
      assert.ok(ext.id.startsWith('ext:p0:'), `expected stable page-scoped external ID, got ${ext.id}`)
    }

    const extHighlight = externalRecords.find((r) => r.subtype === 'Highlight')
    const extUnderline = externalRecords.find((r) => r.subtype === 'Underline')
    const extStrikeout = externalRecords.find((r) => r.subtype === 'StrikeOut')
    const extNote = externalRecords.find((r) => r.subtype === 'Text')
    const extFreeText = externalRecords.find((r) => r.subtype === 'FreeText')
    assert.ok(extHighlight && extHighlight.quadPoints && extHighlight.quadPoints.length === 1)
    assert.equal(extHighlight.contents, 'External highlight comment')
    assert.equal(extHighlight.author, 'Alice')
    assert.ok(extUnderline && extUnderline.quadPoints && extUnderline.quadPoints.length === 1)
    assert.ok(extStrikeout && extStrikeout.quadPoints && extStrikeout.quadPoints.length === 1)
    assert.ok(extNote && extNote.contents === 'External sticky note' && extNote.author === 'Bob')
    assert.ok(extFreeText && extFreeText.contents === 'External FreeText callout')

    // Render without interactive annotations vs with baked annotations:
    // - Ink stroke (at y = 240..320 / 500 = 0.48..0.64) MUST still be rasterized when includeWaeAnnotations=false
    // - Interactive annotations (Highlight/Note/FreeText) are skipped when includeWaeAnnotations=false and baked when true
    const renderedInteractive = await renderPage(state, 0, 300, 0, { includeWaeAnnotations: false })
    const renderedBaked = await renderPage(state, 0, 300, 0, { includeWaeAnnotations: true })
    assert.ok(renderedInteractive.rgba && renderedBaked.rgba)
    const inkPixelsInteractive = countReddishPixelsInBand(
      renderedInteractive.rgba,
      renderedInteractive.width,
      renderedInteractive.height,
      0.46,
      0.66,
    )
    assert.ok(inkPixelsInteractive > 20, `expected unsupported Ink annotation to stay rasterized, got ${inkPixelsInteractive} px`)
    const nonWhiteInteractive = countNonWhitePixels(renderedInteractive.rgba)
    const nonWhiteBaked = countNonWhitePixels(renderedBaked.rgba)
    assert.ok(
      nonWhiteBaked > nonWhiteInteractive,
      `expected baked render (${nonWhiteBaked}) to have more painted pixels than non-baked (${nonWhiteInteractive})`,
    )

    // 2. Create native WAE Highlight, Underline, StrikeOut, and Sticky Note
    const waeHighlight: PdfMarkupAnnotationRecord = {
      id: crypto.randomUUID(),
      type: 'highlight',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.7, width: 0.4, height: 0.04 },
      quadPoints: [[0.1, 0.7, 0.5, 0.7, 0.1, 0.74, 0.5, 0.74]],
      color: '#ffe066',
      opacity: 0.4,
      contents: 'Native highlight note',
      author: 'Reviewer',
      origin: 'wae',
    }
    const waeUnderline: PdfMarkupAnnotationRecord = {
      id: crypto.randomUUID(),
      type: 'underline',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.76, width: 0.35, height: 0.03 },
      quadPoints: [[0.1, 0.76, 0.45, 0.76, 0.1, 0.79, 0.45, 0.79]],
      color: '#74c0fc',
      opacity: 1,
      contents: 'Native underline note',
      origin: 'wae',
    }
    const waeStrikeout: PdfMarkupAnnotationRecord = {
      id: crypto.randomUUID(),
      type: 'strikeout',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.81, width: 0.3, height: 0.03 },
      quadPoints: [[0.1, 0.81, 0.4, 0.81, 0.1, 0.84, 0.4, 0.84]],
      color: '#ffa8a8',
      opacity: 1,
      contents: 'Remove this phrase',
      origin: 'wae',
    }
    const waeNote: PdfNoteAnnotationRecord = {
      id: crypto.randomUUID(),
      type: 'note',
      pageIndex: 0,
      rect: { x: 0.8, y: 0.7, width: 0.06, height: 0.05 },
      color: '#8ce99a',
      opacity: 1,
      contents: 'Sticky note body',
      author: 'Reviewer',
      icon: 'Note',
      origin: 'wae',
    }

    for (const record of [waeHighlight, waeUnderline, waeStrikeout, waeNote] as const) {
      withOperation(state, `Create ${record.type}`, () => {
        createMarkupAnnotation(state, record)
      })
    }

    // Also add a classic WAE FreeText annotation to verify backwards compatibility
    const waeText: PdfTextAnnotationRecord = {
      id: crypto.randomUUID(),
      type: 'text',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.88, width: 0.5, height: 0.08 },
      text: 'Legacy WAE text box',
      font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
      fontSize: 12,
      underline: false,
      color: '#112233',
      align: 'left',
    }
    withOperation(state, 'Create WAE text', () => {
      upsertTextAnnotation(state, waeText)
    })

    const afterCreate = mutationResult(state)
    assert.equal(isPdfMutationResult(afterCreate), true, 'mutationResult with review annotations must pass protocol validator')
    assert.equal(afterCreate.annotations.length, 10, 'expected 5 external + 4 review + 1 WAE text annotations')
    assert.equal(afterCreate.canUndo, true)
    assert.equal(afterCreate.dirty, true)

    // 3. Edit both native WAE and third-party external annotations via updateReviewAnnotation
    withOperation(state, 'Update WAE highlight', () => {
      updateReviewAnnotation(state, waeHighlight.id, { contents: 'Updated highlight comment', color: '#8ce99a' }, 0)
    })
    withOperation(state, 'Update external highlight', () => {
      updateReviewAnnotation(state, extHighlight.id, { contents: 'Edited external comment', color: '#e599f7' }, 0)
    })

    const afterUpdate = mutationResult(state)
    const updatedWaeHl = afterUpdate.annotations.find((r) => r.id === waeHighlight.id)
    assert.ok(updatedWaeHl && updatedWaeHl.type === 'highlight')
    assert.equal(updatedWaeHl.contents, 'Updated highlight comment')
    assert.equal(updatedWaeHl.color.toLowerCase(), '#8ce99a')

    const updatedExtHl = afterUpdate.annotations.find((r) => r.id === extHighlight.id)
    assert.ok(updatedExtHl && updatedExtHl.type === 'external')
    assert.equal(updatedExtHl.contents, 'Edited external comment')
    assert.equal(updatedExtHl.color.toLowerCase(), '#e599f7')

    // 4. Save and reopen round-trip
    const saved = saveDocument(state)
    const reopened = createState(new Uint8Array(saved.data), 'review-reopen')
    try {
      const reopenedOpen = openResult(reopened)
      assert.equal(reopenedOpen.annotations.length, 10, 'all 10 annotations should round-trip across save/reopen')
      const rWaeHl = reopenedOpen.annotations.find((r) => r.id === waeHighlight.id)
      assert.ok(rWaeHl && rWaeHl.type === 'highlight' && rWaeHl.origin === 'wae')
      assert.equal(rWaeHl.contents, 'Updated highlight comment')
      assert.equal(rWaeHl.color.toLowerCase(), '#8ce99a')
      assert.equal(rWaeHl.quadPoints.length, 1)

      const rWaeUl = reopenedOpen.annotations.find((r) => r.id === waeUnderline.id)
      assert.ok(rWaeUl && rWaeUl.type === 'underline' && rWaeUl.origin === 'wae')
      const rWaeSo = reopenedOpen.annotations.find((r) => r.id === waeStrikeout.id)
      assert.ok(rWaeSo && rWaeSo.type === 'strikeout' && rWaeSo.origin === 'wae')
      const rWaeNote = reopenedOpen.annotations.find((r) => r.id === waeNote.id)
      assert.ok(rWaeNote && rWaeNote.type === 'note' && rWaeNote.contents === 'Sticky note body')
      const rWaeText = reopenedOpen.annotations.find((r) => r.id === waeText.id)
      assert.ok(rWaeText && rWaeText.type === 'text' && rWaeText.text === 'Legacy WAE text box')

      const rExtHl = reopenedOpen.annotations.find(
        (r): r is PdfExternalAnnotationRecord => r.type === 'external' && r.subtype === 'Highlight',
      )
      assert.ok(rExtHl && rExtHl.contents === 'Edited external comment')
    } finally {
      destroyState(reopened)
    }

    // 5. Delete + Undo/Redo round-trip on both WAE and external annotations
    withOperation(state, 'Delete WAE highlight', () => {
      deleteAnnotation(state, waeHighlight.id)
    })
    withOperation(state, 'Delete external note', () => {
      deleteAnnotation(state, extNote.id)
    })
    assert.equal(listAnnotations(state).length, 8, 'expected 8 annotations after deleting 2')

    state.document.undo()
    state.annotationsByPage?.clear()
    state.annotationPageById?.clear()
    assert.equal(listAnnotations(state).length, 9, 'undo should restore deleted external note')
    assert.ok(listAnnotations(state).some((r) => r.id === extNote.id))

    state.document.undo()
    state.annotationsByPage?.clear()
    state.annotationPageById?.clear()
    assert.equal(listAnnotations(state).length, 10, 'second undo should restore deleted WAE highlight')
    assert.ok(listAnnotations(state).some((r) => r.id === waeHighlight.id))

    state.document.redo()
    state.annotationsByPage?.clear()
    state.annotationPageById?.clear()
    assert.equal(listAnnotations(state).length, 9, 'redo should re-delete WAE highlight')
    assert.equal(listAnnotations(state).some((r) => r.id === waeHighlight.id), false)
  } finally {
    destroyState(state)
  }

  // 6. UI source guards for toolbar, sidebar, and read-only gating
  const toolbarSource = fs.readFileSync(
    path.join(REPO_ROOT, 'src/lightweight-office/components/PdfToolbar.tsx'),
    'utf8',
  )
  assert.match(toolbarSource, /'highlight' \| 'underline' \| 'strikeout' \| 'note'/)
  assert.match(toolbarSource, /pdf-tool-highlight/)
  assert.match(toolbarSource, /pdf-tool-underline/)
  assert.match(toolbarSource, /pdf-tool-strikeout/)
  assert.match(toolbarSource, /pdf-tool-note/)
  assert.match(toolbarSource, /pdf-toggle-annotations/)

  const sidebarSource = fs.readFileSync(
    path.join(REPO_ROOT, 'src/lightweight-office/editors/PdfAnnotationSidebar.tsx'),
    'utf8',
  )
  assert.match(sidebarSource, /pdf-annotation-sidebar/)
  assert.match(sidebarSource, /readOnly=\{!canAnnotate\}/)
  assert.match(sidebarSource, /onGoToPage\(record\.pageIndex \+ 1\)/)
  assert.match(sidebarSource, /isImeComposing\(event\)/)
  assert.match(sidebarSource, /flushCommentDraft/)
  assert.match(sidebarSource, /hasPendingCommentDraft/)
  assert.match(sidebarSource, /onBlur=/)
  assert.match(sidebarSource, /onPointerDown=/)

  const viewerSource = fs.readFileSync(
    path.join(REPO_ROOT, 'src/lightweight-office/editors/PdfViewer.tsx'),
    'utf8',
  )
  assert.match(viewerSource, /PdfAnnotationSidebar/)
  assert.match(viewerSource, /PdfReviewAnnotationOverlay/)
  assert.match(viewerSource, /client\.createMarkup/)
  assert.match(viewerSource, /client\.updateMarkup/)
  assert.match(viewerSource, /annotationSidebarRef/)
  assert.match(viewerSource, /hasPendingCommentDraft/)
  assert.match(viewerSource, /flushCommentDraft/)

  const pdfSaveSource = fs.readFileSync(
    path.join(REPO_ROOT, 'src/lightweight-office/editors/use-pdf-save.ts'),
    'utf8',
  )
  assert.match(pdfSaveSource, /flushCommentDraft\?\.\(\)/)
  assert.match(pdfSaveSource, /hasPendingCommentDraft\?\.\(\)/)

  // 7. Behavioral unit tests for PdfAnnotationSidebar auto-commit, IME guard, delete skip & ref handle
  await runSidebarUnitTests()

  // 8. Search regression tests for review markup, sticky notes, external annotations, and edge cases
  await testReviewAnnotationSearch()

  console.log('test-pdf-review-annotations: ok')
}

async function runSidebarUnitTests(): Promise<void> {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const prevHTMLElement = globalThis.HTMLElement
  const prevNode = globalThis.Node
  const prevEvent = globalThis.Event
  const prevCustomEvent = globalThis.CustomEvent
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevActEnv = (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: dom.window.navigator,
  })

  try {
    const React = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { PdfAnnotationSidebar } = await import(
      '../src/lightweight-office/editors/PdfAnnotationSidebar'
    )

    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    const noteA: PdfNoteAnnotationRecord = {
      id: 'note-a',
      type: 'note',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.1, width: 0.05, height: 0.05 },
      color: '#ffe066',
      opacity: 1,
      contents: 'Initial A',
      icon: 'Note',
      origin: 'wae',
    }
    const noteB: PdfNoteAnnotationRecord = {
      id: 'note-b',
      type: 'note',
      pageIndex: 1,
      rect: { x: 0.2, y: 0.2, width: 0.05, height: 0.05 },
      color: '#8ce99a',
      opacity: 1,
      contents: 'Initial B',
      icon: 'Note',
      origin: 'wae',
    }

    const updates: Array<{ id: string; contents?: string; pageIndex: number }> = []
    const deletes: string[] = []
    const sidebarRef = React.createRef<PdfAnnotationSidebarHandle>()

    const setNativeTextareaValue = (textarea: HTMLTextAreaElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')?.set
      setter?.call(textarea, value)
      textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    }

    const renderSidebar = async (props: {
      annotations: PdfNoteAnnotationRecord[]
      selectedId: string | null
      canAnnotate?: boolean
    }) => {
      await React.act(async () => {
        root.render(
          React.createElement(PdfAnnotationSidebar, {
            ref: sidebarRef,
            annotations: props.annotations,
            selectedId: props.selectedId,
            canAnnotate: props.canAnnotate ?? true,
            onSelect: () => undefined,
            onGoToPage: () => undefined,
            onUpdate: (id, patch, pageIndex) => {
              updates.push({ id, contents: patch.contents, pageIndex })
            },
            onDelete: (id) => {
              deletes.push(id)
            },
            onClose: () => undefined,
          }),
        )
      })
    }

    // 7a. onBlur auto-commits edited comment & imperative dirty probe tracks draft state
    await renderSidebar({ annotations: [noteA, noteB], selectedId: noteA.id })
    assert.equal(sidebarRef.current?.hasPendingCommentDraft(), false)

    const textareaA = container.querySelector('[data-testid="pdf-annotation-comment-input"]') as HTMLTextAreaElement
    assert.ok(textareaA)
    await React.act(async () => {
      textareaA.focus()
      setNativeTextareaValue(textareaA, 'Edited A on blur')
    })
    assert.equal(sidebarRef.current?.hasPendingCommentDraft(), true, 'dirty probe should report pending comment draft')

    // IME composing Ctrl+Enter must NOT commit
    await React.act(async () => {
      textareaA.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
        key: 'Enter',
        ctrlKey: true,
        isComposing: true,
        bubbles: true,
      }))
    })
    assert.equal(updates.length, 0, 'IME composing Ctrl+Enter must not commit comment')

    // Blur commits once
    await React.act(async () => {
      textareaA.blur()
    })
    assert.equal(updates.length, 1)
    assert.deepEqual(updates[0], { id: 'note-a', contents: 'Edited A on blur', pageIndex: 0 })
    assert.equal(sidebarRef.current?.hasPendingCommentDraft(), false, 'already-committed draft must not remain pending')

    // 7b. Switching selected annotation auto-commits previous draft without needing blur
    updates.length = 0
    await renderSidebar({
      annotations: [{ ...noteA, contents: 'Edited A on blur' }, noteB],
      selectedId: noteA.id,
    })
    const textareaSwitch = container.querySelector('[data-testid="pdf-annotation-comment-input"]') as HTMLTextAreaElement
    await React.act(async () => {
      setNativeTextareaValue(textareaSwitch, 'Committed on switch')
    })
    assert.equal(sidebarRef.current?.hasPendingCommentDraft(), true)
    await renderSidebar({
      annotations: [{ ...noteA, contents: 'Edited A on blur' }, noteB],
      selectedId: noteB.id,
    })
    assert.equal(updates.length, 1)
    assert.deepEqual(updates[0], { id: 'note-a', contents: 'Committed on switch', pageIndex: 0 })

    // 7c. Imperative flushCommentDraft commits immediately (Ctrl+S / saveDocument path)
    updates.length = 0
    const textareaB = container.querySelector('[data-testid="pdf-annotation-comment-input"]') as HTMLTextAreaElement
    await React.act(async () => {
      setNativeTextareaValue(textareaB, 'Flushed before save')
    })
    assert.equal(sidebarRef.current?.hasPendingCommentDraft(), true)
    await React.act(async () => {
      sidebarRef.current?.flushCommentDraft()
    })
    assert.equal(updates.length, 1)
    assert.deepEqual(updates[0], { id: 'note-b', contents: 'Flushed before save', pageIndex: 1 })
    assert.equal(sidebarRef.current?.hasPendingCommentDraft(), false)

    // 7d. Delete button pointerDown skips blur commit and avoids spurious onUpdate
    updates.length = 0
    deletes.length = 0
    await renderSidebar({
      annotations: [noteA, { ...noteB, contents: 'Flushed before save' }],
      selectedId: noteB.id,
    })
    const textareaDel = container.querySelector('[data-testid="pdf-annotation-comment-input"]') as HTMLTextAreaElement
    const deleteBtn = container.querySelector('[data-testid="pdf-annotation-delete"]') as HTMLButtonElement
    await React.act(async () => {
      textareaDel.focus()
      setNativeTextareaValue(textareaDel, 'Unsaved before delete')
      deleteBtn.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true }))
      textareaDel.blur()
      deleteBtn.click()
    })
    await renderSidebar({ annotations: [noteA], selectedId: null })
    assert.equal(deletes.length, 1)
    assert.equal(deletes[0], 'note-b')
    assert.equal(updates.length, 0, 'deleting an annotation must not dispatch spurious onUpdate')

    // 7e. Read-only PDF (!canAnnotate) never commits or reports pending drafts
    updates.length = 0
    await renderSidebar({ annotations: [noteA], selectedId: noteA.id, canAnnotate: false })
    const textareaRo = container.querySelector('[data-testid="pdf-annotation-comment-input"]') as HTMLTextAreaElement
    await React.act(async () => {
      setNativeTextareaValue(textareaRo, 'Attempted readonly edit')
      sidebarRef.current?.flushCommentDraft()
      textareaRo.blur()
    })
    assert.equal(sidebarRef.current?.hasPendingCommentDraft(), false)
    assert.equal(updates.length, 0, 'read-only sidebar must never dispatch onUpdate')

    // 7f. Unmount flushes pending draft
    updates.length = 0
    await renderSidebar({ annotations: [noteA], selectedId: noteA.id, canAnnotate: true })
    const textareaUnmount = container.querySelector('[data-testid="pdf-annotation-comment-input"]') as HTMLTextAreaElement
    await React.act(async () => {
      setNativeTextareaValue(textareaUnmount, 'Committed on unmount')
    })
    await React.act(async () => {
      root.unmount()
    })
    assert.equal(updates.length, 1)
    assert.deepEqual(updates[0], { id: 'note-a', contents: 'Committed on unmount', pageIndex: 0 })
  } finally {
    Object.assign(globalThis, {
      window: prevWindow,
      document: prevDocument,
      HTMLElement: prevHTMLElement,
      Node: prevNode,
      Event: prevEvent,
      CustomEvent: prevCustomEvent,
      IS_REACT_ACT_ENVIRONMENT: prevActEnv,
    })
    if (prevNavigator) {
      Object.defineProperty(globalThis, 'navigator', prevNavigator)
    }
    dom.window.close()
  }
}

async function testReviewAnnotationSearch(): Promise<void> {
  // 8a. Multi-page PDF with external annotations on page 0 and page 1 + native WAE review annotations
  const multiPageBytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    const page0Obj = own(
      doc.addPage(
        [0, 0, 400, 500],
        0,
        { Font: { F1: font } },
        'BT /F1 12 Tf 40 440 Td (CalloutOverlapToken body line) Tj ET',
      ),
    )
    doc.insertPage(-1, page0Obj)
    const page1Obj = own(
      doc.addPage(
        [0, 0, 400, 500],
        0,
        { Font: { F1: font } },
        'BT /F1 12 Tf 40 440 Td (Second page body text) Tj ET',
      ),
    )
    doc.insertPage(-1, page1Obj)

    const p0 = own(doc.loadPage(0))
    const extHl = own(p0.createAnnotation('Highlight'))
    extHl.setQuadPoints([[40, 100, 200, 100, 40, 120, 200, 120]])
    extHl.setContents('External Highlight AlphaComment')
    extHl.update()

    // External FreeText overlapping body text "CalloutOverlapToken" (y ~= 47..64 in MuPDF top-down coords)
    const extFtOverlap = own(p0.createAnnotation('FreeText'))
    extFtOverlap.setRect([30, 40, 260, 80])
    extFtOverlap.setContents('CalloutOverlapToken')
    extFtOverlap.update()

    // External FreeText at non-overlapping location
    const extFtSeparate = own(p0.createAnnotation('FreeText'))
    extFtSeparate.setRect([40, 220, 240, 260])
    extFtSeparate.setContents('External FreeText DeltaNote')
    extFtSeparate.update()

    const p1 = own(doc.loadPage(1))
    const extNote = own(p1.createAnnotation('Text'))
    extNote.setRect([280, 150, 304, 174])
    extNote.setContents('PageTwo Sticky GammaMemo')
    extNote.update()

    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array())
  })

  const state = createState(multiPageBytes, 'review-search-test')
  try {
    openResult(state)

    // Case-insensitive search hits external Highlight on page 0 via cached annotationsByPage
    const extHlRes = searchDocumentText(state, 'alphacomment')
    assert.equal(extHlRes.matches.length, 1, 'should match external highlight comment')
    assert.equal(extHlRes.matches[0]?.pageIndex, 0)
    const extHlRect = extHlRes.matches[0]!.rects[0]!
    assert.ok(Math.abs(extHlRect.x - 40 / 400) < 0.02, `unexpected highlight rect.x=${extHlRect.x}`)
    assert.ok(Math.abs(extHlRect.y - 100 / 500) < 0.02, `unexpected highlight rect.y=${extHlRect.y}`)

    // External sticky note on page 1
    const extNoteRes = searchDocumentText(state, 'GAMMAMEMO')
    assert.equal(extNoteRes.matches.length, 1, 'should match external sticky note on page 1')
    assert.equal(extNoteRes.matches[0]?.pageIndex, 1)
    const extNoteRect = extNoteRes.matches[0]!.rects[0]!
    assert.ok(Math.abs(extNoteRect.x - 280 / 400) < 0.02)
    assert.ok(Math.abs(extNoteRect.y - 150 / 500) < 0.02)

    // External non-overlapping FreeText on page 0
    const extFtRes = searchDocumentText(state, 'deltanote')
    assert.equal(extFtRes.matches.length, 1, 'should match external FreeText comment')
    assert.equal(extFtRes.matches[0]?.pageIndex, 0)

    // External FreeText overlapping a page.search hit must NOT double-count
    const overlapRes = searchDocumentText(state, 'calloutoverlaptoken')
    assert.equal(
      overlapRes.matches.length,
      1,
      'external FreeText overlapping page.search hit must not produce duplicate double hit',
    )

    // Add native WAE highlight, underline, strikeout, and sticky note on page 1
    const waeHighlight: PdfMarkupAnnotationRecord = {
      id: crypto.randomUUID(),
      type: 'highlight',
      pageIndex: 1,
      rect: { x: 0.1, y: 0.5, width: 0.4, height: 0.05 },
      quadPoints: [[0.1, 0.5, 0.5, 0.5, 0.1, 0.55, 0.5, 0.55]],
      color: '#ffe066',
      opacity: 0.4,
      contents: 'Native Highlight BetaReview and betareview',
      origin: 'wae',
    }
    const waeUnderline: PdfMarkupAnnotationRecord = {
      id: crypto.randomUUID(),
      type: 'underline',
      pageIndex: 1,
      rect: { x: 0.1, y: 0.6, width: 0.35, height: 0.04 },
      quadPoints: [[0.1, 0.6, 0.45, 0.6, 0.1, 0.64, 0.45, 0.64]],
      color: '#74c0fc',
      opacity: 1,
      contents: 'Underline EpsilonRemark',
      origin: 'wae',
    }
    const waeStrikeout: PdfMarkupAnnotationRecord = {
      id: crypto.randomUUID(),
      type: 'strikeout',
      pageIndex: 1,
      rect: { x: 0.1, y: 0.7, width: 0.3, height: 0.04 },
      quadPoints: [[0.1, 0.7, 0.4, 0.7, 0.1, 0.74, 0.4, 0.74]],
      color: '#ffa8a8',
      opacity: 1,
      contents: 'Strikeout ZetaDelete',
      origin: 'wae',
    }
    const waeNote: PdfNoteAnnotationRecord = {
      id: crypto.randomUUID(),
      type: 'note',
      pageIndex: 1,
      rect: { x: 0.75, y: 0.65, width: 0.06, height: 0.05 },
      color: '#8ce99a',
      opacity: 1,
      contents: 'Sticky EtaComment',
      origin: 'wae',
    }

    for (const record of [waeHighlight, waeUnderline, waeStrikeout, waeNote] as const) {
      withOperation(state, `Create ${record.type}`, () => {
        createMarkupAnnotation(state, record)
      })
    }

    // Verify search works immediately after mutation (even before mutationResult refreshes cache)
    const beforeRefreshRes = searchDocumentText(state, 'BETAREVIEW')
    assert.equal(beforeRefreshRes.matches.length, 2, 'should find both occurrences in WAE highlight comment')
    assert.deepEqual(beforeRefreshRes.matches.map((m) => m.pageIndex), [1, 1])

    // Refresh annotation index incrementally (worker path) and re-verify cached fast path
    mutationResult(state, { dirtyPages: [1] })

    const hlRes = searchDocumentText(state, 'betareview')
    assert.equal(hlRes.matches.length, 2)
    assert.ok(Math.abs(hlRes.matches[0]!.rects[0]!.x - 0.1) < 0.02)
    assert.ok(Math.abs(hlRes.matches[0]!.rects[0]!.y - 0.5) < 0.02)

    const ulRes = searchDocumentText(state, 'epsilonremark')
    assert.equal(ulRes.matches.length, 1)
    assert.equal(ulRes.matches[0]?.pageIndex, 1)

    const soRes = searchDocumentText(state, 'zetadelete')
    assert.equal(soRes.matches.length, 1)
    assert.equal(soRes.matches[0]?.pageIndex, 1)

    const noteRes = searchDocumentText(state, 'etacomment')
    assert.equal(noteRes.matches.length, 1)
    assert.equal(noteRes.matches[0]?.pageIndex, 1)
    assert.ok(Math.abs(noteRes.matches[0]!.rects[0]!.x - 0.75) < 0.02)
    assert.ok(Math.abs(noteRes.matches[0]!.rects[0]!.y - 0.65) < 0.02)

    // maxHits cap on review annotation matches
    const cappedRes = searchDocumentText(state, 'betareview', { maxHits: 1 })
    assert.equal(cappedRes.matches.length, 1)
    assert.equal(cappedRes.truncated, true)

    // Updating review annotation comment updates search results
    withOperation(state, 'Update highlight comment', () => {
      updateReviewAnnotation(state, waeHighlight.id, { contents: 'Replaced ThetaComment' }, 1)
    })
    mutationResult(state, { dirtyPages: [1] })
    assert.equal(searchDocumentText(state, 'betareview').matches.length, 0)
    assert.equal(searchDocumentText(state, 'thetacomment').matches.length, 1)
  } finally {
    destroyState(state)
  }

  // 8b. Blank/scanned page: pure highlight with empty contents must NOT set hasSelectableText
  const blankBytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const pageObj = own(doc.addPage([0, 0, 400, 500], 0, {}, ''))
    doc.insertPage(-1, pageObj)
    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array())
  })
  const blankState = createState(blankBytes, 'review-search-blank')
  try {
    openResult(blankState)

    const emptyHighlight: PdfMarkupAnnotationRecord = {
      id: crypto.randomUUID(),
      type: 'highlight',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.05 },
      quadPoints: [[0.1, 0.2, 0.5, 0.2, 0.1, 0.25, 0.5, 0.25]],
      color: '#ffe066',
      opacity: 0.4,
      contents: '   ',
      origin: 'wae',
    }
    withOperation(blankState, 'Add empty highlight', () => {
      createMarkupAnnotation(blankState, emptyHighlight)
    })
    mutationResult(blankState, { dirtyPages: [0] })

    const emptyRes = searchDocumentText(blankState, 'anything')
    assert.equal(emptyRes.matches.length, 0)
    assert.equal(
      emptyRes.hasSelectableText,
      false,
      'pure highlight with empty contents must not set hasSelectableText=true',
    )

    // Adding a sticky note with non-empty contents makes the page searchable
    const commentNote: PdfNoteAnnotationRecord = {
      id: crypto.randomUUID(),
      type: 'note',
      pageIndex: 0,
      rect: { x: 0.6, y: 0.3, width: 0.06, height: 0.05 },
      color: '#8ce99a',
      opacity: 1,
      contents: 'Scanned page reviewer memo',
      origin: 'wae',
    }
    withOperation(blankState, 'Add sticky note with comment', () => {
      createMarkupAnnotation(blankState, commentNote)
    })
    mutationResult(blankState, { dirtyPages: [0] })

    const noteHit = searchDocumentText(blankState, 'reviewer')
    assert.equal(noteHit.matches.length, 1)
    assert.equal(noteHit.hasSelectableText, true)
    assert.equal(noteHit.matches[0]?.pageIndex, 0)
  } finally {
    destroyState(blankState)
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
