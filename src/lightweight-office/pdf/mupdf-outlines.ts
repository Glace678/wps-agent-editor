import { withPdfHandles } from './worker/handles'
import { mupdf } from './mupdf-engine'

export const MAX_OUTLINE_DEPTH = 32
export const MAX_OUTLINE_NODES = 10_000
export const EXTERNAL_URI_SCHEME_RE = /^\w[\w+-.]*:/

export type RawMuPdfOutlineItem = {
  title?: string
  uri?: string
  open?: boolean
  page?: number
  down?: RawMuPdfOutlineItem[]
}

export interface PrunedOutlineNode {
  title: string
  destPageIndex: number | null
  open?: boolean
  children: PrunedOutlineNode[]
}

function collectMappedOutlines(
  doc: InstanceType<typeof mupdf.PDFDocument>,
  mapSourcePage: (srcPageIndex: number) => number | null,
  warnContext: string,
): { hadOutlines: boolean; nodes: PrunedOutlineNode[] } {
  const raw = doc.loadOutline() as RawMuPdfOutlineItem[] | null
  if (!Array.isArray(raw) || raw.length === 0) {
    return { hadOutlines: false, nodes: [] }
  }
  const pageCount = doc.countPages()

  let visitedNodes = 0
  const prune = (items: RawMuPdfOutlineItem[], depth: number): PrunedOutlineNode[] => {
    if (depth > MAX_OUTLINE_DEPTH || visitedNodes >= MAX_OUTLINE_NODES) {
      return []
    }
    const out: PrunedOutlineNode[] = []
    for (const item of items) {
      if (visitedNodes >= MAX_OUTLINE_NODES) {
        break
      }
      if (!item || typeof item !== 'object') {
        continue
      }
      visitedNodes += 1
      const title = typeof item.title === 'string' ? item.title.trim() : ''
      let srcPageIndex: number | null = null
      if (
        typeof item.page === 'number'
        && Number.isInteger(item.page)
        && item.page >= 0
        && item.page < pageCount
      ) {
        srcPageIndex = item.page
      } else if (
        typeof item.uri === 'string'
        && item.uri.length > 0
        && !EXTERNAL_URI_SCHEME_RE.test(item.uri)
      ) {
        try {
          const resolved = doc.resolveLink(item.uri)
          if (Number.isInteger(resolved) && resolved >= 0 && resolved < pageCount) {
            srcPageIndex = resolved
          }
        } catch (error) {
          console.warn(warnContext, error)
        }
      }

      const destPageIndex = srcPageIndex !== null ? mapSourcePage(srcPageIndex) : null
      const children = Array.isArray(item.down) && item.down.length > 0
        ? prune(item.down, depth + 1)
        : []
      if (destPageIndex === null && children.length === 0) {
        continue
      }
      out.push({
        title,
        destPageIndex,
        ...(typeof item.open === 'boolean' ? { open: item.open } : {}),
        children,
      })
    }
    return out
  }

  return { hadOutlines: true, nodes: prune(raw, 0) }
}

export function collectPrunedOutlines(
  sourceDoc: InstanceType<typeof mupdf.PDFDocument>,
  pageIndices: readonly number[],
): { hadOutlines: boolean; nodes: PrunedOutlineNode[] } {
  const sourceToDestPage = new Map<number, number>()
  for (let destIdx = 0; destIdx < pageIndices.length; destIdx += 1) {
    const srcIdx = pageIndices[destIdx]!
    if (!sourceToDestPage.has(srcIdx)) {
      sourceToDestPage.set(srcIdx, destIdx)
    }
  }

  return collectMappedOutlines(
    sourceDoc,
    (srcPageIndex) => sourceToDestPage.get(srcPageIndex) ?? null,
    'Could not resolve outline destination during page extraction',
  )
}

