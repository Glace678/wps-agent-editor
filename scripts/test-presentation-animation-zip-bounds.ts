import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import JSZip from 'jszip'
import {
  createPptxZipXmlReader,
  extractPresentationSlideXml,
} from '../src/lightweight-office/editors/presentation-animation'

function createDomEnv() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
  const globals: Record<string, unknown> = {
    DOMParser: dom.window.DOMParser,
  }
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  return {
    cleanup() {
      for (const [key, desc] of originals) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else Reflect.deleteProperty(globalThis, key)
      }
      dom.window.close()
    },
  }
}

const VALID_PRESENTATION_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'
  + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
  + '<p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>'
  + '</p:presentation>'

const VALID_PRESENTATION_RELS_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
  + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>'
  + '</Relationships>'

const VALID_SLIDE_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
  + '<p:cSld><p:spTree><p:sp><p:txBody><a:p xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:r><a:t>Hello Slide</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>'
  + '</p:sld>'

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0
  for (const chunk of chunks) total += chunk.byteLength
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

interface SyntheticZipEntry {
  name: string
  compressedSize: number
  uncompressedSize: number
  compressionMethod?: number
  useZip64Sizes?: boolean
}

function buildSyntheticCentralDirectoryZip(
  entries: SyntheticZipEntry[],
  options?: { comment?: Uint8Array },
): ArrayBuffer {
  const encoder = new TextEncoder()
  const localParts: Uint8Array[] = []
  const cdParts: Uint8Array[] = []
  let localOffset = 0

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const method = entry.compressionMethod ?? 8
    const lfh = new Uint8Array(30 + nameBytes.byteLength)
    const lfhView = new DataView(lfh.buffer)
    lfhView.setUint32(0, 0x04034b50, true)
    lfhView.setUint16(4, 20, true)
    lfhView.setUint16(8, method, true)
    lfhView.setUint32(18, Math.min(entry.compressedSize, 0xffffffff), true)
    lfhView.setUint32(22, Math.min(entry.uncompressedSize, 0xffffffff), true)
    lfhView.setUint16(26, nameBytes.byteLength, true)
    lfh.set(nameBytes, 30)
    localParts.push(lfh)

    let extra = new Uint8Array(0)
    let cdComp = entry.compressedSize
    let cdUncomp = entry.uncompressedSize
    if (entry.useZip64Sizes || entry.uncompressedSize > 0xffffffff || entry.compressedSize > 0xffffffff) {
      extra = new Uint8Array(4 + 16)
      const exView = new DataView(extra.buffer)
      exView.setUint16(0, 0x0001, true)
      exView.setUint16(2, 16, true)
      exView.setUint32(4, entry.uncompressedSize >>> 0, true)
      exView.setUint32(8, Math.floor(entry.uncompressedSize / 0x100000000), true)
      exView.setUint32(12, entry.compressedSize >>> 0, true)
      exView.setUint32(16, Math.floor(entry.compressedSize / 0x100000000), true)
      cdUncomp = 0xffffffff
      cdComp = 0xffffffff
    }

    const cdh = new Uint8Array(46 + nameBytes.byteLength + extra.byteLength)
    const cdView = new DataView(cdh.buffer)
    cdView.setUint32(0, 0x02014b50, true)
    cdView.setUint16(4, 45, true)
    cdView.setUint16(6, 45, true)
    cdView.setUint16(10, method, true)
    cdView.setUint32(20, cdComp, true)
    cdView.setUint32(24, cdUncomp, true)
    cdView.setUint16(28, nameBytes.byteLength, true)
    cdView.setUint16(30, extra.byteLength, true)
    cdView.setUint32(42, localOffset, true)
    cdh.set(nameBytes, 46)
    cdh.set(extra, 46 + nameBytes.byteLength)
    cdParts.push(cdh)

    localOffset += lfh.byteLength
  }

  const cdBytes = concatBytes(cdParts)
  const comment = options?.comment ?? new Uint8Array(0)
  const eocd = new Uint8Array(22 + comment.byteLength)
  const eocdView = new DataView(eocd.buffer)
  eocdView.setUint32(0, 0x06054b50, true)
  eocdView.setUint16(8, Math.min(entries.length, 0xffff), true)
  eocdView.setUint16(10, Math.min(entries.length, 0xffff), true)
  eocdView.setUint32(12, cdBytes.byteLength, true)
  eocdView.setUint32(16, localOffset, true)
  eocdView.setUint16(20, comment.byteLength, true)
  eocd.set(comment, 22)

  return concatBytes([...localParts, cdBytes, eocd]).slice().buffer
}

