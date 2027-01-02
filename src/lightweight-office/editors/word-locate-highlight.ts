import type { DocumentEvent } from '@/types/document'
import type { PresentationEditorLike } from '../components/WordPageStitch'

export type WordLocateBlockKind = 'heading' | 'paragraph' | 'listItem' | 'table'

export interface WordLocateHighlightRange {
  from: number
  to: number
  blockKind?: WordLocateBlockKind
  blockIndex?: number
}

export interface WordLocateHighlightRect {
  left: number
  top: number
  width: number
  height: number
}

export interface WordLocateOffsetOutcome {
  located: boolean
  coords: { left: number; top: number } | null
  rangeRects: WordLocateHighlightRect[]
  from: number
  to: number
  blockKind?: WordLocateBlockKind
}

export interface ProseMirrorDecorationApiLike {
  Decoration: {
    inline: (from: number, to: number, attrs: Record<string, string>) => unknown
    node: (from: number, to: number, attrs: Record<string, string>) => unknown
  }
  DecorationSet: {
    empty: unknown
    create: (doc: unknown, decorations: unknown[]) => unknown
  }
}

export interface ProseMirrorViewLike {
  state?: {
    doc?: {
      content?: { size?: number }
    }
  }
  props?: {
    decorations?: (state: unknown) => unknown
  }
  setProps?: (props: { decorations?: (state: unknown) => unknown }) => void
  coordsAtPos?: (pos: number) => { left: number; top: number; bottom: number; right?: number }
}

type ProseMirrorDecorationsProp = (state: unknown) => unknown

interface LocateDecorationRecord {
  original: ProseMirrorDecorationsProp | undefined
  installed: ProseMirrorDecorationsProp
}

interface DecorationSetLike {
  add?: (doc: unknown, decorations: unknown[]) => unknown
  find?: () => unknown[]
}

const locateDecorationRecordMap = new WeakMap<object, LocateDecorationRecord>()

function mergeLocateDecoration(
  baseResult: unknown,
  currentDoc: unknown,
  deco: unknown,
  decorationApi: ProseMirrorDecorationApiLike,
): unknown {
  if (baseResult && typeof baseResult === 'object') {
    const candidate = baseResult as DecorationSetLike
    if (typeof candidate.add === 'function') {
      try {
        return candidate.add(currentDoc, [deco])
      } catch (error) {
        console.debug('[WordLocateHighlight] Failed to add locate decoration to base DecorationSet:', error)
      }
    }
    if (typeof candidate.find === 'function') {
      try {
        const existing = candidate.find()
        if (Array.isArray(existing)) {
          return decorationApi.DecorationSet.create(currentDoc, [...existing, deco])
        }
      } catch (error) {
        console.debug('[WordLocateHighlight] Failed to read decorations from base DecorationSet:', error)
      }
    }
  }
  return decorationApi.DecorationSet.create(currentDoc, [deco])
}

export function resolveWordLocateRangeFromEvent(
  event: DocumentEvent,
): WordLocateHighlightRange | null {
  const rawFrom = event.position?.offset ?? event.range?.start?.offset
  if (typeof rawFrom !== 'number' || !Number.isFinite(rawFrom)) {
    return null
  }
  const from = Math.max(0, Math.floor(rawFrom))
  const rawTo = event.range?.end?.offset ?? event.position?.endOffset ?? from
  const to = typeof rawTo === 'number' && Number.isFinite(rawTo)
    ? Math.max(from, Math.floor(rawTo))
    : from
  return {
    from,
    to,
    blockKind: event.position?.blockKind,
    blockIndex: event.position?.blockIndex,
  }
}

/**
 * Attaches a read-only ProseMirror Decoration.inline or Decoration.node via
 * `view.setProps({ decorations })` without dispatching any transaction.
 * Because no transaction is dispatched, this never triggers `onTransaction`,
 * `markUserEdit`, undo history entries, or document dirty state.
 */
