import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { PresentationFileSession } from '../src/lightweight-office/utils/presentation-file-session.ts'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function createDomEnv() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const originals = new Map()
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  const cleanup = () => {
    for (const [key, desc] of originals) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
    dom.window.close()
  }
  return { dom, cleanup }
}

async function mountHarness(initialProps) {
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { PresentationNotesPane, usePresentationNotes } = await import(
    '../src/lightweight-office/editors/PresentationNotesPane.tsx'
  )

  let latestNotes = null

  function Harness(props) {
    const notes = usePresentationNotes({
      file: props.file,
      viewerReady: props.viewerReady,
      contentRevision: props.contentRevision,
      currentSlide: props.currentSlide,
      slideCount: props.slideCount,
      loading: props.loading,
      isPresenting: props.isPresenting,
      inspectSlide: props.inspectSlide,
      executeEditOperation: props.executeEditOperation,
    })
    latestNotes = notes
    return createElement(PresentationNotesPane, {
      notes,
      isPresenting: props.isPresenting,
    })
  }

  const container = document.getElementById('root')
  const root = createRoot(container)
  let currentProps = initialProps

  const render = async (nextProps = currentProps) => {
    currentProps = nextProps
    await act(async () => {
      root.render(createElement(Harness, currentProps))
    })
  }

  await render(initialProps)

  const unmount = async () => {
    await act(async () => {
      root.unmount()
    })
  }

  return {
    render,
    unmount,
    act,
    getNotes: () => latestNotes,
  }
}

