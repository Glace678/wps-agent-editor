import JSZip from 'jszip'

const DEFAULT_PRESENTATION_PART = 'ppt/presentation.xml'
const PACKAGE_RELS_PART = '_rels/.rels'

const OFFICE_DOCUMENT_REL_TYPES = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument',
])

const OFFICE_REL_NAMESPACES = [
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships',
] as const

const PRESENTATION_NAMESPACES = new Set([
  'http://schemas.openxmlformats.org/presentationml/2006/main',
  'http://purl.oclc.org/ooxml/presentationml/main',
])

const DRAWING_NAMESPACES = new Set([
  'http://schemas.openxmlformats.org/drawingml/2006/main',
  'http://purl.oclc.org/ooxml/drawingml/main',
])

const MARKUP_COMPATIBILITY_NS = 'http://schemas.openxmlformats.org/markup-compatibility/2006'
const NOTES_SLIDE_REL_RE = /\/notesSlide$/i
const NON_NOTES_BODY_PLACEHOLDERS = new Set(['sldImg', 'sldNum', 'hdr', 'ftr', 'dt'])

interface ParsedNotesShape {
  placeholderType: string | null
  hasTextBody: boolean
  text: string
}

function toAsciiLowerCase(value: string): string {
  return value.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32))
}

function isInternalTargetMode(mode: string | null): boolean {
  if (mode === null || mode === '') {
    return true
  }
  return toAsciiLowerCase(mode) === 'internal'
}

function relationshipsPartName(partPath: string): string {
  const normalized = partPath.replace(/^\/+/, '')
  const slash = normalized.lastIndexOf('/')
  const dir = slash >= 0 ? normalized.slice(0, slash) : ''
  const fileName = slash >= 0 ? normalized.slice(slash + 1) : normalized
  if (!dir) {
    return `_rels/${fileName}.rels`
  }
  return `${dir}/_rels/${fileName}.rels`
}

function resolveRelationshipTarget(ownerPart: string, rawTarget: string): string | null {
  if (!rawTarget || rawTarget.includes('?') || rawTarget.includes('#')) {
    return null
  }
  if (!rawTarget.startsWith('/')) {
    const firstSegment = rawTarget.split('/')[0] ?? ''
    if (firstSegment.includes(':')) {
      return null
    }
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(rawTarget)
  } catch {
    return null
  }
  const normalized = decoded.replace(/\\/g, '/')
  const segments: string[] = []
  if (!normalized.startsWith('/')) {
    const owner = ownerPart.replace(/^\/+/, '')
    const slash = owner.lastIndexOf('/')
    const ownerDir = slash >= 0 ? owner.slice(0, slash) : ''
    if (ownerDir) {
      for (const seg of ownerDir.split('/')) {
        if (seg && seg !== '.') {
          segments.push(seg)
        }
      }
    }
  }
  for (const seg of normalized.replace(/^\/+/, '').split('/')) {
    if (!seg || seg === '.') {
      continue
    }
    if (seg === '..') {
      if (segments.length === 0) {
        return null
      }
      segments.pop()
    } else {
      segments.push(seg)
    }
  }
  if (segments.length === 0) {
    return null
  }
  return segments.join('/')
}

function buildCaseInsensitiveZipIndex(zip: JSZip): Map<string, JSZip.JSZipObject> {
  const index = new Map<string, JSZip.JSZipObject>()
  zip.forEach((relativePath, entry) => {
    if (entry.dir) {
      return
    }
    const normalized = relativePath.replace(/^\/+/, '')
    const key = toAsciiLowerCase(normalized)
    if (!index.has(key)) {
      index.set(key, entry)
    }
  })
  return index
}

async function readZipEntryText(
  index: ReadonlyMap<string, JSZip.JSZipObject>,
  partPath: string,
): Promise<string | null> {
  const entry = index.get(toAsciiLowerCase(partPath.replace(/^\/+/, '')))
  if (!entry) {
    return null
  }
  return entry.async('string')
}

function hasXmlParseError(doc: Document): boolean {
  return doc.getElementsByTagName('parsererror').length > 0
}

function isPresentationElement(el: Element): boolean {
  const ns = el.namespaceURI
  return ns !== null && PRESENTATION_NAMESPACES.has(ns)
}

function isDrawingElement(el: Element): boolean {
  const ns = el.namespaceURI
  return ns !== null && DRAWING_NAMESPACES.has(ns)
}

function isMarkupCompatibilityElement(el: Element): boolean {
  return el.namespaceURI === MARKUP_COMPATIBILITY_NS
}

