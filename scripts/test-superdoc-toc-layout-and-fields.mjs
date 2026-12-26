import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { SuperConverter } from 'superdoc'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const chunksDir = path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks')

const layoutChunks = readdirSync(chunksDir)
  .filter((name) => /^src-.*\.(?:es\.js|cjs)$/.test(name))
  .sort()
assert.equal(layoutChunks.length, 2, `Expected one ESM and one CJS layout chunk, found ${layoutChunks.length}`)

const converterChunks = readdirSync(chunksDir)
  .filter((name) => /^SuperConverter-.*\.(?:es\.js|cjs)$/.test(name))
  .sort()
assert.equal(converterChunks.length, 2, `Expected one ESM and one CJS SuperConverter chunk, found ${converterChunks.length}`)

function extractPageRefHelpers(source) {
  const start = source.indexOf('let pageRefMeasureCtx = null;')
  assert.ok(start !== -1, 'pageRefMeasureCtx / measureResolvedPageRefWidth not found in layout chunk')
  const end = source.indexOf('\nfunction sumLineHeights$2(', start)
  assert.ok(end !== -1, 'end of adjustLineForResolvedPageRefs helpers not found in layout chunk')
  return source.slice(start, end)
}

function createAdjustLineHarness(helperSource) {
  const factory = new Function(
    'roundValue',
    `${helperSource}\nreturn { measureResolvedPageRefWidth, adjustLineForResolvedPageRefs };`,
  )
  return factory((v) => Math.round(v * 1000) / 1000)
}

