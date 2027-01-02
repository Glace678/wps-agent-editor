import JSZip from 'jszip'

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const RELATIONSHIPS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const CONTENT_TYPES_NS = 'http://schemas.openxmlformats.org/package/2006/content-types'
const CUSTOM_XML_ITEM_PROPS_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.customXmlProperties+xml'

export const MAX_DOCX_INPUT_BYTES = 100 * 1024 * 1024
export const MAX_ZIP_ENTRIES = 4_096
export const MAX_OPC_XML_BYTES = 16 * 1024 * 1024

const DEFAULT_DECLARATION: Record<string, string> = {
  version: '1.0',
  encoding: 'UTF-8',
  standalone: 'yes',
}

const PRECOMPRESSED_MEDIA_EXTS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'mp4',
  'm4a',
  'mp3',
  'woff',
  'woff2',
  'zip',
])

const IMAGE_EXTS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'bmp',
  'tiff',
  'tif',
  'emf',
  'wmf',
  'svg',
  'webp',
])

const MIME_TYPE_FOR_EXT: Record<string, string> = {
  tif: 'tiff',
  jpg: 'jpeg',
  svg: 'svg+xml',
}

const FONT_CONTENT_TYPES: Record<string, string> = {
  odttf: 'application/vnd.openxmlformats-officedocument.obfuscatedFont',
  ttf: 'application/x-font-ttf',
  otf: 'application/vnd.ms-opentype',
}

const COMMENT_FILE_BASENAMES = [
  'comments.xml',
  'commentsExtended.xml',
  'commentsIds.xml',
  'commentsExtensible.xml',
]

const MANAGED_PACKAGE_PARTS = [
  {
    zipPath: 'word/document.xml',
    contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
    relationshipType: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument',
  },
  {
    zipPath: 'docProps/core.xml',
    contentType: 'application/vnd.openxmlformats-package.core-properties+xml',
    relationshipType: 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties',
  },
  {
    zipPath: 'docProps/app.xml',
    contentType: 'application/vnd.openxmlformats-officedocument.extended-properties+xml',
    relationshipType: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties',
  },
  {
    zipPath: 'docProps/custom.xml',
    contentType: 'application/vnd.openxmlformats-officedocument.custom-properties+xml',
    relationshipType: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties',
  },
] as const

const MANAGED_DOCUMENT_PARTS = [
  {
    zipPath: 'word/numbering.xml',
    contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml',
    relationshipType: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering',
    relTarget: 'numbering.xml',
  },
] as const

export interface XmlJsonNode {
  type?: string
  name?: string
  text?: string
  attributes?: Record<string, string | number | boolean | undefined>
  elements?: XmlJsonNode[]
}

export interface BaseDocxEntry {
  name: string
  content: string | Uint8Array | ArrayBuffer
}

export interface WordExportWorkerRequest {
  id: number
  declaration: Record<string, string> | null
  xmlParts: Record<string, XmlJsonNode>
  rawUpdatedDocs: Record<string, string | null>
  stripSdSpacePaths: string[]
  stripAttachedTemplateOnSettings: boolean
  originalDocxBuffer: ArrayBuffer | null
  baseDocxEntries: BaseDocxEntry[] | null
  media: Record<string, ArrayBuffer>
  fonts: Record<string, ArrayBuffer>
  compression: 'DEFLATE' | 'STORE'
}

export type WordExportWorkerResponse =
  | { id: number; ok: true; buffer: ArrayBuffer }
  | { id: number; ok: false; error: string }

interface JsZipInternalStream {
  on(event: 'data', cb: (chunk: Uint8Array) => void): unknown
  on(event: 'error', cb: (err: unknown) => void): unknown
  on(event: 'end', cb: () => void): unknown
  pause(): void
  resume(): void
}

interface JsZipInternalEntry {
  dir: boolean
  options: {
    compression?: string | null
    compressionOptions?: { level?: number } | null
  }
  _data?: {
    uncompressedSize?: number
    compression?: {
      magic?: string
    }
  }
  internalStream?: (type: 'uint8array') => JsZipInternalStream
}