async function flushMicrotasks(act) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function main() {
  const { dom, cleanup } = createDomEnv()
  try {
    const file = new PresentationFileSession('/tmp/speaker-notes-test.pptx')
    file.open()
    file.bytes = new Uint8Array([1, 2, 3]).buffer

    const slideNotesMap = new Map([
      [0, 'Slide 1 opening remarks'],
      [1, 'Slide 2 metrics breakdown'],
    ])
    const inspectedSlides = []
    const executedOps = []

    const inspectSlide = async (slideIndex) => {
      inspectedSlides.push(slideIndex)
      return {
        title: `Title ${slideIndex + 1}`,
        body: `Body ${slideIndex + 1}`,
        notes: slideNotesMap.get(slideIndex) ?? '',
      }
    }

    const executeEditOperation = async (operation) => {
      executedOps.push(operation)
      if (operation.type === 'updateNotes') {
        slideNotesMap.set(operation.slideIndex, operation.notes)
      }
      return {
        data: new Uint8Array([4, 5, 6]),
        slideCount: 2,
        currentSlideIndex: operation.slideIndex ?? 0,
        converter: 'powerpoint',
        normalizedWmfCount: 0,
      }
    }

    const baseProps = {
      file,
      viewerReady: true,
      contentRevision: 0,
      currentSlide: 0,
      slideCount: 2,
      loading: false,
      isPresenting: false,
      inspectSlide,
      executeEditOperation,
    }

    const harness = await mountHarness(baseProps)
    await flushMicrotasks(harness.act)

    // 1. Collapsed by default; expanding shows the bottom notes pane with slide 0 notes.
    assert.equal(document.querySelector('[data-testid="presentation-notes-pane"]'), null)
    assert.deepEqual(inspectedSlides, [0])

    await harness.act(async () => {
      harness.getNotes().setShowNotes(true)
    })

    const pane = document.querySelector('[data-testid="presentation-notes-pane"]')
    assert.ok(pane, 'expanding notes must render [data-testid="presentation-notes-pane"]')
    const textarea = document.querySelector('[data-testid="presentation-notes-textarea"]')
    assert.ok(textarea, 'notes pane must render textarea')
    assert.equal(textarea.value, 'Slide 1 opening remarks')
    assert.equal(harness.getNotes().hasDraft(), false)

    // 2. Editing updates draft & dirty probe; beforeSave commit flushes UpdateNotes.
    await harness.act(async () => {
      harness.getNotes().onNotesChange('Updated slide 1 notes')
    })
    assert.equal(textarea.value, 'Updated slide 1 notes')
    assert.equal(harness.getNotes().hasDraft(), true, 'uncommitted edit must report dirty draft')

    let committed = false
    await harness.act(async () => {
      committed = await harness.getNotes().commit()
    })
    assert.equal(committed, true, 'beforeSave commit must succeed')
    assert.equal(harness.getNotes().hasDraft(), false, 'dirty draft must clear after commit')
    assert.deepEqual(executedOps, [
      { type: 'updateNotes', slideIndex: 0, notes: 'Updated slide 1 notes' },
    ])

    // 3. Editing slide 0 and switching to slide 1 flushes slide 0 draft and loads slide 1 notes.
    await harness.act(async () => {
      harness.getNotes().onNotesChange('Slide 1 before switch')
    })
    assert.equal(harness.getNotes().hasDraft(), true)

    await harness.render({ ...baseProps, currentSlide: 1 })
    await flushMicrotasks(harness.act)

    assert.equal(executedOps.length, 2)
    assert.deepEqual(executedOps[1], {
      type: 'updateNotes',
      slideIndex: 0,
      notes: 'Slide 1 before switch',
    })
    assert.equal(
      document.querySelector('[data-testid="presentation-notes-textarea"]').value,
      'Slide 2 metrics breakdown',
    )

    // 4. Fullscreen presentation automatically hides the notes pane and commits any pending draft.
    await harness.act(async () => {
      harness.getNotes().onNotesChange('Slide 2 before fullscreen')
    })
    await harness.render({ ...baseProps, currentSlide: 1, isPresenting: true })
    await flushMicrotasks(harness.act)

    assert.equal(
      document.querySelector('[data-testid="presentation-notes-pane"]'),
      null,
      'fullscreen presentation must hide the notes pane',
    )
    assert.deepEqual(executedOps[2], {
      type: 'updateNotes',
      slideIndex: 1,
      notes: 'Slide 2 before fullscreen',
    })

    // Exiting fullscreen restores the pane and collapse button collapses it.
    await harness.render({ ...baseProps, currentSlide: 1, isPresenting: false })
    await flushMicrotasks(harness.act)
    const collapseBtn = document.querySelector('[data-testid="presentation-notes-collapse"]')
    assert.ok(collapseBtn, 'exiting fullscreen must restore expanded notes pane')
    await harness.act(async () => {
      collapseBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    })
    assert.equal(
      document.querySelector('[data-testid="presentation-notes-pane"]'),
      null,
      'collapse button must hide notes pane',
    )

    // 5. Revision isolation: deleting slide 0 within the 600ms debounce window must not overwrite shifted slide 0.
    const opsBeforeDelete = executedOps.length
    await harness.act(async () => {
      harness.getNotes().setShowNotes(true)
    })
    await harness.render({ ...baseProps, currentSlide: 0, contentRevision: 0, slideCount: 2 })
    await flushMicrotasks(harness.act)

    slideNotesMap.set(0, 'Slide 0 before delete')
    slideNotesMap.set(1, 'Slide 1 untouched notes')
    await harness.render({ ...baseProps, currentSlide: 0, contentRevision: 1, slideCount: 2 })
    await flushMicrotasks(harness.act)
    assert.equal(
      document.querySelector('[data-testid="presentation-notes-textarea"]').value,
      'Slide 0 before delete',
    )

    await harness.act(async () => {
      harness.getNotes().onNotesChange('Stale draft from deleted slide 0')
    })
    assert.equal(harness.getNotes().hasDraft(), true)

    // Simulate deleteSlide: slide 1 shifts to index 0 and contentRevision increments while currentSlide stays 0.
    slideNotesMap.set(0, 'Slide 1 untouched notes')
    slideNotesMap.delete(1)
    const opsAtDelete = executedOps.length
    await harness.render({ ...baseProps, currentSlide: 0, contentRevision: 2, slideCount: 1 })
    await flushMicrotasks(harness.act)

    // Wait past the 600ms debounce window to confirm no stale timer fires.
    await harness.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 700))
    })
    assert.equal(
      executedOps.length,
      opsAtDelete,
      'contentRevision change must cancel pending debounce and never overwrite shifted slide 0',
    )
    assert.equal(slideNotesMap.get(0), 'Slide 1 untouched notes')
    assert.equal(
      document.querySelector('[data-testid="presentation-notes-textarea"]').value,
      'Slide 1 untouched notes',
    )
    assert.equal(harness.getNotes().hasDraft(), false)
    assert.equal(opsBeforeDelete <= opsAtDelete, true)

    await harness.unmount()
    file.close()

    // 6. Concurrent onNotesBlur + slide switch must issue exactly 1 updateNotes and 1 undo snapshot.
    const undoFile = new PresentationFileSession('/tmp/speaker-notes-undo-test.pptx')
    undoFile.open()
    const initialBytes = new Uint8Array([10, 20, 30]).buffer
    undoFile.bytes = initialBytes
    const undoNotesMap = new Map([
      [0, 'Slide 0 initial'],
      [1, 'Slide 1 initial'],
    ])
    const undoOps = []
    let failNextNotesUpdate = false
    const undoExecute = async (operation) => {
      undoOps.push(operation)
      if (operation.type === 'updateNotes' && failNextNotesUpdate) {
        return null
      }
      return undoFile.edit(operation, async (request) => {
        await new Promise((resolve) => setTimeout(resolve, 15))
        if (request.operation.type === 'updateNotes') {
          undoNotesMap.set(request.operation.slideIndex, request.operation.notes)
        }
        return {
          data: new Uint8Array([40, 50, 60]),
          slideCount: 2,
          currentSlideIndex: request.operation.slideIndex ?? 0,
          converter: 'powerpoint',
          normalizedWmfCount: 0,
        }
      }, () => {}, () => {})
    }
    const undoProps = {
      file: undoFile,
      viewerReady: true,
      contentRevision: 0,
      currentSlide: 0,
      slideCount: 2,
      loading: false,
      isPresenting: false,
      inspectSlide: async (slideIndex) => ({
        title: `T${slideIndex}`,
        body: `B${slideIndex}`,
        notes: undoNotesMap.get(slideIndex) ?? '',
      }),
      executeEditOperation: undoExecute,
    }
    const undoHarness = await mountHarness(undoProps)
    await flushMicrotasks(undoHarness.act)
    await undoHarness.act(async () => {
      undoHarness.getNotes().setShowNotes(true)
    })

    await undoHarness.act(async () => {
      undoHarness.getNotes().onNotesChange('Slide 0 edited once')
    })
    // Trigger blur commit and slide switch concurrently while updateNotes is in flight.
    await undoHarness.act(async () => {
      undoHarness.getNotes().onNotesBlur()
    })
    await undoHarness.render({ ...undoProps, currentSlide: 1 })
    await undoHarness.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })

    const updateNotesCount = undoOps.filter((op) => op.type === 'updateNotes').length
    assert.equal(
      updateNotesCount,
      1,
      'concurrent onNotesBlur and currentSlide switch must deduplicate to a single updateNotes call',
    )
    assert.equal(undoFile.canUndo, true)
    const undone = await undoFile.undo()
    assert.ok(undone, 'single undo must revert the notes edit')
    assert.equal(undoFile.canUndo, false, 'single undo must empty history (no duplicate snapshot)')

    // 7. Failed updateNotes commit must return false and retain the draft.
    await undoHarness.render({ ...undoProps, currentSlide: 1, contentRevision: 1 })
    await flushMicrotasks(undoHarness.act)
    failNextNotesUpdate = true
    await undoHarness.act(async () => {
      undoHarness.getNotes().onNotesChange('Unsaved draft on failure')
    })
    let failedCommitResult = true
    await undoHarness.act(async () => {
      failedCommitResult = await undoHarness.getNotes().commit()
    })
    assert.equal(failedCommitResult, false, 'commit() must return false when updateNotes fails')
    assert.equal(undoHarness.getNotes().hasDraft(), true, 'failed draft must be retained')
    assert.equal(undoHarness.getNotes().notesText, 'Unsaved draft on failure')

    await undoHarness.unmount()
    undoFile.close()

    // 8. Source wiring checks for no-flicker updateNotes, beforeSaveRef, dirty probe, structural flush, and keyboard guard.
    const fileActionsSrc = fs.readFileSync(
      path.join(rootDir, 'src/lightweight-office/editors/use-presentation-file-actions.ts'),
      'utf8',
    )
    const viewerSrc = fs.readFileSync(
      path.join(rootDir, 'src/lightweight-office/editors/PresentationViewer.tsx'),
      'utf8',
    )
    assert.match(
      fileActionsSrc,
      /const isVisualMutation = operation\.type !== 'updateNotes'/,
      'use-presentation-file-actions must avoid contentChanged reload on updateNotes',
    )
    assert.match(
      viewerSrc,
      /notes\.commit\(\)/,
      'PresentationViewer must flush notes.commit() in beforeSaveRef',
    )
    assert.match(
      viewerSrc,
      /inline\.hasDraft\(\)\s*\|\|\s*notes\.hasDraft\(\)/,
      'PresentationViewer must include notes.hasDraft() in registerDocumentDirtyProbe',
    )
    assert.match(
      viewerSrc,
      /isEditableTarget\(event\.target\)/,
      'PresentationViewer must guard keyboard shortcuts with isEditableTarget',
    )
    assert.match(
      viewerSrc,
      /const commitPendingEdits = useCallback\(async \(\): Promise<boolean> => \{[\s\S]*?await inline\.commit\(\)[\s\S]*?notes\.commit\(\)/,
      'PresentationViewer must define commitPendingEdits flushing both inline and notes',
    )
    for (const handlerName of [
      'moveSlide',
      'addSlide',
      'openSlideTextEditor',
      'openOutlineImporter',
      'reuseSlides',
      'duplicateSlide',
      'deleteSlide',
    ]) {
      const idx = viewerSrc.indexOf(`const ${handlerName} = useCallback`)
      assert.ok(idx > 0, `PresentationViewer must define ${handlerName}`)
      const snippet = viewerSrc.slice(idx, idx + 520)
      assert.match(
        snippet,
        /await commitPendingEdits\(\)/,
        `${handlerName} must flush pending inline and notes edits via commitPendingEdits()`,
      )
    }
    for (const testId of ['presentation-move-slide-up', 'presentation-move-slide-down']) {
      const idx = viewerSrc.indexOf(`data-testid="${testId}"`)
      assert.ok(idx > 0, `PresentationViewer must render ${testId}`)
      const snippet = viewerSrc.slice(idx, idx + 220)
      assert.match(
        snippet,
        /if\s*\(\s*inline\.hasDraft\(\)\s*\|\|\s*notes\.hasDraft\(\)\s*\)\s*event\.preventDefault\(\)/,
        `${testId} must prevent blur swallow when notes has a draft`,
      )
    }

    console.log('presentation notes pane: ok')
  } finally {
    cleanup()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
