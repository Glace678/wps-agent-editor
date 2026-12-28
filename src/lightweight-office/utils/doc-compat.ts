import { getExtension } from './file-io'

export type PrepareWordResult = {
  bytes: Uint8Array
  displayName: string
  fromLegacyDoc: boolean
}

function isZipPackage(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 4
    && bytes[0] === 0x50
    && bytes[1] === 0x4b
    && (
      (bytes[2] === 0x03 && bytes[3] === 0x04)
      || (bytes[2] === 0x05 && bytes[3] === 0x06)
      || (bytes[2] === 0x07 && bytes[3] === 0x08)
    )
}

const zipNameDecoder = new TextDecoder('utf-8')

/**
 * Fast zero-decompression ZIP Central Directory scanner to confirm OPC DOCX
 * structure ([Content_Types].xml + word/document.xml) without JSZip parsing
 * the entire archive a second time (SuperDoc parses the ZIP itself right after).
 */
async function looksLikeDocxPackage(bytes: Uint8Array): Promise<boolean> {
  const len = bytes.byteLength
  if (len < 22) return false
  const view = new DataView(bytes.buffer, bytes.byteOffset, len)
  const minEocd = Math.max(0, len - 22 - 65535)
  let eocdOffset = -1
  for (let i = len - 22; i >= minEocd; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      const commentLen = view.getUint16(i + 20, true)
      if (i + 22 + commentLen === len) {
        eocdOffset = i
        break
      }
    }
  }
  if (eocdOffset < 0) return false

  const entryCount = view.getUint16(eocdOffset + 10, true)
  const cdSize = view.getUint32(eocdOffset + 12, true)
  const cdOffset = view.getUint32(eocdOffset + 16, true)

  // ZIP64 archives use 0xffff / 0xffffffff sentinels; fall back to JSZip lazily.
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    try {
      const { default: JSZip } = await import('jszip')
      const zip = await JSZip.loadAsync(bytes)
      if (!zip.file('[Content_Types].xml')) return false
      return Object.keys(zip.files).some((name) => /^word\/document\.xml$/i.test(name))
    } catch {
      return false
    }
  }

  if (cdOffset + cdSize > eocdOffset) return false
  let pos = cdOffset
  let hasContentTypes = false
  let hasDocumentXml = false
  for (let i = 0; i < entryCount && pos + 46 <= eocdOffset; i++) {
    if (view.getUint32(pos, true) !== 0x02014b50) return false
    const nameLen = view.getUint16(pos + 28, true)
    const extraLen = view.getUint16(pos + 30, true)
    const commentLen = view.getUint16(pos + 32, true)
    const nextPos = pos + 46 + nameLen + extraLen + commentLen
    if (nextPos > len) return false
    const name = zipNameDecoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen))
    if (name === '[Content_Types].xml') hasContentTypes = true
    else if (/^word\/document\.xml$/i.test(name)) hasDocumentXml = true
    if (hasContentTypes && hasDocumentXml) return true
    pos = nextPos
  }
  return false
}

/** Validate the OOXML bytes prepared by the Rust conversion service. */
export async function prepareWordBytes(
  filePath: string,
  buffer: ArrayBuffer,
  convertedFromLegacy = false,
): Promise<PrepareWordResult> {
  const bytes = new Uint8Array(buffer)
  if (!isZipPackage(bytes)) {
    throw new Error('The desktop conversion service did not return a DOCX package')
  }
  if (!(await looksLikeDocxPackage(bytes))) {
    throw new Error('The converted file is not a valid Word (.docx) package')
  }
  const rawName = filePath.split(/[/\\]/).pop() || 'document.docx'
  const extension = getExtension(filePath)
  return {
    bytes,
    displayName: ['doc', 'odt'].includes(extension)
      ? rawName.replace(/\.(?:doc|odt)$/i, '.docx')
      : rawName,
    fromLegacyDoc: convertedFromLegacy,
  }
}

/** Converted formats are saved to a new DOCX target chosen by the user. */
export function resolveSavePathForWord(filePath: string): string {
  return ['doc', 'odt'].includes(getExtension(filePath))
    ? filePath.replace(/\.(?:doc|odt)$/i, '.docx')
    : filePath
}
