import {
  buildTextIndex,
  materializeSlideNodes,
  type PresentationData,
  type TextIndexEntry,
} from '@aiden0z/pptx-renderer'
import { NON_EDITABLE_PLACEHOLDER_TYPES } from './presentation-viewer-constants'

/** The renderer materializes each slide it indexes. A hit test must never open the whole deck.
 * A sparse view preserves the renderer's real slide index and node paths, including master/layout references.
 */
export function editableTextOnSlide(data: PresentationData, index: number): TextIndexEntry[] {
  const slide = data.slides[index]
  if (!slide) return []
  materializeSlideNodes(data, slide)
  const slides: PresentationData['slides'] = []
  slides[index] = {
    ...slide,
    nodes: slide.nodes.filter(node => !NON_EDITABLE_PLACEHOLDER_TYPES.has(node.placeholder?.type ?? '')),
  }
  const rows = buildTextIndex({ ...data, slides }, { includeShapes: true, includeTables: false, includeGroups: false })
  return rows.filter(row => row.textKind === 'shape' && row.nodeType === 'shape')
}
