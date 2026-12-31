import { mupdf } from './mupdf-engine'
import { withPdfHandles } from './worker/handles'

const MAX_NAME_TREE_DEPTH = 64
const MAX_OUTLINE_DEPTH = 32
const MAX_OUTLINE_NODES = 10_000
const MAX_ACROFORM_DEPTH = 64

type PdfDocument = InstanceType<typeof mupdf.PDFDocument>
type PdfObject = InstanceType<typeof mupdf.PDFObject>

export interface DeletedPagesSnapshot {
  deletedPageIndirects: Set<number>
  deletedAnnotIndirects: Set<number>
}

interface NameTreePruneResult {
  hasEntries: boolean
  minKey: Uint8Array | null
  maxKey: Uint8Array | null
  modified: boolean
}

interface OutlineNodeCounter {
  visited: number
}

interface OutlineLevelPruneResult {
  keptCount: number
  visibleCount: number
  first: PdfObject | null
  last: PdfObject | null
  modified: boolean
}

/**
 * Captures the indirect object numbers of pages about to be deleted and all
 * indirect annotations attached to those pages before `document.deletePage()`
 * detaches them from the `/Pages` tree.
 */
export function collectDeletedPagesSnapshot(
  document: PdfDocument,
  pageIndices: readonly number[],
): DeletedPagesSnapshot {
  const deletedPageIndirects = new Set<number>()
  const deletedAnnotIndirects = new Set<number>()

  for (const pageIndex of pageIndices) {
    withPdfHandles((own) => {
      const pageObj = own(document.findPage(pageIndex))
      if (pageObj.isIndirect()) {
        deletedPageIndirects.add(pageObj.asIndirect())
      }
      const annots = own(pageObj.get('Annots'))
      if (!annots.isArray()) {
        return
      }
      for (let i = 0; i < annots.length; i += 1) {
        const annot = own(annots.get(i))
        if (annot.isIndirect()) {
          deletedAnnotIndirects.add(annot.asIndirect())
        }
      }
    })
  }

  return { deletedPageIndirects, deletedAnnotIndirects }
}

function isDirectDestArrayTargetingDeletedPage(
  destObj: PdfObject,
  deletedPageIndirects: ReadonlySet<number>,
): boolean {
  if (!destObj.isArray() || destObj.length === 0) {
    return false
  }
  return withPdfHandles((own) => {
    const pageRef = own(destObj.get(0))
    return pageRef.isIndirect() && deletedPageIndirects.has(pageRef.asIndirect())
  })
}

function isNamedDestValueTargetingDeletedPage(
  valueObj: PdfObject,
  deletedPageIndirects: ReadonlySet<number>,
): boolean {
  if (isDirectDestArrayTargetingDeletedPage(valueObj, deletedPageIndirects)) {
    return true
  }
  if (!valueObj.isDictionary()) {
    return false
  }
  return withPdfHandles((own) => {
    const destArray = own(valueObj.get('D'))
    return isDirectDestArrayTargetingDeletedPage(destArray, deletedPageIndirects)
  })
}

function readDestName(destObj: PdfObject): string | null {
  if (destObj.isString()) {
    return destObj.asString()
  }
  if (destObj.isName()) {
    return destObj.asName()
  }
  return null
}

function isDestTargetingDeleted(
  destObj: PdfObject,
  deletedPageIndirects: ReadonlySet<number>,
  prunedDestNames: ReadonlySet<string>,
): boolean {
  if (isDirectDestArrayTargetingDeletedPage(destObj, deletedPageIndirects)) {
    return true
  }
  if (prunedDestNames.size === 0) {
    return false
  }
  const destName = readDestName(destObj)
  return destName !== null && prunedDestNames.has(destName)
}

function isGoToActionTargetingDeleted(
  actionObj: PdfObject,
  deletedPageIndirects: ReadonlySet<number>,
  prunedDestNames: ReadonlySet<string>,
): boolean {
  if (!actionObj.isDictionary()) {
    return false
  }
  return withPdfHandles((own) => {
    const subtype = own(actionObj.get('S'))
    if (!subtype.isName() || subtype.asName() !== 'GoTo') {
      return false
    }
    const target = own(actionObj.get('D'))
    if (target.isNull()) {
      return false
    }
    return isDestTargetingDeleted(target, deletedPageIndirects, prunedDestNames)
  })
}

