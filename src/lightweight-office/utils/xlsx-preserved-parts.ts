import type JSZip from 'jszip'
import type { Sheet } from '@fortune-sheet/core'
import {
  extractWorkbookWorksheetPaths,
  isWorkbookWorksheetRelationship,
  resolveOpcPath,
} from './xlsx-coordinates'
import {
  createEmptyUnmodeledPartCounts,
  isUnmodeledDrawingPart,
  sumUnmodeledPartCounts,
  type UnmodeledXlsxPartCategory,
  type XlsxUnmodeledPartCounts,
  type XlsxUnmodeledPartsDetectionResult,
} from './xlsx-charts'
import type { ImportedSheetIdentity, XlsxWorkbookMetadata } from './xlsx-defined-names'
import { parseXmlAttributes } from './xlsx-xml'

export const DEFAULT_MAX_PRESERVED_PARTS_BYTES = 16 * 1024 * 1024 // 16 MiB

export interface PreservedZipPart {
  path: string
  content: string | Uint8Array
  isBinary: boolean
  byteLength: number
}

export interface PreservedRelationship {
  id: string
  type: string
  target: string
  targetMode?: string
}

export interface PreservedSheetParts {
  sheetId: string
  originalSheetName: string
  originalSheetPath: string
  relationships: PreservedRelationship[]
  tablePartsXml?: string
  drawingTagsXml?: string[]
  cellMetadataAttrs?: Record<string, string>
  categories: UnmodeledXlsxPartCategory[]
  categoryCounts: XlsxUnmodeledPartCounts
}

export interface PreservedChartsheetEntry {
  name: string
  sheetId: number
  state?: string
  relId: string
  partPath: string
  relType: string
  relTarget: string
  originalOrdinal: number
}

export interface XlsxPreservedPartsSnapshot {
  counts: XlsxUnmodeledPartCounts
  preservationTruncated: boolean
  truncationReason?: 'budget-exceeded' | 'capture-error'
  totalBytes: number
  parts: Record<string, PreservedZipPart>
  contentTypeOverrides: Array<{ partName: string; contentType: string }>
  contentTypeDefaults: Array<{ extension: string; contentType: string }>
  workbookRelationships: PreservedRelationship[]
  pivotCachesXml?: string
  chartsheets: PreservedChartsheetEntry[]
  sheets: PreservedSheetParts[]
}

export type PreservedPartsDegradedReason =
  | 'budget-exceeded'
  | 'capture-error'
  | 'deleted-host-sheet'
  | 'untracked-parts'
  | 'drawing-merge-failed'

export interface PreservedPartsExportAssessment {
  hasUnmodeledParts: boolean
  canPreserveLosslessly: boolean
  degradedReasons: PreservedPartsDegradedReason[]
  atRiskCounts: XlsxUnmodeledPartCounts
  deletedHostSheetNames: string[]
}

export interface CapturePreservedPartsOptions {
  maxBytes?: number
}

export interface ApplyPreservedPartsOptions {
  allowDegradedPreservation?: boolean
}

export interface ApplyPreservedPartsResult {
  modified: boolean
  assessment: PreservedPartsExportAssessment
}

const XML_RELATIONSHIPS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const OFFICE_DOC_REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

const BINARY_EXT_PATTERN = /\.(?:png|jpe?g|gif|bmp|webp|ico|tiff?|emf|wmf|bin|vml|ole|mp[34]|wav)$/i
const TEXT_EXT_PATTERN = /\.(?:xml|rels)$/i

const CORE_MODELED_PATHS = new Set([
  '[content_types].xml',
  '_rels/.rels',
  'xl/workbook.xml',
  'xl/_rels/workbook.xml.rels',
  'xl/styles.xml',
  'xl/sharedstrings.xml',
  'xl/calcchain.xml',
  'xl/theme/theme1.xml',
])

const WORKSHEET_POST_DRAWING_ANCHOR = /<(?:[A-Za-z_][\w.-]*:)?(?:legacyDrawing|legacyDrawingHF|drawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b|<\/(?:[A-Za-z_][\w.-]*:)?worksheet>/i
const WORKSHEET_POST_TABLEPARTS_ANCHOR = /<(?:[A-Za-z_][\w.-]*:)?extLst\b|<\/(?:[A-Za-z_][\w.-]*:)?worksheet>/i
const WORKBOOK_POST_PIVOTCACHES_ANCHOR = /<(?:[A-Za-z_][\w.-]*:)?(?:smartTagPr|smartTagTypes|webPublishing|fileRecoveryPr|webPublishObjects|extLst)\b|<\/(?:[A-Za-z_][\w.-]*:)?workbook>/i

const DRAWING_ANCHOR_UNMODELED_PATTERN = /<(?:[A-Za-z_][\w.-]*:)?(?:graphicFrame|sp|cxnSp|grpSp|contentPart|chart)\b/i
const DRAWING_ANCHOR_PIC_PATTERN = /<(?:[A-Za-z_][\w.-]*:)?pic\b/i
const DRAWING_REL_ID_ATTR_PATTERN = /\b(r:(?:id|embed|link|dm|lo|qs|cs)\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi

const UTF8_ENCODER = new TextEncoder()

function normalizePath(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\/+/, '')
}

function getRelsPathForPart(partPath: string): string {
  const normalized = normalizePath(partPath)
  const slashIndex = normalized.lastIndexOf('/')
  if (slashIndex < 0) {
    return `_rels/${normalized}.rels`
  }
  const dir = normalized.slice(0, slashIndex)
  const fileName = normalized.slice(slashIndex + 1)
  return `${dir}/_rels/${fileName}.rels`
}

function getFileExtension(partPath: string): string {
  const slashIndex = partPath.lastIndexOf('/')
  const fileName = slashIndex >= 0 ? partPath.slice(slashIndex + 1) : partPath
  const dotIndex = fileName.lastIndexOf('.')
  if (dotIndex < 0) {
    return ''
  }
  return fileName.slice(dotIndex + 1).toLowerCase()
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function findZipEntry(zip: JSZip, targetPath: string): JSZip.JSZipObject | null {
  const normalized = normalizePath(targetPath)
  const direct = zip.file(normalized)
  if (direct && !direct.dir) {
    return direct
  }
  const lower = normalized.toLowerCase()
  for (const [name, entry] of Object.entries(zip.files)) {
    if (!entry.dir && normalizePath(name).toLowerCase() === lower) {
      return entry
    }
  }
  return null
}

function parseRelationshipsXml(relsXml: string): PreservedRelationship[] {
  const result: PreservedRelationship[] = []
  const relPattern = /<(?:[A-Za-z_][\w.-]*:)?Relationship\b([^>]*?)\/?>/gi
  let match: RegExpExecArray | null
  while ((match = relPattern.exec(relsXml)) !== null) {
    const attrs = parseXmlAttributes(match[1] ?? '')
    const id = attrs.Id?.trim()
    const type = attrs.Type?.trim()
    const target = attrs.Target?.trim()
    if (!id || !type || !target) {
      continue
    }
    const targetMode = attrs.TargetMode?.trim()
    result.push({
      id,
      type,
      target,
      ...(targetMode ? { targetMode } : {}),
    })
  }
  return result
}

function isChartsheetRelationship(rel: PreservedRelationship, resolvedTarget: string): boolean {
  if (/\/chartsheet$/i.test(rel.type)) {
    return true
  }
  return /^xl\/chartsheets\//i.test(resolvedTarget)
}

function isWorksheetDrawingRelationship(rel: PreservedRelationship, resolvedTarget: string): boolean {
  const lower = resolvedTarget.toLowerCase()
  return /^xl\/drawings\/[^/]+\.xml$/i.test(lower)
    || (/\/drawing$/i.test(rel.type) && !lower.endsWith('.vml'))
}

function findPreservedPart(
  parts: Record<string, PreservedZipPart>,
  targetPath: string,
): PreservedZipPart | undefined {
  const normalized = normalizePath(targetPath)
  const direct = parts[normalized]
  if (direct) {
    return direct
  }
  const lower = normalized.toLowerCase()
  for (const part of Object.values(parts)) {
    if (normalizePath(part.path).toLowerCase() === lower) {
      return part
    }
  }
  return undefined
}

function isWorkbookUnmodeledRelationship(rel: PreservedRelationship, resolvedTarget: string): boolean {
  if (rel.targetMode?.toLowerCase() === 'external') {
    return false
  }
  const lower = resolvedTarget.toLowerCase()
  if (lower === 'xl/metadata.xml') {
    return true
  }
  if (lower.startsWith('xl/pivotcache/') || lower.startsWith('xl/pivottables/')) {
    return true
  }
  if (isChartsheetRelationship(rel, resolvedTarget)) {
    return true
  }
  return /\/(?:sheetMetadata|pivotCacheDefinition|pivotTable|chartsheet)$/i.test(rel.type)
}

function isCoreModeledPath(partPath: string): boolean {
  const lower = normalizePath(partPath).toLowerCase()
  if (CORE_MODELED_PATHS.has(lower)) {
    return true
  }
  if (/^xl\/worksheets\/(?:_rels\/)?sheet\d+\.xml(?:\.rels)?$/i.test(lower)) {
    return true
  }
  if (/^xl\/comments\d*\.xml$/i.test(lower)) {
    return true
  }
  if (/^xl\/drawings\/vmlDrawing[^/]*\.vml$/i.test(lower)) {
    return true
  }
  return false
}

function isBinaryPartPath(partPath: string): boolean {
  if (TEXT_EXT_PATTERN.test(partPath)) {
    return false
  }
  if (BINARY_EXT_PATTERN.test(partPath)) {
    return true
  }
  return false
}

function parsePositiveInt(value: string | undefined): number | undefined {
  if (!value) {
    return undefined
  }
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) {
    return undefined
  }
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return undefined
  }
  return parsed
}