function appendZipComment(zipBuffer: ArrayBuffer, comment: Uint8Array): ArrayBuffer {
  const bytes = new Uint8Array(zipBuffer)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let eocdOffset = -1
  for (let pos = bytes.byteLength - 22; pos >= Math.max(0, bytes.byteLength - 22 - 65535); pos--) {
    if (view.getUint32(pos, true) === 0x06054b50) {
      const existingLen = view.getUint16(pos + 20, true)
      if (pos + 22 + existingLen === bytes.byteLength) {
        eocdOffset = pos
        break
      }
    }
  }
  assert.ok(eocdOffset >= 0, 'Expected EOCD in source PPTX')
  const out = new Uint8Array(eocdOffset + 22 + comment.byteLength)
  out.set(bytes.subarray(0, eocdOffset + 22), 0)
  out.set(comment, eocdOffset + 22)
  new DataView(out.buffer).setUint16(eocdOffset + 20, comment.byteLength, true)
  return out.buffer
}

async function testHighRatioZipBombsRejectedBeforeLoadAsync() {
  const originalLoadAsync = JSZip.loadAsync
  let loadAsyncCalls = 0
  JSZip.loadAsync = ((...args: Parameters<typeof JSZip.loadAsync>) => {
    loadAsyncCalls += 1
    return originalLoadAsync.apply(JSZip, args)
  }) as typeof JSZip.loadAsync

  try {
    // 1a. High-ratio ZIP bomb inside ppt/presentation.xml (2 MiB of repetitive padding -> ~2 KiB compressed, > 100:1)
    {
      const zip = new JSZip()
      const padding = ' '.repeat(2 * 1024 * 1024)
      zip.file(
        'ppt/presentation.xml',
        VALID_PRESENTATION_XML.replace('</p:presentation>', `<!--${padding}--></p:presentation>`),
        { compression: 'DEFLATE', compressionOptions: { level: 9 } },
      )
      zip.file('ppt/_rels/presentation.xml.rels', VALID_PRESENTATION_RELS_XML)
      zip.file('ppt/slides/slide1.xml', VALID_SLIDE_XML)
      const bombBuf = await zip.generateAsync({ type: 'arraybuffer' })
      assert.ok(bombBuf.byteLength < 64 * 1024, 'Expected small compressed bomb archive')

      const result = await extractPresentationSlideXml(bombBuf)
      assert.deepEqual(result, [], 'High-ratio presentation.xml bomb must fail closed with []')
      assert.equal(loadAsyncCalls, 0, 'High-ratio presentation.xml bomb must be rejected before JSZip.loadAsync')
    }

    // 1b. High-ratio ZIP bomb inside ppt/slides/slide1.xml
    {
      const zip = new JSZip()
      const padding = 'A'.repeat(2 * 1024 * 1024)
      zip.file('ppt/presentation.xml', VALID_PRESENTATION_XML)
      zip.file('ppt/_rels/presentation.xml.rels', VALID_PRESENTATION_RELS_XML)
      zip.file(
        'ppt/slides/slide1.xml',
        VALID_SLIDE_XML.replace('</p:sld>', `<!--${padding}--></p:sld>`),
        { compression: 'DEFLATE', compressionOptions: { level: 9 } },
      )
      const bombBuf = await zip.generateAsync({ type: 'arraybuffer' })
      assert.ok(bombBuf.byteLength < 64 * 1024, 'Expected small compressed slide bomb archive')

      const result = await extractPresentationSlideXml(bombBuf)
      assert.deepEqual(result, [], 'High-ratio slide1.xml bomb must fail closed with []')
      assert.equal(loadAsyncCalls, 0, 'High-ratio slide1.xml bomb must be rejected before JSZip.loadAsync')
    }
  } finally {
    JSZip.loadAsync = originalLoadAsync
  }
}

