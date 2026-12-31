import {
  buildTextIndex,
  materializeSlideNodes,
  type PresentationData,
  type SlideNode,
  type TextIndexEntry,
} from '@aiden0z/pptx-renderer'
import { NON_EDITABLE_PLACEHOLDER_TYPES } from './presentation-viewer-constants'

export interface EditableTextEntry extends TextIndexEntry {
  /** 0-based occurrence among top-level shapes sharing the same `nodeId` on the slide. */
  occurrence: number
  /** Stable unique instance key combining `nodePath` and `occurrence`. */
  instanceKey: string
}

function extractShapeText(node: SlideNode): string {
  if (node.nodeType !== 'shape' || !node.textBody) {
    return ''
  }
  return node.textBody.paragraphs
    .map((paragraph) => paragraph.runs.map((run) => run.text).join(''))
    .join('\n')
}

/** The renderer materializes each slide it indexes. A hit test must never open the whole deck.
 * A sparse view preserves the renderer's real slide index and node paths, including master/layout references.
 */
export function editableTextOnSlide(data: PresentationData, index: number): EditableTextEntry[] {
  const slide = data.slides[index]
  if (!slide) {
    return []
  }
  materializeSlideNodes(data, slide)

  const seenTopLevelByNodeId = new Map<string, number>()
  const occurrenceByNode = new Map<SlideNode, number>()
  for (const node of slide.nodes) {
    if (node.nodeType !== 'shape') {
      continue
    }
    const occurrence = seenTopLevelByNodeId.get(node.id) ?? 0
    seenTopLevelByNodeId.set(node.id, occurrence + 1)
    occurrenceByNode.set(node, occurrence)
  }

  const editableNodes = slide.nodes.filter(
    (node) => !NON_EDITABLE_PLACEHOLDER_TYPES.has(node.placeholder?.type ?? ''),
  )
  const slides: PresentationData['slides'] = []
  slides[index] = {
    ...slide,
    nodes: editableNodes,
  }
  const rows = buildTextIndex(
    { ...data, slides },
    { includeShapes: true, includeTables: false, includeGroups: false },
  )

  const slideNodePrefix = `slides/${index}/nodes/`
  const nonSlideOccurrenceByPath = new Map<string, number>()
  let nodeCursor = 0
  const entries: EditableTextEntry[] = []

  for (const row of rows) {
    if (row.textKind !== 'shape' || row.nodeType !== 'shape') {
      continue
    }

    let occurrence = 0
    if (row.nodePath.startsWith(slideNodePrefix)) {
      for (let i = nodeCursor; i < editableNodes.length; i += 1) {
        const candidate = editableNodes[i]
        if (
          candidate.nodeType === 'shape'
          && candidate.id === row.nodeId
          && extractShapeText(candidate) === row.text
        ) {
          occurrence = occurrenceByNode.get(candidate) ?? 0
          nodeCursor = i + 1
          break
        }
      }
    } else {
      occurrence = nonSlideOccurrenceByPath.get(row.nodePath) ?? 0
      nonSlideOccurrenceByPath.set(row.nodePath, occurrence + 1)
    }

    entries.push({
      ...row,
      occurrence,
      instanceKey: `${row.nodePath}#${occurrence}`,
    })
  }

  return entries
}
