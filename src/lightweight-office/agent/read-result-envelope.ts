export const READ_RESULT_ENVELOPE_MAX_BYTES = 240 * 1024
export const READ_RESULT_ENVELOPE_HEADROOM_BYTES = 1024
export const READ_RESULT_ENVELOPE_SAFE_BYTES =
  READ_RESULT_ENVELOPE_MAX_BYTES - READ_RESULT_ENVELOPE_HEADROOM_BYTES
export const PLAIN_TEXT_SAFE_CONTENT_BYTES = 160 * 1024

const utf8Encoder = new TextEncoder()

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength
}

export function jsonUtf8ByteLength(value: unknown): number {
  return utf8ByteLength(JSON.stringify(value))
}

function adjustSurrogateBoundary(value: string, cut: number): number {
  if (cut <= 0 || cut >= value.length) {
    return cut
  }
  const prevCode = value.charCodeAt(cut - 1)
  if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
    return cut - 1
  }
  return cut
}

export function sliceStringToUtf8Bytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || value.length === 0) {
    return ''
  }
  if (utf8ByteLength(value) <= maxBytes) {
    return value
  }
  let low = 0
  let high = value.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const safeMid = adjustSurrogateBoundary(value, mid)
    if (utf8ByteLength(value.slice(0, safeMid)) <= maxBytes) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  return value.slice(0, adjustSurrogateBoundary(value, low))
}

export function sliceStringToJsonUtf8Bytes(value: string, maxJsonBytes: number): string {
  if (maxJsonBytes <= 2 || value.length === 0) {
    return ''
  }
  if (jsonUtf8ByteLength(value) <= maxJsonBytes) {
    return value
  }
  let low = 0
  let high = value.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const safeMid = adjustSurrogateBoundary(value, mid)
    if (jsonUtf8ByteLength(value.slice(0, safeMid)) <= maxJsonBytes) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  return value.slice(0, adjustSurrogateBoundary(value, low))
}