export function applyProseMirrorLocateDecoration(
  view: ProseMirrorViewLike | null | undefined,
  range: WordLocateHighlightRange,
  decorationApi?: ProseMirrorDecorationApiLike | null,
): boolean {
  if (!view || typeof view.setProps !== 'function' || !decorationApi) {
    return false
  }
  const doc = view.state?.doc
  const maxPos = typeof doc?.content?.size === 'number' && Number.isFinite(doc.content.size)
    ? doc.content.size
    : range.to
  const from = Math.max(0, Math.min(Math.floor(range.from), maxPos))
  const to = Math.max(from, Math.min(Math.floor(range.to), maxPos))
  if (to <= from) {
    return false
  }

  const existingRecord = locateDecorationRecordMap.get(view)
  const currentDecorationsProp = view.props?.decorations
  const baseDecorations = existingRecord && currentDecorationsProp === existingRecord.installed
    ? existingRecord.original
    : currentDecorationsProp

  const attrs = {
    class: range.blockKind === 'table'
      ? 'wae-word-locate-highlight-node'
      : 'wae-word-locate-highlight-inline',
    'data-wae-locate-highlight': 'true',
  }

  const installedWrapper: ProseMirrorDecorationsProp = (state: unknown) => {
    let baseResult: unknown
    if (typeof baseDecorations === 'function') {
      try {
        baseResult = baseDecorations(state)
      } catch (error) {
        console.debug('[WordLocateHighlight] Failed to evaluate base ProseMirror decorations:', error)
      }
    }

    const currentDoc = (state as { doc?: { content?: { size?: number } } } | null)?.doc ?? doc
    const currentMax = typeof currentDoc?.content?.size === 'number'
      ? currentDoc.content.size
      : maxPos
    const clampedFrom = Math.max(0, Math.min(from, currentMax))
    const clampedTo = Math.max(clampedFrom, Math.min(to, currentMax))
    if (!currentDoc || clampedTo <= clampedFrom) {
      return baseResult ?? decorationApi.DecorationSet.empty
    }
    const deco = range.blockKind === 'table'
      ? decorationApi.Decoration.node(clampedFrom, clampedTo, attrs)
      : decorationApi.Decoration.inline(clampedFrom, clampedTo, attrs)
    return mergeLocateDecoration(baseResult, currentDoc, deco, decorationApi)
  }

  try {
    view.setProps({ decorations: installedWrapper })
    locateDecorationRecordMap.set(view, {
      original: baseDecorations,
      installed: installedWrapper,
    })
    return true
  } catch (error) {
    console.debug('[WordLocateHighlight] Failed to apply ProseMirror decoration:', error)
    return false
  }
}

export function clearProseMirrorLocateDecoration(
  view: ProseMirrorViewLike | null | undefined,
): void {
  if (!view || typeof view.setProps !== 'function') {
    return
  }
  const record = locateDecorationRecordMap.get(view)
  if (!record) {
    return
  }
  locateDecorationRecordMap.delete(view)
  if (view.props?.decorations !== record.installed) {
    return
  }
  try {
    view.setProps({ decorations: record.original })
  } catch (error) {
    console.debug('[WordLocateHighlight] Failed to clear ProseMirror decoration:', error)
  }
}

function normalizeRawRects(
  rawRects: ReadonlyArray<{ left: number; top: number; width: number; height: number }>,
  relativeToRoot: boolean,
  rootRect: DOMRect | null,
): WordLocateHighlightRect[] {
  const result: WordLocateHighlightRect[] = []
  for (const rect of rawRects) {
    if (
      !Number.isFinite(rect.left)
      || !Number.isFinite(rect.top)
      || !Number.isFinite(rect.width)
      || !Number.isFinite(rect.height)
    ) {
      continue
    }
    if (rect.width <= 0 || rect.height <= 0) {
      continue
    }
    const left = relativeToRoot || !rootRect ? rect.left : rect.left - rootRect.left
    const top = relativeToRoot || !rootRect ? rect.top : rect.top - rootRect.top
    result.push({
      left,
      top,
      width: Math.max(6, rect.width),
      height: Math.max(14, rect.height),
    })
  }
  return result
}

