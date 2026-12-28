import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import JSZip from 'jszip'
import { PRESENTATION_MEDIA_CACHE_BUDGET_BYTES } from '../src/lightweight-office/utils/presentation-viewer-constants'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function createMinimalEmfBitmap(width = 2, height = 2): Uint8Array {
  const headerSize = 88
  const bmiOffset = 80
  const bmiSize = 40
  const pixelBytes = width * height * 4
  const bitsOffset = bmiOffset + bmiSize
  const stretchSize = bitsOffset + pixelBytes
  const eofSize = 20
  const buf = new Uint8Array(headerSize + stretchSize + eofSize)
  const view = new DataView(buf.buffer)

  // EMR_HEADER
  view.setUint32(0, 1, true)
  view.setUint32(4, headerSize, true)
  view.setUint32(40, 0x464d4520, true) // " EMF"

  // EMR_STRETCHDIBITS (type 81)
  const e = headerSize
  view.setUint32(e, 81, true)
  view.setUint32(e + 4, stretchSize, true)
  view.setUint32(e + 48, bmiOffset, true)
  view.setUint32(e + 52, bmiSize, true)
  view.setUint32(e + 56, bitsOffset, true)
  view.setUint32(e + 60, pixelBytes, true)

  // BITMAPINFOHEADER
  const l = e + bmiOffset
  view.setUint32(l, bmiSize, true)
  view.setInt32(l + 4, width, true)
  view.setInt32(l + 8, height, true)
  view.setUint16(l + 14, 32, true)
  view.setUint32(l + 16, 0, true)

  // Pixels (BGRA)
  buf.fill(0x88, e + bitsOffset, e + bitsOffset + pixelBytes)

  // EMR_EOF (type 14)
  const eof = headerSize + stretchSize
  view.setUint32(eof, 14, true)
  view.setUint32(eof + 4, eofSize, true)

  return buf
}

function makeFakePng(sizeBytes: number, seed: number): Uint8Array {
  const bytes = new Uint8Array(sizeBytes)
  // PNG signature
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  for (let i = 8; i < sizeBytes; i += 4096) {
    bytes[i] = (seed + i) & 0xff
  }
  return bytes
}

interface SlideSpec {
  bgMedia?: string
  shapeFillMedia?: string
  picMedia?: string
  emfMedia?: string
}

async function buildSyntheticPptx(
  slides: SlideSpec[],
  mediaFiles: Record<string, Uint8Array>,
): Promise<ArrayBuffer> {
  const zip = new JSZip()

  const slideIdsXml = slides
    .map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`)
    .join('')
  const slideRelsXml = slides
    .map(
      (_, i) =>
        `<Relationship Id="rId${i + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`,
    )
    .join('')

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Default Extension="emf" ContentType="image/x-emf"/>
</Types>`,
  )

  zip.file(
    'ppt/presentation.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldIdLst>${slideIdsXml}</p:sldIdLst>
  <p:sldSz cx="9144000" cy="6858000"/>
</p:presentation>`,
  )

  zip.file(
    'ppt/_rels/presentation.xml.rels',
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>
  ${slideRelsXml}
</Relationships>`,
  )

  zip.file(
    'ppt/slideMasters/slideMaster1.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
</p:sldMaster>`,
  )

  zip.file(
    'ppt/slideLayouts/slideLayout1.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>
</p:sldLayout>`,
  )

  zip.file(
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`,
  )

  slides.forEach((spec, i) => {
    const rels: string[] = [
      `<Relationship Id="rIdLayout" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`,
    ]
    let bgXml = ''
    let nodesXml = ''
    let nextId = 2

    if (spec.bgMedia) {
      rels.push(
        `<Relationship Id="rIdBg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${spec.bgMedia}"/>`,
      )
      bgXml = `<p:bg><p:bgPr><a:blipFill><a:blip r:embed="rIdBg"/><a:stretch><a:fillRect/></a:stretch></a:blipFill></p:bgPr></p:bg>`
    }

    if (spec.shapeFillMedia) {
      rels.push(
        `<Relationship Id="rIdShape" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${spec.shapeFillMedia}"/>`,
      )
      nodesXml += `<p:sp>
        <p:nvSpPr><p:cNvPr id="${nextId++}" name="ShapeFill"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr>
          <a:xfrm><a:off x="0" y="0"/><a:ext cx="1828800" cy="1828800"/></a:xfrm>
          <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
          <a:blipFill><a:blip r:embed="rIdShape"/><a:stretch><a:fillRect/></a:stretch></a:blipFill>
        </p:spPr>
      </p:sp>`
    }

    if (spec.picMedia) {
      rels.push(
        `<Relationship Id="rIdPic" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${spec.picMedia}"/>`,
      )
      nodesXml += `<p:pic>
        <p:nvPicPr><p:cNvPr id="${nextId++}" name="Picture"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
        <p:blipFill><a:blip r:embed="rIdPic"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
        <p:spPr><a:xfrm><a:off x="914400" y="914400"/><a:ext cx="1828800" cy="1828800"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
      </p:pic>`
    }

    if (spec.emfMedia) {
      rels.push(
        `<Relationship Id="rIdEmf" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${spec.emfMedia}"/>`,
      )
      nodesXml += `<p:pic>
        <p:nvPicPr><p:cNvPr id="${nextId++}" name="EmfPicture"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
        <p:blipFill><a:blip r:embed="rIdEmf"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
        <p:spPr><a:xfrm><a:off x="2743200" y="914400"/><a:ext cx="1828800" cy="1828800"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
      </p:pic>`
    }

    zip.file(
      `ppt/slides/slide${i + 1}.xml`,
      `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    ${bgXml}
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      ${nodesXml}
    </p:spTree>
  </p:cSld>
</p:sld>`,
    )

    zip.file(
      `ppt/slides/_rels/slide${i + 1}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${rels.join('\n  ')}
</Relationships>`,
    )
  })

  for (const [name, data] of Object.entries(mediaFiles)) {
    zip.file(`ppt/media/${name}`, data)
  }

  return zip.generateAsync({ type: 'arraybuffer' })
}

