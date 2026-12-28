import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import esbuild from 'esbuild'
import JSZip from 'jszip'
import {
  clearPreparedFileCache,
  getPreparedFileCacheStats,
  readWordBuffer,
} from '../src/lightweight-office/utils/file-io'
import { desktopApi } from '../src/platform'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const chunksDir = path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks')

// Minimal valid 1x1 PNG (67 bytes) for embedded media roundtrip fidelity tests.
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII='
const SAMPLE_PNG_BYTES = Buffer.from(SAMPLE_PNG_BASE64, 'base64')

async function buildDocxWithImages(
  pngBytes: Uint8Array,
  options: { imageCount?: number; xmlCount?: number; compression?: 'STORE' | 'DEFLATE' } = {},
): Promise<Uint8Array> {
  const imageCount = options.imageCount ?? 1
  const xmlCount = options.xmlCount ?? 1
  const compression = options.compression ?? 'DEFLATE'
  const zip = new JSZip()
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8"?>'
      + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Default Extension="png" ContentType="image/png"/>'
      + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
      + '</Types>',
    { compression },
  )
  zip.file(
    'word/document.xml',
    '<?xml version="1.0" encoding="UTF-8"?>'
      + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
      + '<w:body><w:p><w:r><w:t>Image fidelity test</w:t></w:r></w:p></w:body>'
      + '</w:document>',
    { compression },
  )
  for (let i = 1; i < xmlCount; i += 1) {
    zip.file(
      `word/header${i}.xml`,
      `<?xml version="1.0" encoding="UTF-8"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>Header ${i}</w:t></w:r></w:p></w:hdr>`,
      { compression },
    )
  }
  for (let i = 1; i <= imageCount; i += 1) {
    zip.file(`word/media/image${i}.png`, pngBytes, { compression })
  }
  return zip.generateAsync({ type: 'uint8array', compression })
}

function withDeviceMemory<T>(value: number | undefined, fn: () => T): T {
  const nav = globalThis.navigator as Navigator & { deviceMemory?: number }
  const prevDesc = Object.getOwnPropertyDescriptor(nav, 'deviceMemory')
  Object.defineProperty(nav, 'deviceMemory', {
    configurable: true,
    writable: true,
    value,
  })
  try {
    return fn()
  } finally {
    if (prevDesc) {
      Object.defineProperty(nav, 'deviceMemory', prevDesc)
    } else {
      delete nav.deviceMemory
    }
  }
}

