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
const ZIP_LFH_SIGNATURE = 0x04034b50
const ZIP64_EXTRA_FIELD_ID = 0x0001
const ZIP_EOCD_MIN_SIZE = 22
const ZIP_MAX_COMMENT_LENGTH = 0xffff
const ZIP_CD_HEADER_MIN_SIZE = 46
const ZIP_LFH_MIN_SIZE = 30
const ZIP64_EOCD_LOCATOR_SIZE = 20
const ZIP64_EOCD_MIN_SIZE = 56
const ZIP_GP_FLAG_DATA_DESCRIPTOR = 0x0008
const ZIP_METHOD_STORE = 0
const ZIP_METHOD_DEFLATE = 8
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

interface ParsedZipCdEntry {
  generalPurposeFlags: number
  compressionMethod: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
}

interface ParsedCentralDirectory {
  view: DataView
  cdOffset: number
  entries: ParsedZipCdEntry[]
  scanInfo: XlsxArchiveScanInfo
}

interface ValidatedZipDataEntry {
  compressionMethod: number
  compressedSize: number
  uncompressedSize: number
  dataStart: number
  dataEnd: number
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

function parseAndValidateCentralDirectory(
  buffer: ArrayBuffer | ArrayBufferView,
): ParsedCentralDirectory {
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
  const entries: ParsedZipCdEntry[] = []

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

    const generalPurposeFlags = view.getUint16(cursor + 8, true)
    const compressionMethod = view.getUint16(cursor + 10, true)
    let compressedSize = view.getUint32(cursor + 20, true)
    let uncompressedSize = view.getUint32(cursor + 24, true)
    const fileNameLength = view.getUint16(cursor + 28, true)
    const extraFieldLength = view.getUint16(cursor + 30, true)
    const fileCommentLength = view.getUint16(cursor + 32, true)
    let localHeaderOffset = view.getUint32(cursor + 42, true)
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

    if (
      uncompressedSize === UINT32_MAX
      || compressedSize === UINT32_MAX
      || localHeaderOffset === UINT32_MAX
    ) {
      let extraPos = cursor + ZIP_CD_HEADER_MIN_SIZE + fileNameLength
      const extraEnd = extraPos + extraFieldLength
      let resolvedUncompressed = uncompressedSize !== UINT32_MAX
      let resolvedCompressed = compressedSize !== UINT32_MAX
      let resolvedLocalOffset = localHeaderOffset !== UINT32_MAX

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
          if (!resolvedLocalOffset) {
            if (fieldPos + 8 > fieldEnd) {
              throw new Error('Invalid XLSX archive: truncated ZIP64 extra field')
            }
            localHeaderOffset = readUint64(view, fieldPos)
            fieldPos += 8
            resolvedLocalOffset = true
          }
          break
        }
        extraPos += dataSize
      }

      if (!resolvedUncompressed || !resolvedCompressed || !resolvedLocalOffset) {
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

    entries.push({
      generalPurposeFlags,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    })

    cursor = nextCursor
  }

  return {
    view,
    cdOffset,
    entries,
    scanInfo: { hasCommentParts, hasUnmodeledPartsCandidate },
  }
}

function validateLocalHeadersAndIntervals(
  parsed: ParsedCentralDirectory,
): ValidatedZipDataEntry[] {
  const { view, cdOffset, entries } = parsed
  const validated: ValidatedZipDataEntry[] = []
  const nonEmptyIntervals: Array<{ start: number; end: number }> = []

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    const lfhOffset = entry.localHeaderOffset
    if (
      !Number.isSafeInteger(lfhOffset)
      || lfhOffset < 0
      || lfhOffset + ZIP_LFH_MIN_SIZE > cdOffset
    ) {
      throw new Error('Invalid XLSX archive: local file header out of bounds')
    }
    if (view.getUint32(lfhOffset, true) !== ZIP_LFH_SIGNATURE) {
      throw new Error('Invalid XLSX archive: invalid local file header signature')
    }

    const lfhFlags = view.getUint16(lfhOffset + 6, true)
    const lfhMethod = view.getUint16(lfhOffset + 8, true)
    const lfhCompressedSize = view.getUint32(lfhOffset + 18, true)
    const lfhUncompressedSize = view.getUint32(lfhOffset + 22, true)
    const lfhFileNameLength = view.getUint16(lfhOffset + 26, true)
    const lfhExtraFieldLength = view.getUint16(lfhOffset + 28, true)

    if (lfhMethod !== entry.compressionMethod) {
      throw new Error('Invalid XLSX archive: local file header compression method mismatch')
    }

    const usesDataDescriptor = (entry.generalPurposeFlags & ZIP_GP_FLAG_DATA_DESCRIPTOR) !== 0
      || (lfhFlags & ZIP_GP_FLAG_DATA_DESCRIPTOR) !== 0
    if (!usesDataDescriptor) {
      if (lfhCompressedSize !== UINT32_MAX && lfhCompressedSize !== entry.compressedSize) {
        throw new Error('Invalid XLSX archive: local file header size mismatch')
      }
      if (lfhUncompressedSize !== UINT32_MAX && lfhUncompressedSize !== entry.uncompressedSize) {
        throw new Error('Invalid XLSX archive: local file header size mismatch')
      }
    }

    if (!Number.isSafeInteger(entry.compressedSize) || entry.compressedSize < 0) {
      throw new Error('Invalid XLSX archive: invalid compressed entry size')
    }

    const dataStart = lfhOffset + ZIP_LFH_MIN_SIZE + lfhFileNameLength + lfhExtraFieldLength
    const dataEnd = dataStart + entry.compressedSize
    if (dataStart > cdOffset || dataEnd > cdOffset) {
      throw new Error('Invalid XLSX archive: compressed entry data out of bounds')
    }

    if (dataEnd > dataStart) {
      nonEmptyIntervals.push({ start: dataStart, end: dataEnd })
    }

    validated.push({
      compressionMethod: entry.compressionMethod,
      compressedSize: entry.compressedSize,
      uncompressedSize: entry.uncompressedSize,
      dataStart,
      dataEnd,
    })
  }

  nonEmptyIntervals.sort((a, b) => a.start - b.start || a.end - b.end)
  for (let i = 1; i < nonEmptyIntervals.length; i += 1) {
    if (nonEmptyIntervals[i].start < nonEmptyIntervals[i - 1].end) {
      throw new Error('Invalid XLSX archive: overlapping ZIP entry data ranges')
    }
  }

  return validated
}