function flushMicrotasks(ticks = 8): Promise<void> {
  return new Promise((resolve) => {
    let remaining = ticks
    const step = () => {
      remaining -= 1
      if (remaining <= 0) resolve()
      else setTimeout(step, 0)
    }
    setTimeout(step, 0)
  })
}

async function withMockBrowserEnv<T>(
  fn: (env: {
    container: HTMLDivElement
    liveUrls: Set<string>
    getCreateCount: () => number
    getRevokeCount: () => number
    resetUrlCounters: () => void
    setDeferToBlob: (defer: boolean) => void
    flushDeferredToBlobs: () => void
  }) => Promise<T>,
): Promise<T> {
  const dom = new JSDOM('<div id="stage"></div>', { url: 'http://localhost/' })

  let nextUrlId = 1
  let createCount = 0
  let revokeCount = 0
  const liveUrls = new Set<string>()
  let deferToBlob = false
  const deferredToBlobs: Array<() => void> = []

  class MockImageData {
    width: number
    height: number
    data: Uint8ClampedArray
    constructor(width: number, height: number) {
      this.width = width
      this.height = height
      this.data = new Uint8ClampedArray(width * height * 4)
    }
  }

  const origCreateObjectURL = URL.createObjectURL
  const origRevokeObjectURL = URL.revokeObjectURL
  URL.createObjectURL = ((blob: Blob) => {
    createCount += 1
    const url = `blob:mock-${nextUrlId++}-size-${blob.size}`
    liveUrls.add(url)
    return url
  }) as typeof URL.createObjectURL
  URL.revokeObjectURL = ((url: string) => {
    revokeCount += 1
    liveUrls.delete(url)
  }) as typeof URL.revokeObjectURL

  // Mock 2D canvas context and toBlob on jsdom's HTMLCanvasElement
  Object.defineProperty(dom.window.HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value() {
      return {
        putImageData() {},
        drawImage() {},
      }
    },
  })
  Object.defineProperty(dom.window.HTMLCanvasElement.prototype, 'toBlob', {
    configurable: true,
    value(callback: (blob: Blob | null) => void, type = 'image/png') {
      const fire = () => {
        callback(new Blob([new Uint8Array(64 * 1024)], { type }))
      }
      if (deferToBlob) {
        deferredToBlobs.push(fire)
      } else {
        queueMicrotask(fire)
      }
    },
  })

  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    DOMParser: dom.window.DOMParser,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    ImageData: MockImageData,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  }

  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }

  try {
    const container = dom.window.document.getElementById('stage') as HTMLDivElement
    return await fn({
      container,
      liveUrls,
      getCreateCount: () => createCount,
      getRevokeCount: () => revokeCount,
      resetUrlCounters: () => {
        createCount = 0
        revokeCount = 0
        liveUrls.clear()
      },
      setDeferToBlob: (defer: boolean) => {
        deferToBlob = defer
      },
      flushDeferredToBlobs: () => {
        while (deferredToBlobs.length > 0) {
          const cb = deferredToBlobs.shift()
          cb?.()
        }
      },
    })
  } finally {
    URL.createObjectURL = origCreateObjectURL
    URL.revokeObjectURL = origRevokeObjectURL
    for (const [key, desc] of originals) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
}

