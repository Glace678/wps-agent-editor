import ExcelJS from 'exceljs'
import type { Cell as ExcelCell } from 'exceljs'
import type { Cell, Sheet } from '@fortune-sheet/core'
import { parseCellAddress, validCellCoord } from './xlsx-coordinates'

/** Plain text of an ExcelJS note (string or rich-text comment). */
function noteText(note: unknown): string {
  if (typeof note === 'string') return note
  if (note && typeof note === 'object') {
    const texts = (note as { texts?: unknown }).texts
    if (Array.isArray(texts)) {
      return texts
        .map((run) => String((run as { text?: unknown })?.text ?? ''))
        .join('')
    }
  }
  return ''
}

export type FortuneCommentEntry = { r: number; c: number; value: string }

const COMMENTS_MARKER_LOWER = [99, 111, 109, 109, 101, 110, 116, 115] // "comments"

/** Fast byte scan for case-insensitive ASCII "comments" in a raw ZIP buffer. */
function hasCommentsMarker(buffer: ArrayBuffer): boolean {
  const bytes = new Uint8Array(buffer)
  const len = bytes.byteLength
  const markerLen = COMMENTS_MARKER_LOWER.length
  if (len < markerLen) return false
  const limit = len - markerLen
  for (let i = 0; i <= limit; i += 1) {
    if ((bytes[i] | 0x20) !== COMMENTS_MARKER_LOWER[0]) continue
    let matched = true
    for (let j = 1; j < markerLen; j += 1) {
      if ((bytes[i + j] | 0x20) !== COMMENTS_MARKER_LOWER[j]) {
        matched = false
        break
      }
    }
    if (matched) return true
  }
  return false
}

const XML_ENTITY_PATTERN = /&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g

function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(XML_ENTITY_PATTERN, (full, hex?: string, dec?: string, named?: string) => {
    if (hex) {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full
    }
    if (dec) {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full
    }
    switch (named) {
      case 'amp': return '&'
      case 'lt': return '<'
      case 'gt': return '>'
      case 'quot': return '"'
      case 'apos': return '\''
      default: return full
    }
  })
}

const ATTR_REL_ID_PATTERN = /(?:^|\s)(?:[A-Za-z_][\w.-]*:)?id\s*=\s*(?:"([^"]*)"|'([^']*)')/
const ATTR_ID_PATTERN = /(?:^|\s)Id\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_TARGET_PATTERN = /(?:^|\s)Target\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_TYPE_PATTERN = /(?:^|\s)Type\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_TARGET_MODE_PATTERN = /(?:^|\s)TargetMode\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_REF_PATTERN = /(?:^|\s)ref\s*=\s*(?:"([^"]*)"|'([^']*)')/i

function extractAttr(attrs: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(attrs)
  if (!match) return undefined
  return decodeXmlEntities(match[1] ?? match[2] ?? '')
}

function resolveOpcPath(baseFile: string, target: string): string {
  const normalizedTarget = target.trim().replace(/\\/g, '/')
  const rawSegments = normalizedTarget.startsWith('/')
    ? normalizedTarget.slice(1).split('/')
    : [...baseFile.replace(/\\/g, '/').split('/').slice(0, -1), ...normalizedTarget.split('/')]
  const resolved: string[] = []
  for (const segment of rawSegments) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      resolved.pop()
    } else {
      resolved.push(segment)
    }
  }
  return resolved.join('/')
}

function toRelsPath(partPath: string): string {
  const normalized = partPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const slashIndex = normalized.lastIndexOf('/')
  if (slashIndex < 0) return `_rels/${normalized}.rels`
  return `${normalized.slice(0, slashIndex)}/_rels/${normalized.slice(slashIndex + 1)}.rels`
}

type ZipLike = {
  file(path: string): { async(type: 'string'): Promise<string> } | null
  files: Record<string, { async(type: 'string'): Promise<string> }>
}

function getZipEntry(zip: ZipLike, path: string): { async(type: 'string'): Promise<string> } | null {
  const normalized = path.replace(/^\/+/, '')
  const direct = zip.file(normalized)
  if (direct) return direct
  const lower = normalized.toLowerCase()
  for (const key of Object.keys(zip.files)) {
    if (key.toLowerCase() === lower) return zip.files[key]
  }
  return null
}

type OpcRelationship = {
  id: string
  target: string
  type: string
  external: boolean
}

