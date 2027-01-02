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
const MAX_ACTION_DEPTH = 64
const MAX_GRAFT_OBJECT_DEPTH = 32

type PdfHandleOwner = <V extends { destroy(): void }>(handle: V) => V

function isPageOrPagesObject(obj: InstanceType<typeof mupdf.PDFObject>): boolean {
  if (obj.isStream() || !obj.isDictionary()) {
    return false
  }
  return withPdfHandles((own) => {
    const typeObj = own(obj.get('Type'))
    if (!typeObj.isName()) {
      return false
    }
    const typeName = typeObj.asName()
    return typeName === 'Page' || typeName === 'Pages'
  })
}

function hasPageOrPagesRef(
  obj: InstanceType<typeof mupdf.PDFObject>,
  visited: Set<number> = new Set(),
  depth = 0,
): boolean {
  if (obj.isStream()) {
    return false
  }
  if (isPageOrPagesObject(obj)) {
    return true
  }
  if (depth >= MAX_GRAFT_OBJECT_DEPTH) {
    return true
  }
  if (obj.isIndirect()) {
    const indirect = obj.asIndirect()
    if (visited.has(indirect)) {
      return false
    }
    visited.add(indirect)
  }
  if (obj.isArray()) {
    let found = false
    withPdfHandles((own) => {
      for (let i = 0; i < obj.length; i += 1) {
        const item = own(obj.get(i))
        if (hasPageOrPagesRef(item, visited, depth + 1)) {
          found = true
          return
        }
      }
    })
    return found
  }
  if (obj.isDictionary()) {
    let found = false
    withPdfHandles((own) => {
      obj.forEach((val) => {
        if (found) return
        const ownedVal = own(val)
        if (hasPageOrPagesRef(ownedVal, visited, depth + 1)) {
          found = true
        }
      })
    })
    return found
  }
  return false
}

/**
 * Safely graft an arbitrary PDF object while guaranteeing that no unexported
 * source `/Page` or `/Pages` object is ever passed to `graftMap.graftObject`.
 * Mapped source `/Page` references are remapped to their destination indirect ref.
 * Returns `null` only when the value itself is an unmapped `/Page`/`/Pages` object
 * (or a cycle/depth guard hit) and must be omitted.
 */
function safeGraftValue(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  graftMap: InstanceType<typeof mupdf.PDFGraftMap>,
  srcObj: InstanceType<typeof mupdf.PDFObject>,
  sourcePageMap: ReadonlyMap<number, number>,
  own: PdfHandleOwner,
  visited: Set<number> = new Set(),
  depth = 0,
): InstanceType<typeof mupdf.PDFObject> | null {
  if (srcObj.isNull()) {
    return own(graftMap.graftObject(srcObj))
  }
  if (srcObj.isStream()) {
    return own(graftMap.graftObject(srcObj))
  }
  if (isPageOrPagesObject(srcObj)) {
    if (srcObj.isIndirect()) {
      const mappedDestIndirect = sourcePageMap.get(srcObj.asIndirect())
      if (mappedDestIndirect !== undefined) {
        return own(destDoc.newIndirect(mappedDestIndirect))
      }
    }
    return null
  }
  if (depth >= MAX_GRAFT_OBJECT_DEPTH) {
    return null
  }
  if (!hasPageOrPagesRef(srcObj)) {
    return own(graftMap.graftObject(srcObj))
  }

  const indirect = srcObj.isIndirect() ? srcObj.asIndirect() : null
  if (indirect !== null) {
    if (visited.has(indirect)) {
      return null
    }
    visited.add(indirect)
  }

  try {
    if (srcObj.isArray()) {
      const destArr = own(destDoc.newArray())
      for (let i = 0; i < srcObj.length; i += 1) {
        const item = own(srcObj.get(i))
        const graftedItem = safeGraftValue(destDoc, graftMap, item, sourcePageMap, own, visited, depth + 1)
        if (graftedItem !== null) {
          destArr.push(graftedItem)
        }
      }
      return destArr
    }
    if (srcObj.isDictionary()) {
      const destDict = own(destDoc.newDictionary())
      srcObj.forEach((val, key) => {
        const ownedVal = own(val)
        if (typeof key !== 'string') {
          return
        }
        const graftedVal = safeGraftValue(destDoc, graftMap, ownedVal, sourcePageMap, own, visited, depth + 1)
        if (graftedVal !== null) {
          destDict.put(key, graftedVal)
        }
      })
      return destDict
    }
    return own(graftMap.graftObject(srcObj))
  } finally {
    if (indirect !== null) {
      visited.delete(indirect)
    }
  }
}

