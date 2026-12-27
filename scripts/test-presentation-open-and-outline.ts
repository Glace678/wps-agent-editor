import assert from 'node:assert/strict'
import JSZip from 'jszip'
import { JSDOM } from 'jsdom'
import { desktopApi } from '@/platform'
import { documentBridge } from '../src/lightweight-office/agent/document-bridge'
import { PresentationFileSession } from '../src/lightweight-office/utils/presentation-file-session'
import { parseOutlineSlides } from '../src/lightweight-office/utils/presentation-outline'

interface Deferred<T = void> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve()
  }
}

async function buildSyntheticPptx(slideCount: number): Promise<ArrayBuffer> {
  const zip = new JSZip()
  const contentTypeOverrides: string[] = [
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
  ]
  const sldIdEntries: string[] = []
  const relEntries: string[] = []

  for (let i = 1; i <= slideCount; i += 1) {
    const rId = `rId${i}`
    const sldId = 255 + i
    contentTypeOverrides.push(
      `<Override PartName="/ppt/slides/slide${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
    )
    sldIdEntries.push(`<p:sldId id="${sldId}" r:id="${rId}"/>`)
    relEntries.push(
      `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i}.xml"/>`,
    )
    const slideXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title ${i}"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="9144000" cy="1000000"/></a:xfrm></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Slide ${i} Title</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Body ${i}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="0" y="1200000"/><a:ext cx="9144000" cy="4000000"/></a:xfrm></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Slide ${i} Body Text</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`
    zip.file(`ppt/slides/slide${i}.xml`, slideXml)
  }

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  ${contentTypeOverrides.join('\n  ')}
</Types>`,
  )
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`,
  )
  zip.file(
    'ppt/presentation.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldIdLst>${sldIdEntries.join('')}</p:sldIdLst>
  <p:sldSz cx="9144000" cy="6858000"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`,
  )
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${relEntries.join('\n  ')}
</Relationships>`,
  )

  return zip.generateAsync({ type: 'arraybuffer' })
}

interface IdleEntry {
  id: number
  cb: () => void
  timeout?: number
}

function createDomEnv() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  let nextRaf = 1
  let nextIdle = 1
  const idleCallbacks = new Map<number, IdleEntry>()
  const cancelledIdleIds: number[] = []

  const requestIdleCallback = (cb: () => void, opts?: { timeout: number }): number => {
    const id = nextIdle++
    idleCallbacks.set(id, { id, cb, timeout: opts?.timeout })
    return id
  }
  const cancelIdleCallback = (id: number): void => {
    cancelledIdleIds.push(id)
    idleCallbacks.delete(id)
  }

  Object.defineProperty(dom.window, 'requestIdleCallback', {
    value: requestIdleCallback,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(dom.window, 'cancelIdleCallback', {
    value: cancelIdleCallback,
    configurable: true,
    writable: true,
  })

  class MockResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    SVGElement: dom.window.SVGElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter,
    DOMParser: dom.window.DOMParser,
    XMLSerializer: dom.window.XMLSerializer,
    ResizeObserver: MockResizeObserver,
    requestAnimationFrame: () => nextRaf++,
    cancelAnimationFrame: () => {},
    requestIdleCallback,
    cancelIdleCallback,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }

  return {
    dom,
    idleCallbacks,
    cancelledIdleIds,
    flushIdleByTimeout(timeout: number) {
      for (const [id, entry] of Array.from(idleCallbacks.entries())) {
        if (entry.timeout === timeout) {
          idleCallbacks.delete(id)
          entry.cb()
        }
      }
    },
    flushAllIdle() {
      for (const [id, entry] of Array.from(idleCallbacks.entries())) {
        idleCallbacks.delete(id)
        entry.cb()
      }
    },
    cleanup() {
      for (const [key, desc] of originals) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else Reflect.deleteProperty(globalThis, key)
      }
      dom.window.close()
    },
  }
}

