import assert from 'node:assert/strict'
import JSZip from 'jszip'
import {
  MAX_DOCX_INPUT_BYTES,
  MAX_OPC_XML_BYTES,
  MAX_ZIP_ENTRIES,
  escapeOpcAttributeValue,
  handleExportRequest,
  readBoundedUtf8Entry,
  serializeSelfClosingElement,
  serializeXmlPart,
  syncPackageMetadataInZip,
  updateContentTypesInZip,
  type WordExportWorkerRequest,
  type WordExportWorkerResponse,
} from '../src/lightweight-office/word/word-export.worker'
import {
  WORKER_REQUEST_TIMEOUT_MS,
  WordExportWorkerClient,
  type WordExportSnapshotPayload,
} from '../src/lightweight-office/word/word-export-worker-client'

const CONTENT_TYPES_NS = 'http://schemas.openxmlformats.org/package/2006/content-types'
const RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const XML_OPTIONS = { compression: 'DEFLATE' as const, compressionOptions: { level: 6 } }

class FakeWorker {
  readonly postedRequests: WordExportWorkerRequest[] = []
  terminated = false
  private readonly listeners = new Map<string, Set<EventListener>>()
  private readonly onPost?: (
    request: WordExportWorkerRequest,
    worker: FakeWorker,
  ) => void

  constructor(
    onPost?: (request: WordExportWorkerRequest, worker: FakeWorker) => void,
  ) {
    this.onPost = onPost
  }

  addEventListener(type: string, listener: EventListener): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener)
  }

  postMessage(request: WordExportWorkerRequest): void {
    this.postedRequests.push(request)
    this.onPost?.(request, this)
  }

  emitMessage(data: WordExportWorkerResponse): void {
    const event = { data } as MessageEvent<WordExportWorkerResponse>
    for (const listener of this.listeners.get('message') ?? []) {
      listener(event)
    }
  }

  terminate(): void {
    this.terminated = true
  }
}

function createMinimalSnapshot(): WordExportSnapshotPayload {
  return {
    declaration: null,
    xmlParts: {},
    rawUpdatedDocs: {},
    stripSdSpacePaths: [],
    stripAttachedTemplateOnSettings: false,
    originalDocxFile: null,
    baseDocxEntries: [],
    media: {},
    fonts: {},
    compression: 'DEFLATE',
  }
}

async function testOpcAttributeEscaping(): Promise<void> {
  // 1. escapeOpcAttributeValue escapes raw double quotes while preserving &quot;
  assert.equal(
    escapeOpcAttributeValue('a"b&c<d>e'),
    'a&quot;b&amp;c&lt;d&gt;e',
  )
  assert.equal(
    escapeOpcAttributeValue('keep&quot;and"escape'),
    'keep&quot;and&quot;escape',
  )

  // 2. serializeXmlPart escapes XML declaration attribute values
  const serializedXml = serializeXmlPart(
    { name: 'w:document', elements: [] },
    { version: '1.0', encoding: 'UTF-8" evil="1' },
  )
  assert.ok(
    serializedXml.startsWith('<?xml version="1.0" encoding="UTF-8&quot; evil=&quot;1"?>'),
    `XML declaration attributes must be escaped, got: ${serializedXml}`,
  )

  // 3. Single-quoted attributes containing raw " do not escape attributes during syncPackageMetadataInZip
  const zip = new JSZip()
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
      + `<Types xmlns="${CONTENT_TYPES_NS}">`
      + `<Override PartName='/word/custom" injected="1.xml' ContentType='application/xml'/>`
      + `</Types>`,
  )
  zip.file('word/document.xml', '<w:document/>')
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
      + `<Relationships xmlns="${RELS_NS}">`
      + `<Relationship Id='rId1' Type='urn:custom' Target='custom" injected="2.xml'/>`
      + `</Relationships>`,
  )

  await syncPackageMetadataInZip(zip, XML_OPTIONS)

  const syncedCt = await zip.file('[Content_Types].xml')!.async('string')
  assert.ok(
    syncedCt.includes('PartName="/word/custom&quot; injected=&quot;1.xml"'),
    `Single-quoted PartName with double quotes must be escaped, got: ${syncedCt}`,
  )
  assert.ok(
    !syncedCt.includes(' injected="1'),
    `Unescaped injected attribute must not appear in [Content_Types].xml: ${syncedCt}`,
  )

  const syncedRels = await zip.file('_rels/.rels')!.async('string')
  assert.ok(
    syncedRels.includes('Target="custom&quot; injected=&quot;2.xml"'),
    `Single-quoted Target with double quotes must be escaped, got: ${syncedRels}`,
  )
  assert.ok(
    !syncedRels.includes(' injected="2'),
    `Unescaped injected attribute must not appear in _rels/.rels: ${syncedRels}`,
  )

  // 4. Dynamic PartName containing " in updateContentTypesInZip is escaped and not duplicated
  const headerName = 'word/header" injected="1.xml'
  const ctZip = new JSZip()
  ctZip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
      + `<Types xmlns="${CONTENT_TYPES_NS}"></Types>`,
  )
  ctZip.file('word/document.xml', '<w:document/>')
  ctZip.file(headerName, '<w:hdr/>')
  ctZip.file(
    'word/_rels/document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
      + `<Relationships xmlns="${RELS_NS}">`
      + serializeSelfClosingElement('Relationship', {
        Id: 'rId1',
        Type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/header',
        Target: 'header" injected="1.xml',
      })
      + `</Relationships>`,
  )

  await updateContentTypesInZip(ctZip, {}, {}, {}, XML_OPTIONS)
  const updatedCt = await ctZip.file('[Content_Types].xml')!.async('string')
  const expectedAttr = 'PartName="/word/header&quot; injected=&quot;1.xml"'
  const occurrences = updatedCt.split(expectedAttr).length - 1
  assert.equal(
    occurrences,
    1,
    `Expected exactly one escaped Override for dynamic header PartName, got ${occurrences} in: ${updatedCt}`,
  )
  assert.ok(
    !updatedCt.includes(' injected="1'),
    `Dynamic PartName must not inject raw attributes: ${updatedCt}`,
  )
}

