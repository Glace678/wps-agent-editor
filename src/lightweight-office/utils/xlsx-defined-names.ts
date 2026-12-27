import type ExcelJS from 'exceljs'
import JSZip from 'jszip'
import type { Sheet } from '@fortune-sheet/core'
import { asArrayBuffer } from './xlsx-coordinates'

export interface XlsxDefinedName {
  name: string
  formula: string
  localSheetId?: number
  hidden?: boolean
  comment?: string
  customMenu?: string
  description?: string
  help?: string
  statusBar?: string
  shortcutKey?: string
  vbProcedure?: boolean
  xlm?: boolean
  function?: boolean
  functionGroupId?: number
  publishToServer?: boolean
  workbookParameter?: boolean
  /** Fortune Sheet `sheet.id` captured at import time for remapping on reorder/rename/delete. */
  localSheetRefId?: string
  /** Original worksheet name captured at import time as secondary remap fallback. */
  localSheetRefName?: string
}

export interface XlsxWorkbookMetadata {
  definedNames?: XlsxDefinedName[]
  /** Maps imported Fortune Sheet `sheet.id` -> original worksheet name for rename remapping. */
  importedSheetNames?: Record<string, string>
}

export interface ImportedSheetIdentity {
  id: string
  name: string
}

const WORKBOOK_METADATA_CARRIER_KEY = '__waeWorkbookMetadata'

type SheetWithWorkbookMetadata = Sheet & {
  [WORKBOOK_METADATA_CARRIER_KEY]?: XlsxWorkbookMetadata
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

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function parseXmlAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let match: RegExpExecArray | null
  while ((match = attrRe.exec(rawAttrs)) !== null) {
    const key = match[1]
    const rawValue = match[2] ?? match[3] ?? ''
    attrs[key] = decodeXmlEntities(rawValue)
  }
  return attrs
}

function parseXmlBoolean(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined
  const normalized = value.trim().toLowerCase()
  if (normalized === '1' || normalized === 'true') return true
  if (normalized === '0' || normalized === 'false') return false
  return undefined
}

function parseNonNegativeInt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const parsed = Number.parseInt(trimmed, 10)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}

function findWorkbookXmlEntry(zip: JSZip): JSZip.JSZipObject | null {
  const direct = zip.file('xl/workbook.xml')
  if (direct) return direct
  for (const key of Object.keys(zip.files)) {
    if (key.toLowerCase() === 'xl/workbook.xml') return zip.files[key]
  }
  return null
}

function parseDefinedNamesFromWorkbookXml(
  workbookXml: string,
  sheetMeta: readonly ImportedSheetIdentity[],
): XlsxDefinedName[] {
  const containerMatch = /<(?:[A-Za-z_][\w.-]*:)?definedNames\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?definedNames>/i.exec(workbookXml)
  if (!containerMatch) return []

  const body = containerMatch[1] ?? ''
  const entries: XlsxDefinedName[] = []
  const itemRe = /<(?:[A-Za-z_][\w.-]*:)?definedName\b([^>]*)>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?definedName>/gi
  let match: RegExpExecArray | null
  while ((match = itemRe.exec(body)) !== null) {
    const attrs = parseXmlAttributes(match[1] ?? '')
    const name = attrs.name?.trim()
    const formula = decodeXmlEntities(match[2] ?? '').trim()
    if (!name || !formula) continue

    const entry: XlsxDefinedName = { name, formula }
    const localSheetId = parseNonNegativeInt(attrs.localSheetId)
    if (localSheetId !== undefined) {
      entry.localSheetId = localSheetId
      const targetSheet = sheetMeta[localSheetId]
      if (targetSheet) {
        entry.localSheetRefId = targetSheet.id
        entry.localSheetRefName = targetSheet.name
      }
    }

    if (parseXmlBoolean(attrs.hidden) === true) entry.hidden = true
    if (attrs.comment !== undefined) entry.comment = attrs.comment
    if (attrs.customMenu !== undefined) entry.customMenu = attrs.customMenu
    if (attrs.description !== undefined) entry.description = attrs.description
    if (attrs.help !== undefined) entry.help = attrs.help
    if (attrs.statusBar !== undefined) entry.statusBar = attrs.statusBar
    if (attrs.shortcutKey !== undefined) entry.shortcutKey = attrs.shortcutKey
    if (parseXmlBoolean(attrs.vbProcedure) === true) entry.vbProcedure = true
    if (parseXmlBoolean(attrs.xlm) === true) entry.xlm = true
    if (parseXmlBoolean(attrs.function) === true) entry.function = true
    const functionGroupId = parseNonNegativeInt(attrs.functionGroupId)
    if (functionGroupId !== undefined) entry.functionGroupId = functionGroupId
    if (parseXmlBoolean(attrs.publishToServer) === true) entry.publishToServer = true
    if (parseXmlBoolean(attrs.workbookParameter) === true) entry.workbookParameter = true

    entries.push(entry)
  }

  return entries
}

