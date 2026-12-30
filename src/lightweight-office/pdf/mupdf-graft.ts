import { mupdf, trimStore } from './mupdf-engine'
import { destroyObject, withPdfHandles } from './worker/handles'
import { parseWaePayload, WAE_NAME_PATTERN } from './worker/wae-limits'

export interface GraftPageMapping {
  sourcePageIndex: number
  destPageIndex: number
}

export interface GraftPagesWithAnnotationsOptions {
  destDoc: InstanceType<typeof mupdf.PDFDocument>
  sourceDoc: InstanceType<typeof mupdf.PDFDocument>
  pages: readonly GraftPageMapping[]
  shrinkInterval: number
  usedWaeIds?: Set<string>
}

/**
 * Collect all existing WAE annotation UUIDs (lowercased) across every page of `doc`.
 * Used before `mergePdf` so colliding UUIDs (e.g. self-merge) can be regenerated in sync.
 */
export function collectWaeAnnotationIds(
  doc: InstanceType<typeof mupdf.PDFDocument>,
): Set<string> {
  const ids = new Set<string>()
  const pageCount = doc.countPages()
  for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
    withPdfHandles((own) => {
      const pageObj = own(doc.findPage(pageIndex))
      const annots = own(pageObj.get('Annots'))
      if (!annots.isArray()) return
      for (let i = 0; i < annots.length; i += 1) {
        const annot = own(annots.get(i))
        if (!annot.isDictionary()) continue
        const nmObj = own(annot.get('NM'))
        if (!nmObj.isString()) continue
        const match = WAE_NAME_PATTERN.exec(nmObj.asString())
        if (match?.[1]) {
          ids.add(match[1].toLowerCase())
        }
      }
    })
  }
  return ids
}

function deduplicateWaeAnnotationId(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  destAnnot: InstanceType<typeof mupdf.PDFObject>,
  usedWaeIds: Set<string>,
): void {
  withPdfHandles((own) => {
    const nmObj = own(destAnnot.get('NM'))
    if (!nmObj.isString()) return
    const match = WAE_NAME_PATTERN.exec(nmObj.asString())
    if (!match?.[1]) return

    const normalizedId = match[1].toLowerCase()
    if (!usedWaeIds.has(normalizedId)) {
      usedWaeIds.add(normalizedId)
      return
    }

    let nextId = crypto.randomUUID()
    while (usedWaeIds.has(nextId.toLowerCase())) {
      nextId = crypto.randomUUID()
    }
    usedWaeIds.add(nextId.toLowerCase())

    destAnnot.put('NM', own(destDoc.newString(`WAE:${nextId}`)))

    const waeDict = own(destAnnot.get('WAE'))
    if (!waeDict.isDictionary()) return
    const payloadObj = own(waeDict.get('Payload'))
    if (!payloadObj.isString()) return
    const payload = parseWaePayload(payloadObj.asString())
    if (!payload) return

    payload.id = nextId
    const nextPayload = own(destDoc.newString(JSON.stringify(payload)))
    if (waeDict.isIndirect()) {
      // Never mutate a shared indirect /WAE dictionary in place.
      const clonedWae = own(destDoc.newDictionary())
      waeDict.forEach((val, key) => {
        const ownedVal = own(val)
        if (typeof key === 'string' && key !== 'Payload') {
          clonedWae.put(key, ownedVal)
        }
      })
      clonedWae.put('Payload', nextPayload)
      destAnnot.put('WAE', clonedWae)
    } else {
      waeDict.put('Payload', nextPayload)
    }
  })
}

const MAX_ACROFORM_DEPTH = 64
const MAX_ACTION_DEPTH = 16
const MAX_SOURCE_PAGE_SCAN_DEPTH = 8

interface GraftedPageMap {
  srcPageIndirectToDestPageIndirect: ReadonlyMap<number, number>
  srcPageIndexToDestPageIndirect: ReadonlyMap<number, number>
  allSourcePageIndirects: ReadonlySet<number>
}

function isDirectPageDictionary(obj: InstanceType<typeof mupdf.PDFObject>): boolean {
  if (!obj.isDictionary()) {
    return false
  }
  return withPdfHandles((own) => {
    const typeObj = own(obj.get('Type'))
    return typeObj.isName() && typeObj.asName() === 'Page'
  })
}

