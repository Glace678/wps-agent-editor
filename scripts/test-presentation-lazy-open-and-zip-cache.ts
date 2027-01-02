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
    zip.file(`ppt/media/image${i}.bin`, new Uint8Array(4096).fill(i % 251))
  }
  zip.file('ppt/charts/chart1.xml', '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/>')
  zip.file('ppt/embeddings/embedded1.bin', new Uint8Array(2048).fill(7))
  return zip.generateAsync({ type: 'arraybuffer', compression: 'STORE' })
}

async function testZipXmlReaderPrunesNonSlideEntriesAndHandlesDisposeRace() {
  const env = createDomEnv()
  const buffer = await buildSyntheticDeckWithMedia(4, 3)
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
    assert.equal(parsePresentationSlideMotion(xml0).transition.kind, 'push')

    assert.equal(capturedZips.length, 1)
    const openedZipKeys = Object.keys(capturedZips[0].files).sort()
    assert.deepEqual(
      openedZipKeys,
      [
        'ppt/slides/slide1.xml',
        'ppt/slides/slide2.xml',
        'ppt/slides/slide3.xml',
        'ppt/slides/slide4.xml',
      ],
      '打开归档后应仅保留幻灯片 XML 条目，剔除 ppt/media/*、图表与嵌入对象等非幻灯片条目',
    )
    assert.equal(
      openedZipKeys.filter((name) => name.startsWith('ppt/media/')).length,
      0,
      '不得保留任何 ppt/media/* 条目',
    )
    for (const slidePath of openedZipKeys) {
      const entry = capturedZips[0].files[slidePath] as unknown as {
        _data?: { compressedContent?: Uint8Array }
      }
      const compressed = entry._data?.compressedContent
      if (compressed instanceof Uint8Array) {
        assert.equal(
          compressed.buffer.byteLength,
          compressed.byteLength,
          `${slidePath} 的压缩视图应与完整 PPTX ArrayBuffer 脱离，避免常驻媒体缓冲`,
        )
      }
    }

    // 裁剪后仍可正常读取其余幻灯片与批量读取。
    const xml3 = await reader.readSlideXml(3)
    assert.match(xml3, /Slide 4 Heading/)
    const batch = await reader.readSlideXmlBatch([0, 2])
    assert.equal(batch.length, 4)
    assert.match(batch[0], /Slide 1 Heading/)
    assert.equal(batch[1], '')
    assert.match(batch[2], /Slide 3 Heading/)
    reader.dispose()

    // 并发竞态：ensureOpen 异步解析尚未完成时立即 dispose，必须丢弃临时归档并返回空字符串。
    let resolveLoad!: (zip: JSZip) => void
    const pendingZip = await originalLoadAsync.call(JSZip, buffer)
    JSZip.loadAsync = (() => new Promise<JSZip>((resolve) => {
      resolveLoad = resolve
    })) as typeof JSZip.loadAsync

    const raceReader = createPptxZipXmlReader(buffer)
    const readPromise = raceReader.readSlideXml(0)
    raceReader.dispose()
    resolveLoad(pendingZip)

    assert.equal(await readPromise, '')
    assert.equal(
      Object.keys(pendingZip.files).length,
      0,
      'ensureOpen 完成前被 dispose 时，应清空临时 JSZip 条目并阻止写回',
    )
  } finally {
    JSZip.loadAsync = originalLoadAsync
    env.cleanup()
  }
}

