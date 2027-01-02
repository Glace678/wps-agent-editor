import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import JSZip from 'jszip'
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
    DOMParser: dom.window.DOMParser,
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

    await harness.unmount()
    file.close()

    await runNotesPreloadBoundsTests()

    console.log('presentation notes pane: ok')
  } finally {
    cleanup()
  }
}

function buildNotesXml(bodyText) {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">',
    '  <p:cSld><p:spTree><p:sp>',
    '    <p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>',
    `    <p:txBody><a:p><a:r><a:t>${bodyText}</a:t></a:r></a:p></p:txBody>`,
    '  </p:sp></p:spTree></p:cSld>',
    '</p:notes>',
  ].join('')
}

function buildSlideRelsXml(notesTarget) {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    `  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="${notesTarget}"/>`,
    '</Relationships>',
  ].join('')
}

async function buildPptxBuffer({ slideRIds, presRels, extraFiles, compression = 'DEFLATE' }) {
  const zip = new JSZip()
  const sldIdXml = slideRIds
    .map((rId, idx) => `<p:sldId id="${256 + idx}" r:id="${rId}"/>`)
    .join('')
  zip.file(
    'ppt/presentation.xml',
    [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
      `  <p:sldIdLst>${sldIdXml}</p:sldIdLst>`,
      '</p:presentation>',
    ].join(''),
    { compression },
  )
  const presRelsXml = presRels
    .map(
      ({ id, target }) =>
        `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="${target}"/>`,
    )
    .join('')
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      presRelsXml,
      '</Relationships>',
    ].join(''),
    { compression },
  )
  for (const [entryPath, content] of Object.entries(extraFiles)) {
    zip.file(entryPath, content, { compression })
  }
  const uint8 = await zip.generateAsync({ type: 'uint8array', compression })
  return uint8.buffer.slice(uint8.byteOffset, uint8.byteOffset + uint8.byteLength)
}

function spoofCentralDirectoryUncompressedSize(buffer, targetEntryName, fakeUncompressedSize) {
  const copy = new Uint8Array(buffer.slice(0))
  const view = new DataView(copy.buffer)
  const decoder = new TextDecoder('utf-8')
  let eocdOffset = -1
  for (let pos = copy.byteLength - 22; pos >= 0; pos -= 1) {
    if (view.getUint32(pos, true) === 0x06054b50 && pos + 22 + view.getUint16(pos + 20, true) === copy.byteLength) {
      eocdOffset = pos
      break
    }
  }
  assert.ok(eocdOffset >= 0, 'test helper must find ZIP EOCD')
  const cdSize = view.getUint32(eocdOffset + 12, true)
  const cdOffset = view.getUint32(eocdOffset + 16, true)
  let cursor = cdOffset
  const cdEnd = cdOffset + cdSize
  let patched = false
  while (cursor < cdEnd) {
    assert.equal(view.getUint32(cursor, true), 0x02014b50)
    const nameLen = view.getUint16(cursor + 28, true)
    const extraLen = view.getUint16(cursor + 30, true)
    const commentLen = view.getUint16(cursor + 32, true)
    const name = decoder.decode(copy.subarray(cursor + 46, cursor + 46 + nameLen))
    if (name === targetEntryName) {
      view.setUint32(cursor + 24, fakeUncompressedSize, true)
      patched = true
    }
    cursor += 46 + nameLen + extraLen + commentLen
  }
  assert.ok(patched, `test helper must patch central directory entry for ${targetEntryName}`)
  return copy.buffer
}

