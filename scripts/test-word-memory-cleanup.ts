import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import JSZip from 'jszip'
import { desktopApi } from '../src/platform'
import { readWordBuffer } from '../src/lightweight-office/utils/file-io'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Minimal valid 1x1 PNG (67 bytes) for embedded media roundtrip fidelity tests.
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII='
const SAMPLE_PNG_BYTES = Buffer.from(SAMPLE_PNG_BASE64, 'base64')

async function buildDocxWithImage(pngBytes: Uint8Array): Promise<Uint8Array> {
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
  )
  zip.file(
    'word/document.xml',
    '<?xml version="1.0" encoding="UTF-8"?>'
      + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
      + '<w:body><w:p><w:r><w:t>Image fidelity test</w:t></w:r></w:p></w:body>'
      + '</w:document>',
  )
  zip.file('word/media/image1.png', pngBytes)
  return zip.generateAsync({ type: 'uint8array' })
}

async function main() {
// 1. readWordBuffer must not duplicate or retain Word bytes in preparedFileCache.
{
  const originalPrepareWord = desktopApi.documents.prepareWord
  let prepareCalls = 0
  const payloadA = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4])
  const payloadB = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 5, 6, 7, 8])

  ;(desktopApi.documents as { prepareWord: typeof originalPrepareWord }).prepareWord = async () => {
    prepareCalls += 1
    return {
      data: prepareCalls === 1 ? payloadA : payloadB,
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
    const first = await readWordBuffer('/tmp/sample-memory-check.docx')
    assert.equal(first.buffer, payloadA.buffer, 'readWordBuffer should return the buffer without slice(0) duplication')
    const second = await readWordBuffer('/tmp/sample-memory-check.docx')
    assert.equal(prepareCalls, 2, 'readWordBuffer should not pin a duplicate copy in renderer preparedFileCache')
    assert.equal(second.buffer, payloadB.buffer, 'second readWordBuffer call should return fresh buffer directly')
  } finally {
    ;(desktopApi.documents as { prepareWord: typeof originalPrepareWord }).prepareWord = originalPrepareWord
  }
}

// 2. DocxZipper tracks every URL.createObjectURL, revokes 100% on destroy / revokeMediaUrls,
//    and preserves PNG media fidelity while releasing the closed-over u8 buffer.
{
  const docxBytes = await buildDocxWithImage(SAMPLE_PNG_BYTES)
  const zipperModuleUrl = pathToFileURL(
    path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks', 'DocxZipper-BzS208BW.es.js'),
  ).href
  const zipperMod = await import(zipperModuleUrl)
  const DocxZipper = Object.values(zipperMod).find(
    (entry: unknown) => typeof entry === 'function' && 'revokeMediaUrls' in entry,
  ) as (new () => {
    getDocxData: (file: Uint8Array, isNode?: boolean) => Promise<unknown[]>
    media: Record<string, string>
    mediaFiles: Record<string, string>
    destroy: () => void
  }) & { revokeMediaUrls: (media: Record<string, string>) => void } | undefined
  assert.ok(DocxZipper, 'patched DocxZipper class with static revokeMediaUrls must be exported')

  const originalCreate = URL.createObjectURL
  const originalRevoke = URL.revokeObjectURL
  const activeUrls = new Set<string>()
  const createdUrls: string[] = []
  const revokedUrls: string[] = []
  let seq = 0

  URL.createObjectURL = ((blob: Blob) => {
    assert.ok(blob instanceof Blob, 'DocxZipper should pass a Blob/File to URL.createObjectURL')
    const url = `blob:test-docx/${++seq}`
    activeUrls.add(url)
    createdUrls.push(url)
    return url
  }) as typeof URL.createObjectURL

  URL.revokeObjectURL = ((url: string) => {
    revokedUrls.push(url)
    activeUrls.delete(url)
  }) as typeof URL.revokeObjectURL

  try {
    const zipper = new DocxZipper()
    await zipper.getDocxData(docxBytes, false)

    assert.equal(createdUrls.length, 1, 'expected 1 object URL created for embedded PNG')
    assert.equal(zipper.media['word/media/image1.png'], createdUrls[0])

    // Lazy base64 getter returns valid data URI matching original PNG bytes (save/reload fidelity).
    const dataUri: string = zipper.mediaFiles['word/media/image1.png']
    assert.ok(dataUri.startsWith('data:image/png;base64,'), 'mediaFiles getter should emit PNG data URI')
    const decoded = Buffer.from(dataUri.slice('data:image/png;base64,'.length), 'base64')
    assert.deepEqual(decoded, SAMPLE_PNG_BYTES, 'decoded mediaFiles PNG bytes must match original byte-for-byte')
    // Repeat access returns cached encoded value after u8 is released.
    assert.equal(zipper.mediaFiles['word/media/image1.png'], dataUri)

    // Revoking via static revokeMediaUrls (called by Editor.destroy) revokes 100% of created URLs.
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

// 3. Source-level contracts for WordEditor viewSnapshot reset, handoff release, and tab-close Rust eviction.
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
  assert.match(
    wordEditorSrc,
    /delete target\.data/,
    'WordEditor must release the File data reference from loadedDocument handoff after SuperDoc parses',
  )
  assert.match(
    wordEditorSrc,
    /releaseDocumentHandoff\(activeDocument\.handoff\)/,
    'WordEditor onReady must release the loadedDocument handoff reference',
  )

  const docEditorSrc = readFileSync(
    path.join(root, 'src', 'lightweight-office', 'LightweightDocumentEditor.tsx'),
    'utf8',
  )
  assert.match(
    docEditorSrc,
    /desktopApi\.documents\.evictPrepareCache\(closedPath\)/,
    'LightweightDocumentEditor must invoke Rust PrepareCache eviction on tab close',
  )

  const zipperSrc = readFileSync(
    path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks', 'DocxZipper-BzS208BW.es.js'),
    'utf8',
  )
  assert.match(
    zipperSrc,
    /u8 = null;/,
    'DocxZipper must clear closed-over u8 after base64 encoding',
  )
}

console.log('word memory cleanup regression tests passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