function containsSourcePageRef(
  obj: InstanceType<typeof mupdf.PDFObject>,
  pageMap: GraftedPageMap,
  depth: number,
  seen: Set<number>,
): boolean {
  if (depth > MAX_SOURCE_PAGE_SCAN_DEPTH) {
    return false
  }
  if (obj.isIndirect()) {
    const indirectNum = obj.asIndirect()
    if (pageMap.allSourcePageIndirects.has(indirectNum)) {
      return true
    }
    if (seen.has(indirectNum)) {
      return false
    }
    seen.add(indirectNum)
  }
  if (obj.isDictionary()) {
    if (isDirectPageDictionary(obj)) {
      return true
    }
    let found = false
    withPdfHandles((own) => {
      obj.forEach((val) => {
        const ownedVal = own(val)
        if (found) {
          return
        }
        if (containsSourcePageRef(ownedVal, pageMap, depth + 1, seen)) {
          found = true
        }
      })
    })
    return found
  }
  if (obj.isArray()) {
    let found = false
    withPdfHandles((own) => {
      for (let i = 0; i < obj.length; i += 1) {
        const item = own(obj.get(i))
        if (containsSourcePageRef(item, pageMap, depth + 1, seen)) {
          found = true
          break
        }
      }
    })
    return found
  }
  return false
}

function copyScalarPdfObject(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  obj: InstanceType<typeof mupdf.PDFObject>,
): InstanceType<typeof mupdf.PDFObject> | null {
  if (obj.isNull()) {
    return destDoc.newNull()
  }
  if (obj.isBoolean()) {
    return destDoc.newBoolean(obj.asBoolean())
  }
  if (obj.isInteger()) {
    return destDoc.newInteger(obj.asNumber())
  }
  if (obj.isNumber()) {
    return destDoc.newReal(obj.asNumber())
  }
  if (obj.isName()) {
    return destDoc.newName(obj.asName())
  }
  if (obj.isString()) {
    return destDoc.newString(obj.asString())
  }
  return null
}

function appendDestinationTailScalars(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  srcDestArray: InstanceType<typeof mupdf.PDFObject>,
  newDestArray: InstanceType<typeof mupdf.PDFObject>,
): void {
  withPdfHandles((own) => {
    for (let i = 1; i < srcDestArray.length; i += 1) {
      const item = own(srcDestArray.get(i))
      const cloned = copyScalarPdfObject(destDoc, item)
      if (cloned !== null) {
        newDestArray.push(own(cloned))
      }
    }
  })
}

function rewriteDestinationObject(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  sourceDoc: InstanceType<typeof mupdf.PDFDocument>,
  destObj: InstanceType<typeof mupdf.PDFObject>,
  pageMap: GraftedPageMap,
  allowRemotePageIndex: boolean,
): InstanceType<typeof mupdf.PDFObject> | null {
  if (destObj.isDictionary()) {
    return withPdfHandles((own) => {
      const innerDest = own(destObj.get('D'))
      if (!innerDest.isArray()) {
        return null
      }
      return rewriteDestinationObject(destDoc, sourceDoc, innerDest, pageMap, allowRemotePageIndex)
    })
  }

  if (destObj.isArray()) {
    if (destObj.length === 0) {
      return null
    }
    const targetInfo = withPdfHandles((own) => {
      const first = own(destObj.get(0))
      if (first.isIndirect()) {
        const mapped = pageMap.srcPageIndirectToDestPageIndirect.get(first.asIndirect())
        if (mapped !== undefined) {
          return { kind: 'mapped-indirect' as const, destIndirect: mapped }
        }
        return { kind: 'invalid' as const }
      }
      if (allowRemotePageIndex && first.isNumber()) {
        const pageNum = first.asNumber()
        if (Number.isInteger(pageNum) && pageNum >= 0) {
          return { kind: 'remote-page-index' as const, pageNum }
        }
      }
      return { kind: 'invalid' as const }
    })

    if (targetInfo.kind === 'invalid') {
      return null
    }

    const newDest = destDoc.newArray()
    try {
      withPdfHandles((own) => {
        if (targetInfo.kind === 'mapped-indirect') {
          newDest.push(own(destDoc.newIndirect(targetInfo.destIndirect)))
        } else {
          newDest.push(own(destDoc.newInteger(targetInfo.pageNum)))
        }
      })
      appendDestinationTailScalars(destDoc, destObj, newDest)
      return newDest
    } catch (error) {
      destroyObject(newDest)
      throw error
    }
  }

  if (destObj.isString() || destObj.isName()) {
    if (allowRemotePageIndex) {
      return copyScalarPdfObject(destDoc, destObj)
    }
    const destName = destObj.isString() ? destObj.asString() : destObj.asName()
    if (destName.length === 0) {
      return null
    }
    const linkUri = destName.startsWith('#') ? destName : `#${destName}`
    let resolvedPageIndex = -1
    try {
      resolvedPageIndex = sourceDoc.resolveLink(linkUri)
    } catch (error) {
      console.warn('Could not resolve named destination during annotation graft', error)
      return null
    }
    const sourcePageCount = sourceDoc.countPages()
    if (!Number.isInteger(resolvedPageIndex) || resolvedPageIndex < 0 || resolvedPageIndex >= sourcePageCount) {
      return null
    }
    const mappedDestIndirect = pageMap.srcPageIndexToDestPageIndirect.get(resolvedPageIndex)
    if (mappedDestIndirect === undefined) {
      return null
    }
    const newDest = destDoc.newArray()
    try {
      withPdfHandles((own) => {
        newDest.push(own(destDoc.newIndirect(mappedDestIndirect)))
        newDest.push(own(destDoc.newName('Fit')))
      })
      return newDest
    } catch (error) {
      destroyObject(newDest)
      throw error
    }
  }

  return null
}