function extractDefinedNamesFromExcelJsModel(styledWorkbook: ExcelJS.Workbook): XlsxDefinedName[] {
  const model = (styledWorkbook.definedNames as unknown as {
    model?: Array<{ name?: unknown; ranges?: unknown }>
  } | undefined)?.model
  if (!Array.isArray(model) || model.length === 0) return []

  const entries: XlsxDefinedName[] = []
  for (const item of model) {
    if (!item || typeof item !== 'object') continue
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    const ranges = Array.isArray(item.ranges)
      ? item.ranges.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      : []
    if (!name || ranges.length === 0) continue
    entries.push({
      name,
      formula: ranges.join(','),
    })
  }
  return entries
}

/**
 * Tap ExcelJS's `workbook.xlsx.parseWorkbook(stream)` on a fresh Workbook
 * instance so we capture the already-decompressed `xl/workbook.xml` without
 * incurring a second `JSZip.loadAsync` pass on plain workbooks.
 */
export function installWorkbookXmlTap(
  styledWorkbook: ExcelJS.Workbook,
): () => string | undefined {
  let capturedXml: string | undefined
  const xlsx = styledWorkbook.xlsx as unknown as {
    parseWorkbook?: (stream: AsyncIterable<unknown>) => Promise<unknown>
  }
  if (typeof xlsx?.parseWorkbook !== 'function') {
    return () => capturedXml
  }
  const originalParseWorkbook = xlsx.parseWorkbook.bind(xlsx)
  const decoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null
  xlsx.parseWorkbook = async (stream: AsyncIterable<unknown>) => {
    const chunks: unknown[] = []
    const textParts: string[] = []
    for await (const chunk of stream) {
      chunks.push(chunk)
      if (typeof chunk === 'string') {
        textParts.push(chunk)
      } else if (chunk instanceof Uint8Array) {
        textParts.push(decoder ? decoder.decode(chunk, { stream: true }) : String(chunk))
      } else if (chunk != null) {
        textParts.push(String(chunk))
      }
    }
    if (decoder) {
      const tail = decoder.decode()
      if (tail) textParts.push(tail)
    }
    capturedXml = textParts.join('')
    async function* replay(): AsyncGenerator<unknown> {
      for (const chunk of chunks) {
        yield chunk
      }
    }
    return originalParseWorkbook(replay())
  }
  return () => capturedXml
}

/**
 * Extract workbook-level `<definedNames>` (both global and sheet-scoped).
 * Prefers the raw `xl/workbook.xml` captured during ExcelJS's single ZIP load
 * pass because ExcelJS 4.4.0 drops `localSheetId`, `hidden`, constants, and
 * non-range formulas, and can mangle complex formulas; falls back to
 * `styledWorkbook.definedNames.model` if raw XML is unavailable.
 */
export function extractXlsxDefinedNames(
  rawWorkbookXml: string | undefined,
  styledWorkbook: ExcelJS.Workbook,
  sheetMeta: readonly ImportedSheetIdentity[],
): XlsxDefinedName[] {
  if (typeof rawWorkbookXml === 'string' && rawWorkbookXml.length > 0) {
    if (!/definedName/i.test(rawWorkbookXml)) {
      return []
    }
    return parseDefinedNamesFromWorkbookXml(rawWorkbookXml, sheetMeta)
  }

  return extractDefinedNamesFromExcelJsModel(styledWorkbook)
}

