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

function copyPageAnnotationsWithGraftMap(
  destDoc: InstanceType<typeof mupdf.PDFDocument>,
  sourceDoc: InstanceType<typeof mupdf.PDFDocument>,
  graftMap: InstanceType<typeof mupdf.PDFGraftMap>,
  sourcePageIndex: number,
  destPageIndex: number,
  usedWaeIds?: Set<string>,
): void {
  withPdfHandles((own) => {
    const srcPageObj = own(sourceDoc.findPage(sourcePageIndex))
    const srcAnnots = own(srcPageObj.get('Annots'))
    if (!srcAnnots.isArray() || srcAnnots.length === 0) return

    const destPageObj = own(destDoc.findPage(destPageIndex))
    const destAnnots = own(destDoc.newArray())

    // Pass 1: allocate all destination indirect annotation dicts first and map
    // source indirect numbers -> destination indirect refs so sibling links
    // (such as /Popup <-> /Parent) remap cleanly without pulling source /P or /Pages.
    const entries: Array<{
      srcAnnot: InstanceType<typeof mupdf.PDFObject>
      destAnnot: InstanceType<typeof mupdf.PDFObject>
    }> = []
    const siblingMap = new Map<number, InstanceType<typeof mupdf.PDFObject>>()

    for (let i = 0; i < srcAnnots.length; i += 1) {
      const srcAnnot = own(srcAnnots.get(i))
      if (!srcAnnot.isDictionary()) continue
      const destAnnot = own(destDoc.addObject(own(destDoc.newDictionary())))
      if (srcAnnot.isIndirect()) {
        siblingMap.set(srcAnnot.asIndirect(), destAnnot)
      }
      entries.push({ srcAnnot, destAnnot })
    }

    // Pass 2: graft every dictionary entry except /P, remapping sibling indirect refs.
    for (const { srcAnnot, destAnnot } of entries) {
      withPdfHandles((ownEntry) => {
        srcAnnot.forEach((val, key) => {
          const ownedVal = ownEntry(val)
          // Skip /P so grafting never pulls the source /Pages tree or cross-doc parent refs.
          if (typeof key !== 'string' || key === 'P') return
          if (ownedVal.isIndirect()) {
            const remappedSibling = siblingMap.get(ownedVal.asIndirect())
            if (remappedSibling) {
              destAnnot.put(key, remappedSibling)
              return
            }
          }
          const graftedVal = ownEntry(graftMap.graftObject(ownedVal))
          destAnnot.put(key, graftedVal)
        })
        destAnnot.put('P', destPageObj)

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

/**
 * Graft pages from `sourceDoc` into `destDoc` using a single shared `PDFGraftMap`,
 * copying each source page's `/Annots` entries with remapped `/P` references and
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
        usedWaeIds,
      )
      if (shrinkInterval > 0 && (i + 1) % shrinkInterval === 0) {
        trimStore(0)
      }
    }
  } finally {
    destroyObject(graftMap)
  }
}