function parseRelationshipsXml(xml: string): OpcRelationship[] {
  const rels: OpcRelationship[] = []
  const relPattern = /<(?:[A-Za-z_][\w.-]*:)?Relationship\b([^>]*)\/?>/gi
  let match: RegExpExecArray | null
  while ((match = relPattern.exec(xml)) !== null) {
    const attrs = match[1] ?? ''
    const id = extractAttr(attrs, ATTR_ID_PATTERN)
    const target = extractAttr(attrs, ATTR_TARGET_PATTERN)
    if (!id || !target) continue
    const type = extractAttr(attrs, ATTR_TYPE_PATTERN) ?? ''
    const targetMode = extractAttr(attrs, ATTR_TARGET_MODE_PATTERN) ?? ''
    rels.push({
      id,
      target,
      type,
      external: targetMode.toLowerCase() === 'external',
    })
  }
  return rels
}

function parseWorkbookSheetRelIds(workbookXml: string): string[] {
  const relIds: string[] = []
  const sheetPattern = /<(?:[A-Za-z_][\w.-]*:)?sheet\b([^>]*)\/?>/gi
  let match: RegExpExecArray | null
  while ((match = sheetPattern.exec(workbookXml)) !== null) {
    const relId = extractAttr(match[1] ?? '', ATTR_REL_ID_PATTERN)
    relIds.push(relId ?? '')
  }
  return relIds
}

function extractCommentTextFromXml(commentBody: string): string {
  const cleanedBody = commentBody
    .replace(/<(?:[A-Za-z_][\w.-]*:)?text\b[^>]*\/>/gi, '')
  const textMatch = /<(?:[A-Za-z_][\w.-]*:)?text\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?text>/i.exec(cleanedBody)
  if (!textMatch) return ''
  const textBody = textMatch[1]
    .replace(/<(?:[A-Za-z_][\w.-]*:)?rPh\b[^>]*>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?rPh>/gi, '')
    .replace(/<(?:[A-Za-z_][\w.-]*:)?t\b[^>]*\/>/gi, '')
  const tPattern = /<(?:[A-Za-z_][\w.-]*:)?t\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?t>/gi
  let result = ''
  let matchedRun = false
  let runMatch: RegExpExecArray | null
  while ((runMatch = tPattern.exec(textBody)) !== null) {
    matchedRun = true
    result += decodeXmlEntities(runMatch[1] ?? '')
  }
  if (matchedRun) return result
  const plain = textBody.replace(/<[^>]+>/g, '')
  return decodeXmlEntities(plain)
}

function parseCommentsXml(xml: string): FortuneCommentEntry[] {
  const comments: FortuneCommentEntry[] = []
  const cleanedXml = xml.replace(/<(?:[A-Za-z_][\w.-]*:)?comment\b[^>]*\/>/gi, '')
  const commentPattern = /<(?:[A-Za-z_][\w.-]*:)?comment\b([^>]*)>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?comment>/gi
  let match: RegExpExecArray | null
  while ((match = commentPattern.exec(cleanedXml)) !== null) {
    const ref = extractAttr(match[1] ?? '', ATTR_REF_PATTERN)
    if (!ref) continue
    const parsed = parseCellAddress(ref)
    if (!parsed || parsed.r1 !== parsed.r2 || parsed.c1 !== parsed.c2) continue
    if (!validCellCoord(parsed.r1, parsed.c1)) continue
    const value = extractCommentTextFromXml(match[2] ?? '')
    if (!value) continue
    comments.push({ r: parsed.r1, c: parsed.c1, value })
  }
  return comments
}

/**
 * Fallback comment reader for blank cells omitted from `<sheetData>`.
 * Fast-paths out before loading JSZip when the archive has no comment parts.
 */
