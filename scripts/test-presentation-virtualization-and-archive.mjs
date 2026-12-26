import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'
import {
  DEFAULT_SLIDE_XML_CACHE_CAPACITY,
  PresentationArchiveReader,
  SlideXmlLruCache,
  extractPresentationSlideXml,
} from '../src/lightweight-office/editors/presentation-animation.ts'
import {
  DEFAULT_THUMBNAIL_OVERSCAN,
  computeVirtualizedSlideRange,
  estimateThumbnailItemHeight,
} from '../src/lightweight-office/editors/PresentationSlideNavigator.tsx'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** Minimal XML DOMParser shim for Node tests covering presentation.xml and .rels. */
class MinimalXmlElement {
  constructor(tagName, attrs) {
    const colon = tagName.indexOf(':')
    this.localName = colon >= 0 ? tagName.slice(colon + 1) : tagName
    this.attributes = Object.entries(attrs).map(([name, value]) => {
      const attrColon = name.indexOf(':')
      const prefix = attrColon >= 0 ? name.slice(0, attrColon) : ''
      const localName = attrColon >= 0 ? name.slice(attrColon + 1) : name
      const namespaceURI = prefix === 'r'
        ? 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
        : null
      return { name, localName, namespaceURI, value }
    })
  }

  getAttribute(name) {
    return this.attributes.find((attr) => attr.name === name)?.value ?? null
  }

  getAttributeNS(namespaceURI, localName) {
    return this.attributes.find(
      (attr) => attr.namespaceURI === namespaceURI && attr.localName === localName,
    )?.value ?? null
  }
}

class MinimalXmlDocument {
  constructor(xml) {
    this.hasError = xml.includes('<parsererror')
    this.elements = []
    const tagRegex = /<([a-zA-Z0-9:_-]+)([^>]*)\/?>/g
    let match
    while ((match = tagRegex.exec(xml)) !== null) {
      const tagName = match[1]
      const rawAttrs = match[2] ?? ''
      const attrs = {}
      const attrRegex = /([a-zA-Z0-9:_-]+)="([^"]*)"/g
      let attrMatch
      while ((attrMatch = attrRegex.exec(rawAttrs)) !== null) {
        attrs[attrMatch[1]] = attrMatch[2]
      }
      this.elements.push(new MinimalXmlElement(tagName, attrs))
    }
  }

  querySelector(selector) {
    return selector === 'parsererror' && this.hasError ? {} : null
  }

  getElementsByTagName(name) {
    if (name === '*') return this.elements
    return this.elements.filter((element) => element.localName === name)
  }
}

class MinimalDOMParser {
  parseFromString(xml) {
    return new MinimalXmlDocument(xml)
  }
}

async function buildTestPptx(slideCount) {
  const zip = new JSZip()
  const numbers = Array.from({ length: slideCount }, (_, i) => i + 1)
  const od = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const ppt = 'http://schemas.openxmlformats.org/presentationml/2006/main'
  const ns = `xmlns:p="${ppt}" xmlns:r="${od}"`

  zip.file(
    'ppt/presentation.xml',
    `<p:presentation ${ns}><p:sldIdLst>${numbers.map((i) => `<p:sldId id="${255 + i}" r:id="rId${i}"/>`).join('')}</p:sldIdLst></p:presentation>`,
  )
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${numbers.map((i) => `<Relationship Id="rId${i}" Type="${od}/slide" Target="slides/slide${i}.xml"/>`).join('')}</Relationships>`,
  )
  for (const i of numbers) {
    zip.file(
      `ppt/slides/slide${i}.xml`,
      `<p:sld ${ns}><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Slide ${i}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    )
  }
  const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

function testVirtualizedRangeBounds() {
  assert.deepEqual(
    computeVirtualizedSlideRange({ slideCount: 0, scrollTop: 0, viewportHeight: 600, itemHeight: 100 }),
    { startIndex: 0, endIndex: 0, totalHeight: 0, offsetTop: 0 },
  )

  const topRange = computeVirtualizedSlideRange({
    slideCount: 100,
    scrollTop: 0,
    viewportHeight: 600,
    itemHeight: 100,
  })
  assert.equal(topRange.startIndex, 0)
  assert.equal(topRange.endIndex, 6 + DEFAULT_THUMBNAIL_OVERSCAN + 1)
  assert.equal(topRange.totalHeight, 10_000)
  assert.equal(topRange.offsetTop, 0)

  const midRange = computeVirtualizedSlideRange({
    slideCount: 100,
    scrollTop: 5000,
    viewportHeight: 600,
    itemHeight: 100,
    overscan: 3,
  })
  assert.equal(midRange.startIndex, 47)
  assert.equal(midRange.endIndex, 60)
  assert.equal(midRange.offsetTop, 4700)
  assert.equal(midRange.totalHeight, 10_000)
  assert.ok(midRange.endIndex - midRange.startIndex <= 15)

  const endRange = computeVirtualizedSlideRange({
    slideCount: 100,
    scrollTop: 9400,
    viewportHeight: 600,
    itemHeight: 100,
    overscan: 2,
  })
  assert.equal(endRange.startIndex, 92)
  assert.equal(endRange.endIndex, 100)
  assert.equal(endRange.offsetTop, 9200)

  const estimated = estimateThumbnailItemHeight(194, 16 / 9)
  assert.ok(estimated >= 48 && estimated <= 200)
}

