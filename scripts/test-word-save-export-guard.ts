import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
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

  // 9. SuperConverter comment passthrough (default external mode) & idempotent annotationRef.
  await testSuperConverterCommentPassthroughAndAnnotationRef()

  console.log('word save export guard tests passed')
}

interface XmlJsonNode {
  type?: string
  name?: string
  attributes?: Record<string, string | undefined>
  elements?: XmlJsonNode[]
}

interface SuperConverterCommentRecord {
  commentId?: string
  importedId?: string
  parentCommentId?: string
  threadingParentCommentId?: string
  creatorName?: string
  initials?: string
  createdTime?: number
  commentText?: string
  commentJSON?: unknown
  [key: string]: unknown
}

interface SuperConverterInstance {
  convertedXml: Record<string, XmlJsonNode | undefined>
  comments: SuperConverterCommentRecord[]
  _importedCommentsSnapshot?: {
    signature: string
    hasLegacyCustomNamespacePollution: boolean
    parts: Record<string, XmlJsonNode | undefined>
  }
  getSchema: () => Record<string, unknown> | null
  schemaToXml: (node: XmlJsonNode) => string
  exportToDocx: (
    jsonData: Record<string, unknown>,
    editorSchema: unknown,
    documentMedia: Record<string, unknown>,
    isFinalDoc: boolean,
    commentsExportType: string,
    comments: SuperConverterCommentRecord[],
  ) => Promise<unknown>
}

interface SuperConverterCtor {
  new (params: { docx: Array<{ name: string; content: string }> }): SuperConverterInstance
}

function countXmlNodesByName(node: XmlJsonNode | undefined, targetName: string): number {
  if (!node) {
    return 0
  }
  let count = node.name === targetName ? 1 : 0
  if (Array.isArray(node.elements)) {
    for (const child of node.elements) {
      count += countXmlNodesByName(child, targetName)
    }
  }
  return count
}

function serializeXmlRoot(converter: SuperConverterInstance, docPart: XmlJsonNode | undefined): string {
  assert.ok(docPart, 'XML part must exist')
  const rootElement = typeof docPart.name === 'string' ? docPart : docPart.elements?.[0]
  assert.ok(rootElement, 'XML part must have root element')
  return converter.schemaToXml(rootElement)
}

function createCommentFixtureDocx(bodyText: string): Array<{ name: string; content: string }> {
  return [
    {
      name: 'word/document.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:commentRangeStart w:id="0"/>
      <w:r><w:t>${bodyText}</w:t></w:r>
      <w:commentRangeEnd w:id="0"/>
      <w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:commentReference w:id="0"/></w:r>
    </w:p>
  </w:body>
</w:document>`,
    },
    {
      name: 'word/_rels/document.xml.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/>
  <Relationship Id="rId2" Type="http://schemas.microsoft.com/office/2011/relationships/commentsExtended" Target="commentsExtended.xml"/>
  <Relationship Id="rId3" Type="http://schemas.microsoft.com/office/2016/09/relationships/commentsIds" Target="commentsIds.xml"/>
  <Relationship Id="rId4" Type="http://schemas.microsoft.com/office/2018/08/relationships/commentsExtensible" Target="commentsExtensible.xml"/>
</Relationships>`,
    },
    {
      name: 'word/comments.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml">
  <w:comment w:id="0" w:author="Alice" w:date="2026-01-01T00:00:00Z" w:initials="AL">
    <w:p w14:paraId="11111111">
      <w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:annotationRef/></w:r>
      <w:r><w:t>Initial review note</w:t></w:r>
    </w:p>
  </w:comment>
</w:comments>`,
    },
    {
      name: 'word/commentsExtended.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w15:commentsEx xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml">
  <w15:commentEx w15:paraId="11111111" w15:done="0"/>
</w15:commentsEx>`,
    },
    {
      name: 'word/commentsIds.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w16cid:commentsIds xmlns:w16cid="http://schemas.microsoft.com/office/word/2016/wordml/cid">
  <w16cid:commentId w16cid:paraId="11111111" w16cid:durableId="22222222"/>
</w16cid:commentsIds>`,
    },
    {
      name: 'word/commentsExtensible.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w16cex:commentsExtensible xmlns:w16cex="http://schemas.microsoft.com/office/word/2018/wordml/cex">
  <w16cex:commentExtensible w16cex:durableId="22222222" w16cex:dateUtc="2026-01-01T00:00:00Z"/>
</w16cex:commentsExtensible>`,
    },
  ]
}

