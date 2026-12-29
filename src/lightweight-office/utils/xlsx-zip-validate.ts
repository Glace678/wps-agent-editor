export const MAX_XLSX_INPUT_BYTES = 100 * 1024 * 1024 // 100 MiB
export const MAX_XLSX_ZIP_ENTRIES = 4_096
export const MAX_XLSX_ENTRY_BYTES = 32 * 1024 * 1024 // 32 MiB
export const MAX_XLSX_UNCOMPRESSED_BYTES = 100 * 1024 * 1024 // 100 MiB
export const MAX_XLSX_COMPRESSION_RATIO = 100
const MIN_XLSX_RATIO_CHECK_BYTES = 1024 * 1024 // 1 MiB

const ZIP_EOCD_SIGNATURE = 0x06054b50
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50
const ZIP64_EOCD_SIGNATURE = 0x06064b50
const ZIP_CD_HEADER_SIGNATURE = 0x02014b50
const ZIP64_EXTRA_FIELD_ID = 0x0001
const ZIP_EOCD_MIN_SIZE = 22
const ZIP_MAX_COMMENT_LENGTH = 0xffff
const ZIP_CD_HEADER_MIN_SIZE = 46
const ZIP64_EOCD_LOCATOR_SIZE = 20
const ZIP64_EOCD_MIN_SIZE = 56
const UINT16_MAX = 0xffff
const UINT32_MAX = 0xffffffff

const ZIP_NAME_DECODER = new TextDecoder('utf-8')

function readUint64(view: DataView, offset: number): number {
  const low = view.getUint32(offset, true)
  const high = view.getUint32(offset + 4, true)
  const value = high * 0x100000000 + low
  return Number.isSafeInteger(value) ? value : Number.POSITIVE_INFINITY
}

export interface XlsxArchiveScanInfo {
  hasCommentParts: boolean
  hasUnmodeledPartsCandidate: boolean
}

function isUnmodeledCandidateEntryName(lowerNormalized: string): boolean {
  if (lowerNormalized === 'xl/metadata.xml') {
    return true
  }
  return lowerNormalized.startsWith('xl/pivottables/')
    || lowerNormalized.startsWith('xl/pivotcache/')
    || lowerNormalized.startsWith('xl/tables/')
    || lowerNormalized.startsWith('xl/charts/')
    || lowerNormalized.startsWith('xl/chartsheets/')
    || lowerNormalized.startsWith('xl/drawings/')
}