export function attachWorkbookMetadataToSheets(
  sheets: Sheet[],
  metadata: XlsxWorkbookMetadata | undefined,
): void {
  if (!sheets.length || !metadata?.definedNames?.length) return
  ;(sheets[0] as SheetWithWorkbookMetadata)[WORKBOOK_METADATA_CARRIER_KEY] = metadata
}

export function extractWorkbookMetadataFromSheets(
  sheets: readonly Sheet[],
): XlsxWorkbookMetadata | undefined {
  for (const sheet of sheets) {
    const carrier = (sheet as SheetWithWorkbookMetadata | undefined)?.[WORKBOOK_METADATA_CARRIER_KEY]
    if (carrier && typeof carrier === 'object') {
      return carrier
    }
  }
  return undefined
}

export function resolveWorkbookMetadata(
  sheets: readonly Sheet[],
  explicitMetadata?: XlsxWorkbookMetadata,
  explicitDefinedNames?: XlsxDefinedName[],
): XlsxWorkbookMetadata | undefined {
  const carrier = extractWorkbookMetadataFromSheets(sheets)
  const definedNames = explicitDefinedNames ?? explicitMetadata?.definedNames ?? carrier?.definedNames
  const importedSheetNames = explicitMetadata?.importedSheetNames ?? carrier?.importedSheetNames
  if (!definedNames?.length) return undefined
  return {
    definedNames,
    ...(importedSheetNames ? { importedSheetNames } : {}),
  }
}

function formatExcelSheetPrefix(sheetName: string): string {
  // Quote sheet names containing spaces, punctuation, leading digits, or A1/R1C1-like tokens.
  const needsQuotes = !/^[A-Za-z_\u00A0-\uFFFF][A-Za-z0-9_.\u00A0-\uFFFF]*$/.test(sheetName)
    || /^[A-Za-z]{1,3}\d+$/.test(sheetName)
    || /^[Rr]\d*[Cc]\d*$/.test(sheetName)
  if (!needsQuotes) return sheetName
  return `'${sheetName.replace(/'/g, "''")}'`
}