function copyKeyBytes(keyObj: PdfObject): Uint8Array | null {
  if (!keyObj.isString()) {
    return null
  }
  return Uint8Array.from(keyObj.asByteString())
}

function pruneDestsDictionary(
  root: PdfObject,
  deletedPageIndirects: ReadonlySet<number>,
  prunedDestNames: Set<string>,
): void {
  withPdfHandles((own) => {
    const destsDict = own(root.get('Dests'))
    if (!destsDict.isDictionary()) {
      return
    }
    const keysToDelete: string[] = []
    let keptCount = 0
    destsDict.forEach((val, key) => {
      const ownedVal = own(val)
      if (typeof key !== 'string') {
        keptCount += 1
        return
      }
      if (isNamedDestValueTargetingDeletedPage(ownedVal, deletedPageIndirects)) {
        keysToDelete.push(key)
        prunedDestNames.add(key)
      } else {
        keptCount += 1
      }
    })
    if (keysToDelete.length === 0) {
      return
    }
    if (keptCount === 0) {
      root.delete('Dests')
      return
    }
    for (const key of keysToDelete) {
      destsDict.delete(key)
    }
  })
}

function pruneNameTreeNode(
  document: PdfDocument,
  nodeObj: PdfObject,
  deletedPageIndirects: ReadonlySet<number>,
  prunedDestNames: Set<string>,
  visited: Set<number>,
  depth: number,
  isRoot: boolean,
): NameTreePruneResult {
  if (!nodeObj.isDictionary()) {
    return { hasEntries: false, minKey: null, maxKey: null, modified: false }
  }

  let indirect: number | null = null
  if (nodeObj.isIndirect()) {
    indirect = nodeObj.asIndirect()
    if (visited.has(indirect)) {
      return { hasEntries: false, minKey: null, maxKey: null, modified: true }
    }
    visited.add(indirect)
  }

  try {
    return withPdfHandles((own) => {
      if (depth >= MAX_NAME_TREE_DEPTH) {
        const limits = own(nodeObj.get('Limits'))
        let minKey: Uint8Array | null = null
        let maxKey: Uint8Array | null = null
        if (limits.isArray() && limits.length >= 2) {
          minKey = copyKeyBytes(own(limits.get(0)))
          maxKey = copyKeyBytes(own(limits.get(1)))
        }
        return { hasEntries: true, minKey, maxKey, modified: false }
      }

      let modified = false
      let minKey: Uint8Array | null = null
      let maxKey: Uint8Array | null = null
      let hasEntries = false

      const names = own(nodeObj.get('Names'))
      if (names.isArray()) {
        const newNames = own(document.newArray())
        let namesModified = false
        for (let i = 0; i + 1 < names.length; i += 2) {
          const keyObj = own(names.get(i))
          const valObj = own(names.get(i + 1))
          if (isNamedDestValueTargetingDeletedPage(valObj, deletedPageIndirects)) {
            const name = readDestName(keyObj)
            if (name !== null) {
              prunedDestNames.add(name)
            }
            namesModified = true
            continue
          }
          newNames.push(keyObj)
          newNames.push(valObj)
          const keyBytes = copyKeyBytes(keyObj)
          if (keyBytes !== null) {
            if (minKey === null) {
              minKey = keyBytes
            }
            maxKey = keyBytes
          }
        }
        if (namesModified) {
          modified = true
          if (newNames.length === 0) {
            nodeObj.delete('Names')
          } else {
            nodeObj.put('Names', newNames)
          }
        }
        if (newNames.length > 0) {
          hasEntries = true
        }
      }

      const kids = own(nodeObj.get('Kids'))
      if (kids.isArray()) {
        const newKids = own(document.newArray())
        let kidsModified = false
        for (let i = 0; i < kids.length; i += 1) {
          const kid = own(kids.get(i))
          const childResult = pruneNameTreeNode(
            document,
            kid,
            deletedPageIndirects,
            prunedDestNames,
            visited,
            depth + 1,
            false,
          )
          if (childResult.modified) {
            kidsModified = true
          }
          if (!childResult.hasEntries) {
            kidsModified = true
            continue
          }
          newKids.push(kid)
          if (minKey === null && childResult.minKey !== null) {
            minKey = childResult.minKey
          }
          if (childResult.maxKey !== null) {
            maxKey = childResult.maxKey
          }
        }
        if (kidsModified) {
          modified = true
          if (newKids.length === 0) {
            nodeObj.delete('Kids')
          } else {
            nodeObj.put('Kids', newKids)
          }
        }
        if (newKids.length > 0) {
          hasEntries = true
        }
      }

      if (!isRoot && modified) {
        if (hasEntries && minKey !== null && maxKey !== null) {
          const newLimits = own(document.newArray())
          newLimits.push(own(document.newByteString(minKey)))
          newLimits.push(own(document.newByteString(maxKey)))
          nodeObj.put('Limits', newLimits)
        } else if (!hasEntries) {
          nodeObj.delete('Limits')
        }
      }

      return { hasEntries, minKey, maxKey, modified }
    })
  } finally {
    if (indirect !== null) {
      visited.delete(indirect)
    }
  }
}