function appendParagraphText(paragraphs: string[], text: string): void {
  if (paragraphs.length === 0) {
    paragraphs.push(text)
    return
  }
  paragraphs[paragraphs.length - 1] += text
}

function visitWithAlternateContent(parent: Element, visitChild: (child: Element) => void): void {
  for (let node = parent.firstElementChild; node !== null; node = node.nextElementSibling) {
    if (isMarkupCompatibilityElement(node) && node.localName === 'AlternateContent') {
      let sawChoice = false
      for (let branch = node.firstElementChild; branch !== null; branch = branch.nextElementSibling) {
        if (isMarkupCompatibilityElement(branch) && branch.localName === 'Choice') {
          if (!sawChoice) {
            sawChoice = true
            visitWithAlternateContent(branch, visitChild)
          }
          continue
        }
        if (isMarkupCompatibilityElement(branch) && branch.localName === 'Fallback') {
          if (!sawChoice) {
            visitWithAlternateContent(branch, visitChild)
          }
          continue
        }
        visitChild(branch)
      }
      continue
    }
    visitChild(node)
  }
}

function extractTextBody(txBodyEl: Element): string {
  const paragraphs: string[] = []

  const walkTextBody = (el: Element, paragraphDepth: number): void => {
    if (isDrawingElement(el)) {
      if (el.localName === 'p') {
        paragraphs.push('')
        visitWithAlternateContent(el, (child) => walkTextBody(child, paragraphDepth + 1))
        return
      }
      if (el.localName === 'pPr' && paragraphDepth > 0) {
        return
      }
      if (el.localName === 't') {
        appendParagraphText(paragraphs, el.textContent ?? '')
        return
      }
      if (el.localName === 'br') {
        appendParagraphText(paragraphs, '\n')
        return
      }
      if (el.localName === 'tab' && paragraphDepth > 0) {
        appendParagraphText(paragraphs, '\t')
        return
      }
    }
    visitWithAlternateContent(el, (child) => walkTextBody(child, paragraphDepth))
  }

  visitWithAlternateContent(txBodyEl, (child) => walkTextBody(child, 0))
  return paragraphs.join('\n')
}

function parseShapeElement(spEl: Element): ParsedNotesShape {
  const shape: ParsedNotesShape = {
    placeholderType: null,
    hasTextBody: false,
    text: '',
  }

  const walkShape = (el: Element): void => {
    if (isPresentationElement(el)) {
      if (el.localName === 'ph') {
        const phType = el.getAttribute('type')
        shape.placeholderType = phType !== null ? phType : 'body'
        return
      }
      if (el.localName === 'txBody') {
        shape.hasTextBody = true
        shape.text = extractTextBody(el)
        return
      }
    }
    visitWithAlternateContent(el, walkShape)
  }

  visitWithAlternateContent(spEl, walkShape)
  return shape
}

function selectNotesBody(shapes: readonly ParsedNotesShape[]): ParsedNotesShape | undefined {
  const bodyPlaceholder = shapes.find(
    (shape) => shape.hasTextBody && shape.placeholderType === 'body',
  )
  if (bodyPlaceholder) {
    return bodyPlaceholder
  }
  return shapes.find(
    (shape) => shape.hasTextBody && !NON_NOTES_BODY_PLACEHOLDERS.has(shape.placeholderType ?? ''),
  )
}

export function extractNotesPlainTextFromXml(xml: string): string {
  if (typeof DOMParser === 'undefined') {
    return ''
  }
  const doc = new DOMParser().parseFromString(xml, 'application/xml')
  if (hasXmlParseError(doc) || !doc.documentElement) {
    return ''
  }

  const shapes: ParsedNotesShape[] = []

  const walkRoot = (el: Element): void => {
    if (isPresentationElement(el) && el.localName === 'sp') {
      shapes.push(parseShapeElement(el))
      return
    }
    visitWithAlternateContent(el, walkRoot)
  }

  walkRoot(doc.documentElement)
  const selected = selectNotesBody(shapes)
  return selected ? selected.text : ''
}

