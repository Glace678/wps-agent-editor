import {
  buildTextIndex,
  type PresentationData,
  type SlideData,
  type TextIndexEntry,
} from '@aiden0z/pptx-renderer'
import type { PresentationSlideText } from '@/types/presentation'
import { MAX_OUTLINE_SLIDES, NON_EDITABLE_PLACEHOLDER_TYPES } from './presentation-viewer-constants'

interface PresentationOutlineSlide {
  title: string
  body: string
}

interface OutlineTextEntry {
  text: string
  isTitle: boolean
}

interface PlaceholderRef {
  type?: string
  idx?: number
}

interface PlaceholderLookupSource {
  readonly placeholders: ReadonlyArray<{ node: SafeXmlLikeNode }>
}

interface SafeXmlLikeNode {
  child(localName: string): SafeXmlLikeNode
  attr(name: string): string | undefined
  exists(): boolean
}

const TITLE_PLACEHOLDER_TYPES = new Set(['title', 'ctrTitle'])
const NV_PR_CONTAINERS = ['nvSpPr', 'nvPicPr', 'nvGrpSpPr', 'nvGraphicFramePr', 'nvCxnSpPr'] as const

const XML_ENTITY_MAP: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

export function parseOutlineSlides(outline: string): PresentationSlideText[] {
  const slides: PresentationSlideText[] = []
  let current: PresentationSlideText | null = null

  for (const rawLine of outline.replace(/\r\n?/g, '\n').split('\n')) {
    if (!rawLine.trim()) continue
    const trimmed = rawLine.trim()
    const isBody = /^\s+/.test(rawLine) || /^[-*+]\s+/.test(trimmed)
    const value = trimmed.replace(/^#{1,6}\s+/, '').replace(/^[-*+]\s+/, '').trim()
    if (!value) continue

    if (!isBody || !current) {
      current = { title: value, body: '' }
      slides.push(current)
      if (slides.length >= MAX_OUTLINE_SLIDES) break
    } else {
      current.body = current.body ? `${current.body}\n${value}` : value
    }
  }
  return slides
}

function normalizeOutlineText(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
}

function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : match
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : match
    }
    return XML_ENTITY_MAP[entity] ?? match
  })
}

function getLocalName(tagName: string): string {
  const colon = tagName.indexOf(':')
  return colon >= 0 ? tagName.slice(colon + 1) : tagName
}

function parsePlaceholderAttrs(attrSlice: string): PlaceholderRef {
  let type: string | undefined
  let idx: number | undefined
  const attrPattern = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let match: RegExpExecArray | null
  while ((match = attrPattern.exec(attrSlice)) !== null) {
    const attrName = getLocalName(match[1])
    const attrVal = decodeXmlEntities(match[2] ?? match[3] ?? '')
    if (attrName === 'type') {
      if (attrVal) type = attrVal
    } else if (attrName === 'idx') {
      const parsed = Number(attrVal)
      if (!Number.isNaN(parsed)) idx = parsed
    }
  }
  return { type, idx }
}

function readPlaceholderFromXmlNode(node: SafeXmlLikeNode): PlaceholderRef {
  for (const container of NV_PR_CONTAINERS) {
    const nv = node.child(container)
    if (!nv.exists()) continue
    const ph = nv.child('nvPr').child('ph')
    if (!ph.exists()) continue
    const type = ph.attr('type') || undefined
    const rawIdx = ph.attr('idx')
    const parsedIdx = rawIdx !== undefined ? Number(rawIdx) : undefined
    return {
      type,
      idx: parsedIdx !== undefined && !Number.isNaN(parsedIdx) ? parsedIdx : undefined,
    }
  }
  return {}
}