function pruneNamedDestinationsAndOpenAction(
  document: PdfDocument,
  root: PdfObject,
  deletedPageIndirects: ReadonlySet<number>,
): Set<string> {
  const prunedDestNames = new Set<string>()
  if (deletedPageIndirects.size === 0) {
    return prunedDestNames
  }

  pruneDestsDictionary(root, deletedPageIndirects, prunedDestNames)

  withPdfHandles((own) => {
    const namesDict = own(root.get('Names'))
    if (namesDict.isDictionary()) {
      const destsTree = own(namesDict.get('Dests'))
      if (destsTree.isDictionary()) {
        const result = pruneNameTreeNode(
          document,
          destsTree,
          deletedPageIndirects,
          prunedDestNames,
          new Set<number>(),
          0,
          true,
        )
        if (!result.hasEntries) {
          namesDict.delete('Dests')
        }
      }
    }

    const openAction = own(root.get('OpenAction'))
    if (!openAction.isNull()) {
      const targetsDeleted = isDestTargetingDeleted(openAction, deletedPageIndirects, prunedDestNames)
        || isGoToActionTargetingDeleted(openAction, deletedPageIndirects, prunedDestNames)
      if (targetsDeleted) {
        root.delete('OpenAction')
      }
    }
  })

  return prunedDestNames
}