function extractTagBlock(xml: string, localName: string): string | undefined {
  const pairRe = new RegExp(
    `<(?:[A-Za-z_][\\w.-]*:)?${localName}\\b[^>]*>[\\s\\S]*?<\\/(?:[A-Za-z_][\\w.-]*:)?${localName}>`,
    'i',
  )
  const pairMatch = pairRe.exec(xml)
  if (pairMatch) {
    return pairMatch[0]
  }
  const selfClosingRe = new RegExp(
    `<(?:[A-Za-z_][\\w.-]*:)?${localName}\\b[^>]*\\/>`,
    'i',
  )
  const selfClosingMatch = selfClosingRe.exec(xml)
  if (selfClosingMatch) {
    return selfClosingMatch[0]
  }
  return undefined
}

function extractDrawingTagsForRelIds(worksheetXml: string, relIds: ReadonlySet<string>): string[] {
  if (relIds.size === 0) {
    return []
  }
  const tags: string[] = []
  const drawingRe = /<(?:[A-Za-z_][\w.-]*:)?drawing\b([^>]*?)\/>/gi
  let match: RegExpExecArray | null
  while ((match = drawingRe.exec(worksheetXml)) !== null) {
    const attrs = parseXmlAttributes(match[1] ?? '')
    const relId = attrs['r:id'] ?? attrs.id
    if (relId && relIds.has(relId)) {
      tags.push(match[0])
    }
  }
  return tags
}

function extractCellMetadataAttrs(worksheetXml: string): Record<string, string> | undefined {
  if (!/\bcm\s*=/.test(worksheetXml)) {
    return undefined
  }
  const result: Record<string, string> = {}
  const cellOpenRe = /<(?:[A-Za-z_][\w.-]*:)?c\b([^>]*?)\/?>/gi
  let match: RegExpExecArray | null
  let found = false
  while ((match = cellOpenRe.exec(worksheetXml)) !== null) {
    const attrText = match[1] ?? ''
    if (!/\bcm\s*=/.test(attrText)) {
      continue
    }
    const attrs = parseXmlAttributes(attrText)
    const ref = attrs.r?.trim().toUpperCase()
    const cm = attrs.cm?.trim()
    if (ref && cm) {
      result[ref] = cm
      found = true
    }
  }
  return found ? result : undefined
}

function parseContentTypes(contentTypesXml: string): {
  overrides: Map<string, string>
  defaults: Map<string, string>
} {
  const overrides = new Map<string, string>()
  const defaults = new Map<string, string>()
  const overrideRe = /<(?:[A-Za-z_][\w.-]*:)?Override\b([^>]*?)\/?>/gi
  let match: RegExpExecArray | null
  while ((match = overrideRe.exec(contentTypesXml)) !== null) {
    const attrs = parseXmlAttributes(match[1] ?? '')
    const partName = attrs.PartName?.trim()
    const contentType = attrs.ContentType?.trim()
    if (partName && contentType) {
      overrides.set(normalizePath(partName).toLowerCase(), contentType)
    }
  }
  const defaultRe = /<(?:[A-Za-z_][\w.-]*:)?Default\b([^>]*?)\/?>/gi
  while ((match = defaultRe.exec(contentTypesXml)) !== null) {
    const attrs = parseXmlAttributes(match[1] ?? '')
    const ext = attrs.Extension?.trim().toLowerCase()
    const contentType = attrs.ContentType?.trim()
    if (ext && contentType) {
      defaults.set(ext, contentType)
    }
  }
  return { overrides, defaults }
}

function buildTruncatedSnapshot(
  counts: XlsxUnmodeledPartCounts,
  reason: 'budget-exceeded' | 'capture-error',
): XlsxPreservedPartsSnapshot {
  return {
    counts: { ...counts },
    preservationTruncated: true,
    truncationReason: reason,
    totalBytes: 0,
    parts: {},
    contentTypeOverrides: [],
    contentTypeDefaults: [],
    workbookRelationships: [],
    chartsheets: [],
    sheets: [],
  }
}

/**
 * Capture all unmodeled OOXML parts, their transitive `.rels` dependencies,
 * workbook/worksheet anchors, and `[Content_Types].xml` declarations from an
 * already-validated JSZip instance within a strict byte budget.
 */