async function loadIsolatedEditorPreload() {
  const rawSource = readFileSync(
    path.join(root, 'src', 'lightweight-office', 'utils', 'editor-preload.ts'),
    'utf8',
  )
  const { code } = esbuild.transformSync(rawSource, {
    loader: 'ts',
    format: 'esm',
    target: 'es2022',
  })
  const loadedSpecifiers: string[] = []
  const harnessKey = `__wordMemoryPreloadHarness_${Date.now()}_${Math.random().toString(36).slice(2)}`
  ;(globalThis as Record<string, unknown>)[harnessKey] = {
    getDocKind(filePath: string) {
      const lower = filePath.toLowerCase()
      if (lower.endsWith('.docx') || lower.endsWith('.doc') || lower.endsWith('.odt')) return 'word'
      if (lower.endsWith('.pdf')) return 'pdf'
      return 'unknown'
    },
    loadEditor(specifier: string) {
      loadedSpecifiers.push(specifier)
      return Promise.resolve({ default: () => null })
    },
  }
  const rewritten = code
    .replace(
      /import\s*\{\s*getDocKind\s*\}\s*from\s*['"]\.\/file-io['"];?/,
      `const { getDocKind } = globalThis[${JSON.stringify(harnessKey)}];`,
    )
    .replace(
      /import\(\s*(['"]\.\.\/editors\/[^'"]+['"])\s*\)/g,
      `globalThis[${JSON.stringify(harnessKey)}].loadEditor($1)`,
    )
  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(rewritten).toString('base64')}`
  )
  return {
    mod,
    loadedSpecifiers,
    cleanup() {
      delete (globalThis as Record<string, unknown>)[harnessKey]
    },
  }
}

async function main() {
  const zipperFiles = readdirSync(chunksDir)
    .filter((name) => /^DocxZipper-.*\.es\.js$/.test(name))
    .sort()
  assert.equal(zipperFiles.length, 1, `Expected one ESM DocxZipper chunk, found ${zipperFiles.length}`)
  const zipperFile = zipperFiles[0]
  const zipperModuleUrl = pathToFileURL(path.join(chunksDir, zipperFile)).href
  const zipperMod = await import(zipperModuleUrl)
  interface DocxZipperInstance {
    getDocxData: (file: Uint8Array, isNode?: boolean) => Promise<Array<{ name: string; content: string }>>
    unzip: (file: Uint8Array) => Promise<JSZip>
    media: Record<string, string>
    mediaFiles: Record<string, string>
    destroy: () => void
  }
  const DocxZipper = Object.values(zipperMod).find(
    (entry: unknown) => typeof entry === 'function' && 'revokeMediaUrls' in entry,
  ) as ((new () => DocxZipperInstance) & { revokeMediaUrls: (media: Record<string, string>) => void }) | undefined
  assert.ok(DocxZipper, 'patched DocxZipper class with static revokeMediaUrls must be exported')

  // 1. DocxZipper tracks every URL.createObjectURL, revokes 100% on destroy / revokeMediaUrls,
  //    and preserves byte-exact PNG media fidelity for both STORE and DEFLATE entries
  //    without retaining a duplicate u8 closure.
  for (const compression of ['STORE', 'DEFLATE'] as const) {
    const docxBytes = await buildDocxWithImages(SAMPLE_PNG_BYTES, { imageCount: 1, compression })
    const originalCreate = URL.createObjectURL
    const originalRevoke = URL.revokeObjectURL
    const activeUrls = new Set<string>()
    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    let seq = 0

    URL.createObjectURL = ((blob: Blob) => {
      assert.ok(blob instanceof Blob, 'DocxZipper should pass a Blob/File to URL.createObjectURL')
      const url = `blob:test-docx-${compression}/${++seq}`
      activeUrls.add(url)
      createdUrls.push(url)
      return url
    }) as typeof URL.createObjectURL

    URL.revokeObjectURL = ((url: string) => {
      revokedUrls.push(url)
      activeUrls.delete(url)
    }) as typeof URL.revokeObjectURL

    try {
      const zipper: DocxZipperInstance = new DocxZipper()
      await zipper.getDocxData(docxBytes, false)

      assert.equal(createdUrls.length, 1, `expected 1 object URL created for embedded PNG (${compression})`)
      assert.equal(zipper.media['word/media/image1.png'], createdUrls[0])

      // Lazy base64 getter reads synchronously from zipEntry and matches original PNG bytes.
      const dataUri: string = zipper.mediaFiles['word/media/image1.png']
      assert.ok(dataUri.startsWith('data:image/png;base64,'), 'mediaFiles getter should emit PNG data URI')
      const decoded = Buffer.from(dataUri.slice('data:image/png;base64,'.length), 'base64')
      assert.deepEqual(
        decoded,
        SAMPLE_PNG_BYTES,
        `decoded mediaFiles PNG bytes must match original byte-for-byte (${compression})`,
      )
      // Repeat access returns cached encoded value.
      assert.equal(zipper.mediaFiles['word/media/image1.png'], dataUri)

      // Revoking via static revokeMediaUrls revokes 100% of created URLs.
      DocxZipper.revokeMediaUrls(zipper.media)
      assert.equal(activeUrls.size, 0, 'all created blob: object URLs must be revoked on destroy')
      assert.deepEqual(revokedUrls, createdUrls)

      // Calling destroy / revokeMediaUrls again is idempotent.
      DocxZipper.revokeMediaUrls(zipper.media)
      zipper.destroy()
      assert.equal(revokedUrls.length, createdUrls.length)
    } finally {
      URL.createObjectURL = originalCreate
      URL.revokeObjectURL = originalRevoke
    }
  }

  // 2. Bounded unzip concurrency: 16 entries must never exceed 4 concurrent zipEntry.async calls.
  {
    const docxBytes = await buildDocxWithImages(SAMPLE_PNG_BYTES, {
      imageCount: 8,
      xmlCount: 7,
      compression: 'DEFLATE',
    })
    const originalCreate = URL.createObjectURL
    const originalRevoke = URL.revokeObjectURL
    let seq = 0
    URL.createObjectURL = (() => `blob:test-concurrency/${++seq}`) as typeof URL.createObjectURL
    URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL

    try {
      const zipper: DocxZipperInstance = new DocxZipper()
      const origUnzip = zipper.unzip.bind(zipper)
      let inFlight = 0
      let peakInFlight = 0
      let totalAsyncCalls = 0
      zipper.unzip = async (input: Uint8Array) => {
        const archive = await origUnzip(input)
        for (const entry of Object.values(archive.files)) {
          const origAsync = entry.async.bind(entry)
          entry.async = (async (type: Parameters<typeof origAsync>[0], onUpdate?: Parameters<typeof origAsync>[1]) => {
            inFlight += 1
            totalAsyncCalls += 1
            if (inFlight > peakInFlight) peakInFlight = inFlight
            try {
              await new Promise((resolve) => setTimeout(resolve, 8))
              return await origAsync(type, onUpdate)
            } finally {
              inFlight -= 1
            }
          }) as typeof entry.async
        }
        return archive
      }

      const xmlFiles = await zipper.getDocxData(docxBytes, false)
      assert.ok(totalAsyncCalls >= 16, `expected >= 16 entry decompressions, got ${totalAsyncCalls}`)
      assert.ok(peakInFlight <= 4, `DocxZipper unzip concurrency must be capped at 4, observed ${peakInFlight}`)
      assert.ok(peakInFlight >= 2, `DocxZipper worker pool should utilize concurrent workers, observed ${peakInFlight}`)
      assert.equal(xmlFiles.length, 8, 'expected [Content_Types].xml + document.xml + 6 headers')
      assert.equal(Object.keys(zipper.media).length, 8, 'expected all 8 embedded PNGs to produce object URLs')
      zipper.destroy()
    } finally {
      URL.createObjectURL = originalCreate
      URL.revokeObjectURL = originalRevoke
    }
  }

  // 3. readWordBuffer({ skipCache: true }) bypasses frontend preparedFileCache while default caches.
  {
    clearPreparedFileCache()
    const prevStat = desktopApi.files.stat
    const prevPrepareWord = desktopApi.documents.prepareWord
    let prepareCalls = 0
    let statCalls = 0
    const payload = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00])
    desktopApi.files.stat = async () => {
      statCalls += 1
      return {
        exists: true,
        size: payload.byteLength,
        modifiedAt: 1700000099999,
        createdAt: 1700000099999,
        extension: 'docx',
        isDirectory: false,
      }
    }
    desktopApi.documents.prepareWord = async () => {
      prepareCalls += 1
      return {
        data: new Uint8Array(payload),
        encoding: 'binary',
        convertedFromLegacy: false,
        converter: null,
        nativeConversionFailed: false,
        normalizedLegacyImageCount: 0,
        normalizedTableCount: 0,
        removedUnderlineRunCount: 0,
      }
    }
    try {
      const bypassed = await readWordBuffer('/tmp/skip-cache-test.docx', { skipCache: true })
      assert.equal(bypassed.buffer.byteLength, payload.byteLength)
      assert.equal(prepareCalls, 1)
      assert.equal(statCalls, 0, 'skipCache: true should avoid unnecessary frontend stat calls')
      assert.equal(getPreparedFileCacheStats().entries, 0, 'skipCache: true must not populate preparedFileCache')
      assert.equal(getPreparedFileCacheStats().bytes, 0)

      // Default readWordBuffer still populates preparedFileCache.
      const cached = await readWordBuffer('/tmp/skip-cache-test.docx')
      assert.equal(cached.buffer.byteLength, payload.byteLength)
      assert.equal(prepareCalls, 2)
      assert.equal(getPreparedFileCacheStats().entries, 1)

      // Calling with skipCache: true even when an entry exists bypasses the cache.
      await readWordBuffer('/tmp/skip-cache-test.docx', { skipCache: true })
      assert.equal(prepareCalls, 3, 'skipCache: true must bypass an existing preparedFileCache entry')
    } finally {
      desktopApi.files.stat = prevStat
      desktopApi.documents.prepareWord = prevPrepareWord
      clearPreparedFileCache()
    }
  }

  // 4. Tier-gated hover preload: low (2 GiB) & medium (4 GiB) skip speculative Word hover preload,
  //    high (8 GiB) allows it, and explicit preloadEditorForPath works on all tiers.
  {
    const runTierCheck = async (deviceMemoryGb: number, filePath: string) => {
      const h = await loadIsolatedEditorPreload()
      try {
        withDeviceMemory(deviceMemoryGb, () => {
          h.mod.scheduleHoverEditorPreload(filePath, 0)
        })
        await new Promise((resolve) => setTimeout(resolve, 40))
        return [...h.loadedSpecifiers]
      } finally {
        h.mod.cancelHoverEditorPreload()
        h.cleanup()
      }
    }

    assert.deepEqual(
      await runTierCheck(2, 'quarterly.docx'),
      [],
      'low memory tier (2 GiB) must skip speculative Word hover preload',
    )
    assert.deepEqual(
      await runTierCheck(4, 'quarterly.docx'),
      [],
      'medium memory tier (4 GiB) must skip speculative Word hover preload',
    )
    assert.deepEqual(
      await runTierCheck(8, 'quarterly.docx'),
      ['../editors/WordEditor'],
      'high memory tier (8 GiB) should allow Word hover preload',
    )
    assert.deepEqual(
      await runTierCheck(4, 'manual.pdf'),
      ['../editors/PdfViewer'],
      'non-Word hover preload remains enabled on medium tier',
    )

    // Explicit open via preloadEditorForPath must still load WordEditor on low tier.
    const explicitHarness = await loadIsolatedEditorPreload()
    try {
      withDeviceMemory(2, () => {
        explicitHarness.mod.preloadEditorForPath('quarterly.docx')
      })
      assert.deepEqual(
        explicitHarness.loadedSpecifiers,
        ['../editors/WordEditor'],
        'explicit open must load WordEditor even on low memory tier',
      )
    } finally {
      explicitHarness.cleanup()
    }
  }

  // 5. Source-level contracts for WordEditor and DocxZipper.
  {
    const wordEditorSrc = readFileSync(
      path.join(root, 'src', 'lightweight-office', 'editors', 'WordEditor.tsx'),
      'utf8',
    )
    assert.match(
      wordEditorSrc,
      /current\.html === '' && current\.outline\.length === 0[\s\S]*?\{ html: '', outline: \[\] \}/,
      'WordEditor must reset viewSnapshot to { html: "", outline: [] } when returning to page view',
    )
    assert.doesNotMatch(
      wordEditorSrc,
      /void\s+import\(\s*['"]superdoc['"]\s*\)/,
      'WordEditor must not eagerly import superdoc at module top level',
    )
    assert.match(
      wordEditorSrc,
      /readWordBuffer\(\s*filePath\s*,\s*\{\s*skipCache:\s*true\s*\}\s*\)/,
      'WordEditor must bypass frontend preparedFileCache via readWordBuffer(filePath, { skipCache: true })',
    )
    assert.match(
      wordEditorSrc,
      /documentRef\.current\s*=\s*document/,
      'WordEditor must preserve documentRef identity so validateWordExportBlob prevents unedited fallback overwrites',
    )

    const zipperSrc = readFileSync(path.join(chunksDir, zipperFile), 'utf8')
    assert.match(zipperSrc, /var DOCX_UNZIP_CONCURRENCY = 4;/, 'DocxZipper must define DOCX_UNZIP_CONCURRENCY = 4')
    assert.match(zipperSrc, /runWithConcurrency\(files,\s*DOCX_UNZIP_CONCURRENCY/, 'DocxZipper must bound unzip concurrency via runWithConcurrency')
    assert.match(zipperSrc, /u8 = null;/, 'DocxZipper must clear u8 immediately after creating object URL')
    assert.match(zipperSrc, /readZipEntryBytesSync\(lazyEntry\)/, 'DocxZipper mediaFiles getter must read lazily from zipEntry instead of retaining u8')
    assert.doesNotMatch(
      zipperSrc,
      /Object\.defineProperty\(this\.mediaFiles[\s\S]*?uint8ArrayToBase64\(u8\)/,
      'DocxZipper mediaFiles getter must not retain u8 in its closure',
    )

    const cjsZipperFiles = readdirSync(chunksDir)
      .filter((name) => /^DocxZipper-.*\.cjs$/.test(name))
      .sort()
    assert.equal(cjsZipperFiles.length, 1, `Expected one CJS DocxZipper chunk, found ${cjsZipperFiles.length}`)
    const cjsZipperSrc = readFileSync(path.join(chunksDir, cjsZipperFiles[0]), 'utf8')
    for (const marker of [
      'DOCX_UNZIP_CONCURRENCY = 4',
      'runWithConcurrency(',
      'readZipEntryBytesSync(',
      'static resolveMediaDataUri(media, keyOrUrl)',
      'var blobUrlToZipper = new Map();',
      'u8 = null;',
    ]) {
      assert.ok(
        cjsZipperSrc.includes(marker),
        `CJS DocxZipper chunk (${cjsZipperFiles[0]}) must match ESM marker: ${marker}`,
      )
    }
  }

  // 6. SuperDoc clipboard serialization converts ephemeral blob: URLs to persistent
  //    data:image/...;base64,... URIs (with 25 MiB cap) so external apps and cross-document
  //    paste remain readable after DocxZipper.revokeMediaUrls().
  {
    const converterFiles = readdirSync(chunksDir)
      .filter((name) => /^SuperConverter-.*\.es\.js$/.test(name))
      .sort()
    assert.equal(converterFiles.length, 1, `Expected one ESM SuperConverter chunk, found ${converterFiles.length}`)
    const converterMod = (await import(
      pathToFileURL(path.join(chunksDir, converterFiles[0])).href,
    )) as Record<string, unknown>

    const collectReferencedImageMediaForClipboard = converterMod.fa as (
      sliceJson: string,
      editor: unknown,
      options?: { maxBytes?: number },
    ) => string
    const inlineClipboardContainerBlobImages = converterMod.inlineClipboardContainerBlobImages as (
      container: unknown,
      editor: unknown,
      options?: { maxBytes?: number },
    ) => { inlinedCount: number; skippedOverLimitCount: number; totalBytes: number }
    const applySuperdocClipboardMedia = converterMod.applySuperdocClipboardMedia as (
      editor: unknown,
      clipboardData: { getData?: (mime: string) => string } | null,
      sliceJson?: string | null,
      mediaJson?: string,
    ) => string | null
    const maxClipboardMediaBytes = converterMod.MAX_CLIPBOARD_MEDIA_BYTES as number

    assert.equal(typeof collectReferencedImageMediaForClipboard, 'function')
    assert.equal(typeof inlineClipboardContainerBlobImages, 'function')
    assert.equal(typeof applySuperdocClipboardMedia, 'function')
    assert.equal(maxClipboardMediaBytes, 25 * 1024 * 1024, 'clipboard media cap must align with 25 MiB')

    const resolveMediaDataUri = (DocxZipper as unknown as {
      resolveMediaDataUri: (media: Record<string, string> | null, keyOrUrl: string) => string | null
    }).resolveMediaDataUri
    assert.equal(typeof resolveMediaDataUri, 'function')

    const docxBytes = await buildDocxWithImages(SAMPLE_PNG_BYTES, { imageCount: 1, compression: 'DEFLATE' })
    const originalCreate = URL.createObjectURL
    const originalRevoke = URL.revokeObjectURL
    const activeUrls = new Set<string>()
    let seq = 0

    URL.createObjectURL = ((blob: Blob) => {
      assert.ok(blob instanceof Blob)
      const url = `blob:test-clipboard-doc-a/${++seq}`
      activeUrls.add(url)
      return url
    }) as typeof URL.createObjectURL
    URL.revokeObjectURL = ((url: string) => {
      activeUrls.delete(url)
    }) as typeof URL.revokeObjectURL

    try {
      const zipperA: DocxZipperInstance = new DocxZipper()
      await zipperA.getDocxData(docxBytes, false)
      const blobUrl = zipperA.media['word/media/image1.png']
      assert.ok(blobUrl.startsWith('blob:'), 'DocxZipper.media should hold a blob: URL before revoke')

      const preExistingDataUri = `data:image/png;base64,${SAMPLE_PNG_BASE64}`
      const editorA = {
        storage: {
          image: {
            media: {
              ...zipperA.media,
              'word/media/inline-data.png': preExistingDataUri,
            },
            mediaFiles: zipperA.mediaFiles,
          },
        },
        options: {
          media: zipperA.media,
          mediaFiles: zipperA.mediaFiles,
        },
      }

      const sliceJson = JSON.stringify({
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'image', attrs: { src: 'word/media/image1.png' } },
              { type: 'image', attrs: { src: 'word/media/inline-data.png' } },
            ],
          },
          {
            type: 'shapeGroup',
            attrs: {
              shapes: [{ attrs: { src: 'word/media/image1.png' } }],
            },
          },
        ],
      })

      // 6a. collectReferencedImageMediaForClipboard converts blob: URLs to data:image/png;base64,...
      //     and preserves existing data: URIs without leaking any blob: prefix.
      const mediaJson = collectReferencedImageMediaForClipboard(sliceJson, editorA)
      assert.ok(mediaJson.length > 0, 'collectReferencedImageMediaForClipboard must return serialized media JSON')
      assert.ok(!mediaJson.includes('blob:'), 'clipboard media JSON must not contain any blob: URL')
      const parsedMedia = JSON.parse(mediaJson) as Record<string, string>
      assert.ok(
        parsedMedia['word/media/image1.png'].startsWith('data:image/png;base64,'),
        'blob-backed image must resolve to data:image/png;base64,...',
      )
      const decodedCopiedPng = Buffer.from(
        parsedMedia['word/media/image1.png'].slice('data:image/png;base64,'.length),
        'base64',
      )
      assert.deepEqual(decodedCopiedPng, SAMPLE_PNG_BYTES, 'copied PNG data URI must match original bytes')
      assert.equal(
        parsedMedia['word/media/inline-data.png'],
        preExistingDataUri,
        'existing data: URI must be preserved unchanged',
      )

      // 6b. inlineClipboardContainerBlobImages rewrites <img src="blob:..."> (both with data-src
      //     and with only src="blob:...") into persistent data:image/png;base64,... for text/html.
      const makeMockImg = (initialAttrs: Record<string, string>) => {
        const attrs = new Map<string, string>(Object.entries(initialAttrs))
        return {
          getAttribute(name: string): string | null {
            return attrs.get(name) ?? null
          },
          setAttribute(name: string, value: string): void {
            attrs.set(name, value)
          },
          removeAttribute(name: string): void {
            attrs.delete(name)
          },
          toHtml(): string {
            const parts: string[] = []
            for (const [k, v] of attrs.entries()) {
              parts.push(`${k}="${v}"`)
            }
            return `<img ${parts.join(' ')}>`
          },
        }
      }

      const imgWithDataSrc = makeMockImg({ 'data-src': 'word/media/image1.png', src: blobUrl })
      const imgWithBlobOnly = makeMockImg({ src: blobUrl })
      const imgAlreadyData = makeMockImg({ src: preExistingDataUri })
      const mockContainer = {
        querySelectorAll(selector: string) {
          if (selector === 'img') {
            return [imgWithDataSrc, imgWithBlobOnly, imgAlreadyData]
          }
          return []
        },
      }
      const inlineResult = inlineClipboardContainerBlobImages(mockContainer, editorA)
      assert.equal(inlineResult.inlinedCount, 2, 'both blob: <img> nodes must be rewritten to data: URIs')
      assert.equal(inlineResult.skippedOverLimitCount, 0)
      const serializedHtml = [imgWithDataSrc, imgWithBlobOnly, imgAlreadyData].map((el) => el.toHtml()).join('')
      assert.ok(!serializedHtml.includes('blob:'), 'serialized text/html must not contain any blob: prefix')
      assert.ok(
        imgWithDataSrc.getAttribute('src')?.startsWith('data:image/png;base64,'),
        'data-src mapped <img> must have data:image/png;base64,... src',
      )
      assert.ok(
        imgWithBlobOnly.getAttribute('src')?.startsWith('data:image/png;base64,'),
        'blob-only <img> must resolve via reverse lookup to data:image/png;base64,... src',
      )
      assert.equal(imgAlreadyData.getAttribute('src'), preExistingDataUri)

      // 6c. 25 MiB cap enforcement: over-limit images are skipped (never leaking blob:) with a warning.
      const prevWarn = console.warn
      const warnings: string[] = []
      console.warn = (...args: unknown[]) => {
        warnings.push(args.map((arg) => String(arg)).join(' '))
      }
      try {
        const cappedMediaJson = collectReferencedImageMediaForClipboard(sliceJson, editorA, { maxBytes: 16 })
        assert.equal(cappedMediaJson, '', 'over-limit image must be skipped from clipboard media JSON')
        const cappedImg = makeMockImg({ 'data-src': 'word/media/image1.png', src: blobUrl })
        const cappedContainer = {
          querySelectorAll(selector: string) {
            if (selector === 'img') {
              return [cappedImg]
            }
            return []
          },
        }
        const cappedInline = inlineClipboardContainerBlobImages(cappedContainer, editorA, { maxBytes: 16 })
        assert.equal(cappedInline.inlinedCount, 0)
        assert.equal(cappedInline.skippedOverLimitCount, 1)
        assert.equal(cappedImg.getAttribute('src'), null, 'over-limit blob src must be removed rather than leaked')
        assert.equal(cappedImg.getAttribute('data-clipboard-image-omitted'), 'size-limit')
        assert.ok(warnings.length >= 2, 'over-limit skips must emit console.warn notices')
      } finally {
        console.warn = prevWarn
      }

      // 6d. After DocxZipper.revokeMediaUrls(zipperA.media), Doc A blob URLs are 100% revoked
      //     and pasting into Document B still yields a complete, byte-exact data:image/png;base64,...
      DocxZipper.revokeMediaUrls(zipperA.media)
      assert.equal(activeUrls.size, 0, 'Doc A object URLs must be revoked before pasting into Doc B')
      assert.equal(
        resolveMediaDataUri(zipperA.media, blobUrl),
        null,
        'revoked DocxZipper blob URL must be removed from lookup table to prevent leaks',
      )

      const editorB = {
        storage: {
          image: {
            media: {
              'word/media/image1.png': 'data:image/png;base64,EXISTING_DOC_B_IMAGE',
            } as Record<string, string>,
          },
        },
        options: {},
      }
      const rewrittenSliceJson = applySuperdocClipboardMedia(
        editorB,
        {
          getData(mime: string) {
            if (mime === 'application/x-superdoc-media') {
              return mediaJson
            }
            return ''
          },
        },
        sliceJson,
        mediaJson,
      )
      assert.ok(rewrittenSliceJson, 'applySuperdocClipboardMedia must return updated slice JSON for Doc B')
      const rewrittenSlice = JSON.parse(rewrittenSliceJson) as {
        content: Array<{ content?: Array<{ attrs?: { src?: string } }> }>
      }
      const pastedSrcKey = rewrittenSlice.content[0]?.content?.[0]?.attrs?.src
      assert.ok(pastedSrcKey && pastedSrcKey !== 'word/media/image1.png', 'colliding image path in Doc B must be renamed')
      const pastedDataUri = editorB.storage.image.media[pastedSrcKey]
      assert.ok(
        typeof pastedDataUri === 'string' && pastedDataUri.startsWith('data:image/png;base64,'),
        'pasted image in Doc B must remain a readable data:image/png;base64,... URI after Doc A revoke',
      )
      const decodedPastedPng = Buffer.from(
        pastedDataUri.slice('data:image/png;base64,'.length),
        'base64',
      )
      assert.deepEqual(decodedPastedPng, SAMPLE_PNG_BYTES, 'pasted PNG bytes in Doc B must match original byte-for-byte')
    } finally {
      URL.createObjectURL = originalCreate
      URL.revokeObjectURL = originalRevoke
    }

    // 6e. Verify CJS chunk parity for SuperConverter and src layout chunks.
    const cjsConverterFiles = readdirSync(chunksDir)
      .filter((name) => /^SuperConverter-.*\.cjs$/.test(name))
      .sort()
    assert.equal(cjsConverterFiles.length, 1)
    const cjsConverterSrc = readFileSync(path.join(chunksDir, cjsConverterFiles[0]), 'utf8')
    for (const marker of [
      'const MAX_CLIPBOARD_MEDIA_BYTES = 25 * 1024 * 1024;',
      'function resolvePersistentClipboardImageDataUri(',
      'function inlineClipboardContainerBlobImages(',
      'inlineClipboardContainerBlobImages(div, editor);',
    ]) {
      assert.ok(cjsConverterSrc.includes(marker), `CJS SuperConverter chunk must include: ${marker}`)
    }

    const srcChunks = readdirSync(chunksDir)
      .filter((name) => /^src-.*\.(?:es\.js|cjs)$/.test(name))
      .sort()
    assert.equal(srcChunks.length, 2)
    for (const chunk of srcChunks) {
      const srcContent = readFileSync(path.join(chunksDir, chunk), 'utf8')
      assert.ok(
        srcContent.includes('inlineClipboardContainerBlobImages(container, editor);'),
        `${chunk} buildSelectionClipboardHtml must inline blob: images before serializing HTML`,
      )
      assert.ok(
        srcContent.includes('inlineClipboardContainerBlobImages(div$1, editor);'),
        `${chunk} copyHandler fallback must inline blob: images before serializing HTML`,
      )
    }
  }

  console.log('word memory cleanup regression tests passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