function pruneOutlineSiblings(
  document: PdfDocument,
  parentObj: PdfObject,
  deletedPageIndirects: ReadonlySet<number>,
  prunedDestNames: ReadonlySet<string>,
  visited: Set<number>,
  counter: OutlineNodeCounter,
  depth: number,
): OutlineLevelPruneResult {
  const keptNodes: Array<{
    obj: PdfObject
    wasClosed: boolean
    childKeptCount: number
    childVisibleCount: number
  }> = []
  let rawSiblingCount = 0
  let levelModified = false

  return withPdfHandles((own) => {
    let current = own(parentObj.get('First'))
    while (current.isDictionary() && counter.visited < MAX_OUTLINE_NODES) {
      let currentIndirect: number | null = null
      if (current.isIndirect()) {
        currentIndirect = current.asIndirect()
        if (visited.has(currentIndirect)) {
          levelModified = true
          break
        }
        visited.add(currentIndirect)
      }
      counter.visited += 1
      rawSiblingCount += 1

      const nextNode = own(current.get('Next'))
      const destObj = own(current.get('Dest'))
      const actionObj = own(current.get('A'))
      const targetsDeleted = (!destObj.isNull() && isDestTargetingDeleted(destObj, deletedPageIndirects, prunedDestNames))
        || (!actionObj.isNull() && isGoToActionTargetingDeleted(actionObj, deletedPageIndirects, prunedDestNames))

      const oldCountObj = own(current.get('Count'))
      const wasClosed = oldCountObj.isNumber() && oldCountObj.asNumber() < 0

      let childKeptCount = 0
      let childVisibleCount = 0
      const firstChild = own(current.get('First'))
      if (firstChild.isDictionary()) {
        if (depth < MAX_OUTLINE_DEPTH) {
          const childResult = pruneOutlineSiblings(
            document,
            current,
            deletedPageIndirects,
            prunedDestNames,
            visited,
            counter,
            depth + 1,
          )
          if (childResult.first !== null) {
            own(childResult.first)
          }
          if (childResult.last !== null) {
            own(childResult.last)
          }
          childKeptCount = childResult.keptCount
          childVisibleCount = childResult.visibleCount
          if (childResult.modified) {
            levelModified = true
            if (childResult.keptCount === 0) {
              current.delete('First')
              current.delete('Last')
              current.delete('Count')
            } else {
              if (childResult.first !== null) {
                current.put('First', childResult.first)
              }
              if (childResult.last !== null) {
                current.put('Last', childResult.last)
              }
              const signedCount = wasClosed ? -childResult.visibleCount : childResult.visibleCount
              current.put('Count', own(document.newInteger(signedCount)))
            }
          }
        } else {
          // Depth limit reached: preserve existing child subtree count if present.
          if (oldCountObj.isNumber() && oldCountObj.asNumber() !== 0) {
            childKeptCount = 1
            childVisibleCount = Math.abs(Math.trunc(oldCountObj.asNumber()))
          }
        }
      }

      if (targetsDeleted) {
        levelModified = true
        if (childKeptCount === 0) {
          current = nextNode
          continue
        }
        current.delete('Dest')
        current.delete('A')
      }

      keptNodes.push({
        obj: current,
        wasClosed,
        childKeptCount,
        childVisibleCount,
      })
      current = nextNode
    }

    if (keptNodes.length !== rawSiblingCount) {
      levelModified = true
    }

    if (keptNodes.length === 0) {
      return {
        keptCount: 0,
        visibleCount: 0,
        first: null,
        last: null,
        modified: levelModified,
      }
    }

    let visibleCount = 0
    for (let i = 0; i < keptNodes.length; i += 1) {
      const entry = keptNodes[i]!
      visibleCount += 1
      if (!entry.wasClosed) {
        visibleCount += entry.childVisibleCount
      }
      if (levelModified) {
        if (i === 0) {
          entry.obj.delete('Prev')
        } else {
          entry.obj.put('Prev', keptNodes[i - 1]!.obj)
        }
        if (i + 1 === keptNodes.length) {
          entry.obj.delete('Next')
        } else {
          entry.obj.put('Next', keptNodes[i + 1]!.obj)
        }
      }
    }

    // Return fresh handles owned by caller when relinking parent's /First and /Last.
    const firstNode = keptNodes[0]!.obj
    const lastNode = keptNodes[keptNodes.length - 1]!.obj
    const firstHandle = firstNode.isIndirect()
      ? document.newIndirect(firstNode.asIndirect())
      : parentObj.get('First')
    const lastHandle = lastNode.isIndirect()
      ? document.newIndirect(lastNode.asIndirect())
      : parentObj.get('Last')

    return {
      keptCount: keptNodes.length,
      visibleCount,
      first: firstHandle,
      last: lastHandle,
      modified: levelModified,
    }
  })
}

function pruneOutlinesInPlace(
  document: PdfDocument,
  root: PdfObject,
  deletedPageIndirects: ReadonlySet<number>,
  prunedDestNames: ReadonlySet<string>,
): void {
  withPdfHandles((own) => {
    const outlinesRoot = own(root.get('Outlines'))
    if (!outlinesRoot.isDictionary()) {
      return
    }
    const visited = new Set<number>()
    if (outlinesRoot.isIndirect()) {
      visited.add(outlinesRoot.asIndirect())
    }
    const counter: OutlineNodeCounter = { visited: 0 }
    const topResult = pruneOutlineSiblings(
      document,
      outlinesRoot,
      deletedPageIndirects,
      prunedDestNames,
      visited,
      counter,
      0,
    )
    if (topResult.first !== null) {
      own(topResult.first)
    }
    if (topResult.last !== null) {
      own(topResult.last)
    }
    if (!topResult.modified) {
      return
    }
    if (topResult.keptCount === 0) {
      root.delete('Outlines')
      return
    }
    if (topResult.first !== null) {
      outlinesRoot.put('First', topResult.first)
    }
    if (topResult.last !== null) {
      outlinesRoot.put('Last', topResult.last)
    }
    outlinesRoot.put('Count', own(document.newInteger(topResult.visibleCount)))
  })
}