function testSlideXmlLruCache() {
  const cache = new SlideXmlLruCache(DEFAULT_SLIDE_XML_CACHE_CAPACITY)
  assert.equal(cache.capacity, 16)
  assert.equal(cache.size, 0)

  for (let i = 0; i < 25; i++) {
    cache.set(i, `<slide index="${i}"/>`)
    assert.ok(cache.size <= 16)
  }
  assert.equal(cache.size, 16)
  assert.equal(cache.has(0), false)
  assert.equal(cache.has(8), false)
  assert.equal(cache.has(9), true)
  assert.equal(cache.has(24), true)

  assert.equal(cache.get(9), '<slide index="9"/>')
  cache.set(25, '<slide index="25"/>')
  assert.equal(cache.size, 16)
  assert.equal(cache.has(9), true)
  assert.equal(cache.has(10), false)
  assert.equal(cache.has(25), true)

  cache.clear()
  assert.equal(cache.size, 0)
  assert.equal(cache.get(9), undefined)
}

async function testArchiveReaderSingleLoadAndGuards() {
  const previousDOMParser = globalThis.DOMParser
  globalThis.DOMParser = MinimalDOMParser

  const originalLoadAsync = JSZip.loadAsync.bind(JSZip)
  let loadAsyncCalls = 0
  JSZip.loadAsync = (...args) => {
    loadAsyncCalls += 1
    return originalLoadAsync(...args)
  }

  try {
    const pptxBuffer = await buildTestPptx(25)

    const reader = await PresentationArchiveReader.open(pptxBuffer)
    assert.ok(reader, 'PresentationArchiveReader.open should succeed on valid PPTX')
    assert.equal(reader.slideCount, 25)
    assert.equal(reader.isDisposed, false)
    assert.equal(loadAsyncCalls, 1)

    const lru = new SlideXmlLruCache(DEFAULT_SLIDE_XML_CACHE_CAPACITY)
    for (let i = 0; i < 20; i++) {
      const xml = await reader.readSlideXml(i)
      assert.ok(xml.includes(`Slide ${i + 1}`), `Expected XML for slide ${i + 1}`)
      lru.set(i, xml)
      assert.ok(lru.size <= DEFAULT_SLIDE_XML_CACHE_CAPACITY)
    }
    assert.equal(loadAsyncCalls, 1, 'Reading 20 slides must not re-invoke JSZip.loadAsync')
    assert.equal(lru.size, DEFAULT_SLIDE_XML_CACHE_CAPACITY)

    assert.equal(await reader.readSlideXml(-1), '')
    assert.equal(await reader.readSlideXml(999), '')

    reader.dispose()
    assert.equal(reader.isDisposed, true)
    assert.equal(reader.slideCount, 0)
    assert.equal(await reader.readSlideXml(0), '')

    const fakeOversized = { byteLength: 100 * 1024 * 1024 + 1 }
    const oversizedReader = await PresentationArchiveReader.open(fakeOversized)
    assert.equal(oversizedReader, null)
    assert.equal(loadAsyncCalls, 1, 'Oversized input must fail before JSZip.loadAsync')

    const extracted = await extractPresentationSlideXml(pptxBuffer, [0, 19])
    assert.equal(loadAsyncCalls, 2)
    assert.ok(extracted[0]?.includes('Slide 1'))
    assert.equal(extracted[1], '')
    assert.ok(extracted[19]?.includes('Slide 20'))
  } finally {
    JSZip.loadAsync = originalLoadAsync
    if (previousDOMParser === undefined) {
      delete globalThis.DOMParser
    } else {
      globalThis.DOMParser = previousDOMParser
    }
  }
}

function testSourceContracts() {
  const controlsSource = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/presentation-controls.tsx'),
    'utf8',
  )
  assert.ok(
    !controlsSource.includes('new IntersectionObserver'),
    'SlideThumbnail must not allocate a per-slide IntersectionObserver',
  )
  assert.ok(
    (controlsSource.includes('handleRef.current?.dispose()') || controlsSource.includes('current?.dispose()'))
      && controlsSource.includes('host.replaceChildren()'),
    'SlideThumbnail must dispose handleRef and clear host children on scroll-out/unmount',
  )

  const slidesHookSource = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/use-presentation-slides.ts'),
    'utf8',
  )
  assert.ok(
    !slidesHookSource.includes('openedBufferRef'),
    'use-presentation-slides.ts must not retain openedBufferRef',
  )
  assert.ok(
    slidesHookSource.includes('PresentationArchiveReader.open') && slidesHookSource.includes('SlideXmlLruCache'),
    'use-presentation-slides.ts must use PresentationArchiveReader and SlideXmlLruCache',
  )

  const fileIoSource = fs.readFileSync(
    path.join(root, 'src/lightweight-office/utils/file-io.ts'),
    'utf8',
  )
  const readPresentationStart = fileIoSource.indexOf('export async function readPresentationBuffer')
  const preparePresentationStart = fileIoSource.indexOf('export async function prepareCurrentPresentation')
  assert.ok(readPresentationStart > 0 && preparePresentationStart > readPresentationStart)
  const readPresentationBody = fileIoSource.slice(readPresentationStart, preparePresentationStart)
  assert.ok(
    readPresentationBody.includes('return clone ? { ...cached, buffer: cached.buffer.slice(0) } : cached')
      && readPresentationBody.includes('return clone ? { ...presentationBuffer, buffer: buffer.slice(0) } : presentationBuffer'),
    'readPresentationBuffer must avoid unnecessary buffer.slice(0) duplication unless clone is requested',
  )
}

async function main() {
  testVirtualizedRangeBounds()
  testSlideXmlLruCache()
  await testArchiveReaderSingleLoadAndGuards()
  testSourceContracts()
  console.log('Presentation virtualization and archive reuse tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