async function mountSlidesHookWithHost(
  file: PresentationFileSession,
  initialRetryToken = 0,
  onReady?: () => void,
) {
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { usePresentationSlides } = await import(
    '../src/lightweight-office/editors/use-presentation-slides'
  )

  const isPresentingRef = { current: false }
  let latest!: ReturnType<typeof usePresentationSlides>
  let currentRetryToken = initialRetryToken

  function Harness({ retryToken }: { retryToken: number }) {
    latest = usePresentationSlides({
      file,
      contentRevision: 0,
      retryToken,
      onReady,
      isPresentingRef,
    })
    return createElement('div', { ref: latest.slideHostRef })
  }

  const container = document.getElementById('root')!
  const root = createRoot(container)
  await act(async () => {
    root.render(createElement(Harness, { retryToken: currentRetryToken }))
  })

  return {
    act,
    get current() {
      return latest
    },
    async rerender(nextRetryToken: number) {
      currentRetryToken = nextRetryToken
      await act(async () => {
        root.render(createElement(Harness, { retryToken: currentRetryToken }))
      })
    },
    async unmount() {
      await act(async () => {
        root.unmount()
      })
    },
  }
}

async function testLazyOpenDefersBridgeTextAndCancelsOnUnmount() {
  const env = createDomEnv()
  const origPrepare = desktopApi.documents.preparePresentation
  const origStat = desktopApi.files.stat
  const origSetPresentation = documentBridge.setPresentation
  const bridgeCalls: Array<{ text: string; filePath: string }> = []

  try {
    const deck200 = await buildSyntheticPptx(200)
    const deckPath = '/mock/lazy-200-slides.pptx'

    desktopApi.documents.preparePresentation = async () => ({
      data: new Uint8Array(deck200.slice(0)),
      encoding: 'binary' as const,
      convertedFromLegacy: false,
      converter: null,
      normalizedWmfCount: 0,
    })
    desktopApi.files.stat = async () => ({
      exists: true,
      size: deck200.byteLength,
      modifiedAt: 1700000000,
      createdAt: 1700000000,
      extension: 'pptx',
    })
    documentBridge.setPresentation = (text: string, filePath: string) => {
      bridgeCalls.push({ text, filePath })
      origSetPresentation.call(documentBridge, text, filePath)
    }

    const ready = createDeferred<void>()
    const file = new PresentationFileSession(deckPath)
    const harness = await mountSlidesHookWithHost(file, 0, () => ready.resolve())

    await harness.act(async () => {
      await ready.promise
      await flushMicrotasks()
    })

    // 1a) Before idle fires, setLoading(false) has completed with only 1/200 slides materialized.
    assert.equal(harness.current.loading, false)
    assert.equal(harness.current.slideCount, 200)
    const slides = harness.current.viewerRef.current?.presentationData?.slides ?? []
    assert.equal(slides.length, 200)
    const materializedBeforeIdle = slides.filter(
      (slide) => (slide as { nodesMaterialized?: boolean }).nodesMaterialized === true,
    ).length
    assert.equal(
      materializedBeforeIdle,
      1,
      `Expected only 1/200 slide materialized before idle, got ${materializedBeforeIdle}/200`,
    )

    // 1b) documentBridge.setPresentation was called with lightweight summary before setLoading(false).
    assert.equal(bridgeCalls.length, 1)
    assert.equal(bridgeCalls[0]?.filePath, deckPath)
    assert.equal(bridgeCalls[0]?.text, '[Presentation: 200 slides]')
    assert.equal(documentBridge.getState().kind, 'presentation')
    assert.equal(documentBridge.getState().filePath, deckPath)

    // 1c) Idle callback populates full bridge text.
    const bridgeIdleEntries = Array.from(env.idleCallbacks.values()).filter(
      (entry) => entry.timeout === 500,
    )
    assert.equal(bridgeIdleEntries.length, 1, 'Expected bridge idle callback scheduled with timeout 500')
    env.flushIdleByTimeout(500)
    assert.equal(bridgeCalls.length, 2)
    assert.ok(
      bridgeCalls[1]!.text.includes('--- Slide 1: Slide 1 Title ---'),
      'Expected full bridge text to contain slide 1 heading',
    )
    assert.ok(
      bridgeCalls[1]!.text.includes('--- Slide 200: Slide 200 Title ---'),
      'Expected full bridge text to contain slide 200 heading',
    )

    await harness.unmount()

    // 1d) Early unmount cancels pending idle bridge callback and does not write to documentBridge.
    bridgeCalls.length = 0
    env.idleCallbacks.clear()
    env.cancelledIdleIds.length = 0
    const deckPath2 = '/mock/lazy-200-slides-unmount.pptx'
    const ready2 = createDeferred<void>()
    const file2 = new PresentationFileSession(deckPath2)
    const harness2 = await mountSlidesHookWithHost(file2, 0, () => ready2.resolve())

    await harness2.act(async () => {
      await ready2.promise
      await flushMicrotasks()
    })
    assert.equal(bridgeCalls.length, 1)
    const pendingBridgeIdle = Array.from(env.idleCallbacks.values()).find(
      (entry) => entry.timeout === 500,
    )
    assert.ok(pendingBridgeIdle, 'Expected pending bridge idle callback before unmount')

    await harness2.unmount()
    assert.ok(
      env.cancelledIdleIds.includes(pendingBridgeIdle.id),
      'Expected unmount cleanup to cancel bridge idle callback',
    )
    // Even if invoked manually after cancellation, guard prevents writing to documentBridge.
    pendingBridgeIdle.cb()
    assert.equal(bridgeCalls.length, 1, 'Cancelled bridge idle callback must not write to documentBridge')
  } finally {
    desktopApi.documents.preparePresentation = origPrepare
    desktopApi.files.stat = origStat
    documentBridge.setPresentation = origSetPresentation
    documentBridge.clear()
    env.cleanup()
  }
}

