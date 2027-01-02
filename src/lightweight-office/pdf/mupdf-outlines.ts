import { mupdf } from './mupdf-engine'
import { withPdfHandles } from './worker/handles'

export const MAX_OUTLINE_DEPTH = 32
export const MAX_OUTLINE_NODES = 10_000
export const EXTERNAL_URI_SCHEME_RE = /^\w[\w+-.]*:/

const MAX_NAME_TREE_DEPTH = 64
const MAX_NAME_TREE_NODES = 50_000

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

export function collectPrunedOutlines(
  sourceDoc: InstanceType<typeof mupdf.PDFDocument>,
  pageIndices: readonly number[],
): { hadOutlines: boolean; nodes: PrunedOutlineNode[] } {
  const raw = sourceDoc.loadOutline() as RawMuPdfOutlineItem[] | null
  if (!Array.isArray(raw) || raw.length === 0) {
    return { hadOutlines: false, nodes: [] }
  }
  const sourcePageCount = sourceDoc.countPages()
  const sourceToDestPage = new Map<number, number>()
  for (let destIdx = 0; destIdx < pageIndices.length; destIdx += 1) {
    const srcIdx = pageIndices[destIdx]!
    if (!sourceToDestPage.has(srcIdx)) {
      sourceToDestPage.set(srcIdx, destIdx)
    }
  }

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
        && item.page < sourcePageCount
      ) {
        srcPageIndex = item.page
      } else if (
        typeof item.uri === 'string'
        && item.uri.length > 0
        && !EXTERNAL_URI_SCHEME_RE.test(item.uri)
      ) {
        try {
          const resolved = sourceDoc.resolveLink(item.uri)
          if (Number.isInteger(resolved) && resolved >= 0 && resolved < sourcePageCount) {
            srcPageIndex = resolved
          }
        } catch (error) {
          console.warn('Could not resolve outline destination during outline pruning', error)
        }
      }

      const destPageIndex = srcPageIndex !== null && sourceToDestPage.has(srcPageIndex)
        ? sourceToDestPage.get(srcPageIndex)!
        : null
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

function extractDestTargetPageObjNum(
  destObj: InstanceType<typeof mupdf.PDFObject>,
): number | null {
  return withPdfHandles((own) => {
    let arr: InstanceType<typeof mupdf.PDFObject> | null = null
    if (destObj.isArray()) {
      arr = destObj
    } else if (destObj.isDictionary()) {
      const inner = own(destObj.get('D'))
      if (inner.isArray()) {
        arr = inner
      }
    }
    if (!arr || arr.length === 0) {
      return null
    }
    const target = own(arr.get(0))
    return target.isIndirect() ? target.asIndirect() : null
  })
}

function collectNamedDestTargets(
  doc: InstanceType<typeof mupdf.PDFDocument>,
): Map<string, number> {
  const targets = new Map<string, number>()
  withPdfHandles((own) => {
    const trailer = own(doc.getTrailer())
    const root = own(trailer.get('Root'))
    if (!root.isDictionary()) {
      return
    }

    // PDF 1.1 Catalog /Dests dictionary.
    const legacyDests = own(root.get('Dests'))
    if (legacyDests.isDictionary()) {
      legacyDests.forEach((value, key) => {
        const ownedValue = own(value)
        if (typeof key !== 'string') {
          return
        }
        const pageObjNum = extractDestTargetPageObjNum(ownedValue)
        if (pageObjNum !== null) {
          targets.set(key, pageObjNum)
        }
      })
    }

    // PDF 1.2+ Catalog /Names -> /Dests name tree.
    const namesDict = own(root.get('Names'))
    if (!namesDict.isDictionary()) {
      return
    }
    const destsTree = own(namesDict.get('Dests'))
    if (!destsTree.isDictionary()) {
      return
    }

    const visitedNodes = new Set<number>()
    let visitedCount = 0
    const walkNameTree = (node: InstanceType<typeof mupdf.PDFObject>, depth: number): void => {
      if (depth > MAX_NAME_TREE_DEPTH || visitedCount >= MAX_NAME_TREE_NODES || !node.isDictionary()) {
        return
      }
      const indirect = node.isIndirect() ? node.asIndirect() : null
      if (indirect !== null) {
        if (visitedNodes.has(indirect)) {
          return
        }
        visitedNodes.add(indirect)
      }
      visitedCount += 1
      withPdfHandles((ownNode) => {
        const namesArr = ownNode(node.get('Names'))
        if (namesArr.isArray()) {
          for (let i = 0; i + 1 < namesArr.length; i += 2) {
            const keyObj = ownNode(namesArr.get(i))
            const valObj = ownNode(namesArr.get(i + 1))
            const key = keyObj.isString()
              ? keyObj.asString()
              : (keyObj.isName() ? keyObj.asName() : null)
            if (key === null) {
              continue
            }
            const pageObjNum = extractDestTargetPageObjNum(valObj)
            if (pageObjNum !== null) {
              targets.set(key, pageObjNum)
            }
          }
        }
        const kidsArr = ownNode(node.get('Kids'))
        if (kidsArr.isArray()) {
          for (let i = 0; i < kidsArr.length; i += 1) {
            if (visitedCount >= MAX_NAME_TREE_NODES) {
              break
            }
            const kid = ownNode(kidsArr.get(i))
            walkNameTree(kid, depth + 1)
          }
        }
      })
    }

    walkNameTree(destsTree, 0)
  })
  return targets
}

