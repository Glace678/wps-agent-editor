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
const MATH_CONTAINER_TAGS = new Set(['m', 'oMathPara', 'oMath'])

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

function parseAttrValue(attrSlice: string, targetLocalName: string): string | undefined {
  const attrPattern = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let match: RegExpExecArray | null
  while ((match = attrPattern.exec(attrSlice)) !== null) {
    if (getLocalName(match[1]) === targetLocalName) {
      return decodeXmlEntities(match[2] ?? match[3] ?? '')
    }
  }
  return undefined
}

function getPartDir(partPath: string): string {
  if (!partPath) return ''
  const idx = partPath.lastIndexOf('/')
  return idx >= 0 ? partPath.substring(0, idx) : ''
}

function decodePartSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

function resolveRelativePartPath(baseDir: string, target: string): string {
  const queryOrHash = target.search(/[?#]/)
  const cleanTarget = queryOrHash >= 0 ? target.slice(0, queryOrHash) : target
  if (cleanTarget.startsWith('/')) {
    return cleanTarget.slice(1).replace(/\\/g, '/').split('/').map(decodePartSegment).join('/')
  }
  const baseParts = baseDir.replace(/\\/g, '/').split('/').filter(Boolean)
  const targetParts = cleanTarget.replace(/\\/g, '/').split('/').filter(Boolean).map(decodePartSegment)
  const resolved = [...baseParts]
  for (const part of targetParts) {
    if (part === '..') resolved.pop()
    else if (part !== '.') resolved.push(part)
  }
  return resolved.join('/')
}

function resolveDiagramDrawingXml(
  slide: SlideData,
  diagramDrawings: Map<string, string> | undefined,
  dmRId: string | undefined,
): { path: string; xml: string } | null {
  if (!diagramDrawings || diagramDrawings.size === 0 || !slide.rels) return null
  const baseDir = getPartDir(slide.slidePath ?? '')
  const candidates = Array.from(slide.rels.values())
    .filter((rel) => rel.type.includes('diagramDrawing') || rel.target.includes('diagrams/drawing'))
    .map((rel) => {
      const match = rel.target.match(/drawing(\d+)/)
      return {
        target: rel.target,
        num: match ? Number.parseInt(match[1], 10) : undefined,
      }
    })
  if (candidates.length === 0) return null

  if (dmRId) {
    const dmRel = slide.rels.get(dmRId)
    const dataMatch = dmRel?.target.match(/data(\d+)/)
    if (dataMatch) {
      const dataNum = Number.parseInt(dataMatch[1], 10)
      candidates.sort((a, b) => {
        const distA = a.num === undefined ? Number.POSITIVE_INFINITY : Math.abs(a.num - dataNum)
        const distB = b.num === undefined ? Number.POSITIVE_INFINITY : Math.abs(b.num - dataNum)
        return distA - distB
      })
    }
  }

  for (const candidate of candidates) {
    const resolvedPath = resolveRelativePartPath(baseDir, candidate.target)
    const xml = diagramDrawings.get(resolvedPath)
    if (xml) return { path: resolvedPath, xml }
  }
  return null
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

function isRelevantChild(
  parent: string | undefined,
  child: string,
  depth: number,
  rootMode: 'slide' | 'diagram',
): boolean {
  if (depth === 0) return true
  if (rootMode === 'diagram') {
    if (depth === 1) return child === 'spTree'
  } else {
    if (depth === 1) return child === 'cSld'
    if (depth === 2) return parent === 'cSld' && child === 'spTree'
  }
  switch (parent) {
    case 'AlternateContent':
      return child === 'Choice' || child === 'Fallback'
    case 'spTree':
      return (
        child === 'sp'
        || child === 'cxnSp'
        || child === 'grpSp'
        || child === 'graphicFrame'
        || child === 'AlternateContent'
      )
    case 'grpSp':
      return (
        child === 'nvGrpSpPr'
        || child === 'sp'
        || child === 'cxnSp'
        || child === 'grpSp'
        || child === 'graphicFrame'
        || child === 'AlternateContent'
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
      return child === 'tbl' || child === 'relIds'
    case 'tbl':
      return child === 'tr'
    case 'tr':
      return child === 'tc'
    case 'tc':
      return child === 'txBody'
    case 'txBody':
      return child === 'p'
    case 'p':
      return (
        child === 'r'
        || child === 'fld'
        || child === 'br'
        || child === 'tab'
        || child === 'AlternateContent'
        || MATH_CONTAINER_TAGS.has(child)
      )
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
  isDiagram: boolean
  diagramDmRId?: string
}

interface TableCellFrame {
  kind: 'tc'
  paragraphs: string[]
}

interface AltContentBranch {
  kind: 'Choice' | 'Fallback'
  entries: OutlineTextEntry[]
  paragraphParts: string[]
}

interface AltContentFrame {
  scope: 'entries' | 'paragraph'
  parentTag: string
  branches: AltContentBranch[]
  activeBranchIndex: number
}

type NodeFrame = ShapeFrame | GroupFrame | GraphicFrameState | TableCellFrame

function extractEntriesFromSourceXml(
  sourceXml: string,
  slide: SlideData,
  resolvePlaceholderType: (slide: SlideData, placeholder: PlaceholderRef | null) => string | undefined,
  diagramDrawings?: Map<string, string>,
  options?: {
    rootMode?: 'slide' | 'diagram'
    forceNonTopLevel?: boolean
    visitedDiagramPaths?: Set<string>
  },
): OutlineTextEntry[] {
  const rootMode = options?.rootMode ?? 'slide'
  const forceNonTopLevel = options?.forceNonTopLevel ?? false
  const visitedDiagramPaths = options?.visitedDiagramPaths ?? new Set<string>()
  const entries: OutlineTextEntry[] = []
  const tagStack: string[] = []
  const nodeStack: NodeFrame[] = []
  const altStack: AltContentFrame[] = []
  let excludedGroupDepth = 0
  let mathDepth = 0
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

  const getEffectiveParent = (rawParent: string | undefined): string | undefined => {
    if (rawParent === 'Choice' || rawParent === 'Fallback') {
      return altStack[altStack.length - 1]?.parentTag
    }
    return rawParent
  }

  const emitEntry = (entry: OutlineTextEntry) => {
    for (let i = altStack.length - 1; i >= 0; i--) {
      const alt = altStack[i]
      if (alt.scope === 'entries' && alt.activeBranchIndex >= 0) {
        alt.branches[alt.activeBranchIndex].entries.push(entry)
        return
      }
    }
    entries.push(entry)
  }

  const appendParagraphText = (chunk: string) => {
    for (let i = altStack.length - 1; i >= 0; i--) {
      const alt = altStack[i]
      if (alt.scope === 'paragraph' && alt.activeBranchIndex >= 0) {
        alt.branches[alt.activeBranchIndex].paragraphParts.push(chunk)
        return
      }
    }
    textState.currentParagraph?.push(chunk)
  }

  const handleOpen = (localName: string, attrSlice: string) => {
    if (mathDepth > 0) {
      if (MATH_CONTAINER_TAGS.has(localName)) {
        mathDepth++
      } else if (localName === 't') {
        textState.capturingText = true
      }
      return
    }

    const effectiveParent = getEffectiveParent(tagStack[tagStack.length - 1])
    if (localName === 'AlternateContent') {
      if (effectiveParent === 'spTree' || effectiveParent === 'grpSp') {
        altStack.push({
          scope: 'entries',
          parentTag: effectiveParent,
          branches: [],
          activeBranchIndex: -1,
        })
      } else if (effectiveParent === 'p') {
        altStack.push({
          scope: 'paragraph',
          parentTag: 'p',
          branches: [],
          activeBranchIndex: -1,
        })
      }
      return
    }
    if (localName === 'Choice' || localName === 'Fallback') {
      const currentAlt = altStack[altStack.length - 1]
      if (currentAlt) {
        currentAlt.branches.push({ kind: localName, entries: [], paragraphParts: [] })
        currentAlt.activeBranchIndex = currentAlt.branches.length - 1
      }
      return
    }
    if (effectiveParent === 'p' && MATH_CONTAINER_TAGS.has(localName)) {
      mathDepth++
      return
    }

    if (localName === 'sp' || localName === 'cxnSp') {
      nodeStack.push({
        kind: 'shape',
        isTopLevel: !forceNonTopLevel && effectiveParent === 'spTree',
        placeholder: null,
        paragraphs: [],
      })
    } else if (localName === 'grpSp') {
      nodeStack.push({ kind: 'group', excluded: false })
    } else if (localName === 'graphicFrame') {
      nodeStack.push({ kind: 'graphicFrame', placeholder: null, cellTexts: [], isDiagram: false })
    } else if (localName === 'graphicData') {
      const uri = parseAttrValue(attrSlice, 'uri')
      const owner = nodeStack[nodeStack.length - 1]
      if (owner?.kind === 'graphicFrame' && uri?.includes('diagram')) {
        owner.isDiagram = true
      }
    } else if (localName === 'relIds') {
      const dm = parseAttrValue(attrSlice, 'dm')
      const owner = nodeStack[nodeStack.length - 1]
      if (owner?.kind === 'graphicFrame' && dm) {
        owner.diagramDmRId = dm
      }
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
      appendParagraphText('\n')
    } else if (localName === 'tab') {
      appendParagraphText('\t')
    } else if (localName === 't' && !textState.runCapturedFirstT) {
      textState.runCapturedFirstT = true
      textState.capturingText = true
    }
  }

  const handleClose = (localName: string) => {
    if (mathDepth > 0) {
      if (localName === 't') {
        textState.capturingText = false
      } else if (MATH_CONTAINER_TAGS.has(localName)) {
        mathDepth = Math.max(0, mathDepth - 1)
      }
      return
    }

    if (localName === 'Choice' || localName === 'Fallback') {
      const currentAlt = altStack[altStack.length - 1]
      if (currentAlt) currentAlt.activeBranchIndex = -1
      return
    }

    if (localName === 'AlternateContent') {
      const alt = altStack.pop()
      if (!alt) return
      if (alt.scope === 'entries') {
        const chosen =
          alt.branches.find((b) => b.kind === 'Choice' && b.entries.length > 0)
          ?? alt.branches.find((b) => b.kind === 'Fallback' && b.entries.length > 0)
        if (chosen) {
          for (const entry of chosen.entries) {
            emitEntry(entry)
          }
        }
      } else {
        const pickBranchText = (kind: 'Choice' | 'Fallback'): string => {
          let fallbackNonEmpty = ''
          for (const branch of alt.branches) {
            if (branch.kind !== kind) continue
            const joined = branch.paragraphParts.join('')
            if (joined.trim()) return joined
            if (!fallbackNonEmpty && joined) fallbackNonEmpty = joined
          }
          return fallbackNonEmpty
        }
        const chosenText = pickBranchText('Choice') || pickBranchText('Fallback')
        if (chosenText) appendParagraphText(chosenText)
      }
      return
    }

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
            emitEntry({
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
          if (frame.cellTexts.length > 0) {
            for (const rawCellText of frame.cellTexts) {
              const text = normalizeOutlineText(rawCellText)
              if (text) {
                emitEntry({ text, isTitle: false })
              }
            }
          } else if (frame.isDiagram) {
            const drawing = resolveDiagramDrawingXml(slide, diagramDrawings, frame.diagramDmRId)
            if (drawing && !visitedDiagramPaths.has(drawing.path)) {
              visitedDiagramPaths.add(drawing.path)
              const diagramEntries = extractEntriesFromSourceXml(
                drawing.xml,
                slide,
                resolvePlaceholderType,
                diagramDrawings,
                {
                  rootMode: 'diagram',
                  forceNonTopLevel: true,
                  visitedDiagramPaths,
                },
              )
              visitedDiagramPaths.delete(drawing.path)
              for (const entry of diagramEntries) {
                emitEntry(entry)
              }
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
        appendParagraphText(decodeXmlEntities(sourceXml.slice(pos)))
      }
      break
    }

    if (textState.capturingText && textState.currentParagraph && lt > pos) {
      appendParagraphText(decodeXmlEntities(sourceXml.slice(pos, lt)))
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
        appendParagraphText(sourceXml.slice(lt + 9, end))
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
    const effectiveParent = getEffectiveParent(tagStack[tagStack.length - 1])

    if (mathDepth === 0 && !isRelevantChild(effectiveParent, localName, tagStack.length, rootMode)) {
      if (!selfClosing) skipDepth = 1
      pos = gt + 1
      continue
    }

    const attrSlice =
      mathDepth === 0 && (localName === 'ph' || localName === 'graphicData' || localName === 'relIds')
        ? sourceXml.slice(nameEnd, contentEnd)
        : ''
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
        const entries = extractEntriesFromSourceXml(
          slide.sourceXml,
          slide,
          resolvePlaceholderType,
          presentation.diagramDrawings,
        )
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