// 1. Verify both ESM and CJS layout chunks: TOC wrapping enabled, hover/drag preserved, PAGEREF re-measurement functional
for (const chunkName of layoutChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')

  // TOC wrapping enabled in measureParagraphBlock & CSS & DomPainter
  assert.doesNotMatch(source, /&& !isTocEntry/, `${chunkName}: measureParagraphBlock must not disable line breaking with !isTocEntry`)
  assert.doesNotMatch(
    source,
    /\.superdoc-toc-entry\s*\{\s*white-space:\s*nowrap\s*!important;\s*\}/,
    `${chunkName}: LINK_AND_TOC_STYLES must not force white-space: nowrap !important on .superdoc-toc-entry`,
  )
  assert.match(
    source,
    /\.superdoc-toc-entry\.toc-group-hover/,
    `${chunkName}: .superdoc-toc-entry.toc-group-hover hover styling must remain intact`,
  )
  assert.match(
    source,
    /-webkit-user-drag:\s*none;\s*user-drag:\s*none;/,
    `${chunkName}: .superdoc-toc-entry .superdoc-link drag prevention must remain intact`,
  )
  assert.match(
    source,
    /tocInstruction:\s*\{\s*default:\s*null\s*\}/,
    `${chunkName}: DocumentPartObject must retain tocInstruction attribute`,
  )

  // Functional unit tests for adjustLineForResolvedPageRefs
  const { adjustLineForResolvedPageRefs } = createAdjustLineHarness(extractPageRefHelpers(source))

  // Case 1: 1-digit "1" (7px) -> 3-digit "100" (21px) at right tab stop 624px
  {
    const line = {
      fromRun: 0,
      fromChar: 0,
      toRun: 2,
      toChar: 1,
      width: 624,
      maxWidth: 624,
      leaders: [{ from: 200, to: 617, style: 'dot' }],
      segments: [
        { runIndex: 0, fromChar: 0, toChar: 20, width: 200 },
        { runIndex: 2, fromChar: 0, toChar: 1, width: 7, x: 617, tabAlign: 'end' },
      ],
    }
    const runTexts = new Map([
      [2, { text: '100', originalText: '1', originalLength: 1, run: { fontSize: 14, fontFamily: 'Calibri' } }],
    ])
    const block = { attrs: { indent: { left: 0 }, tabStops: [{ val: 'end', pos: 624, leader: 'dot' }] } }
    const adjusted = adjustLineForResolvedPageRefs(line, runTexts, block, 0)
    const pageNumSeg = adjusted.segments[1]
    assert.equal(pageNumSeg.toChar, 3, `${chunkName}: toChar must update to 3`)
    assert.equal(pageNumSeg.width, 21, `${chunkName}: segment.width must re-measure to 21`)
    assert.equal(pageNumSeg.x, 603, `${chunkName}: right-aligned segment.x must shift left to 603`)
    assert.equal(pageNumSeg.x + pageNumSeg.width, 624, `${chunkName}: right edge must remain flush at 624`)
    assert.equal(adjusted.leaders[0].to, 603, `${chunkName}: leader.to must shorten to 603`)
  }

  // Case 2: 3-digit "100" (21px) -> 1-digit "5" (7px) shifts right and lengthens leader
  {
    const line = {
      fromRun: 0,
      fromChar: 0,
      toRun: 2,
      toChar: 3,
      width: 624,
      maxWidth: 624,
      leaders: [{ from: 200, to: 603, style: 'dot' }],
      segments: [
        { runIndex: 0, fromChar: 0, toChar: 20, width: 200 },
        { runIndex: 2, fromChar: 0, toChar: 3, width: 21, x: 603, tabAlign: 'end' },
      ],
    }
    const runTexts = new Map([
      [2, { text: '5', originalText: '100', originalLength: 3, run: { fontSize: 14, fontFamily: 'Calibri' } }],
    ])
    const block = { attrs: { indent: { left: 0 }, tabStops: [{ val: 'end', pos: 624, leader: 'dot' }] } }
    const adjusted = adjustLineForResolvedPageRefs(line, runTexts, block, 0)
    const pageNumSeg = adjusted.segments[1]
    assert.equal(pageNumSeg.toChar, 1, `${chunkName}: toChar must shrink to 1`)
    assert.equal(pageNumSeg.width, 7, `${chunkName}: segment.width must shrink to 7`)
    assert.equal(pageNumSeg.x, 617, `${chunkName}: right-aligned segment.x must shift right to 617`)
    assert.equal(adjusted.leaders[0].to, 617, `${chunkName}: leader.to must lengthen to 617`)
  }

  // Case 3: Indented TOC entry (indent.left = 24) adjusts leader.to in absolute line coordinates
  {
    const line = {
      fromRun: 0,
      fromChar: 0,
      toRun: 2,
      toChar: 1,
      width: 600,
      maxWidth: 600,
      leaders: [{ from: 224, to: 617, style: 'dot' }],
      segments: [
        { runIndex: 0, fromChar: 0, toChar: 20, width: 200 },
        { runIndex: 2, fromChar: 0, toChar: 1, width: 7, x: 593 },
      ],
    }
    const runTexts = new Map([
      [2, { text: '12', originalText: '1', originalLength: 1, run: { fontSize: 14 } }],
    ])
    const block = { attrs: { indent: { left: 24 }, tabStops: [{ val: 'end', pos: 624, leader: 'dot' }] } }
    const adjusted = adjustLineForResolvedPageRefs(line, runTexts, block, 0)
    const pageNumSeg = adjusted.segments[1]
    assert.equal(pageNumSeg.width, 14, `${chunkName}: 2-digit width must re-measure to 14`)
    assert.equal(pageNumSeg.x, 586, `${chunkName}: indented segment.x must shift left by 7 to 586`)
    assert.equal(adjusted.leaders[0].to, 610, `${chunkName}: indented leader.to must shift left by 7 to 610`)
  }
}

