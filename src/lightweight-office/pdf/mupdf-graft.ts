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

const MAX_OCG_ORDER_DEPTH = 64

type OcBaseState = 'ON' | 'OFF' | 'Unchanged'

const SAFE_OC_DEFAULT_SCALAR_KEYS = [
  'Name',
  'Creator',
  'Intent',
  'ListMode',
] as const

interface GraftedOcgRecord {
  srcIndirect: number | null
  destIndirect: number
}

function normalizeOcBaseState(obj: InstanceType<typeof mupdf.PDFObject>): OcBaseState {
  if (obj.isName()) {
    const name = obj.asName()
    if (name === 'OFF' || name === 'Unchanged') {
      return name
    }
  }
  return 'ON'
}

function collectIndirectNumbers(arr: InstanceType<typeof mupdf.PDFObject>): Set<number> {
  const result = new Set<number>()
  if (!arr.isArray()) {
    return result
  }
  for (let i = 0; i < arr.length; i += 1) {
    withPdfHandles((own) => {
      const item = own(arr.get(i))
      if (item.isIndirect()) {
        result.add(item.asIndirect())
      }
    })
  }
  return result
}

function resolveSourceOcgState(
  srcIndirect: number | null,
  srcBaseState: OcBaseState,
  srcOnSet: ReadonlySet<number>,
  srcOffSet: ReadonlySet<number>,
): 'ON' | 'OFF' {
  if (srcBaseState === 'OFF') {
    return srcIndirect !== null && srcOnSet.has(srcIndirect) ? 'ON' : 'OFF'
  }
  if (srcBaseState === 'Unchanged') {
    if (srcIndirect !== null && srcOffSet.has(srcIndirect)) {
      return 'OFF'
    }
    if (srcIndirect !== null && srcOnSet.has(srcIndirect)) {
      return 'ON'
    }
    return 'ON'
  }
  // BaseState === 'ON' (default per ISO 32000-1 §8.11.4.2)
  return srcIndirect !== null && srcOffSet.has(srcIndirect) ? 'OFF' : 'ON'
}

function appendGraftedIndirectOcgRefs(
  graftMap: InstanceType<typeof mupdf.PDFGraftMap>,
  srcArr: InstanceType<typeof mupdf.PDFObject>,
  destArr: InstanceType<typeof mupdf.PDFObject>,
  seenDestIndirects: Set<number>,
): boolean {
  if (!srcArr.isArray()) {
    return false
  }
  let added = false
  for (let i = 0; i < srcArr.length; i += 1) {
    withPdfHandles((own) => {
      const item = own(srcArr.get(i))
      if (!item.isDictionary()) {
        return
      }
      const grafted = own(graftMap.graftObject(item))
      if (!grafted.isIndirect()) {
        return
      }
      const destNum = grafted.asIndirect()
      if (!seenDestIndirects.has(destNum)) {
        seenDestIndirects.add(destNum)
        destArr.push(grafted)
        added = true
      }
    })
  }
  return added
}

function appendGraftedOrderArray(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  graftMap: InstanceType<typeof mupdf.PDFGraftMap>,
  srcArr: InstanceType<typeof mupdf.PDFObject>,
  destArr: InstanceType<typeof mupdf.PDFObject>,
  depth: number,
): boolean {
  if (!srcArr.isArray() || depth > MAX_OCG_ORDER_DEPTH) {
    return false
  }
  let added = false
  for (let i = 0; i < srcArr.length; i += 1) {
    withPdfHandles((own) => {
      const item = own(srcArr.get(i))
      if (item.isString()) {
        destArr.push(own(graftMap.graftObject(item)))
        added = true
        return
      }
      if (item.isDictionary()) {
        destArr.push(own(graftMap.graftObject(item)))
        added = true
        return
      }
      if (item.isArray() && depth < MAX_OCG_ORDER_DEPTH) {
        const subArr = own(destDoc.newArray())
        if (appendGraftedOrderArray(destDoc, graftMap, item, subArr, depth + 1)) {
          destArr.push(subArr)
          added = true
        }
      }
    })
  }
  return added
}