type DestinationRewriteResult =
  | { kind: 'kept'; value: InstanceType<typeof mupdf.PDFObject> }
  | { kind: 'dangling' }

function rewriteDestination(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  graftMap: InstanceType<typeof mupdf.PDFGraftMap>,
  srcDest: InstanceType<typeof mupdf.PDFObject>,
  sourcePageMap: ReadonlyMap<number, number>,
  own: PdfHandleOwner,
): DestinationRewriteResult {
  if (srcDest.isArray()) {
    if (srcDest.length === 0) {
      return { kind: 'dangling' }
    }
    const firstElem = own(srcDest.get(0))
    if (firstElem.isNull()) {
      return { kind: 'dangling' }
    }
    if (isPageOrPagesObject(firstElem)) {
      const mappedDestIndirect = firstElem.isIndirect()
        ? sourcePageMap.get(firstElem.asIndirect())
        : undefined
      if (mappedDestIndirect === undefined) {
        return { kind: 'dangling' }
      }
      const destArr = own(destDoc.newArray())
      destArr.push(own(destDoc.newIndirect(mappedDestIndirect)))
      for (let i = 1; i < srcDest.length; i += 1) {
        const param = own(srcDest.get(i))
        const graftedParam = safeGraftValue(destDoc, graftMap, param, sourcePageMap, own)
        destArr.push(graftedParam ?? own(destDoc.newNull()))
      }
      return { kind: 'kept', value: destArr }
    }
    // Non-page destination array (unexpected in internal /GoTo or /Dest): safely graft without pulling pages.
    const graftedFirst = safeGraftValue(destDoc, graftMap, firstElem, sourcePageMap, own)
    if (graftedFirst === null) {
      return { kind: 'dangling' }
    }
    const destArr = own(destDoc.newArray())
    destArr.push(graftedFirst)
    for (let i = 1; i < srcDest.length; i += 1) {
      const param = own(srcDest.get(i))
      const graftedParam = safeGraftValue(destDoc, graftMap, param, sourcePageMap, own)
      destArr.push(graftedParam ?? own(destDoc.newNull()))
    }
    return { kind: 'kept', value: destArr }
  }

  // Named destinations (string or name) contain no /Page indirect refs and never pull the source /Pages tree.
  if (srcDest.isString() || srcDest.isName()) {
    return { kind: 'kept', value: own(graftMap.graftObject(srcDest)) }
  }

  return { kind: 'dangling' }
}

function attachNextActions(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  actionDict: InstanceType<typeof mupdf.PDFObject>,
  survivingNext: readonly InstanceType<typeof mupdf.PDFObject>[],
  own: PdfHandleOwner,
): void {
  if (survivingNext.length === 1) {
    actionDict.put('Next', survivingNext[0]!)
  } else if (survivingNext.length > 1) {
    const nextArr = own(destDoc.newArray())
    for (const nextAction of survivingNext) {
      nextArr.push(nextAction)
    }
    actionDict.put('Next', nextArr)
  }
}

function cloneDictShallow(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  dict: InstanceType<typeof mupdf.PDFObject>,
  own: PdfHandleOwner,
): InstanceType<typeof mupdf.PDFObject> {
  const cloned = own(destDoc.newDictionary())
  dict.forEach((val, key) => {
    const ownedVal = own(val)
    if (typeof key === 'string') {
      cloned.put(key, ownedVal)
    }
  })
  return cloned
}

function mergeActionsIntoSingle(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  actions: readonly InstanceType<typeof mupdf.PDFObject>[],
  own: PdfHandleOwner,
): InstanceType<typeof mupdf.PDFObject> | null {
  if (actions.length === 0) {
    return null
  }
  if (actions.length === 1) {
    return actions[0]!
  }
  const head = actions[0]!
  const target = head.isIndirect() ? cloneDictShallow(destDoc, head, own) : head
  const existingNext = own(target.get('Next'))
  const nextArr = own(destDoc.newArray())
  if (!existingNext.isNull()) {
    if (existingNext.isArray()) {
      for (let i = 0; i < existingNext.length; i += 1) {
        nextArr.push(own(existingNext.get(i)))
      }
    } else {
      nextArr.push(existingNext)
    }
  }
  for (let i = 1; i < actions.length; i += 1) {
    nextArr.push(actions[i]!)
  }
  target.put('Next', nextArr)
  return target
}