function rewriteNextActionObject(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  sourceDoc: InstanceType<typeof mupdf.PDFDocument>,
  graftMap: InstanceType<typeof mupdf.PDFGraftMap>,
  nextObj: InstanceType<typeof mupdf.PDFObject>,
  pageMap: GraftedPageMap,
  visited: Set<number>,
  depth: number,
): InstanceType<typeof mupdf.PDFObject> | null {
  if (nextObj.isNull() || depth > MAX_ACTION_DEPTH) {
    return null
  }
  if (nextObj.isDictionary()) {
    return rewriteActionObject(destDoc, sourceDoc, graftMap, nextObj, pageMap, visited, depth)
  }
  if (nextObj.isArray()) {
    const newNextArr = destDoc.newArray()
    try {
      withPdfHandles((own) => {
        for (let i = 0; i < nextObj.length; i += 1) {
          const item = own(nextObj.get(i))
          const rewrittenItem = rewriteActionObject(
            destDoc,
            sourceDoc,
            graftMap,
            item,
            pageMap,
            visited,
            depth,
          )
          if (rewrittenItem !== null) {
            newNextArr.push(own(rewrittenItem))
          }
        }
      })
      if (newNextArr.length === 0) {
        destroyObject(newNextArr)
        return null
      }
      return newNextArr
    } catch (error) {
      destroyObject(newNextArr)
      throw error
    }
  }
  return null
}

function rewriteActionObject(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  sourceDoc: InstanceType<typeof mupdf.PDFDocument>,
  graftMap: InstanceType<typeof mupdf.PDFGraftMap>,
  actionObj: InstanceType<typeof mupdf.PDFObject>,
  pageMap: GraftedPageMap,
  visited: Set<number>,
  depth: number,
): InstanceType<typeof mupdf.PDFObject> | null {
  if (depth > MAX_ACTION_DEPTH || !actionObj.isDictionary()) {
    return null
  }

  let trackedIndirect: number | null = null
  if (actionObj.isIndirect()) {
    const indirectNum = actionObj.asIndirect()
    if (visited.has(indirectNum)) {
      return null
    }
    visited.add(indirectNum)
    trackedIndirect = indirectNum
  }

  try {
    const actionType = withPdfHandles((own) => {
      const sObj = own(actionObj.get('S'))
      return sObj.isName() ? sObj.asName() : ''
    })

    if (actionType === 'GoTo') {
      const rewrittenDest = withPdfHandles((own) => {
        const dObj = own(actionObj.get('D'))
        return rewriteDestinationObject(destDoc, sourceDoc, dObj, pageMap, false)
      })
      let rewrittenNext: InstanceType<typeof mupdf.PDFObject> | null = null
      try {
        rewrittenNext = withPdfHandles((own) => {
          const nextObj = own(actionObj.get('Next'))
          return rewriteNextActionObject(
            destDoc,
            sourceDoc,
            graftMap,
            nextObj,
            pageMap,
            visited,
            depth + 1,
          )
        })
      } catch (error) {
        destroyObject(rewrittenDest ?? undefined)
        throw error
      }

      if (rewrittenDest === null) {
        if (rewrittenNext !== null && rewrittenNext.isDictionary()) {
          return rewrittenNext
        }
        destroyObject(rewrittenNext ?? undefined)
        return null
      }

      const newAction = destDoc.newDictionary()
      try {
        withPdfHandles((own) => {
          const ownedDest = own(rewrittenDest)
          const ownedNext = rewrittenNext !== null ? own(rewrittenNext) : null
          newAction.put('Type', own(destDoc.newName('Action')))
          newAction.put('S', own(destDoc.newName('GoTo')))
          newAction.put('D', ownedDest)
          if (ownedNext !== null) {
            newAction.put('Next', ownedNext)
          }
        })
        return newAction
      } catch (error) {
        destroyObject(newAction)
        throw error
      }
    }

    const newAction = destDoc.newDictionary()
    try {
      let hasValidEntry = false
      withPdfHandles((own) => {
        actionObj.forEach((val, key) => {
          const ownedVal = own(val)
          if (typeof key !== 'string' || key === 'Next') {
            return
          }
          if (key === 'D' && actionType === 'GoToR') {
            const rewrittenRemoteDest = rewriteDestinationObject(
              destDoc,
              sourceDoc,
              ownedVal,
              pageMap,
              true,
            )
            if (rewrittenRemoteDest !== null) {
              newAction.put(key, own(rewrittenRemoteDest))
              hasValidEntry = true
            }
            return
          }
          if (containsSourcePageRef(ownedVal, pageMap, 0, new Set<number>())) {
            return
          }
          const graftedVal = own(graftMap.graftObject(ownedVal))
          newAction.put(key, graftedVal)
          if (key !== 'Type') {
            hasValidEntry = true
          }
        })

        const nextObj = own(actionObj.get('Next'))
        const rewrittenNext = rewriteNextActionObject(
          destDoc,
          sourceDoc,
          graftMap,
          nextObj,
          pageMap,
          visited,
          depth + 1,
        )
        if (rewrittenNext !== null) {
          newAction.put('Next', own(rewrittenNext))
          hasValidEntry = true
        }
      })

      if (!hasValidEntry) {
        destroyObject(newAction)
        return null
      }
      return newAction
    } catch (error) {
      destroyObject(newAction)
      throw error
    }
  } finally {
    if (trackedIndirect !== null) {
      visited.delete(trackedIndirect)
    }
  }
}

