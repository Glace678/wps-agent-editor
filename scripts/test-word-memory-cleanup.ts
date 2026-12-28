import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import esbuild from 'esbuild'
import JSZip from 'jszip'
import {
  clearAllRegisteredCaches,
  evictIdleCaches,
  getRegisteredCacheParticipantIds,
} from '../src/lib/cache-lifecycle'
import {
  clearPreparedFileCache,
  getPreparedFileCacheStats,
  readWordBuffer,
} from '../src/lightweight-office/utils/file-io'
import { registerWordEditorCacheEviction } from '../src/lightweight-office/editors/word-cache-lifecycle'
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
    assert.match(
      wordEditorSrc,
      /registerWordEditorCacheEviction\(/,
      'WordEditor must register its clean-state original File eviction participant with cache-lifecycle',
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
      'u8 = null;',
    ]) {
      assert.ok(
        cjsZipperSrc.includes(marker),
        `CJS DocxZipper chunk (${cjsZipperFiles[0]}) must match ESM marker: ${marker}`,
      )
    }
  }

  // 6. WordEditor cache-lifecycle clean-state original File release & safety guards.
  {
    const testPath = '/tmp/word-clean-evict.docx'
    let isReady = false
    let isDirty = false
    let isSaving = false
    let hasPendingConflictReload = false
    let isAgentMutating = false
    let cachedOriginalFile: File | null = new File(
      [new Uint8Array([0x50, 0x4b, 0x03, 0x04])],
      'word-clean-evict.docx',
      { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
    )
    let releaseCalls = 0

    const unregister = registerWordEditorCacheEviction({
      filePath: testPath,
      isReady: () => isReady,
      isDirty: () => isDirty,
      isSaving: () => isSaving,
      hasPendingConflictReload: () => hasPendingConflictReload,
      isAgentMutating: () => isAgentMutating,
      hasCachedOriginalFile: () => cachedOriginalFile !== null,
      releaseOriginalFile: () => {
        releaseCalls += 1
        cachedOriginalFile = null
      },
    })

    try {
      const participantId = getRegisteredCacheParticipantIds().find((id) => id.endsWith(`:${testPath}`))
      assert.ok(participantId, 'WordEditor cache participant must register in cache-lifecycle')

      // Not ready yet -> hidden eviction must skip.
      clearAllRegisteredCaches()
      assert.equal(releaseCalls, 0, 'must not release original File before WordEditor is ready')
      assert.ok(cachedOriginalFile !== null)

      // Ready but dirty -> hidden eviction must skip to protect unsaved edits.
      isReady = true
      isDirty = true
      clearAllRegisteredCaches()
      assert.equal(releaseCalls, 0, 'must not release original File while Word document is dirty')
      assert.ok(cachedOriginalFile !== null)

      // Clean but save/export in flight -> hidden eviction must skip.
      isDirty = false
      isSaving = true
      clearAllRegisteredCaches()
      assert.equal(releaseCalls, 0, 'must not release original File while save/export is in flight')
      assert.ok(cachedOriginalFile !== null)

      // Clean but conflict reload pending -> hidden eviction must skip.
      isSaving = false
      hasPendingConflictReload = true
      clearAllRegisteredCaches()
      assert.equal(releaseCalls, 0, 'must not release original File during pending conflict reload')
      assert.ok(cachedOriginalFile !== null)

      // Clean but agent mutation active -> hidden eviction must skip.
      hasPendingConflictReload = false
      isAgentMutating = true
      clearAllRegisteredCaches()
      assert.equal(releaseCalls, 0, 'must not release original File while agent is mutating document')
      assert.ok(cachedOriginalFile !== null)

      // Visible periodic idle sweep must not disturb active editor.
      isAgentMutating = false
      evictIdleCaches(0, Date.now() + 60_000)
      assert.equal(releaseCalls, 0, 'idle sweep while visible must not evict Word original File')
      assert.ok(cachedOriginalFile !== null)

      // Clean, ready, and idle on hidden eviction -> releases cached original File reference.
      clearAllRegisteredCaches()
      assert.equal(releaseCalls, 1, 'hidden eviction must release original File when Word document is clean and ready')
      assert.equal(cachedOriginalFile, null)

      // Repeated hidden eviction is idempotent when File is already released.
      clearAllRegisteredCaches()
      assert.equal(releaseCalls, 1, 'repeated hidden eviction must be a no-op once original File is released')

      // Subsequent reload after release still reads cleanly via readWordBuffer without revoking grant.
      const prevPrepareWord = desktopApi.documents.prepareWord
      let reloadReads = 0
      const reloadedBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00])
      desktopApi.documents.prepareWord = async () => {
        reloadReads += 1
        return {
          data: new Uint8Array(reloadedBytes),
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
        const reloaded = await readWordBuffer(testPath, { skipCache: true })
        assert.equal(reloadReads, 1, 'reload after clean hidden eviction must re-read via readWordBuffer')
        assert.equal(reloaded.buffer.byteLength, reloadedBytes.byteLength)
      } finally {
        desktopApi.documents.prepareWord = prevPrepareWord
      }
    } finally {
      unregister()
    }

    assert.equal(
      getRegisteredCacheParticipantIds().some((id) => id.endsWith(`:${testPath}`)),
      false,
      'unregister must remove WordEditor cache participant',
    )
  }

  console.log('word memory cleanup regression tests passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