function rewriteActionToList(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  graftMap: InstanceType<typeof mupdf.PDFGraftMap>,
  srcAction: InstanceType<typeof mupdf.PDFObject>,
  sourcePageMap: ReadonlyMap<number, number>,
  own: PdfHandleOwner,
  visited: Set<number> = new Set(),
  depth = 0,
): Array<InstanceType<typeof mupdf.PDFObject>> {
  if (depth >= MAX_ACTION_DEPTH || srcAction.isNull()) {
    return []
  }

  if (srcAction.isArray()) {
    const results: Array<InstanceType<typeof mupdf.PDFObject>> = []
    for (let i = 0; i < srcAction.length; i += 1) {
      const item = own(srcAction.get(i))
      const rewritten = rewriteActionToList(
        destDoc,
        graftMap,
        item,
        sourcePageMap,
        own,
        visited,
        depth + 1,
      )
      results.push(...rewritten)
    }
    return results
  }

  if (!srcAction.isDictionary() || srcAction.isStream()) {
    return []
  }

  const indirect = srcAction.isIndirect() ? srcAction.asIndirect() : null
  if (indirect !== null) {
    if (visited.has(indirect)) {
      return []
    }
    visited.add(indirect)
  }

  try {
    const sObj = own(srcAction.get('S'))
    const actionType = sObj.isName() ? sObj.asName() : ''
    const nextObj = own(srcAction.get('Next'))
    const survivingNext = nextObj.isNull()
      ? []
      : rewriteActionToList(destDoc, graftMap, nextObj, sourcePageMap, own, visited, depth + 1)

    if (actionType === 'GoTo') {
      const dObj = own(srcAction.get('D'))
      const destResult = dObj.isNull()
        ? ({ kind: 'dangling' } as const)
        : rewriteDestination(destDoc, graftMap, dObj, sourcePageMap, own)

      if (destResult.kind === 'dangling') {
        // Strip the dangling /GoTo branch while preserving any surviving /Next branches.
        return survivingNext
      }

      const destAction = own(destDoc.newDictionary())
      srcAction.forEach((val, key) => {
        const ownedVal = own(val)
        if (typeof key !== 'string' || key === 'D' || key === 'Next') {
          return
        }
        const graftedVal = safeGraftValue(destDoc, graftMap, ownedVal, sourcePageMap, own)
        if (graftedVal !== null) {
          destAction.put(key, graftedVal)
        }
      })
      destAction.put('D', destResult.value)
      attachNextActions(destDoc, destAction, survivingNext, own)
      return [destAction]
    }

    // Non-/GoTo action (e.g. /URI, /GoToR, /Named, /JavaScript):
    // fast-path graft directly when there is no /Next and no embedded /Page refs.
    if (nextObj.isNull() && !hasPageOrPagesRef(srcAction)) {
      return [own(graftMap.graftObject(srcAction))]
    }

    const destAction = own(destDoc.newDictionary())
    srcAction.forEach((val, key) => {
      const ownedVal = own(val)
      if (typeof key !== 'string' || key === 'Next') {
        return
      }
      const graftedVal = safeGraftValue(destDoc, graftMap, ownedVal, sourcePageMap, own)
      if (graftedVal !== null) {
        destAction.put(key, graftedVal)
      }
    })
    attachNextActions(destDoc, destAction, survivingNext, own)
    return [destAction]
  } finally {
    if (indirect !== null) {
      visited.delete(indirect)
    }
  }
}

function rewriteAction(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  graftMap: InstanceType<typeof mupdf.PDFGraftMap>,
  srcAction: InstanceType<typeof mupdf.PDFObject>,
  sourcePageMap: ReadonlyMap<number, number>,
  own: PdfHandleOwner,
): DestinationRewriteResult {
  const surviving = rewriteActionToList(destDoc, graftMap, srcAction, sourcePageMap, own)
  const merged = mergeActionsIntoSingle(destDoc, surviving, own)
  if (merged === null) {
    return { kind: 'dangling' }
  }
  return { kind: 'kept', value: merged }
}

