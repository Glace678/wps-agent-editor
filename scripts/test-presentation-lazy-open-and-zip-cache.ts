import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import JSZip from 'jszip'
import { PresentationFileSession } from '../src/lightweight-office/utils/presentation-file-session'
import { formatPresentationBridgeText } from '../src/lightweight-office/utils/presentation-outline'
import {
  createPptxZipXmlReader,
  extractPresentationSlideXml,
  parsePresentationSlideMotion,
} from '../src/lightweight-office/editors/presentation-animation'

function createDomEnv() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  let nextRaf = 1
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    DOMParser: dom.window.DOMParser,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter,
    CSS: { escape: (value: string) => value.replace(/["\\]/g, '\\$&') },
    requestAnimationFrame: () => nextRaf++,
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  return {
    dom,
    cleanup() {
      for (const [key, desc] of originals) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else Reflect.deleteProperty(globalThis, key)
      }
      dom.window.close()
    },
  }
}

async function buildSyntheticDeck(slideCount: number): Promise<ArrayBuffer> {
  const zip = new JSZip()
  const numbers = Array.from({ length: slideCount }, (_, i) => i + 1)
  const od = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const ppt = 'http://schemas.openxmlformats.org/presentationml/2006/main'
  const drawing = 'http://schemas.openxmlformats.org/drawingml/2006/main'
  const rel = (id: string, type: string, target: string) =>
    `<Relationship Id="${id}" Type="${od}/${type}" Target="${target}"/>`
  const relationships = (...links: string[]) =>
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + links.join('') + '</Relationships>'
  const mime = 'application/vnd.openxmlformats-officedocument.presentationml.'
  const override = (path: string, kind: string) =>
    `<Override PartName="/ppt/${path}" ContentType="${mime}${kind}+xml"/>`

  zip.file(
    '[Content_Types].xml',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + [
        override('presentation.xml', 'presentation.main'),
        override('slideMasters/slideMaster1.xml', 'slideMaster'),
        override('slideLayouts/slideLayout1.xml', 'slideLayout'),
        ...numbers.map((i) => override(`slides/slide${i}.xml`, 'slide')),
      ].join('')
      + '</Types>',
  )
  zip.file('_rels/.rels', relationships(rel('doc', 'officeDocument', 'ppt/presentation.xml')))

  const ns = `xmlns:p="${ppt}" xmlns:a="${drawing}" xmlns:r="${od}"`
  zip.file(
    'ppt/presentation.xml',
    `<p:presentation ${ns}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="m"/></p:sldMasterIdLst>`
      + `<p:sldIdLst>${numbers.map((i) => `<p:sldId id="${255 + i}" r:id="s${i}"/>`).join('')}</p:sldIdLst>`
      + `<p:sldSz cx="9144000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
  )
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    relationships(
      rel('m', 'slideMaster', 'slideMasters/slideMaster1.xml'),
      ...numbers.map((i) => rel(`s${i}`, 'slide', `slides/slide${i}.xml`)),
    ),
  )

  const group = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
  const empty = `<p:cSld><p:spTree>${group}</p:spTree></p:cSld>`
  zip.file(
    'ppt/slideMasters/slideMaster1.xml',
    `<p:sldMaster ${ns}>${empty}<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="l"/></p:sldLayoutIdLst></p:sldMaster>`,
  )
  zip.file(
    'ppt/slideMasters/_rels/slideMaster1.xml.rels',
    relationships(rel('l', 'slideLayout', '../slideLayouts/slideLayout1.xml')),
  )
  zip.file('ppt/slideLayouts/slideLayout1.xml', `<p:sldLayout ${ns} type="blank">${empty}</p:sldLayout>`)
  zip.file(
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
    relationships(rel('m', 'slideMaster', '../slideMasters/slideMaster1.xml')),
  )

  const transitionKinds = ['push', 'wipe', 'split', 'cover', 'uncover', 'fade']
  for (const index of numbers) {
    const kind = transitionKinds[(index - 1) % transitionKinds.length]
    const transition = kind === 'fade'
      ? '<p:transition spd="med"><p:fade/></p:transition>'
      : `<p:transition spd="fast"><p:${kind}/></p:transition>`
    const timing = index === 1
      ? '<p:timing><p:tnLst><p:par><p:cTn id="1" nodeType="clickEffect" presetClass="entr"><p:childTnLst><p:set><p:cBhvr><p:tgtEl><p:spTgt spid="3"/></p:tgtEl></p:cBhvr></p:set></p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>'
      : ''
    const titleShape = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="400000" y="300000"/><a:ext cx="6500000" cy="800000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="2800"/><a:t>Slide ${index} Heading</a:t></a:r></a:p></p:txBody></p:sp>`
    const bodyShape = `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="400000" y="1300000"/><a:ext cx="6500000" cy="1200000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="2000"/><a:t>Body text for slide ${index}</a:t></a:r></a:p></p:txBody></p:sp>`
    zip.file(
      `ppt/slides/slide${index}.xml`,
      `<p:sld ${ns}><p:cSld><p:spTree>${group}${titleShape}${bodyShape}</p:spTree></p:cSld>${transition}${timing}</p:sld>`,
    )
    zip.file(
      `ppt/slides/_rels/slide${index}.xml.rels`,
      relationships(rel('l', 'slideLayout', '../slideLayouts/slideLayout1.xml')),
    )
  }

  return zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
}

async function testZipXmlReaderSingleOpenAndGuards() {
  const env = createDomEnv()
  const originalLoadAsync = JSZip.loadAsync
  let loadAsyncCalls = 0
  JSZip.loadAsync = ((...args: Parameters<typeof JSZip.loadAsync>) => {
    loadAsyncCalls += 1
    return originalLoadAsync.apply(JSZip, args)
  }) as typeof JSZip.loadAsync

  try {
    const buffer = await buildSyntheticDeck(10)
    const reader = createPptxZipXmlReader(buffer)

    // Creation must be lazy — zero JSZip.loadAsync calls until first read.
    assert.equal(loadAsyncCalls, 0)

    // Concurrent reads must coalesce into a single JSZip.loadAsync call.
    const [xml0, xml3, xml7] = await Promise.all([
      reader.readSlideXml(0),
      reader.readSlideXml(3),
      reader.readSlideXml(7),
    ])
    assert.equal(loadAsyncCalls, 1)
    assert.match(xml0, /Slide 1 Heading/)
    assert.match(xml3, /Slide 4 Heading/)
    assert.match(xml7, /Slide 8 Heading/)
    assert.equal(parsePresentationSlideMotion(xml0).steps.length, 1)
    assert.equal(parsePresentationSlideMotion(xml0).transition.kind, 'push')
    assert.equal(parsePresentationSlideMotion(xml3).transition.kind, 'cover')

    // Subsequent reads reuse the cached JSZip handle without re-opening.
    const xml9 = await reader.readSlideXml(9)
    assert.match(xml9, /Slide 10 Heading/)
    assert.equal(loadAsyncCalls, 1)

    // Out-of-bounds indices fail closed cleanly.
    assert.equal(await reader.readSlideXml(-1), '')
    assert.equal(await reader.readSlideXml(99), '')
    assert.equal(loadAsyncCalls, 1)

    // Disposal drops internal handles and returns empty strings afterward.
    reader.dispose()
    assert.equal(await reader.readSlideXml(0), '')
    assert.equal(loadAsyncCalls, 1)

    // Oversized input fails closed without touching JSZip.loadAsync.
    const oversizedReader = createPptxZipXmlReader({ byteLength: 100 * 1024 * 1024 + 1 } as ArrayBuffer)
    assert.equal(await oversizedReader.readSlideXml(0), '')
    assert.equal(loadAsyncCalls, 1)
    oversizedReader.dispose()

    // Malformed XML fails closed and caches the null open result so it does not re-parse.
    const badZip = new JSZip()
    badZip.file('ppt/presentation.xml', '<broken><xml')
    badZip.file('ppt/_rels/presentation.xml.rels', '<Relationships/>')
    const badBuf = await badZip.generateAsync({ type: 'arraybuffer' })
    const badReader = createPptxZipXmlReader(badBuf)
    assert.equal(await badReader.readSlideXml(0), '')
    assert.equal(loadAsyncCalls, 2)
    assert.equal(await badReader.readSlideXml(1), '')
    assert.equal(loadAsyncCalls, 2)
    badReader.dispose()

    // Per-slide XML size cap (> 5 MiB) fails closed.
    const bigSlideZip = new JSZip()
    bigSlideZip.file(
      'ppt/presentation.xml',
      '<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
    )
    bigSlideZip.file(
      'ppt/_rels/presentation.xml.rels',
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>',
    )
    bigSlideZip.file('ppt/slides/slide1.xml', `<p:sld>${'x'.repeat(5 * 1024 * 1024 + 10)}</p:sld>`)
    const bigSlideBuf = await bigSlideZip.generateAsync({ type: 'arraybuffer' })
    const bigSlideReader = createPptxZipXmlReader(bigSlideBuf)
    assert.equal(await bigSlideReader.readSlideXml(0), '')
    bigSlideReader.dispose()

    // extractPresentationSlideXml remains backwards-compatible.
    const batch = await extractPresentationSlideXml(buffer, [0, 2])
    assert.equal(batch.length, 10)
    assert.match(batch[0], /Slide 1 Heading/)
    assert.equal(batch[1], '')
    assert.match(batch[2], /Slide 3 Heading/)
  } finally {
    JSZip.loadAsync = originalLoadAsync
    env.cleanup()
  }
}

async function testUsePresentationSlidesLazyOpenAndZipCache() {
  const env = createDomEnv()
  const originalLoadAsync = JSZip.loadAsync
  let loadAsyncCalls = 0
  JSZip.loadAsync = ((...args: Parameters<typeof JSZip.loadAsync>) => {
    loadAsyncCalls += 1
    return originalLoadAsync.apply(JSZip, args)
  }) as typeof JSZip.loadAsync

  try {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { documentBridge } = await import('../src/lightweight-office/agent/document-bridge')
    const { usePresentationSlides } = await import('../src/lightweight-office/editors/use-presentation-slides')

    const deckBuffer = await buildSyntheticDeck(12)
    const file = new PresentationFileSession('/mock/lazy-12-slides.pptx')
    file.bytes = deckBuffer
    const isPresentingRef = { current: false }
    let latest!: ReturnType<typeof usePresentationSlides>

    function Harness() {
      latest = usePresentationSlides({
        file,
        contentRevision: 0,
        retryToken: 0,
        isPresentingRef,
      })
      return createElement('div', { ref: latest.slideHostRef })
    }

    const container = document.getElementById('root')!
    const root = createRoot(container)
    await act(async () => {
      root.render(createElement(Harness))
    })

    // Wait for async PptxViewer.open() to finish.
    const deadline = Date.now() + 10_000
    while (latest.loading && Date.now() < deadline) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 15))
      })
    }

    assert.equal(latest.loading, false)
    assert.equal(latest.loadError, null)
    assert.equal(latest.slideCount, 12)
    assert.ok(latest.viewer, 'Expected PptxViewer instance after open')

    const slides = latest.viewer.presentationData?.slides ?? []
    assert.equal(slides.length, 12)
    // Only slide 0 should be materialized on open; unvisited slides must stay lazy.
    assert.equal((slides[0] as { nodesMaterialized?: boolean }).nodesMaterialized, true)
    for (let i = 1; i < slides.length; i += 1) {
      assert.equal(
        (slides[i] as { nodesMaterialized?: boolean }).nodesMaterialized,
        false,
        `Slide ${i} must remain unmaterialized after initial open`,
      )
    }

    const loadAsyncAfterOpen = loadAsyncCalls

    // Wait past the old 120ms/400ms idle timer window: no background JSZip re-parse may fire.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450))
    })
    assert.equal(
      loadAsyncCalls,
      loadAsyncAfterOpen,
      'Normal view mode must not trigger a delayed JSZip.loadAsync re-parse after open',
    )

    // Navigating slides in normal view mode must not invoke JSZip.loadAsync either,
    // and unvisited slides remain unmaterialized.
    await act(async () => {
      await latest.goToSlide(1)
      await latest.goToSlide(2)
    })
    assert.equal(latest.currentSlide, 2)
    assert.equal(loadAsyncCalls, loadAsyncAfterOpen)
    for (let i = 3; i < slides.length; i += 1) {
      assert.equal(
        (slides[i] as { nodesMaterialized?: boolean }).nodesMaterialized,
        false,
        `Unvisited slide ${i} must stay lazy during normal navigation`,
      )
    }

    // Agent read via documentBridge lazily generates the outline with identical formatted output.
    const bridgeRead = await documentBridge.execute({ action: 'readDocument' }) as {
      success: boolean
      content: string
    }
    assert.equal(bridgeRead.success, true)
    assert.equal(bridgeRead.content, formatPresentationBridgeText(latest.viewer.presentationData))
    assert.match(bridgeRead.content, /\[Presentation: 12 slides\]/)
    assert.match(bridgeRead.content, /Slide 1 Heading/)
    assert.match(bridgeRead.content, /Slide 12 Heading/)
    assert.equal(loadAsyncCalls, loadAsyncAfterOpen)

    // Entering presentation mode and navigating across 8 slides (> LRU cap) must open JSZip at most once.
    isPresentingRef.current = true
    await act(async () => {
      latest.prepareSlideRuntime(latest.viewer!, 2, true)
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    assert.equal(loadAsyncCalls, loadAsyncAfterOpen + 1)

    for (const targetSlide of [3, 4, 5, 6, 7, 8, 9, 10]) {
      await act(async () => {
        await latest.goToSlide(targetSlide)
      })
    }
    assert.equal(latest.currentSlide, 10)
    assert.equal(
      loadAsyncCalls,
      loadAsyncAfterOpen + 1,
      'Multi-slide navigation in presentation mode must reuse one cached PptxZipXmlReader',
    )

    // Unmount disposes the viewer, reader, and clears documentBridge.
    await act(async () => {
      root.unmount()
    })
    assert.equal(latest.viewerRef.current, null)
    assert.equal(documentBridge.getState().kind, 'none')
    assert.equal(documentBridge.getState().filePath, null)
  } finally {
    JSZip.loadAsync = originalLoadAsync
    env.cleanup()
  }
}