function mutateBodyParagraphText(pmDoc: Record<string, unknown>, nextText: string): Record<string, unknown> {
  interface PmNode {
    type?: string
    text?: string
    content?: PmNode[]
  }
  const cloned = structuredClone(pmDoc) as PmNode
  const visit = (node: PmNode): boolean => {
    if (node.type === 'text' && typeof node.text === 'string') {
      node.text = nextText
      return true
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) {
        if (visit(child)) {
          return true
        }
      }
    }
    return false
  }
  assert.ok(visit(cloned), 'fixture pmDoc must contain a text node to mutate')
  return cloned as Record<string, unknown>
}

async function testSuperConverterCommentPassthroughAndAnnotationRef() {
  const chunksDir = path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks')
  const esChunkName = readdirSync(chunksDir).find((name) => /^SuperConverter-.*\.es\.js$/.test(name))
  const cjsChunkName = readdirSync(chunksDir).find((name) => /^SuperConverter-.*\.cjs$/.test(name))
  assert.ok(esChunkName, 'expected SuperConverter ESM chunk')
  assert.ok(cjsChunkName, 'expected SuperConverter CJS chunk')

  const cjsSource = readFileSync(path.join(chunksDir, cjsChunkName), 'utf8')
  assert.ok(
    cjsSource.includes('const paragraphContainsAnnotationRef = (node) => {'),
    'CJS SuperConverter chunk must include paragraphContainsAnnotationRef',
  )
  assert.ok(
    !cjsSource.includes('exportType !== "external"'),
    'CJS SuperConverter chunk must not exclude external exports from comment passthrough',
  )

  const converterMod = (await import(pathToFileURL(path.join(chunksDir, esChunkName)).href)) as Record<string, unknown>
  const SuperConverter = Object.values(converterMod).find(
    (entry: unknown): entry is SuperConverterCtor =>
      typeof entry === 'function' && entry.name === 'SuperConverter',
  )
  assert.ok(SuperConverter, 'SuperConverter class must be exported from ESM chunk')

  // 9a. 3 consecutive save-and-reopen rounds editing body text only under default "external" export.
  let currentDocx = createCommentFixtureDocx('Original body text')
  let baselineCommentsPart: XmlJsonNode | undefined
  let baselineExtendedPart: XmlJsonNode | undefined
  let baselineIdsPart: XmlJsonNode | undefined
  let baselineExtensiblePart: XmlJsonNode | undefined

  for (let round = 1; round <= 3; round += 1) {
    const converter: SuperConverterInstance = new SuperConverter({ docx: currentDocx })
    const pmDoc = converter.getSchema()
    assert.ok(pmDoc, `round ${round}: getSchema must return pmDoc`)
    assert.ok(converter._importedCommentsSnapshot, `round ${round}: imported comments snapshot must exist`)
    if (round === 1) {
      baselineCommentsPart = structuredClone(converter._importedCommentsSnapshot.parts['word/comments.xml'])
      baselineExtendedPart = structuredClone(converter._importedCommentsSnapshot.parts['word/commentsExtended.xml'])
      baselineIdsPart = structuredClone(converter._importedCommentsSnapshot.parts['word/commentsIds.xml'])
      baselineExtensiblePart = structuredClone(converter._importedCommentsSnapshot.parts['word/commentsExtensible.xml'])
    }

    const editedPmDoc = mutateBodyParagraphText(pmDoc, `Edited body round ${round}`)
    await converter.exportToDocx(editedPmDoc, null, {}, false, 'external', converter.comments)

    assert.deepEqual(
      converter.convertedXml['word/comments.xml'],
      baselineCommentsPart,
      `round ${round}: unmodified word/comments.xml must passthrough identically on default external export`,
    )
    assert.deepEqual(
      converter.convertedXml['word/commentsExtended.xml'],
      baselineExtendedPart,
      `round ${round}: unmodified word/commentsExtended.xml must passthrough identically`,
    )
    assert.deepEqual(
      converter.convertedXml['word/commentsIds.xml'],
      baselineIdsPart,
      `round ${round}: unmodified word/commentsIds.xml must passthrough identically`,
    )
    assert.deepEqual(
      converter.convertedXml['word/commentsExtensible.xml'],
      baselineExtensiblePart,
      `round ${round}: unmodified word/commentsExtensible.xml must passthrough identically`,
    )

    const commentElements = converter.convertedXml['word/comments.xml']?.elements?.[0]?.elements ?? []
    assert.equal(commentElements.length, 1, `round ${round}: must retain 1 comment`)
    assert.equal(
      countXmlNodesByName(commentElements[0], 'w:annotationRef'),
      1,
      `round ${round}: annotationRef count must stay 1`,
    )

    const nextDocXml = serializeXmlRoot(converter, converter.convertedXml['word/document.xml'])
    const nextRelsXml = serializeXmlRoot(converter, converter.convertedXml['word/_rels/document.xml.rels'])
    const nextCommentsXml = serializeXmlRoot(converter, converter.convertedXml['word/comments.xml'])
    const nextExtendedXml = serializeXmlRoot(converter, converter.convertedXml['word/commentsExtended.xml'])
    const nextIdsXml = serializeXmlRoot(converter, converter.convertedXml['word/commentsIds.xml'])
    const nextExtensibleXml = serializeXmlRoot(converter, converter.convertedXml['word/commentsExtensible.xml'])
    assert.ok(!nextCommentsXml.includes('xmlns:custom'), `round ${round}: must not emit xmlns:custom`)

    currentDocx = [
      { name: 'word/document.xml', content: nextDocXml },
      { name: 'word/_rels/document.xml.rels', content: nextRelsXml },
      { name: 'word/comments.xml', content: nextCommentsXml },
      { name: 'word/commentsExtended.xml', content: nextExtendedXml },
      { name: 'word/commentsIds.xml', content: nextIdsXml },
      { name: 'word/commentsExtensible.xml', content: nextExtensibleXml },
    ]
  }

  // 9b. Adding a reply triggers rewrite path; existing comment must keep exactly 1 annotationRef,
  //     new reply gets 1 annotationRef, no xmlns:custom, and durableId / initials / threading survive.
  {
    const converter = new SuperConverter({ docx: currentDocx })
    const pmDoc = converter.getSchema()
    assert.ok(pmDoc, 'rewrite test: getSchema must return pmDoc')
    const parentComment = converter.comments[0]
    assert.ok(parentComment, 'rewrite test: imported parent comment must exist')
    const hydratedParentComment: SuperConverterCommentRecord = {
      ...parentComment,
      commentJSON: parentComment.commentJSON ?? parentComment.elements,
    }

    const replyComment: SuperConverterCommentRecord = {
      commentId: 'reply-1',
      parentCommentId: String(parentComment.commentId ?? parentComment.importedId ?? '0'),
      creatorName: 'Bob Reviewer',
      createdTime: Date.parse('2026-01-02T00:00:00Z'),
      commentText: 'Follow-up reply',
      commentJSON: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'Follow-up reply' }],
        },
      ],
    }

    await converter.exportToDocx(pmDoc, null, {}, false, 'external', [hydratedParentComment, replyComment])

    const commentsRoot = converter.convertedXml['word/comments.xml']?.elements?.[0]
    const exportedComments = commentsRoot?.elements ?? []
    assert.equal(exportedComments.length, 2, 'rewrite test: must export original comment and new reply')
    assert.equal(
      countXmlNodesByName(exportedComments[0], 'w:annotationRef'),
      1,
      'rewrite test: original comment must not duplicate annotationRef on rewrite',
    )
    assert.equal(
      countXmlNodesByName(exportedComments[1], 'w:annotationRef'),
      1,
      'rewrite test: new reply comment must receive exactly 1 annotationRef',
    )
    assert.equal(exportedComments[0]?.attributes?.['w:id'], '0', 'original w:id must be preserved')
    assert.equal(exportedComments[0]?.attributes?.['w:initials'], 'AL', 'original w:initials must be preserved')

    const rewrittenCommentsXml = serializeXmlRoot(converter, converter.convertedXml['word/comments.xml'])
    const rewrittenExtendedXml = serializeXmlRoot(converter, converter.convertedXml['word/commentsExtended.xml'])
    const rewrittenIdsXml = serializeXmlRoot(converter, converter.convertedXml['word/commentsIds.xml'])
    assert.ok(!rewrittenCommentsXml.includes('xmlns:custom'), 'rewrite test: must not emit xmlns:custom')
    assert.ok(
      rewrittenIdsXml.includes('w16cid:durableId="22222222"'),
      'rewrite test: original durableId must be preserved',
    )
    assert.ok(
      rewrittenExtendedXml.includes('w15:paraIdParent="11111111"'),
      'rewrite test: reply threading paraIdParent must point to original comment paraId',
    )
  }

  // 9c. commentsType: "clean" still removes all comment XML parts.
  {
    const converter = new SuperConverter({ docx: createCommentFixtureDocx('Clean export body') })
    const pmDoc = converter.getSchema()
    assert.ok(pmDoc, 'clean test: getSchema must return pmDoc')

    await converter.exportToDocx(pmDoc, null, {}, false, 'clean', converter.comments)

    assert.equal(converter.convertedXml['word/comments.xml'], undefined, 'clean export must remove word/comments.xml')
    assert.equal(
      converter.convertedXml['word/commentsExtended.xml'],
      undefined,
      'clean export must remove word/commentsExtended.xml',
    )
    assert.equal(
      converter.convertedXml['word/commentsIds.xml'],
      undefined,
      'clean export must remove word/commentsIds.xml',
    )
    assert.equal(
      converter.convertedXml['word/commentsExtensible.xml'],
      undefined,
      'clean export must remove word/commentsExtensible.xml',
    )
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