// 2. Verify both ESM and CJS SuperConverter chunks have TOC field preservation helpers
for (const chunkName of converterChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')
  assert.match(source, /function extractTocInstructionFromSdtContent\(/, `${chunkName}: extractTocInstructionFromSdtContent missing`)
  assert.match(source, /function hasTocFieldInstructionXml\(/, `${chunkName}: hasTocFieldInstructionXml missing`)
  assert.match(source, /function injectTocFieldInstructionIntoContent\(/, `${chunkName}: injectTocFieldInstructionIntoContent missing`)
}

// 3. Functional SuperConverter TOC round-trip tests
function roundTripDocx(bodyXml, mutateSchema) {
  const docx = [
    {
      name: 'word/styles.xml',
      content:
        '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>',
    },
    {
      name: 'word/document.xml',
      content: `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>`,
    },
  ]
  const conv = new SuperConverter({ docx })
  const schema = conv.getSchema()
  if (mutateSchema) mutateSchema(schema)
  const { result } = conv.exportToXmlJson({ data: schema })
  return { schema, xml: conv.schemaToXml(result) }
}

// 3a. Standard multi-paragraph TOC inside <w:sdt> preserves <w:sdt> and single TOC \o instruction
{
  const { schema, xml } = roundTripDocx(
    `<w:sdt><w:sdtPr><w:id w:val="10"/><w:docPartObj><w:docPartGallery w:val="Table of Contents"/><w:docPartUnique/></w:docPartObj></w:sdtPr><w:sdtContent><w:p><w:pPr><w:pStyle w:val="TOCHeading"/></w:pPr><w:r><w:t>Contents</w:t></w:r></w:p><w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> TOC \\o "1-3" \\h \\z \\u </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>Ch1</w:t></w:r></w:p><w:p><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:sdtContent></w:sdt>`,
  )
  assert.equal(schema.content[0].attrs.tocInstruction, 'TOC \\o "1-3" \\h \\z \\u')
  assert.ok(xml.includes('<w:sdt'), 'standard TOC export must preserve <w:sdt>')
  assert.equal((xml.match(/TOC \\o/g) ?? []).length, 1, 'standard TOC export must emit TOC \\o exactly once (no duplication)')
}

// 3b. Unclosed TOC field inside <w:sdt> (missing w:fldChar end) still preserves TOC \o
{
  const { xml } = roundTripDocx(
    `<w:sdt><w:sdtPr><w:id w:val="11"/><w:docPartObj><w:docPartGallery w:val="Table of Contents"/></w:docPartObj></w:sdtPr><w:sdtContent><w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> TOC \\o "1-3" \\h \\z \\u </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>Ch1</w:t></w:r></w:p></w:sdtContent></w:sdt>`,
  )
  assert.ok(xml.includes('<w:sdt'), 'unclosed TOC export must preserve <w:sdt>')
  assert.ok(xml.includes('TOC \\o'), 'unclosed TOC export must preserve TOC \\o instruction')
}

// 3c. Dirty export fallback: even if tableOfContents wrapper is flattened to paragraphs inside documentPartObject, translateDocumentPartObj restores TOC \o inside <w:sdt>
{
  const { xml } = roundTripDocx(
    `<w:sdt><w:sdtPr><w:id w:val="12"/><w:docPartObj><w:docPartGallery w:val="Table of Contents"/></w:docPartObj></w:sdtPr><w:sdtContent><w:p><w:pPr><w:pStyle w:val="TOCHeading"/></w:pPr><w:r><w:t>Contents</w:t></w:r></w:p><w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> TOC \\o "1-3" \\h \\z \\u </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>Ch1</w:t></w:r></w:p><w:p><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:sdtContent></w:sdt>`,
    (schema) => {
      const docPart = schema.content[0]
      docPart.content = docPart.content.flatMap((child) =>
        child.type === 'tableOfContents' ? (child.content ?? []) : [child],
      )
    },
  )
  assert.ok(xml.includes('<w:sdt'), 'flattened TOC dirty export must preserve <w:sdt>')
  assert.ok(xml.includes('TOC \\o'), 'flattened TOC dirty export must restore TOC \\o field instruction')
  assert.ok(xml.includes('w:fldCharType="begin"') && xml.includes('w:fldCharType="end"'), 'restored TOC field must have begin and end fldChar')
}