async function testStreamingXmlCapsAbortEarlyWithoutFullDecompression() {
  const originalLoadAsync = JSZip.loadAsync
  let maxObservedStreamBytes = 0
  let asyncStringCalls = 0

  JSZip.loadAsync = (async (...args: Parameters<typeof JSZip.loadAsync>) => {
    const zip = await originalLoadAsync.apply(JSZip, args)
    for (const entry of Object.values(zip.files)) {
      const origAsync = entry.async.bind(entry)
      entry.async = ((type: Parameters<typeof entry.async>[0], onUpdate?: Parameters<typeof entry.async>[1]) => {
        if (type === 'string') {
          asyncStringCalls += 1
        }
        return origAsync(type, onUpdate)
      }) as typeof entry.async

      const streamEntry = entry as JSZip.JSZipObject & {
        internalStream: (type: 'uint8array') => JSZip.JSZipStreamHelper<Uint8Array>
      }
      const origInternalStream = streamEntry.internalStream.bind(streamEntry)
      streamEntry.internalStream = (type: 'uint8array') => {
        const helper = origInternalStream(type)
        const origOn = helper.on.bind(helper)
        let entryReadBytes = 0
        helper.on = ((event: string, cb: (...cbArgs: unknown[]) => void) => {
          if (event === 'data') {
            return origOn('data', (chunk: Uint8Array, meta: JSZip.JSZipMetadata) => {
              entryReadBytes += chunk.byteLength
              if (entryReadBytes > maxObservedStreamBytes) {
                maxObservedStreamBytes = entryReadBytes
              }
              cb(chunk, meta)
            })
          }
          return origOn(event as 'end', cb as () => void)
        }) as typeof helper.on
        return helper
      }
    }
    return zip
  }) as typeof JSZip.loadAsync

  try {
    // 2a. Oversized (> 5 MiB) STORE-encoded ppt/presentation.xml passes ratio preflight
    //     but must be aborted early by readZipEntryTextWithLimit and fail closed with [].
    {
      maxObservedStreamBytes = 0
      asyncStringCalls = 0
      const zip = new JSZip()
      const oversizedPayload = 'x'.repeat(7 * 1024 * 1024)
      zip.file(
        'ppt/presentation.xml',
        VALID_PRESENTATION_XML.replace('</p:presentation>', `<!--${oversizedPayload}--></p:presentation>`),
        { compression: 'STORE' },
      )
      zip.file('ppt/_rels/presentation.xml.rels', VALID_PRESENTATION_RELS_XML, { compression: 'STORE' })
      zip.file('ppt/slides/slide1.xml', VALID_SLIDE_XML, { compression: 'STORE' })
      const buf = await zip.generateAsync({ type: 'arraybuffer', compression: 'STORE' })

      const result = await extractPresentationSlideXml(buf)
      assert.deepEqual(result, [], 'Oversized presentation.xml (> 5 MiB) must fail closed with []')
      assert.equal(asyncStringCalls, 0, 'Must stream XML instead of calling entry.async("string")')
      assert.ok(
        maxObservedStreamBytes < 6 * 1024 * 1024,
        `Expected early stream abort near 5 MiB, but read ${maxObservedStreamBytes} bytes`,
      )
    }

    // 2b. Oversized (> 5 MiB) STORE-encoded ppt/slides/slide1.xml passes preflight
    //     but must abort early in streaming reader and return [''] / ''.
    {
      maxObservedStreamBytes = 0
      asyncStringCalls = 0
      const zip = new JSZip()
      const oversizedSlidePayload = 'y'.repeat(7 * 1024 * 1024)
      zip.file('ppt/presentation.xml', VALID_PRESENTATION_XML, { compression: 'STORE' })
      zip.file('ppt/_rels/presentation.xml.rels', VALID_PRESENTATION_RELS_XML, { compression: 'STORE' })
      zip.file(
        'ppt/slides/slide1.xml',
        VALID_SLIDE_XML.replace('</p:sld>', `<!--${oversizedSlidePayload}--></p:sld>`),
        { compression: 'STORE' },
      )
      const buf = await zip.generateAsync({ type: 'arraybuffer', compression: 'STORE' })

      const result = await extractPresentationSlideXml(buf)
      assert.deepEqual(result, [''], 'Oversized slide1.xml (> 5 MiB) must fail closed with [""]')
      assert.equal(asyncStringCalls, 0, 'Must stream slide XML instead of calling entry.async("string")')
      assert.ok(
        maxObservedStreamBytes < 6 * 1024 * 1024,
        `Expected early stream abort near 5 MiB for slide XML, but read ${maxObservedStreamBytes} bytes`,
      )

      // Also check single-slide read via createPptxZipXmlReader
      maxObservedStreamBytes = 0
      const reader = createPptxZipXmlReader(buf)
      try {
        assert.equal(await reader.readSlideXml(0), '')
        assert.equal(asyncStringCalls, 0)
        assert.ok(maxObservedStreamBytes < 6 * 1024 * 1024)
      } finally {
        reader.dispose()
      }
    }
  } finally {
    JSZip.loadAsync = originalLoadAsync
  }
}

