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

const SAFE_ACROFORM_INHERITED_DEFAULT_KEYS = [
  'DA',
  'Q',
] as const

const DA_FONT_TOKEN_PATTERN =
  /%[^\r\n]*|\/([^\s()<>[\]{}/%]+)(?=\s+[+-]?(?:\d+\.?\d*|\.\d+)\s+Tf(?=$|[\s()<>[\]{}/%]))/g

function rewriteDaFontAliases(
  da: string,
  fontAliasMap: ReadonlyMap<string, string>,
): string {
  if (fontAliasMap.size === 0 || !da.includes('/')) {
    return da
  }
  return da.replace(DA_FONT_TOKEN_PATTERN, (fullMatch, fontName: string | undefined) => {
    if (fontName === undefined) {
      return fullMatch
    }
    const alias = fontAliasMap.get(fontName)
    if (alias === undefined) {
      return fullMatch
    }
    return `/${alias}`
  })
}

function mergeAcroFormDr(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  destAcroForm: InstanceType<typeof mupdf.PDFObject>,
  srcAcroForm: InstanceType<typeof mupdf.PDFObject>,
  graftMap: InstanceType<typeof mupdf.PDFGraftMap>,
): Map<string, string> {
  const fontAliasMap = new Map<string, string>()
  withPdfHandles((own) => {
    const srcDr = own(srcAcroForm.get('DR'))
    if (!srcDr.isDictionary()) {
      return
    }
    const destDr = own(destAcroForm.get('DR'))
    if (!destDr.isDictionary()) {
      destAcroForm.put('DR', own(graftMap.graftObject(srcDr)))
      return
    }

    // Build a fresh /DR dictionary so direct dicts or indirect dicts shared with
    // page /Resources are never mutated in place.
    const mergedDr = own(destDoc.newDictionary())
    destDr.forEach((val, key) => {
      const ownedVal = own(val)
      if (typeof key === 'string') {
        mergedDr.put(key, ownedVal)
      }
    })

    srcDr.forEach((srcCatVal, category) => {
      withPdfHandles((ownCat) => {
        const ownedSrcCat = ownCat(srcCatVal)
        if (typeof category !== 'string') {
          return
        }
        const existingDestCat = ownCat(destDr.get(category))
        if (existingDestCat.isNull()) {
          mergedDr.put(category, ownCat(graftMap.graftObject(ownedSrcCat)))
          return
        }
        if (!existingDestCat.isDictionary() || !ownedSrcCat.isDictionary()) {
          return
        }

        const mergedCat = ownCat(destDoc.newDictionary())
        const destKeys = new Set<string>()
        const reservedKeys = new Set<string>()
        existingDestCat.forEach((dVal, dKey) => {
          const ownedDVal = ownCat(dVal)
          if (typeof dKey === 'string') {
            mergedCat.put(dKey, ownedDVal)
            destKeys.add(dKey)
            reservedKeys.add(dKey)
          }
        })
        ownedSrcCat.forEach((sVal, sKey) => {
          ownCat(sVal)
          if (typeof sKey === 'string') {
            reservedKeys.add(sKey)
          }
        })

        ownedSrcCat.forEach((sVal, sKey) => {
          withPdfHandles((ownRes) => {
            const ownedSVal = ownRes(sVal)
            if (typeof sKey !== 'string') {
              return
            }
            if (!destKeys.has(sKey)) {
              mergedCat.put(sKey, ownRes(graftMap.graftObject(ownedSVal)))
              return
            }
            if (category === 'Font') {
              let suffix = 1
              let alias = `${sKey}_m${suffix}`
              while (reservedKeys.has(alias)) {
                suffix += 1
                alias = `${sKey}_m${suffix}`
              }
              reservedKeys.add(alias)
              mergedCat.put(alias, ownRes(graftMap.graftObject(ownedSVal)))
              fontAliasMap.set(sKey, alias)
            }
          })
        })

        mergedDr.put(category, mergedCat)
      })
    })

    destAcroForm.put('DR', mergedDr)
  })
  return fontAliasMap
}