async function buildSyntheticDeckWithMedia(slideCount: number, mediaCount: number): Promise<ArrayBuffer> {
  const baseBuffer = await buildSyntheticDeck(slideCount)
  const zip = await JSZip.loadAsync(baseBuffer)
  for (let i = 1; i <= mediaCount; i += 1) {
    zip.file(`ppt/media/image${i}.bin`, new Uint8Array(4096).fill(i & 0xff))
  }
  zip.file(
    'ppt/charts/chart1.xml',
    '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/>',
  )
  zip.file('ppt/embeddings/oleObject1.bin', new Uint8Array(2048).fill(0x5a))
  return zip.generateAsync({ type: 'arraybuffer', compression: 'STORE' })
}

async function testZipXmlReaderPrunesNonSlideMediaAndHandlesInFlightDispose() {
  const env = createDomEnv()
  const buffer = await buildSyntheticDeckWithMedia(6, 4)
  const originalLoadAsync = JSZip.loadAsync
  const capturedZips: JSZip[] = []
  JSZip.loadAsync = (async (...args: Parameters<typeof JSZip.loadAsync>) => {
    const zip = await originalLoadAsync.apply(JSZip, args)
    capturedZips.push(zip)
    return zip
  }) as typeof JSZip.loadAsync

  try {
    const reader = createPptxZipXmlReader(buffer)

    const xml0 = await reader.readSlideXml(0)
    assert.match(xml0, /Slide 1 Heading/)
    assert.equal(parsePresentationSlideMotion(xml0).steps.length, 1)
    assert.equal(capturedZips.length, 1)

    const remainingEntries = Object.keys(capturedZips[0].files).sort()
    const expectedSlideEntries = [1, 2, 3, 4, 5, 6].map((index) => `ppt/slides/slide${index}.xml`)
    assert.deepEqual(
      remainingEntries,
      expectedSlideEntries,
      'Opened JSZip must prune all ppt/media/* and non-slide entries immediately after resolving slidePaths',
    )
    assert.equal(
      remainingEntries.filter((name) => name.startsWith('ppt/media/')).length,
      0,
      'No ppt/media/* entry may remain retained in reader zip',
    )

    // All slides remain readable after pruning.
    for (let i = 0; i < 6; i += 1) {
      const slideXml = await reader.readSlideXml(i)
      assert.match(slideXml, new RegExp(`Slide ${i + 1} Heading`))
    }
    const batch = await reader.readSlideXmlBatch([0, 5])
    assert.equal(batch.length, 6)
    assert.match(batch[0], /Slide 1 Heading/)
    assert.match(batch[5], /Slide 6 Heading/)
    reader.dispose()

    // In-flight dispose during ensureOpen must discard loaded zip entries and return empty string.
    let resolveDeferred!: (zip: JSZip) => void
    const deferredZip = await originalLoadAsync.call(JSZip, buffer)
    JSZip.loadAsync = (() => new Promise<JSZip>((resolve) => {
      resolveDeferred = resolve
    })) as typeof JSZip.loadAsync

    const racingReader = createPptxZipXmlReader(buffer)
    const pendingRead = racingReader.readSlideXml(0)
    racingReader.dispose()
    resolveDeferred(deferredZip)
    const racedResult = await pendingRead
    assert.equal(racedResult, '')
    assert.equal(
      Object.keys(deferredZip.files).length,
      0,
      'Disposing reader during in-flight ensureOpen must clear temporary JSZip entries',
    )
  } finally {
    JSZip.loadAsync = originalLoadAsync
    env.cleanup()
  }
}