function appendGraftedRBGroups(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  graftMap: InstanceType<typeof mupdf.PDFGraftMap>,
  srcRBGroups: InstanceType<typeof mupdf.PDFObject>,
  destRBGroups: InstanceType<typeof mupdf.PDFObject>,
): boolean {
  if (!srcRBGroups.isArray()) {
    return false
  }
  let added = false
  for (let i = 0; i < srcRBGroups.length; i += 1) {
    withPdfHandles((own) => {
      const srcGroup = own(srcRBGroups.get(i))
      if (!srcGroup.isArray()) {
        return
      }
      const destGroup = own(destDoc.newArray())
      const seenInGroup = new Set<number>()
      if (appendGraftedIndirectOcgRefs(graftMap, srcGroup, destGroup, seenInGroup)) {
        destRBGroups.push(destGroup)
        added = true
      }
    })
  }
  return added
}

function appendGraftedUsageAppDicts(
  graftMap: InstanceType<typeof mupdf.PDFGraftMap>,
  srcAs: InstanceType<typeof mupdf.PDFObject>,
  destAs: InstanceType<typeof mupdf.PDFObject>,
): boolean {
  if (!srcAs.isArray()) {
    return false
  }
  let added = false
  for (let i = 0; i < srcAs.length; i += 1) {
    withPdfHandles((own) => {
      const item = own(srcAs.get(i))
      if (!item.isDictionary()) {
        return
      }
      destAs.push(own(graftMap.graftObject(item)))
      added = true
    })
  }
  return added
}