interface ParsedTagElement {
  name: string
  attributes: Record<string, string>
}

function getFileExtension(fileName: string): string | null {
  const dotIndex = fileName.lastIndexOf('.')
  if (dotIndex <= 0 || dotIndex === fileName.length - 1) {
    return null
  }
  return fileName.slice(dotIndex + 1).toLowerCase()
}

function isPrecompressedMediaPath(filePath: string): boolean {
  const ext = getFileExtension(filePath)
  return ext !== null && PRECOMPRESSED_MEDIA_EXTS.has(ext)
}

function escapeXmlSpecialCharacters(value: unknown): string {
  if (value === undefined || value === null) {
    return String(value)
  }
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export function escapeOpcAttributeValue(value: string): string {
  const placeholder = '\x01SD_OPC_QUOT\x01'
  return String(value)
    .replace(/&quot;/g, placeholder)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replaceAll(placeholder, '&quot;')
}

export async function readBoundedUtf8Entry(
  entry: JSZip.JSZipObject,
  maxBytes = MAX_OPC_XML_BYTES,
): Promise<string> {
  const internal = entry as unknown as JsZipInternalEntry
  const declaredSize = internal._data?.uncompressedSize
  if (typeof declaredSize === 'number' && declaredSize > maxBytes) {
    throw new Error(
      `OPC XML entry "${entry.name}" exceeds maximum allowed size (${declaredSize} > ${maxBytes} bytes)`,
    )
  }

  if (typeof internal.internalStream === 'function') {
    const stream = internal.internalStream('uint8array')
    return await new Promise<string>((resolve, reject) => {
      let settled = false
      let totalBytes = 0
      const chunks: Uint8Array[] = []

      const fail = (error: unknown) => {
        if (settled) {
          return
        }
        settled = true
        try {
          stream.pause()
        } catch {
          // Ignore pause errors if the underlying stream is already closed.
        }
        reject(error instanceof Error ? error : new Error(String(error)))
      }

      stream.on('data', (chunk: Uint8Array) => {
        if (settled) {
          return
        }
        totalBytes += chunk.byteLength
        if (totalBytes > maxBytes) {
          fail(
            new Error(
              `OPC XML entry "${entry.name}" exceeded maximum allowed size of ${maxBytes} bytes while decompressing`,
            ),
          )
          return
        }
        chunks.push(chunk)
      })

      stream.on('error', (err: unknown) => {
        fail(err)
      })

      stream.on('end', () => {
        if (settled) {
          return
        }
        settled = true
        const combined = new Uint8Array(totalBytes)
        let offset = 0
        for (const chunk of chunks) {
          combined.set(chunk, offset)
          offset += chunk.byteLength
        }
        resolve(new TextDecoder('utf-8').decode(combined))
      })

      stream.resume()
    })
  }

  const bytes = await entry.async('uint8array')
  if (bytes.byteLength > maxBytes) {
    throw new Error(
      `OPC XML entry "${entry.name}" exceeds maximum allowed size (${bytes.byteLength} > ${maxBytes} bytes)`,
    )
  }
  return new TextDecoder('utf-8').decode(bytes)
}

function appendXmlNode(
  node: XmlJsonNode | null | undefined,
  out: string[],
  insideDeletion: boolean,
  isRoot: boolean,
): void {
  if (!node) {
    return
  }
  let name = node.name
  const elements = node.elements
  const attributes = node.attributes

  if (!name && node.type === 'text') {
    out.push(escapeXmlSpecialCharacters(node.text ?? ''))
    return
  }

  if (name === 'w:delInstrText' && !insideDeletion) {
    name = 'w:instrText'
  }

  const omitUndefinedWrapper = !isRoot && name === undefined
  const selfClosing = Boolean(name) && (!elements || elements.length === 0)

  if (!omitUndefinedWrapper) {
    let tag = `<${name}`
    if (attributes) {
      for (const attr in attributes) {
        const rawVal = attributes[attr]
        if (rawVal === undefined) {
          continue
        }
        const parsedAttr = typeof rawVal === 'string'
          ? escapeXmlSpecialCharacters(rawVal)
          : rawVal
        tag += ` ${attr}="${parsedAttr}"`
      }
    }
    if (selfClosing) {
      tag += ' />'
    } else {
      tag += '>'
    }
    out.push(tag)
  }

  const nextInsideDeletion = insideDeletion || name === 'w:del'
  if (elements) {
    if (name === 'w:instrText' || name === 'w:delInstrText') {
      let textContent = ''
      for (let i = 0; i < elements.length; i += 1) {
        const childText = elements[i]?.text
        if (typeof childText === 'string') {
          textContent += childText
        }
      }
      out.push(escapeXmlSpecialCharacters(textContent))
    } else if (name === 'w:t' || name === 'w:delText' || name === 'wp:posOffset') {
      if (elements.length === 0) {
        console.error(`${name} element has no child elements. Expected text node. Element will be self-closing.`)
      } else if (elements[0] == null || typeof elements[0].text !== 'string') {
        console.error(
          `${name} element's first child is missing or does not have a valid text property. Received: ${JSON.stringify(elements[0])}. Pushing empty string to maintain XML structure.`,
        )
        out.push('')
      } else {
        const cleaned = elements[0].text.replace(/\[\[sdspace\]\]/g, '')
        out.push(escapeXmlSpecialCharacters(cleaned))
      }
    } else {
      for (let i = 0; i < elements.length; i += 1) {
        appendXmlNode(elements[i], out, nextInsideDeletion, false)
      }
    }
  }

  if (!selfClosing && !omitUndefinedWrapper) {
    out.push(`</${name}>`)
  }
}

export function serializeXmlPart(
  rootNode: XmlJsonNode,
  declaration: Record<string, string> | null,
): string {
  const attrs = declaration ?? DEFAULT_DECLARATION
  let header = '<?xml'
  for (const [key, value] of Object.entries(attrs)) {
    header += ` ${key}="${escapeXmlSpecialCharacters(value)}"`
  }
  header += '?>'
  const out: string[] = [header]
  appendXmlNode(rootNode, out, false, true)
  return out.join('')
}

function detectImageTypeFromBytes(bytes: Uint8Array): string | null {
  if (bytes.length < 4) {
    return null
  }
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'png'
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpeg'
  }
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'gif'
  }
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'bmp'
  }
  if (
    bytes.length >= 12
    && bytes[0] === 0x52
    && bytes[1] === 0x49
    && bytes[2] === 0x46
    && bytes[3] === 0x46
    && bytes[8] === 0x57
    && bytes[9] === 0x45
    && bytes[10] === 0x42
    && bytes[11] === 0x50
  ) {
    return 'webp'
  }
  return null
}