async function testAllFiveAsyncAbortGuardsOnDestroyAndDispose() {
  const { PptxViewer, parseZipLazyMedia, buildPresentation } = await import('@aiden0z/pptx-renderer')

  const pptx = await buildSyntheticPptx(
    [
      {
        bgMedia: 'bg1.png',
        shapeFillMedia: 'shape1.png',
        picMedia: 'pic1.png',
        emfMedia: 'emf1.emf',
      },
    ],
    {
      'bg1.png': makeFakePng(128 * 1024, 1),
      'shape1.png': makeFakePng(128 * 1024, 2),
      'pic1.png': makeFakePng(128 * 1024, 3),
      'emf1.emf': createMinimalEmfBitmap(4, 4),
    },
  )

  await withMockBrowserEnv(async (env) => {
    // 1. Race against viewer.destroy(): all 4 mediaResolver promises + EMF canvas.toBlob resolve AFTER destroy().
    const files = await parseZipLazyMedia(pptx)
    const presentation = buildPresentation(files, { lazySlides: true })
    assert.ok(presentation.mediaResolver, 'Expected lazyMedia mediaResolver')

    const originalResolve = presentation.mediaResolver.resolve.bind(presentation.mediaResolver)
    const deferredResolves: Array<() => void> = []
    presentation.mediaResolver.resolve = (target: string) =>
      new Promise((resolve) => {
        deferredResolves.push(() => {
          void originalResolve(target).then(resolve)
        })
      })

    env.setDeferToBlob(true)
    const viewer = new PptxViewer(env.container, {
      lazyMedia: true,
      lazySlides: true,
      maxMediaCacheBytes: 4 * 1024 * 1024,
      pdfjs: false,
    })
    viewer.load(presentation)
    await viewer.renderSlide(0)

    // Expect at least 4 deferred mediaResolver calls (bg, shapeFill/wu, pic, emf).
    assert.ok(
      deferredResolves.length >= 4,
      `Expected >= 4 deferred mediaResolver calls, got ${deferredResolves.length}`,
    )

    // Destroy viewer BEFORE any async continuation resolves!
    viewer.destroy()

    // Now resolve all deferred mediaResolver calls and deferred toBlob callbacks.
    while (deferredResolves.length > 0) {
      deferredResolves.shift()?.()
    }
    await flushMicrotasks()
    env.flushDeferredToBlobs()
    await flushMicrotasks()

    const internalViewer = viewer as unknown as { mediaUrlCache: Map<string, string> }
    assert.equal(internalViewer.mediaUrlCache.size, 0, 'mediaUrlCache must remain empty after destroy()')
    assert.equal(presentation.media.size, 0, 'presentation.media must remain empty after destroy()')
    assert.equal(
      env.getCreateCount(),
      env.getRevokeCount(),
      `Blob URL create/revoke mismatch after destroy(): created=${env.getCreateCount()} revoked=${env.getRevokeCount()}`,
    )
    assert.equal(env.liveUrls.size, 0, 'No leaked Blob URLs may remain after destroy()')

    // 2. Race specifically for EMF canvas.toBlob resolving AFTER destroy() (when EMF raw bytes arrived BEFORE destroy).
    env.resetUrlCounters()
    const files2 = await parseZipLazyMedia(pptx)
    const presentation2 = buildPresentation(files2, { lazySlides: true })
    const viewer2 = new PptxViewer(env.container, {
      lazyMedia: true,
      lazySlides: true,
      maxMediaCacheBytes: 4 * 1024 * 1024,
      pdfjs: false,
    })
    env.setDeferToBlob(true)
    viewer2.load(presentation2)
    await viewer2.renderSlide(0)
    await flushMicrotasks()

    // At this point EMF was decoded and canvas.toBlob is pending; now destroy the viewer!
    viewer2.destroy()
    env.flushDeferredToBlobs()
    await flushMicrotasks()

    const internalViewer2 = viewer2 as unknown as { mediaUrlCache: Map<string, string> }
    assert.equal(internalViewer2.mediaUrlCache.size, 0, 'EMF toBlob must not repopulate mediaUrlCache after destroy()')
    assert.equal(
      env.getCreateCount(),
      env.getRevokeCount(),
      `EMF toBlob race create/revoke mismatch: created=${env.getCreateCount()} revoked=${env.getRevokeCount()}`,
    )
    assert.equal(env.liveUrls.size, 0, 'No leaked Blob URLs after EMF toBlob post-destroy race')

    // 3. Race against external thumbnail handle.dispose() (viewer stays alive).
    env.resetUrlCounters()
    const files3 = await parseZipLazyMedia(pptx)
    const presentation3 = buildPresentation(files3, { lazySlides: true })
    const origResolve3 = presentation3.mediaResolver!.resolve.bind(presentation3.mediaResolver)
    const thumbDeferred: Array<() => void> = []
    presentation3.mediaResolver!.resolve = (target: string) =>
      new Promise((resolve) => {
        thumbDeferred.push(() => {
          void origResolve3(target).then(resolve)
        })
      })
    const viewer3 = new PptxViewer(env.container, {
      lazyMedia: true,
      lazySlides: true,
      maxMediaCacheBytes: 4 * 1024 * 1024,
      pdfjs: false,
    })
    viewer3.load(presentation3)
    const thumbHost = document.createElement('div')
    const thumbHandle = viewer3.renderThumbnailToContainer(0, thumbHost, { width: 200 })
    assert.ok(thumbHandle, 'Expected thumbnail SlideHandle')
    assert.ok(thumbDeferred.length >= 4, 'Expected deferred thumbnail media resolves')

    // Dispose thumbnail BEFORE resolves complete.
    thumbHandle.dispose()
    while (thumbDeferred.length > 0) {
      thumbDeferred.shift()?.()
    }
    await flushMicrotasks()
    env.flushDeferredToBlobs()
    await flushMicrotasks()

    const internalViewer3 = viewer3 as unknown as { mediaUrlCache: Map<string, string> }
    assert.equal(internalViewer3.mediaUrlCache.size, 0, 'Disposed thumbnail must not populate mediaUrlCache')
    assert.equal(env.liveUrls.size, 0, 'Disposed thumbnail must not leak Blob URLs')
    viewer3.destroy()
  })
}