export async function extractFallbackXlsxComments(
  buffer: ArrayBuffer,
): Promise<Map<number, FortuneCommentEntry[]>> {
  const commentsBySheet = new Map<number, FortuneCommentEntry[]>()
  if (!hasCommentsMarker(buffer)) return commentsBySheet

  try {
    const { default: JSZip } = await import('jszip')
    const zip = await JSZip.loadAsync(buffer) as unknown as ZipLike
    const workbookEntry = getZipEntry(zip, 'xl/workbook.xml')
    const workbookRelsEntry = getZipEntry(zip, 'xl/_rels/workbook.xml.rels')
    if (!workbookEntry || !workbookRelsEntry) return commentsBySheet

    const [workbookXml, workbookRelsXml] = await Promise.all([
      workbookEntry.async('string'),
      workbookRelsEntry.async('string'),
    ])
    const sheetRelIds = parseWorkbookSheetRelIds(workbookXml)
    const workbookTargetById = new Map<string, string>()
    for (const rel of parseRelationshipsXml(workbookRelsXml)) {
      if (rel.external) continue
      workbookTargetById.set(rel.id, resolveOpcPath('xl/workbook.xml', rel.target))
    }

    for (let sheetIndex = 0; sheetIndex < sheetRelIds.length; sheetIndex += 1) {
      try {
        const relId = sheetRelIds[sheetIndex]
        if (!relId) continue
        const sheetPath = workbookTargetById.get(relId)
        if (!sheetPath) continue
        const sheetRelsEntry = getZipEntry(zip, toRelsPath(sheetPath))
        if (!sheetRelsEntry) continue

        const sheetRelsXml = await sheetRelsEntry.async('string')
        const commentPaths = parseRelationshipsXml(sheetRelsXml)
          .filter((rel) => !rel.external && (
            /\/comments$/i.test(rel.type)
            || (!rel.type && /(?:^|\/)comments\d*\.xml$/i.test(rel.target))
          ))
          .map((rel) => resolveOpcPath(sheetPath, rel.target))
        if (commentPaths.length === 0) continue

        const sheetComments: FortuneCommentEntry[] = []
        for (const commentPath of commentPaths) {
          try {
            const commentEntry = getZipEntry(zip, commentPath)
            if (!commentEntry) continue
            const commentXml = await commentEntry.async('string')
            sheetComments.push(...parseCommentsXml(commentXml))
          } catch {
            // Swallow corrupt comment XML so workbook opening never crashes.
          }
        }
        if (sheetComments.length > 0) {
          commentsBySheet.set(sheetIndex, sheetComments)
        }
      } catch {
        // Swallow per-sheet relationship errors and continue with other sheets.
      }
    }
  } catch {
    return new Map()
  }

  return commentsBySheet
}

/** Extract a Fortune `ps` comment descriptor for a single cell (single-pass import). */
export function extractFortuneCellComment(cell: ExcelCell): Cell['ps'] | undefined {
  const value = noteText((cell as { note?: unknown }).note)
  if (!value) return undefined
  return {
    left: null,
    top: null,
    width: null,
    height: null,
    value,
    isShow: false,
  }
}

/** F2: collect notes/threads comments as Fortune `ps` descriptors. */
export function collectFortuneComments(
  worksheet: ExcelJS.Worksheet,
): FortuneCommentEntry[] {
  const comments: FortuneCommentEntry[] = []
  // The callback numeric params carry the coordinates; the typed Cell's
  // row/col fields are address strings (see exceljs Address).
  worksheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
    row.eachCell({ includeEmpty: true }, (cell, columnNumber) => {
      const value = noteText((cell as { note?: unknown }).note)
      if (value) comments.push({ r: rowNumber - 1, c: columnNumber - 1, value })
    })
  })
  return comments
}

/** Attach collected comments to celldata entries (or add blank entries) without overwriting existing notes. */
export function applyCommentsToCelldata(
  celldata: NonNullable<Sheet['celldata']>,
  comments: FortuneCommentEntry[],
): void {
  if (comments.length === 0) return
  const indexByCoord = new Map<string, number>()
  for (let i = 0; i < celldata.length; i += 1) {
    indexByCoord.set(`${celldata[i].r}_${celldata[i].c}`, i)
  }
  for (const comment of comments) {
    const key = `${comment.r}_${comment.c}`
    const index = indexByCoord.get(key)
    if (index !== undefined && celldata[index].v?.ps) continue
    // Geometry null: Fortune positions the comment box from the cell.
    const ps = {
      left: null,
      top: null,
      width: null,
      height: null,
      value: comment.value,
      isShow: false,
    }
    if (index !== undefined && celldata[index].v) {
      celldata[index] = { ...celldata[index], v: { ...celldata[index].v, ps } }
    } else if (index !== undefined) {
      celldata[index] = { ...celldata[index], v: { ps } }
    } else {
      indexByCoord.set(key, celldata.length)
      celldata.push({ r: comment.r, c: comment.c, v: { ps } })
    }
  }
}

/** F2 export: a Fortune `ps` descriptor becomes an ExcelJS cell note. */
export function applyFortuneCellComment(excelCell: ExcelCell, cell: Cell | null | undefined): void {
  const value = cell?.ps?.value
  if (typeof value === 'string' && value.trim()) {
    excelCell.note = value
  }
}