function parseAttributes(rawAttrText: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const attrRegex = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let match: RegExpExecArray | null = attrRegex.exec(rawAttrText)
  while (match !== null) {
    attrs[match[1]] = match[2] ?? match[3] ?? ''
    match = attrRegex.exec(rawAttrText)
  }
  return attrs
}

function parseFlatOpcElements(xml: string, allowedTagNames: Set<string>): ParsedTagElement[] {
  const elements: ParsedTagElement[] = []
  const tagRegex = /<([A-Za-z_][\w:.-]*)\b([^>]*?)\/?>/g
  let match: RegExpExecArray | null = tagRegex.exec(xml)
  while (match !== null) {
    const tagName = match[1]
    if (allowedTagNames.has(tagName)) {
      elements.push({
        name: tagName,
        attributes: parseAttributes(match[2] ?? ''),
      })
    }
    match = tagRegex.exec(xml)
  }
  return elements
}

export function serializeSelfClosingElement(name: string, attributes: Record<string, string>): string {
  let out = `<${name}`
  for (const [key, value] of Object.entries(attributes)) {
    out += ` ${key}="${escapeOpcAttributeValue(value)}"`
  }
  out += '/>'
  return out
}

function findMaxRId(elements: ParsedTagElement[]): number {
  let maxId = 0
  for (let i = 0; i < elements.length; i += 1) {
    const id = elements[i].attributes.Id
    if (!id) {
      continue
    }
    const match = id.match(/^rId(\d+)$/)
    if (match) {
      maxId = Math.max(maxId, Number(match[1]))
    }
  }
  return maxId
}