async function testCentralDirectoryLimitsRejectedBeforeLoadAsync() {
  const originalLoadAsync = JSZip.loadAsync
  let loadAsyncCalls = 0
  JSZip.loadAsync = ((...args: Parameters<typeof JSZip.loadAsync>) => {
    loadAsyncCalls += 1
    return originalLoadAsync.apply(JSZip, args)
  }) as typeof JSZip.loadAsync

  try {
    // 3a. Entry count > 10,000 rejected in central directory preflight
    {
      const entries: SyntheticZipEntry[] = Array.from({ length: 10_001 }, (_, i) => ({
        name: `ppt/extra/e${i}.xml`,
        compressedSize: 10,
        uncompressedSize: 10,
      }))
      const overflowEntriesBuf = buildSyntheticCentralDirectoryZip(entries)
      const result = await extractPresentationSlideXml(overflowEntriesBuf)
      assert.deepEqual(result, [], 'Archive with > 10,000 entries must fail closed with []')
      assert.equal(loadAsyncCalls, 0, 'Entry-count overflow must be rejected before JSZip.loadAsync')
    }

    // 3b. Single-entry uncompressed size overflow (including ZIP64 extended size)
    {
      const zip64SingleOverflow = buildSyntheticCentralDirectoryZip([
        {
          name: 'ppt/slides/slide1.xml',
          compressedSize: 2 * 1024 * 1024,
          uncompressedSize: 40 * 1024 * 1024,
          useZip64Sizes: true,
        },
      ])
      const result = await extractPresentationSlideXml(zip64SingleOverflow)
      assert.deepEqual(result, [], 'ZIP64 entry exceeding per-entry uncompressed cap must fail closed with []')
      assert.equal(loadAsyncCalls, 0, 'ZIP64 entry overflow must be rejected before JSZip.loadAsync')
    }

    // 3c. Total uncompressed size overflow (> 256 MiB across <= 32 MiB entries)
    {
      const entries: SyntheticZipEntry[] = Array.from({ length: 9 }, (_, i) => ({
        name: `ppt/media/img${i}.bin`,
        compressedSize: 2 * 1024 * 1024,
        uncompressedSize: 30 * 1024 * 1024,
      }))
      const totalOverflowBuf = buildSyntheticCentralDirectoryZip(entries)
      const result = await extractPresentationSlideXml(totalOverflowBuf)
      assert.deepEqual(result, [], 'Archive exceeding total uncompressed cap must fail closed with []')
      assert.equal(loadAsyncCalls, 0, 'Total uncompressed overflow must be rejected before JSZip.loadAsync')
    }

    // 3d. Malformed / truncated non-ZIP buffer rejected before JSZip.loadAsync
    {
      const invalidBuf = new Uint8Array([0x01, 0x02, 0x03, 0x04]).buffer
      const result = await extractPresentationSlideXml(invalidBuf)
      assert.deepEqual(result, [], 'Non-ZIP buffer must fail closed with []')
      assert.equal(loadAsyncCalls, 0, 'Non-ZIP buffer must be rejected before JSZip.loadAsync')
    }
  } finally {
    JSZip.loadAsync = originalLoadAsync
  }
}

async function testValidPptxWithCommentAndSmallHighRatioEntrySucceeds() {
  const zip = new JSZip()
  zip.file('ppt/presentation.xml', VALID_PRESENTATION_XML, { compression: 'DEFLATE', compressionOptions: { level: 9 } })
  zip.file('ppt/_rels/presentation.xml.rels', VALID_PRESENTATION_RELS_XML, { compression: 'DEFLATE', compressionOptions: { level: 9 } })
  // Small (< 1 MiB) repetitive slide XML compresses > 100:1, must NOT trigger false positive
  const smallPadding = ' '.repeat(256 * 1024)
  zip.file(
    'ppt/slides/slide1.xml',
    VALID_SLIDE_XML.replace('</p:sld>', `<!--${smallPadding}--></p:sld>`),
    { compression: 'DEFLATE', compressionOptions: { level: 9 } },
  )

  const rawBuf = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
  // Append a multi-byte UTF-8 trailing ZIP comment to verify EOCD scanning handles comments.
  const comment = new TextEncoder().encode('pptx-archive-comment-多字节注释-🎉')
  const commentedBuf = appendZipComment(rawBuf, comment)

  const slides = await extractPresentationSlideXml(commentedBuf)
  assert.equal(slides.length, 1, 'Valid PPTX archive must return expected slide count')
  assert.match(slides[0], /Hello Slide/, 'Valid PPTX archive must return expected slide XML')
}

async function main() {
  const env = createDomEnv()
  try {
    await testHighRatioZipBombsRejectedBeforeLoadAsync()
    await testStreamingXmlCapsAbortEarlyWithoutFullDecompression()
    await testCentralDirectoryLimitsRejectedBeforeLoadAsync()
    await testValidPptxWithCommentAndSmallHighRatioEntrySucceeds()
    console.log('Presentation animation ZIP preflight and streaming XML cap tests passed')
  } finally {
    env.cleanup()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