function resolvePresentationPartFromPackageRels(
  parser: DOMParser,
  packageRelsXml: string | null,
): string | null {
  if (!packageRelsXml) {
    return DEFAULT_PRESENTATION_PART
  }
  const relsDoc = parser.parseFromString(packageRelsXml, 'application/xml')
  if (hasXmlParseError(relsDoc)) {
    return null
  }
  for (const el of Array.from(relsDoc.getElementsByTagName('*'))) {
    if (el.localName !== 'Relationship') {
      continue
    }
    const relType = el.getAttribute('Type') ?? ''
    if (!OFFICE_DOCUMENT_REL_TYPES.has(relType)) {
      continue
    }
    if (!isInternalTargetMode(el.getAttribute('TargetMode'))) {
      continue
    }
    const target = el.getAttribute('Target')
    if (!target) {
      continue
    }
    const resolved = resolveRelationshipTarget('', target)
    if (resolved) {
      return resolved
    }
  }
  return DEFAULT_PRESENTATION_PART
}

function getSlideRelationshipId(sldIdEl: Element): string | null {
  for (const ns of OFFICE_REL_NAMESPACES) {
    const value = sldIdEl.getAttributeNS(ns, 'id')
    if (value) {
      return value
    }
  }
  const fallback = sldIdEl.getAttribute('r:id')
  return fallback || null
}

export async function readAllSlideNotesFromBuffer(
  buffer: ArrayBuffer,
): Promise<Map<number, string> | null> {
  if (typeof DOMParser === 'undefined') {
    return null
  }
  const zip = await JSZip.loadAsync(buffer)
  const zipIndex = buildCaseInsensitiveZipIndex(zip)
  const parser = new DOMParser()

  const packageRelsXml = await readZipEntryText(zipIndex, PACKAGE_RELS_PART)
  const presentationPart = resolvePresentationPartFromPackageRels(parser, packageRelsXml)
  if (!presentationPart) {
    return null
  }
  const presentationRelsPart = relationshipsPartName(presentationPart)

  const presXml = await readZipEntryText(zipIndex, presentationPart)
  const presRelsXml = await readZipEntryText(zipIndex, presentationRelsPart)
  if (!presXml || !presRelsXml) {
    return null
  }

  const presDoc = parser.parseFromString(presXml, 'application/xml')
  const relsDoc = parser.parseFromString(presRelsXml, 'application/xml')
  if (hasXmlParseError(presDoc) || hasXmlParseError(relsDoc)) {
    return null
  }

  const targets = new Map<string, string>()
  for (const el of Array.from(relsDoc.getElementsByTagName('*'))) {
    if (el.localName !== 'Relationship') {
      continue
    }
    if (!isInternalTargetMode(el.getAttribute('TargetMode'))) {
      continue
    }
    const id = el.getAttribute('Id')
    const target = el.getAttribute('Target')
    if (!id || !target) {
      continue
    }
    const resolved = resolveRelationshipTarget(presentationPart, target)
    if (resolved) {
      targets.set(id, resolved)
    }
  }

  const sldIds = Array.from(presDoc.getElementsByTagName('*')).filter(
    (el) => el.localName === 'sldId' && (el.namespaceURI === null || isPresentationElement(el)),
  )

  const result = new Map<number, string>()
  for (let i = 0; i < sldIds.length; i += 1) {
    const rId = getSlideRelationshipId(sldIds[i])
    const slidePath = rId ? targets.get(rId) : undefined
    if (!slidePath) {
      continue
    }

    const slideRelsPath = relationshipsPartName(slidePath)
    const slideRelsXml = await readZipEntryText(zipIndex, slideRelsPath)
    if (!slideRelsXml) {
      result.set(i, '')
      continue
    }

    const slideRelsDoc = parser.parseFromString(slideRelsXml, 'application/xml')
    if (hasXmlParseError(slideRelsDoc)) {
      continue
    }

    let resolvedNotesPath: string | null = null
    for (const el of Array.from(slideRelsDoc.getElementsByTagName('*'))) {
      if (el.localName !== 'Relationship') {
        continue
      }
      if (!isInternalTargetMode(el.getAttribute('TargetMode'))) {
        continue
      }
      const relType = el.getAttribute('Type') ?? ''
      if (!NOTES_SLIDE_REL_RE.test(relType)) {
        continue
      }
      const target = el.getAttribute('Target')
      if (!target) {
        continue
      }
      const candidate = resolveRelationshipTarget(slidePath, target)
      if (candidate && zipIndex.has(toAsciiLowerCase(candidate))) {
        resolvedNotesPath = candidate
        break
      }
    }

    if (!resolvedNotesPath) {
      result.set(i, '')
      continue
    }

    const notesXml = await readZipEntryText(zipIndex, resolvedNotesPath)
    result.set(i, notesXml ? extractNotesPlainTextFromXml(notesXml) : '')
  }

  if (sldIds.length > 0 && result.size === 0) {
    return null
  }
  return result
}