function breakParentCycle(document: PdfDocument, startObj: PdfObject): void {
  if (!startObj.isIndirect()) {
    return
  }
  const visited = new Set<number>([startObj.asIndirect()])
  let currentIndirect: number | null = startObj.asIndirect()
  let depth = 0
  while (currentIndirect !== null && depth < MAX_ACROFORM_DEPTH) {
    depth += 1
    const nextIndirect = withPdfHandles((own) => {
      const currentObj = own(document.newIndirect(currentIndirect!))
      if (!currentObj.isDictionary()) {
        return null
      }
      const parentObj = own(currentObj.get('Parent'))
      if (!parentObj.isIndirect()) {
        return null
      }
      const parentNum = parentObj.asIndirect()
      if (visited.has(parentNum)) {
        currentObj.delete('Parent')
        return null
      }
      visited.add(parentNum)
      return parentNum
    })
    currentIndirect = nextIndirect
  }
}

function collectKeptPageAnnotIndirects(document: PdfDocument): Set<number> {
  const keptAnnotIndirects = new Set<number>()
  const pageCount = document.countPages()
  for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
    withPdfHandles((own) => {
      const pageObj = own(document.findPage(pageIndex))
      const annots = own(pageObj.get('Annots'))
      if (!annots.isArray()) {
        return
      }
      for (let i = 0; i < annots.length; i += 1) {
        const annot = own(annots.get(i))
        if (annot.isIndirect()) {
          keptAnnotIndirects.add(annot.asIndirect())
        }
      }
    })
  }
  return keptAnnotIndirects
}

function pruneAcroFormField(
  document: PdfDocument,
  fieldObj: PdfObject,
  deletedPageIndirects: ReadonlySet<number>,
  deletedAnnotIndirects: ReadonlySet<number>,
  keptAnnotIndirects: ReadonlySet<number>,
  removedFieldIndirects: Set<number>,
  visited: Set<number>,
  depth: number,
): boolean {
  if (!fieldObj.isDictionary()) {
    return false
  }
  let indirect: number | null = null
  if (fieldObj.isIndirect()) {
    indirect = fieldObj.asIndirect()
    if (visited.has(indirect)) {
      return false
    }
    visited.add(indirect)
    breakParentCycle(document, fieldObj)
  }

  try {
    return withPdfHandles((own) => {
      if (indirect !== null && deletedAnnotIndirects.has(indirect)) {
        removedFieldIndirects.add(indirect)
        return false
      }
      const pageRef = own(fieldObj.get('P'))
      if (pageRef.isIndirect() && deletedPageIndirects.has(pageRef.asIndirect())) {
        if (indirect !== null) {
          removedFieldIndirects.add(indirect)
        }
        return false
      }

      const kids = own(fieldObj.get('Kids'))
      if (kids.isArray() && kids.length > 0) {
        if (depth + 1 >= MAX_ACROFORM_DEPTH) {
          return true
        }
        const newKids = own(document.newArray())
        let changed = false
        for (let i = 0; i < kids.length; i += 1) {
          const kid = own(kids.get(i))
          const keepKid = pruneAcroFormField(
            document,
            kid,
            deletedPageIndirects,
            deletedAnnotIndirects,
            keptAnnotIndirects,
            removedFieldIndirects,
            visited,
            depth + 1,
          )
          if (keepKid) {
            newKids.push(kid)
          } else {
            changed = true
          }
        }

        if (newKids.length > 0) {
          if (changed) {
            fieldObj.put('Kids', newKids)
          }
          return true
        }

        if (indirect !== null && keptAnnotIndirects.has(indirect)) {
          fieldObj.delete('Kids')
          return true
        }

        if (indirect !== null) {
          removedFieldIndirects.add(indirect)
        }
        return false
      }

      return true
    })
  } finally {
    if (indirect !== null) {
      visited.delete(indirect)
    }
  }
}

