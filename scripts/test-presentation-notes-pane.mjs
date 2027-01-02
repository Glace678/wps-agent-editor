import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'
import { JSDOM } from 'jsdom'
import { PresentationFileSession } from '../src/lightweight-office/utils/presentation-file-session.ts'
import {
  extractNotesPlainTextFromXml,
  readAllSlideNotesFromBuffer,
} from '../src/lightweight-office/utils/presentation-notes-ooxml.ts'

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
    DOMParser: dom.window.DOMParser,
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

    // 5. Source wiring checks for no-flicker updateNotes, beforeSaveRef, dirty probe, and keyboard guard.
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
      /notesCommitRef\.current\s*=\s*notes\.commit/,
      'PresentationViewer must bind notesCommitRef to notes.commit',
    )
    assert.match(
      viewerSrc,
      /flushBeforePrint\s*=\s*useCallback\([\s\S]*?notesCommitRef\.current[\s\S]*?commitNotes/,
      'PresentationViewer flushBeforePrint must commit pending speaker notes',
    )

    await harness.unmount()
    file.close()

    // 6. Failed commit on slide switch retains dirtyDraftsRef; getNotesSync & getNotesForPrint must return latest draft.
    {
      let failNextUpdate = true
      const draftInspectCalls = []
      const draftFile = new PresentationFileSession('/tmp/speaker-notes-dirty-draft.pptx')
      draftFile.open()
      draftFile.bytes = new Uint8Array([9, 8, 7]).buffer

      const draftHarness = await mountHarness({
        file: draftFile,
        viewerReady: true,
        contentRevision: 0,
        currentSlide: 0,
        slideCount: 2,
        loading: false,
        isPresenting: false,
        inspectSlide: async (slideIndex) => {
          draftInspectCalls.push(slideIndex)
          return {
            title: `Title ${slideIndex + 1}`,
            body: `Body ${slideIndex + 1}`,
            notes: `Disk note ${slideIndex + 1}`,
          }
        },
        executeEditOperation: async () => {
          if (failNextUpdate) {
            failNextUpdate = false
            return null
          }
          return {
            data: new Uint8Array([1]),
            slideCount: 2,
            currentSlideIndex: 0,
            converter: 'powerpoint',
            normalizedWmfCount: 0,
          }
        },
      })
      await flushMicrotasks(draftHarness.act)

      await draftHarness.act(async () => {
        draftHarness.getNotes().onNotesChange('Unsaved slide 1 draft')
      })
      // Switch to slide 1 -> commit for slide 0 fails, leaving draft in dirtyDraftsRef.
      await draftHarness.render({
        file: draftFile,
        viewerReady: true,
        contentRevision: 0,
        currentSlide: 1,
        slideCount: 2,
        loading: false,
        isPresenting: false,
        inspectSlide: async (slideIndex) => {
          draftInspectCalls.push(slideIndex)
          return {
            title: `Title ${slideIndex + 1}`,
            body: `Body ${slideIndex + 1}`,
            notes: `Disk note ${slideIndex + 1}`,
          }
        },
        executeEditOperation: async () => null,
      })
      await flushMicrotasks(draftHarness.act)

      // Simulate derived cache eviction (notesCacheRef cleared except dirtyDraftsRef / loadedSlideRef).
      draftHarness.getNotes().clearCachedNotes()

      assert.equal(
        draftHarness.getNotes().getNotesSync(0),
        'Unsaved slide 1 draft',
        'getNotesSync must return unpersisted dirtyDraftsRef text',
      )
      const beforePrintInspectCount = draftInspectCalls.length
      const printNote = await draftHarness.getNotes().getNotesForPrint(0)
      assert.equal(
        printNote,
        'Unsaved slide 1 draft',
        'getNotesForPrint must return unpersisted dirtyDraftsRef text without overwriting from disk',
      )
      assert.equal(
        draftInspectCalls.length,
        beforePrintInspectCount,
        'getNotesForPrint must not hit inspectSlide when dirtyDraftsRef has an unpersisted draft',
      )

      await draftHarness.unmount()
      draftFile.close()
    }

    // 7. Synthetic PPTX OOXML parser tests (non-default officeDocument, uppercase ZIP, Strict OOXML, Rust shape_text parity).
    {
      const TRANS_P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
      const TRANS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
      const TRANS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
      const STRICT_P = 'http://purl.oclc.org/ooxml/presentationml/main'
      const STRICT_A = 'http://purl.oclc.org/ooxml/drawingml/main'
      const STRICT_R = 'http://purl.oclc.org/ooxml/officeDocument/relationships'
      const MC_NS = 'http://schemas.openxmlformats.org/markup-compatibility/2006'
      const PKG_RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'

      const buildNotesXml = (pNs, aNs, bodyParagraphsXml, extraShapesXml = '') => `<?xml version="1.0" encoding="UTF-8"?>
<p:notes xmlns:p="${pNs}" xmlns:a="${aNs}" xmlns:mc="${MC_NS}">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Slide Image"/><p:cNvSpPr/><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr>
        <p:txBody><a:bodyPr/><a:p><a:r><a:t>IGNORE_SLIDE_IMG</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Notes Body"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>
        <p:txBody><a:bodyPr/>${bodyParagraphsXml}</p:txBody>
      </p:sp>
      ${extraShapesXml}
    </p:spTree>
  </p:cSld>
</p:notes>`

      // 7a. Non-default officeDocument path (deck/main.xml) + percent-encoded notes path + External target ignored.
      {
        const zip = new JSZip()
        zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="${PKG_RELS}">
  <Relationship Id="rId1" Type="${TRANS_R}/officeDocument" Target="/deck/main.xml"/>
</Relationships>`)
        zip.file('deck/main.xml', `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="${TRANS_P}" xmlns:r="${TRANS_R}">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId1"/>
    <p:sldId id="257" r:id="rId2"/>
  </p:sldIdLst>
</p:presentation>`)
        zip.file('deck/_rels/main.xml.rels', `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="${PKG_RELS}">
  <Relationship Id="rId1" Type="${TRANS_R}/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rId2" Type="${TRANS_R}/slide" Target="slides/slide2.xml"/>
</Relationships>`)
        zip.file('deck/slides/_rels/slide1.xml.rels', `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="${PKG_RELS}">
  <Relationship Id="rIdExt" Type="${TRANS_R}/notesSlide" Target="https://example.com/notes.xml" TargetMode="External"/>
  <Relationship Id="rId1" Type="${TRANS_R}/notesSlide" Target="../notes/notes%20slide%201.xml"/>
</Relationships>`)
        zip.file('deck/notes/notes slide 1.xml', buildNotesXml(TRANS_P, TRANS_A, '<a:p><a:r><a:t>Custom deck note 1</a:t></a:r></a:p>'))
        zip.file('deck/slides/_rels/slide2.xml.rels', `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="${PKG_RELS}">
  <Relationship Id="rId1" Type="${TRANS_R}/notesSlide" Target="../notes/notesSlide2.xml"/>
</Relationships>`)
        zip.file('deck/notes/notesSlide2.xml', buildNotesXml(TRANS_P, TRANS_A, '<a:p><a:r><a:t>Custom deck note 2</a:t></a:r></a:p>'))

        const buf = await zip.generateAsync({ type: 'arraybuffer' })
        const notesMap = await readAllSlideNotesFromBuffer(buf)
        assert.ok(notesMap, 'non-default officeDocument path must return a notes Map')
        assert.equal(notesMap.get(0), 'Custom deck note 1')
        assert.equal(notesMap.get(1), 'Custom deck note 2')
      }

      // 7b. Uppercase ZIP entry names (PPT/PRESENTATION.XML, PPT/NOTESSLIDES/NOTESSLIDE1.XML).
      {
        const zip = new JSZip()
        zip.file('_RELS/.RELS', `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="${PKG_RELS}">
  <Relationship Id="rId1" Type="${TRANS_R}/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`)
        zip.file('PPT/PRESENTATION.XML', `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="${TRANS_P}" xmlns:r="${TRANS_R}">
  <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
</p:presentation>`)
        zip.file('PPT/_RELS/PRESENTATION.XML.RELS', `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="${PKG_RELS}">
  <Relationship Id="rId1" Type="${TRANS_R}/slide" Target="slides/slide1.xml"/>
</Relationships>`)
        zip.file('PPT/SLIDES/_RELS/SLIDE1.XML.RELS', `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="${PKG_RELS}">
  <Relationship Id="rId1" Type="${TRANS_R}/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
</Relationships>`)
        zip.file('PPT/NOTESSLIDES/NOTESSLIDE1.XML', buildNotesXml(TRANS_P, TRANS_A, '<a:p><a:r><a:t>Uppercase ZIP note</a:t></a:r></a:p>'))

        const buf = await zip.generateAsync({ type: 'arraybuffer' })
        const notesMap = await readAllSlideNotesFromBuffer(buf)
        assert.ok(notesMap, 'uppercase ZIP entries must resolve case-insensitively')
        assert.equal(notesMap.get(0), 'Uppercase ZIP note')
      }

      // 7c. Strict OOXML with custom relationship prefix (rel:id).
      {
        const zip = new JSZip()
        zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="${PKG_RELS}">
  <Relationship Id="rId1" Type="${STRICT_R}/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`)
        zip.file('ppt/presentation.xml', `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="${STRICT_P}" xmlns:rel="${STRICT_R}">
  <p:sldIdLst>
    <p:sldId id="256" rel:id="rId1"/>
    <p:sldId id="257" rel:id="rId2"/>
  </p:sldIdLst>
</p:presentation>`)
        zip.file('ppt/_rels/presentation.xml.rels', `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="${PKG_RELS}">
  <Relationship Id="rId1" Type="${STRICT_R}/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rId2" Type="${STRICT_R}/slide" Target="slides/slide2.xml"/>
</Relationships>`)
        zip.file('ppt/slides/_rels/slide1.xml.rels', `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="${PKG_RELS}">
  <Relationship Id="rId1" Type="${STRICT_R}/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
</Relationships>`)
        zip.file('ppt/notesSlides/notesSlide1.xml', buildNotesXml(STRICT_P, STRICT_A, '<a:p><a:r><a:t>Strict slide 1</a:t></a:r></a:p>'))
        zip.file('ppt/slides/_rels/slide2.xml.rels', `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="${PKG_RELS}">
  <Relationship Id="rId1" Type="${STRICT_R}/notesSlide" Target="../notesSlides/notesSlide2.xml"/>
</Relationships>`)
        zip.file('ppt/notesSlides/notesSlide2.xml', buildNotesXml(STRICT_P, STRICT_A, '<a:p><a:r><a:t>Strict slide 2</a:t></a:r></a:p>'))

        const buf = await zip.generateAsync({ type: 'arraybuffer' })
        const notesMap = await readAllSlideNotesFromBuffer(buf)
        assert.ok(notesMap, 'Strict OOXML with custom rel:id prefix must return a notes Map')
        assert.equal(notesMap.get(0), 'Strict slide 1')
        assert.equal(notesMap.get(1), 'Strict slide 2')
      }

      // 7d. Text extraction parity with Rust shape_text.rs: single body placeholder, annotation ignored, empty <a:p>, <a:br/>, <a:tab/>, mc:AlternateContent.
      {
        const bodyXml = [
          '<a:p><a:pPr><a:buChar char="*"/></a:pPr><a:r><a:t>Intro</a:t></a:r><a:tab/><a:r><a:t>Tabbed</a:t></a:r><a:br/><a:r><a:t>Line2</a:t></a:r></a:p>',
          '<a:p/>',
          '<a:p><mc:AlternateContent><mc:Choice Requires="p14"><a:r><a:t>ChoiceOnly</a:t></a:r></mc:Choice><mc:Fallback><a:r><a:t>FallbackMustBeSkipped</a:t></a:r></mc:Fallback></mc:AlternateContent></a:p>',
        ].join('')
        const extraAnnotationShape = `
      <p:sp>
        <p:nvSpPr><p:cNvPr id="9" name="Callout Annotation"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:txBody><a:bodyPr/><a:p><a:r><a:t>UNRELATED_ANNOTATION</a:t></a:r></a:p></p:txBody>
      </p:sp>`
        const xml = buildNotesXml(TRANS_P, TRANS_A, bodyXml, extraAnnotationShape)
        const extracted = extractNotesPlainTextFromXml(xml)
        assert.equal(
          extracted,
          'Intro\tTabbed\nLine2\n\nChoiceOnly',
          'notes extraction must keep only body placeholder, preserve empty paragraphs/tabs/breaks, and skip mc:Fallback',
        )
      }

      // 7e. Unresolvable sldId relationships must return null so print controller triggers getSlideNotes fallback.
      {
        const zip = new JSZip()
        zip.file('ppt/presentation.xml', `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="${TRANS_P}" xmlns:r="${TRANS_R}">
  <p:sldIdLst><p:sldId id="256" r:id="rIdMissing"/></p:sldIdLst>
</p:presentation>`)
        zip.file('ppt/_rels/presentation.xml.rels', `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="${PKG_RELS}"/>`)

        const buf = await zip.generateAsync({ type: 'arraybuffer' })
        const notesMap = await readAllSlideNotesFromBuffer(buf)
        assert.equal(notesMap, null, 'unresolvable sldId entries must return null to trigger fallback')
      }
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