export async function capturePreservedXlsxParts(
  zip: JSZip,
  sheetIdentities: readonly ImportedSheetIdentity[],
  detection: XlsxUnmodeledPartsDetectionResult,
  options?: CapturePreservedPartsOptions,
): Promise<XlsxPreservedPartsSnapshot | undefined> {
  if (!detection.hasUnmodeledParts) {
    return undefined
  }
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_PRESERVED_PARTS_BYTES
  try {
    const workbookXmlEntry = findZipEntry(zip, 'xl/workbook.xml')
    const workbookRelsEntry = findZipEntry(zip, 'xl/_rels/workbook.xml.rels')
    const contentTypesEntry = findZipEntry(zip, '[Content_Types].xml')

    const workbookXml = workbookXmlEntry ? await workbookXmlEntry.async('string') : ''
    const workbookRelsXml = workbookRelsEntry ? await workbookRelsEntry.async('string') : ''
    const contentTypesXml = contentTypesEntry ? await contentTypesEntry.async('string') : ''

    const workbookRels = workbookRelsXml ? parseRelationshipsXml(workbookRelsXml) : []
    const workbookRelById = new Map<string, PreservedRelationship>()
    for (const rel of workbookRels) {
      workbookRelById.set(rel.id, rel)
    }

    const workbookRelationships: PreservedRelationship[] = []
    const seedPartPaths = new Set<string>()
    for (const rel of workbookRels) {
      if (rel.targetMode?.toLowerCase() === 'external') {
        continue
      }
      const resolved = resolveOpcPath('xl/workbook.xml', rel.target)
      if (isWorkbookUnmodeledRelationship(rel, resolved)) {
        workbookRelationships.push(rel)
        seedPartPaths.add(resolved)
      }
    }

    const chartsheets: PreservedChartsheetEntry[] = []
    const worksheetPathsInOrder: string[] = []
    const sheetTagRe = /<(?:[A-Za-z_][\w.-]*:)?sheet\b([^>]*?)\/?>/gi
    let sheetMatch: RegExpExecArray | null
    let sheetOrdinal = 0
    while ((sheetMatch = sheetTagRe.exec(workbookXml)) !== null) {
      const attrs = parseXmlAttributes(sheetMatch[1] ?? '')
      const relId = attrs['r:id'] ?? attrs.id
      if (relId) {
        const rel = workbookRelById.get(relId)
        if (rel && rel.targetMode?.toLowerCase() !== 'external') {
          const resolved = resolveOpcPath('xl/workbook.xml', rel.target)
          if (isChartsheetRelationship(rel, resolved)) {
            const parsedSheetId = parsePositiveInt(attrs.sheetId) ?? (sheetOrdinal + 1)
            chartsheets.push({
              name: attrs.name ?? `Chart${chartsheets.length + 1}`,
              sheetId: parsedSheetId,
              ...(attrs.state ? { state: attrs.state } : {}),
              relId,
              partPath: resolved,
              relType: rel.type,
              relTarget: rel.target,
              originalOrdinal: sheetOrdinal,
            })
            seedPartPaths.add(resolved)
          } else if (isWorkbookWorksheetRelationship(rel.type, resolved)) {
            worksheetPathsInOrder.push(resolved)
          }
        }
      }
      sheetOrdinal += 1
    }

    const pivotCachesXml = workbookXml ? extractTagBlock(workbookXml, 'pivotCaches') : undefined
    const preservedSheets: PreservedSheetParts[] = []

    for (let order = 0; order < sheetIdentities.length; order += 1) {
      const identity = sheetIdentities[order]
      const wsPath = worksheetPathsInOrder[order] ?? `xl/worksheets/sheet${order + 1}.xml`
      const wsEntry = findZipEntry(zip, wsPath)
      const wsXml = wsEntry ? await wsEntry.async('string') : ''
      const wsRelsEntry = findZipEntry(zip, getRelsPathForPart(wsPath))
      const wsRelsXml = wsRelsEntry ? await wsRelsEntry.async('string') : ''
      const wsRels = wsRelsXml ? parseRelationshipsXml(wsRelsXml) : []

      const capturedSheetRels: PreservedRelationship[] = []
      const unmodeledDrawingRelIds = new Set<string>()
      const sheetCategorySet = new Set<UnmodeledXlsxPartCategory>()
      const sheetCategoryCounts = createEmptyUnmodeledPartCounts()

      for (const rel of wsRels) {
        if (rel.targetMode?.toLowerCase() === 'external') {
          continue
        }
        const resolved = resolveOpcPath(wsPath, rel.target)
        const lower = resolved.toLowerCase()
        if (lower.startsWith('xl/tables/') || /\/table$/i.test(rel.type)) {
          capturedSheetRels.push(rel)
          seedPartPaths.add(resolved)
          sheetCategorySet.add('tables')
          sheetCategoryCounts.tables += 1
        } else if (lower.startsWith('xl/pivottables/') || /\/pivotTable$/i.test(rel.type)) {
          capturedSheetRels.push(rel)
          seedPartPaths.add(resolved)
          sheetCategorySet.add('pivotTables')
          sheetCategoryCounts.pivotTables += 1
        } else if (isWorksheetDrawingRelationship(rel, resolved)) {
          const isUnmodeled = await isUnmodeledDrawingPart(zip, resolved)
          if (isUnmodeled) {
            capturedSheetRels.push(rel)
            unmodeledDrawingRelIds.add(rel.id)
            seedPartPaths.add(resolved)
            sheetCategorySet.add('drawings')
            sheetCategoryCounts.drawings += 1
            // Check if this drawing references embedded charts so deleting this sheet reports chart loss too.
            const drawingRelsEntry = findZipEntry(zip, getRelsPathForPart(resolved))
            if (drawingRelsEntry) {
              const drawingRelsXml = await drawingRelsEntry.async('string')
              const drawingRels = parseRelationshipsXml(drawingRelsXml)
              for (const dRel of drawingRels) {
                if (dRel.targetMode?.toLowerCase() === 'external') {
                  continue
                }
                const chartTarget = resolveOpcPath(resolved, dRel.target)
                if (/^xl\/charts\/(?!style\d*\.xml$|colors\d*\.xml$)[^/]+\.xml$/i.test(chartTarget)) {
                  sheetCategorySet.add('embeddedCharts')
                  sheetCategoryCounts.embeddedCharts += 1
                }
              }
            }
          }
        }
      }

      const tablePartsXml = capturedSheetRels.some((rel) => /\/table$/i.test(rel.type) || rel.target.toLowerCase().includes('tables/'))
        ? extractTagBlock(wsXml, 'tableParts')
        : undefined
      const drawingTagsXml = extractDrawingTagsForRelIds(wsXml, unmodeledDrawingRelIds)
      const cellMetadataAttrs = detection.counts.dynamicArrayMetadata > 0
        ? extractCellMetadataAttrs(wsXml)
        : undefined
      if (cellMetadataAttrs) {
        sheetCategorySet.add('dynamicArrayMetadata')
        sheetCategoryCounts.dynamicArrayMetadata = 1
      }

      if (
        capturedSheetRels.length > 0
        || tablePartsXml
        || drawingTagsXml.length > 0
        || cellMetadataAttrs
      ) {
        preservedSheets.push({
          sheetId: identity.id,
          originalSheetName: identity.name,
          originalSheetPath: wsPath,
          relationships: capturedSheetRels,
          ...(tablePartsXml ? { tablePartsXml } : {}),
          ...(drawingTagsXml.length > 0 ? { drawingTagsXml } : {}),
          ...(cellMetadataAttrs ? { cellMetadataAttrs } : {}),
          categories: [...sheetCategorySet],
          categoryCounts: sheetCategoryCounts,
        })
      }
    }

    // Seed any unmodeled ZIP entries not reached via relationships (e.g., synthetic fixtures or companion style/color files).
    for (const [entryName, entry] of Object.entries(zip.files)) {
      if (entry.dir) {
        continue
      }
      const normalized = normalizePath(entryName)
      const lower = normalized.toLowerCase()
      if (
        lower === 'xl/metadata.xml'
        || lower.startsWith('xl/pivottables/')
        || lower.startsWith('xl/pivotcache/')
        || lower.startsWith('xl/tables/')
        || lower.startsWith('xl/charts/')
        || lower.startsWith('xl/chartsheets/')
      ) {
        seedPartPaths.add(normalized)
      }
    }

    // BFS transitive dependency closure with strict byte budget enforcement.
    const parts: Record<string, PreservedZipPart> = {}
    const visited = new Set<string>()
    const queue: string[] = [...seedPartPaths]
    let totalBytes = 0

    while (queue.length > 0) {
      const rawPath = queue.shift()
      if (!rawPath) {
        continue
      }
      const normalized = normalizePath(rawPath)
      const lower = normalized.toLowerCase()
      if (visited.has(lower) || isCoreModeledPath(normalized)) {
        continue
      }
      visited.add(lower)

      const entry = findZipEntry(zip, normalized)
      if (!entry) {
        continue
      }

      const isBinary = isBinaryPartPath(normalized)
      let content: string | Uint8Array
      let byteLength: number
      if (isBinary) {
        const bytes = await entry.async('uint8array')
        content = bytes
        byteLength = bytes.byteLength
      } else {
        const text = await entry.async('string')
        content = text
        byteLength = UTF8_ENCODER.encode(text).byteLength
      }

      if (totalBytes + byteLength > maxBytes) {
        return buildTruncatedSnapshot(detection.counts, 'budget-exceeded')
      }
      totalBytes += byteLength
      parts[normalized] = {
        path: normalized,
        content,
        isBinary,
        byteLength,
      }

      if (lower.endsWith('.rels')) {
        // Parse relationships inside this .rels file to pull in transitive targets.
        const ownerPath = normalized.replace(/\/_rels\/([^/]+)\.rels$/i, '/$1')
        const rels = parseRelationshipsXml(typeof content === 'string' ? content : '')
        for (const rel of rels) {
          if (rel.targetMode?.toLowerCase() === 'external') {
            continue
          }
          const resolvedTarget = resolveOpcPath(ownerPath, rel.target)
          if (!isCoreModeledPath(resolvedTarget) && !visited.has(resolvedTarget.toLowerCase())) {
            queue.push(resolvedTarget)
          }
        }
      } else {
        const relsPath = getRelsPathForPart(normalized)
        if (!visited.has(relsPath.toLowerCase()) && findZipEntry(zip, relsPath)) {
          queue.push(relsPath)
        }
      }
    }

    // Collect matching Content_Types declarations for all captured parts.
    const { overrides, defaults } = contentTypesXml
      ? parseContentTypes(contentTypesXml)
      : { overrides: new Map<string, string>(), defaults: new Map<string, string>() }
    const contentTypeOverrides: Array<{ partName: string; contentType: string }> = []
    const neededExtensions = new Set<string>()
    for (const partPath of Object.keys(parts)) {
      const lowerPath = partPath.toLowerCase()
      const overrideType = overrides.get(lowerPath)
      if (overrideType) {
        contentTypeOverrides.push({
          partName: `/${partPath}`,
          contentType: overrideType,
        })
      }
      const ext = getFileExtension(partPath)
      if (ext) {
        neededExtensions.add(ext)
      }
    }
    const contentTypeDefaults: Array<{ extension: string; contentType: string }> = []
    for (const ext of neededExtensions) {
      const defaultType = defaults.get(ext)
      if (defaultType) {
        contentTypeDefaults.push({ extension: ext, contentType: defaultType })
      }
    }

    return {
      counts: { ...detection.counts },
      preservationTruncated: false,
      totalBytes,
      parts,
      contentTypeOverrides,
      contentTypeDefaults,
      workbookRelationships,
      ...(pivotCachesXml ? { pivotCachesXml } : {}),
      chartsheets,
      sheets: preservedSheets,
    }
  } catch (err) {
    console.warn('[xlsx-preserved-parts] Failed to capture unmodeled OOXML parts:', err)
    return buildTruncatedSnapshot(detection.counts, 'capture-error')
  }
}

function buildSurvivingSheetMatcher(
  sheets: readonly Sheet[],
  importedSheetNames?: Record<string, string>,
): {
  survivingIds: Set<string>
  survivingLowerNames: Set<string>
  idByLowerOriginalName: Map<string, string>
} {
  const survivingIds = new Set<string>()
  const survivingLowerNames = new Set<string>()
  const idByLowerOriginalName = new Map<string, string>()
  for (const sheet of sheets) {
    if (sheet.id) {
      survivingIds.add(sheet.id)
      const originalName = importedSheetNames?.[sheet.id]
      if (originalName) {
        idByLowerOriginalName.set(originalName.toLowerCase(), sheet.id)
      }
    }
    if (sheet.name) {
      survivingLowerNames.add(sheet.name.toLowerCase())
    }
  }
  return { survivingIds, survivingLowerNames, idByLowerOriginalName }
}