function pruneAcroFormInPlace(
  document: PdfDocument,
  root: PdfObject,
  deletedPageIndirects: ReadonlySet<number>,
  deletedAnnotIndirects: ReadonlySet<number>,
): void {
  withPdfHandles((own) => {
    const acroForm = own(root.get('AcroForm'))
    if (!acroForm.isDictionary()) {
      return
    }
    const fields = own(acroForm.get('Fields'))
    if (!fields.isArray()) {
      return
    }

    const keptAnnotIndirects = collectKeptPageAnnotIndirects(document)
    const removedFieldIndirects = new Set<number>()
    const visited = new Set<number>()
    const newFields = own(document.newArray())
    let fieldsChanged = false

    for (let i = 0; i < fields.length; i += 1) {
      const field = own(fields.get(i))
      const keepField = pruneAcroFormField(
        document,
        field,
        deletedPageIndirects,
        deletedAnnotIndirects,
        keptAnnotIndirects,
        removedFieldIndirects,
        visited,
        0,
      )
      if (keepField) {
        newFields.push(field)
      } else {
        fieldsChanged = true
      }
    }

    if (fieldsChanged) {
      acroForm.put('Fields', newFields)
    }

    if (removedFieldIndirects.size === 0) {
      return
    }

    const co = own(acroForm.get('CO'))
    if (!co.isArray()) {
      return
    }
    const newCo = own(document.newArray())
    let coChanged = false
    for (let i = 0; i < co.length; i += 1) {
      const entry = own(co.get(i))
      if (entry.isIndirect() && removedFieldIndirects.has(entry.asIndirect())) {
        coChanged = true
      } else {
        newCo.push(entry)
      }
    }
    if (!coChanged) {
      return
    }
    if (newCo.length > 0) {
      acroForm.put('CO', newCo)
    } else {
      acroForm.delete('CO')
    }
  })
}

function pruneKeptPageLinksInPlace(
  document: PdfDocument,
  deletedPageIndirects: ReadonlySet<number>,
  prunedDestNames: ReadonlySet<string>,
): void {
  const pageCount = document.countPages()
  for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
    withPdfHandles((own) => {
      const pageObj = own(document.findPage(pageIndex))
      const annots = own(pageObj.get('Annots'))
      if (!annots.isArray()) {
        return
      }
      const newAnnots = own(document.newArray())
      let changed = false
      for (let i = 0; i < annots.length; i += 1) {
        const annot = own(annots.get(i))
        if (annot.isDictionary()) {
          const subtype = own(annot.get('Subtype'))
          if (subtype.isName() && subtype.asName() === 'Link') {
            const destObj = own(annot.get('Dest'))
            const actionObj = own(annot.get('A'))
            const targetsDeleted = (!destObj.isNull() && isDestTargetingDeleted(destObj, deletedPageIndirects, prunedDestNames))
              || (!actionObj.isNull() && isGoToActionTargetingDeleted(actionObj, deletedPageIndirects, prunedDestNames))
            if (targetsDeleted) {
              changed = true
              continue
            }
          }
        }
        newAnnots.push(annot)
      }
      if (!changed) {
        return
      }
      if (newAnnots.length === 0) {
        pageObj.delete('Annots')
      } else {
        pageObj.put('Annots', newAnnots)
      }
    })
  }
}

/**
 * Prunes dangling indirect references to deleted pages from `/Dests`,
 * `/Names /Dests`, `/OpenAction`, `/Outlines`, `/AcroForm`, and kept-page
 * `/Link` annotations in place so `garbage=deduplicate` on save can reclaim
 * deleted page objects while preserving MuPDF's undo/redo journal contract.
 */
export function pruneDeletedPageReferences(
  document: PdfDocument,
  snapshot: DeletedPagesSnapshot,
): void {
  if (snapshot.deletedPageIndirects.size === 0 && snapshot.deletedAnnotIndirects.size === 0) {
    return
  }
  withPdfHandles((own) => {
    const trailer = own(document.getTrailer())
    const root = own(trailer.get('Root'))
    if (!root.isDictionary()) {
      return
    }
    const prunedDestNames = pruneNamedDestinationsAndOpenAction(
      document,
      root,
      snapshot.deletedPageIndirects,
    )
    pruneOutlinesInPlace(
      document,
      root,
      snapshot.deletedPageIndirects,
      prunedDestNames,
    )
    pruneAcroFormInPlace(
      document,
      root,
      snapshot.deletedPageIndirects,
      snapshot.deletedAnnotIndirects,
    )
    pruneKeptPageLinksInPlace(
      document,
      snapshot.deletedPageIndirects,
      prunedDestNames,
    )
  })
}
