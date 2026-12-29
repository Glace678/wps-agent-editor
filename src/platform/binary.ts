import type { BinaryLike } from '@/types/desktop-api'
import { AppError } from './app-error'

const WAE1_MAGIC = new Uint8Array([0x57, 0x41, 0x45, 0x31])
const WAE1_HEADER_BYTES = 8
const MAX_WAE1_METADATA_BYTES = 1024 * 1024
const ASCII_WHITESPACE_GLOBAL_RE = /[\t\n\f\r ]+/g
const BASE64_PAD_CODE = 61 // '='
const BASE64_CHUNK_CHARS = 131072 // multiple of 16
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1
const BASE64_ASCII_ENCODER = new TextEncoder()
const BASE64_SCRATCH = new Uint8Array(BASE64_CHUNK_CHARS)

type Uint8ArrayWithFromBase64 = Uint8ArrayConstructor & {
  fromBase64?: (
    input: string,
    options?: {
      alphabet?: 'base64' | 'base64url'
      lastChunkHandling?: 'loose' | 'strict' | 'stop-before-partial'
    },
  ) => Uint8Array
}

const BASE64_DECODE_TABLE = (() => {
  const table = new Uint8Array(128).fill(255)
  for (let code = 65; code <= 90; code += 1) table[code] = code - 65 // A-Z
  for (let code = 97; code <= 122; code += 1) table[code] = code - 71 // a-z
  for (let code = 48; code <= 57; code += 1) table[code] = code + 4 // 0-9
  table[43] = 62 // '+'
  table[47] = 63 // '/'
  return table
})()

const BASE64_T0 = new Int32Array(256).fill(-1)
const BASE64_T1 = new Int32Array(256).fill(-1)
const BASE64_T2 = new Int32Array(256).fill(-1)
const BASE64_T3 = new Int32Array(256).fill(-1)
for (let code = 0; code < 128; code += 1) {
  const value = BASE64_DECODE_TABLE[code]
  if (value !== 255) {
    BASE64_T0[code] = value << 18
    BASE64_T1[code] = value << 12
    BASE64_T2[code] = value << 6
    BASE64_T3[code] = value
  }
}

function hasAsciiWhitespace(value: string): boolean {
  return value.indexOf('\n') !== -1
    || value.indexOf(' ') !== -1
    || value.indexOf('\r') !== -1
    || value.indexOf('\t') !== -1
    || value.indexOf('\f') !== -1
}

function invalidBase64Error(cause?: unknown): AppError {
  return new AppError({ code: 'invalid-binary', message: 'Invalid base64 document payload' }, cause)
}

