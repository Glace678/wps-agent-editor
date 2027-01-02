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
const MAX_ACTION_DEPTH = 32

/**
 * Remap an explicit destination array (`[page /XYZ ...]`) using `srcPageToDestPageMap`.
 * Returns a newly allocated destination array owned by `destDoc` when the target page
 * was exported/merged, or `null` when the target page is not in `srcPageToDestPageMap`
 * (never calling `graftMap.graftObject` on a source `/Page` reference).
 * The caller is responsible for destroying the returned PDFObject.
 */
function remapExplicitDestination(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  graftMap: InstanceType<typeof mupdf.PDFGraftMap>,
  destObj: InstanceType<typeof mupdf.PDFObject>,
  srcPageToDestPageMap: ReadonlyMap<number, number>,
): InstanceType<typeof mupdf.PDFObject> | null {
  if (!destObj.isArray() || destObj.length === 0) {
    return null
  }
  const destPageIndirect = withPdfHandles((own) => {
    const firstElem = own(destObj.get(0))
    if (!firstElem.isIndirect()) {
      return null
    }
    return srcPageToDestPageMap.get(firstElem.asIndirect()) ?? null
  })
  if (destPageIndirect === null) {
    return null
  }

  const remapped = destDoc.newArray()
  try {
    withPdfHandles((own) => {
      remapped.push(own(destDoc.newIndirect(destPageIndirect)))
      for (let i = 1; i < destObj.length; i += 1) {
        const elem = own(destObj.get(i))
        remapped.push(own(graftMap.graftObject(elem)))
      }
    })
    return remapped
  } catch (error) {
    destroyObject(remapped)
    throw error
  }
}

function remapActionNext(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  graftMap: InstanceType<typeof mupdf.PDFGraftMap>,
  nextObj: InstanceType<typeof mupdf.PDFObject>,
  srcPageToDestPageMap: ReadonlyMap<number, number>,
  visited: Set<number>,
  depth: number,
): InstanceType<typeof mupdf.PDFObject> | null {
  if (nextObj.isDictionary()) {
    return remapActionDictionary(destDoc, graftMap, nextObj, srcPageToDestPageMap, visited, depth)
  }
  if (nextObj.isArray()) {
    const remappedList = destDoc.newArray()
    try {
      withPdfHandles((own) => {
        for (let i = 0; i < nextObj.length; i += 1) {
          const item = own(nextObj.get(i))
          if (!item.isDictionary()) {
            continue
          }
          const remappedItem = remapActionDictionary(
            destDoc,
            graftMap,
            item,
            srcPageToDestPageMap,
            visited,
            depth,
          )
          if (remappedItem) {
            remappedList.push(own(remappedItem))
          }
        }
      })
      if (remappedList.length === 0) {
        destroyObject(remappedList)
        return null
      }
      return remappedList
    } catch (error) {
      destroyObject(remappedList)
      throw error
    }
  }
  return null
}