async function runNotesPreloadBoundsTests() {
  const {
    MAX_NOTES_SLIDES,
    MAX_NOTES_TOTAL_DECOMPRESSED_BYTES,
    MAX_NOTES_XML_ENTRY_BYTES,
    readAllSlideNotesFromBuffer,
  } = await import('../src/lightweight-office/editors/PresentationNotesPane.tsx')

  const originalWarn = console.warn
  const warnings = []
  console.warn = (...args) => {
    warnings.push(args.map(String).join(' '))
  }

  try {
    // A. Normal multi-slide PPTX (with notes, without notes, relative & absolute target paths).
    const normalPptx = await buildPptxBuffer({
      slideRIds: ['rId1', 'rId2', 'rId3'],
      presRels: [
        { id: 'rId1', target: 'slides/slide1.xml' },
        { id: 'rId2', target: 'slides/slide2.xml' },
        { id: 'rId3', target: '/ppt/slides/slide3.xml' },
      ],
      extraFiles: {
        'ppt/slides/_rels/slide1.xml.rels': buildSlideRelsXml('../notesSlides/notesSlide1.xml'),
        'ppt/slides/_rels/slide3.xml.rels': buildSlideRelsXml('/ppt/notesSlides/notesSlide3.xml'),
        'ppt/notesSlides/notesSlide1.xml': buildNotesXml('First slide notes'),
        'ppt/notesSlides/notesSlide3.xml': buildNotesXml('Third slide notes'),
      },
    })
    const normalNotes = await readAllSlideNotesFromBuffer(normalPptx)
    assert.ok(normalNotes instanceof Map, 'normal PPTX must return notes Map')
    assert.equal(normalNotes.get(0), 'First slide notes')
    assert.equal(normalNotes.get(1), '')
    assert.equal(normalNotes.get(2), 'Third slide notes')

    // Verify preloadAllNotes returns the same notes when wired to a PresentationFileSession.
    const preloadFile = new PresentationFileSession('/tmp/preload-normal.pptx')
    preloadFile.open()
    preloadFile.bytes = normalPptx
    const preloadHarness = await mountHarness({
      file: preloadFile,
      viewerReady: false,
      contentRevision: 0,
      currentSlide: 0,
      slideCount: 3,
      loading: false,
      isPresenting: false,
      inspectSlide: async () => null,
      executeEditOperation: async () => null,
    })
    const preloadedNormal = await preloadHarness.getNotes().preloadAllNotes()
    assert.ok(preloadedNormal instanceof Map, 'preloadAllNotes must return Map for valid PPTX')
    assert.equal(preloadedNormal.get(0), 'First slide notes')
    assert.equal(preloadedNormal.get(1), '')
    assert.equal(preloadedNormal.get(2), 'Third slide notes')

    // B. 500x fan-out deduplication PPTX: 500 sldIds pointing to the same ~200 KiB notesSlide1.xml
    // via both duplicate slide refs and alternate relative/absolute notes paths.
    const largeNoteBody = 'N'.repeat(200 * 1024)
    const fanoutSlideRIds = Array.from({ length: 500 }, (_, idx) => (idx === 499 ? 'rId2' : 'rId1'))
    const fanoutPptx = await buildPptxBuffer({
      slideRIds: fanoutSlideRIds,
      presRels: [
        { id: 'rId1', target: 'slides/slide1.xml' },
        { id: 'rId2', target: 'slides/slide2.xml' },
      ],
      extraFiles: {
        'ppt/slides/_rels/slide1.xml.rels': buildSlideRelsXml('../notesSlides/notesSlide1.xml'),
        'ppt/slides/_rels/slide2.xml.rels': buildSlideRelsXml('/ppt/notesSlides/../notesSlides/notesSlide1.xml'),
        'ppt/notesSlides/notesSlide1.xml': buildNotesXml(largeNoteBody),
      },
    })
    assert.ok(
      fanoutPptx.byteLength < 10 * 1024,
      `fan-out PPTX fixture should be compact (< 10 KiB), got ${fanoutPptx.byteLength} bytes`,
    )

    let notesXmlParseCount = 0
    let slide1RelsParseCount = 0
    let slide2RelsParseCount = 0
    const origParseFromString = globalThis.DOMParser.prototype.parseFromString
    globalThis.DOMParser.prototype.parseFromString = function patchedParseFromString(str, type) {
      if (typeof str === 'string' && str.includes('<p:notes ')) notesXmlParseCount += 1
      if (typeof str === 'string' && str.includes('Target="../notesSlides/notesSlide1.xml"')) slide1RelsParseCount += 1
      if (typeof str === 'string' && str.includes('Target="/ppt/notesSlides/../notesSlides/notesSlide1.xml"')) slide2RelsParseCount += 1
      return origParseFromString.call(this, str, type)
    }
    try {
      const startMs = Date.now()
      const fanoutNotes = await readAllSlideNotesFromBuffer(fanoutPptx)
      const elapsedMs = Date.now() - startMs
      assert.ok(fanoutNotes instanceof Map, '500x fan-out PPTX within slide limit must succeed via dedupe cache')
      assert.equal(fanoutNotes.size, 500)
      assert.equal(fanoutNotes.get(0), largeNoteBody)
      assert.equal(fanoutNotes.get(498), largeNoteBody)
      assert.equal(fanoutNotes.get(499), largeNoteBody)
      assert.equal(notesXmlParseCount, 1, 'deduplicated notesSlide1.xml must be parsed only once')
      assert.equal(slide1RelsParseCount, 1, 'deduplicated slide1.xml.rels must be parsed only once')
      assert.equal(slide2RelsParseCount, 1, 'slide2.xml.rels must be parsed only once')
      assert.ok(elapsedMs < 5_000, `500x fan-out preload should finish quickly, took ${elapsedMs}ms`)
    } finally {
      globalThis.DOMParser.prototype.parseFromString = origParseFromString
    }

    // C1. Invalid/corrupt ZIP fails validateXlsxZipArchive and safely returns null.
    const invalidBuffer = new Uint8Array([1, 2, 3, 4]).buffer
    assert.equal(await readAllSlideNotesFromBuffer(invalidBuffer), null)
    preloadFile.bytes = invalidBuffer
    assert.equal(await preloadHarness.getNotes().preloadAllNotes(), null)

    // C2. Slide count exceeding MAX_NOTES_SLIDES safely returns null.
    const tooManySlidesPptx = await buildPptxBuffer({
      slideRIds: Array.from({ length: MAX_NOTES_SLIDES + 1 }, () => 'rId1'),
      presRels: [{ id: 'rId1', target: 'slides/slide1.xml' }],
      extraFiles: {
        'ppt/slides/_rels/slide1.xml.rels': buildSlideRelsXml('../notesSlides/notesSlide1.xml'),
        'ppt/notesSlides/notesSlide1.xml': buildNotesXml('ok'),
      },
    })
    assert.equal(await readAllSlideNotesFromBuffer(tooManySlidesPptx), null)
    preloadFile.bytes = tooManySlidesPptx
    assert.equal(await preloadHarness.getNotes().preloadAllNotes(), null)

    // C3. Single XML entry exceeding MAX_NOTES_XML_ENTRY_BYTES (STORE passes validateXlsxZipArchive) returns null.
    const oversizedSingleBody = 'X'.repeat(MAX_NOTES_XML_ENTRY_BYTES + 1024)
    const oversizedEntryPptx = await buildPptxBuffer({
      slideRIds: ['rId1'],
      presRels: [{ id: 'rId1', target: 'slides/slide1.xml' }],
      extraFiles: {
        'ppt/slides/_rels/slide1.xml.rels': buildSlideRelsXml('../notesSlides/notesSlide1.xml'),
        'ppt/notesSlides/notesSlide1.xml': buildNotesXml(oversizedSingleBody),
      },
      compression: 'STORE',
    })
    assert.equal(await readAllSlideNotesFromBuffer(oversizedEntryPptx), null)
    preloadFile.bytes = oversizedEntryPptx
    assert.equal(await preloadHarness.getNotes().preloadAllNotes(), null)

    // C4. Spoofed central directory uncompressed size (passes validateXlsxZipArchive, caught by streaming bound).
    const spoofedSourcePptx = await buildPptxBuffer({
      slideRIds: ['rId1'],
      presRels: [{ id: 'rId1', target: 'slides/slide1.xml' }],
      extraFiles: {
        'ppt/slides/_rels/slide1.xml.rels': buildSlideRelsXml('../notesSlides/notesSlide1.xml'),
        'ppt/notesSlides/notesSlide1.xml': buildNotesXml(oversizedSingleBody),
      },
      compression: 'DEFLATE',
    })
    const spoofedPptx = spoofCentralDirectoryUncompressedSize(
      spoofedSourcePptx,
      'ppt/notesSlides/notesSlide1.xml',
      64,
    )
    assert.equal(await readAllSlideNotesFromBuffer(spoofedPptx), null)
    preloadFile.bytes = spoofedPptx
    assert.equal(await preloadHarness.getNotes().preloadAllNotes(), null)

    // C5. Cumulative decompressed bytes across distinct notes XMLs exceeding MAX_NOTES_TOTAL_DECOMPRESSED_BYTES returns null.
    const perSlideSize = Math.floor(MAX_NOTES_XML_ENTRY_BYTES * 0.9)
    const distinctSlideCount = Math.ceil(MAX_NOTES_TOTAL_DECOMPRESSED_BYTES / perSlideSize) + 1
    const cumulativeSlideRIds = []
    const cumulativePresRels = []
    const cumulativeExtraFiles = {}
    const chunkBody = 'C'.repeat(perSlideSize)
    for (let i = 1; i <= distinctSlideCount; i += 1) {
      cumulativeSlideRIds.push(`rId${i}`)
      cumulativePresRels.push({ id: `rId${i}`, target: `slides/slide${i}.xml` })
      cumulativeExtraFiles[`ppt/slides/_rels/slide${i}.xml.rels`] = buildSlideRelsXml(`../notesSlides/notesSlide${i}.xml`)
      cumulativeExtraFiles[`ppt/notesSlides/notesSlide${i}.xml`] = buildNotesXml(chunkBody)
    }
    const cumulativeOverLimitPptx = await buildPptxBuffer({
      slideRIds: cumulativeSlideRIds,
      presRels: cumulativePresRels,
      extraFiles: cumulativeExtraFiles,
      compression: 'STORE',
    })
    assert.equal(await readAllSlideNotesFromBuffer(cumulativeOverLimitPptx), null)
    preloadFile.bytes = cumulativeOverLimitPptx
    assert.equal(await preloadHarness.getNotes().preloadAllNotes(), null)

    assert.ok(warnings.length > 0, 'bounds rejections should emit diagnostic console.warn messages')

    await preloadHarness.unmount()
    preloadFile.close()
  } finally {
    console.warn = originalWarn
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