async function cancelReaderQuietly(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
  try {
    await reader.cancel()
  } catch (cancelError) {
    void cancelError
  }
}

function createEntrySlice(view: DataView, dataStart: number, length: number): Uint8Array<ArrayBuffer> {
  if (view.buffer instanceof ArrayBuffer) {
    return new Uint8Array(view.buffer, view.byteOffset + dataStart, length)
  }
  const copy = new Uint8Array(new ArrayBuffer(length))
  copy.set(new Uint8Array(view.buffer, view.byteOffset + dataStart, length))
  return copy
}

async function verifyDeflateEntryBounds(
  compressedSlice: Uint8Array<ArrayBuffer>,
  compressedSize: number,
  totalBytesBeforeEntry: number,
): Promise<number> {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('DecompressionStream is not available to validate XLSX archive bounds')
  }

  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(compressedSlice)
      controller.close()
    },
  })
  const decompressed = source.pipeThrough(new DecompressionStream('deflate-raw'))
  const reader = decompressed.getReader()
  let entryBytes = 0

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) {
        break
      }
      if (!value || value.byteLength === 0) {
        continue
      }
      entryBytes += value.byteLength
      if (entryBytes > MAX_XLSX_ENTRY_BYTES) {
        await cancelReaderQuietly(reader)
        throw new Error(
          `XLSX archive entry exceeds maximum uncompressed size (${MAX_XLSX_ENTRY_BYTES} bytes)`,
        )
      }
      if (totalBytesBeforeEntry + entryBytes > MAX_XLSX_UNCOMPRESSED_BYTES) {
        await cancelReaderQuietly(reader)
        throw new Error(
          `XLSX archive exceeds maximum total uncompressed size (${MAX_XLSX_UNCOMPRESSED_BYTES} bytes)`,
        )
      }
      if (
        entryBytes > MIN_XLSX_RATIO_CHECK_BYTES
        && entryBytes / compressedSize > MAX_XLSX_COMPRESSION_RATIO
      ) {
        await cancelReaderQuietly(reader)
        throw new Error(
          `XLSX archive entry exceeds maximum compression ratio (${MAX_XLSX_COMPRESSION_RATIO}:1)`,
        )
      }
    }
  } finally {
    reader.releaseLock()
  }

  return entryBytes
}

export function inspectAndValidateXlsxZipArchive(
  buffer: ArrayBuffer | ArrayBufferView,
): XlsxArchiveScanInfo {
  return parseAndValidateCentralDirectory(buffer).scanInfo
}

export async function verifyXlsxZipDecompressionBounds(
  buffer: ArrayBuffer | ArrayBufferView,
): Promise<void> {
  const parsed = parseAndValidateCentralDirectory(buffer)
  const validatedEntries = validateLocalHeadersAndIntervals(parsed)
  let totalActualUncompressedBytes = 0

  for (let i = 0; i < validatedEntries.length; i += 1) {
    const entry = validatedEntries[i]

    if (entry.compressionMethod === ZIP_METHOD_STORE) {
      const actualBytes = entry.compressedSize
      if (actualBytes > MAX_XLSX_ENTRY_BYTES) {
        throw new Error(
          `XLSX archive entry exceeds maximum uncompressed size (${MAX_XLSX_ENTRY_BYTES} bytes)`,
        )
      }
      totalActualUncompressedBytes += actualBytes
      if (totalActualUncompressedBytes > MAX_XLSX_UNCOMPRESSED_BYTES) {
        throw new Error(
          `XLSX archive exceeds maximum total uncompressed size (${MAX_XLSX_UNCOMPRESSED_BYTES} bytes)`,
        )
      }
      continue
    }

    if (entry.compressionMethod === ZIP_METHOD_DEFLATE) {
      if (entry.compressedSize === 0) {
        if (entry.uncompressedSize === 0) {
          continue
        }
        throw new Error('Invalid XLSX archive: empty compressed stream for DEFLATE entry')
      }
      const slice = createEntrySlice(parsed.view, entry.dataStart, entry.compressedSize)
      const actualBytes = await verifyDeflateEntryBounds(
        slice,
        entry.compressedSize,
        totalActualUncompressedBytes,
      )
      totalActualUncompressedBytes += actualBytes
      continue
    }

    throw new Error(
      `Invalid XLSX archive: unsupported ZIP compression method (${entry.compressionMethod})`,
    )
  }
}

export function validateXlsxZipArchive(buffer: ArrayBuffer | ArrayBufferView): void {
  inspectAndValidateXlsxZipArchive(buffer)
}