async function testPresentationExitReleaseAndReentryRebuild() {
  const env = createDomEnv()
  const deckBuffer = await buildSyntheticDeckWithMedia(6, 4)
  const revisedDeckBuffer = await buildSyntheticDeckWithMedia(3, 2)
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

    const file = new PresentationFileSession('/mock/exit-release-and-reentry.pptx')
    file.bytes = deckBuffer
    const isPresentingRef = { current: false }
    let latest!: ReturnType<typeof usePresentationSlides>
    let currentRevision = 0

    function Harness({ revision }: { revision: number }) {
      latest = usePresentationSlides({
        file,
        contentRevision: revision,
        retryToken: 0,
        isPresentingRef,
      })
      return createElement('div', { ref: latest.slideHostRef })
    }

    const container = document.getElementById('root')!
    const root = createRoot(container)
    await act(async () => {
      root.render(createElement(Harness, { revision: currentRevision }))
    })

    const waitReady = async () => {
      const deadline = Date.now() + 10_000
      while (latest.loading && Date.now() < deadline) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 15))
        })
      }
      assert.equal(latest.loading, false)
      assert.equal(latest.loadError, null)
    }

    await waitReady()
    const loadAsyncAfterOpen = loadAsyncCalls

    // 首次进入放映模式：惰性创建读取器并加载第 1 页动画 XML。
    isPresentingRef.current = true
    await act(async () => {
      latest.prepareSlideRuntime(latest.viewer!, 0, true)
      await new Promise((resolve) => setTimeout(resolve, 40))
    })
    assert.equal(loadAsyncCalls, loadAsyncAfterOpen + 1)
    const readerZip = capturedZips[capturedZips.length - 1]
    assert.equal(
      Object.keys(readerZip.files).filter((name) => name.startsWith('ppt/media/')).length,
      0,
      '放映模式下创建的读取器不得保留 ppt/media/* 条目',
    )

    // 退出放映模式：释放读取器与幻灯片 XML 缓存。
    isPresentingRef.current = false
    const evictedOnExit = latest.releasePresentationXmlReader()
    assert.ok(evictedOnExit >= 2, `退出放映应释放读取器与缓存条目，实际返回 ${evictedOnExit}`)
    assert.equal(latest.releasePresentationXmlReader(), 0, '重复调用 releasePresentationXmlReader 应幂等')

    // 退回普通模式翻页不应触发重建或额外 JSZip.loadAsync。
    await act(async () => {
      await latest.goToSlide(1)
    })
    assert.equal(loadAsyncCalls, loadAsyncAfterOpen + 1)

    // 再次进入放映模式：依据 file.bytes 透明重建读取器并正常读取动画 XML。
    isPresentingRef.current = true
    await act(async () => {
      await latest.goToSlide(0)
      latest.prepareSlideRuntime(latest.viewer!, 0, true)
      await new Promise((resolve) => setTimeout(resolve, 40))
    })
    assert.equal(
      loadAsyncCalls,
      loadAsyncAfterOpen + 2,
      '再次进入放映模式应透明重建 PptxZipXmlReader',
    )
    const rebuiltZip = capturedZips[capturedZips.length - 1]
    assert.equal(
      Object.keys(rebuiltZip.files).filter((name) => name.startsWith('ppt/media/')).length,
      0,
      '重建后的读取器同样不得保留 ppt/media/* 条目',
    )
    // 验证重建后第 1 页点击动画仍可正常推进。
    let advanced = false
    await act(async () => {
      latest.advancePresentation()
      // 第 1 页有 1 个点击动画，推进一次动画时应停留在第 0 页而非直接翻页。
      advanced = latest.currentSlide === 0
    })
    assert.equal(advanced, true, '重新进入放映模式后动画步骤应完整可用')

    // 编辑导致 contentRevision 更新后，再次放映应读取最新 file.bytes。
    isPresentingRef.current = false
    latest.releasePresentationXmlReader()
    file.bytes = revisedDeckBuffer
    currentRevision = 1
    await act(async () => {
      root.render(createElement(Harness, { revision: currentRevision }))
    })
    await waitReady()
    assert.equal(latest.slideCount, 3)

    const loadAsyncAfterRevision = loadAsyncCalls
    isPresentingRef.current = true
    await act(async () => {
      latest.prepareSlideRuntime(latest.viewer!, 0, true)
      await new Promise((resolve) => setTimeout(resolve, 40))
    })
    assert.equal(loadAsyncCalls, loadAsyncAfterRevision + 1)
    const revisedZip = capturedZips[capturedZips.length - 1]
    assert.deepEqual(
      Object.keys(revisedZip.files).sort(),
      ['ppt/slides/slide1.xml', 'ppt/slides/slide2.xml', 'ppt/slides/slide3.xml'],
      'contentRevision 更新后重建的读取器应使用最新 file.bytes',
    )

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
  await testZipXmlReaderPrunesNonSlideEntriesAndHandlesDisposeRace()
  await testPresentationExitReleaseAndReentryRebuild()
  console.log('Presentation lazy open and cached ZIP XML reader regressions passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
