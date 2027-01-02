import assert from 'node:assert/strict'
import { initializeMuPdf, mupdf, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { openResult } from '../src/lightweight-office/pdf/mupdf-annotations'
import { resolvePdfSaveTarget } from '../src/lightweight-office/pdf/pdf-save-target'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'
import { destroyObject, withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'

type PdfDocMutator = (
  doc: InstanceType<typeof mupdf.PDFDocument>,
  own: <V extends { destroy(): void }>(handle: V) => V,
) => void

function buildPdfBytes(mutate?: PdfDocMutator): ArrayBuffer {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    const page = own(doc.addPage([0, 0, 300, 400], 0, { Font: { F1: font } }, 'BT /F1 12 Tf 30 350 Td (Signature Test) Tj ET'))
    doc.insertPage(-1, page)
    if (mutate) {
      mutate(doc, own)
    }
    const buffer = own(doc.saveToBuffer(''))
    return Uint8Array.from(buffer.asUint8Array()).buffer
  })
}

function inspectSignedStatus(label: string, pdfBytes: ArrayBuffer): boolean {
  const doc = new mupdf.PDFDocument(new Uint8Array(pdfBytes))
  const state: OpenDocumentState = {
    documentId: `test-sig-${label}`,
    document: doc,
    encrypted: false,
    authenticated: true,
    journalEnabled: false,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
  }
  try {
    const opened = openResult(state)
    assert.equal(opened.pages.length, 1, `${label}: expected 1 page`)
    return opened.hasSignatures
  } finally {
    for (const font of state.fonts.values()) {
      destroyObject(font)
    }
    destroyObject(state.document)
  }
}