function mergeOcPropertiesWithGraftMap(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  sourceDoc: InstanceType<typeof mupdf.PDFDocument>,
  graftMap: InstanceType<typeof mupdf.PDFGraftMap>,
): void {
  withPdfHandles((own) => {
    const srcTrailer = own(sourceDoc.getTrailer())
    const srcRoot = own(srcTrailer.get('Root'))
    if (!srcRoot.isDictionary()) {
      return
    }
    const srcOcProps = own(srcRoot.get('OCProperties'))
    if (!srcOcProps.isDictionary()) {
      return
    }
    const srcOcgs = own(srcOcProps.get('OCGs'))
    if (!srcOcgs.isArray() || srcOcgs.length === 0) {
      return
    }

    const destTrailer = own(destDoc.getTrailer())
    const destRoot = own(destTrailer.get('Root'))
    if (!destRoot.isDictionary()) {
      return
    }

    // Graft all valid source OCG dictionaries via the shared PDFGraftMap so their
    // destination indirect object numbers match page/XObject/OCMD/annot references.
    const graftedOcgs: GraftedOcgRecord[] = []
    const seenGraftedDestIndirects = new Set<number>()
    for (let i = 0; i < srcOcgs.length; i += 1) {
      withPdfHandles((ownOcg) => {
        const srcOcg = ownOcg(srcOcgs.get(i))
        if (!srcOcg.isDictionary()) {
          return
        }
        const srcIndirect = srcOcg.isIndirect() ? srcOcg.asIndirect() : null
        const graftedOcg = ownOcg(graftMap.graftObject(srcOcg))
        if (!graftedOcg.isIndirect()) {
          return
        }
        const destIndirect = graftedOcg.asIndirect()
        if (!seenGraftedDestIndirects.has(destIndirect)) {
          seenGraftedDestIndirects.add(destIndirect)
          graftedOcgs.push({ srcIndirect, destIndirect })
        }
      })
    }

    if (graftedOcgs.length === 0) {
      return
    }

    const existingDestOcProps = own(destRoot.get('OCProperties'))
    const destHadOcProps = existingDestOcProps.isDictionary()
    const destOcProps = destHadOcProps
      ? existingDestOcProps
      : own(destDoc.addObject(own(destDoc.newDictionary())))
    if (!destHadOcProps) {
      destRoot.put('OCProperties', destOcProps)
    }

    // Merge /OCGs array deduplicated by destination indirect object number.
    const existingDestOcgs = own(destOcProps.get('OCGs'))
    const destOcgs = existingDestOcgs.isArray() ? existingDestOcgs : own(destDoc.newArray())
    const existingDestOcgIndirects = collectIndirectNumbers(destOcgs)
    for (const { destIndirect } of graftedOcgs) {
      if (!existingDestOcgIndirects.has(destIndirect)) {
        existingDestOcgIndirects.add(destIndirect)
        destOcgs.push(own(destDoc.newIndirect(destIndirect)))
      }
    }
    if (!existingDestOcgs.isArray()) {
      destOcProps.put('OCGs', destOcgs)
    }

    // Parse source /D default configuration.
    const srcD = own(srcOcProps.get('D'))
    const srcDIsDict = srcD.isDictionary()
    const srcBaseState: OcBaseState = srcDIsDict
      ? normalizeOcBaseState(own(srcD.get('BaseState')))
      : 'ON'
    const srcOnSet = srcDIsDict ? collectIndirectNumbers(own(srcD.get('ON'))) : new Set<number>()
    const srcOffSet = srcDIsDict ? collectIndirectNumbers(own(srcD.get('OFF'))) : new Set<number>()

    // Prepare or create destination /D dictionary.
    const existingDestD = own(destOcProps.get('D'))
    const destD = destHadOcProps && existingDestD.isDictionary()
      ? existingDestD
      : own(destDoc.newDictionary())
    if (!destHadOcProps || !existingDestD.isDictionary()) {
      destOcProps.put('D', destD)
    }

    if (!destHadOcProps) {
      // Destination had no /OCProperties: migrate source /D settings directly.
      destD.put('BaseState', own(destDoc.newName(srcBaseState)))
      if (srcDIsDict) {
        for (const key of SAFE_OC_DEFAULT_SCALAR_KEYS) {
          withPdfHandles((ownKey) => {
            const val = ownKey(srcD.get(key))
            if (!val.isNull()) {
              destD.put(key, ownKey(graftMap.graftObject(val)))
            }
          })
        }

        const srcOnArr = own(srcD.get('ON'))
        if (srcOnArr.isArray() && srcOnArr.length > 0) {
          const destOnArr = own(destDoc.newArray())
          if (appendGraftedIndirectOcgRefs(graftMap, srcOnArr, destOnArr, new Set<number>())) {
            destD.put('ON', destOnArr)
          }
        }

        const srcOffArr = own(srcD.get('OFF'))
        if (srcOffArr.isArray() && srcOffArr.length > 0) {
          const destOffArr = own(destDoc.newArray())
          if (appendGraftedIndirectOcgRefs(graftMap, srcOffArr, destOffArr, new Set<number>())) {
            destD.put('OFF', destOffArr)
          }
        }
      }
    } else {
      // Destination already had /OCProperties: preserve its /BaseState and normalize
      // each grafted source OCG's effective initial visibility into dest /ON or /OFF.
      const destBaseState = normalizeOcBaseState(own(destD.get('BaseState')))
      const existingDestOn = own(destD.get('ON'))
      const destOn = existingDestOn.isArray() ? existingDestOn : own(destDoc.newArray())
      const destOnIndirects = collectIndirectNumbers(destOn)
      let addedOn = false

      const existingDestOff = own(destD.get('OFF'))
      const destOff = existingDestOff.isArray() ? existingDestOff : own(destDoc.newArray())
      const destOffIndirects = collectIndirectNumbers(destOff)
      let addedOff = false

      for (const { srcIndirect, destIndirect } of graftedOcgs) {
        const effectiveState = resolveSourceOcgState(srcIndirect, srcBaseState, srcOnSet, srcOffSet)
        if (destBaseState === 'ON') {
          if (effectiveState === 'OFF' && !destOffIndirects.has(destIndirect)) {
            destOffIndirects.add(destIndirect)
            destOff.push(own(destDoc.newIndirect(destIndirect)))
            addedOff = true
          }
        } else if (destBaseState === 'OFF') {
          if (effectiveState === 'ON' && !destOnIndirects.has(destIndirect)) {
            destOnIndirects.add(destIndirect)
            destOn.push(own(destDoc.newIndirect(destIndirect)))
            addedOn = true
          }
        } else {
          // destBaseState === 'Unchanged'
          if (effectiveState === 'ON' && !destOnIndirects.has(destIndirect)) {
            destOnIndirects.add(destIndirect)
            destOn.push(own(destDoc.newIndirect(destIndirect)))
            addedOn = true
          } else if (effectiveState === 'OFF' && !destOffIndirects.has(destIndirect)) {
            destOffIndirects.add(destIndirect)
            destOff.push(own(destDoc.newIndirect(destIndirect)))
            addedOff = true
          }
        }
      }

      if (addedOn && !existingDestOn.isArray()) {
        destD.put('ON', destOn)
      }
      if (addedOff && !existingDestOff.isArray()) {
        destD.put('OFF', destOff)
      }
    }

    // Preserve auxiliary /D configuration arrays (/Order, /RBGroups, /Locked, /AS).
    if (srcDIsDict) {
      const srcOrder = own(srcD.get('Order'))
      if (srcOrder.isArray() && srcOrder.length > 0) {
        const existingOrder = own(destD.get('Order'))
        const destOrder = existingOrder.isArray() ? existingOrder : own(destDoc.newArray())
        const addedOrder = appendGraftedOrderArray(destDoc, graftMap, srcOrder, destOrder, 0)
        if (addedOrder && !existingOrder.isArray()) {
          destD.put('Order', destOrder)
        }
      }

      const srcRBGroups = own(srcD.get('RBGroups'))
      if (srcRBGroups.isArray() && srcRBGroups.length > 0) {
        const existingRBGroups = own(destD.get('RBGroups'))
        const destRBGroups = existingRBGroups.isArray() ? existingRBGroups : own(destDoc.newArray())
        const addedRBGroups = appendGraftedRBGroups(destDoc, graftMap, srcRBGroups, destRBGroups)
        if (addedRBGroups && !existingRBGroups.isArray()) {
          destD.put('RBGroups', destRBGroups)
        }
      }

      const srcLocked = own(srcD.get('Locked'))
      if (srcLocked.isArray() && srcLocked.length > 0) {
        const existingLocked = own(destD.get('Locked'))
        const destLocked = existingLocked.isArray() ? existingLocked : own(destDoc.newArray())
        const existingLockedIndirects = collectIndirectNumbers(destLocked)
        const addedLocked = appendGraftedIndirectOcgRefs(
          graftMap,
          srcLocked,
          destLocked,
          existingLockedIndirects,
        )
        if (addedLocked && !existingLocked.isArray()) {
          destD.put('Locked', destLocked)
        }
      }

      const srcAs = own(srcD.get('AS'))
      if (srcAs.isArray() && srcAs.length > 0) {
        const existingAs = own(destD.get('AS'))
        const destAs = existingAs.isArray() ? existingAs : own(destDoc.newArray())
        const addedAs = appendGraftedUsageAppDicts(graftMap, srcAs, destAs)
        if (addedAs && !existingAs.isArray()) {
          destD.put('AS', destAs)
        }
      }
    }
  })
}