function rewriteAdditionalActionsObject(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  sourceDoc: InstanceType<typeof mupdf.PDFDocument>,
  graftMap: InstanceType<typeof mupdf.PDFGraftMap>,
  aaObj: InstanceType<typeof mupdf.PDFObject>,
  pageMap: GraftedPageMap,
): InstanceType<typeof mupdf.PDFObject> | null {
  if (!aaObj.isDictionary()) {
    return null
  }
  const newAa = destDoc.newDictionary()
  try {
    let keptCount = 0
    withPdfHandles((own) => {
      aaObj.forEach((val, key) => {
        const ownedVal = own(val)
        if (typeof key !== 'string') {
          return
        }
        const rewrittenAction = rewriteActionObject(
          destDoc,
          sourceDoc,
          graftMap,
          ownedVal,
          pageMap,
          new Set<number>(),
          0,
        )
        if (rewrittenAction !== null) {
          newAa.put(key, own(rewrittenAction))
          keptCount += 1
        }
      })
    })
    if (keptCount === 0) {
      destroyObject(newAa)
      return null
    }
    return newAa
  } catch (error) {
    destroyObject(newAa)
    throw error
  }
}

const SAFE_ACROFORM_TOP_KEYS = [
  'DR',
  'DA',
  'Q',
  'NeedAppearances',
  'SigFlags',
] as const

const SAFE_ACROFORM_FIELD_KEYS = new Set<string>([
  'FT',
  'T',
  'TU',
  'TM',
  'Ff',
  'V',
  'DV',
  'Opt',
  'MaxLen',
  'DA',
  'Q',
  'MK',
  'TI',
  'I',
  'DS',
  'RV',
])

interface CopiedWidgetRecord {
  srcWidgetIndirect: number | null
  srcParentIndirect: number | null
  destWidgetIndirect: number
}