async function testBoundedByteBudgetLruPinningAndReRead() {
  const { PptxViewer } = await import('@aiden0z/pptx-renderer')

  const ONE_MIB = 1024 * 1024
  const mediaFiles: Record<string, Uint8Array> = {}
  const slides: SlideSpec[] = []
  for (let i = 0; i < 8; i++) {
    const name = `slide_${i}.png`
    mediaFiles[name] = makeFakePng(ONE_MIB, i + 10)
    slides.push({ picMedia: name })
  }
  const pptx = await buildSyntheticPptx(slides, mediaFiles)

  await withMockBrowserEnv(async (env) => {
    const budgetBytes = 3 * ONE_MIB
    const viewer = new PptxViewer(env.container, {
      lazyMedia: true,
      lazySlides: true,
      maxMediaCacheBytes: budgetBytes,
      pdfjs: false,
    })

    await viewer.open(pptx, { renderMode: 'slide', lazyMedia: true, lazySlides: true })
    await flushMicrotasks()

    const internal = viewer as unknown as {
      mediaUrlCache: Map<string, string>
      mediaLru: { totalBytes: number; refCounts: Map<string, number> }
    }

    // Raw bytes must be released once blob URL is cached (no 2x duplication).
    assert.equal(
      viewer.presentationData?.media.size,
      0,
      'Redundant raw Uint8Array in presentation.media should be freed after blob URL creation',
    )
    assert.equal(internal.mediaUrlCache.size, 1)
    assert.equal(internal.mediaLru.totalBytes, ONE_MIB)

    // Pin slide 0 via a mounted thumbnail while navigating across slides 1..7.
    const thumbHost = document.createElement('div')
    const pinnedThumb0 = viewer.renderThumbnailToContainer(0, thumbHost, { width: 200 })
    assert.ok(pinnedThumb0)
    await pinnedThumb0.ready
    await flushMicrotasks()

    for (let i = 1; i < 8; i++) {
      await viewer.goToSlide(i)
      await flushMicrotasks()
      assert.ok(
        internal.mediaLru.totalBytes <= budgetBytes,
        `Slide ${i}: totalBytes ${internal.mediaLru.totalBytes} exceeded budget ${budgetBytes}`,
      )
      assert.ok(
        internal.mediaUrlCache.has('ppt/media/slide_0.png'),
        `Pinned thumbnail slide 0 must not be evicted while scrolling at slide ${i}`,
      )
      assert.equal(
        viewer.presentationData?.media.size,
        0,
        `presentation.media must not retain redundant raw bytes at slide ${i}`,
      )
    }

    // Old unpinned slide 1 must have been evicted to stay within 3 MiB budget.
    assert.equal(
      internal.mediaUrlCache.has('ppt/media/slide_1.png'),
      false,
      'Unpinned offscreen slide 1 should have been evicted by LRU',
    )

    // Dispose thumbnail 0 -> releases refCount for slide_0.png.
    pinnedThumb0.dispose()
    assert.equal(internal.mediaLru.refCounts.has('ppt/media/slide_0.png'), false)

    // Navigate back to evicted slide 1 -> transparently re-reads from ZIP and renders <img>.
    await viewer.goToSlide(1)
    await flushMicrotasks()
    assert.ok(internal.mediaUrlCache.has('ppt/media/slide_1.png'), 'Evicted slide 1 must reload on demand')
    const renderedImg = env.container.querySelector('img')
    assert.ok(renderedImg && renderedImg.src.startsWith('blob:mock-'), 'Reloaded slide 1 must render valid blob img')
    assert.ok(internal.mediaLru.totalBytes <= budgetBytes)

    // Destroy viewer -> everything revoked and balanced.
    viewer.destroy()
    assert.equal(internal.mediaUrlCache.size, 0)
    assert.equal(env.getCreateCount(), env.getRevokeCount())
    assert.equal(env.liveUrls.size, 0)
  })
}

