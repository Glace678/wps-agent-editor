import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  exportWordDocumentForSave,
  recordWordExportException,
  type WordExportTracker,
} from '../src/lightweight-office/word-save'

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

  console.log('word save export guard tests passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