async function testBaselineStatCancelRaceAndBackfill() {
  const env = createDomEnv()
  const origPrepare = desktopApi.documents.preparePresentation
  const origStat = desktopApi.files.stat

  try {
    const deck2 = await buildSyntheticPptx(2)
    const deckPath = '/mock/race-baseline-stat.pptx'
    const firstStat = createDeferred<{
      exists: boolean
      size: number
      modifiedAt: number
      createdAt: number
      extension: string
    }>()
    let statCallCount = 0

    desktopApi.documents.preparePresentation = async () => ({
      data: new Uint8Array(deck2.slice(0)),
      encoding: 'binary' as const,
      convertedFromLegacy: false,
      converter: null,
      normalizedWmfCount: 0,
    })
    desktopApi.files.stat = async () => {
      statCallCount += 1
      if (statCallCount === 1) {
        return firstStat.promise
      }
      return {
        exists: true,
        size: deck2.byteLength,
        modifiedAt: 1700000123,
        createdAt: 1700000000,
        extension: 'pptx',
      }
    }

    const file = new PresentationFileSession(deckPath)
    const ready = createDeferred<void>()
    const harness = await mountSlidesHookWithHost(file, 0, () => ready.resolve())

    // Let prepareCurrentPresentation complete while statPromise is still pending.
    await harness.act(async () => {
      await flushMicrotasks(20)
    })

    // Trigger cancellation (retryToken bump) BEFORE firstStat settles.
    await harness.rerender(1)

    // Verify first cancelled attempt did not leak file.bytes with baselineStat === null.
    assert.ok(
      !(file.bytes !== null && file.baselineStat === null),
      'Cancelled open must not leave file.bytes populated while file.baselineStat is null',
    )

    // Resolve the stale stat from attempt 1 and wait for attempt 2 to finish.
    await harness.act(async () => {
      firstStat.resolve({
        exists: true,
        size: 1,
        modifiedAt: 1,
        createdAt: 1,
        extension: 'pptx',
      })
      await ready.promise
      await flushMicrotasks()
    })

    assert.ok(file.bytes !== null, 'Expected file.bytes populated after retry completes')
    assert.deepEqual(
      file.baselineStat,
      { size: deck2.byteLength, modifiedAt: 1700000123 },
      'Expected file.baselineStat to be populated after retry',
    )
    await harness.unmount()

    // Also test backfill branch: file.bytes already populated, baselineStat === null.
    const deckPathBackfill = '/mock/race-baseline-backfill.pptx'
    const fileBackfill = new PresentationFileSession(deckPathBackfill)
    fileBackfill.bytes = deck2.slice(0)
    fileBackfill.baselineStat = null
    const readyBackfill = createDeferred<void>()
    const harnessBackfill = await mountSlidesHookWithHost(
      fileBackfill,
      0,
      () => readyBackfill.resolve(),
    )
    await harnessBackfill.act(async () => {
      await readyBackfill.promise
      await flushMicrotasks()
    })
    assert.deepEqual(
      fileBackfill.baselineStat,
      { size: deck2.byteLength, modifiedAt: 1700000123 },
      'Expected baselineStat backfill when file.bytes is pre-populated and baselineStat is null',
    )
    await harnessBackfill.unmount()
  } finally {
    desktopApi.documents.preparePresentation = origPrepare
    desktopApi.files.stat = origStat
    documentBridge.clear()
    env.cleanup()
  }
}

