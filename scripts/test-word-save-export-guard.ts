import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import JSZip from 'jszip'
import {
  exportWordDocumentForSave,
  recordWordExportException,
  type WordExportTracker,
} from '../src/lightweight-office/word-save'
import {
  classifyHeaderFooterPart,
  handleExportRequest,
} from '../src/lightweight-office/word/word-export.worker'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

async function runSimulatedSave(options: {
  sourceDocument: File
  exportDocx: (tracker: WordExportTracker) => Promise<Blob | null | undefined | void>
  tracker?: WordExportTracker
  isCurrent?: () => boolean
}) {
  const tracker: WordExportTracker = options.tracker ?? { current: null }
  const writtenBuffers: ArrayBuffer[] = []
  let saveSuccessCount = 0
  let dirty = true

  const save = async () => {
    const blob = await exportWordDocumentForSave({
      exportDocx: () => options.exportDocx(tracker),
      tracker,
      sourceDocument: options.sourceDocument,
      isCurrent: options.isCurrent ?? (() => true),
    })
    if (!blob) return
    const bytes = await blob.arrayBuffer()
    writtenBuffers.push(bytes)
    saveSuccessCount += 1
    dirty = false
  }

  let caughtError: unknown = null
  try {
    await save()
  } catch (err) {
    caughtError = err
  }

  return {
    caughtError,
    writtenBuffers,
    saveSuccessCount,
    dirty,
    tracker,
  }
}