function remapActionDictionary(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  graftMap: InstanceType<typeof mupdf.PDFGraftMap>,
  actionObj: InstanceType<typeof mupdf.PDFObject>,
  srcPageToDestPageMap: ReadonlyMap<number, number>,
  visited: Set<number>,
  depth: number,
): InstanceType<typeof mupdf.PDFObject> | null {
  if (depth >= MAX_ACTION_DEPTH || !actionObj.isDictionary()) {
    return null
  }
  const indirectNum = actionObj.isIndirect() ? actionObj.asIndirect() : null
  if (indirectNum !== null) {
    if (visited.has(indirectNum)) {
      return null
    }
    visited.add(indirectNum)
  }

  try {
    const { isGoToExplicit, hasNext } = withPdfHandles((own) => {
      const subtypeObj = own(actionObj.get('S'))
      const isGoTo = subtypeObj.isName() && subtypeObj.asName() === 'GoTo'
      const dObj = isGoTo ? own(actionObj.get('D')) : null
      const nextObj = own(actionObj.get('Next'))
      return {
        isGoToExplicit: Boolean(isGoTo && dObj && dObj.isArray()),
        hasNext: !nextObj.isNull(),
      }
    })

    if (!isGoToExplicit && !hasNext) {
      // Safe to graft directly (e.g. /URI, /GoToR, or /GoTo with named string/Name destination).
      return graftMap.graftObject(actionObj)
    }

    let remappedD: InstanceType<typeof mupdf.PDFObject> | null = null
    if (isGoToExplicit) {
      remappedD = withPdfHandles((own) => {
        const dObj = own(actionObj.get('D'))
        return remapExplicitDestination(destDoc, graftMap, dObj, srcPageToDestPageMap)
      })
      if (!remappedD) {
        return null
      }
    }

    try {
      const destAction = destDoc.newDictionary()
      try {
        withPdfHandles((own) => {
          actionObj.forEach((val, key) => {
            const ownedVal = own(val)
            if (typeof key !== 'string') {
              return
            }
            if (key === 'D' && remappedD) {
              destAction.put('D', remappedD)
              return
            }
            if (key === 'Next') {
              const remappedNext = remapActionNext(
                destDoc,
                graftMap,
                ownedVal,
                srcPageToDestPageMap,
                visited,
                depth + 1,
              )
              if (remappedNext) {
                destAction.put('Next', own(remappedNext))
              }
              return
            }
            destAction.put(key, own(graftMap.graftObject(ownedVal)))
          })
        })
        return destAction
      } catch (error) {
        destroyObject(destAction)
        throw error
      }
    } finally {
      destroyObject(remappedD)
    }
  } finally {
    if (indirectNum !== null) {
      visited.delete(indirectNum)
    }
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
  destPageIndirect: number | null,
  fallbackDestPageIndex: number,
  srcPageToDestPageMap: ReadonlyMap<number, number>,
  copiedWidgets: CopiedWidgetRecord[],
  usedWaeIds?: Set<string>,
): void {
  withPdfHandles((own) => {
    const srcPageObj = own(sourceDoc.findPage(sourcePageIndex))
    const srcAnnots = own(srcPageObj.get('Annots'))
    if (!srcAnnots.isArray() || srcAnnots.length === 0) {
      return
    }

    const destPageObj = destPageIndirect !== null
      ? own(destDoc.newIndirect(destPageIndirect))
      : own(destDoc.findPage(fallbackDestPageIndex))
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
    // remapping same-page sibling indirect refs and recording Widget entries.
    for (const { srcAnnot, destAnnot, srcAnnotIndirect } of entries) {
      withPdfHandles((ownEntry) => {
        const subtypeObj = ownEntry(srcAnnot.get('Subtype'))
        const isWidget = subtypeObj.isName() && subtypeObj.asName() === 'Widget'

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
          // Remap or prune explicit /Dest page references so grafting never pulls
          // unexported source /Pages trees or creates orphan /Page objects.
          if (key === 'Dest' && ownedVal.isArray()) {
            const remappedDest = remapExplicitDestination(
              destDoc,
              graftMap,
              ownedVal,
              srcPageToDestPageMap,
            )
            if (remappedDest) {
              destAnnot.put('Dest', ownEntry(remappedDest))
            }
            return
          }
          // Remap or prune /A (/GoTo /D and recursive /Next chains) page references.
          if (key === 'A' && ownedVal.isDictionary()) {
            const remappedAction = remapActionDictionary(
              destDoc,
              graftMap,
              ownedVal,
              srcPageToDestPageMap,
              new Set<number>(),
              0,
            )
            if (remappedAction) {
              destAnnot.put('A', ownEntry(remappedAction))
            }
            return
          }
          const graftedVal = ownEntry(graftMap.graftObject(ownedVal))
          destAnnot.put(key, graftedVal)
        })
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
  const srcPageToDestPageMap = new Map<number, number>()
  const resolvedPages: Array<{
    sourcePageIndex: number
    destPageIndirect: number | null
    resolvedDestIndex: number
  }> = []

  try {
    // Phase 1: graft all pages first and build source page indirect -> destination page
    // indirect map (retaining the first destination mapping when a source page is exported
    // multiple times) so annotation /Dest and /A (/GoTo) links can be remapped accurately.
    for (let i = 0; i < pages.length; i += 1) {
      const { sourcePageIndex, destPageIndex } = pages[i]!
      graftMap.graftPage(destPageIndex, sourceDoc, sourcePageIndex)
      const resolvedDestIndex = destPageIndex < 0
        ? destDoc.countPages() - 1
        : destPageIndex
      const { srcPageIndirect, destPageIndirect } = withPdfHandles((own) => {
        const srcPageObj = own(sourceDoc.findPage(sourcePageIndex))
        const destPageObj = own(destDoc.findPage(resolvedDestIndex))
        return {
          srcPageIndirect: srcPageObj.isIndirect() ? srcPageObj.asIndirect() : null,
          destPageIndirect: destPageObj.isIndirect() ? destPageObj.asIndirect() : null,
        }
      })
      if (
        srcPageIndirect !== null
        && destPageIndirect !== null
        && !srcPageToDestPageMap.has(srcPageIndirect)
      ) {
        srcPageToDestPageMap.set(srcPageIndirect, destPageIndirect)
      }
      resolvedPages.push({ sourcePageIndex, destPageIndirect, resolvedDestIndex })
      if (shrinkInterval > 0 && (i + 1) % shrinkInterval === 0) {
        trimStore(0)
      }
    }

    // Phase 2: copy annotations using the saved destination page indirect references
    // (immune to index shifts from non-tail insertions) and the prebuilt page map.
    for (let i = 0; i < resolvedPages.length; i += 1) {
      const { sourcePageIndex, destPageIndirect, resolvedDestIndex } = resolvedPages[i]!
      copyPageAnnotationsWithGraftMap(
        destDoc,
        sourceDoc,
        graftMap,
        sourcePageIndex,
        destPageIndirect,
        resolvedDestIndex,
        srcPageToDestPageMap,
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