function buildPlaceholderIdxTypeMap(
  entries: ReadonlyArray<{ node: SafeXmlLikeNode }>,
): Map<number, string | undefined> {
  const byIdx = new Map<number, string | undefined>()
  // Match pptx-renderer's findPlaceholder precedence when type is omitted:
  // an entry with matching idx and omitted type takes precedence over typed entries
  // (leaving type undefined so lookup can continue to master).
  for (const entry of entries) {
    const ph = readPlaceholderFromXmlNode(entry.node)
    if (ph.idx !== undefined && ph.type === undefined && !byIdx.has(ph.idx)) {
      byIdx.set(ph.idx, undefined)
    }
  }
  for (const entry of entries) {
    const ph = readPlaceholderFromXmlNode(entry.node)
    if (ph.idx !== undefined && !byIdx.has(ph.idx)) {
      byIdx.set(ph.idx, ph.type)
    }
  }
  return byIdx
}

function createPlaceholderResolver(presentation: PresentationData) {
  const layoutCache = new Map<string, Map<number, string | undefined>>()
  const masterCache = new Map<string, Map<number, string | undefined>>()

  const getLayoutMap = (layoutKey: string): Map<number, string | undefined> | undefined => {
    let cached = layoutCache.get(layoutKey)
    if (cached) return cached
    const layout = presentation.layouts.get(layoutKey) as PlaceholderLookupSource | undefined
    if (!layout) return undefined
    cached = buildPlaceholderIdxTypeMap(layout.placeholders)
    layoutCache.set(layoutKey, cached)
    return cached
  }

  const getMasterMap = (masterKey: string): Map<number, string | undefined> | undefined => {
    let cached = masterCache.get(masterKey)
    if (cached) return cached
    const master = presentation.masters.get(masterKey)
    if (!master) return undefined
    const entries: ReadonlyArray<{ node: SafeXmlLikeNode }> =
      master.placeholderEntries ?? master.placeholders.map((node) => ({ node }))
    cached = buildPlaceholderIdxTypeMap(entries)
    masterCache.set(masterKey, cached)
    return cached
  }

  return (slide: SlideData, placeholder: PlaceholderRef | null): string | undefined => {
    if (!placeholder) return undefined
    if (placeholder.type) return placeholder.type
    if (placeholder.idx === undefined) return undefined

    const layoutKey = presentation.slideToLayout.get(slide.index) || slide.layoutIndex
    if (layoutKey) {
      const layoutMap = getLayoutMap(layoutKey)
      const layoutType = layoutMap?.get(placeholder.idx)
      if (layoutType) return layoutType

      const masterKey = presentation.layoutToMaster.get(layoutKey)
      if (masterKey) {
        const masterMap = getMasterMap(masterKey)
        const masterType = masterMap?.get(placeholder.idx)
        if (masterType) return masterType
      }
    }
    return undefined
  }
}

function findTagEnd(xml: string, start: number): number {
  let quote: string | null = null
  for (let i = start; i < xml.length; i++) {
    const ch = xml[i]
    if (quote) {
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '>') {
      return i
    }
  }
  return -1
}

function isRelevantChild(parent: string | undefined, child: string, depth: number): boolean {
  if (depth === 0) return true
  if (depth === 1) return child === 'cSld'
  if (depth === 2) return parent === 'cSld' && child === 'spTree'
  switch (parent) {
    case 'spTree':
      return child === 'sp' || child === 'cxnSp' || child === 'grpSp' || child === 'graphicFrame'
    case 'grpSp':
      return (
        child === 'nvGrpSpPr'
        || child === 'sp'
        || child === 'cxnSp'
        || child === 'grpSp'
        || child === 'graphicFrame'
      )
    case 'sp':
      return child === 'nvSpPr' || child === 'txBody'
    case 'cxnSp':
      return child === 'nvCxnSpPr' || child === 'txBody'
    case 'graphicFrame':
      return child === 'nvGraphicFramePr' || child === 'graphic'
    case 'nvSpPr':
    case 'nvCxnSpPr':
    case 'nvGrpSpPr':
    case 'nvGraphicFramePr':
      return child === 'nvPr'
    case 'nvPr':
      return child === 'ph'
    case 'graphic':
      return child === 'graphicData'
    case 'graphicData':
      return child === 'tbl'
    case 'tbl':
      return child === 'tr'
    case 'tr':
      return child === 'tc'
    case 'tc':
      return child === 'txBody'
    case 'txBody':
      return child === 'p'
    case 'p':
      return child === 'r' || child === 'fld' || child === 'br' || child === 'tab'
    case 'r':
    case 'fld':
      return child === 't'
    default:
      return false
  }
}