async function testBoundedDecompressionAndLimits(): Promise<void> {
  // 1. Streaming decompression rejects an entry exceeding custom maxBytes even when compressed
  const smallZip = new JSZip()
  const payload = `<Types xmlns="${CONTENT_TYPES_NS}"><!--${'x'.repeat(8192)}--></Types>`
  smallZip.file('[Content_Types].xml', payload, { compression: 'DEFLATE' })
  const zipBytes = await smallZip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
  const reloaded = await JSZip.loadAsync(zipBytes)
  const ctEntry = reloaded.file('[Content_Types].xml')
  assert.ok(ctEntry, 'reloaded [Content_Types].xml entry must exist')

  // Verify streaming overflow rejection even if _data.uncompressedSize is bypassed/spoofed
  const internal = ctEntry as unknown as { _data?: { uncompressedSize?: number } }
  const originalUncompressedSize = internal._data?.uncompressedSize
  if (internal._data) {
    internal._data.uncompressedSize = 100
  }
  await assert.rejects(
    () => readBoundedUtf8Entry(ctEntry, 1024),
    /exceeded maximum allowed size/i,
    'readBoundedUtf8Entry must abort streaming decompression when actual bytes exceed limit',
  )
  if (internal._data) {
    internal._data.uncompressedSize = originalUncompressedSize
  }

  // Verify fast-fail on declared uncompressedSize
  await assert.rejects(
    () => readBoundedUtf8Entry(ctEntry, 1024),
    /exceeds maximum allowed size/i,
    'readBoundedUtf8Entry must fast-fail when declared uncompressedSize exceeds limit',
  )

  // Verify valid bounded read succeeds
  const decoded = await readBoundedUtf8Entry(ctEntry, 16 * 1024)
  assert.equal(decoded, payload)

  // 2. Fallback path when internalStream is absent (mock entry)
  const mockEntry = {
    name: '[Content_Types].xml',
    async: async () => new Uint8Array(2048),
  } as unknown as JSZip.JSZipObject
  await assert.rejects(
    () => readBoundedUtf8Entry(mockEntry, 1024),
    /exceeds maximum allowed size/i,
    'readBoundedUtf8Entry fallback must enforce maxBytes',
  )

  // 3. handleExportRequest rejects >16 MiB [Content_Types].xml in originalDocxBuffer
  const bombZip = new JSZip()
  const oversizedCt =
    `<Types xmlns="${CONTENT_TYPES_NS}"><!--${'a'.repeat(MAX_OPC_XML_BYTES + 1024)}--></Types>`
  bombZip.file('[Content_Types].xml', oversizedCt, { compression: 'DEFLATE' })
  bombZip.file('word/document.xml', '<w:document/>', { compression: 'DEFLATE' })
  const bombBuffer = await bombZip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
  assert.ok(
    bombBuffer.byteLength < 1024 * 1024,
    'Compressed oversized [Content_Types].xml test fixture should be compact',
  )

  await assert.rejects(
    () =>
      handleExportRequest({
        id: 1,
        declaration: null,
        xmlParts: {},
        rawUpdatedDocs: {},
        stripSdSpacePaths: [],
        stripAttachedTemplateOnSettings: false,
        originalDocxBuffer: bombBuffer,
        baseDocxEntries: null,
        media: {},
        fonts: {},
        compression: 'DEFLATE',
      }),
    /exceeds? maximum allowed size/i,
    'handleExportRequest must reject >16 MiB [Content_Types].xml',
  )

  // 4. handleExportRequest rejects originalDocxBuffer larger than MAX_DOCX_INPUT_BYTES
  const oversizedInput = { byteLength: MAX_DOCX_INPUT_BYTES + 1 } as unknown as ArrayBuffer
  await assert.rejects(
    () =>
      handleExportRequest({
        id: 2,
        declaration: null,
        xmlParts: {},
        rawUpdatedDocs: {},
        stripSdSpacePaths: [],
        stripAttachedTemplateOnSettings: false,
        originalDocxBuffer: oversizedInput,
        baseDocxEntries: null,
        media: {},
        fonts: {},
        compression: 'DEFLATE',
      }),
    /DOCX input exceeds maximum allowed size/i,
    'handleExportRequest must reject originalDocxBuffer exceeding MAX_DOCX_INPUT_BYTES',
  )

  // 5. handleExportRequest rejects baseDocxEntries exceeding MAX_ZIP_ENTRIES
  const tooManyEntries = Array.from({ length: MAX_ZIP_ENTRIES + 1 }, (_, i) => ({
    name: `word/part${i}.xml`,
    content: '<x/>',
  }))
  await assert.rejects(
    () =>
      handleExportRequest({
        id: 3,
        declaration: null,
        xmlParts: {},
        rawUpdatedDocs: {},
        stripSdSpacePaths: [],
        stripAttachedTemplateOnSettings: false,
        originalDocxBuffer: null,
        baseDocxEntries: tooManyEntries,
        media: {},
        fonts: {},
        compression: 'DEFLATE',
      }),
    /exceed maximum allowed entry count/i,
    'handleExportRequest must reject archives exceeding MAX_ZIP_ENTRIES',
  )
}