async function testOversizedActiveSlideStillRendersCompletely() {
  const { PptxViewer } = await import('@aiden0z/pptx-renderer')

  const ONE_MIB = 1024 * 1024
  const pptx = await buildSyntheticPptx(
    [{ picMedia: 'huge.png' }, { picMedia: 'small.png' }],
    {
      'huge.png': makeFakePng(4 * ONE_MIB, 99),
      'small.png': makeFakePng(256 * 1024, 100),
    },
  )

  await withMockBrowserEnv(async (env) => {
    const budgetBytes = 2 * ONE_MIB
    const viewer = new PptxViewer(env.container, {
      lazyMedia: true,
      lazySlides: true,
      maxMediaCacheBytes: budgetBytes,
      pdfjs: false,
    })

    await viewer.open(pptx, { renderMode: 'slide', lazyMedia: true, lazySlides: true })
    await flushMicrotasks()

    const internal = viewer as unknown as {
      mediaUrlCache: Map<string, string>
      mediaLru: { totalBytes: number }
    }

    // Active oversized slide (4 MiB > 2 MiB budget) may finish async zip extraction
    // on a later macrotask under heavy parallel CPU load; wait briefly for hydration.
    for (let i = 0; i < 50 && !internal.mediaUrlCache.has('ppt/media/huge.png'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const hugeUrl = internal.mediaUrlCache.get('ppt/media/huge.png')
    assert.ok(hugeUrl && env.liveUrls.has(hugeUrl), 'Oversized active slide media must stay live while active')

    // Navigating away to small slide (256 KiB) immediately evicts huge.png and restores budget compliance.
    await viewer.goToSlide(1)
    await flushMicrotasks()
    assert.equal(internal.mediaUrlCache.has('ppt/media/huge.png'), false, 'Oversized slide media must evict once inactive')
    assert.ok(internal.mediaLru.totalBytes <= budgetBytes, 'Total bytes must return within budget after leaving oversized slide')

    viewer.destroy()
    assert.equal(env.liveUrls.size, 0)
  })
}

function testHostConfigAndPatchContracts() {
  assert.equal(PRESENTATION_MEDIA_CACHE_BUDGET_BYTES, 64 * 1024 * 1024)

  const hookSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/use-presentation-slides.ts'),
    'utf8',
  )
  assert.ok(
    hookSrc.includes('maxMediaCacheBytes: resolvePresentationMediaCacheBudgetBytes()'),
    'use-presentation-slides.ts must pass maxMediaCacheBytes: resolvePresentationMediaCacheBudgetBytes()',
  )
  assert.ok(hookSrc.includes('lazyMedia: true'), 'use-presentation-slides.ts must preserve lazyMedia: true')
  assert.ok(hookSrc.includes('lazySlides: true'), 'use-presentation-slides.ts must preserve lazySlides: true')
}

async function main() {
  testHostConfigAndPatchContracts()
  await testAllFiveAsyncAbortGuardsOnDestroyAndDispose()
  await testBoundedByteBudgetLruPinningAndReRead()
  await testOversizedActiveSlideStillRendersCompletely()
  console.log('Presentation media byte-budget LRU and async abort guard regressions passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
