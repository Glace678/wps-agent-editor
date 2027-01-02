import type ExcelJS from 'exceljs'
import JSZip from 'jszip'
import type { Sheet } from '@fortune-sheet/core'
import { extractWorkbookWorksheetPaths, parseCellAddress, validCellCoord } from './xlsx-coordinates'
import { parseXmlAttributes, unescapeXmlText } from './xlsx-xml'

export type SheetLink = NonNullable<Sheet['hyperlink']>[string] & {
  linkTooltip?: string
}
export type SheetLinks = Record<string, SheetLink>

export interface RawWorksheetHyperlink {
  location?: string
  tooltip?: string
  rId?: string
  target?: string
  formula?: string
}

export interface DeferredWorksheetHyperlink {
  ref: string
  location?: string
  target?: string
  tooltip?: string
}

const MAILTO_PREFIX = /^mailto:/i
const UNSAFE_MAILTO_CHARS = /[\u0000-\u001f\u007f]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/i
const EMAIL_ADDRESS = /^[A-Z0-9.!#$%&'*+=^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+$/i
const MAILTO_QUERY_KEY = /^[A-Za-z0-9._-]+$/
const CELL_RANGE_RE = /^\$?[A-Z]{1,3}\$?[1-9]\d{0,6}(?::\$?[A-Z]{1,3}\$?[1-9]\d{0,6})?$/i
const QUOTED_SHEET_RE = /^'(?:[^']|'')+'$/
const ILLEGAL_SHEET_NAME_CHARS_RE = /[\[\]\\/?*:\u0000-\u001f\u007f]/
const SAFE_UNQUOTED_SHEET_RE = /^[A-Za-z_][A-Za-z0-9_.]*$/
const CELL_LIKE_SHEET_RE = /^(?:[A-Z]{1,3}\d+|R\d*C\d*)$/i
// XML 1.0 legal characters exclude C0 control chars except TAB (0x09), LF (0x0A), CR (0x0D), plus 0x7F and U+FFFE/U+FFFF.
const XML_INVALID_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFE\uFFFF]/g
const HYPERLINK_REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink'
const BARE_WEB_HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}(?::\d{1,5})?(?:[/?#].*)?$/
const WHITESPACE_OR_CTRL_RE = /[\s\u0000-\u001f\u007f]/
const WORKSHEET_POST_HYPERLINKS_TAG_RE = /<(?:[A-Za-z_][\w.-]*:)?(?:printOptions|pageMargins|pageSetup|headerFooter|rowBreaks|colBreaks|customProperties|cellWatches|ignoredErrors|smartTags|drawing|legacyDrawing|legacyDrawingHF|drawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b/i
const MAX_HYPERLINK_RANGE_CELLS = 1000

function escapeXmlAttr(value: string): string {
  return value
    .replace(XML_INVALID_CTRL_RE, '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;')
    .replace(/\t/g, '&#9;')
}

export function normalizeHyperlinkTooltip(tooltip: unknown): string | undefined {
  if (typeof tooltip !== 'string') return undefined
  const trimmed = tooltip.replace(XML_INVALID_CTRL_RE, '').trim()
  return trimmed || undefined
}

function isWebHyperlink(address: string): boolean {
  if (!/^https?:\/\//i.test(address)) return false
  try {
    const url = new URL(address)
    return !url.username && !url.password
  } catch {
    return false
  }
}

function isMailtoHyperlink(address: string): boolean {
  if (!MAILTO_PREFIX.test(address) || UNSAFE_MAILTO_CHARS.test(address)) return false
  const rest = address.slice('mailto:'.length)
  const queryIndex = rest.indexOf('?')
  const recipientsRaw = queryIndex === -1 ? rest : rest.slice(0, queryIndex)
  if (!recipientsRaw.trim()) return false

  const recipients = recipientsRaw.split(',')
  for (const rawRecipient of recipients) {
    const recipient = rawRecipient.trim()
    if (!EMAIL_ADDRESS.test(recipient)) return false
  }

  if (queryIndex !== -1) {
    const queryRaw = rest.slice(queryIndex + 1)
    if (!queryRaw) return false
    for (const param of queryRaw.split('&')) {
      if (!param) return false
      const eqIndex = param.indexOf('=')
      const key = eqIndex === -1 ? param : param.slice(0, eqIndex)
      if (!MAILTO_QUERY_KEY.test(key)) return false
    }
  }

  try {
    const url = new URL(address)
    return url.protocol === 'mailto:'
  } catch {
    return false
  }
}

function parseInternalCellTarget(address: string): { sheetName?: string; cellRef: string } | null {
  if (!address) return null
  const bangIndex = address.lastIndexOf('!')
  if (bangIndex === -1) {
    return CELL_RANGE_RE.test(address) ? { cellRef: address } : null
  }
  const rawSheet = address.slice(0, bangIndex)
  const cellRef = address.slice(bangIndex + 1)
  if (!rawSheet || !CELL_RANGE_RE.test(cellRef)) return null

  let sheetName: string
  if (rawSheet.startsWith("'") && rawSheet.endsWith("'")) {
    if (rawSheet.length < 3 || !QUOTED_SHEET_RE.test(rawSheet)) return null
    sheetName = rawSheet.slice(1, -1).replaceAll("''", "'")
  } else {
    sheetName = rawSheet
  }
  if (!sheetName || ILLEGAL_SHEET_NAME_CHARS_RE.test(sheetName)) return null
  return { sheetName, cellRef }
}

function formatSheetNameForLocation(sheetName: string): string {
  if (SAFE_UNQUOTED_SHEET_RE.test(sheetName) && !CELL_LIKE_SHEET_RE.test(sheetName)) {
    return sheetName
  }
  return `'${sheetName.replaceAll("'", "''")}'`
}

function isCellHyperlink(address: string): boolean {
  return parseInternalCellTarget(address) !== null
}

function normalizeInternalCellTarget(address: string, fallbackSheetName?: string): string | undefined {
  const parsed = parseInternalCellTarget(address)
  if (!parsed) return undefined
  const targetSheet = parsed.sheetName ?? fallbackSheetName
  if (!targetSheet) return parsed.cellRef
  return `${formatSheetNameForLocation(targetSheet)}!${parsed.cellRef}`
}

export function importHyperlink(linkAddress: string, tooltip?: unknown): SheetLink | undefined {
  const normalizedTooltip = normalizeHyperlinkTooltip(tooltip)
  if (linkAddress.startsWith('#')) {
    const rawTarget = linkAddress.slice(1)
    const normalizedTarget = normalizeInternalCellTarget(rawTarget)
    if (normalizedTarget) {
      return {
        linkType: 'cellrange',
        linkAddress: normalizedTarget,
        ...(normalizedTooltip ? { linkTooltip: normalizedTooltip } : {}),
      }
    }
    return undefined
  }
  if (isWebHyperlink(linkAddress) || isMailtoHyperlink(linkAddress)) {
    return {
      linkType: 'webpage',
      linkAddress,
      ...(normalizedTooltip ? { linkTooltip: normalizedTooltip } : {}),
    }
  }
  return undefined
}

export function exportHyperlink(link: SheetLink, sheetName: string): string | undefined {
  if (link.linkType === 'webpage') {
    const trimmed = typeof link.linkAddress === 'string' ? link.linkAddress.trim() : ''
    if (!trimmed) return undefined
    if (isWebHyperlink(trimmed) || isMailtoHyperlink(trimmed)) {
      return trimmed
    }
    if (!WHITESPACE_OR_CTRL_RE.test(trimmed) && BARE_WEB_HOST_RE.test(trimmed)) {
      const candidate = `https://${trimmed}`
      if (isWebHyperlink(candidate)) {
        return candidate
      }
    }
    return undefined
  }
  if (link.linkType === 'sheet') {
    const rawSheet = link.linkAddress.replace(/^#/, '')
    if (!rawSheet || ILLEGAL_SHEET_NAME_CHARS_RE.test(rawSheet)) return undefined
    const unquoted = rawSheet.startsWith("'") && rawSheet.endsWith("'") && QUOTED_SHEET_RE.test(rawSheet)
      ? rawSheet.slice(1, -1).replaceAll("''", "'")
      : rawSheet
    if (!unquoted || ILLEGAL_SHEET_NAME_CHARS_RE.test(unquoted)) return undefined
    return `#${formatSheetNameForLocation(unquoted)}!A1`
  }
  if (link.linkType === 'cellrange' && isCellHyperlink(link.linkAddress)) {
    const normalized = normalizeInternalCellTarget(link.linkAddress, sheetName)
    return normalized ? `#${normalized}` : undefined
  }
  return undefined
}

function extractFormulasForCellRefs(xml: string, refs: Set<string>): Map<string, string> {
  const formulas = new Map<string, string>()
  if (refs.size === 0 || !/<(?:[A-Za-z_][\w.-]*:)?f\b/i.test(xml)) return formulas
  const cellRe = /<(?:[A-Za-z_][\w.-]*:)?c\b([^>]*)>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?c>/gi
  let cellMatch: RegExpExecArray | null
  while ((cellMatch = cellRe.exec(xml)) !== null) {
    const attrs = parseXmlAttributes(cellMatch[1] ?? '')
    const refUpper = attrs.r?.trim().toUpperCase()
    if (!refUpper || !refs.has(refUpper)) continue
    const body = cellMatch[2] ?? ''
    const formulaMatch = /<(?:[A-Za-z_][\w.-]*:)?f\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?f>/i.exec(body)
    if (!formulaMatch) continue
    const rawFormula = unescapeXmlText(formulaMatch[1] ?? '').trim()
    if (rawFormula) {
      formulas.set(refUpper, rawFormula)
    }
  }
  return formulas
}

function parseRawHyperlinksFromSheetXml(xml: string): Map<string, RawWorksheetHyperlink> | null {
  const blockMatch = /<(?:[A-Za-z_][\w.-]*:)?hyperlinks\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?hyperlinks>/i.exec(xml)
  if (!blockMatch) return null
  const body = blockMatch[1] ?? ''
  const linkRe = /<(?:[A-Za-z_][\w.-]*:)?hyperlink\b([^>]*?)\/?>/gi
  const parsedLinks: Array<{
    refUpper: string
    range: NonNullable<ReturnType<typeof parseCellAddress>>
    entry: RawWorksheetHyperlink
  }> = []
  const refsWithRId = new Set<string>()

  let match: RegExpExecArray | null
  while ((match = linkRe.exec(body)) !== null) {
    const attrs = parseXmlAttributes(match[1] ?? '')
    const ref = attrs.ref?.trim()
    if (!ref) continue
    const range = parseCellAddress(ref)
    if (!range) continue
    const location = attrs.location?.trim() || undefined
    const tooltip = normalizeHyperlinkTooltip(attrs.tooltip)
    const rId = (attrs['r:id'] ?? attrs.id)?.trim() || undefined
    if (!location && !tooltip && !rId) continue
    const refUpper = ref.toUpperCase()
    if (rId && !ref.includes(':')) {
      refsWithRId.add(refUpper)
    }
    parsedLinks.push({
      refUpper,
      range,
      entry: {
        ...(location ? { location } : {}),
        ...(tooltip ? { tooltip } : {}),
        ...(rId ? { rId } : {}),
      },
    })
  }

  if (parsedLinks.length === 0) return null

  const formulasByRef = extractFormulasForCellRefs(xml, refsWithRId)
  const byCoord = new Map<string, RawWorksheetHyperlink>()
  for (const { refUpper, range, entry } of parsedLinks) {
    const formula = formulasByRef.get(refUpper)
    const fullEntry: RawWorksheetHyperlink = formula ? { ...entry, formula } : entry
    let count = 0
    for (let r = range.r1; r <= range.r2 && count < MAX_HYPERLINK_RANGE_CELLS; r += 1) {
      for (let c = range.c1; c <= range.c2 && count < MAX_HYPERLINK_RANGE_CELLS; c += 1) {
        if (!validCellCoord(r, c)) continue
        byCoord.set(`${r}_${c}`, fullEntry)
        count += 1
      }
    }
  }

  return byCoord.size > 0 ? byCoord : null
}

function parseHyperlinkTargetsFromRelsXml(relsXml: string): Map<string, string> {
  const targets = new Map<string, string>()
  const relRe = /<(?:[A-Za-z_][\w.-]*:)?Relationship\b([^>]*?)\/?>/gi
  let match: RegExpExecArray | null
  while ((match = relRe.exec(relsXml)) !== null) {
    const attrs = parseXmlAttributes(match[1] ?? '')
    const id = (attrs.Id ?? attrs.id)?.trim()
    const type = (attrs.Type ?? attrs.type)?.trim() ?? ''
    const target = (attrs.Target ?? attrs.target)?.trim()
    const targetMode = (attrs.TargetMode ?? attrs.targetMode)?.trim().toLowerCase() ?? ''
    if (!id || !target) continue
    if (type.toLowerCase() !== HYPERLINK_REL_TYPE && !/\/hyperlink$/i.test(type)) continue
    if (targetMode && targetMode !== 'external') continue
    targets.set(id, target)
  }
  return targets
}

function attachTargetsToRawHyperlinks(
  parsed: Map<string, RawWorksheetHyperlink>,
  targets: ReadonlyMap<string, string> | undefined,
): Map<string, RawWorksheetHyperlink> {
  if (!targets || targets.size === 0) return parsed
  let resolved: Map<string, RawWorksheetHyperlink> | undefined
  for (const [coordKey, link] of parsed) {
    const target = link.rId ? targets.get(link.rId) : undefined
    if (target && !link.target) {
      if (!resolved) resolved = new Map(parsed)
      resolved.set(coordKey, { ...link, target })
    }
  }
  return resolved ?? parsed
}

function worksheetRelsPathForSheet(sheetPath: string): string {
  const normalized = sheetPath.replace(/\\/g, '/')
  const lastSlash = normalized.lastIndexOf('/')
  if (lastSlash === -1) return `_rels/${normalized}.rels`
  return `${normalized.slice(0, lastSlash)}/_rels/${normalized.slice(lastSlash + 1)}.rels`
}

/**
 * Extract raw OOXML `<hyperlinks>` entries per worksheet in workbook order so
 * native internal `location` links (which omit `r:id` and are ignored by
 * ExcelJS 4.4.0), hyperlink tooltips, external range/merged-cell targets from
 * worksheet `.rels`, and formulas on external-hyperlink cells are preserved on
 * import.
 */
export function installWorksheetHyperlinksTap(
  styledWorkbook: ExcelJS.Workbook,
): () => Map<number, Map<string, RawWorksheetHyperlink>> {
  const capturedByModel: Array<{
    model: { id?: number } | undefined
    sheetNo: string
    parsed: Map<string, RawWorksheetHyperlink>
  }> = []
  const hyperlinkTargetsBySheetNo = new Map<string, Map<string, string>>()
  const xlsx = styledWorkbook.xlsx as unknown as {
    _processWorksheetEntry?: (
      stream: AsyncIterable<unknown>,
      model: { worksheetHash?: Record<string, { id?: number }> },
      sheetNo: string,
      options: unknown,
      path: string,
    ) => Promise<unknown>
    _processWorksheetRelsEntry?: (
      stream: AsyncIterable<unknown>,
      model: {
        worksheetRels?: Record<
          string,
          Array<{ Id?: unknown; Type?: unknown; Target?: unknown; TargetMode?: unknown }>
        >
      },
      sheetNo: string,
    ) => Promise<unknown>
    reconcile?: (
      model: {
        worksheets?: Array<{
          sheetNo?: string
          hyperlinks?: Array<{ rId?: unknown }>
        }>
        worksheetRels?: Record<
          string,
          Array<{ Id?: unknown; Target?: unknown }>
        >
      },
      options: unknown,
    ) => unknown
  }
  if (typeof xlsx?._processWorksheetEntry !== 'function') {
    return () => new Map()
  }
  const originalProcessWorksheet = xlsx._processWorksheetEntry.bind(xlsx)
  xlsx._processWorksheetEntry = async (stream, model, sheetNo, options, path) => {
    const chunks: unknown[] = []
    const decoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null
    let sawHyperlinks = false
    let tail = ''
    for await (const chunk of stream) {
      chunks.push(chunk)
      if (!sawHyperlinks) {
        const text = typeof chunk === 'string'
          ? chunk
          : chunk instanceof Uint8Array
            ? (decoder ? decoder.decode(chunk, { stream: true }) : String(chunk))
            : chunk != null ? String(chunk) : ''
        const combined = tail + text
        if (/hyperlinks\b/i.test(combined)) {
          sawHyperlinks = true
        }
        tail = combined.slice(-16)
      }
    }
    if (!sawHyperlinks && decoder) {
      const rest = decoder.decode()
      if (rest && /hyperlinks\b/i.test(tail + rest)) sawHyperlinks = true
    }
    let parsed: Map<string, RawWorksheetHyperlink> | null = null
    if (sawHyperlinks) {
      const xmlDecoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null
      const parts: string[] = []
      for (const chunk of chunks) {
        if (typeof chunk === 'string') parts.push(chunk)
        else if (chunk instanceof Uint8Array) parts.push(xmlDecoder ? xmlDecoder.decode(chunk, { stream: true }) : String(chunk))
        else if (chunk != null) parts.push(String(chunk))
      }
      if (xmlDecoder) {
        const end = xmlDecoder.decode()
        if (end) parts.push(end)
      }
      parsed = parseRawHyperlinksFromSheetXml(parts.join(''))
    }
    async function* replay(): AsyncGenerator<unknown> {
      for (const chunk of chunks) yield chunk
    }
    const res = await originalProcessWorksheet(replay(), model, sheetNo, options, path)
    if (parsed && parsed.size > 0) {
      capturedByModel.push({ model: model?.worksheetHash?.[path], sheetNo, parsed })
    }
    return res
  }

  if (typeof xlsx._processWorksheetRelsEntry === 'function') {
    const originalProcessWorksheetRels = xlsx._processWorksheetRelsEntry.bind(xlsx)
    xlsx._processWorksheetRelsEntry = async (stream, model, sheetNo) => {
      const res = await originalProcessWorksheetRels(stream, model, sheetNo)
      const rels = model?.worksheetRels?.[sheetNo]
      if (Array.isArray(rels) && rels.length > 0) {
        const targets = new Map<string, string>()
        for (const rel of rels) {
          if (!rel || typeof rel !== 'object') continue
          const id = typeof rel.Id === 'string' ? rel.Id.trim() : ''
          const type = typeof rel.Type === 'string' ? rel.Type.trim() : ''
          const target = typeof rel.Target === 'string' ? rel.Target.trim() : ''
          const targetMode = typeof rel.TargetMode === 'string' ? rel.TargetMode.trim().toLowerCase() : ''
          if (!id || !target) continue
          if (type.toLowerCase() !== HYPERLINK_REL_TYPE && !/\/hyperlink$/i.test(type)) continue
          if (targetMode && targetMode !== 'external') continue
          targets.set(id, target)
        }
        if (targets.size > 0) {
          hyperlinkTargetsBySheetNo.set(sheetNo, targets)
        }
      }
      return res
    }
  }

  if (typeof xlsx.reconcile === 'function') {
    const originalReconcile = xlsx.reconcile.bind(xlsx)
    xlsx.reconcile = (model, options) => {
      if (Array.isArray(model?.worksheets)) {
        for (const ws of model.worksheets) {
          if (!ws || !Array.isArray(ws.hyperlinks) || ws.hyperlinks.length === 0) continue
          const rels = ws.sheetNo !== undefined ? model.worksheetRels?.[ws.sheetNo] : undefined
          const validRelIds = new Set<string>()
          if (Array.isArray(rels)) {
            for (const rel of rels) {
              if (rel && typeof rel.Id === 'string' && typeof rel.Target === 'string') {
                validRelIds.add(rel.Id)
              }
            }
          }
          ws.hyperlinks = ws.hyperlinks.filter(
            (hl) => !hl || typeof hl.rId !== 'string' || !hl.rId || validRelIds.has(hl.rId),
          )
        }
      }
      return originalReconcile(model, options)
    }
  }

  return () => {
    const byOrder = new Map<number, Map<string, RawWorksheetHyperlink>>()
    if (capturedByModel.length === 0) return byOrder
    const orderBySheetId = new Map<number, number>()
    styledWorkbook.worksheets.forEach((ws, order) => {
      if (typeof ws.id === 'number') orderBySheetId.set(ws.id, order)
    })
    for (const entry of capturedByModel) {
      const id = entry.model?.id
      if (typeof id !== 'number') continue
      const order = orderBySheetId.get(id)
      if (order !== undefined) {
        byOrder.set(order, attachTargetsToRawHyperlinks(entry.parsed, hyperlinkTargetsBySheetNo.get(entry.sheetNo)))
      }
    }
    return byOrder
  }
}

export async function extractRawWorksheetHyperlinks(
  buffer: ArrayBuffer,
  existingZip?: JSZip,
): Promise<Map<number, Map<string, RawWorksheetHyperlink>> | undefined> {
  let zip: JSZip
  try {
    zip = existingZip ?? await JSZip.loadAsync(buffer)
  } catch {
    return undefined
  }

  const workbookXml = await zip.file('xl/workbook.xml')?.async('string')
  const relsXml = await zip.file('xl/_rels/workbook.xml.rels')?.async('string')
  const sheetPaths = workbookXml && relsXml
    ? extractWorkbookWorksheetPaths(workbookXml, relsXml)
    : []

  const result = new Map<number, Map<string, RawWorksheetHyperlink>>()
  for (let index = 0; index < sheetPaths.length; index += 1) {
    try {
      const primaryPath = sheetPaths[index]
      const fallbackPath = `xl/worksheets/sheet${index + 1}.xml`
      const resolvedSheetPath = primaryPath && zip.file(primaryPath) ? primaryPath : fallbackPath
      const file = zip.file(resolvedSheetPath)
      if (!file) continue
      const xml = await file.async('string')
      if (!/<(?:[A-Za-z_][\w.-]*:)?hyperlinks\b/i.test(xml)) continue
      const parsed = parseRawHyperlinksFromSheetXml(xml)
      if (!parsed) continue
      const sheetRelsXml = await zip.file(worksheetRelsPathForSheet(resolvedSheetPath))?.async('string')
      const targets = sheetRelsXml ? parseHyperlinkTargetsFromRelsXml(sheetRelsXml) : undefined
      result.set(index, attachTargetsToRawHyperlinks(parsed, targets))
    } catch {
      // Swallow per-sheet parse failures so workbook opening never crashes.
    }
  }
  return result.size > 0 ? result : undefined
}

function nextRelationshipId(relsXml: string): number {
  let maxId = 0
  const re = /\bId\s*=\s*(?:"rId(\d+)"|'rId(\d+)')/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(relsXml)) !== null) {
    const num = Number.parseInt(match[1] ?? match[2] ?? '0', 10)
    if (Number.isFinite(num) && num > maxId) maxId = num
  }
  return maxId + 1
}

/**
 * Patch exported XLSX worksheet XML (and `.rels` for external formula links)
 * after `workbook.xlsx.writeBuffer()` to emit standard OOXML internal
 * `<hyperlink ref="..." location="..." tooltip="..."/>` elements without bogus
 * `r:id` relationships, and attach hyperlinks to formula cells without altering
 * `<f>` or `<v>`.
 */
export function hasPendingHyperlinkPatches(
  deferredHyperlinks: ReadonlyMap<number, readonly DeferredWorksheetHyperlink[]>,
): boolean {
  if (deferredHyperlinks.size === 0) return false
  for (const entries of deferredHyperlinks.values()) {
    if (entries.length > 0) return true
  }
  return false
}

export async function applyHyperlinkPatchesToZip(
  workbook: ExcelJS.Workbook,
  zip: JSZip,
  deferredHyperlinks: ReadonlyMap<number, readonly DeferredWorksheetHyperlink[]>,
): Promise<boolean> {
  let modified = false

  for (const worksheet of workbook.worksheets) {
    const rawEntries = deferredHyperlinks.get(worksheet.id)
    if (!rawEntries || rawEntries.length === 0) continue

    const sheetPath = `xl/worksheets/sheet${worksheet.id}.xml`
    const sheetFile = zip.file(sheetPath)
    if (!sheetFile) continue

    // Deduplicate deferred entries by uppercase cell ref (last wins).
    const dedupedByRef = new Map<string, DeferredWorksheetHyperlink>()
    for (const entry of rawEntries) {
      const refUpper = entry.ref.trim().toUpperCase()
      if (!refUpper) continue
      dedupedByRef.set(refUpper, { ...entry, ref: refUpper })
    }
    if (dedupedByRef.size === 0) continue

    const relsPath = `xl/worksheets/_rels/sheet${worksheet.id}.xml.rels`
    let relsXml = await zip.file(relsPath)?.async('string')
    let relsModified = false
    let nextRelNum = relsXml ? nextRelationshipId(relsXml) : 1
    const newRelTags: string[] = []
    const newHyperlinkTags: string[] = []
    let needsRNamespace = false

    for (const entry of dedupedByRef.values()) {
      const tooltip = normalizeHyperlinkTooltip(entry.tooltip)
      const tooltipAttr = tooltip ? ` tooltip="${escapeXmlAttr(tooltip)}"` : ''

      if (entry.location) {
        newHyperlinkTags.push(
          `<hyperlink ref="${escapeXmlAttr(entry.ref)}" location="${escapeXmlAttr(entry.location)}"${tooltipAttr}/>`,
        )
      } else if (entry.target) {
        const rId = `rId${nextRelNum}`
        nextRelNum += 1
        newRelTags.push(
          `<Relationship Id="${rId}" Type="${HYPERLINK_REL_TYPE}" Target="${escapeXmlAttr(entry.target)}" TargetMode="External"/>`,
        )
        newHyperlinkTags.push(
          `<hyperlink ref="${escapeXmlAttr(entry.ref)}" r:id="${rId}"${tooltipAttr}/>`,
        )
        needsRNamespace = true
      }
    }

    if (newHyperlinkTags.length === 0) continue

    if (newRelTags.length > 0) {
      const newRelTagsJoined = newRelTags.join('')
      if (relsXml) {
        if (/<\/Relationships>/i.test(relsXml)) {
          relsXml = relsXml.replace(/<\/Relationships>/i, () => `${newRelTagsJoined}</Relationships>`)
        } else if (/<Relationships\b([^>]*)\/>/i.test(relsXml)) {
          relsXml = relsXml.replace(
            /<Relationships\b([^>]*)\/>/i,
            (_m, attrs: string) => `<Relationships${attrs}>${newRelTagsJoined}</Relationships>`,
          )
        }
      } else {
        relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${newRelTagsJoined}</Relationships>`
      }
      relsModified = true
    }

    let xml = await sheetFile.async('string')
    if (needsRNamespace && !/\bxmlns:r\s*=/.test(xml)) {
      xml = xml.replace(
        /<worksheet\b([^>]*)>/i,
        '<worksheet$1 xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
      )
    }

    const tagsJoined = newHyperlinkTags.join('')
    let nextXml: string
    const existingBlockRe = /<((?:[A-Za-z_][\w.-]*:)?hyperlinks)\b([^>]*)>([\s\S]*?)<\/\1>/i
    const existingSelfClosingRe = /<((?:[A-Za-z_][\w.-]*:)?hyperlinks)\b([^>]*)\/>/i
    if (existingBlockRe.test(xml)) {
      nextXml = xml.replace(existingBlockRe, (_full, tagName: string, attrs: string, inner: string) => {
        // Remove any existing <hyperlink> entries for refs we are replacing.
        const filteredInner = inner.replace(
          /<(?:[A-Za-z_][\w.-]*:)?hyperlink\b([^>]*?)(?:\/>|>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?hyperlink>)/gi,
          (linkTag: string, linkAttrs: string) => {
            const parsedAttrs = parseXmlAttributes(linkAttrs)
            const refUpper = parsedAttrs.ref?.trim().toUpperCase()
            return refUpper && dedupedByRef.has(refUpper) ? '' : linkTag
          },
        )
        return `<${tagName}${attrs}>${filteredInner}${tagsJoined}</${tagName}>`
      })
    } else if (existingSelfClosingRe.test(xml)) {
      nextXml = xml.replace(
        existingSelfClosingRe,
        (_m, tagName: string, attrs: string) => `<${tagName}${attrs}>${tagsJoined}</${tagName}>`,
      )
    } else {
      const hyperlinksBlock = `<hyperlinks>${tagsJoined}</hyperlinks>`
      const postMatch = WORKSHEET_POST_HYPERLINKS_TAG_RE.exec(xml)
      if (postMatch && postMatch.index !== undefined) {
        nextXml = `${xml.slice(0, postMatch.index)}${hyperlinksBlock}${xml.slice(postMatch.index)}`
      } else if (/<\/(?:[A-Za-z_][\w.-]*:)?worksheet>/i.test(xml)) {
        nextXml = xml.replace(
          /<\/((?:[A-Za-z_][\w.-]*:)?worksheet)>/i,
          (_m, tagName: string) => `${hyperlinksBlock}</${tagName}>`,
        )
      } else {
        continue
      }
    }

    if (nextXml !== xml) {
      zip.file(sheetPath, nextXml)
      modified = true
    }
    if (relsModified && relsXml) {
      zip.file(relsPath, relsXml)
      modified = true
    }
  }

  return modified
}

/**
 * Patch exported XLSX worksheet XML (and `.rels` for external formula links)
 * after `workbook.xlsx.writeBuffer()` to emit standard OOXML internal
 * `<hyperlink ref="..." location="..." tooltip="..."/>` elements without bogus
 * `r:id` relationships, and attach hyperlinks to formula cells without altering
 * `<f>` or `<v>`.
 */
export async function patchHyperlinksInXlsxBuffer(
  workbook: ExcelJS.Workbook,
  _sheets: readonly Sheet[],
  deferredHyperlinks: ReadonlyMap<number, readonly DeferredWorksheetHyperlink[]>,
  buffer: ArrayBuffer,
): Promise<ArrayBuffer> {
  if (!hasPendingHyperlinkPatches(deferredHyperlinks)) return buffer

  const zip = await JSZip.loadAsync(buffer)
  const modified = await applyHyperlinkPatchesToZip(workbook, zip, deferredHyperlinks)
  if (!modified) return buffer
  return zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
}