async function testBlankSlideXmlCacheDoesNotReextract() {
  const env = createDomEnv()
  const origPrepare = desktopApi.documents.preparePresentation
  const origStat = desktopApi.files.stat
  const origLoadAsync = JSZip.loadAsync

  try {
    const deck2 = await buildSyntheticPptx(2)
    const deckPath = '/mock/blank-slide-xml-cache.pptx'

    desktopApi.documents.preparePresentation = async () => ({
      data: new Uint8Array(deck2.slice(0)),
      encoding: 'binary' as const,
      convertedFromLegacy: false,
      converter: null,
      normalizedWmfCount: 0,
    })
    desktopApi.files.stat = async () => ({
      exists: true,
      size: deck2.byteLength,
      modifiedAt: 1700000456,
      createdAt: 1700000000,
      extension: 'pptx',
    })

    const ready = createDeferred<void>()
    const file = new PresentationFileSession(deckPath)
    const harness = await mountSlidesHookWithHost(file, 0, () => ready.resolve())

    await harness.act(async () => {
      await ready.promise
      await flushMicrotasks()
    })

    // Spy on JSZip.loadAsync after PptxViewer.open so only extractPresentationSlideXml is counted,
    // and simulate slide 0 having an empty string ("") XML entry.
    let extractCalls = 0
    const spiedLoadAsync = (async (data: Parameters<typeof JSZip.loadAsync>[0], options?: Parameters<typeof JSZip.loadAsync>[1]) => {
      extractCalls += 1
      const zip = await origLoadAsync.call(JSZip, data, options)
      const origFile = zip.file.bind(zip)
      ;(zip as unknown as { file: (name: string) => unknown }).file = (name: string) => {
        if (name === 'ppt/slides/slide1.xml') {
          return { async: async () => '' }
        }
        return origFile(name)
      }
      return zip
    }) as typeof JSZip.loadAsync
    JSZip.loadAsync = spiedLoadAsync

    const activeViewer = harness.current.viewerRef.current!
    assert.ok(activeViewer, 'Expected active viewer after open')

    // Access slide 0 in presentation mode 5 consecutive times.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await harness.act(async () => {
        harness.current.prepareSlideRuntime(activeViewer, 0, true)
        await flushMicrotasks(20)
        // Give JSZip microtasks/macrotasks a tick to settle.
        await new Promise((resolve) => setTimeout(resolve, 10))
      })
    }

    assert.equal(
      extractCalls,
      1,
      `Expected blank slide cached as "" to trigger extractPresentationSlideXml only once across 5 accesses, got ${extractCalls}`,
    )

    await harness.unmount()
  } finally {
    JSZip.loadAsync = origLoadAsync
    desktopApi.documents.preparePresentation = origPrepare
    desktopApi.files.stat = origStat
    documentBridge.clear()
    env.cleanup()
  }
}

function testParseOutlineSlidesPreservesSlide100BodyAndTruncatesSlide101() {
  const buildOutline = (count: number) => Array.from({ length: count }, (_, idx) => {
    const n = idx + 1
    return `# Slide ${n}\n- Body ${n} line 1\n- Body ${n} line 2`
  }).join('\n')

  const slides100 = parseOutlineSlides(buildOutline(100))
  assert.equal(slides100.length, 100)
  assert.equal(slides100[99]?.title, 'Slide 100')
  assert.equal(
    slides100[99]?.body,
    'Body 100 line 1\nBody 100 line 2',
    '100-slide outline must preserve slide 100 body completely',
  )

  const slides101 = parseOutlineSlides(buildOutline(101))
  assert.equal(slides101.length, 100)
  assert.equal(slides101[99]?.title, 'Slide 100')
  assert.equal(
    slides101[99]?.body,
    'Body 100 line 1\nBody 100 line 2',
    '101-slide outline must preserve slide 100 body and truncate slide 101+',
  )
  assert.ok(
    !slides101.some((slide) => slide.title.includes('Slide 101') || slide.body.includes('Body 101')),
    'Slide 101 title and body must not be included',
  )
}

async function main() {
  testParseOutlineSlidesPreservesSlide100BodyAndTruncatesSlide101()
  await testLazyOpenDefersBridgeTextAndCancelsOnUnmount()
  await testBaselineStatCancelRaceAndBackfill()
  await testBlankSlideXmlCacheDoesNotReextract()
  console.log('presentation open, idle bridge, baselineStat race, blank XML cache, and outline: all tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