function decodeBase64Lookup(
  cleaned: string,
  dataLength: number,
  decodedLength: number,
): Uint8Array {
  const output = new Uint8Array(decodedLength)
  const fullGroupsLength = dataLength & ~3
  const out32 = IS_LITTLE_ENDIAN
    ? new Uint32Array(output.buffer, 0, output.byteLength >>> 2)
    : null
  let out32Index = 0
  let outByteIndex = 0
  let invalidMask = 0

  for (let offset = 0; offset < fullGroupsLength; offset += BASE64_CHUNK_CHARS) {
    const end = offset + BASE64_CHUNK_CHARS < fullGroupsLength
      ? offset + BASE64_CHUNK_CHARS
      : fullGroupsLength
    const slice = offset === 0 && end === cleaned.length ? cleaned : cleaned.slice(offset, end)
    const { read, written } = BASE64_ASCII_ENCODER.encodeInto(slice, BASE64_SCRATCH)
    if (read !== slice.length || written !== slice.length) {
      throw invalidBase64Error()
    }
    let index = 0
    if (out32 !== null) {
      const limit16 = written & ~15
      for (; index < limit16; index += 16) {
        const a = BASE64_T0[BASE64_SCRATCH[index]]
          | BASE64_T1[BASE64_SCRATCH[index + 1]]
          | BASE64_T2[BASE64_SCRATCH[index + 2]]
          | BASE64_T3[BASE64_SCRATCH[index + 3]]
        const b = BASE64_T0[BASE64_SCRATCH[index + 4]]
          | BASE64_T1[BASE64_SCRATCH[index + 5]]
          | BASE64_T2[BASE64_SCRATCH[index + 6]]
          | BASE64_T3[BASE64_SCRATCH[index + 7]]
        const c = BASE64_T0[BASE64_SCRATCH[index + 8]]
          | BASE64_T1[BASE64_SCRATCH[index + 9]]
          | BASE64_T2[BASE64_SCRATCH[index + 10]]
          | BASE64_T3[BASE64_SCRATCH[index + 11]]
        const d = BASE64_T0[BASE64_SCRATCH[index + 12]]
          | BASE64_T1[BASE64_SCRATCH[index + 13]]
          | BASE64_T2[BASE64_SCRATCH[index + 14]]
          | BASE64_T3[BASE64_SCRATCH[index + 15]]
        invalidMask |= a | b | c | d
        out32[out32Index] = ((a >>> 16) & 0xff) | (a & 0xff00) | ((a & 0xff) << 16) | ((b & 0xff0000) << 8)
        out32[out32Index + 1] = ((b >>> 8) & 0xff) | ((b & 0xff) << 8) | (c & 0xff0000) | ((c & 0xff00) << 16)
        out32[out32Index + 2] = (c & 0xff) | ((d >>> 8) & 0xff00) | ((d & 0xff00) << 8) | ((d & 0xff) << 24)
        out32Index += 3
      }
      outByteIndex = out32Index << 2
    }
    for (; index < written; index += 4) {
      const triple = BASE64_T0[BASE64_SCRATCH[index]]
        | BASE64_T1[BASE64_SCRATCH[index + 1]]
        | BASE64_T2[BASE64_SCRATCH[index + 2]]
        | BASE64_T3[BASE64_SCRATCH[index + 3]]
      invalidMask |= triple
      output[outByteIndex] = triple >>> 16
      output[outByteIndex + 1] = triple >>> 8
      output[outByteIndex + 2] = triple
      outByteIndex += 3
    }
  }

  if (invalidMask < 0) {
    throw invalidBase64Error()
  }

  const tail = dataLength - fullGroupsLength
  const tailOutIndex = (fullGroupsLength >>> 2) * 3
  if (tail === 2) {
    const c0 = cleaned.charCodeAt(fullGroupsLength)
    const c1 = cleaned.charCodeAt(fullGroupsLength + 1)
    if ((c0 | c1) > 127) {
      throw invalidBase64Error()
    }
    const v0 = BASE64_DECODE_TABLE[c0]
    const v1 = BASE64_DECODE_TABLE[c1]
    if ((v0 | v1) > 63 || (v1 & 0x0f) !== 0) {
      throw invalidBase64Error()
    }
    output[tailOutIndex] = (v0 << 2) | (v1 >>> 4)
  } else if (tail === 3) {
    const c0 = cleaned.charCodeAt(fullGroupsLength)
    const c1 = cleaned.charCodeAt(fullGroupsLength + 1)
    const c2 = cleaned.charCodeAt(fullGroupsLength + 2)
    if ((c0 | c1 | c2) > 127) {
      throw invalidBase64Error()
    }
    const v0 = BASE64_DECODE_TABLE[c0]
    const v1 = BASE64_DECODE_TABLE[c1]
    const v2 = BASE64_DECODE_TABLE[c2]
    if ((v0 | v1 | v2) > 63 || (v2 & 0x03) !== 0) {
      throw invalidBase64Error()
    }
    output[tailOutIndex] = (v0 << 2) | (v1 >>> 4)
    output[tailOutIndex + 1] = ((v1 & 0x0f) << 4) | (v2 >>> 2)
  }

  return output
}

export interface Wae1Envelope<T> {
  metadata: T
  payload: Uint8Array
}

export interface DecodeWae1Options {
  /**
   * When true, copies the payload into a standalone ArrayBuffer (`byteOffset === 0`).
   * Defaults to false (zero-copy `subarray` view sharing the underlying ArrayBuffer).
   */
  copy?: boolean
}