/**
 * Graft pages from `sourceDoc` into `destDoc` using a single shared `PDFGraftMap`,
 * copying each source page's `/Annots` entries with remapped `/P` references,
 * rebuilding a filtered `/AcroForm` field tree for copied widgets, merging
 * `/Root /OCProperties` with `/BaseState` normalization, and optional WAE UUID
 * deduplication.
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
    for (let i = 0; i < pages.length; i += 1) {
      const { sourcePageIndex, destPageIndex } = pages[i]!
      graftMap.graftPage(destPageIndex, sourceDoc, sourcePageIndex)
      const resolvedDestIndex = destPageIndex < 0
        ? destDoc.countPages() - 1
        : destPageIndex
      copyPageAnnotationsWithGraftMap(
        destDoc,
        sourceDoc,
        graftMap,
        sourcePageIndex,
        resolvedDestIndex,
        copiedWidgets,
        usedWaeIds,
      )
      if (shrinkInterval > 0 && (i + 1) % shrinkInterval === 0) {
        trimStore(0)
      }
    }
    rebuildAcroFormWithGraftMap(destDoc, sourceDoc, graftMap, copiedWidgets)
    mergeOcPropertiesWithGraftMap(destDoc, sourceDoc, graftMap)
  } finally {
    destroyObject(graftMap)
  }
}