function copyPageAnnotationsWithGraftMap(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  sourceDoc: InstanceType<typeof mupdf.PDFDocument>,
  graftMap: InstanceType<typeof mupdf.PDFGraftMap>,
  sourcePageIndex: number,
  destPageIndex: number,
  pageMap: GraftedPageMap,
  copiedWidgets: CopiedWidgetRecord[],
  usedWaeIds?: Set<string>,
): void {
  withPdfHandles((own) => {
    const srcPageObj = own(sourceDoc.findPage(sourcePageIndex))
    const srcAnnots = own(srcPageObj.get('Annots'))
    if (!srcAnnots.isArray() || srcAnnots.length === 0) {
      return
    }

    const destPageObj = own(destDoc.findPage(destPageIndex))
    const destAnnots = own(destDoc.newArray())

    // Pass 1: allocate all destination indirect annotation dicts first and map
    // source indirect numbers -> destination indirect refs so sibling links
    // (such as /Popup <-> /Parent) remap cleanly without pulling source /P or /Pages.
    const entries: Array<{
      srcAnnot: InstanceType<typeof mupdf.PDFObject>
      destAnnot: InstanceType<typeof mupdf.PDFObject>
      srcAnnotIndirect: number | null
    }> = []
    const siblingMap = new Map<number, InstanceType<typeof mupdf.PDFObject>>()

    for (let i = 0; i < srcAnnots.length; i += 1) {
      const srcAnnot = own(srcAnnots.get(i))
      if (!srcAnnot.isDictionary()) {
        continue
      }
      const destAnnot = own(destDoc.addObject(own(destDoc.newDictionary())))
      const srcAnnotIndirect = srcAnnot.isIndirect() ? srcAnnot.asIndirect() : null
      if (srcAnnotIndirect !== null) {
        siblingMap.set(srcAnnotIndirect, destAnnot)
      }
      entries.push({ srcAnnot, destAnnot, srcAnnotIndirect })
    }

    // Pass 2: graft dictionary entries except /P and non-sibling /Parent,
    // rewriting /Dest, /A, and /AA to remap retained pages and prune unexported targets,
    // remapping same-page sibling indirect refs, and recording Widget entries.
    for (const { srcAnnot, destAnnot, srcAnnotIndirect } of entries) {
      withPdfHandles((ownEntry) => {
        const subtypeObj = ownEntry(srcAnnot.get('Subtype'))
        const subtypeName = subtypeObj.isName() ? subtypeObj.asName() : ''
        const isWidget = subtypeName === 'Widget'
        const isLink = subtypeName === 'Link'
        let srcHadDestOrAction = false
        let destKeptDestOrAction = false

        srcAnnot.forEach((val, key) => {
          const ownedVal = ownEntry(val)
          // Skip /P so grafting never pulls the source /Pages tree or cross-doc parent refs.
          if (typeof key !== 'string' || key === 'P') {
            return
          }
          // Widget /Parent belongs to the /AcroForm field tree and is rebuilt separately
          // to prevent /Parent -> /Kids -> sibling Widget /P from pulling unexported pages.
          if (key === 'Parent' && isWidget) {
            return
          }
          if (key === 'Dest') {
            srcHadDestOrAction = true
            const rewrittenDest = rewriteDestinationObject(
              destDoc,
              sourceDoc,
              ownedVal,
              pageMap,
              false,
            )
            if (rewrittenDest !== null) {
              destAnnot.put('Dest', ownEntry(rewrittenDest))
              destKeptDestOrAction = true
            }
            return
          }
          if (key === 'A') {
            srcHadDestOrAction = true
            const rewrittenAction = rewriteActionObject(
              destDoc,
              sourceDoc,
              graftMap,
              ownedVal,
              pageMap,
              new Set<number>(),
              0,
            )
            if (rewrittenAction !== null) {
              destAnnot.put('A', ownEntry(rewrittenAction))
              destKeptDestOrAction = true
            }
            return
          }
          if (key === 'AA') {
            const rewrittenAa = rewriteAdditionalActionsObject(
              destDoc,
              sourceDoc,
              graftMap,
              ownedVal,
              pageMap,
            )
            if (rewrittenAa !== null) {
              destAnnot.put('AA', ownEntry(rewrittenAa))
            }
            return
          }
          if (ownedVal.isIndirect()) {
            const refIndirect = ownedVal.asIndirect()
            if (key !== 'Parent' || refIndirect !== srcAnnotIndirect) {
              const remappedSibling = siblingMap.get(refIndirect)
              if (remappedSibling) {
                destAnnot.put(key, remappedSibling)
                return
              }
            }
          }
          // Never graft a non-sibling /Parent reference directly.
          if (key === 'Parent') {
            return
          }
          const graftedVal = ownEntry(graftMap.graftObject(ownedVal))
          destAnnot.put(key, graftedVal)
        })

        // Drop empty-shell /Link annotations whose /Dest and /A were both pruned.
        if (isLink && srcHadDestOrAction && !destKeptDestOrAction) {
          return
        }

        destAnnot.put('P', destPageObj)

        if (isWidget) {
          const srcParentObj = ownEntry(srcAnnot.get('Parent'))
          const srcParentIndirect = srcParentObj.isIndirect() ? srcParentObj.asIndirect() : null
          copiedWidgets.push({
            srcWidgetIndirect: srcAnnotIndirect,
            srcParentIndirect,
            destWidgetIndirect: destAnnot.asIndirect(),
          })
        }

        if (usedWaeIds) {
          deduplicateWaeAnnotationId(destDoc, destAnnot, usedWaeIds)
        }

        destAnnots.push(destAnnot)
      })
    }

    if (destAnnots.length > 0) {
      destPageObj.put('Annots', destAnnots)
    }
  })
}