function isFormulaBoundaryChar(ch: string | undefined): boolean {
  if (!ch) return true
  return !/[A-Za-z0-9_.$'\u00A0-\uFFFF]/.test(ch)
}

/**
 * Rewrite worksheet name prefixes (`OldName!` or `'Old Name'!`) in a defined
 * name formula when sheets were renamed before export, skipping string literals.
 */
function rewriteSheetNamesInFormula(
  formula: string,
  renamedSheets: ReadonlyMap<string, string>,
): string {
  if (renamedSheets.size === 0 || !formula.includes('!')) return formula

  const renamedByLower = new Map<string, string>()
  for (const [oldName, newName] of renamedSheets.entries()) {
    renamedByLower.set(oldName.toLowerCase(), newName)
  }

  let out = ''
  let i = 0
  const len = formula.length

  while (i < len) {
    const ch = formula[i]

    // Skip double-quoted Excel string literals ("...""...").
    if (ch === '"') {
      const start = i
      i += 1
      while (i < len) {
        if (formula[i] === '"') {
          if (formula[i + 1] === '"') {
            i += 2
            continue
          }
          i += 1
          break
        }
        i += 1
      }
      out += formula.slice(start, i)
      continue
    }

    // Handle single-quoted sheet names: 'Old ''Name'''!
    if (ch === '\'') {
      const start = i
      let j = i + 1
      let unescaped = ''
      let closed = false
      while (j < len) {
        if (formula[j] === '\'') {
          if (formula[j + 1] === '\'') {
            unescaped += '\''
            j += 2
            continue
          }
          closed = true
          j += 1
          break
        }
        unescaped += formula[j]
        j += 1
      }
      if (closed && formula[j] === '!') {
        const replacement = renamedByLower.get(unescaped.toLowerCase())
        if (replacement !== undefined) {
          out += `${formatExcelSheetPrefix(replacement)}!`
          i = j + 1
          continue
        }
      }
      out += formula.slice(start, j)
      i = j
      continue
    }

    // Handle unquoted sheet names at token boundaries: OldName!
    if (isFormulaBoundaryChar(i > 0 ? formula[i - 1] : undefined)) {
      let matched = false
      for (const [oldName, newName] of renamedSheets.entries()) {
        const end = i + oldName.length
        if (
          end < len
          && formula[end] === '!'
          && formula.slice(i, end).toLowerCase() === oldName.toLowerCase()
        ) {
          out += `${formatExcelSheetPrefix(newName)}!`
          i = end + 1
          matched = true
          break
        }
      }
      if (matched) continue
    }

    out += ch
    i += 1
  }

  return out
}

function serializeDefinedNameXml(entry: XlsxDefinedName): string {
  const attrs: string[] = [`name="${escapeXmlAttr(entry.name)}"`]
  if (entry.localSheetId !== undefined) attrs.push(`localSheetId="${entry.localSheetId}"`)
  if (entry.hidden) attrs.push('hidden="1"')
  if (entry.comment !== undefined) attrs.push(`comment="${escapeXmlAttr(entry.comment)}"`)
  if (entry.customMenu !== undefined) attrs.push(`customMenu="${escapeXmlAttr(entry.customMenu)}"`)
  if (entry.description !== undefined) attrs.push(`description="${escapeXmlAttr(entry.description)}"`)
  if (entry.help !== undefined) attrs.push(`help="${escapeXmlAttr(entry.help)}"`)
  if (entry.statusBar !== undefined) attrs.push(`statusBar="${escapeXmlAttr(entry.statusBar)}"`)
  if (entry.shortcutKey !== undefined) attrs.push(`shortcutKey="${escapeXmlAttr(entry.shortcutKey)}"`)
  if (entry.vbProcedure) attrs.push('vbProcedure="1"')
  if (entry.xlm) attrs.push('xlm="1"')
  if (entry.function) attrs.push('function="1"')
  if (entry.functionGroupId !== undefined) attrs.push(`functionGroupId="${entry.functionGroupId}"`)
  if (entry.publishToServer) attrs.push('publishToServer="1"')
  if (entry.workbookParameter) attrs.push('workbookParameter="1"')

  return `<definedName ${attrs.join(' ')}>${escapeXmlText(entry.formula)}</definedName>`
}

function resolveDefinedNamesForExport(
  orderedSheets: readonly Sheet[],
  exportedSheetNames: readonly string[],
  metadata: XlsxWorkbookMetadata | undefined,
): XlsxDefinedName[] {
  const source = metadata?.definedNames
  if (!source?.length) return []

  const idToNewIndex = new Map<string, number>()
  const nameToNewIndex = new Map<string, number>()
  const renamedSheets = new Map<string, string>()

  for (let index = 0; index < orderedSheets.length; index += 1) {
    const sheet = orderedSheets[index]
    const exportedName = exportedSheetNames[index] ?? sheet.name
    if (sheet.id) {
      idToNewIndex.set(sheet.id, index)
      const originalName = metadata?.importedSheetNames?.[sheet.id]
      if (originalName && exportedName && originalName !== exportedName) {
        renamedSheets.set(originalName, exportedName)
      }
    }
    if (exportedName) {
      nameToNewIndex.set(exportedName.toLowerCase(), index)
    }
    if (sheet.name) {
      nameToNewIndex.set(sheet.name.toLowerCase(), index)
    }
  }

  const resolved: XlsxDefinedName[] = []
  const seenKeys = new Set<string>()

  for (const raw of source) {
    const name = typeof raw?.name === 'string' ? raw.name.trim() : ''
    const rawFormula = typeof raw?.formula === 'string' ? raw.formula.trim() : ''
    if (!name || !rawFormula) continue

    let remappedLocalSheetId: number | undefined
    if (raw.localSheetId !== undefined) {
      if (raw.localSheetRefId) {
        const byId = idToNewIndex.get(raw.localSheetRefId)
        if (byId !== undefined) {
          remappedLocalSheetId = byId
        } else if (raw.localSheetRefName) {
          const byName = nameToNewIndex.get(raw.localSheetRefName.toLowerCase())
          if (byName !== undefined) {
            remappedLocalSheetId = byName
          } else {
            // Scoped worksheet was deleted; drop rather than writing an invalid index.
            continue
          }
        } else {
          continue
        }
      } else if (
        Number.isInteger(raw.localSheetId)
        && raw.localSheetId >= 0
        && raw.localSheetId < orderedSheets.length
      ) {
        remappedLocalSheetId = raw.localSheetId
      } else {
        continue
      }
    }

    const dedupeKey = `${name.toLowerCase()}::${remappedLocalSheetId ?? -1}`
    if (seenKeys.has(dedupeKey)) continue
    seenKeys.add(dedupeKey)

    const formula = rewriteSheetNamesInFormula(rawFormula, renamedSheets)
    resolved.push({
      ...raw,
      name,
      formula,
      localSheetId: remappedLocalSheetId,
    })
  }

  return resolved
}

function injectDefinedNamesIntoWorkbookXml(
  workbookXml: string,
  definedNamesXml: string,
): string {
  const existingPairRe = /<(?:[A-Za-z_][\w.-]*:)?definedNames\b[^>]*>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?definedNames>/i
  if (existingPairRe.test(workbookXml)) {
    return workbookXml.replace(existingPairRe, () => definedNamesXml)
  }
  const existingSelfClosingRe = /<(?:[A-Za-z_][\w.-]*:)?definedNames\b[^>]*\/>/i
  if (existingSelfClosingRe.test(workbookXml)) {
    return workbookXml.replace(existingSelfClosingRe, () => definedNamesXml)
  }

  // Per ECMA-376 CT_Workbook element order:
  // sheets -> functionGroups -> externalReferences -> definedNames -> calcPr ...
  const afterAnchors = [
    /<\/(?:[A-Za-z_][\w.-]*:)?externalReferences>/i,
    /<\/(?:[A-Za-z_][\w.-]*:)?functionGroups>/i,
    /<\/(?:[A-Za-z_][\w.-]*:)?sheets>/i,
  ]
  for (const anchor of afterAnchors) {
    const match = anchor.exec(workbookXml)
    if (match) {
      const insertAt = match.index + match[0].length
      return workbookXml.slice(0, insertAt) + definedNamesXml + workbookXml.slice(insertAt)
    }
  }

  const beforeAnchors = [
    /<(?:[A-Za-z_][\w.-]*:)?calcPr\b/i,
    /<\/(?:[A-Za-z_][\w.-]*:)?workbook>/i,
  ]
  for (const anchor of beforeAnchors) {
    const match = anchor.exec(workbookXml)
    if (match) {
      return workbookXml.slice(0, match.index) + definedNamesXml + workbookXml.slice(match.index)
    }
  }

  return workbookXml
}

/**
 * Patch `<definedNames>` into `xl/workbook.xml` after ExcelJS serialization so
 * global and sheet-scoped defined names (including formulas, constants, hidden
 * flags, and remapped `localSheetId` indices) survive round-trip cleanly.
 */
export async function patchDefinedNamesInXlsxBuffer(
  buffer: ArrayBuffer,
  orderedSheets: readonly Sheet[],
  exportedSheetNames: readonly string[],
  metadata: XlsxWorkbookMetadata | undefined,
): Promise<ArrayBuffer> {
  const resolved = resolveDefinedNamesForExport(orderedSheets, exportedSheetNames, metadata)
  if (resolved.length === 0) return buffer

  const zip = await JSZip.loadAsync(buffer)
  const entry = findWorkbookXmlEntry(zip)
  if (!entry) return buffer

  const workbookXml = await entry.async('string')
  const definedNamesXml = `<definedNames>${resolved.map(serializeDefinedNameXml).join('')}</definedNames>`
  const patchedXml = injectDefinedNamesIntoWorkbookXml(workbookXml, definedNamesXml)
  if (patchedXml === workbookXml) return buffer

  zip.file(entry.name, patchedXml)
  const out = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
  return asArrayBuffer(out)
}