function extractXmlDeclaration(xml: string): string {
  const match = xml.match(/^\s*(<\?xml\b[^?]*\?>)/)
  if (match) {
    return match[1]
  }
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
}

function reconcileDocumentRelationships(
  relsXml: string,
  hasFile: (filename: string) => boolean,
): string {
  if (!relsXml || !/<(?:\w+:)?Relationships\b/.test(relsXml)) {
    return relsXml
  }
  const elements = parseFlatOpcElements(relsXml, new Set(['Relationship']))
  let changed = false
  let maxId = findMaxRId(elements)
  let additions = ''
  for (const entry of MANAGED_DOCUMENT_PARTS) {
    if (!hasFile(entry.zipPath)) {
      continue
    }
    const exists = elements.some((el) => el.attributes.Type === entry.relationshipType)
    if (exists) {
      continue
    }
    maxId += 1
    additions += serializeSelfClosingElement('Relationship', {
      Id: `rId${maxId}`,
      Type: entry.relationshipType,
      Target: entry.relTarget,
    })
    changed = true
  }
  if (!changed) {
    return relsXml
  }
  return relsXml.replace(/<\/(?:\w+:)?Relationships>/, (closing) => `${additions}${closing}`)
}

export async function updateContentTypesInZip(
  zip: JSZip,
  media: Record<string, ArrayBuffer>,
  updatedDocs: Record<string, string | null>,
  fonts: Record<string, ArrayBuffer>,
  xmlFileOptions: { compression: 'DEFLATE' | 'STORE'; compressionOptions?: { level: number } },
): Promise<void> {
  const contentTypesPath = '[Content_Types].xml'
  const ctEntry = zip.file(contentTypesPath)
  if (!ctEntry) {
    throw new Error('updateContentTypes: [Content_Types].xml is missing from package')
  }
  const contentTypesXml = await readBoundedUtf8Entry(ctEntry)
  const parsedTypes = parseFlatOpcElements(contentTypesXml, new Set(['Default', 'Override']))

  const defaultMediaTypes = new Set<string>()
  const overridePartNames = new Set<string>()
  for (const el of parsedTypes) {
    if (el.name === 'Default' && el.attributes.Extension) {
      defaultMediaTypes.add(el.attributes.Extension.toLowerCase())
    } else if (el.name === 'Override' && el.attributes.PartName) {
      overridePartNames.add(escapeOpcAttributeValue(el.attributes.PartName))
    }
  }

  let typesString = ''
  const seenExts = new Set<string>()
  for (const mediaPath of Object.keys(media)) {
    const ext = getFileExtension(mediaPath)
    if (!ext || !IMAGE_EXTS.has(ext)) {
      continue
    }
    if (defaultMediaTypes.has(ext) || seenExts.has(ext)) {
      continue
    }
    typesString += serializeSelfClosingElement('Default', {
      Extension: ext,
      ContentType: `image/${MIME_TYPE_FOR_EXT[ext] ?? ext}`,
    })
    seenExts.add(ext)
  }

  for (const fontPath of Object.keys(fonts)) {
    const ext = getFileExtension(fontPath)
    if (!ext || !FONT_CONTENT_TYPES[ext]) {
      continue
    }
    if (defaultMediaTypes.has(ext) || seenExts.has(ext)) {
      continue
    }
    typesString += serializeSelfClosingElement('Default', {
      Extension: ext,
      ContentType: FONT_CONTENT_TYPES[ext],
    })
    seenExts.add(ext)
  }

  for (const [mediaPath, buffer] of Object.entries(media)) {
    if (getFileExtension(mediaPath) !== null) {
      continue
    }
    const detected = detectImageTypeFromBytes(new Uint8Array(buffer))
    if (!detected) {
      continue
    }
    const partName = `/${mediaPath}`
    const normalizedPartName = escapeOpcAttributeValue(partName)
    if (overridePartNames.has(normalizedPartName)) {
      continue
    }
    const contentType = `image/${MIME_TYPE_FOR_EXT[detected] ?? detected}`
    typesString += serializeSelfClosingElement('Override', {
      PartName: partName,
      ContentType: contentType,
    })
    overridePartNames.add(normalizedPartName)
  }

  const hasFile = (filename: string): boolean => {
    if (Object.prototype.hasOwnProperty.call(updatedDocs, filename)) {
      return updatedDocs[filename] !== null
    }
    return Boolean(zip.files[filename])
  }

  const optionalOverrides: Array<[string, string]> = [
    ['word/comments.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml'],
    ['word/commentsExtended.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtended+xml'],
    ['word/commentsIds.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.commentsIds+xml'],
    ['word/commentsExtensible.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtensible+xml'],
    ['word/footnotes.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml'],
    ['word/endnotes.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml'],
  ]
  for (const [zipPath, contentType] of optionalOverrides) {
    const partName = `/${zipPath}`
    const normalizedPartName = escapeOpcAttributeValue(partName)
    if (hasFile(zipPath) && !overridePartNames.has(normalizedPartName)) {
      typesString += serializeSelfClosingElement('Override', {
        PartName: partName,
        ContentType: contentType,
      })
      overridePartNames.add(normalizedPartName)
    }
  }

  for (const entry of MANAGED_DOCUMENT_PARTS) {
    const partName = `/${entry.zipPath}`
    const normalizedPartName = escapeOpcAttributeValue(partName)
    if (hasFile(entry.zipPath) && !overridePartNames.has(normalizedPartName)) {
      typesString += serializeSelfClosingElement('Override', {
        PartName: partName,
        ContentType: entry.contentType,
      })
      overridePartNames.add(normalizedPartName)
    }
  }

  const partNames = new Set<string>(Object.keys(updatedDocs))
  for (const key of Object.keys(zip.files)) {
    partNames.add(key)
  }

  for (const name of partNames) {
    if (/^customXml\/itemProps\d+\.xml$/i.test(name) && hasFile(name)) {
      const partName = `/${name}`
      const normalizedPartName = escapeOpcAttributeValue(partName)
      if (!overridePartNames.has(normalizedPartName)) {
        typesString += serializeSelfClosingElement('Override', {
          PartName: partName,
          ContentType: CUSTOM_XML_ITEM_PROPS_CONTENT_TYPE,
        })
        overridePartNames.add(normalizedPartName)
      }
    }
  }

  for (const name of partNames) {
    if (name.includes('.rels')) {
      continue
    }
    if (!name.includes('header') && !name.includes('footer')) {
      continue
    }
    const partName = `/${name}`
    const normalizedPartName = escapeOpcAttributeValue(partName)
    if (!overridePartNames.has(normalizedPartName)) {
      const kind = name.includes('header') ? 'header' : 'footer'
      typesString += serializeSelfClosingElement('Override', {
        PartName: partName,
        ContentType: `application/vnd.openxmlformats-officedocument.wordprocessingml.${kind}+xml`,
      })
      overridePartNames.add(normalizedPartName)
    }
  }

  const staleOverridePartNames: string[] = []
  for (const baseName of COMMENT_FILE_BASENAMES) {
    const zipPath = `word/${baseName}`
    if (!hasFile(zipPath)) {
      staleOverridePartNames.push(`/${zipPath}`)
    }
  }
  for (const el of parsedTypes) {
    if (el.name !== 'Override') {
      continue
    }
    if (el.attributes.ContentType !== CUSTOM_XML_ITEM_PROPS_CONTENT_TYPE) {
      continue
    }
    const partName = el.attributes.PartName
    if (typeof partName !== 'string' || !partName.startsWith('/')) {
      continue
    }
    if (!hasFile(partName.slice(1))) {
      staleOverridePartNames.push(partName)
    }
  }

  const beginningString = `<Types xmlns="${CONTENT_TYPES_NS}">`
  let updatedContentTypesXml = contentTypesXml.replace(
    beginningString,
    `${beginningString}${typesString}`,
  )
  for (const partName of staleOverridePartNames) {
    const escapedPartName = partName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const overrideRegex = new RegExp(`\\s*<Override[^>]*PartName="${escapedPartName}"[^>]*/>`, 'g')
    updatedContentTypesXml = updatedContentTypesXml.replace(overrideRegex, '')
    overridePartNames.delete(escapeOpcAttributeValue(partName))
  }

  let relationshipsXml = updatedDocs['word/_rels/document.xml.rels'] ?? undefined
  if (!relationshipsXml) {
    const relsEntry = zip.file('word/_rels/document.xml.rels')
    if (relsEntry) {
      relationshipsXml = await readBoundedUtf8Entry(relsEntry)
    }
  }

  if (relationshipsXml) {
    const rels = parseFlatOpcElements(relationshipsXml, new Set(['Relationship']))
    for (const rel of rels) {
      const type = rel.attributes.Type
      const target = rel.attributes.Target
      if (!type || !target) {
        continue
      }
      if (!type.includes('/header') && !type.includes('/footer')) {
        continue
      }
      let sanitized = target.replace(/^\.\//, '')
      if (sanitized.startsWith('../')) {
        sanitized = sanitized.slice(3)
      }
      if (sanitized.startsWith('/')) {
        sanitized = sanitized.slice(1)
      }
      const normalized = sanitized.startsWith('word/') ? sanitized : `word/${sanitized}`
      partNames.add(normalized)
    }
  }

  for (const name of partNames) {
    if (name.includes('.rels')) {
      continue
    }
    if (!name.includes('header') && !name.includes('footer')) {
      continue
    }
    const partName = `/${name}`
    const normalizedPartName = escapeOpcAttributeValue(partName)
    if (overridePartNames.has(normalizedPartName)) {
      continue
    }
    const kind = name.includes('header') ? 'header' : 'footer'
    const extendedDef = serializeSelfClosingElement('Override', {
      PartName: partName,
      ContentType: `application/vnd.openxmlformats-officedocument.wordprocessingml.${kind}+xml`,
    })
    updatedContentTypesXml = updatedContentTypesXml.replace('</Types>', `${extendedDef}</Types>`)
    overridePartNames.add(normalizedPartName)
  }

  if (relationshipsXml) {
    const reconciledRels = reconcileDocumentRelationships(relationshipsXml, hasFile)
    if (reconciledRels !== relationshipsXml) {
      zip.file('word/_rels/document.xml.rels', reconciledRels, xmlFileOptions)
    }
  }

  zip.file(contentTypesPath, updatedContentTypesXml, xmlFileOptions)
}

export async function syncPackageMetadataInZip(
  zip: JSZip,
  xmlFileOptions: { compression: 'DEFLATE' | 'STORE'; compressionOptions?: { level: number } },
): Promise<void> {
  const presentParts = new Set<string>()
  for (const entry of MANAGED_PACKAGE_PARTS) {
    if (zip.files[entry.zipPath]) {
      presentParts.add(entry.zipPath)
    }
  }

  const ctEntry = zip.file('[Content_Types].xml')
  if (!ctEntry) {
    throw new Error('syncPackageMetadata: [Content_Types].xml is missing from the package.')
  }
  const rawContentTypes = await readBoundedUtf8Entry(ctEntry)
  if (!/<(?:\w+:)?Types\b/.test(rawContentTypes)) {
    throw new Error('syncPackageMetadata: [Content_Types].xml does not contain a <Types> root element.')
  }

  const ctElements = parseFlatOpcElements(rawContentTypes, new Set(['Default', 'Override']))
  const managedByPartName = new Map<string, (typeof MANAGED_PACKAGE_PARTS)[number]>()
  for (const entry of MANAGED_PACKAGE_PARTS) {
    managedByPartName.set(`/${entry.zipPath}`, entry)
  }

  const seenManagedOverrides = new Set<string>()
  const nextCtElements: ParsedTagElement[] = []
  for (const el of ctElements) {
    if (el.name !== 'Override') {
      nextCtElements.push(el)
      continue
    }
    const partName = el.attributes.PartName
    const managed = partName ? managedByPartName.get(partName) : undefined
    if (!managed) {
      nextCtElements.push(el)
      continue
    }
    if (!presentParts.has(managed.zipPath)) {
      continue
    }
    if (seenManagedOverrides.has(partName)) {
      continue
    }
    seenManagedOverrides.add(partName)
    nextCtElements.push({
      name: 'Override',
      attributes: {
        ...el.attributes,
        PartName: partName,
        ContentType: managed.contentType,
      },
    })
  }
  for (const [partName, entry] of managedByPartName) {
    if (presentParts.has(entry.zipPath) && !seenManagedOverrides.has(partName)) {
      nextCtElements.push({
        name: 'Override',
        attributes: {
          PartName: partName,
          ContentType: entry.contentType,
        },
      })
    }
  }

  const ctDecl = extractXmlDeclaration(rawContentTypes)
  const serializedCt =
    `${ctDecl}<Types xmlns="${CONTENT_TYPES_NS}">`
    + nextCtElements.map((el) => serializeSelfClosingElement(el.name, el.attributes)).join('')
    + '</Types>'
  zip.file('[Content_Types].xml', serializedCt, xmlFileOptions)

  const relsEntry = zip.file('_rels/.rels')
  const rawRels = relsEntry ? await readBoundedUtf8Entry(relsEntry) : null
  const relsDecl = rawRels ? extractXmlDeclaration(rawRels) : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  const relElements = rawRels && /<(?:\w+:)?Relationships\b/.test(rawRels)
    ? parseFlatOpcElements(rawRels, new Set(['Relationship']))
    : []

  const managedByType = new Map<string, (typeof MANAGED_PACKAGE_PARTS)[number]>()
  for (const entry of MANAGED_PACKAGE_PARTS) {
    managedByType.set(entry.relationshipType, entry)
  }

  let maxRId = findMaxRId(relElements)
  const seenManagedRels = new Set<string>()
  const nextRelElements: ParsedTagElement[] = []
  for (const el of relElements) {
    const relType = el.attributes.Type
    const managed = relType ? managedByType.get(relType) : undefined
    if (!managed) {
      nextRelElements.push(el)
      continue
    }
    if (!presentParts.has(managed.zipPath)) {
      continue
    }
    if (seenManagedRels.has(relType)) {
      continue
    }
    seenManagedRels.add(relType)
    nextRelElements.push({
      name: 'Relationship',
      attributes: {
        ...el.attributes,
        Target: managed.zipPath,
      },
    })
  }
  for (const [relType, entry] of managedByType) {
    if (presentParts.has(entry.zipPath) && !seenManagedRels.has(relType)) {
      maxRId += 1
      nextRelElements.push({
        name: 'Relationship',
        attributes: {
          Id: `rId${maxRId}`,
          Type: relType,
          Target: entry.zipPath,
        },
      })
    }
  }

  const serializedRels =
    `${relsDecl}<Relationships xmlns="${RELATIONSHIPS_NS}">`
    + nextRelElements.map((el) => serializeSelfClosingElement(el.name, el.attributes)).join('')
    + '</Relationships>'
  zip.file('_rels/.rels', serializedRels, xmlFileOptions)
}

function preserveExistingEntryCompression(zip: JSZip): void {
  zip.forEach((_relativePath, zipEntry) => {
    const internal = zipEntry as unknown as JsZipInternalEntry
    if (internal.dir) {
      return
    }
    const magic = internal._data?.compression?.magic
    if (magic === '\x00\x00') {
      internal.options.compression = 'STORE'
    } else if (magic === '\x08\x00') {
      internal.options.compression = 'DEFLATE'
    }
  })
}

export async function handleExportRequest(request: WordExportWorkerRequest): Promise<ArrayBuffer> {
  const stripSdSpaceSet = new Set(request.stripSdSpacePaths)
  const updatedDocs: Record<string, string | null> = { ...request.rawUpdatedDocs }

  for (const [partPath, rootNode] of Object.entries(request.xmlParts)) {
    let xml = serializeXmlPart(rootNode, request.declaration)
    if (stripSdSpaceSet.has(partPath)) {
      xml = xml.replace(/\[\[sdspace\]\]/g, '')
    }
    if (
      partPath === 'word/settings.xml'
      && request.stripAttachedTemplateOnSettings
      && /<\w+:attachedTemplate\b/i.test(xml)
    ) {
      xml = xml.replace(/<\w+:attachedTemplate\b[^>]*\/?>/gi, '')
    }
    updatedDocs[partPath] = xml
  }

  const xmlCompression = request.compression
  const xmlFileOptions = xmlCompression === 'DEFLATE'
    ? { compression: 'DEFLATE' as const, compressionOptions: { level: 6 } }
    : { compression: 'STORE' as const }

  let zip: JSZip
  if (request.originalDocxBuffer) {
    if (request.originalDocxBuffer.byteLength > MAX_DOCX_INPUT_BYTES) {
      throw new Error(
        `DOCX input exceeds maximum allowed size (${request.originalDocxBuffer.byteLength} > ${MAX_DOCX_INPUT_BYTES} bytes)`,
      )
    }
    zip = await JSZip.loadAsync(request.originalDocxBuffer)
    const entryCount = Object.keys(zip.files).length
    if (entryCount > MAX_ZIP_ENTRIES) {
      throw new Error(
        `DOCX archive exceeds maximum allowed entry count (${entryCount} > ${MAX_ZIP_ENTRIES})`,
      )
    }
    // Keep untouched original entries in their existing compressed stream so
    // JSZip passes compressedContent through without decompressing or recompressing.
    preserveExistingEntryCompression(zip)
  } else if (Array.isArray(request.baseDocxEntries)) {
    if (request.baseDocxEntries.length > MAX_ZIP_ENTRIES) {
      throw new Error(
        `DOCX base entries exceed maximum allowed entry count (${request.baseDocxEntries.length} > ${MAX_ZIP_ENTRIES})`,
      )
    }
    zip = new JSZip()
    for (const entry of request.baseDocxEntries) {
      const options = isPrecompressedMediaPath(entry.name)
        ? { compression: 'STORE' as const }
        : xmlFileOptions
      zip.file(entry.name, entry.content, options)
    }
  } else {
    throw new Error('DOCX worker export requires either originalDocxBuffer or baseDocxEntries')
  }

  for (const [key, value] of Object.entries(updatedDocs)) {
    if (value === null) {
      zip.remove(key)
    } else {
      zip.file(key, value, xmlFileOptions)
    }
  }

  for (const [mediaPath, mediaBuffer] of Object.entries(request.media)) {
    const mediaOptions = isPrecompressedMediaPath(mediaPath)
      ? { compression: 'STORE' as const }
      : xmlFileOptions
    zip.file(mediaPath, mediaBuffer, mediaOptions)
  }

  for (const [fontPath, fontBuffer] of Object.entries(request.fonts)) {
    if (request.originalDocxBuffer && zip.files[fontPath]) {
      continue
    }
    const fontOptions = isPrecompressedMediaPath(fontPath)
      ? { compression: 'STORE' as const }
      : xmlFileOptions
    zip.file(fontPath, fontBuffer, fontOptions)
  }

  await updateContentTypesInZip(zip, request.media, updatedDocs, request.fonts, xmlFileOptions)
  await syncPackageMetadataInZip(zip, xmlFileOptions)

  return await zip.generateAsync({
    type: 'arraybuffer',
    mimeType: DOCX_MIME,
    compression: xmlCompression,
    compressionOptions: xmlCompression === 'DEFLATE' ? { level: 6 } : undefined,
  })
}

if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
  const workerScope = self as unknown as {
    onmessage: ((event: MessageEvent<WordExportWorkerRequest>) => void) | null
    postMessage: (message: WordExportWorkerResponse, transfer?: Transferable[]) => void
  }

  workerScope.onmessage = (event: MessageEvent<WordExportWorkerRequest>) => {
    const request = event.data
    handleExportRequest(request).then(
      (buffer) => {
        workerScope.postMessage({ id: request.id, ok: true, buffer }, [buffer])
      },
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        workerScope.postMessage({ id: request.id, ok: false, error: message })
      },
    )
  }
}