function linkFieldChildToParent(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  childDestIndirect: number,
  parentDestIndirect: number,
  kidsByDestField: Map<number, number[]>,
  kidSetsByDestField: Map<number, Set<number>>,
): void {
  withPdfHandles((own) => {
    const childRef = own(destDoc.newIndirect(childDestIndirect))
    const parentRef = own(destDoc.newIndirect(parentDestIndirect))
    childRef.put('Parent', parentRef)
  })
  let kids = kidsByDestField.get(parentDestIndirect)
  let kidSet = kidSetsByDestField.get(parentDestIndirect)
  if (!kids || !kidSet) {
    kids = []
    kidSet = new Set<number>()
    kidsByDestField.set(parentDestIndirect, kids)
    kidSetsByDestField.set(parentDestIndirect, kidSet)
  }
  if (!kidSet.has(childDestIndirect)) {
    kidSet.add(childDestIndirect)
    kids.push(childDestIndirect)
  }
}

function rebuildAcroFormWithGraftMap(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  sourceDoc: InstanceType<typeof mupdf.PDFDocument>,
  graftMap: InstanceType<typeof mupdf.PDFGraftMap>,
  copiedWidgets: readonly CopiedWidgetRecord[],
): void {
  if (copiedWidgets.length === 0) {
    return
  }
  withPdfHandles((own) => {
    const srcRoot = own(sourceDoc.getTrailer().get('Root'))
    if (!srcRoot.isDictionary()) {
      return
    }
    const srcAcroForm = own(srcRoot.get('AcroForm'))
    if (!srcAcroForm.isDictionary()) {
      return
    }
    const destRoot = own(destDoc.getTrailer().get('Root'))
    if (!destRoot.isDictionary()) {
      return
    }

    const rebuiltFields = new Map<number, number>()
    const srcWidgetToDestWidget = new Map<number, number>()
    const kidsByDestField = new Map<number, number[]>()
    const kidSetsByDestField = new Map<number, Set<number>>()
    const topLevelFieldIndirects: number[] = []
    const topLevelFieldSet = new Set<number>()

    const addTopLevelField = (destIndirect: number): void => {
      if (!topLevelFieldSet.has(destIndirect)) {
        topLevelFieldSet.add(destIndirect)
        topLevelFieldIndirects.push(destIndirect)
      }
    }

    for (const widget of copiedWidgets) {
      if (widget.srcWidgetIndirect !== null && !srcWidgetToDestWidget.has(widget.srcWidgetIndirect)) {
        srcWidgetToDestWidget.set(widget.srcWidgetIndirect, widget.destWidgetIndirect)
      }

      if (widget.srcParentIndirect === null) {
        addTopLevelField(widget.destWidgetIndirect)
        continue
      }

      const visited = new Set<number>()
      if (widget.srcWidgetIndirect !== null) {
        visited.add(widget.srcWidgetIndirect)
      }

      let childDestIndirect = widget.destWidgetIndirect
      let currentSrcIndirect: number | null = widget.srcParentIndirect
      let depth = 0
      let attachedToParent = false
      let reachedRoot = false

      while (currentSrcIndirect !== null && depth < MAX_ACROFORM_DEPTH) {
        if (visited.has(currentSrcIndirect)) {
          break
        }
        visited.add(currentSrcIndirect)
        depth += 1

        const existingDestParent = rebuiltFields.get(currentSrcIndirect)
        if (existingDestParent !== undefined) {
          linkFieldChildToParent(
            destDoc,
            childDestIndirect,
            existingDestParent,
            kidsByDestField,
            kidSetsByDestField,
          )
          attachedToParent = true
          reachedRoot = true
          break
        }

        const stepResult = withPdfHandles((ownStep) => {
          const srcFieldObj = ownStep(sourceDoc.newIndirect(currentSrcIndirect!))
          if (!srcFieldObj.isDictionary()) {
            return { ok: false as const, destFieldIndirect: 0, nextParentIndirect: null }
          }
          const destFieldDict = ownStep(destDoc.newDictionary())
          srcFieldObj.forEach((val, key) => {
            const ownedVal = ownStep(val)
            if (typeof key !== 'string' || !SAFE_ACROFORM_FIELD_KEYS.has(key)) {
              return
            }
            const graftedVal = ownStep(graftMap.graftObject(ownedVal))
            destFieldDict.put(key, graftedVal)
          })
          const destFieldRef = ownStep(destDoc.addObject(destFieldDict))
          const destFieldIndirect = destFieldRef.asIndirect()

          const nextParentObj = ownStep(srcFieldObj.get('Parent'))
          const nextParentIndirect = nextParentObj.isIndirect() && nextParentObj.isDictionary()
            ? nextParentObj.asIndirect()
            : null

          return { ok: true as const, destFieldIndirect, nextParentIndirect }
        })

        if (!stepResult.ok) {
          break
        }

        rebuiltFields.set(currentSrcIndirect, stepResult.destFieldIndirect)
        linkFieldChildToParent(
          destDoc,
          childDestIndirect,
          stepResult.destFieldIndirect,
          kidsByDestField,
          kidSetsByDestField,
        )
        attachedToParent = true

        if (stepResult.nextParentIndirect === null || visited.has(stepResult.nextParentIndirect)) {
          addTopLevelField(stepResult.destFieldIndirect)
          reachedRoot = true
          break
        }

        childDestIndirect = stepResult.destFieldIndirect
        currentSrcIndirect = stepResult.nextParentIndirect
      }

      if (attachedToParent && !reachedRoot) {
        addTopLevelField(childDestIndirect)
      }
    }

    if (topLevelFieldIndirects.length === 0) {
      return
    }

    // Write filtered /Kids arrays onto each rebuilt parent field dictionary.
    for (const [parentDestIndirect, kidIndirects] of kidsByDestField.entries()) {
      withPdfHandles((ownKids) => {
        const parentRef = ownKids(destDoc.newIndirect(parentDestIndirect))
        const kidsArr = ownKids(destDoc.newArray())
        for (const kidIndirect of kidIndirects) {
          kidsArr.push(ownKids(destDoc.newIndirect(kidIndirect)))
        }
        parentRef.put('Kids', kidsArr)
      })
    }

    const existingDestAcroForm = own(destRoot.get('AcroForm'))
    const destAcroForm = existingDestAcroForm.isDictionary()
      ? existingDestAcroForm
      : own(destDoc.addObject(own(destDoc.newDictionary())))
    if (!existingDestAcroForm.isDictionary()) {
      destRoot.put('AcroForm', destAcroForm)
    }

    // Copy safe top-level AcroForm settings/resources without grafting original /Fields.
    for (const key of SAFE_ACROFORM_TOP_KEYS) {
      withPdfHandles((ownKey) => {
        const existingVal = ownKey(destAcroForm.get(key))
        if (!existingVal.isNull()) {
          return
        }
        const srcVal = ownKey(srcAcroForm.get(key))
        if (!srcVal.isNull()) {
          destAcroForm.put(key, ownKey(graftMap.graftObject(srcVal)))
        }
      })
    }

    // Append rebuilt top-level fields to /AcroForm /Fields (preserving existing fields on merge).
    const existingFields = own(destAcroForm.get('Fields'))
    const destFields = existingFields.isArray() ? existingFields : own(destDoc.newArray())
    const existingFieldIndirects = new Set<number>()
    if (existingFields.isArray()) {
      for (let i = 0; i < existingFields.length; i += 1) {
        const item = own(existingFields.get(i))
        if (item.isIndirect()) {
          existingFieldIndirects.add(item.asIndirect())
        }
      }
    }
    for (const fieldIndirect of topLevelFieldIndirects) {
      if (!existingFieldIndirects.has(fieldIndirect)) {
        existingFieldIndirects.add(fieldIndirect)
        destFields.push(own(destDoc.newIndirect(fieldIndirect)))
      }
    }
    destAcroForm.put('Fields', destFields)

    // Filter /CO (calculation order) to only include surviving rebuilt fields/widgets.
    const srcCo = own(srcAcroForm.get('CO'))
    if (srcCo.isArray() && srcCo.length > 0) {
      const existingCo = own(destAcroForm.get('CO'))
      const destCo = existingCo.isArray() ? existingCo : own(destDoc.newArray())
      const existingCoIndirects = new Set<number>()
      if (existingCo.isArray()) {
        for (let i = 0; i < existingCo.length; i += 1) {
          const item = own(existingCo.get(i))
          if (item.isIndirect()) {
            existingCoIndirects.add(item.asIndirect())
          }
        }
      }
      let addedCo = false
      for (let i = 0; i < srcCo.length; i += 1) {
        const srcEntry = own(srcCo.get(i))
        if (!srcEntry.isIndirect()) {
          continue
        }
        const srcNum = srcEntry.asIndirect()
        const mappedNum = rebuiltFields.get(srcNum) ?? srcWidgetToDestWidget.get(srcNum)
        if (mappedNum !== undefined && !existingCoIndirects.has(mappedNum)) {
          existingCoIndirects.add(mappedNum)
          destCo.push(own(destDoc.newIndirect(mappedNum)))
          addedCo = true
        }
      }
      if (addedCo && !existingCo.isArray()) {
        destAcroForm.put('CO', destCo)
      }
    }
  })
}