async function testPresentationExitReleasesReaderAndReentersCleanly() {
  const env = createDomEnv()
  const deckBuffer = await buildSyntheticDeckWithMedia(8, 3)
  const originalLoadAsync = JSZip.loadAsync
  let loadAsyncCalls = 0
  const capturedZips: JSZip[] = []
  JSZip.loadAsync = (async (...args: Parameters<typeof JSZip.loadAsync>) => {
    loadAsyncCalls += 1
    const zip = await originalLoadAsync.apply(JSZip, args)
    capturedZips.push(zip)
    return zip
  }) as typeof JSZip.loadAsync

  try {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { usePresentationSlides } = await import('../src/lightweight-office/editors/use-presentation-slides')

    const file = new PresentationFileSession('/mock/exit-release-8-slides.pptx')
    file.bytes = deckBuffer
    const isPresentingRef = { current: false }
    let latest!: ReturnType<typeof usePresentationSlides>

    function Harness() {
      latest = usePresentationSlides({
        file,
        contentRevision: 0,
        retryToken: 0,
        isPresentingRef,
      })
      return createElement('div', { ref: latest.slideHostRef })
    }

    const container = document.getElementById('root')!
    const root = createRoot(container)
    await act(async () => {
      root.render(createElement(Harness))
    })

    const deadline = Date.now() + 10_000
    while (latest.loading && Date.now() < deadline) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 15))
      })
    }
    assert.equal(latest.loading, false)
    assert.ok(latest.viewer)

    const loadAsyncAfterOpen = loadAsyncCalls

    // First presentation session: lazily creates and prunes reader.
    isPresentingRef.current = true
    await act(async () => {
      latest.prepareSlideRuntime(latest.viewer!, 0, true)
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    assert.equal(loadAsyncCalls, loadAsyncAfterOpen + 1)
    const firstReaderZip = capturedZips[capturedZips.length - 1]
    assert.equal(
      Object.keys(firstReaderZip.files).filter((name) => name.startsWith('ppt/media/')).length,
      0,
      'Presentation reader must not retain ppt/media/* entries during slideshow',
    )

    // Exit presentation mode: release reader and slide XML cache.
    isPresentingRef.current = false
    await act(async () => {
      latest.releasePresentationXmlReader()
      latest.prepareSlideRuntime(latest.viewer!, 0, false)
      await latest.goToSlide(1)
    })
    assert.equal(
      loadAsyncCalls,
      loadAsyncAfterOpen + 1,
      'Normal navigation after exiting presentation must not reopen zip XML reader',
    )

    // Re-enter presentation mode: lazily rebuilds reader from file.bytes and reloads slide 0 animation XML.
    isPresentingRef.current = true
    await act(async () => {
      await latest.goToSlide(0)
      latest.prepareSlideRuntime(latest.viewer!, 0, true)
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    assert.equal(
      loadAsyncCalls,
      loadAsyncAfterOpen + 2,
      'Re-entering presentation after exit release must lazily rebuild PptxZipXmlReader once',
    )
    const rebuiltReaderZip = capturedZips[capturedZips.length - 1]
    assert.equal(
      Object.keys(rebuiltReaderZip.files).filter((name) => name.startsWith('ppt/media/')).length,
      0,
      'Rebuilt presentation reader must also prune ppt/media/* entries',
    )
    assert.equal(
      latest.slideHostRef.current?.querySelectorAll('.presentation-animation-target--pending').length,
      1,
      'Slide 0 entrance animation must still be prepared after exiting and re-entering presentation mode',
    )

    // Navigating further in the second session reuses the rebuilt reader without re-opening.
    await act(async () => {
      await latest.goToSlide(2)
      await latest.goToSlide(3)
    })
    assert.equal(loadAsyncCalls, loadAsyncAfterOpen + 2)

    await act(async () => {
      root.unmount()
    })
  } finally {
    JSZip.loadAsync = originalLoadAsync
    env.cleanup()
  }
}

async function main() {
  await testZipXmlReaderSingleOpenAndGuards()
  await testUsePresentationSlidesLazyOpenAndZipCache()
  await testZipXmlReaderPrunesNonSlideMediaAndHandlesInFlightDispose()
  await testPresentationExitReleasesReaderAndReentersCleanly()
  console.log('Presentation lazy open and cached ZIP XML reader regressions passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