function rewriteAdditionalActions(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  graftMap: InstanceType<typeof mupdf.PDFGraftMap>,
  srcAa: InstanceType<typeof mupdf.PDFObject>,
  sourcePageMap: ReadonlyMap<number, number>,
  own: PdfHandleOwner,
): InstanceType<typeof mupdf.PDFObject> | null {
  if (!srcAa.isDictionary() || srcAa.isStream()) {
    return null
  }
  const destAa = own(destDoc.newDictionary())
  let count = 0
  srcAa.forEach((val, key) => {
    const ownedVal = own(val)
    if (typeof key !== 'string') {
      return
    }
    const rewritten = rewriteAction(destDoc, graftMap, ownedVal, sourcePageMap, own)
    if (rewritten.kind === 'kept') {
      destAa.put(key, rewritten.value)
      count += 1
    }
  })
  return count > 0 ? destAa : null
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
  destPageIndirect: number,
  sourcePageMap: ReadonlyMap<number, number>,
  copiedWidgets: CopiedWidgetRecord[],
  usedWaeIds?: Set<string>,
): void {
  withPdfHandles((own) => {
    const srcPageObj = own(sourceDoc.findPage(sourcePageIndex))
    const srcAnnots = own(srcPageObj.get('Annots'))
    if (!srcAnnots.isArray() || srcAnnots.length === 0) {
      return
    }

    const destPageObj = own(destDoc.newIndirect(destPageIndirect))
    const destAnnots = own(destDoc.newArray())

    // Pass 1: allocate destination indirect annotation dicts for non-Link annotations
    // first and map source indirect numbers -> destination indirect refs so sibling links
    // (such as /Popup <-> /Parent) remap cleanly without pulling source /P or /Pages.
    // Link annotations are allocated in Pass 2 only if their target survives rewriting.
    const entries: Array<{
      srcAnnot: InstanceType<typeof mupdf.PDFObject>
      destAnnot: InstanceType<typeof mupdf.PDFObject> | null
      srcAnnotIndirect: number | null
      isLink: boolean
      isWidget: boolean
    }> = []
    const siblingMap = new Map<number, InstanceType<typeof mupdf.PDFObject>>()

    for (let i = 0; i < srcAnnots.length; i += 1) {
      const srcAnnot = own(srcAnnots.get(i))
      if (!srcAnnot.isDictionary()) {
        continue
      }
      const subtypeObj = own(srcAnnot.get('Subtype'))
      const subtype = subtypeObj.isName() ? subtypeObj.asName() : ''
      const isLink = subtype === 'Link'
      const isWidget = subtype === 'Widget'
      const srcAnnotIndirect = srcAnnot.isIndirect() ? srcAnnot.asIndirect() : null

      if (isLink) {
        entries.push({ srcAnnot, destAnnot: null, srcAnnotIndirect, isLink, isWidget })
        continue
      }

      const destAnnot = own(destDoc.addObject(own(destDoc.newDictionary())))
      if (srcAnnotIndirect !== null) {
        siblingMap.set(srcAnnotIndirect, destAnnot)
      }
      entries.push({ srcAnnot, destAnnot, srcAnnotIndirect, isLink, isWidget })
    }

    // Pass 2: rewrite /Dest, /A, /AA safely using `sourcePageMap`, drop dangling
    // internal Link annotations, and graft remaining dictionary entries without ever
    // passing unexported source /Page objects to `graftMap.graftObject`.
    for (const { srcAnnot, destAnnot, srcAnnotIndirect, isLink, isWidget } of entries) {
      withPdfHandles((ownEntry) => {
        const srcDest = ownEntry(srcAnnot.get('Dest'))
        const srcAction = ownEntry(srcAnnot.get('A'))
        const srcAa = ownEntry(srcAnnot.get('AA'))

        const hasSrcDest = !srcDest.isNull()
        const hasSrcAction = !srcAction.isNull()

        const destResult = hasSrcDest
          ? rewriteDestination(destDoc, graftMap, srcDest, sourcePageMap, ownEntry)
          : null
        const actionResult = hasSrcAction
          ? rewriteAction(destDoc, graftMap, srcAction, sourcePageMap, ownEntry)
          : null

        if (
          isLink
          && (hasSrcDest || hasSrcAction)
          && destResult?.kind !== 'kept'
          && actionResult?.kind !== 'kept'
        ) {
          // Drop dangling internal Link annotation completely to sever source /Pages references.
          return
        }

        const targetAnnot = destAnnot
          ?? ownEntry(destDoc.addObject(ownEntry(destDoc.newDictionary())))

        srcAnnot.forEach((val, key) => {
          const ownedVal = ownEntry(val)
          // Skip /P (set explicitly to destPageObj) and /Dest, /A, /AA (handled above).
          if (
            typeof key !== 'string'
            || key === 'P'
            || key === 'Dest'
            || key === 'A'
            || key === 'AA'
          ) {
            return
          }
          // Widget /Parent belongs to the /AcroForm field tree and is rebuilt separately
          // to prevent /Parent -> /Kids -> sibling Widget /P from pulling unexported pages.
          if (key === 'Parent' && isWidget) {
            return
          }
          if (ownedVal.isIndirect()) {
            const refIndirect = ownedVal.asIndirect()
            if (key !== 'Parent' || refIndirect !== srcAnnotIndirect) {
              const remappedSibling = siblingMap.get(refIndirect)
              if (remappedSibling) {
                targetAnnot.put(key, remappedSibling)
                return
              }
            }
          }
          // Never graft a non-sibling /Parent reference directly.
          if (key === 'Parent') {
            return
          }
          const graftedVal = safeGraftValue(destDoc, graftMap, ownedVal, sourcePageMap, ownEntry)
          if (graftedVal !== null) {
            targetAnnot.put(key, graftedVal)
          }
        })

        if (destResult?.kind === 'kept') {
          targetAnnot.put('Dest', destResult.value)
        }
        if (actionResult?.kind === 'kept') {
          targetAnnot.put('A', actionResult.value)
        }
        if (!srcAa.isNull()) {
          const rewrittenAa = rewriteAdditionalActions(destDoc, graftMap, srcAa, sourcePageMap, ownEntry)
          if (rewrittenAa !== null) {
            targetAnnot.put('AA', rewrittenAa)
          }
        }

        targetAnnot.put('P', destPageObj)

        if (isWidget) {
          const srcParentObj = ownEntry(srcAnnot.get('Parent'))
          const srcParentIndirect = srcParentObj.isIndirect() ? srcParentObj.asIndirect() : null
          copiedWidgets.push({
            srcWidgetIndirect: srcAnnotIndirect,
            srcParentIndirect,
            destWidgetIndirect: targetAnnot.asIndirect(),
          })
        }

        if (usedWaeIds) {
          deduplicateWaeAnnotationId(destDoc, targetAnnot, usedWaeIds)
        }

        destAnnots.push(targetAnnot)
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
 * Graft pages from `sourceDoc` into `destDoc` using a single shared `PDFGraftMap`
 * in two phases:
 * 1. Graft all selected pages first and record `sourcePageIndirect -> destPageIndirect`.
 * 2. Copy each source page's `/Annots` entries with remapped `/P` references,
 *    rewritten internal `/Dest` & `/A` (`/GoTo` + `/Next`) targets, pruning of
 *    dangling internal `Link` annotations, rebuilt filtered `/AcroForm` field tree
 *    for copied widgets, and optional WAE UUID deduplication.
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
    // Phase 1: graft all selected pages first and build sourcePageIndirect -> destPageIndirect map.
    const sourcePageMap = new Map<number, number>()
    const graftedPages: Array<{ sourcePageIndex: number; destPageIndirect: number }> = []
    for (let i = 0; i < pages.length; i += 1) {
      const { sourcePageIndex, destPageIndex } = pages[i]!
      graftMap.graftPage(destPageIndex, sourceDoc, sourcePageIndex)
      const resolvedDestIndex = destPageIndex < 0
        ? destDoc.countPages() - 1
        : destPageIndex
      const pageIndirects = withPdfHandles((own) => {
        const srcPageObj = own(sourceDoc.findPage(sourcePageIndex))
        const destPageObj = own(destDoc.findPage(resolvedDestIndex))
        return {
          srcPageIndirect: srcPageObj.isIndirect() ? srcPageObj.asIndirect() : null,
          destPageIndirect: destPageObj.asIndirect(),
        }
      })
      if (pageIndirects.srcPageIndirect !== null && !sourcePageMap.has(pageIndirects.srcPageIndirect)) {
        sourcePageMap.set(pageIndirects.srcPageIndirect, pageIndirects.destPageIndirect)
      }
      graftedPages.push({
        sourcePageIndex,
        destPageIndirect: pageIndirects.destPageIndirect,
      })
      if (shrinkInterval > 0 && (i + 1) % shrinkInterval === 0) {
        trimStore(0)
      }
    }

    // Phase 2: graft page annotations using the complete source -> destination page map.
    for (let i = 0; i < graftedPages.length; i += 1) {
      const { sourcePageIndex, destPageIndirect } = graftedPages[i]!
      copyPageAnnotationsWithGraftMap(
        destDoc,
        sourceDoc,
        graftMap,
        sourcePageIndex,
        destPageIndirect,
        sourcePageMap,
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