/**
 * Graft pages from `sourceDoc` into `destDoc` using a single shared `PDFGraftMap`,
 * copying each source page's `/Annots` entries with remapped `/P` references,
 * rebuilding a filtered `/AcroForm` field tree for copied widgets, and
 * optional WAE UUID deduplication.
 */
export function graftPagesWithAnnotations({
  destDoc,
  sourceDoc,
  pages,
  shrinkInterval,
  usedWaeIds,
}: GraftPagesWithAnnotationsOptions): void {
  const graftMap = destDoc.newGraftMap()
  const copiedWidgets: CopiedWidgetRecord[] = []
  try {
    // Phase 1: graft all requested pages first so every destination /Page indirect
    // object exists before any annotation /Dest or /A GoTo reference is rewritten.
    const graftedPages: Array<{ sourcePageIndex: number; resolvedDestIndex: number }> = []
    for (let i = 0; i < pages.length; i += 1) {
      const { sourcePageIndex, destPageIndex } = pages[i]!
      graftMap.graftPage(destPageIndex, sourceDoc, sourcePageIndex)
      const resolvedDestIndex = destPageIndex < 0
        ? destDoc.countPages() - 1
        : destPageIndex
      graftedPages.push({ sourcePageIndex, resolvedDestIndex })
      if (shrinkInterval > 0 && (i + 1) % shrinkInterval === 0) {
        trimStore(0)
      }
    }

    const srcPageIndirectToDestPageIndirect = new Map<number, number>()
    const srcPageIndexToDestPageIndirect = new Map<number, number>()
    const allSourcePageIndirects = new Set<number>()
    withPdfHandles((own) => {
      for (const { sourcePageIndex, resolvedDestIndex } of graftedPages) {
        const srcPageObj = own(sourceDoc.findPage(sourcePageIndex))
        const destPageObj = own(destDoc.findPage(resolvedDestIndex))
        if (srcPageObj.isIndirect() && destPageObj.isIndirect()) {
          const srcIndirect = srcPageObj.asIndirect()
          const destIndirect = destPageObj.asIndirect()
          if (!srcPageIndirectToDestPageIndirect.has(srcIndirect)) {
            srcPageIndirectToDestPageIndirect.set(srcIndirect, destIndirect)
          }
          if (!srcPageIndexToDestPageIndirect.has(sourcePageIndex)) {
            srcPageIndexToDestPageIndirect.set(sourcePageIndex, destIndirect)
          }
        }
      }
      const totalSourcePages = sourceDoc.countPages()
      for (let pageIdx = 0; pageIdx < totalSourcePages; pageIdx += 1) {
        const srcPageObj = own(sourceDoc.findPage(pageIdx))
        if (srcPageObj.isIndirect()) {
          allSourcePageIndirects.add(srcPageObj.asIndirect())
        }
      }
    })

    const pageMap: GraftedPageMap = {
      srcPageIndirectToDestPageIndirect,
      srcPageIndexToDestPageIndirect,
      allSourcePageIndirects,
    }

    // Phase 2: copy page annotations using the complete page mapping so forward and
    // backward internal links remap cleanly without pulling unexported source pages.
    for (let i = 0; i < graftedPages.length; i += 1) {
      const { sourcePageIndex, resolvedDestIndex } = graftedPages[i]!
      copyPageAnnotationsWithGraftMap(
        destDoc,
        sourceDoc,
        graftMap,
        sourcePageIndex,
        resolvedDestIndex,
        pageMap,
        copiedWidgets,
        usedWaeIds,
      )
      if (shrinkInterval > 0 && (i + 1) % shrinkInterval === 0) {
        trimStore(0)
      }
    }

    rebuildAcroFormWithGraftMap(destDoc, sourceDoc, graftMap, copiedWidgets)
  } finally {
    destroyObject(graftMap)
  }
}