interface ShapeFrame {
  kind: 'shape'
  isTopLevel: boolean
  placeholder: PlaceholderRef | null
  paragraphs: string[]
}

interface GroupFrame {
  kind: 'group'
  excluded: boolean
}

interface GraphicFrameState {
  kind: 'graphicFrame'
  placeholder: PlaceholderRef | null
  cellTexts: string[]
}

interface TableCellFrame {
  kind: 'tc'
  paragraphs: string[]
}

type NodeFrame = ShapeFrame | GroupFrame | GraphicFrameState | TableCellFrame

function extractEntriesFromSourceXml(
  sourceXml: string,
  slide: SlideData,
  resolvePlaceholderType: (slide: SlideData, placeholder: PlaceholderRef | null) => string | undefined,
): OutlineTextEntry[] {
  const entries: OutlineTextEntry[] = []
  const tagStack: string[] = []
  const nodeStack: NodeFrame[] = []
  let excludedGroupDepth = 0
  let skipDepth = 0
  const textState: {
    currentParagraph: string[] | null
    runCapturedFirstT: boolean
    capturingText: boolean
  } = {
    currentParagraph: null,
    runCapturedFirstT: false,
    capturingText: false,
  }
  let pos = 0

  const handleOpen = (localName: string, attrSlice: string) => {
    const parent = tagStack[tagStack.length - 1]
    if (localName === 'sp' || localName === 'cxnSp') {
      nodeStack.push({
        kind: 'shape',
        isTopLevel: parent === 'spTree',
        placeholder: null,
        paragraphs: [],
      })
    } else if (localName === 'grpSp') {
      nodeStack.push({ kind: 'group', excluded: false })
    } else if (localName === 'graphicFrame') {
      nodeStack.push({ kind: 'graphicFrame', placeholder: null, cellTexts: [] })
    } else if (localName === 'tc') {
      nodeStack.push({ kind: 'tc', paragraphs: [] })
    } else if (localName === 'ph') {
      const ref = parsePlaceholderAttrs(attrSlice)
      const owner = nodeStack[nodeStack.length - 1]
      if (owner && (owner.kind === 'shape' || owner.kind === 'graphicFrame')) {
        owner.placeholder = ref
      } else if (owner && owner.kind === 'group') {
        const resolved = resolvePlaceholderType(slide, ref)
        if (resolved && NON_EDITABLE_PLACEHOLDER_TYPES.has(resolved) && !owner.excluded) {
          owner.excluded = true
          excludedGroupDepth++
        }
      }
    } else if (localName === 'p') {
      textState.currentParagraph = []
    } else if (localName === 'r' || localName === 'fld') {
      textState.runCapturedFirstT = false
    } else if (localName === 'br') {
      textState.currentParagraph?.push('\n')
    } else if (localName === 'tab') {
      textState.currentParagraph?.push('\t')
    } else if (localName === 't' && !textState.runCapturedFirstT) {
      textState.runCapturedFirstT = true
      textState.capturingText = true
    }
  }

  const handleClose = (localName: string) => {
    if (localName === 't') {
      textState.capturingText = false
    } else if (localName === 'p') {
      if (textState.currentParagraph !== null) {
        const owner = nodeStack[nodeStack.length - 1]
        if (owner && (owner.kind === 'shape' || owner.kind === 'tc')) {
          owner.paragraphs.push(textState.currentParagraph.join(''))
        }
        textState.currentParagraph = null
      }
    } else if (localName === 'tc') {
      const cell = nodeStack.pop()
      const frame = nodeStack[nodeStack.length - 1]
      if (cell?.kind === 'tc' && frame?.kind === 'graphicFrame') {
        frame.cellTexts.push(cell.paragraphs.join('\n'))
      }
    } else if (localName === 'sp' || localName === 'cxnSp') {
      const shape = nodeStack.pop()
      if (shape?.kind === 'shape' && excludedGroupDepth === 0) {
        const resolvedType = resolvePlaceholderType(slide, shape.placeholder)
        if (!resolvedType || !NON_EDITABLE_PLACEHOLDER_TYPES.has(resolvedType)) {
          const text = normalizeOutlineText(shape.paragraphs.join('\n'))
          if (text) {
            entries.push({
              text,
              isTitle: shape.isTopLevel && Boolean(resolvedType && TITLE_PLACEHOLDER_TYPES.has(resolvedType)),
            })
          }
        }
      }
    } else if (localName === 'graphicFrame') {
      const frame = nodeStack.pop()
      if (frame?.kind === 'graphicFrame' && excludedGroupDepth === 0) {
        const resolvedType = resolvePlaceholderType(slide, frame.placeholder)
        if (!resolvedType || !NON_EDITABLE_PLACEHOLDER_TYPES.has(resolvedType)) {
          for (const rawCellText of frame.cellTexts) {
            const text = normalizeOutlineText(rawCellText)
            if (text) {
              entries.push({ text, isTitle: false })
            }
          }
        }
      }
    } else if (localName === 'grpSp') {
      const group = nodeStack.pop()
      if (group?.kind === 'group' && group.excluded) {
        excludedGroupDepth = Math.max(0, excludedGroupDepth - 1)
      }
    }
  }

  while (pos < sourceXml.length) {
    const lt = sourceXml.indexOf('<', pos)
    if (lt < 0) {
      if (textState.capturingText && textState.currentParagraph) {
        textState.currentParagraph.push(decodeXmlEntities(sourceXml.slice(pos)))
      }
      break
    }

    if (textState.capturingText && textState.currentParagraph && lt > pos) {
      textState.currentParagraph.push(decodeXmlEntities(sourceXml.slice(pos, lt)))
    }

    if (sourceXml.startsWith('<!--', lt)) {
      const end = sourceXml.indexOf('-->', lt + 4)
      if (end < 0) break
      pos = end + 3
      continue
    }

    if (sourceXml.startsWith('<![CDATA[', lt)) {
      const end = sourceXml.indexOf(']]>', lt + 9)
      if (end < 0) break
      if (textState.capturingText && textState.currentParagraph) {
        textState.currentParagraph.push(sourceXml.slice(lt + 9, end))
      }
      pos = end + 3
      continue
    }

    if (sourceXml.startsWith('<?', lt)) {
      const end = sourceXml.indexOf('?>', lt + 2)
      if (end < 0) break
      pos = end + 2
      continue
    }

    if (sourceXml.startsWith('<!', lt)) {
      const end = sourceXml.indexOf('>', lt + 2)
      if (end < 0) break
      pos = end + 1
      continue
    }

    const gt = findTagEnd(sourceXml, lt + 1)
    if (gt < 0) break

    if (sourceXml[lt + 1] === '/') {
      if (skipDepth > 0) {
        skipDepth--
      } else {
        const closed = tagStack.pop()
        if (closed) handleClose(closed)
      }
      pos = gt + 1
      continue
    }

    const selfClosing = sourceXml[gt - 1] === '/'
    if (skipDepth > 0) {
      if (!selfClosing) skipDepth++
      pos = gt + 1
      continue
    }

    const contentEnd = selfClosing ? gt - 1 : gt
    let nameEnd = lt + 1
    while (nameEnd < contentEnd) {
      const ch = sourceXml.charCodeAt(nameEnd)
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13) break
      nameEnd++
    }
    const localName = getLocalName(sourceXml.slice(lt + 1, nameEnd))
    const parent = tagStack[tagStack.length - 1]

    if (!isRelevantChild(parent, localName, tagStack.length)) {
      if (!selfClosing) skipDepth = 1
      pos = gt + 1
      continue
    }

    const attrSlice = localName === 'ph' ? sourceXml.slice(nameEnd, contentEnd) : ''
    handleOpen(localName, attrSlice)
    if (selfClosing) {
      handleClose(localName)
    } else {
      tagStack.push(localName)
    }
    pos = gt + 1
  }

  return entries
}