export function encodeWae1(metadata: unknown, payload: BinaryLike): Uint8Array {
  const metadataJson = JSON.stringify(metadata)
  if (metadataJson === undefined) {
    throw new AppError({ code: 'invalid-binary', message: 'WAE1 metadata is not serializable' })
  }
  const metadataBytes = new TextEncoder().encode(metadataJson)
  if (metadataBytes.byteLength > MAX_WAE1_METADATA_BYTES) {
    throw new AppError({ code: 'invalid-binary', message: 'WAE1 metadata exceeds 1 MiB' })
  }
  const bytes = toUint8Array(payload)
  const output = new Uint8Array(WAE1_HEADER_BYTES + metadataBytes.byteLength + bytes.byteLength)
  output.set(WAE1_MAGIC, 0)
  new DataView(output.buffer).setUint32(4, metadataBytes.byteLength, true)
  output.set(metadataBytes, WAE1_HEADER_BYTES)
  output.set(bytes, WAE1_HEADER_BYTES + metadataBytes.byteLength)
  return output
}

export function decodeWae1<T>(value: unknown, options?: DecodeWae1Options): Wae1Envelope<T> {
  const bytes = toUint8Array(value)
  if (
    bytes.byteLength < WAE1_HEADER_BYTES
    || WAE1_MAGIC.some((byte, index) => bytes[index] !== byte)
  ) {
    throw new AppError({ code: 'invalid-binary', message: 'Binary IPC response is not WAE1' })
  }
  const metadataLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .getUint32(4, true)
  if (metadataLength > MAX_WAE1_METADATA_BYTES || WAE1_HEADER_BYTES + metadataLength > bytes.byteLength) {
    throw new AppError({ code: 'invalid-binary', message: 'WAE1 metadata length is invalid' })
  }
  try {
    const payloadStart = WAE1_HEADER_BYTES + metadataLength
    const json = new TextDecoder('utf-8', { fatal: true })
      .decode(bytes.subarray(WAE1_HEADER_BYTES, payloadStart))
    return {
      metadata: JSON.parse(json) as T,
      payload: options?.copy === true
        ? bytes.slice(payloadStart)
        : bytes.subarray(payloadStart),
    }
  } catch (error) {
    throw new AppError({ code: 'invalid-binary', message: 'WAE1 metadata is invalid JSON' }, error)
  }
}

export function base64ToBytes(value: string, maxBytes?: number): Uint8Array {
  if (maxBytes !== undefined) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
      throw new AppError({ code: 'invalid-argument', message: 'Invalid Base64 byte limit' })
    }
  }
  const cleaned = hasAsciiWhitespace(value)
    ? value.replace(ASCII_WHITESPACE_GLOBAL_RE, '')
    : value
  const length = cleaned.length
  if (maxBytes !== undefined) {
    const maxEncodedLength = Math.ceil(maxBytes / 3) * 4
    if (length > maxEncodedLength) {
      throw new AppError({ code: 'file-too-large', message: `Base64 payload exceeds ${maxBytes} bytes` })
    }
  }
  if (length === 0) {
    return new Uint8Array(0)
  }
  const remainder = length & 3
  if (remainder === 1) {
    throw invalidBase64Error()
  }

  let padding = 0
  let decodedLength: number
  if (remainder === 0) {
    if (cleaned.charCodeAt(length - 1) === BASE64_PAD_CODE) {
      padding = cleaned.charCodeAt(length - 2) === BASE64_PAD_CODE ? 2 : 1
    }
    decodedLength = (length >>> 2) * 3 - padding
  } else {
    if (cleaned.charCodeAt(length - 1) === BASE64_PAD_CODE) {
      throw invalidBase64Error()
    }
    decodedLength = (length >>> 2) * 3 + (remainder - 1)
  }

  if (maxBytes !== undefined && decodedLength > maxBytes) {
    throw new AppError({ code: 'file-too-large', message: `Base64 payload exceeds ${maxBytes} bytes` })
  }

  const nativeFromBase64 = (Uint8Array as Uint8ArrayWithFromBase64).fromBase64
  if (typeof nativeFromBase64 === 'function') {
    try {
      const normalized = remainder === 0
        ? cleaned
        : remainder === 2
          ? `${cleaned}==`
          : `${cleaned}=`
      return nativeFromBase64.call(Uint8Array, normalized, {
        alphabet: 'base64',
        lastChunkHandling: 'strict',
      })
    } catch (error) {
      if (error instanceof AppError) throw error
      throw invalidBase64Error(error)
    }
  }

  return decodeBase64Lookup(cleaned, length - padding, decodedLength)
}

export function toUint8Array(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }
  throw new AppError({
    code: 'invalid-binary',
    message: 'Desktop command returned an unsupported binary payload',
    details: { receivedType: Object.prototype.toString.call(value) },
  })
}
