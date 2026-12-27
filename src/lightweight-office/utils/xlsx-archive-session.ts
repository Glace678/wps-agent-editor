import JSZip from 'jszip'

const XML_ENTITY_PATTERN = /&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g
const ATTR_REL_ID_PATTERN = /(?:^|\s)(?:[A-Za-z_][\w.-]*:)?id\s*=\s*(?:"([^"]*)"|'([^']*)')/
const ATTR_ID_PATTERN = /(?:^|\s)Id\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_TARGET_PATTERN = /(?:^|\s)Target\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_TYPE_PATTERN = /(?:^|\s)Type\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_TARGET_MODE_PATTERN = /(?:^|\s)TargetMode\s*=\s*(?:"([^"]*)"|'([^']*)')/i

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

function extractAttr(attrs: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(attrs)
  if (!match) return undefined
  return decodeXmlEntities(match[1] ?? match[2] ?? '')
}

export type OpcRelationship = {
  id: string
  target: string
  type: string
  external: boolean
}

export function resolveOpcPath(baseFile: string, target: string): string {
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

export function toRelsPath(partPath: string): string {
  const normalized = partPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const slashIndex = normalized.lastIndexOf('/')
  if (slashIndex < 0) return `_rels/${normalized}.rels`
  return `${normalized.slice(0, slashIndex)}/_rels/${normalized.slice(slashIndex + 1)}.rels`
}

export function parseRelationshipsXml(xml: string): OpcRelationship[] {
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

/**
 * Shared lazy JSZip archive session for a single XLSX import or export call.
 *
 * - Opens `JSZip.loadAsync(buffer)` lazily on first access and deduplicates
 *   concurrent callers (e.g. parallel chart scanning and metadata extraction).
 * - Resolves `xl/workbook.xml` and `xl/_rels/workbook.xml.rels` sheet paths once.
 * - Caches read-only XML strings per ZIP entry during import so worksheet XML
 *   is decompressed at most once across validation, auto-filter, and comment helpers.
 * - Releases all cached XML strings and the JSZip handle in `dispose()`.
 */
export class XlsxArchiveSession {
  private buffer: ArrayBuffer | null
  private zipPromise: Promise<JSZip> | null = null
  private zip: JSZip | null = null
  private textCache = new Map<string, Promise<string | null>>()
  private lowerPathIndex: Map<string, string> | null = null
  private sheetPathsPromise: Promise<readonly string[]> | null = null
  private disposed = false

  constructor(buffer: ArrayBuffer) {
    this.buffer = buffer
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  async getZip(): Promise<JSZip> {
    if (this.disposed || !this.buffer) {
      throw new Error('XlsxArchiveSession has been disposed')
    }
    if (this.zip) return this.zip
    if (!this.zipPromise) {
      const sourceBuffer = this.buffer
      this.zipPromise = JSZip.loadAsync(sourceBuffer).then(
        (loaded) => {
          if (!this.disposed) {
            this.zip = loaded
          }
          return loaded
        },
        (error) => {
          this.zipPromise = null
          throw error
        },
      )
    }
    return this.zipPromise
  }

  private resolveEntryKey(zip: JSZip, rawPath: string): string | null {
    const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+/, '')
    if (!normalized) return null
    const direct = zip.file(normalized)
    if (direct && !direct.dir) return normalized
    if (!this.lowerPathIndex) {
      const index = new Map<string, string>()
      for (const [key, entry] of Object.entries(zip.files)) {
        if (entry.dir) continue
        const normalizedKey = key.replace(/\\/g, '/').replace(/^\/+/, '')
        index.set(normalizedKey.toLowerCase(), key)
      }
      if (!this.disposed) {
        this.lowerPathIndex = index
      } else {
        return index.get(normalized.toLowerCase()) ?? null
      }
    }
    return this.lowerPathIndex.get(normalized.toLowerCase()) ?? null
  }

  async readText(path: string): Promise<string | null> {
    if (this.disposed) {
      throw new Error('XlsxArchiveSession has been disposed')
    }
    const zip = await this.getZip()
    if (this.disposed) {
      throw new Error('XlsxArchiveSession has been disposed')
    }
    const entryKey = this.resolveEntryKey(zip, path)
    if (!entryKey) return null
    const cached = this.textCache.get(entryKey)
    if (cached) return cached
    const entry = zip.file(entryKey)
    if (!entry) return null
    const promise = entry.async('string').then(
      (text) => text,
      (error) => {
        this.textCache.delete(entryKey)
        throw error
      },
    )
    if (!this.disposed) {
      this.textCache.set(entryKey, promise)
    }
    return promise
  }

  async getWorksheetPaths(): Promise<readonly string[]> {
    if (this.disposed) {
      throw new Error('XlsxArchiveSession has been disposed')
    }
    if (!this.sheetPathsPromise) {
      const promise = this.resolveWorksheetPaths().catch((error) => {
        this.sheetPathsPromise = null
        throw error
      })
      if (!this.disposed) {
        this.sheetPathsPromise = promise
      }
      return promise
    }
    return this.sheetPathsPromise
  }

  private async resolveWorksheetPaths(): Promise<readonly string[]> {
    const zip = await this.getZip()
    const [workbookXml, workbookRelsXml] = await Promise.all([
      this.readText('xl/workbook.xml'),
      this.readText('xl/_rels/workbook.xml.rels'),
    ])
    if (!workbookXml || !workbookRelsXml) return []

    const workbookTargetById = new Map<string, string>()
    for (const rel of parseRelationshipsXml(workbookRelsXml)) {
      if (rel.external) continue
      let targetPath = resolveOpcPath('xl/workbook.xml', rel.target)
      if (!this.resolveEntryKey(zip, targetPath)) {
        const stripped = rel.target.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '')
        if (stripped.startsWith('xl/') && this.resolveEntryKey(zip, stripped)) {
          targetPath = stripped
        }
      }
      workbookTargetById.set(rel.id, targetPath)
    }

    const sheetRelIds = parseWorkbookSheetRelIds(workbookXml)
    return sheetRelIds.map((relId) => (relId ? (workbookTargetById.get(relId) ?? '') : ''))
  }

  async readWorksheetXml(sheetIndex: number): Promise<string | null> {
    const sheetPaths = await this.getWorksheetPaths()
    const primaryPath = sheetPaths[sheetIndex]
    if (primaryPath) {
      const primaryXml = await this.readText(primaryPath)
      if (primaryXml !== null) return primaryXml
    }
    return this.readText(`xl/worksheets/sheet${sheetIndex + 1}.xml`)
  }

  dispose(): void {
    this.disposed = true
    this.buffer = null
    this.zipPromise = null
    this.zip = null
    this.textCache.clear()
    this.lowerPathIndex = null
    this.sheetPathsPromise = null
  }
}