async function main(): Promise<void> {
  await initializeMuPdf()

  // 1. Plain unsigned PDF -> hasSignatures === false
  {
    const bytes = buildPdfBytes()
    assert.equal(inspectSignedStatus('unsigned-plain', bytes), false, 'plain unsigned PDF must not report signatures')
  }

  // 2. Only /Root /Perms /DocMDP -> hasSignatures === true
  {
    const bytes = buildPdfBytes((doc, own) => {
      const root = own(own(doc.getTrailer()).get('Root'))
      const perms = own(doc.newDictionary())
      const docMdp = own(doc.newDictionary())
      docMdp.put('Type', own(doc.newName('Sig')))
      docMdp.put('Filter', own(doc.newName('Adobe.PPKLite')))
      perms.put('DocMDP', own(doc.addObject(docMdp)))
      root.put('Perms', perms)
    })
    assert.equal(inspectSignedStatus('perms-docmdp', bytes), true, '/Root /Perms /DocMDP must be detected as signed')
  }

  // 3. Only /Root /Perms /UR3 -> hasSignatures === true
  {
    const bytes = buildPdfBytes((doc, own) => {
      const root = own(own(doc.getTrailer()).get('Root'))
      const perms = own(doc.newDictionary())
      const ur3 = own(doc.newDictionary())
      ur3.put('Type', own(doc.newName('Sig')))
      ur3.put('Filter', own(doc.newName('Adobe.PPKLite')))
      perms.put('UR3', own(doc.addObject(ur3)))
      root.put('Perms', perms)
    })
    assert.equal(inspectSignedStatus('perms-ur3', bytes), true, '/Root /Perms /UR3 must be detected as signed')
  }

  // 4. Only /Root /AcroForm /SigFlags: 1 -> true, 3 -> true, 2 (AppendOnly only) -> false
  for (const [flags, expected] of [[1, true], [3, true], [2, false]] as const) {
    const bytes = buildPdfBytes((doc, own) => {
      const root = own(own(doc.getTrailer()).get('Root'))
      const acroForm = own(doc.newDictionary())
      acroForm.put('SigFlags', own(doc.newInteger(flags)))
      acroForm.put('Fields', own(doc.newArray()))
      root.put('AcroForm', own(doc.addObject(acroForm)))
    })
    assert.equal(
      inspectSignedStatus(`sigflags-${flags}`, bytes),
      expected,
      `/Root /AcroForm /SigFlags=${flags} expected hasSignatures=${expected}`,
    )
  }

  // 5. Invisible top-level /AcroForm /Fields /FT /Sig (not attached to any page /Annots) -> true
  {
    const bytes = buildPdfBytes((doc, own) => {
      const root = own(own(doc.getTrailer()).get('Root'))
      const acroForm = own(doc.newDictionary())
      const fields = own(doc.newArray())
      const sigField = own(doc.newDictionary())
      sigField.put('FT', own(doc.newName('Sig')))
      sigField.put('T', own(doc.newString('InvisibleSignature1')))
      fields.push(own(doc.addObject(sigField)))
      acroForm.put('Fields', fields)
      root.put('AcroForm', own(doc.addObject(acroForm)))
    })
    assert.equal(
      inspectSignedStatus('invisible-top-level-sig', bytes),
      true,
      'invisible top-level /AcroForm /Fields /FT /Sig must be detected as signed',
    )
  }

  // 6a. Nested /Kids leaf /FT /Sig -> true
  {
    const bytes = buildPdfBytes((doc, own) => {
      const root = own(own(doc.getTrailer()).get('Root'))
      const acroForm = own(doc.newDictionary())
      const fields = own(doc.newArray())

      const leafSig = own(doc.newDictionary())
      leafSig.put('FT', own(doc.newName('Sig')))
      leafSig.put('T', own(doc.newString('NestedSigLeaf')))
      const leafRef = own(doc.addObject(leafSig))

      const parent = own(doc.newDictionary())
      parent.put('T', own(doc.newString('SignatureGroup')))
      const kids = own(doc.newArray())
      kids.push(leafRef)
      parent.put('Kids', kids)

      fields.push(own(doc.addObject(parent)))
      acroForm.put('Fields', fields)
      root.put('AcroForm', own(doc.addObject(acroForm)))
    })
    assert.equal(
      inspectSignedStatus('nested-kids-leaf-sig', bytes),
      true,
      'nested /Kids leaf /FT /Sig must be detected as signed',
    )
  }

  // 6b. Parent node inherited /FT /Sig with child /Kids -> true
  {
    const bytes = buildPdfBytes((doc, own) => {
      const root = own(own(doc.getTrailer()).get('Root'))
      const acroForm = own(doc.newDictionary())
      const fields = own(doc.newArray())

      const child = own(doc.newDictionary())
      child.put('T', own(doc.newString('InheritedChild')))
      const childRef = own(doc.addObject(child))

      const parent = own(doc.newDictionary())
      parent.put('FT', own(doc.newName('Sig')))
      parent.put('T', own(doc.newString('InheritedParentSig')))
      const kids = own(doc.newArray())
      kids.push(childRef)
      parent.put('Kids', kids)

      fields.push(own(doc.addObject(parent)))
      acroForm.put('Fields', fields)
      root.put('AcroForm', own(doc.addObject(acroForm)))
    })
    assert.equal(
      inspectSignedStatus('parent-inherited-sig', bytes),
      true,
      'parent-inherited /FT /Sig must be detected as signed',
    )
  }

  // 7. Malformed /AcroForm with self-loop /Kids reference -> terminates cleanly and returns false
  {
    const bytes = buildPdfBytes((doc, own) => {
      const root = own(own(doc.getTrailer()).get('Root'))
      const acroForm = own(doc.newDictionary())
      const fields = own(doc.newArray())

      const cyclicField = own(doc.newDictionary())
      cyclicField.put('FT', own(doc.newName('Tx')))
      cyclicField.put('T', own(doc.newString('SelfCycle')))
      const cyclicRef = own(doc.addObject(cyclicField))
      const kids = own(doc.newArray())
      kids.push(cyclicRef)
      cyclicRef.put('Kids', kids)

      fields.push(cyclicRef)
      acroForm.put('Fields', fields)
      root.put('AcroForm', own(doc.addObject(acroForm)))
    })
    assert.equal(
      inspectSignedStatus('cyclic-kids-malformed', bytes),
      false,
      'self-loop /Kids in /AcroForm must terminate cleanly without false positive',
    )
  }

  // 8. No /AcroForm and no /Perms, but visible signature Widget in page /Annots -> fallback detects true
  {
    const bytes = buildPdfBytes((doc, own) => {
      const pageObj = own(doc.findPage(0))
      const widget = own(doc.newDictionary())
      widget.put('Type', own(doc.newName('Annot')))
      widget.put('Subtype', own(doc.newName('Widget')))
      widget.put('FT', own(doc.newName('Sig')))
      widget.put('T', own(doc.newString('PageOnlySigWidget')))
      const rect = own(doc.newArray())
      rect.push(own(doc.newInteger(10)))
      rect.push(own(doc.newInteger(10)))
      rect.push(own(doc.newInteger(120)))
      rect.push(own(doc.newInteger(50)))
      widget.put('Rect', rect)
      const widgetRef = own(doc.addObject(widget))

      const annots = own(doc.newArray())
      annots.push(widgetRef)
      pageObj.put('Annots', annots)
    })
    assert.equal(
      inspectSignedStatus('page-widget-fallback', bytes),
      true,
      'page-only signature Widget without /AcroForm must still be detected via fallback',
    )
  }

  // 9. End-to-end save protection: invisible signature -> openResult -> resolvePdfSaveTarget warns and routes to copy
  {
    const bytes = buildPdfBytes((doc, own) => {
      const root = own(own(doc.getTrailer()).get('Root'))
      const perms = own(doc.newDictionary())
      const docMdp = own(doc.newDictionary())
      docMdp.put('Type', own(doc.newName('Sig')))
      perms.put('DocMDP', own(doc.addObject(docMdp)))
      root.put('Perms', perms)

      const acroForm = own(doc.newDictionary())
      const fields = own(doc.newArray())
      const sigField = own(doc.newDictionary())
      sigField.put('FT', own(doc.newName('Sig')))
      sigField.put('T', own(doc.newString('InvisibleCertSig')))
      fields.push(own(doc.addObject(sigField)))
      acroForm.put('Fields', fields)
      root.put('AcroForm', own(doc.addObject(acroForm)))
    })

    const hasSignatures = inspectSignedStatus('e2e-save-target-invisible-sig', bytes)
    assert.equal(hasSignatures, true, 'invisible certification signature must report hasSignatures=true')

    let warned = false
    let choseCopy = false
    let statCalled = false
    const originalPath = '/tmp/signed-contract.pdf'
    const copyPath = '/tmp/signed-contract (copy).pdf'

    const target = await resolvePdfSaveTarget({
      path: originalPath,
      signed: hasSignatures,
      baseline: { size: bytes.byteLength, modifiedAt: 1700000000000 },
      current: () => true,
      stat: async () => {
        statCalled = true
        return { size: bytes.byteLength, modifiedAt: 1700000000000, exists: true }
      },
      warnSigned: () => {
        warned = true
      },
      confirmReload: () => false,
      chooseCopy: async () => {
        choseCopy = true
        return copyPath
      },
    })

    assert.equal(warned, true, 'resolvePdfSaveTarget must invoke warnSigned for invisible signature PDF')
    assert.equal(choseCopy, true, 'resolvePdfSaveTarget must invoke chooseCopy for invisible signature PDF')
    assert.equal(statCalled, false, 'signed save path should skip external-change stat check')
    assert.deepEqual(
      target,
      { action: 'write', path: copyPath },
      'resolvePdfSaveTarget must route invisible signature PDF save to copy path instead of original path',
    )
  }

  console.log('test-pdf-signature-detection: all checks passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