export function measureWordLocateHighlightRects(params: {
  presentation: PresentationEditorLike | null | undefined
  view: ProseMirrorViewLike | null | undefined
  root: HTMLElement | null | undefined
  from: number
  to: number
}): {
  rangeRects: WordLocateHighlightRect[]
  coords: { left: number; top: number } | null
} {
  const { presentation, view, root, from, to } = params
  const rootRect = root ? root.getBoundingClientRect() : null
  const rangeEnd = Math.max(from + 1, to)

  if (presentation && root) {
    try {
      if (typeof presentation.getBodyRangeRects === 'function') {
        const bodyRects = normalizeRawRects(
          presentation.getBodyRangeRects(from, rangeEnd, root),
          true,
          rootRect,
        )
        if (bodyRects.length > 0) {
          const first = bodyRects[0]!
          return {
            rangeRects: bodyRects,
            coords: { left: Math.max(8, first.left), top: Math.max(8, first.top) },
          }
        }
      }
      if (typeof presentation.getRangeRects === 'function') {
        const rangeRects = normalizeRawRects(
          presentation.getRangeRects(from, rangeEnd, root),
          true,
          rootRect,
        )
        if (rangeRects.length > 0) {
          const first = rangeRects[0]!
          return {
            rangeRects,
            coords: { left: Math.max(8, first.left), top: Math.max(8, first.top) },
          }
        }
      }
    } catch (error) {
      console.debug('[WordLocateHighlight] Failed to read presentation range rects:', error)
    }
  }

  if (presentation && typeof presentation.coordsAtPos === 'function' && rootRect) {
    try {
      const startCoords = presentation.coordsAtPos(from)
      if (startCoords && Number.isFinite(startCoords.left) && Number.isFinite(startCoords.top)) {
        const endCoords = to > from ? presentation.coordsAtPos(to) : null
        const left = Math.max(8, startCoords.left - rootRect.left)
        const top = Math.max(8, startCoords.top - rootRect.top)
        const height = Math.max(18, (startCoords.bottom ?? startCoords.top + 20) - startCoords.top)
        const width = endCoords && Number.isFinite(endCoords.left) && endCoords.left > startCoords.left
          ? Math.max(24, endCoords.left - startCoords.left)
          : Math.max(80, Math.min(320, (root?.clientWidth ?? 320) * 0.4))
        return {
          rangeRects: [{ left, top, width, height }],
          coords: { left, top },
        }
      }
    } catch (error) {
      console.debug('[WordLocateHighlight] Failed to read presentation coordsAtPos:', error)
    }
  }

  if (view && typeof view.coordsAtPos === 'function' && rootRect) {
    try {
      const startCoords = view.coordsAtPos(from)
      if (startCoords && Number.isFinite(startCoords.left) && Number.isFinite(startCoords.top)) {
        const endCoords = to > from ? view.coordsAtPos(to) : null
        const left = Math.max(8, startCoords.left - rootRect.left)
        const top = Math.max(8, startCoords.top - rootRect.top)
        const height = Math.max(18, startCoords.bottom - startCoords.top)
        const width = endCoords && Number.isFinite(endCoords.left) && endCoords.left > startCoords.left
          ? Math.max(24, endCoords.left - startCoords.left)
          : Math.max(80, Math.min(320, (root?.clientWidth ?? 320) * 0.4))
        return {
          rangeRects: [{ left, top, width, height }],
          coords: { left, top },
        }
      }
    } catch (error) {
      console.debug('[WordLocateHighlight] Failed to read ProseMirror view coordsAtPos:', error)
    }
  }

  return { rangeRects: [], coords: null }
}