function mergeAcroFormFlags(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  destAcroForm: InstanceType<typeof mupdf.PDFObject>,
  srcAcroForm: InstanceType<typeof mupdf.PDFObject>,
  graftMap: InstanceType<typeof mupdf.PDFGraftMap>,
): void {
  withPdfHandles((own) => {
    const existingNeed = own(destAcroForm.get('NeedAppearances'))
    const srcNeed = own(srcAcroForm.get('NeedAppearances'))
    const destNeedTrue = existingNeed.isBoolean() && existingNeed.asBoolean()
    const srcNeedTrue = srcNeed.isBoolean() && srcNeed.asBoolean()
    if (destNeedTrue || srcNeedTrue) {
      destAcroForm.put('NeedAppearances', own(destDoc.newBoolean(true)))
    } else if (existingNeed.isNull() && !srcNeed.isNull()) {
      destAcroForm.put('NeedAppearances', own(graftMap.graftObject(srcNeed)))
    }

    const existingSig = own(destAcroForm.get('SigFlags'))
    const srcSig = own(srcAcroForm.get('SigFlags'))
    if (existingSig.isNumber() && srcSig.isNumber()) {
      const mergedSigFlags = existingSig.asNumber() | srcSig.asNumber()
      destAcroForm.put('SigFlags', own(destDoc.newInteger(mergedSigFlags)))
    } else if (existingSig.isNull() && !srcSig.isNull()) {
      destAcroForm.put('SigFlags', own(graftMap.graftObject(srcSig)))
    }
  })
}

function solidifyInheritedDefaultsOnTopLevelFields(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  srcAcroForm: InstanceType<typeof mupdf.PDFObject>,
  topLevelFieldIndirects: readonly number[],
): void {
  withPdfHandles((own) => {
    const srcDaObj = own(srcAcroForm.get('DA'))
    const srcDefaultDa = srcDaObj.isString() ? srcDaObj.asString() : null
    const srcQObj = own(srcAcroForm.get('Q'))
    const srcDefaultQ = srcQObj.isNumber() ? Math.trunc(srcQObj.asNumber()) : null
    if (srcDefaultDa === null && srcDefaultQ === null) {
      return
    }

    for (const fieldIndirect of topLevelFieldIndirects) {
      withPdfHandles((ownField) => {
        const fieldObj = ownField(destDoc.newIndirect(fieldIndirect))
        if (!fieldObj.isDictionary()) {
          return
        }
        if (srcDefaultDa !== null && ownField(fieldObj.get('DA')).isNull()) {
          fieldObj.put('DA', ownField(destDoc.newString(srcDefaultDa)))
        }
        if (srcDefaultQ !== null && ownField(fieldObj.get('Q')).isNull()) {
          fieldObj.put('Q', ownField(destDoc.newInteger(srcDefaultQ)))
        }
      })
    }
  })
}

function applyFontAliasesToMergedFields(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  rebuiltFields: ReadonlyMap<number, number>,
  copiedWidgets: readonly CopiedWidgetRecord[],
  fontAliasMap: ReadonlyMap<string, string>,
): void {
  if (fontAliasMap.size === 0) {
    return
  }
  const mergedObjectIndirects = new Set<number>()
  for (const destFieldIndirect of rebuiltFields.values()) {
    mergedObjectIndirects.add(destFieldIndirect)
  }
  for (const widget of copiedWidgets) {
    mergedObjectIndirects.add(widget.destWidgetIndirect)
  }

  for (const destIndirect of mergedObjectIndirects) {
    withPdfHandles((ownObj) => {
      const obj = ownObj(destDoc.newIndirect(destIndirect))
      if (!obj.isDictionary()) {
        return
      }
      const daObj = ownObj(obj.get('DA'))
      if (!daObj.isString()) {
        return
      }
      const originalDa = daObj.asString()
      const rewrittenDa = rewriteDaFontAliases(originalDa, fontAliasMap)
      if (rewrittenDa !== originalDa) {
        obj.put('DA', ownObj(destDoc.newString(rewrittenDa)))
      }
    })
  }
}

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
    const hadExistingDestAcroForm = existingDestAcroForm.isDictionary()
    const destAcroForm = hadExistingDestAcroForm
      ? existingDestAcroForm
      : own(destDoc.addObject(own(destDoc.newDictionary())))
    if (!hadExistingDestAcroForm) {
      destRoot.put('AcroForm', destAcroForm)
    }

    // Merge /DR resources (with /Font conflict aliasing), logical flags, and
    // fill missing host /DA and /Q defaults without disturbing host inheritance.
    const fontAliasMap = mergeAcroFormDr(destDoc, destAcroForm, srcAcroForm, graftMap)
    mergeAcroFormFlags(destDoc, destAcroForm, srcAcroForm, graftMap)
    for (const key of SAFE_ACROFORM_INHERITED_DEFAULT_KEYS) {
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

    // When merging into a host that already has an /AcroForm, solidify inherited
    // source /DA and /Q onto merged top-level fields before appending to /Fields,
    // then remap any colliding /DR /Font aliases in merged field/widget /DA strings.
    if (hadExistingDestAcroForm) {
      solidifyInheritedDefaultsOnTopLevelFields(destDoc, srcAcroForm, topLevelFieldIndirects)
    }
    if (fontAliasMap.size > 0) {
      applyFontAliasesToMergedFields(destDoc, rebuiltFields, copiedWidgets, fontAliasMap)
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
  } finally {
    destroyObject(graftMap)
  }
}
