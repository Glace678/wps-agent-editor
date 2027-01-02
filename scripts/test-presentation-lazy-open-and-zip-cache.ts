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

async function testZipXmlReaderOpcStrictOoxmlAndReorderRegressions() {
  const env = createDomEnv()
  try {
    const transNs = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
    const strictNs = 'http://purl.oclc.org/ooxml/officeDocument/relationships'
    const pkgRelsNs = 'http://schemas.openxmlformats.org/package/2006/relationships'
    const pmlNs = 'http://schemas.openxmlformats.org/presentationml/2006/main'
    const strictPmlNs = 'http://purl.oclc.org/ooxml/presentationml/main'

    // 1. Non-default main document path resolved via OPC _rels/.rels.
    {
      const zip = new JSZip()
      zip.file(
        '_rels/.rels',
        `<?xml version="1.0"?><Relationships xmlns="${pkgRelsNs}">`
          + `<Relationship Id="rExt" Type="${transNs}/officeDocument" Target="https://example.invalid/doc.xml" TargetMode="External"/>`
          + `<Relationship Id="rDoc" Type="${transNs}/officeDocument" Target="/presentation/presentation.xml"/>`
          + '</Relationships>',
      )
      zip.file(
        'presentation/presentation.xml',
        `<?xml version="1.0"?><p:presentation xmlns:p="${pmlNs}" xmlns:r="${transNs}">`
          + '<p:sldIdLst><p:sldId id="256" r:id="rSlide1"/></p:sldIdLst></p:presentation>',
      )
      zip.file(
        'presentation/_rels/presentation.xml.rels',
        `<?xml version="1.0"?><Relationships xmlns="${pkgRelsNs}">`
          + `<Relationship Id="rSlide1" Type="${transNs}/slide" Target="slides/slide1.xml"/>`
          + '</Relationships>',
      )
      zip.file(
        'presentation/slides/slide1.xml',
        `<p:sld xmlns:p="${pmlNs}"><p:cSld/><p:transition spd="fast"><p:wipe/></p:transition></p:sld>`,
      )
      const reader = createPptxZipXmlReader(await zip.generateAsync({ type: 'arraybuffer' }))
      const xml0 = await reader.readSlideXml(0)
      assert.match(xml0, /<p:wipe\/>/)
      assert.equal(parsePresentationSlideMotion(xml0).transition.kind, 'wipe')
      reader.dispose()
    }

    // 2. Uppercase and case-mismatched ZIP paths vs .rels targets.
    {
      const zip = new JSZip()
      zip.file(
        '_RELS/.RELS',
        `<?xml version="1.0"?><Relationships xmlns="${pkgRelsNs}">`
          + `<Relationship Id="rDoc" Type="${transNs}/officeDocument" Target="PPT/presentation.xml"/>`
          + '</Relationships>',
      )
      zip.file(
        'PPT/Presentation.xml',
        `<?xml version="1.0"?><p:presentation xmlns:p="${pmlNs}" xmlns:r="${transNs}">`
          + '<p:sldIdLst><p:sldId id="256" r:id="rSlide1"/></p:sldIdLst></p:presentation>',
      )
      zip.file(
        'PPT/_RELS/Presentation.xml.rels',
        `<?xml version="1.0"?><Relationships xmlns="${pkgRelsNs}">`
          + `<Relationship Id="rSlide1" Type="${transNs}/slide" Target="slides/slide1.xml"/>`
          + '</Relationships>',
      )
      zip.file(
        'ppt/Slides/Slide1.xml',
        `<p:sld xmlns:p="${pmlNs}"><p:cSld/><p:transition spd="slow"><p:split/></p:transition></p:sld>`,
      )
      const reader = createPptxZipXmlReader(await zip.generateAsync({ type: 'arraybuffer' }))
      const xml0 = await reader.readSlideXml(0)
      assert.match(xml0, /<p:split\/>/)
      assert.equal(parsePresentationSlideMotion(xml0).transition.kind, 'split')
      const batch = await reader.readSlideXmlBatch([0])
      assert.equal(batch.length, 1)
      assert.match(batch[0], /<p:split\/>/)
      reader.dispose()
    }

    // 3. Strict OOXML namespace with rel:id prefix and reordered <p:sldIdLst> (slide2 before slide1).
    {
      const zip = new JSZip()
      zip.file(
        '_rels/.rels',
        `<?xml version="1.0"?><Relationships xmlns="${pkgRelsNs}">`
          + `<Relationship Id="rDoc" Type="${strictNs}/officeDocument" Target="ppt/presentation.xml"/>`
          + '</Relationships>',
      )
      zip.file(
        'ppt/presentation.xml',
        `<?xml version="1.0"?><p:presentation xmlns:p="${strictPmlNs}" xmlns:rel="${strictNs}">`
          + '<p:sldIdLst><p:sldId id="256" rel:id="rId2"/><p:sldId id="257" rel:id="rId1"/></p:sldIdLst></p:presentation>',
      )
      zip.file(
        'ppt/_rels/presentation.xml.rels',
        `<?xml version="1.0"?><Relationships xmlns="${pkgRelsNs}">`
          + `<Relationship Id="256" Type="${strictNs}/slide" Target="slides/slide1.xml"/>`
          + `<Relationship Id="rId1" Type="${strictNs}/slide" Target="slides/slide1.xml"/>`
          + `<Relationship Id="rId2" Type="${strictNs}/slide" Target="slides/slide2.xml"/>`
          + '</Relationships>',
      )
      zip.file(
        'ppt/slides/slide1.xml',
        `<p:sld xmlns:p="${strictPmlNs}"><p:cSld/><p:transition spd="fast"><p:push/></p:transition></p:sld>`,
      )
      zip.file(
        'ppt/slides/slide2.xml',
        `<p:sld xmlns:p="${strictPmlNs}"><p:cSld/><p:transition spd="med"><p:fade/></p:transition></p:sld>`,
      )
      const reader = createPptxZipXmlReader(await zip.generateAsync({ type: 'arraybuffer' }))
      const xml0 = await reader.readSlideXml(0)
      const xml1 = await reader.readSlideXml(1)
      assert.match(xml0, /<p:fade\/>/)
      assert.match(xml1, /<p:push\/>/)
      assert.equal(parsePresentationSlideMotion(xml0).transition.kind, 'fade')
      assert.equal(parsePresentationSlideMotion(xml1).transition.kind, 'push')
      reader.dispose()
    }

    // 4. Present <p:sldIdLst> with missing/external relationships must return '' without numeric fallback or index shift.
    {
      const zip = new JSZip()
      zip.file(
        'ppt/presentation.xml',
        `<?xml version="1.0"?><p:presentation xmlns:p="${pmlNs}" xmlns:r="${transNs}">`
          + '<p:sldIdLst>'
          + '<p:sldId id="256" r:id="rMissing"/>'
          + '<p:sldId id="257" r:id="rExternal"/>'
          + '<p:sldId id="258" r:id="rValid"/>'
          + '</p:sldIdLst></p:presentation>',
      )
      zip.file(
        'ppt/_rels/presentation.xml.rels',
        `<?xml version="1.0"?><Relationships xmlns="${pkgRelsNs}">`
          + `<Relationship Id="rExternal" Type="${transNs}/slide" Target="https://example.invalid/slide.xml" TargetMode="External"/>`
          + `<Relationship Id="rValid" Type="${transNs}/slide" Target="slides/slide3.xml"/>`
          + '</Relationships>',
      )
      zip.file('ppt/slides/slide1.xml', `<p:sld xmlns:p="${pmlNs}"><p:cSld/><p:transition><p:wipe/></p:transition></p:sld>`)
      zip.file('ppt/slides/slide2.xml', `<p:sld xmlns:p="${pmlNs}"><p:cSld/><p:transition><p:push/></p:transition></p:sld>`)
      zip.file('ppt/slides/slide3.xml', `<p:sld xmlns:p="${pmlNs}"><p:cSld/><p:transition><p:cover/></p:transition></p:sld>`)
      const reader = createPptxZipXmlReader(await zip.generateAsync({ type: 'arraybuffer' }))
      assert.equal(await reader.readSlideXml(0), '')
      assert.equal(await reader.readSlideXml(1), '')
      const xml2 = await reader.readSlideXml(2)
      assert.match(xml2, /<p:cover\/>/)
      const batch = await reader.readSlideXmlBatch()
      assert.equal(batch.length, 3)
      assert.equal(batch[0], '')
      assert.equal(batch[1], '')
      assert.match(batch[2], /<p:cover\/>/)
      reader.dispose()
    }

    // 5. Empty <p:sldIdLst/> must return empty list rather than falling back to filename numeric order.
    {
      const zip = new JSZip()
      zip.file(
        'ppt/presentation.xml',
        `<?xml version="1.0"?><p:presentation xmlns:p="${pmlNs}" xmlns:r="${transNs}"><p:sldIdLst/></p:presentation>`,
      )
      zip.file(
        'ppt/_rels/presentation.xml.rels',
        `<?xml version="1.0"?><Relationships xmlns="${pkgRelsNs}"/>`,
      )
      zip.file('ppt/slides/slide1.xml', `<p:sld xmlns:p="${pmlNs}"><p:cSld/></p:sld>`)
      const reader = createPptxZipXmlReader(await zip.generateAsync({ type: 'arraybuffer' }))
      assert.equal(await reader.readSlideXml(0), '')
      assert.deepEqual(await reader.readSlideXmlBatch(), [])
      reader.dispose()
    }
  } finally {
    env.cleanup()
  }
}

async function main() {
  await testZipXmlReaderSingleOpenAndGuards()
  await testZipXmlReaderOpcStrictOoxmlAndReorderRegressions()
  await testUsePresentationSlidesLazyOpenAndZipCache()
  console.log('Presentation lazy open and cached ZIP XML reader regressions passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