async function main() {
  // 1. onException fires during export (e.g. SuperDoc catches editor.exportDocx error,
  //    emits exception, and resolves with fallbackDocx) -> abort before disk write,
  //    keep dirty=true, and clear tracker in finally.
  {
    const originalFile = new File([new Uint8Array([1, 2, 3, 4])], 'draft.docx', { type: DOCX_MIME })
    const exportErr = new Error('serializer crash')
    let handledDuringExport = false
    const result = await runSimulatedSave({
      sourceDocument: originalFile,
      exportDocx: async (tracker) => {
        handledDuringExport = recordWordExportException(tracker, exportErr)
        return new Blob([new Uint8Array([9, 9, 9])], { type: DOCX_MIME })
      },
    })

    assert.equal(handledDuringExport, true, 'recordWordExportException must return true during an active export')
    assert.equal(result.caughtError, exportErr, 'export exception must be surfaced to caller')
    assert.equal(result.writtenBuffers.length, 0, 'saveFileBuffer must not run when export emitted exception')
    assert.equal(result.saveSuccessCount, 0, 'onSaveSuccess must not run when export emitted exception')
    assert.equal(result.dirty, true, 'dirty indicator must remain set after export exception')
    assert.equal(result.tracker.current, null, 'active export tracker must be cleared in finally')
  }

  // 2. instance.export resolves with the original document reference (fallbackDocx)
  //    even without an exception event -> abort before disk write and keep dirty=true.
  {
    const originalFile = new File([new Uint8Array([5, 6, 7, 8])], 'report.docx', { type: DOCX_MIME })
    const result = await runSimulatedSave({
      sourceDocument: originalFile,
      exportDocx: async () => originalFile,
    })

    assert.ok(result.caughtError instanceof Error, 'fallback original document must throw an Error')
    assert.match(result.caughtError.message, /original unedited document/i)
    assert.equal(result.writtenBuffers.length, 0, 'saveFileBuffer must not write fallback document')
    assert.equal(result.saveSuccessCount, 0, 'onSaveSuccess must not run for fallback document')
    assert.equal(result.dirty, true, 'dirty indicator must remain set for fallback document')
    assert.equal(result.tracker.current, null, 'active export tracker must be cleared in finally')
  }

  // 3. Normal exported blob writes bytes and calls onSaveSuccess().
  {
    const originalFile = new File([new Uint8Array([1, 2, 3])], 'normal.docx', { type: DOCX_MIME })
    const editedBytes = new Uint8Array([10, 20, 30, 40])
    const result = await runSimulatedSave({
      sourceDocument: originalFile,
      exportDocx: async () => new Blob([editedBytes], { type: DOCX_MIME }),
    })

    assert.equal(result.caughtError, null, 'valid exported blob must not throw')
    assert.equal(result.writtenBuffers.length, 1, 'saveFileBuffer must be called once')
    assert.deepEqual(new Uint8Array(result.writtenBuffers[0]), editedBytes)
    assert.equal(result.saveSuccessCount, 1, 'onSaveSuccess must be called once')
    assert.equal(result.dirty, false, 'dirty indicator must clear after successful save')
    assert.equal(result.tracker.current, null)
  }

  // 4. Saving an unmodified document still succeeds when export produces a fresh Blob
  //    with identical bytes (identity check catches only the original File reference).
  {
    const sameBytes = new Uint8Array([11, 22, 33, 44])
    const originalFile = new File([sameBytes], 'unchanged.docx', { type: DOCX_MIME })
    const result = await runSimulatedSave({
      sourceDocument: originalFile,
      exportDocx: async () => new Blob([sameBytes], { type: DOCX_MIME }),
    })

    assert.equal(result.caughtError, null, 'fresh Blob with identical bytes must be accepted')
    assert.equal(result.writtenBuffers.length, 1)
    assert.equal(result.saveSuccessCount, 1)
    assert.equal(result.dirty, false)
  }

  // 5. Missing/undefined or zero-byte export blob aborts save.
  {
    const originalFile = new File([new Uint8Array([1, 2])], 'empty-export.docx', { type: DOCX_MIME })
    const emptyResult = await runSimulatedSave({
      sourceDocument: originalFile,
      exportDocx: async () => new Blob([], { type: DOCX_MIME }),
    })
    assert.ok(emptyResult.caughtError instanceof Error, 'zero-byte blob must throw')
    assert.equal(emptyResult.writtenBuffers.length, 0)
    assert.equal(emptyResult.saveSuccessCount, 0)
    assert.equal(emptyResult.dirty, true)

    const missingResult = await runSimulatedSave({
      sourceDocument: originalFile,
      exportDocx: async () => undefined,
    })
    assert.ok(missingResult.caughtError instanceof Error, 'missing blob must throw')
    assert.equal(missingResult.writtenBuffers.length, 0)
    assert.equal(missingResult.saveSuccessCount, 0)
    assert.equal(missingResult.dirty, true)
  }

  // 6. Unrelated onException outside an export returns false and does not poison a subsequent save.
  {
    const tracker: WordExportTracker = { current: null }
    const handledOutsideExport = recordWordExportException(
      tracker,
      new Error('unrelated non-export editor error'),
    )
    assert.equal(handledOutsideExport, false, 'recordWordExportException must return false outside an export')

    const originalFile = new File([new Uint8Array([1, 2, 3])], 'later-save.docx', { type: DOCX_MIME })
    const result = await runSimulatedSave({
      sourceDocument: originalFile,
      tracker,
      exportDocx: async () => new Blob([new Uint8Array([4, 5, 6])], { type: DOCX_MIME }),
    })

    assert.equal(result.caughtError, null, 'unrelated exception before export must not poison save')
    assert.equal(result.writtenBuffers.length, 1)
    assert.equal(result.saveSuccessCount, 1)
    assert.equal(result.dirty, false)
  }

  // 7. Mid-export file switch/reload (isCurrent() === false) exits cleanly without
  //    throwing a stale error, even if the stale instance emitted an exception or fallback.
  {
    const originalFile = new File([new Uint8Array([7, 8, 9])], 'switched.docx', { type: DOCX_MIME })
    let current = true
    const result = await runSimulatedSave({
      sourceDocument: originalFile,
      isCurrent: () => current,
      exportDocx: async (tracker) => {
        recordWordExportException(tracker, new Error('stale export error'))
        current = false
        return originalFile
      },
    })

    assert.equal(result.caughtError, null, 'stale mid-export switch must exit cleanly without throwing')
    assert.equal(result.writtenBuffers.length, 0, 'stale export must not write to disk')
    assert.equal(result.saveSuccessCount, 0, 'stale export must not call onSaveSuccess')
    assert.equal(result.tracker.current, null)
  }

  // 8. Source-level contract checks on WordEditor.tsx wiring.
  {
    const wordEditorSrc = readFileSync(
      path.join(root, 'src', 'lightweight-office', 'editors', 'WordEditor.tsx'),
      'utf8',
    )
    assert.match(
      wordEditorSrc,
      /exportWordDocumentForSave\(\{[\s\S]*?instance\.export\(\{ triggerDownload: false \}\)[\s\S]*?tracker:\s*activeExportRef[\s\S]*?sourceDocument[\s\S]*?isCurrent:\s*\(\) => instanceRef\.current === instance/,
      'WordEditor onRegisterSave must route export through exportWordDocumentForSave',
    )
    assert.match(
      wordEditorSrc,
      /onException=\{\(event\) => \{[\s\S]*?const\s+(\w+)\s*=\s*recordWordExportException\(activeExportRef,\s*event\.error\)[\s\S]*?if\s*\(\1\)\s*\{\s*return\s*\}[\s\S]*?setError\(/,
      'WordEditor onException must return early before setError when recordWordExportException handles an active export error',
    )
    assert.match(
      wordEditorSrc,
      /const locateAgentOffset = async[\s\S]*?let scrolled = false[\s\S]*?scrolled = Boolean\(await presentation\.scrollToPositionAsync\(clamped,\s*scrollOptions\)\)[\s\S]*?if \(isStale\?\.\(\)\) \{[\s\S]*?return null[\s\S]*?\}[\s\S]*?scrolled = Boolean\(presentation\.scrollToPosition\(clamped,\s*scrollOptions\)\)[\s\S]*?if \(scrolled\) \{[\s\S]*?located:\s*true[\s\S]*?\}[\s\S]*?const syncCoords = locateAgentOffsetSync\(clamped\)/,
      'WordEditor locateAgentOffset must return structured located:true (not null) and skip locateAgentOffsetSync when presentation scrolling succeeds',
    )
  }

  // 9. Unit checks for classifyHeaderFooterPart pure classifier.
  {
    const relKinds = new Map<string, 'header' | 'footer'>([
      ['word/custom_hdr.xml', 'header'],
      ['word/custom_ftr.xml', 'footer'],
    ])
    assert.equal(classifyHeaderFooterPart('word/header1.xml', relKinds), 'header')
    assert.equal(classifyHeaderFooterPart('word/footer2.xml', relKinds), 'footer')
    assert.equal(classifyHeaderFooterPart('word/custom_hdr.xml', relKinds), 'header')
    assert.equal(classifyHeaderFooterPart('word/custom_ftr.xml', relKinds), 'footer')
    assert.equal(classifyHeaderFooterPart('word/media/header-logo.png', relKinds), null)
    assert.equal(classifyHeaderFooterPart('word/media/footer-stamp.jpg', relKinds), null)
    assert.equal(classifyHeaderFooterPart('word/media/header-inline.xml', relKinds), null)
    assert.equal(classifyHeaderFooterPart('customXml/footer_meta.xml', relKinds), null)
    assert.equal(classifyHeaderFooterPart('word/_rels/header1.xml.rels', relKinds), null)
    assert.equal(classifyHeaderFooterPart('word/header1.bin', relKinds), null)
    assert.equal(classifyHeaderFooterPart('', relKinds), null)
  }

  // 10. End-to-end [Content_Types].xml header/footer Override validation across
  //     Worker (handleExportRequest) and SuperDoc fallback DocxZipper (ESM & CJS).
  {
    const baseZip = new JSZip()
    baseZip.file(
      '[Content_Types].xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        + '<Default Extension="xml" ContentType="application/xml"/>'
        + '<Default Extension="png" ContentType="image/png"/>'
        + '<Default Extension="jpg" ContentType="image/jpeg"/>'
        + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        + '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>'
        + '</Types>',
    )
    baseZip.file(
      '_rels/.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
        + '</Relationships>',
    )
    baseZip.file(
      'word/document.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>',
    )
    baseZip.file(
      'word/_rels/document.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>'
        + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer2.xml"/>'
        + '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="custom_hdr.xml"/>'
        + '<Relationship Id="rId4" Type="http://example.com/relationships/headerMeta" Target="customXml/footer_meta.xml"/>'
        + '<Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/header-logo.png"/>'
        + '<Relationship Id="rId6" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/footer-stamp.jpg"/>'
        + '</Relationships>',
    )
    baseZip.file('word/header1.xml', '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>')
    baseZip.file('word/footer2.xml', '<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>')
    baseZip.file('word/custom_hdr.xml', '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>')
    baseZip.file('word/header3.xml', '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>')
    baseZip.file('word/media/header-logo.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    baseZip.file('word/media/footer-stamp.jpg', new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]))
    baseZip.file('customXml/footer_meta.xml', '<meta><footerNote>keep-xml</footerNote></meta>')

    const originalBuffer = await baseZip.generateAsync({ type: 'arraybuffer' })

    const verifyExportedContentTypes = async (label: string, exportedBytes: ArrayBuffer | Uint8Array) => {
      const outZip = await JSZip.loadAsync(exportedBytes)
      const ctEntry = outZip.file('[Content_Types].xml')
      assert.ok(ctEntry, `${label}: exported DOCX must contain [Content_Types].xml`)
      const ctXml = await ctEntry.async('string')

      const countOverrides = (partName: string): number => {
        const escaped = partName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        return (ctXml.match(new RegExp(`<Override[^>]*PartName="${escaped}"[^>]*/>`, 'g')) ?? []).length
      }

      // Non-header/footer parts must have zero Overrides.
      assert.equal(countOverrides('/word/media/header-logo.png'), 0, `${label}: must not override word/media/header-logo.png`)
      assert.equal(countOverrides('/word/media/footer-stamp.jpg'), 0, `${label}: must not override word/media/footer-stamp.jpg`)
      assert.equal(countOverrides('/customXml/footer_meta.xml'), 0, `${label}: must not override customXml/footer_meta.xml`)

      // Real header/footer XML parts (existing, standard, fallback-named, and custom rel-targeted) must have exactly 1 Override with the right ContentType.
      assert.equal(countOverrides('/word/header1.xml'), 1, `${label}: existing /word/header1.xml Override must not be duplicated`)
      assert.equal(countOverrides('/word/footer2.xml'), 1, `${label}: /word/footer2.xml must have exactly one Override`)
      assert.equal(countOverrides('/word/custom_hdr.xml'), 1, `${label}: rel-targeted /word/custom_hdr.xml must have exactly one Override`)
      assert.equal(countOverrides('/word/header3.xml'), 1, `${label}: newly added /word/header3.xml must have exactly one Override`)

      assert.match(
        ctXml,
        /<Override[^>]*PartName="\/word\/footer2\.xml"[^>]*ContentType="application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.footer\+xml"[^>]*\/>/,
        `${label}: /word/footer2.xml must have footer+xml ContentType`,
      )
      assert.match(
        ctXml,
        /<Override[^>]*PartName="\/word\/custom_hdr\.xml"[^>]*ContentType="application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.header\+xml"[^>]*\/>/,
        `${label}: /word/custom_hdr.xml must have header+xml ContentType`,
      )
      assert.match(
        ctXml,
        /<Override[^>]*PartName="\/word\/header3\.xml"[^>]*ContentType="application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.header\+xml"[^>]*\/>/,
        `${label}: /word/header3.xml must have header+xml ContentType`,
      )
    }

    // 10a. Primary Web Worker packager.
    const workerResult = await handleExportRequest({
      id: 1,
      declaration: null,
      xmlParts: {},
      rawUpdatedDocs: {
        'word/document.xml':
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Edited</w:t></w:r></w:p></w:body></w:document>',
      },
      stripSdSpacePaths: [],
      stripAttachedTemplateOnSettings: false,
      originalDocxBuffer: originalBuffer.slice(0),
      baseDocxEntries: null,
      media: {},
      fonts: {},
      compression: 'DEFLATE',
    })
    await verifyExportedContentTypes('word-export.worker', workerResult)

    // 10b. Fallback SuperDoc DocxZipper (ESM & CJS).
    interface DocxZipperLike {
      updateZip(args: {
        docx?: unknown
        updatedDocs: Record<string, string | null>
        originalDocxFile?: ArrayBuffer
        media: Record<string, unknown>
        fonts: Record<string, unknown>
        isHeadless: boolean
      }): Promise<Uint8Array>
    }
    type DocxZipperCtor = new () => DocxZipperLike

    const esmChunkPath = path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks', 'DocxZipper-BzS208BW.es.js')
    const esmMod = (await import(pathToFileURL(esmChunkPath).href)) as { t: DocxZipperCtor }
    const esmZipper = new esmMod.t()
    const esmResult = await esmZipper.updateZip({
      updatedDocs: {
        'word/document.xml':
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Edited ESM</w:t></w:r></w:p></w:body></w:document>',
      },
      originalDocxFile: originalBuffer.slice(0),
      media: {},
      fonts: {},
      isHeadless: true,
    })
    await verifyExportedContentTypes('DocxZipper(ESM)', esmResult)

    const requireFn = createRequire(import.meta.url)
    const cjsChunkPath = path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks', 'DocxZipper-ClmpqNO7.cjs')
    const cjsMod = requireFn(cjsChunkPath) as { DocxZipper_default: DocxZipperCtor }
    const cjsZipper = new cjsMod.DocxZipper_default()
    const cjsResult = await cjsZipper.updateZip({
      updatedDocs: {
        'word/document.xml':
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Edited CJS</w:t></w:r></w:p></w:body></w:document>',
      },
      originalDocxFile: originalBuffer.slice(0),
      media: {},
      fonts: {},
      isHeadless: true,
    })
    await verifyExportedContentTypes('DocxZipper(CJS)', cjsResult)
  }

  console.log('word save export guard tests passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
