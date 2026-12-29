import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  LOGO_LIMITS,
  readBitmapDimensions,
  validateLogoBudgets,
} from './check-provider-logos.mjs'

function makePngHeader(width, height) {
  const buf = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

function makeWebpVp8Header(width, height) {
  const buf = Buffer.alloc(30)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(22, 4)
  buf.write('WEBP', 8, 'ascii')
  buf.write('VP8 ', 12, 'ascii')
  buf.writeUInt32LE(10, 16)
  buf[23] = 0x9d
  buf[24] = 0x01
  buf[25] = 0x2a
  buf.writeUInt16LE(width, 26)
  buf.writeUInt16LE(height, 28)
  return buf
}

function makeWebpVp8lHeader(width, height) {
  const buf = Buffer.alloc(25)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(17, 4)
  buf.write('WEBP', 8, 'ascii')
  buf.write('VP8L', 12, 'ascii')
  buf.writeUInt32LE(5, 16)
  buf[20] = 0x2f
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)
  buf.writeUInt32LE(bits >>> 0, 21)
  return buf
}

function makeWebpVp8xHeader(width, height) {
  const buf = Buffer.alloc(30)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(22, 4)
  buf.write('WEBP', 8, 'ascii')
  buf.write('VP8X', 12, 'ascii')
  buf.writeUInt32LE(10, 16)
  const wMinus1 = width - 1
  const hMinus1 = height - 1
  buf[24] = wMinus1 & 0xff
  buf[25] = (wMinus1 >> 8) & 0xff
  buf[26] = (wMinus1 >> 16) & 0xff
  buf[27] = hMinus1 & 0xff
  buf[28] = (hMinus1 >> 8) & 0xff
  buf[29] = (hMinus1 >> 16) & 0xff
  return buf
}

function makeBox(type, payload) {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(8 + payload.length, 0)
  header.write(type, 4, 'ascii')
  return Buffer.concat([header, payload])
}

function makeAvifHeader(width, height) {
  const ftypPayload = Buffer.concat([Buffer.from('avif', 'ascii'), Buffer.alloc(4), Buffer.from('mif1', 'ascii')])
  const ispePayload = Buffer.alloc(12)
  ispePayload.writeUInt32BE(width, 4)
  ispePayload.writeUInt32BE(height, 8)
  const ipco = makeBox('ipco', makeBox('ispe', ispePayload))
  const iprp = makeBox('iprp', ipco)
  const meta = makeBox('meta', Buffer.concat([Buffer.alloc(4), iprp]))
  return Buffer.concat([makeBox('ftyp', ftypPayload), meta])
}

function makeIcoHeader(sizes) {
  const buf = Buffer.alloc(6 + sizes.length * 16)
  buf.writeUInt16LE(0, 0)
  buf.writeUInt16LE(1, 2)
  buf.writeUInt16LE(sizes.length, 4)
  sizes.forEach(([w, h], index) => {
    const offset = 6 + index * 16
    buf[offset] = w === 256 ? 0 : w
    buf[offset + 1] = h === 256 ? 0 : h
  })
  return buf
}

// 1. Header parsing across PNG, WebP (VP8, VP8L, VP8X), AVIF, and ICO.
assert.deepEqual(readBitmapDimensions('a.png', makePngHeader(128, 96)), { width: 128, height: 96 })
assert.deepEqual(readBitmapDimensions('b.webp', makeWebpVp8Header(116, 116)), { width: 116, height: 116 })
assert.deepEqual(readBitmapDimensions('c.webp', makeWebpVp8lHeader(128, 128)), { width: 128, height: 128 })
assert.deepEqual(readBitmapDimensions('d.webp', makeWebpVp8xHeader(64, 128)), { width: 64, height: 128 })
assert.deepEqual(readBitmapDimensions('e.avif', makeAvifHeader(180, 180)), { width: 180, height: 180 })
assert.deepEqual(readBitmapDimensions('f.ico', makeIcoHeader([[32, 32], [256, 256]])), { width: 256, height: 256 })

// 2. Corrupt headers must throw instead of silently passing.
assert.throws(() => readBitmapDimensions('bad.png', Buffer.from('not a png')))
assert.throws(() => readBitmapDimensions('bad.webp', Buffer.from('RIFFxxxxWEBPBAD!')))
assert.throws(() => readBitmapDimensions('bad.avif', Buffer.from('not an avif')))

// 3. Budget and dimension gates reject oversized files, dimensions >128px, and total budget overruns.
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-logos-gate-'))
try {
  fs.writeFileSync(path.join(tempDir, 'ok.webp'), makeWebpVp8lHeader(128, 128))
  fs.writeFileSync(path.join(tempDir, 'too-wide.png'), makePngHeader(129, 64))
  fs.writeFileSync(path.join(tempDir, 'too-big.svg'), `<svg>${'a'.repeat(LOGO_LIMITS.maxFileBytes)}</svg>`)

  const result = validateLogoBudgets(tempDir, ['ok.webp', 'too-wide.png', 'too-big.svg'], {
    maxFileBytes: LOGO_LIMITS.maxFileBytes,
    maxTotalBytes: 100,
    maxBitmapDimensionPx: 128,
  })
  assert.ok(result.issues.some((msg) => msg.includes('too-wide.png') && msg.includes('129x64')))
  assert.ok(result.issues.some((msg) => msg.includes('too-big.svg') && msg.includes('exceeds limit')))
  assert.ok(result.issues.some((msg) => msg.includes('total provider logo size')))
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true })
}

console.log('PASS provider-logos-gate checks')