function isPreservedSheetSurviving(
  preservedSheet: PreservedSheetParts,
  matcher: ReturnType<typeof buildSurvivingSheetMatcher>,
): boolean {
  if (preservedSheet.sheetId && matcher.survivingIds.has(preservedSheet.sheetId)) {
    return true
  }
  if (!preservedSheet.sheetId && matcher.survivingLowerNames.has(preservedSheet.originalSheetName.toLowerCase())) {
    return true
  }
  return false
}

/**
 * Synchronously assess whether all unmodeled OOXML parts can be preserved
 * losslessly for the current sheet list. Used by both pre-save UI guards and
 * the export ZIP backfiller.
 */
export function evaluatePreservedPartsForExport(
  sheets: readonly Sheet[],
  workbookMetadata: XlsxWorkbookMetadata | undefined,
  fallbackDetection?: XlsxUnmodeledPartsDetectionResult,
): PreservedPartsExportAssessment {
  const snapshot = workbookMetadata?.preservedParts
  if (!snapshot) {
    if (fallbackDetection?.hasUnmodeledParts) {
      return {
        hasUnmodeledParts: true,
        canPreserveLosslessly: false,
        degradedReasons: ['untracked-parts'],
        atRiskCounts: { ...fallbackDetection.counts },
        deletedHostSheetNames: [],
      }
    }
    return {
      hasUnmodeledParts: false,
      canPreserveLosslessly: true,
      degradedReasons: [],
      atRiskCounts: createEmptyUnmodeledPartCounts(),
      deletedHostSheetNames: [],
    }
  }

  if (snapshot.preservationTruncated) {
    return {
      hasUnmodeledParts: true,
      canPreserveLosslessly: false,
      degradedReasons: [snapshot.truncationReason ?? 'budget-exceeded'],
      atRiskCounts: { ...snapshot.counts },
      deletedHostSheetNames: [],
    }
  }

  const matcher = buildSurvivingSheetMatcher(sheets, workbookMetadata?.importedSheetNames)
  const deletedHostSheetNames: string[] = []
  const atRiskCounts = createEmptyUnmodeledPartCounts()

  for (const preservedSheet of snapshot.sheets) {
    if (!isPreservedSheetSurviving(preservedSheet, matcher)) {
      deletedHostSheetNames.push(preservedSheet.originalSheetName)
      atRiskCounts.pivotTables += preservedSheet.categoryCounts.pivotTables
      atRiskCounts.tables += preservedSheet.categoryCounts.tables
      atRiskCounts.dynamicArrayMetadata = Math.max(
        atRiskCounts.dynamicArrayMetadata,
        preservedSheet.categoryCounts.dynamicArrayMetadata,
      )
      atRiskCounts.embeddedCharts += preservedSheet.categoryCounts.embeddedCharts
      atRiskCounts.chartSheets += preservedSheet.categoryCounts.chartSheets
      atRiskCounts.drawings += preservedSheet.categoryCounts.drawings
    }
  }

  if (deletedHostSheetNames.length > 0) {
    return {
      hasUnmodeledParts: true,
      canPreserveLosslessly: false,
      degradedReasons: ['deleted-host-sheet'],
      atRiskCounts,
      deletedHostSheetNames,
    }
  }

  const totalCount = sumUnmodeledPartCounts(snapshot.counts)
  return {
    hasUnmodeledParts: totalCount > 0,
    canPreserveLosslessly: true,
    degradedReasons: [],
    atRiskCounts: createEmptyUnmodeledPartCounts(),
    deletedHostSheetNames: [],
  }
}

function getNextRelIdCounter(relsXml: string): number {
  let maxId = 0
  const idRe = /\bId\s*=\s*(?:"rId(\d+)"|'rId(\d+)')/gi
  let match: RegExpExecArray | null
  while ((match = idRe.exec(relsXml)) !== null) {
    const parsed = Number.parseInt(match[1] ?? match[2] ?? '0', 10)
    if (Number.isSafeInteger(parsed) && parsed > maxId) {
      maxId = parsed
    }
  }
  return maxId + 1
}

function serializeRelationshipTag(rel: PreservedRelationship): string {
  const attrs = [
    `Id="${escapeXmlAttr(rel.id)}"`,
    `Type="${escapeXmlAttr(rel.type)}"`,
    `Target="${escapeXmlAttr(rel.target)}"`,
  ]
  if (rel.targetMode) {
    attrs.push(`TargetMode="${escapeXmlAttr(rel.targetMode)}"`)
  }
  return `<Relationship ${attrs.join(' ')}/>`
}

function appendRelationshipsToXml(
  existingXml: string | undefined,
  newRels: readonly PreservedRelationship[],
): string {
  const relTags = newRels.map(serializeRelationshipTag).join('')
  if (!existingXml) {
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${XML_RELATIONSHIPS_NS}">${relTags}</Relationships>`
  }
  const selfClosingRe = /<(?:[A-Za-z_][\w.-]*:)?Relationships\b([^>]*?)\/>/i
  if (selfClosingRe.test(existingXml)) {
    return existingXml.replace(selfClosingRe, (_full, attrs: string) => {
      return `<Relationships${attrs}>${relTags}</Relationships>`
    })
  }
  const closeRe = /<\/(?:[A-Za-z_][\w.-]*:)?Relationships>/i
  if (closeRe.test(existingXml)) {
    return existingXml.replace(closeRe, (closeTag) => `${relTags}${closeTag}`)
  }
  return existingXml
}