function resolveInternalDestTargetPageObjNum(
  destObj: InstanceType<typeof mupdf.PDFObject>,
  getNamedDestTargets: () => Map<string, number>,
): number | null {
  if (destObj.isArray()) {
    return extractDestTargetPageObjNum(destObj)
  }
  if (destObj.isString() || destObj.isName()) {
    const name = destObj.isName() ? destObj.asName() : destObj.asString()
    return getNamedDestTargets().get(name) ?? null
  }
  return null
}

function isInternalLinkTargetingDeletedPage(
  annotObj: InstanceType<typeof mupdf.PDFObject>,
  deletedPageObjNums: ReadonlySet<number>,
  getNamedDestTargets: () => Map<string, number>,
): boolean {
  if (!annotObj.isDictionary()) {
    return false
  }
  return withPdfHandles((own) => {
    const subtype = own(annotObj.get('Subtype'))
    if (!subtype.isName() || subtype.asName() !== 'Link') {
      return false
    }

    const directDest = own(annotObj.get('Dest'))
    if (!directDest.isNull()) {
      const targetObjNum = resolveInternalDestTargetPageObjNum(directDest, getNamedDestTargets)
      return targetObjNum !== null && deletedPageObjNums.has(targetObjNum)
    }

    const action = own(annotObj.get('A'))
    if (!action.isDictionary()) {
      return false
    }
    const actionType = own(action.get('S'))
    if (!actionType.isName() || actionType.asName() !== 'GoTo') {
      return false
    }
    const actionDest = own(action.get('D'))
    if (actionDest.isNull()) {
      return false
    }
    const targetObjNum = resolveInternalDestTargetPageObjNum(actionDest, getNamedDestTargets)
    return targetObjNum !== null && deletedPageObjNums.has(targetObjNum)
  })
}

export function pruneDeletedPageLinks(
  doc: InstanceType<typeof mupdf.PDFDocument>,
  deletedPageObjNums: ReadonlySet<number>,
): void {
  if (deletedPageObjNums.size === 0) {
    return
  }
  let namedDestTargets: Map<string, number> | null = null
  const getNamedDestTargets = (): Map<string, number> => {
    if (namedDestTargets === null) {
      namedDestTargets = collectNamedDestTargets(doc)
    }
    return namedDestTargets
  }

  const pageCount = doc.countPages()
  for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
    withPdfHandles((own) => {
      const pageObj = own(doc.findPage(pageIndex))
      const annots = own(pageObj.get('Annots'))
      if (!annots.isArray() || annots.length === 0) {
        return
      }
      const kept: InstanceType<typeof mupdf.PDFObject>[] = []
      let removedAny = false
      for (let i = 0; i < annots.length; i += 1) {
        const annot = own(annots.get(i))
        if (isInternalLinkTargetingDeletedPage(annot, deletedPageObjNums, getNamedDestTargets)) {
          removedAny = true
        } else {
          kept.push(annot)
        }
      }
      if (!removedAny) {
        return
      }
      if (kept.length === 0) {
        pageObj.delete('Annots')
      } else {
        const newAnnots = own(doc.newArray())
        for (const item of kept) {
          newAnnots.push(item)
        }
        pageObj.put('Annots', newAnnots)
      }
    })
  }
}