export function writePrunedOutlines(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  destRoot: InstanceType<typeof mupdf.PDFObject>,
  nodes: readonly PrunedOutlineNode[],
): void {
  if (nodes.length === 0) {
    destRoot.delete('Outlines')
    return
  }
  withPdfHandles((own) => {
    const outlinesRoot = own(destDoc.addObject(own(destDoc.newDictionary())))
    outlinesRoot.put('Type', own(destDoc.newName('Outlines')))

    const buildSiblings = (
      items: readonly PrunedOutlineNode[],
      parentRef: InstanceType<typeof mupdf.PDFObject>,
    ): {
      first: InstanceType<typeof mupdf.PDFObject>
      last: InstanceType<typeof mupdf.PDFObject>
      visibleCount: number
    } => {
      const refs = items.map(() => own(destDoc.addObject(own(destDoc.newDictionary()))))
      let totalVisible = 0
      for (let i = 0; i < items.length; i += 1) {
        const node = items[i]!
        const itemRef = refs[i]!
        itemRef.put('Title', own(destDoc.newString(node.title)))
        itemRef.put('Parent', parentRef)
        if (i > 0) {
          itemRef.put('Prev', refs[i - 1]!)
        }
        if (i + 1 < refs.length) {
          itemRef.put('Next', refs[i + 1]!)
        }
        if (node.destPageIndex !== null) {
          const destPageRef = own(destDoc.findPage(node.destPageIndex))
          const destArr = own(destDoc.newArray())
          destArr.push(destPageRef)
          destArr.push(own(destDoc.newName('Fit')))
          itemRef.put('Dest', destArr)
        }
        totalVisible += 1
        if (node.children.length > 0) {
          const childResult = buildSiblings(node.children, itemRef)
          itemRef.put('First', childResult.first)
          itemRef.put('Last', childResult.last)
          if (node.open === false) {
            itemRef.put('Count', own(destDoc.newInteger(-childResult.visibleCount)))
          } else {
            itemRef.put('Count', own(destDoc.newInteger(childResult.visibleCount)))
            totalVisible += childResult.visibleCount
          }
        }
      }
      return {
        first: refs[0]!,
        last: refs[refs.length - 1]!,
        visibleCount: totalVisible,
      }
    }

    const topLevel = buildSiblings(nodes, outlinesRoot)
    outlinesRoot.put('First', topLevel.first)
    outlinesRoot.put('Last', topLevel.last)
    outlinesRoot.put('Count', own(destDoc.newInteger(topLevel.visibleCount)))
    destRoot.put('Outlines', outlinesRoot)
  })
}

function truncateOutlineNodes(
  nodes: readonly PrunedOutlineNode[],
  maxNodes: number,
): PrunedOutlineNode[] {
  let remaining = maxNodes
  const walk = (items: readonly PrunedOutlineNode[]): PrunedOutlineNode[] => {
    const out: PrunedOutlineNode[] = []
    for (const node of items) {
      if (remaining <= 0) {
        break
      }
      remaining -= 1
      const children = node.children.length > 0 && remaining > 0
        ? walk(node.children)
        : []
      if (node.destPageIndex === null && children.length === 0) {
        continue
      }
      out.push({
        title: node.title,
        destPageIndex: node.destPageIndex,
        ...(typeof node.open === 'boolean' ? { open: node.open } : {}),
        children,
      })
    }
    return out
  }
  return walk(nodes)
}

export function mergeDocumentOutlines(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  sourceDoc: InstanceType<typeof mupdf.PDFDocument>,
  targetIndex: number,
  sourceCount: number,
): void {
  const sourceOutlines = collectMappedOutlines(
    sourceDoc,
    (srcPageIndex) => {
      if (srcPageIndex >= 0 && srcPageIndex < sourceCount) {
        return targetIndex + srcPageIndex
      }
      return null
    },
    'Could not resolve source outline destination during PDF merge',
  )
  if (sourceOutlines.nodes.length === 0) {
    return
  }

  const destOutlines = collectMappedOutlines(
    destDoc,
    (destPageIndex) => destPageIndex,
    'Could not resolve destination outline destination during PDF merge',
  )

  const combined = targetIndex === 0
    ? [...sourceOutlines.nodes, ...destOutlines.nodes]
    : [...destOutlines.nodes, ...sourceOutlines.nodes]
  const mergedNodes = truncateOutlineNodes(combined, MAX_OUTLINE_NODES)
  if (mergedNodes.length === 0) {
    return
  }

  withPdfHandles((own) => {
    const destTrailer = own(destDoc.getTrailer())
    const destRoot = own(destTrailer.get('Root'))
    if (!destRoot.isDictionary()) {
      return
    }
    writePrunedOutlines(destDoc, destRoot, mergedNodes)
  })
}
