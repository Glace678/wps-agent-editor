import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import JSZip from 'jszip'
import type { PptxViewer } from '@aiden0z/pptx-renderer'
import {
  PresentationMotionController,
  extractPresentationSlideXml,
  preparePresentationAnimations,
  runNextPresentationAnimation,
} from '../src/lightweight-office/editors/presentation-animation'

interface DomEnv {
  document: Document
  cleanup: () => void
}

function createDomEnv(html = '<main></main>'): DomEnv {
  const dom = new JSDOM(html, { url: 'http://localhost/' })
  const globals: Record<string, unknown> = {
    DOMParser: dom.window.DOMParser,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    SVGElement: dom.window.SVGElement,
    CSS: { escape: (value: string) => value.replace(/([^\w-])/g, '\\$1') },
  }
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  return {
    document: dom.window.document,
    cleanup() {
      for (const [key, desc] of originals) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else Reflect.deleteProperty(globalThis, key)
      }
      dom.window.close()
    },
  }
}

async function buildCompressedPptx(slideCount: number, extraEntriesPerSlide = 0): Promise<ArrayBuffer> {
  const zip = new JSZip()
  const sldIds: string[] = []
  const rels: string[] = []

  for (let i = 1; i <= slideCount; i += 1) {
    sldIds.push(`<p:sldId id="${255 + i}" r:id="rId${i}"/>`)
    rels.push(
      `<Relationship Id="rId${i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i}.xml"/>`,
    )
    zip.file(
      `ppt/slides/slide${i}.xml`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
      + `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">`
      + `<p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="${i}" name="Shape ${i}"/></p:nvSpPr>`
      + `<p:txBody><a:p><a:r><a:t>Slide ${i} content ${'lorem ipsum '.repeat(12)}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>`
      + `<p:timing><p:tnLst><p:par><p:cTn id="1" nodeType="clickEffect" presetClass="entr"><p:tgtEl><p:spTgt spid="${i}"/></p:tgtEl></p:cTn></p:par></p:tnLst></p:timing>`
      + `</p:sld>`,
    )
    for (let extra = 0; extra < extraEntriesPerSlide; extra += 1) {
      zip.file(
        `ppt/slides/_rels/slide${i}_meta${extra}.xml.rels`,
        `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`,
      )
    }
  }

  zip.file(
    'ppt/presentation.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`
    + `<p:sldIdLst>${sldIds.join('')}</p:sldIdLst></p:presentation>`,
  )
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>`,
  )

  return zip.generateAsync({
    type: 'arraybuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  })
}

async function testArchiveCacheReusesZipHandleAndEvictsErrors() {
  const env = createDomEnv()
  const originalLoadAsync = JSZip.loadAsync
  let loadCalls = 0
  let failNextLoad = false

  JSZip.loadAsync = ((...args: Parameters<typeof JSZip.loadAsync>) => {
    loadCalls += 1
    if (failNextLoad) {
      failNextLoad = false
      return Promise.reject(new Error('transient zip load failure'))
    }
    return originalLoadAsync.apply(JSZip, args)
  }) as typeof JSZip.loadAsync

  try {
    const buffer = await buildCompressedPptx(5)

    const first = await extractPresentationSlideXml(buffer, [0])
    assert.equal(loadCalls, 1, 'initial extraction should load ZIP once')
    assert.equal(first.length, 5)
    assert.match(first[0], /Slide 1 content/)
    assert.equal(first[1], '')

    const second = await extractPresentationSlideXml(buffer, [2])
    assert.equal(loadCalls, 1, 'subsequent extraction on same ArrayBuffer must reuse cached ZIP handle')
    assert.equal(second[0], '')
    assert.match(second[2], /Slide 3 content/)

    const [concurrentA, concurrentB] = await Promise.all([
      extractPresentationSlideXml(buffer, [1]),
      extractPresentationSlideXml(buffer, [4]),
    ])
    assert.equal(loadCalls, 1, 'concurrent extractions on same ArrayBuffer must share cached archive promise')
    assert.match(concurrentA[1], /Slide 2 content/)
    assert.match(concurrentB[4], /Slide 5 content/)

    const clonedBuffer = buffer.slice(0)
    const fromClone = await extractPresentationSlideXml(clonedBuffer, [3])
    assert.equal(loadCalls, 2, 'distinct ArrayBuffer instance must parse independently')
    assert.match(fromClone[3], /Slide 4 content/)

    const retryBuffer = buffer.slice(0)
    failNextLoad = true
    await assert.rejects(
      extractPresentationSlideXml(retryBuffer, [0]),
      /transient zip load failure/,
    )
    const afterRetry = await extractPresentationSlideXml(retryBuffer, [0])
    assert.equal(loadCalls, 4, 'rejected archive promise must be evicted so retries can succeed')
    assert.match(afterRetry[0], /Slide 1 content/)
  } finally {
    JSZip.loadAsync = originalLoadAsync
    env.cleanup()
  }
}
function testSvgNodeAnnotationAnimationAndReflow() {
  const env = createDomEnv(
    '<style>'
    + '.presentation-animation-target--entrance{animation-duration:320ms}'
    + '.presentation-animation-target--emphasis{animation-duration:240ms}'
    + '</style><main></main>',
  )
  try {
    const slideElement = env.document.querySelector('main') as HTMLElement
    const SVG_NS = 'http://www.w3.org/2000/svg'
    const bgSvg = env.document.createElementNS(SVG_NS, 'svg')
    bgSvg.setAttribute('data-pptx-background-gradient', 'true')

    const titleDiv = env.document.createElement('div')
    titleDiv.textContent = 'Title'

    const connectorSvg = env.document.createElementNS(SVG_NS, 'svg')
    const line = env.document.createElementNS(SVG_NS, 'line')
    connectorSvg.appendChild(line)

    const customElement = env.document.createElementNS('urn:example:custom', 'custom-node')

    slideElement.append(bgSvg, titleDiv, connectorSvg, customElement)

    let reflowCalls = 0
    const origGetBoundingClientRect = connectorSvg.getBoundingClientRect.bind(connectorSvg)
    connectorSvg.getBoundingClientRect = () => {
      reflowCalls += 1
      return origGetBoundingClientRect()
    }

    const xml = '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
      + '<p:cTn nodeType="clickEffect" presetClass="entr"><p:spTgt spid="20"/></p:cTn>'
      + '<p:cTn nodeType="clickEffect" presetClass="emph"><p:spTgt spid="20"/></p:cTn>'
      + '<p:cTn nodeType="clickEffect" presetClass="entr"><p:spTgt spid="30"/></p:cTn>'
      + '</p:sld>'
    const viewer = {
      presentationData: {
        slides: [{
          nodes: [{ id: 10 }, { id: 20 }, { id: 30 }],
          sourceXml: xml,
        }],
      },
    } as unknown as PptxViewer

    const runtime = preparePresentationAnimations(viewer, 0, slideElement, true, xml)

    assert.equal(bgSvg.getAttribute('data-presentation-node-id'), null, 'background decoration must not be annotated')
    assert.equal(titleDiv.getAttribute('data-presentation-node-id'), '10')
    assert.equal(connectorSvg.getAttribute('data-presentation-node-id'), '20', 'SVGElement child must be annotated')
    assert.equal(customElement.getAttribute('data-presentation-node-id'), '30', 'generic Element child must be annotated')
    assert.equal(
      connectorSvg.classList.contains('presentation-animation-target--pending'),
      true,
      'SVGElement with entrance as first action must start pending',
    )
    assert.equal(
      customElement.classList.contains('presentation-animation-target--pending'),
      true,
      'generic Element with entrance as first action must start pending',
    )

    connectorSvg.style.setProperty('--presentation-object-resume-delay', '-50ms')
    assert.equal(runNextPresentationAnimation(runtime), true)
    assert.equal(reflowCalls, 1, 'runNextPresentationAnimation must force reflow via getBoundingClientRect on SVGElement')
    assert.equal(connectorSvg.classList.contains('presentation-animation-target--pending'), false)
    assert.equal(connectorSvg.classList.contains('presentation-animation-target--entrance'), true)
    assert.equal(connectorSvg.style.getPropertyValue('--presentation-object-resume-delay'), '')

    assert.equal(runNextPresentationAnimation(runtime), true)
    assert.equal(reflowCalls, 2, 'second animation step on SVGElement must force reflow again')
    assert.equal(connectorSvg.classList.contains('presentation-animation-target--entrance'), false)
    assert.equal(connectorSvg.classList.contains('presentation-animation-target--emphasis'), true)

    assert.equal(runNextPresentationAnimation(runtime), true, 'non-stylable Element must animate without throwing')
    assert.equal(customElement.classList.contains('presentation-animation-target--entrance'), true)
  } finally {
    env.cleanup()
  }
}

function testFirstActionDeterminesInitialPendingState() {
  const env = createDomEnv('<main></main>')
  try {
    const slideElement = env.document.querySelector('main') as HTMLElement
    const emphasisFirst = env.document.createElement('div')
    const entranceFirst = env.document.createElement('div')
    const exitFirst = env.document.createElement('div')
    slideElement.append(emphasisFirst, entranceFirst, exitFirst)

    const xml = '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
      + '<p:cTn nodeType="clickEffect" presetClass="emph"><p:spTgt spid="101"/></p:cTn>'
      + '<p:cTn nodeType="clickEffect" presetClass="exit"><p:spTgt spid="101"/></p:cTn>'
      + '<p:cTn nodeType="clickEffect" presetClass="entr"><p:spTgt spid="101"/></p:cTn>'
      + '<p:cTn nodeType="clickEffect" presetClass="entr"><p:spTgt spid="102"/></p:cTn>'
      + '<p:cTn nodeType="clickEffect" presetClass="emph"><p:spTgt spid="102"/></p:cTn>'
      + '<p:cTn nodeType="clickEffect" presetClass="exit"><p:spTgt spid="103"/></p:cTn>'
      + '<p:cTn nodeType="clickEffect" presetClass="entr"><p:spTgt spid="103"/></p:cTn>'
      + '</p:sld>'
    const viewer = {
      presentationData: {
        slides: [{
          nodes: [{ id: 101 }, { id: 102 }, { id: 103 }],
          sourceXml: xml,
        }],
      },
    } as unknown as PptxViewer

    const runtime = preparePresentationAnimations(viewer, 0, slideElement, true, xml)

    assert.equal(
      emphasisFirst.classList.contains('presentation-animation-target--pending'),
      false,
      '[emphasis, exit, entrance] shape must stay visible initially',
    )
    assert.equal(
      entranceFirst.classList.contains('presentation-animation-target--pending'),
      true,
      '[entrance, emphasis] shape must start hidden (--pending)',
    )
    assert.equal(
      exitFirst.classList.contains('presentation-animation-target--pending'),
      false,
      '[exit, entrance] shape must stay visible initially',
    )
    assert.equal(runNextPresentationAnimation(runtime), true)
    assert.equal(emphasisFirst.classList.contains('presentation-animation-target--emphasis'), true)
    assert.equal(runNextPresentationAnimation(runtime), true)
    assert.equal(emphasisFirst.classList.contains('presentation-animation-target--exit'), true)
    assert.equal(runNextPresentationAnimation(runtime), true)
    assert.equal(emphasisFirst.classList.contains('presentation-animation-target--entrance'), true)
  } finally {
    env.cleanup()
  }
}

function testMotionControllerPreservesSvgResumeDelay() {
  const env = createDomEnv('<style>.presentation-animation-target--entrance{animation-duration:320ms}</style><main></main>')
  try {
    const slideElement = env.document.querySelector('main') as HTMLElement
    const SVG_NS = 'http://www.w3.org/2000/svg'
    const bgSvg = env.document.createElementNS(SVG_NS, 'svg')
    bgSvg.setAttribute('data-pptx-background-gradient', 'true')
    const svg = env.document.createElementNS(SVG_NS, 'svg')
    slideElement.append(bgSvg, env.document.createElement('div'), svg)
    const xml = '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
      + '<p:cTn nodeType="clickEffect" presetClass="entr"><p:spTgt spid="20"/></p:cTn></p:sld>'
    const viewer = { presentationData: { slides: [{ nodes: [{ id: 10 }, { id: 20 }], sourceXml: xml }] } } as unknown as PptxViewer
    let now = 2000
    const controller = new PresentationMotionController(() => now)
    controller.prepare(viewer, 0, slideElement, true, xml, false)
    assert.equal(controller.advance(), true)
    now += 100
    const repaintedSvg = env.document.createElementNS(SVG_NS, 'svg')
    slideElement.replaceChildren(bgSvg, env.document.createElement('div'), repaintedSvg)
    controller.prepare(viewer, 0, slideElement, true, xml, true)
    assert.equal(repaintedSvg.classList.contains('presentation-animation-target--entrance'), true)
    assert.equal(repaintedSvg.style.getPropertyValue('--presentation-object-resume-delay'), '-100ms')
  } finally {
    env.cleanup()
  }
}

function percentile(sorted: number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index] ?? 0
}

async function benchmarkFiftySlideArchiveExtraction() {
  const env = createDomEnv()
  try {
    // 50 slides + 3 extra rel entries per slide + presentation.xml + presentation.xml.rels = 202 entries.
    const archiveBuffer = await buildCompressedPptx(50, 3)
    const rounds = 9
    const uncachedTimes: number[] = []
    const cachedTimes: number[] = []

    // Warm up JIT and prime the cached archive entry.
    const warmup = await extractPresentationSlideXml(archiveBuffer, [0])
    assert.equal(warmup.length, 50)
    assert.match(warmup[0], /Slide 1 content/)

    for (let round = 0; round < rounds; round += 1) {
      const targetSlide = (round * 5) % 50

      // Baseline (uncached): slicing creates a fresh ArrayBuffer so JSZip.loadAsync + XML parse runs every time.
      const uncachedBuffer = archiveBuffer.slice(0)
      const uncachedStart = performance.now()
      const uncachedSlides = await extractPresentationSlideXml(uncachedBuffer, [targetSlide])
      uncachedTimes.push(performance.now() - uncachedStart)
      assert.match(uncachedSlides[targetSlide], new RegExp(`Slide ${targetSlide + 1} content`))

      // Cached: reuses the parsed JSZip handle and slide path table for the same ArrayBuffer.
      const cachedStart = performance.now()
      const cachedSlides = await extractPresentationSlideXml(archiveBuffer, [targetSlide])
      cachedTimes.push(performance.now() - cachedStart)
      assert.match(cachedSlides[targetSlide], new RegExp(`Slide ${targetSlide + 1} content`))
    }

    uncachedTimes.sort((a, b) => a - b)
    cachedTimes.sort((a, b) => a - b)

    const uncachedMedian = percentile(uncachedTimes, 50)
    const uncachedP95 = percentile(uncachedTimes, 95)
    const cachedMedian = percentile(cachedTimes, 50)
    const cachedP95 = percentile(cachedTimes, 95)
    const speedup = uncachedMedian / Math.max(cachedMedian, 0.001)

    console.log(
      `50-slide PPTX A/B (${rounds} rounds, ${archiveBuffer.byteLength} bytes): `
      + `uncached median=${uncachedMedian.toFixed(3)}ms p95=${uncachedP95.toFixed(3)}ms | `
      + `cached median=${cachedMedian.toFixed(3)}ms p95=${cachedP95.toFixed(3)}ms `
      + `(${speedup.toFixed(2)}x faster)`,
    )

    assert.ok(
      cachedMedian < uncachedMedian,
      `expected cached median (${cachedMedian.toFixed(3)}ms) to be faster than uncached median (${uncachedMedian.toFixed(3)}ms)`,
    )
  } finally {
    env.cleanup()
  }
}

async function main() {
  await testArchiveCacheReusesZipHandleAndEvictsErrors()
  testSvgNodeAnnotationAnimationAndReflow()
  testFirstActionDeterminesInitialPendingState()
  testMotionControllerPreservesSvgResumeDelay()
  await benchmarkFiftySlideArchiveExtraction()
  console.log('Presentation animation cache, SVG support, and entrance order regressions passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