async function testWorkerClientTimeoutAndRecovery(): Promise<void> {
  assert.equal(WORKER_REQUEST_TIMEOUT_MS, 60_000)

  const createdWorkers: FakeWorker[] = []
  const client = new WordExportWorkerClient({
    requestTimeoutMs: 40,
    idleTimeoutMs: 30_000,
    createWorker: () => {
      const workerIndex = createdWorkers.length
      const worker = new FakeWorker((request, selfWorker) => {
        if (workerIndex === 0) {
          // First worker hangs indefinitely without replying
          return
        }
        // Second worker succeeds promptly
        const output = new Uint8Array([0x50, 0x4b, 0x03, 0x04]).buffer
        queueMicrotask(() => {
          selfWorker.emitMessage({ id: request.id, ok: true, buffer: output })
        })
      })
      createdWorkers.push(worker)
      return worker as unknown as Worker
    },
  })

  try {
    // 1. First request hangs -> times out, terminates worker #0, rejects promise
    await assert.rejects(
      () => client.packageDocx(createMinimalSnapshot()),
      /timed out after 40ms/i,
      'Hung worker request must reject with timeout error',
    )
    assert.equal(createdWorkers.length, 1)
    assert.equal(
      createdWorkers[0].terminated,
      true,
      'Timed-out worker must be forcefully terminated',
    )

    // 2. Subsequent request automatically spawns fresh worker #1 and succeeds
    const blob = await client.packageDocx(createMinimalSnapshot())
    assert.ok(blob instanceof Blob, 'Recovery export must resolve to a Blob')
    assert.equal(createdWorkers.length, 2, 'Client must spawn a new worker after circuit-breaking')
    assert.equal(createdWorkers[1].terminated, false)
    const bytes = new Uint8Array(await blob.arrayBuffer())
    assert.deepEqual(Array.from(bytes), [0x50, 0x4b, 0x03, 0x04])
  } finally {
    client.dispose()
  }

  assert.equal(
    createdWorkers[1].terminated,
    true,
    'dispose() must terminate the active worker and clear idle timer',
  )

  // 3. dispose() cancels in-flight request by resolving to null without throwing
  const disposeWorkers: FakeWorker[] = []
  const disposeClient = new WordExportWorkerClient({
    requestTimeoutMs: 5_000,
    createWorker: () => {
      const worker = new FakeWorker()
      disposeWorkers.push(worker)
      return worker as unknown as Worker
    },
  })
  try {
    const pendingPromise = disposeClient.packageDocx(createMinimalSnapshot())
    // Yield a microtask so packageDocx registers pending request
    await Promise.resolve()
    disposeClient.dispose()
    const result = await pendingPromise
    assert.equal(result, null, 'dispose() must resolve in-flight request to null')
    assert.equal(disposeWorkers[0]?.terminated, true)
  } finally {
    disposeClient.dispose()
  }
}

async function main(): Promise<void> {
  await testOpcAttributeEscaping()
  await testBoundedDecompressionAndLimits()
  await testWorkerClientTimeoutAndRecovery()
  console.log('word-export-worker-bounds tests passed')
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