function outlineSlideFromEntries(entries: OutlineTextEntry[]): PresentationOutlineSlide {
  const titleEntry = entries.find((entry) => entry.isTitle)
  if (titleEntry) {
    return {
      title: titleEntry.text.replace(/\n+/g, ' '),
      body: entries
        .filter((entry) => entry !== titleEntry)
        .map((entry) => entry.text)
        .join('\n'),
    }
  }

  const [fallbackTitleEntry, ...remainingEntries] = entries
  const [title = '', ...fallbackBody] = fallbackTitleEntry?.text.split('\n') ?? []
  return {
    title,
    body: [...fallbackBody, ...remainingEntries.map((entry) => entry.text)]
      .filter(Boolean)
      .join('\n'),
  }
}

function buildMaterializedSlideOutline(
  presentation: PresentationData,
  slide: SlideData,
  slideIndex: number,
): PresentationOutlineSlide {
  const slides: PresentationData['slides'] = []
  slides[slideIndex] = slide
  const indexedEntries: TextIndexEntry[] = buildTextIndex({ ...presentation, slides })
  const slidePathPrefix = `slides/${slideIndex}/nodes/`
  const titleNodeIds = new Set(
    slide.nodes
      .filter((node) => TITLE_PLACEHOLDER_TYPES.has(node.placeholder?.type ?? ''))
      .map((node) => node.id),
  )
  const excludedNodeIds = new Set(
    slide.nodes
      .filter((node) => NON_EDITABLE_PLACEHOLDER_TYPES.has(node.placeholder?.type ?? ''))
      .map((node) => node.id),
  )
  const entries = indexedEntries
    .filter((entry) => (
      entry.nodePath.startsWith(slidePathPrefix)
      && !excludedNodeIds.has(entry.nodeId)
    ))
    .map((entry) => ({ ...entry, text: normalizeOutlineText(entry.text) }))
    .filter((entry) => entry.text)

  const titleEntry = entries.find((entry) => titleNodeIds.has(entry.nodeId))
  if (titleEntry) {
    return {
      title: titleEntry.text.replace(/\n+/g, ' '),
      body: entries
        .filter((entry) => entry.nodePath !== titleEntry.nodePath)
        .map((entry) => entry.text)
        .join('\n'),
    }
  }

  const [fallbackTitleEntry, ...remainingEntries] = entries
  const [title = '', ...fallbackBody] = fallbackTitleEntry?.text.split('\n') ?? []
  return {
    title,
    body: [...fallbackBody, ...remainingEntries.map((entry) => entry.text)]
      .filter(Boolean)
      .join('\n'),
  }
}

export function buildPresentationOutline(presentation: PresentationData | null): PresentationOutlineSlide[] {
  if (!presentation) return []

  try {
    const resolvePlaceholderType = createPlaceholderResolver(presentation)

    return presentation.slides.map((slide, slideIndex) => {
      if (slide.nodesMaterialized !== true && typeof slide.sourceXml === 'string') {
        const entries = extractEntriesFromSourceXml(slide.sourceXml, slide, resolvePlaceholderType)
        return outlineSlideFromEntries(entries)
      }
      return buildMaterializedSlideOutline(presentation, slide, slideIndex)
    })
  } catch (error) {
    console.warn('[PresentationViewer] Unable to build presentation outline:', error)
    return presentation.slides.map(() => ({ title: '', body: '' }))
  }
}

export function mainSlideElement(host: HTMLElement | null): HTMLElement | null {
  const wrapper = host?.firstElementChild
  const slide = wrapper?.firstElementChild
  return slide instanceof HTMLElement ? slide : null
}
