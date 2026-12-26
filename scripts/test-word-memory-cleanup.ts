import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import JSZip from 'jszip'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const chunksDir = path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks')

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
  const zipperFiles = readdirSync(chunksDir)
    .filter((name) => /^DocxZipper-.*\.es\.js$/.test(name))
    .sort()
  assert.equal(zipperFiles.length, 1, `Expected one ESM DocxZipper chunk, found ${zipperFiles.length}`)
  const zipperFile = zipperFiles[0]

  // 1. DocxZipper tracks every URL.createObjectURL, revokes 100% on destroy / revokeMediaUrls,
  //    and preserves PNG media fidelity while releasing the closed-over u8 buffer.
  {
    const docxBytes = await buildDocxWithImage(SAMPLE_PNG_BYTES)
    const zipperModuleUrl = pathToFileURL(path.join(chunksDir, zipperFile)).href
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

      // Lazy base64 getter returns valid data URI matching original PNG bytes.
      const dataUri: string = zipper.mediaFiles['word/media/image1.png']
      assert.ok(dataUri.startsWith('data:image/png;base64,'), 'mediaFiles getter should emit PNG data URI')
      const decoded = Buffer.from(dataUri.slice('data:image/png;base64,'.length), 'base64')
      assert.deepEqual(decoded, SAMPLE_PNG_BYTES, 'decoded mediaFiles PNG bytes must match original byte-for-byte')
      // Repeat access returns cached encoded value after u8 is released.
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

  // 2. Source-level contracts for WordEditor viewSnapshot reset and DocxZipper u8 release.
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

    const zipperSrc = readFileSync(path.join(chunksDir, zipperFile), 'utf8')
    assert.match(zipperSrc, /u8 = null;/, 'DocxZipper must clear closed-over u8 after base64 encoding')
  }

  console.log('word memory cleanup regression tests passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