export function inspectAndValidateXlsxZipArchive(
  buffer: ArrayBuffer | ArrayBufferView,
): XlsxArchiveScanInfo {
  const view = ArrayBuffer.isView(buffer)
    ? new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    : new DataView(buffer)
  const byteLength = view.byteLength

  if (byteLength > MAX_XLSX_INPUT_BYTES) {
    throw new Error('The spreadsheet file exceeds the maximum allowed size')
  }
  if (byteLength < ZIP_EOCD_MIN_SIZE) {
    throw new Error('Invalid XLSX archive: missing ZIP end of central directory')
  }

  const minEocdOffset = Math.max(0, byteLength - ZIP_EOCD_MIN_SIZE - ZIP_MAX_COMMENT_LENGTH)
  let eocdOffset = -1
  for (let pos = byteLength - ZIP_EOCD_MIN_SIZE; pos >= minEocdOffset; pos--) {
    if (view.getUint32(pos, true) !== ZIP_EOCD_SIGNATURE) {
      continue
    }
    const commentLength = view.getUint16(pos + 20, true)
    if (pos + ZIP_EOCD_MIN_SIZE + commentLength === byteLength) {
      eocdOffset = pos
      break
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid XLSX archive: missing ZIP end of central directory')
  }

  const entriesOnDisk = view.getUint16(eocdOffset + 8, true)
  let totalEntries = view.getUint16(eocdOffset + 10, true)
  let cdSize = view.getUint32(eocdOffset + 12, true)
  let cdOffset = view.getUint32(eocdOffset + 16, true)

  const needsZip64 = entriesOnDisk === UINT16_MAX
    || totalEntries === UINT16_MAX
    || cdSize === UINT32_MAX
    || cdOffset === UINT32_MAX

  const locatorOffset = eocdOffset - ZIP64_EOCD_LOCATOR_SIZE
  const hasZip64Locator = locatorOffset >= 0
    && view.getUint32(locatorOffset, true) === ZIP64_EOCD_LOCATOR_SIGNATURE

  if (needsZip64 || hasZip64Locator) {
    if (!hasZip64Locator) {
      throw new Error('Invalid XLSX archive: missing ZIP64 end of central directory locator')
    }
    const zip64EocdOffset = readUint64(view, locatorOffset + 8)
    if (
      !Number.isSafeInteger(zip64EocdOffset)
      || zip64EocdOffset < 0
      || zip64EocdOffset + ZIP64_EOCD_MIN_SIZE > locatorOffset
      || view.getUint32(zip64EocdOffset, true) !== ZIP64_EOCD_SIGNATURE
    ) {
      throw new Error('Invalid XLSX archive: invalid ZIP64 end of central directory')
    }
    const zip64TotalEntries = readUint64(view, zip64EocdOffset + 32)
    const zip64CdSize = readUint64(view, zip64EocdOffset + 40)
    const zip64CdOffset = readUint64(view, zip64EocdOffset + 48)
    if (totalEntries === UINT16_MAX || entriesOnDisk === UINT16_MAX) {
      totalEntries = zip64TotalEntries
    }
    if (cdSize === UINT32_MAX) {
      cdSize = zip64CdSize
    }
    if (cdOffset === UINT32_MAX) {
      cdOffset = zip64CdOffset
    }
  }

  if (!Number.isSafeInteger(totalEntries) || totalEntries > MAX_XLSX_ZIP_ENTRIES) {
    throw new Error(`XLSX archive exceeds maximum ZIP entry count (${MAX_XLSX_ZIP_ENTRIES})`)
  }
  if (
    !Number.isSafeInteger(cdOffset)
    || !Number.isSafeInteger(cdSize)
    || cdOffset < 0
    || cdSize < 0
    || cdOffset + cdSize > eocdOffset
  ) {
    throw new Error('Invalid XLSX archive: central directory out of bounds')
  }

  let cursor = cdOffset
  const cdEnd = cdOffset + cdSize
  let entryCount = 0
  let totalUncompressedBytes = 0
  let hasCommentParts = false
  let hasUnmodeledPartsCandidate = false

  while (cursor < cdEnd) {
    if (cursor + ZIP_CD_HEADER_MIN_SIZE > cdEnd) {
      throw new Error('Invalid XLSX archive: truncated ZIP central directory header')
    }
    if (view.getUint32(cursor, true) !== ZIP_CD_HEADER_SIGNATURE) {
      throw new Error('Invalid XLSX archive: invalid ZIP central directory header')
    }

    entryCount += 1
    if (entryCount > MAX_XLSX_ZIP_ENTRIES) {
      throw new Error(`XLSX archive exceeds maximum ZIP entry count (${MAX_XLSX_ZIP_ENTRIES})`)
    }

    let compressedSize = view.getUint32(cursor + 20, true)
    let uncompressedSize = view.getUint32(cursor + 24, true)
    const fileNameLength = view.getUint16(cursor + 28, true)
    const extraFieldLength = view.getUint16(cursor + 30, true)
    const fileCommentLength = view.getUint16(cursor + 32, true)
    const nextCursor = cursor + ZIP_CD_HEADER_MIN_SIZE + fileNameLength + extraFieldLength + fileCommentLength

    if (nextCursor > cdEnd) {
      throw new Error('Invalid XLSX archive: truncated ZIP central directory entry')
    }

    if ((!hasCommentParts || !hasUnmodeledPartsCandidate) && fileNameLength > 0) {
      const nameBytes = new Uint8Array(
        view.buffer,
        view.byteOffset + cursor + ZIP_CD_HEADER_MIN_SIZE,
        fileNameLength,
      )
      const lowerName = ZIP_NAME_DECODER.decode(nameBytes)
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .toLowerCase()
      if (!hasCommentParts && (lowerName.includes('comment') || lowerName.includes('vml'))) {
        hasCommentParts = true
      }
      if (!hasUnmodeledPartsCandidate && isUnmodeledCandidateEntryName(lowerName)) {
        hasUnmodeledPartsCandidate = true
      }
    }

    if (uncompressedSize === UINT32_MAX || compressedSize === UINT32_MAX) {
      let extraPos = cursor + ZIP_CD_HEADER_MIN_SIZE + fileNameLength
      const extraEnd = extraPos + extraFieldLength
      let resolvedUncompressed = uncompressedSize !== UINT32_MAX
      let resolvedCompressed = compressedSize !== UINT32_MAX

      while (extraPos + 4 <= extraEnd) {
        const headerId = view.getUint16(extraPos, true)
        const dataSize = view.getUint16(extraPos + 2, true)
        extraPos += 4
        if (extraPos + dataSize > extraEnd) {
          break
        }
        if (headerId === ZIP64_EXTRA_FIELD_ID) {
          let fieldPos = extraPos
          const fieldEnd = extraPos + dataSize
          if (!resolvedUncompressed) {
            if (fieldPos + 8 > fieldEnd) {
              throw new Error('Invalid XLSX archive: truncated ZIP64 extra field')
            }
            uncompressedSize = readUint64(view, fieldPos)
            fieldPos += 8
            resolvedUncompressed = true
          }
          if (!resolvedCompressed) {
            if (fieldPos + 8 > fieldEnd) {
              throw new Error('Invalid XLSX archive: truncated ZIP64 extra field')
            }
            compressedSize = readUint64(view, fieldPos)
            fieldPos += 8
            resolvedCompressed = true
          }
          break
        }
        extraPos += dataSize
      }

      if (!resolvedUncompressed || !resolvedCompressed) {
        throw new Error('Invalid XLSX archive: missing ZIP64 extended size metadata')
      }
    }

    if (!Number.isFinite(uncompressedSize) || uncompressedSize > MAX_XLSX_ENTRY_BYTES) {
      throw new Error(`XLSX archive entry exceeds maximum uncompressed size (${MAX_XLSX_ENTRY_BYTES} bytes)`)
    }
    totalUncompressedBytes += uncompressedSize
    if (!Number.isFinite(totalUncompressedBytes) || totalUncompressedBytes > MAX_XLSX_UNCOMPRESSED_BYTES) {
      throw new Error(`XLSX archive exceeds maximum total uncompressed size (${MAX_XLSX_UNCOMPRESSED_BYTES} bytes)`)
    }
    if (
      uncompressedSize > MIN_XLSX_RATIO_CHECK_BYTES
      && (compressedSize === 0 || uncompressedSize / compressedSize > MAX_XLSX_COMPRESSION_RATIO)
    ) {
      throw new Error(`XLSX archive entry exceeds maximum compression ratio (${MAX_XLSX_COMPRESSION_RATIO}:1)`)
    }

    cursor = nextCursor
  }

  return { hasCommentParts, hasUnmodeledPartsCandidate }
}

export function validateXlsxZipArchive(buffer: ArrayBuffer | ArrayBufferView): void {
  inspectAndValidateXlsxZipArchive(buffer)
}