function rewriteRelIdAttributes(xml: string, relIdMap: ReadonlyMap<string, string>): string {
  if (relIdMap.size === 0) {
    return xml
  }
  return xml.replace(
    /(\br:id\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi,
    (full, prefix: string, doubleVal?: string, singleVal?: string) => {
      const oldId = doubleVal ?? singleVal ?? ''
      const mapped = relIdMap.get(oldId)
      if (!mapped) {
        return full
      }
      return `${prefix}"${escapeXmlAttr(mapped)}"`
    },
  )
}

function ensureRelationshipsXmlns(xml: string, rootTagName: string): string {
  const openTagRe = new RegExp(`<(?:[A-Za-z_][\\w.-]*:)?${rootTagName}\\b([^>]*)>`, 'i')
  const match = openTagRe.exec(xml)
  if (!match) {
    return xml
  }
  const attrs = match[1] ?? ''
  if (/\bxmlns:r\s*=/i.test(attrs)) {
    return xml
  }
  return xml.replace(openTagRe, (full) => {
    const insertAt = full.length - 1
    return `${full.slice(0, insertAt)} xmlns:r="${OFFICE_DOC_REL_NS}">`
  })
}

function insertBeforeAnchor(xml: string, anchor: RegExp, snippet: string): string {
  const match = anchor.exec(xml)
  if (!match) {
    return xml
  }
  return xml.slice(0, match.index) + snippet + xml.slice(match.index)
}

function injectCellMetadataAttrsIntoWorksheetXml(
  worksheetXml: string,
  cellMetadataAttrs: Record<string, string>,
): string {
  const entries = Object.entries(cellMetadataAttrs)
  if (entries.length === 0) {
    return worksheetXml
  }
  const attrMap = new Map<string, string>()
  for (const [ref, cm] of entries) {
    attrMap.set(ref.toUpperCase(), cm)
  }
  return worksheetXml.replace(
    /<((?:[A-Za-z_][\w.-]*:)?c)\b([^>]*?)(\/?)>/gi,
    (full, tagName: string, attrText: string, selfClose: string) => {
      if (/\bcm\s*=/i.test(attrText)) {
        return full
      }
      const attrs = parseXmlAttributes(attrText)
      const ref = attrs.r?.trim().toUpperCase()
      if (!ref) {
        return full
      }
      const cm = attrMap.get(ref)
      if (!cm) {
        return full
      }
      return `<${tagName}${attrText} cm="${escapeXmlAttr(cm)}"${selfClose}>`
    },
  )
}

function allocateNonCollidingDrawingPath(
  zip: JSZip,
  originalPath: string,
  allocatedPaths: Set<string>,
): string {
  const lowerOriginal = normalizePath(originalPath).toLowerCase()
  if (!findZipEntry(zip, originalPath) && !allocatedPaths.has(lowerOriginal)) {
    allocatedPaths.add(lowerOriginal)
    return originalPath
  }
  let counter = 1
  while (counter < 10_000) {
    const candidate = `xl/drawings/drawing${counter}.xml`
    const lowerCandidate = candidate.toLowerCase()
    if (!findZipEntry(zip, candidate) && !allocatedPaths.has(lowerCandidate)) {
      allocatedPaths.add(lowerCandidate)
      return candidate
    }
    counter += 1
  }
  allocatedPaths.add(lowerOriginal)
  return originalPath
}

function extractWorksheetDrawingRelId(worksheetXml: string): string | undefined {
  const match = /<(?:[A-Za-z_][\w.-]*:)?drawing\b([^>]*?)\/?>/i.exec(worksheetXml)
  if (!match) {
    return undefined
  }
  const attrs = parseXmlAttributes(match[1] ?? '')
  const relId = (attrs['r:id'] ?? attrs.id)?.trim()
  return relId || undefined
}

function extractDrawingRelIds(xml: string): Set<string> {
  const ids = new Set<string>()
  const re = new RegExp(DRAWING_REL_ID_ATTR_PATTERN.source, 'gi')
  let match: RegExpExecArray | null
  while ((match = re.exec(xml)) !== null) {
    const relId = (match[2] ?? match[3] ?? '').trim()
    if (relId) {
      ids.add(relId)
    }
  }
  return ids
}

function rewriteDrawingRelIdAttributes(xml: string, relIdMap: ReadonlyMap<string, string>): string {
  if (relIdMap.size === 0) {
    return xml
  }
  const re = new RegExp(DRAWING_REL_ID_ATTR_PATTERN.source, 'gi')
  return xml.replace(
    re,
    (full, prefix: string, doubleVal?: string, singleVal?: string) => {
      const oldId = doubleVal ?? singleVal ?? ''
      const mapped = relIdMap.get(oldId)
      if (!mapped) {
        return full
      }
      return `${prefix}"${escapeXmlAttr(mapped)}"`
    },
  )
}

function extractTopLevelAnchorBlocks(innerWsDrXml: string): string[] {
  const blocks: string[] = []
  const openAnchorRe = /<(?:[A-Za-z_][\w.-]*:)?(twoCellAnchor|oneCellAnchor|absoluteAnchor|AlternateContent)\b/gi
  let cursor = 0

  while (cursor < innerWsDrXml.length) {
    openAnchorRe.lastIndex = cursor
    const openMatch = openAnchorRe.exec(innerWsDrXml)
    if (!openMatch) {
      break
    }
    const startIdx = openMatch.index
    const localName = openMatch[1]
    const openEndIdx = innerWsDrXml.indexOf('>', startIdx)
    if (openEndIdx < 0) {
      break
    }
    const openTagText = innerWsDrXml.slice(startIdx, openEndIdx + 1)
    if (openTagText.endsWith('/>')) {
      blocks.push(openTagText)
      cursor = openEndIdx + 1
      continue
    }

    const tokenRe = new RegExp(
      `<(/?)(?:[A-Za-z_][\\w.-]*:)?${localName}\\b([^>]*)>`,
      'gi',
    )
    tokenRe.lastIndex = openEndIdx + 1
    let depth = 1
    let blockEnd = -1
    let tokenMatch: RegExpExecArray | null
    while ((tokenMatch = tokenRe.exec(innerWsDrXml)) !== null) {
      const isClose = tokenMatch[1] === '/'
      const trailing = tokenMatch[2] ?? ''
      if (isClose) {
        depth -= 1
        if (depth === 0) {
          blockEnd = tokenMatch.index + tokenMatch[0].length
          break
        }
      } else if (!trailing.trimEnd().endsWith('/')) {
        depth += 1
      }
    }

    if (blockEnd < 0) {
      break
    }
    blocks.push(innerWsDrXml.slice(startIdx, blockEnd))
    cursor = blockEnd
  }

  return blocks
}

function extractNonPictureAnchorsFromDrawingXml(drawingXml: string): string[] | null {
  const selfClosingWsDrRe = /<(?:[A-Za-z_][\w.-]*:)?wsDr\b[^>]*\/>/i
  if (selfClosingWsDrRe.test(drawingXml)) {
    return []
  }
  const wsDrContainerRe = /<(?:[A-Za-z_][\w.-]*:)?wsDr\b[^>]*>([\s\S]*)<\/(?:[A-Za-z_][\w.-]*:)?wsDr>/i
  const containerMatch = wsDrContainerRe.exec(drawingXml)
  if (!containerMatch) {
    return null
  }
  const blocks = extractTopLevelAnchorBlocks(containerMatch[1] ?? '')
  const kept: string[] = []
  for (const block of blocks) {
    if (DRAWING_ANCHOR_UNMODELED_PATTERN.test(block)) {
      kept.push(block)
    } else if (!DRAWING_ANCHOR_PIC_PATTERN.test(block)) {
      kept.push(block)
    }
  }
  return kept
}

function buildMissingWsDrXmlnsSnippet(
  targetAttrText: string,
  sourceDrawingXml: string,
  anchorsXml: string,
): string {
  const targetAttrs = parseXmlAttributes(targetAttrText)
  const sourceOpenMatch = /<(?:[A-Za-z_][\w.-]*:)?wsDr\b([^>]*?)\/?\s*>/i.exec(sourceDrawingXml)
  const sourceAttrs = sourceOpenMatch ? parseXmlAttributes(sourceOpenMatch[1] ?? '') : {}
  const additions: string[] = []

  for (const [attrName, attrValue] of Object.entries(sourceAttrs)) {
    if (attrName === 'xmlns' || attrName.startsWith('xmlns:')) {
      if (!Object.prototype.hasOwnProperty.call(targetAttrs, attrName)) {
        targetAttrs[attrName] = attrValue
        additions.push(` ${attrName}="${escapeXmlAttr(attrValue)}"`)
      }
    }
  }

  if (/\br:[A-Za-z_][\w.-]*\s*=/i.test(anchorsXml) && !Object.prototype.hasOwnProperty.call(targetAttrs, 'xmlns:r')) {
    additions.push(` xmlns:r="${OFFICE_DOC_REL_NS}"`)
  }

  return additions.join('')
}

function mergeWsDrXmlnsAndAppendAnchors(
  targetDrawingXml: string,
  sourceDrawingXml: string,
  anchorsXml: string,
): string | null {
  const selfClosingRe = /<((?:[A-Za-z_][\w.-]*:)?wsDr)\b([^>]*?)\/>/i
  const selfClosingMatch = selfClosingRe.exec(targetDrawingXml)
  if (selfClosingMatch) {
    const tagName = selfClosingMatch[1]
    const existingAttrs = selfClosingMatch[2] ?? ''
    const xmlnsSnippet = buildMissingWsDrXmlnsSnippet(existingAttrs, sourceDrawingXml, anchorsXml)
    return targetDrawingXml.replace(
      selfClosingRe,
      () => `<${tagName}${existingAttrs}${xmlnsSnippet}>${anchorsXml}</${tagName}>`,
    )
  }

  const openRe = /<((?:[A-Za-z_][\w.-]*:)?wsDr)\b([^>]*?)>/i
  const closeRe = /<\/(?:[A-Za-z_][\w.-]*:)?wsDr>/i
  const openMatch = openRe.exec(targetDrawingXml)
  if (!openMatch || !closeRe.test(targetDrawingXml)) {
    return null
  }

  const existingAttrs = openMatch[2] ?? ''
  const xmlnsSnippet = buildMissingWsDrXmlnsSnippet(existingAttrs, sourceDrawingXml, anchorsXml)
  let updated = targetDrawingXml
  if (xmlnsSnippet) {
    const tagName = openMatch[1]
    updated = updated.replace(openRe, () => `<${tagName}${existingAttrs}${xmlnsSnippet}>`)
  }
  return updated.replace(closeRe, (closeTag) => `${anchorsXml}${closeTag}`)
}

interface MergePreservedDrawingResult {
  ok: boolean
  drawingXml: string
  relsXml: string | undefined
  modified: boolean
  reason?: string
}

function mergePreservedDrawingIntoExisting(
  targetDrawingPath: string,
  targetDrawingXml: string,
  targetRelsXml: string | undefined,
  sourceDrawingPath: string,
  snapshot: XlsxPreservedPartsSnapshot,
  remappedPaths: ReadonlyMap<string, string>,
): MergePreservedDrawingResult {
  const sourcePart = findPreservedPart(snapshot.parts, sourceDrawingPath)
  if (!sourcePart || typeof sourcePart.content !== 'string') {
    return {
      ok: false,
      drawingXml: targetDrawingXml,
      relsXml: targetRelsXml,
      modified: false,
      reason: 'missing-source-drawing',
    }
  }

  const nonPicAnchors = extractNonPictureAnchorsFromDrawingXml(sourcePart.content)
  if (nonPicAnchors === null) {
    return {
      ok: false,
      drawingXml: targetDrawingXml,
      relsXml: targetRelsXml,
      modified: false,
      reason: 'invalid-source-wsdr',
    }
  }

  if (nonPicAnchors.length === 0) {
    return {
      ok: true,
      drawingXml: targetDrawingXml,
      relsXml: targetRelsXml,
      modified: false,
    }
  }

  const rawAnchorsXml = nonPicAnchors.join('')
  const referencedRelIds = extractDrawingRelIds(rawAnchorsXml)
  const existingRels = targetRelsXml ? parseRelationshipsXml(targetRelsXml) : []
  const existingRelByKey = new Map<string, string>()
  for (const rel of existingRels) {
    const mode = rel.targetMode?.toLowerCase() ?? ''
    const keyTarget = mode === 'external'
      ? rel.target.toLowerCase()
      : resolveOpcPath(targetDrawingPath, rel.target).toLowerCase()
    existingRelByKey.set(`${rel.type.toLowerCase()}::${mode}::${keyTarget}`, rel.id)
  }

  let nextRelNum = targetRelsXml ? getNextRelIdCounter(targetRelsXml) : 1
  const drawingRelIdMap = new Map<string, string>()
  const newDrawingRels: PreservedRelationship[] = []

  const sourceRelsPath = getRelsPathForPart(sourceDrawingPath)
  const sourceRelsPart = findPreservedPart(snapshot.parts, sourceRelsPath)
  const sourceRels = sourceRelsPart && typeof sourceRelsPart.content === 'string'
    ? parseRelationshipsXml(sourceRelsPart.content)
    : []

  for (const rel of sourceRels) {
    if (!referencedRelIds.has(rel.id)) {
      continue
    }
    const mode = rel.targetMode?.toLowerCase() ?? ''
    let finalTarget = rel.target
    let keyTarget = rel.target.toLowerCase()
    if (mode !== 'external') {
      const origResolved = resolveOpcPath(sourceDrawingPath, rel.target)
      const finalResolved = remappedPaths.get(origResolved.toLowerCase()) ?? origResolved
      finalTarget = computeRelativeTarget(targetDrawingPath, finalResolved)
      keyTarget = finalResolved.toLowerCase()
    }
    const dedupeKey = `${rel.type.toLowerCase()}::${mode}::${keyTarget}`
    const existingId = existingRelByKey.get(dedupeKey)
    if (existingId) {
      drawingRelIdMap.set(rel.id, existingId)
      continue
    }
    const newId = `rId${nextRelNum}`
    nextRelNum += 1
    drawingRelIdMap.set(rel.id, newId)
    existingRelByKey.set(dedupeKey, newId)
    newDrawingRels.push({
      id: newId,
      type: rel.type,
      target: finalTarget,
      ...(rel.targetMode ? { targetMode: rel.targetMode } : {}),
    })
  }

  const rewrittenAnchorsXml = rewriteDrawingRelIdAttributes(rawAnchorsXml, drawingRelIdMap)
  const mergedDrawingXml = mergeWsDrXmlnsAndAppendAnchors(
    targetDrawingXml,
    sourcePart.content,
    rewrittenAnchorsXml,
  )
  if (mergedDrawingXml === null) {
    return {
      ok: false,
      drawingXml: targetDrawingXml,
      relsXml: targetRelsXml,
      modified: false,
      reason: 'invalid-target-wsdr',
    }
  }

  const nextRelsXml = newDrawingRels.length > 0
    ? appendRelationshipsToXml(targetRelsXml, newDrawingRels)
    : targetRelsXml

  return {
    ok: true,
    drawingXml: mergedDrawingXml,
    relsXml: nextRelsXml,
    modified: true,
  }
}

function computeRelativeTarget(fromFile: string, toFile: string): string {
  const fromSegments = normalizePath(fromFile).split('/').slice(0, -1)
  const toSegments = normalizePath(toFile).split('/')
  let common = 0
  while (
    common < fromSegments.length
    && common < toSegments.length
    && fromSegments[common].toLowerCase() === toSegments[common].toLowerCase()
  ) {
    common += 1
  }
  const ups = new Array<string>(fromSegments.length - common).fill('..')
  const rest = toSegments.slice(common)
  return [...ups, ...rest].join('/')
}

function patchContentTypesXml(
  contentTypesXml: string,
  defaults: readonly { extension: string; contentType: string }[],
  overrides: readonly { partName: string; contentType: string }[],
  remappedPaths: ReadonlyMap<string, string>,
  skippedPartPaths?: ReadonlySet<string>,
): string {
  const existing = parseContentTypes(contentTypesXml)
  const insertions: string[] = []

  for (const def of defaults) {
    const lowerExt = def.extension.toLowerCase()
    if (!existing.defaults.has(lowerExt)) {
      existing.defaults.set(lowerExt, def.contentType)
      insertions.push(
        `<Default Extension="${escapeXmlAttr(def.extension)}" ContentType="${escapeXmlAttr(def.contentType)}"/>`,
      )
    }
  }

  for (const ov of overrides) {
    const normalizedOrig = normalizePath(ov.partName)
    if (skippedPartPaths?.has(normalizedOrig.toLowerCase())) {
      continue
    }
    const remapped = remappedPaths.get(normalizedOrig.toLowerCase()) ?? normalizedOrig
    const partName = `/${remapped}`
    const lowerKey = remapped.toLowerCase()
    if (!existing.overrides.has(lowerKey)) {
      existing.overrides.set(lowerKey, ov.contentType)
      insertions.push(
        `<Override PartName="${escapeXmlAttr(partName)}" ContentType="${escapeXmlAttr(ov.contentType)}"/>`,
      )
    }
  }

  if (insertions.length === 0) {
    return contentTypesXml
  }
  const closeRe = /<\/(?:[A-Za-z_][\w.-]*:)?Types>/i
  if (!closeRe.test(contentTypesXml)) {
    return contentTypesXml
  }
  return contentTypesXml.replace(closeRe, (closeTag) => `${insertions.join('')}${closeTag}`)
}

function insertChartsheetsIntoWorkbookXml(
  workbookXml: string,
  chartsheets: readonly PreservedChartsheetEntry[],
  workbookRelIdMap: ReadonlyMap<string, string>,
): string {
  if (chartsheets.length === 0) {
    return workbookXml
  }
  const sheetsContainerRe = /(<(?:[A-Za-z_][\w.-]*:)?sheets\b[^>]*>)([\s\S]*?)(<\/(?:[A-Za-z_][\w.-]*:)?sheets>)/i
  const containerMatch = sheetsContainerRe.exec(workbookXml)
  if (!containerMatch) {
    return workbookXml
  }

  const openTag = containerMatch[1]
  const innerXml = containerMatch[2]
  const closeTag = containerMatch[3]

  const existingTags: string[] = []
  const usedSheetIds = new Set<number>()
  let maxSheetId = 0
  const sheetTagRe = /<(?:[A-Za-z_][\w.-]*:)?sheet\b([^>]*?)\/>/gi
  let match: RegExpExecArray | null
  while ((match = sheetTagRe.exec(innerXml)) !== null) {
    existingTags.push(match[0])
    const attrs = parseXmlAttributes(match[1] ?? '')
    const sid = parsePositiveInt(attrs.sheetId)
    if (sid !== undefined) {
      usedSheetIds.add(sid)
      if (sid > maxSheetId) {
        maxSheetId = sid
      }
    }
  }

  const sortedChartsheets = [...chartsheets].sort((a, b) => a.originalOrdinal - b.originalOrdinal)
  const combinedTags = [...existingTags]

  for (const cs of sortedChartsheets) {
    const mappedRelId = workbookRelIdMap.get(cs.relId)
    if (!mappedRelId) {
      continue
    }
    let allocatedSheetId = cs.sheetId
    if (usedSheetIds.has(allocatedSheetId)) {
      maxSheetId += 1
      allocatedSheetId = maxSheetId
    }
    usedSheetIds.add(allocatedSheetId)
    if (allocatedSheetId > maxSheetId) {
      maxSheetId = allocatedSheetId
    }

    const attrs = [
      `name="${escapeXmlAttr(cs.name)}"`,
      `sheetId="${allocatedSheetId}"`,
    ]
    if (cs.state) {
      attrs.push(`state="${escapeXmlAttr(cs.state)}"`)
    }
    attrs.push(`r:id="${escapeXmlAttr(mappedRelId)}"`)
    const tag = `<sheet ${attrs.join(' ')}/>`
    const insertIndex = Math.min(Math.max(0, cs.originalOrdinal), combinedTags.length)
    combinedTags.splice(insertIndex, 0, tag)
  }

  const replacement = `${openTag}${combinedTags.join('')}${closeTag}`
  return workbookXml.replace(sheetsContainerRe, () => replacement)
}

/**
 * Deterministically backfill preserved unmodeled OOXML parts into the exported
 * XLSX ZIP archive. Never silently strips or clears nodes on structural
 * conflict unless the caller explicitly sets `allowDegradedPreservation: true`.
 */
export async function applyPreservedPartsPatchesToZip(
  zip: JSZip,
  orderedSheets: readonly Sheet[],
  metadata: XlsxWorkbookMetadata | undefined,
  options?: ApplyPreservedPartsOptions,
): Promise<ApplyPreservedPartsResult> {
  const assessment = evaluatePreservedPartsForExport(orderedSheets, metadata)
  const snapshot = metadata?.preservedParts
  if (!snapshot || !assessment.hasUnmodeledParts) {
    return { modified: false, assessment }
  }
  if (snapshot.preservationTruncated) {
    return { modified: false, assessment }
  }
  if (!assessment.canPreserveLosslessly && !options?.allowDegradedPreservation) {
    return { modified: false, assessment }
  }

  const workbookEntry = findZipEntry(zip, 'xl/workbook.xml')
  const workbookRelsEntry = findZipEntry(zip, 'xl/_rels/workbook.xml.rels')
  const contentTypesEntry = findZipEntry(zip, '[Content_Types].xml')
  if (!workbookEntry || !workbookRelsEntry || !contentTypesEntry) {
    return { modified: false, assessment }
  }

  let workbookXml = await workbookEntry.async('string')
  let workbookRelsXml = await workbookRelsEntry.async('string')
  const contentTypesXml = await contentTypesEntry.async('string')

  // Resolve exported worksheet paths BEFORE inserting chartsheets into workbook.xml.
  const exportedWorksheetPaths = extractWorkbookWorksheetPaths(workbookXml, workbookRelsXml)

  // Determine which preserved sheets survived.
  const matcher = buildSurvivingSheetMatcher(orderedSheets, metadata?.importedSheetNames)
  const survivingPreservedBySheetIndex = new Map<number, PreservedSheetParts>()
  const deletedSheetOwnedPaths = new Set<string>()

  for (const preservedSheet of snapshot.sheets) {
    let matchedIndex = -1
    if (preservedSheet.sheetId) {
      matchedIndex = orderedSheets.findIndex((sheet) => sheet.id === preservedSheet.sheetId)
    }
    if (matchedIndex < 0 && !preservedSheet.sheetId) {
      const targetLower = preservedSheet.originalSheetName.toLowerCase()
      matchedIndex = orderedSheets.findIndex((sheet) => sheet.name.toLowerCase() === targetLower)
    }
    if (matchedIndex >= 0 && isPreservedSheetSurviving(preservedSheet, matcher)) {
      survivingPreservedBySheetIndex.set(matchedIndex, preservedSheet)
    } else {
      for (const rel of preservedSheet.relationships) {
        const resolved = resolveOpcPath(preservedSheet.originalSheetPath, rel.target)
        deletedSheetOwnedPaths.add(resolved.toLowerCase())
      }
    }
  }

  // Pre-scan surviving sheets to identify worksheets that already have an ExcelJS <drawing>
  // so their preserved drawing anchors can be merged instead of emitting duplicate <drawing> tags
  // or orphaned standalone drawing parts.
  const existingDrawingPathBySheetIndex = new Map<number, string | null>()
  const mergedCandidateDrawingPaths = new Set<string>()
  const standaloneRequiredDrawingPaths = new Set<string>()

  for (const cs of snapshot.chartsheets) {
    const csRelsPart = findPreservedPart(snapshot.parts, getRelsPathForPart(cs.partPath))
    if (csRelsPart && typeof csRelsPart.content === 'string') {
      for (const rel of parseRelationshipsXml(csRelsPart.content)) {
        if (rel.targetMode?.toLowerCase() === 'external') {
          continue
        }
        const resolved = resolveOpcPath(cs.partPath, rel.target)
        if (isWorksheetDrawingRelationship(rel, resolved)) {
          standaloneRequiredDrawingPaths.add(resolved.toLowerCase())
        }
      }
    }
  }

  for (const [sheetIndex, preservedSheet] of survivingPreservedBySheetIndex.entries()) {
    const preservedDrawingTargets: string[] = []
    for (const rel of preservedSheet.relationships) {
      const origResolved = resolveOpcPath(preservedSheet.originalSheetPath, rel.target)
      if (isWorksheetDrawingRelationship(rel, origResolved)) {
        preservedDrawingTargets.push(origResolved.toLowerCase())
      }
    }
    if (preservedDrawingTargets.length === 0) {
      continue
    }

    const exportedWsPath = exportedWorksheetPaths[sheetIndex] ?? `xl/worksheets/sheet${sheetIndex + 1}.xml`
    const wsEntry = findZipEntry(zip, exportedWsPath)
    const wsXml = wsEntry ? await wsEntry.async('string') : ''
    const existingDrawingRelId = wsXml ? extractWorksheetDrawingRelId(wsXml) : undefined

    if (existingDrawingRelId) {
      const wsRelsEntry = findZipEntry(zip, getRelsPathForPart(exportedWsPath))
      const wsRelsXml = wsRelsEntry ? await wsRelsEntry.async('string') : ''
      const wsRels = wsRelsXml ? parseRelationshipsXml(wsRelsXml) : []
      const existingRel = wsRels.find((rel) => rel.id === existingDrawingRelId)
      const resolvedExistingPath = existingRel && existingRel.targetMode?.toLowerCase() !== 'external'
        ? resolveOpcPath(exportedWsPath, existingRel.target)
        : null
      existingDrawingPathBySheetIndex.set(sheetIndex, resolvedExistingPath)
      for (const drawingTarget of preservedDrawingTargets) {
        mergedCandidateDrawingPaths.add(drawingTarget)
      }
    } else {
      for (const drawingTarget of preservedDrawingTargets) {
        standaloneRequiredDrawingPaths.add(drawingTarget)
      }
    }
  }

  const skippedStandaloneDrawingPaths = new Set<string>()
  for (const candidatePath of mergedCandidateDrawingPaths) {
    if (!standaloneRequiredDrawingPaths.has(candidatePath)) {
      skippedStandaloneDrawingPaths.add(candidatePath)
      skippedStandaloneDrawingPaths.add(getRelsPathForPart(candidatePath).toLowerCase())
    }
  }

  // Step A: Write preserved package parts into the ZIP, resolving any drawing path collisions.
  const remappedPaths = new Map<string, string>()
  const allocatedDrawingPaths = new Set<string>()
  for (const part of Object.values(snapshot.parts)) {
    const lowerPath = part.path.toLowerCase()
    if (isCoreModeledPath(part.path)) {
      continue
    }
    if (deletedSheetOwnedPaths.has(lowerPath)) {
      continue
    }
    if (skippedStandaloneDrawingPaths.has(lowerPath)) {
      continue
    }
    if (/^xl\/drawings\/[^/]+\.xml$/i.test(lowerPath)) {
      const allocated = allocateNonCollidingDrawingPath(zip, part.path, allocatedDrawingPaths)
      if (allocated.toLowerCase() !== lowerPath) {
        remappedPaths.set(lowerPath, allocated)
        const origRels = getRelsPathForPart(part.path).toLowerCase()
        const newRels = getRelsPathForPart(allocated)
        remappedPaths.set(origRels, newRels)
      }
    }
  }

  for (const part of Object.values(snapshot.parts)) {
    const lowerPath = part.path.toLowerCase()
    if (isCoreModeledPath(part.path)) {
      continue
    }
    if (deletedSheetOwnedPaths.has(lowerPath)) {
      continue
    }
    if (skippedStandaloneDrawingPaths.has(lowerPath)) {
      continue
    }
    const targetPath = remappedPaths.get(lowerPath) ?? part.path
    if (lowerPath.startsWith('xl/media/') && findZipEntry(zip, targetPath)) {
      continue
    }
    zip.file(targetPath, part.content)
  }

  // Step B: Patch xl/_rels/workbook.xml.rels with non-colliding rIds.
  const existingWorkbookRels = parseRelationshipsXml(workbookRelsXml)
  const existingWorkbookRelKeys = new Map<string, string>()
  for (const rel of existingWorkbookRels) {
    const resolvedTarget = resolveOpcPath('xl/workbook.xml', rel.target).toLowerCase()
    existingWorkbookRelKeys.set(`${rel.type.toLowerCase()}::${resolvedTarget}`, rel.id)
  }

  let nextWbRelNum = getNextRelIdCounter(workbookRelsXml)
  const workbookRelIdMap = new Map<string, string>()
  const newWorkbookRels: PreservedRelationship[] = []

  for (const rel of snapshot.workbookRelationships) {
    const resolvedTarget = resolveOpcPath('xl/workbook.xml', rel.target).toLowerCase()
    const dedupeKey = `${rel.type.toLowerCase()}::${resolvedTarget}`
    const existingId = existingWorkbookRelKeys.get(dedupeKey)
    if (existingId) {
      workbookRelIdMap.set(rel.id, existingId)
      continue
    }
    const newId = `rId${nextWbRelNum}`
    nextWbRelNum += 1
    workbookRelIdMap.set(rel.id, newId)
    existingWorkbookRelKeys.set(dedupeKey, newId)
    newWorkbookRels.push({
      id: newId,
      type: rel.type,
      target: rel.target,
      ...(rel.targetMode ? { targetMode: rel.targetMode } : {}),
    })
  }

  if (newWorkbookRels.length > 0) {
    workbookRelsXml = appendRelationshipsToXml(workbookRelsXml, newWorkbookRels)
    zip.file(workbookRelsEntry.name, workbookRelsXml)
  }

  // Step C: Patch xl/workbook.xml (chartsheets + pivotCaches).
  let workbookXmlChanged = false
  if (snapshot.chartsheets.length > 0) {
    workbookXml = ensureRelationshipsXmlns(workbookXml, 'workbook')
    const patchedChartsheets = insertChartsheetsIntoWorkbookXml(
      workbookXml,
      snapshot.chartsheets,
      workbookRelIdMap,
    )
    if (patchedChartsheets !== workbookXml) {
      workbookXml = patchedChartsheets
      workbookXmlChanged = true
    }
  }

  if (snapshot.pivotCachesXml && !/<(?:[A-Za-z_][\w.-]*:)?pivotCaches\b/i.test(workbookXml)) {
    workbookXml = ensureRelationshipsXmlns(workbookXml, 'workbook')
    const rewrittenPivotCaches = rewriteRelIdAttributes(snapshot.pivotCachesXml, workbookRelIdMap)
    const patchedPivotCaches = insertBeforeAnchor(
      workbookXml,
      WORKBOOK_POST_PIVOTCACHES_ANCHOR,
      rewrittenPivotCaches,
    )
    if (patchedPivotCaches !== workbookXml) {
      workbookXml = patchedPivotCaches
      workbookXmlChanged = true
    }
  }

  if (workbookXmlChanged) {
    zip.file(workbookEntry.name, workbookXml)
  }

  // Step D: Patch each surviving worksheet's .rels and XML.
  const markDrawingMergeDegraded = (preservedSheet: PreservedSheetParts, reason: string): void => {
    console.warn(
      `[xlsx-preserved-parts] Failed to merge preserved drawing into existing worksheet drawing for "${preservedSheet.originalSheetName}": ${reason}`,
    )
    assessment.canPreserveLosslessly = false
    if (!assessment.degradedReasons.includes('drawing-merge-failed')) {
      assessment.degradedReasons.push('drawing-merge-failed')
    }
    assessment.atRiskCounts.drawings += preservedSheet.categoryCounts.drawings
    assessment.atRiskCounts.embeddedCharts += preservedSheet.categoryCounts.embeddedCharts
  }

  for (const [sheetIndex, preservedSheet] of survivingPreservedBySheetIndex.entries()) {
    const exportedWsPath = exportedWorksheetPaths[sheetIndex] ?? `xl/worksheets/sheet${sheetIndex + 1}.xml`
    const wsEntry = findZipEntry(zip, exportedWsPath)
    if (!wsEntry) {
      continue
    }

    const hasExistingDrawing = existingDrawingPathBySheetIndex.has(sheetIndex)
    const existingDrawingPath = existingDrawingPathBySheetIndex.get(sheetIndex) ?? null
    const preservedDrawingPathsToMerge: string[] = []

    const wsRelsPath = getRelsPathForPart(exportedWsPath)
    const wsRelsEntry = findZipEntry(zip, wsRelsPath)
    let wsRelsXml = wsRelsEntry ? await wsRelsEntry.async('string') : undefined
    let nextWsRelNum = wsRelsXml ? getNextRelIdCounter(wsRelsXml) : 1
    const sheetRelIdMap = new Map<string, string>()
    const newSheetRels: PreservedRelationship[] = []

    for (const rel of preservedSheet.relationships) {
      const origResolved = resolveOpcPath(preservedSheet.originalSheetPath, rel.target)
      if (hasExistingDrawing && isWorksheetDrawingRelationship(rel, origResolved)) {
        preservedDrawingPathsToMerge.push(origResolved)
        continue
      }
      const finalResolved = remappedPaths.get(origResolved.toLowerCase()) ?? origResolved
      const finalTarget = computeRelativeTarget(exportedWsPath, finalResolved)
      const newId = `rId${nextWsRelNum}`
      nextWsRelNum += 1
      sheetRelIdMap.set(rel.id, newId)
      newSheetRels.push({
        id: newId,
        type: rel.type,
        target: finalTarget,
        ...(rel.targetMode ? { targetMode: rel.targetMode } : {}),
      })
    }

    if (newSheetRels.length > 0) {
      wsRelsXml = appendRelationshipsToXml(wsRelsXml, newSheetRels)
      zip.file(wsRelsEntry ? wsRelsEntry.name : wsRelsPath, wsRelsXml)
    }

    let wsXml = await wsEntry.async('string')
    let wsXmlChanged = false

    if (preservedSheet.cellMetadataAttrs) {
      const patchedCm = injectCellMetadataAttrsIntoWorksheetXml(wsXml, preservedSheet.cellMetadataAttrs)
      if (patchedCm !== wsXml) {
        wsXml = patchedCm
        wsXmlChanged = true
      }
    }

    if (hasExistingDrawing && preservedDrawingPathsToMerge.length > 0) {
      const targetDrawingEntry = existingDrawingPath ? findZipEntry(zip, existingDrawingPath) : null
      if (!existingDrawingPath || !targetDrawingEntry) {
        markDrawingMergeDegraded(preservedSheet, 'missing-target-drawing')
      } else {
        let targetDrawingXml = await targetDrawingEntry.async('string')
        const targetDrawingRelsPath = getRelsPathForPart(existingDrawingPath)
        const targetDrawingRelsEntry = findZipEntry(zip, targetDrawingRelsPath)
        let targetDrawingRelsXml = targetDrawingRelsEntry
          ? await targetDrawingRelsEntry.async('string')
          : undefined
        let drawingModified = false

        for (const sourceDrawingPath of preservedDrawingPathsToMerge) {
          const mergeResult = mergePreservedDrawingIntoExisting(
            existingDrawingPath,
            targetDrawingXml,
            targetDrawingRelsXml,
            sourceDrawingPath,
            snapshot,
            remappedPaths,
          )
          if (!mergeResult.ok) {
            markDrawingMergeDegraded(preservedSheet, mergeResult.reason ?? 'merge-failed')
            break
          }
          if (mergeResult.modified) {
            targetDrawingXml = mergeResult.drawingXml
            targetDrawingRelsXml = mergeResult.relsXml
            drawingModified = true
          }
        }

        if (drawingModified) {
          zip.file(targetDrawingEntry.name, targetDrawingXml)
          if (targetDrawingRelsXml !== undefined) {
            zip.file(
              targetDrawingRelsEntry ? targetDrawingRelsEntry.name : targetDrawingRelsPath,
              targetDrawingRelsXml,
            )
          }
        }
      }
    } else if (preservedSheet.drawingTagsXml && preservedSheet.drawingTagsXml.length > 0) {
      wsXml = ensureRelationshipsXmlns(wsXml, 'worksheet')
      const [primaryDrawingTag] = preservedSheet.drawingTagsXml
      const rewrittenTag = rewriteRelIdAttributes(primaryDrawingTag, sheetRelIdMap)
      const patchedDrawing = insertBeforeAnchor(wsXml, WORKSHEET_POST_DRAWING_ANCHOR, rewrittenTag)
      if (patchedDrawing !== wsXml) {
        wsXml = patchedDrawing
        wsXmlChanged = true
      }
    }

    if (preservedSheet.tablePartsXml && !/<(?:[A-Za-z_][\w.-]*:)?tableParts\b/i.test(wsXml)) {
      wsXml = ensureRelationshipsXmlns(wsXml, 'worksheet')
      const rewrittenTableParts = rewriteRelIdAttributes(preservedSheet.tablePartsXml, sheetRelIdMap)
      const patchedTables = insertBeforeAnchor(wsXml, WORKSHEET_POST_TABLEPARTS_ANCHOR, rewrittenTableParts)
      if (patchedTables !== wsXml) {
        wsXml = patchedTables
        wsXmlChanged = true
      }
    }

    if (wsXmlChanged) {
      zip.file(wsEntry.name, wsXml)
    }
  }

  // Step E: Patch [Content_Types].xml with all missing Defaults and Overrides.
  const patchedContentTypes = patchContentTypesXml(
    contentTypesXml,
    snapshot.contentTypeDefaults,
    snapshot.contentTypeOverrides,
    remappedPaths,
    skippedStandaloneDrawingPaths,
  )
  if (patchedContentTypes !== contentTypesXml) {
    zip.file(contentTypesEntry.name, patchedContentTypes)
  }

  return { modified: true, assessment }
}
