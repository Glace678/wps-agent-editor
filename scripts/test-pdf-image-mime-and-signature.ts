import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  isPdfImageMimeType,
  isPdfMutationResult,
  PDF_IMAGE_MIME_TYPES,
  PNG_SIGNATURE,
  validPdfResult,
} from '../src/lightweight-office/pdf/mupdf-protocol'
import { detectImageMime } from '../src/lightweight-office/pdf/pdf-image-header'
import { preparePdfImageBytes } from '../src/lightweight-office/pdf/pdf-image-import'
import { readWaeRecord } from '../src/lightweight-office/pdf/mupdf-annotations'
import { initializeMuPdf, mupdf } from '../src/lightweight-office/pdf/mupdf-engine'
import { withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'
import { WAE_METADATA_VERSION } from '../src/lightweight-office/pdf/worker/wae-limits'

function makeBuffer(bytes: readonly number[]): ArrayBuffer {
  return Uint8Array.from(bytes).buffer
}

function makeMinimalPngFile(type: string, width = 32, height = 16): File {
  const bytes = new Uint8Array(24)
  bytes.set([...PNG_SIGNATURE, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 0)
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width)
  view.setUint32(20, height)
  return new File([bytes], 'fixture.png', { type })
}

function testMimeTypeGuard(): void {
  assert.deepEqual(PDF_IMAGE_MIME_TYPES, ['image/png', 'image/jpeg', 'image/webp'])
  assert.equal(isPdfImageMimeType('image/png'), true)
  assert.equal(isPdfImageMimeType('image/jpeg'), true)
  assert.equal(isPdfImageMimeType('image/webp'), true)

  // Invalid strings
  assert.equal(isPdfImageMimeType('image/gif'), false)
  assert.equal(isPdfImageMimeType('image/svg+xml'), false)
  assert.equal(isPdfImageMimeType('IMAGE/PNG'), false)
  assert.equal(isPdfImageMimeType(''), false)

  // Non-string values (including object with custom toString)
  assert.equal(isPdfImageMimeType(undefined), false)
  assert.equal(isPdfImageMimeType(null), false)
  assert.equal(isPdfImageMimeType(123), false)
  assert.equal(isPdfImageMimeType(true), false)
  assert.equal(isPdfImageMimeType({}), false)
  assert.equal(isPdfImageMimeType(['image/png']), false)
  assert.equal(isPdfImageMimeType({ toString: () => 'image/png' }), false)
}

function testPngSignatureAndHeaderDetection(): void {
  assert.deepEqual(PNG_SIGNATURE, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  // Valid PNG header
  assert.equal(detectImageMime(Uint8Array.from([...PNG_SIGNATURE, 0x00, 0x00])), 'image/png')
  // Truncated PNG headers
  assert.equal(detectImageMime(new Uint8Array(0)), null)
  assert.equal(detectImageMime(Uint8Array.from(PNG_SIGNATURE.slice(0, 7))), null)
  // Corrupted PNG header (last byte flipped)
  assert.equal(detectImageMime(Uint8Array.from([...PNG_SIGNATURE.slice(0, 7), 0x0b])), null)

  // JPEG and WebP headers remain intact
  assert.equal(detectImageMime(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg')
  const webp = Uint8Array.from([
    0x52, 0x49, 0x46, 0x46, // RIFF
    0x24, 0x00, 0x00, 0x00,
    0x57, 0x45, 0x42, 0x50, // WEBP
  ])
  assert.equal(detectImageMime(webp), 'image/webp')
}

function testProtocolValidators(): void {
  const baseImageAnnotation = {
    id: 'img-1',
    type: 'image',
    pageIndex: 0,
    rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
  }
  const wrapMutation = (ann: unknown) => ({
    canUndo: false,
    canRedo: false,
    dirty: false,
    annotations: [ann],
  })

  for (const mimeType of PDF_IMAGE_MIME_TYPES) {
    assert.equal(isPdfMutationResult(wrapMutation({ ...baseImageAnnotation, mimeType })), true)
  }

  for (const badMime of [undefined, null, 42, 'image/gif', '', { toString: () => 'image/png' }]) {
    assert.equal(
      isPdfMutationResult(wrapMutation({ ...baseImageAnnotation, mimeType: badMime })),
      false,
      `Expected mutation result with mimeType=${String(badMime)} to fail`,
    )
  }

  const validPngBuf = makeBuffer([...PNG_SIGNATURE, 0, 0, 0, 0])
  const truncatedPngBuf = makeBuffer(PNG_SIGNATURE.slice(0, 7))
  const badPngBuf = makeBuffer([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x00])

  assert.equal(
    validPdfResult('render', { pageIndex: 0, width: 10, height: 10, png: validPngBuf }),
    true,
  )
  assert.equal(
    validPdfResult('render', { pageIndex: 0, width: 10, height: 10, png: truncatedPngBuf }),
    false,
  )
  assert.equal(
    validPdfResult('render', { pageIndex: 0, width: 10, height: 10, png: badPngBuf }),
    false,
  )

  assert.equal(
    validPdfResult('renderStampPreview', { annotationId: 'img-1', previewPng: validPngBuf }),
    true,
  )
  assert.equal(
    validPdfResult('renderStampPreview', { annotationId: 'img-1', previewPng: truncatedPngBuf }),
    false,
  )
  assert.equal(
    validPdfResult('renderStampPreview', { annotationId: 'img-1', previewPng: badPngBuf }),
    false,
  )
}

async function testImageImportGuard(): Promise<void> {
  const ok = await preparePdfImageBytes(makeMinimalPngFile('image/png'), 'en', () => true)
  assert.ok(ok)
  assert.equal(ok.mimeType, 'image/png')
  assert.equal(ok.width, 32)
  assert.equal(ok.height, 16)

  for (const badType of ['image/gif', 'image/svg+xml', 'application/octet-stream', '']) {
    await assert.rejects(
      () => preparePdfImageBytes(makeMinimalPngFile(badType), 'en', () => true),
      Error,
      `Expected preparePdfImageBytes to reject mime type "${badType}"`,
    )
  }
}

async function testWaeLegacyMimeFallback(): Promise<void> {
  await initializeMuPdf()

  const cases: Array<{ label: string; payloadMime: unknown; includeField: boolean; expected: string }> = [
    { label: 'missing mimeType', payloadMime: undefined, includeField: false, expected: 'image/png' },
    { label: 'null mimeType', payloadMime: null, includeField: true, expected: 'image/png' },
    { label: 'numeric mimeType', payloadMime: 123, includeField: true, expected: 'image/png' },
    { label: 'unknown mimeType', payloadMime: 'image/gif', includeField: true, expected: 'image/png' },
    { label: 'valid image/png', payloadMime: 'image/png', includeField: true, expected: 'image/png' },
    { label: 'valid image/jpeg', payloadMime: 'image/jpeg', includeField: true, expected: 'image/jpeg' },
    { label: 'valid image/webp', payloadMime: 'image/webp', includeField: true, expected: 'image/webp' },
  ]

  for (const testCase of cases) {
    withPdfHandles((own) => {
      const doc = own(new mupdf.PDFDocument())
      const pageObj = own(doc.addPage([0, 0, 612, 792], 0, {}, ''))
      doc.insertPage(-1, pageObj)

      const page = own(doc.loadPage(0))
      const annot = own(page.createAnnotation('Stamp'))
      const id = crypto.randomUUID()
      annot.setName(`WAE:${id}`)
      annot.setRect([50, 50, 150, 150])

      const payloadObj: Record<string, unknown> = {
        id,
        rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      }
      if (testCase.includeField) payloadObj.mimeType = testCase.payloadMime

      const waeDict = own(doc.newDictionary())
      waeDict.put('Version', own(doc.newInteger(WAE_METADATA_VERSION)))
      waeDict.put('Kind', own(doc.newString('Image')))
      waeDict.put('Payload', own(doc.newString(JSON.stringify(payloadObj))))
      own(annot.getObject()).put('WAE', waeDict)

      const record = readWaeRecord(page, 0, annot, false)
      assert.ok(record && record.type === 'image', `${testCase.label}: expected image record`)
      assert.equal(record.mimeType, testCase.expected, `${testCase.label}: unexpected mimeType`)
    })
  }
}

async function main(): Promise<void> {
  testMimeTypeGuard()
  testPngSignatureAndHeaderDetection()
  testProtocolValidators()
  await testImageImportGuard()
  await testWaeLegacyMimeFallback()
  console.log('test-pdf-image-mime-and-signature: all MIME allowlist and PNG signature checks passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
