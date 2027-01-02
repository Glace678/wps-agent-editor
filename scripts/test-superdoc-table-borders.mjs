import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { SuperConverter } from 'superdoc'

const root = path.resolve(import.meta.dirname, '..')
const chunks = path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks')

// SuperDoc emits content-hashed chunk names (SuperConverter-<hash>.es.js,
// src-<hash>.es.js / .cjs) that change every release; resolve by pattern and
// assert the expected counts instead of hardcoding the hashes.
function resolveOne(pattern) {
  const matches = readdirSync(chunks).filter((name) => pattern.test(name)).sort()
  if (matches.length !== 1) {
    throw new Error(`Expected exactly one chunks/${pattern} chunk, found ${matches.length}`)
  }
  return matches[0]
}
const converterEsm = path.join(chunks, resolveOne(/^SuperConverter-.*\.es\.js$/))

const converter = await import(pathToFileURL(converterEsm).href)
const resolvePreferredNewTableStyleId = converter.Is
const tableFallbackBorders = converter.Ns

assert.equal(typeof resolvePreferredNewTableStyleId, 'function')
assert.equal(Object.keys(tableFallbackBorders).length, 6)
for (const border of Object.values(tableFallbackBorders)) {
  assert.deepEqual(border, { val: 'single', size: 4, color: '#000000' })
}

const tableStyles = {
  styles: {
    TableNormal: { type: 'table', default: true },
    TableGrid: { type: 'table' },
    CustomTable: { type: 'table' },
  },
}

assert.deepEqual(resolvePreferredNewTableStyleId('TableNormal', tableStyles), {
  styleId: 'TableGrid',
  source: 'builtin-fallback',
})
assert.deepEqual(resolvePreferredNewTableStyleId('CustomTable', tableStyles), {
  styleId: 'CustomTable',
  source: 'settings-default',
})
assert.deepEqual(
  resolvePreferredNewTableStyleId('TableNormal', {
    styles: { TableNormal: { type: 'table', default: true } },
  }),
  { styleId: null, source: 'none' },
)

for (const file of [
  resolveOne(/^src-.*\.es\.js$/),
  resolveOne(/^src-.*\.cjs$/),
]) {
  const source = readFileSync(path.join(chunks, file), 'utf8')
  assert.match(source, /useDefaultBorder: false,/)
  assert.doesNotMatch(
    source,
    /useDefaultBorder: !effectiveTableBorders \|\| Object\.keys\(effectiveTableBorders\)\.length === 0,/,
  )
  assert.match(
    source,
    /tableProperties: \{\s*borders: \{\s*\.\.\.(?:require_SuperConverter\.)?TABLE_FALLBACK_BORDERS\s*\},/,
  )
  assert.match(
    source,
    /tableStyleId: resolved\.styleId,\s*borders: fallbackPixelBorders,\s*tableProperties: \{\s*tableStyleId: resolved\.styleId,\s*tblLook: \{ \.\.\.(?:require_SuperConverter\.)?DEFAULT_TBL_LOOK \},\s*borders: \{ \.\.\.(?:require_SuperConverter\.)?TABLE_FALLBACK_BORDERS \}/,
  )
}

const wordEditorCss = readFileSync(
  path.join(root, 'src', 'lightweight-office', 'word-editor.css'),
  'utf8',
)
assert.match(
  wordEditorCss,
  /\.superdoc-table-fragment\s*>\s*div:not\(\[style\*='border-'\]\):not\(\[class\*='border'\]\)::after/,
)
assert.match(wordEditorCss, /border:\s*1px solid #000;/)
assert.doesNotMatch(wordEditorCss, /border:\s*1px dotted rgb\(100 116 139 \/ 35%\);/)

// SuperConverter table property revision passthrough checks:
// w:tblPrChange(501), w:tblGridChange(502), w:trPrChange(503), w:tcPrChange(504),
// plus w:sectPrChange(505), row-level w:ins ordering, vertical-merge isolation,
// and wordIdAllocator reservation.
const createWordIdAllocator = converter.ji
assert.equal(typeof createWordIdAllocator, 'function')

function runConverterRoundTrip(documentXml, { reserveWithAllocator = false, mutateSchema } = {}) {
  const docx = [
    {
      name: 'word/styles.xml',
      content:
        '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>'
        + '</w:styles>',
    },
    {
      name: 'word/document.xml',
      content: documentXml,
    },
  ]
  const conv = new SuperConverter({ docx })
  if (reserveWithAllocator) {
    conv.wordIdAllocator = createWordIdAllocator()
  }
  const schema = conv.getSchema()
  if (mutateSchema) {
    mutateSchema(schema)
  }
  const editorSchema = {
    nodes: {
      paragraph: {
        createAndFill: () => ({
          toJSON: () => ({ type: 'paragraph', content: [] }),
        }),
      },
    },
  }
  const { result } = conv.exportToXmlJson({ data: schema, editorSchema })
  return {
    conv,
    schema,
    xml: conv.schemaToXml(result),
  }
}

const tableRevisionDocumentXml =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
  + '<w:body>'
  + '<w:p><w:r><w:t>Contract clause intro</w:t></w:r></w:p>'
  + '<w:tbl>'
  + '<w:tblPr>'
  + '<w:tblW w:w="9000" w:type="dxa"/>'
  + '<w:tblPrChange w:id="501" w:author="Reviewer A" w:date="2026-01-10T09:00:00Z">'
  + '<w:tblPr><w:tblW w:w="8200" w:type="dxa"/></w:tblPr>'
  + '</w:tblPrChange>'
  + '</w:tblPr>'
  + '<w:tblGrid>'
  + '<w:gridCol w:w="4500"/>'
  + '<w:gridCol w:w="4500"/>'
  + '<w:tblGridChange w:id="502">'
  + '<w:tblGrid><w:gridCol w:w="4000"/><w:gridCol w:w="4200"/></w:tblGrid>'
  + '</w:tblGridChange>'
  + '</w:tblGrid>'
  + '<w:tr>'
  + '<w:trPr>'
  + '<w:trHeight w:val="420" w:hRule="atLeast"/>'
  + '<w:ins w:id="510" w:author="Reviewer B" w:date="2026-01-10T09:05:00Z"/>'
  + '<w:trPrChange w:id="503" w:author="Reviewer A" w:date="2026-01-10T09:01:00Z">'
  + '<w:trPr><w:trHeight w:val="360" w:hRule="atLeast"/></w:trPr>'
  + '</w:trPrChange>'
  + '</w:trPr>'
  + '<w:tc>'
  + '<w:tcPr>'
  + '<w:tcW w:w="4500" w:type="dxa"/>'
  + '<w:vMerge w:val="restart"/>'
  + '<w:tcPrChange w:id="504" w:author="Reviewer A" w:date="2026-01-10T09:02:00Z">'
  + '<w:tcPr><w:tcW w:w="4000" w:type="dxa"/></w:tcPr>'
  + '</w:tcPrChange>'
  + '</w:tcPr>'
  + '<w:p><w:r><w:t>Cell A1</w:t></w:r></w:p>'
  + '</w:tc>'
  + '<w:tc>'
  + '<w:tcPr><w:tcW w:w="4500" w:type="dxa"/></w:tcPr>'
  + '<w:p><w:r><w:t>Cell B1</w:t></w:r></w:p>'
  + '</w:tc>'
  + '</w:tr>'
  + '<w:tr>'
  + '<w:tc>'
  + '<w:tcPr><w:tcW w:w="4500" w:type="dxa"/><w:vMerge/></w:tcPr>'
  + '<w:p/>'
  + '</w:tc>'
  + '<w:tc>'
  + '<w:tcPr><w:tcW w:w="4500" w:type="dxa"/></w:tcPr>'
  + '<w:p><w:r><w:t>Cell B2</w:t></w:r></w:p>'
  + '</w:tc>'
  + '</w:tr>'
  + '</w:tbl>'
  + '<w:sectPr>'
  + '<w:pgSz w:w="12240" w:h="15840"/>'
  + '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>'
  + '<w:sectPrChange w:id="505" w:author="Reviewer A" w:date="2026-01-10T09:03:00Z">'
  + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>'
  + '</w:sectPrChange>'
  + '</w:sectPr>'
  + '</w:body>'
  + '</w:document>'

function assertTablePropertyRevisionsPreserved(xml, label) {
  assert.match(
    xml,
    /<w:tblPrChange\b[^>]*w:id="501"[^>]*w:author="Reviewer A"[^>]*w:date="2026-01-10T09:00:00Z"[^>]*>[\s\S]*?<w:tblW\b[^>]*w:w="8200"[^>]*\/>[\s\S]*?<\/w:tblPrChange>/,
    `${label}: w:tblPrChange(id=501) must be preserved with original metadata and children`,
  )
  assert.match(
    xml,
    /<w:tblGridChange\b[^>]*w:id="502"[^>]*>[\s\S]*?<w:gridCol\b[^>]*w:w="4000"[^>]*\/>[\s\S]*?<w:gridCol\b[^>]*w:w="4200"[^>]*\/>[\s\S]*?<\/w:tblGridChange>/,
    `${label}: w:tblGridChange(id=502) must be preserved with original gridCol children`,
  )
  assert.match(
    xml,
    /<w:trPrChange\b[^>]*w:id="503"[^>]*w:author="Reviewer A"[^>]*w:date="2026-01-10T09:01:00Z"[^>]*>[\s\S]*?<w:trHeight\b[^>]*w:val="360"[^>]*\/>[\s\S]*?<\/w:trPrChange>/,
    `${label}: w:trPrChange(id=503) must be preserved with original metadata and children`,
  )
  assert.match(
    xml,
    /<w:tcPrChange\b[^>]*w:id="504"[^>]*w:author="Reviewer A"[^>]*w:date="2026-01-10T09:02:00Z"[^>]*>[\s\S]*?<w:tcW\b[^>]*w:w="4000"[^>]*\/>[\s\S]*?<\/w:tcPrChange>/,
    `${label}: w:tcPrChange(id=504) must be preserved with original metadata and children`,
  )
  assert.match(
    xml,
    /<w:sectPrChange\b[^>]*w:id="505"[^>]*w:author="Reviewer A"[^>]*w:date="2026-01-10T09:03:00Z"[^>]*>/,
    `${label}: w:sectPrChange(id=505) must remain preserved`,
  )

  // Verify ECMA-376 child ordering:
  // 1) w:tblPrChange is last inside outer w:tblPr
  assert.match(xml, /<\/w:tblPrChange><\/w:tblPr>/, `${label}: w:tblPrChange must be last child of w:tblPr`)
  // 2) w:tblGridChange is last inside outer w:tblGrid (after all w:gridCol)
  assert.match(xml, /<w:gridCol\b[^>]*\/><w:tblGridChange\b[\s\S]*?<\/w:tblGridChange><\/w:tblGrid>/, `${label}: w:tblGridChange must follow w:gridCol inside w:tblGrid`)
  // 3) w:ins precedes w:trPrChange inside w:trPr, and w:trPrChange is last
  const trPrMatch = xml.match(/<w:trPr>([\s\S]*?<\/w:trPrChange>)<\/w:trPr>/)
  assert.ok(trPrMatch, `${label}: w:trPrChange must be last child of w:trPr`)
  const trPrInner = trPrMatch[1]
  const insPos = trPrInner.indexOf('<w:ins')
  const trPrChangePos = trPrInner.indexOf('<w:trPrChange')
  assert.ok(insPos !== -1 && insPos < trPrChangePos, `${label}: w:ins must appear before w:trPrChange inside w:trPr`)
  // 4) w:tcPrChange is last inside outer w:tcPr and emitted exactly once (not duplicated onto vMerge continuation cell)
  assert.match(xml, /<\/w:tcPrChange><\/w:tcPr>/, `${label}: w:tcPrChange must be last child of w:tcPr`)
  const tcPrChangeOccurrences = xml.match(/<w:tcPrChange\b/g) ?? []
  assert.equal(tcPrChangeOccurrences.length, 1, `${label}: w:tcPrChange must not be duplicated onto merged or placeholder cells`)
}

// Pass 1: initial open -> save with wordIdAllocator active
const firstPass = runConverterRoundTrip(tableRevisionDocumentXml, { reserveWithAllocator: true })
assertTablePropertyRevisionsPreserved(firstPass.xml, 'pass 1')

// Verify wordIdAllocator reserved 501-504
const snapshot = firstPass.conv.wordIdAllocator.__snapshot()
const reservedIds = new Set(snapshot['word/document.xml']?.reservedDecimal ?? [])
for (const expectedId of [501, 502, 503, 504]) {
  assert.ok(reservedIds.has(expectedId), `wordIdAllocator must reserve passthrough table revision id ${expectedId}`)
}

// Pass 2: reopen exported XML -> edit body paragraph text -> save again
function replaceTextInNode(node, fromText, toText) {
  if (!node || typeof node !== 'object') {
    return false
  }
  if (node.type === 'text' && node.text === fromText) {
    node.text = toText
    return true
  }
  if (Array.isArray(node.content)) {
    for (const child of node.content) {
      if (replaceTextInNode(child, fromText, toText)) {
        return true
      }
    }
  }
  return false
}

const secondPass = runConverterRoundTrip(firstPass.xml, {
  mutateSchema: (schema) => {
    const replaced = replaceTextInNode(schema, 'Contract clause intro', 'Contract clause edited')
    assert.equal(replaced, true, 'pass 2 must locate and edit body paragraph text node')
  },
})
assertTablePropertyRevisionsPreserved(secondPass.xml, 'pass 2 (after reopen + body edit)')
assert.ok(secondPass.xml.includes('Contract clause edited'), 'pass 2 must include edited body paragraph text')

// Verify placeholder cells never emit tcPrChangeXml
const placeholderPass = runConverterRoundTrip(tableRevisionDocumentXml, {
  mutateSchema: (schema) => {
    const tableNode = schema.content.find((node) => node.type === 'table')
    const firstRow = tableNode?.content?.[0]
    const firstCell = firstRow?.content?.[0]
    if (firstRow && firstCell) {
      firstRow.content.push({
        type: 'tableCell',
        attrs: {
          colspan: 1,
          rowspan: 1,
          colwidth: [100],
          __placeholder: 'gridAfter',
          tableCellProperties: {
            tcPrChangeXml: firstCell.attrs?.tableCellProperties?.tcPrChangeXml,
          },
        },
        content: [{ type: 'paragraph', content: [] }],
      })
    }
  },
})
assert.equal(
  (placeholderPass.xml.match(/<w:tcPrChange\b/g) ?? []).length,
  1,
  'placeholder cell must not emit tcPrChangeXml',
)

console.log('SuperDoc inserted-table border and table property revision passthrough checks passed')

{
// Row-level track-change (w:trPr/w:ins & w:trPr/w:del) roundtrip & unique w:id tests
const createWordIdAllocator = converter.ji
const registeredHandlers = converter.zi
const trHandler = registeredHandlers['w:tr']
assert.equal(typeof createWordIdAllocator, 'function')
assert.equal(typeof trHandler?.encode, 'function')
assert.equal(typeof trHandler?.decode, 'function')

function collectXmlElements(node, predicate, out = []) {
  if (!node || typeof node !== 'object') {
    return out
  }
  if (predicate(node)) {
    out.push(node)
  }
  if (Array.isArray(node.elements)) {
    for (const child of node.elements) {
      collectXmlElements(child, predicate, out)
    }
  }
  return out
}

function collectRevisionIds(xmlNodes) {
  const ids = []
  for (const rootNode of xmlNodes) {
    const revNodes = collectXmlElements(
      rootNode,
      (el) => el.name === 'w:ins' || el.name === 'w:del' || (typeof el.name === 'string' && el.name.endsWith('Change')),
    )
    for (const rev of revNodes) {
      if (rev.attributes && 'w:id' in rev.attributes) {
        ids.push(String(rev.attributes['w:id']))
      }
    }
  }
  return ids
}

function makeSimpleCellXml(text, inlineRevision) {
  const pElements = [
    {
      name: 'w:r',
      elements: [{ name: 'w:t', elements: [{ type: 'text', text }] }],
    },
  ]
  if (inlineRevision) {
    pElements.push(inlineRevision)
  }
  return {
    name: 'w:tc',
    elements: [
      {
        name: 'w:p',
        elements: pElements,
      },
    ],
  }
}

function makeSimpleCellNode(text, inlineInsMark) {
  const textNodes = [{ type: 'text', text }]
  if (inlineInsMark) {
    textNodes.push({
      type: 'text',
      text: 'inline rev',
      marks: [inlineInsMark],
    })
  }
  return {
    type: 'tableCell',
    attrs: {},
    content: [
      {
        type: 'paragraph',
        attrs: {},
        content: textNodes,
      },
    ],
  }
}

function makeRowDecodeParams(allocator) {
  return {
    currentPartPath: 'word/document.xml',
    converter: allocator ? { wordIdAllocator: allocator } : {},
    nodeListHandler: { handler: () => [] },
  }
}

// 1. Imported w:trPr/w:ins (id=203) & w:trPr/w:del (id=312) preserve single trPr marker and unmodified <w:r><w:t>
const importedAllocator = createWordIdAllocator()
const importedInsRowXml = {
  name: 'w:tr',
  elements: [
    {
      name: 'w:trPr',
      elements: [
        {
          name: 'w:ins',
          attributes: { 'w:id': '203', 'w:author': 'Alice', 'w:date': '2026-01-10T10:00:00Z' },
        },
      ],
    },
    makeSimpleCellXml('Inserted row cell A'),
    makeSimpleCellXml('Inserted row cell B'),
  ],
}
const importedDelRowXml = {
  name: 'w:tr',
  elements: [
    {
      name: 'w:trPr',
      elements: [
        {
          name: 'w:del',
          attributes: { 'w:id': '312', 'w:author': 'Bob', 'w:date': '2026-01-11T11:00:00Z' },
        },
      ],
    },
    makeSimpleCellXml('Deleted row cell A'),
    makeSimpleCellXml('Deleted row cell B'),
  ],
}

const encodeParams = {
  currentPartPath: 'word/document.xml',
  converter: {},
  nodeListHandler: { handler: () => [] },
}
const encodedInsRow = trHandler.encode({ ...encodeParams, extraParams: { row: importedInsRowXml } })
const encodedDelRow = trHandler.encode({ ...encodeParams, extraParams: { row: importedDelRowXml } })

assert.equal(encodedInsRow.attrs.trackChange?.fromImport, true)
assert.equal(encodedInsRow.attrs.trackChange?.sourceId, '203')
assert.equal(encodedDelRow.attrs.trackChange?.fromImport, true)
assert.equal(encodedDelRow.attrs.trackChange?.sourceId, '312')

const inlineInsMark = {
  type: 'trackInsert',
  attrs: { id: '401', sourceId: '401', author: 'Carol', date: '2026-01-12T12:00:00Z' },
}

const decodedInsRow = trHandler.decode({
  ...makeRowDecodeParams(importedAllocator),
  node: {
    type: 'tableRow',
    attrs: encodedInsRow.attrs,
    content: [
      makeSimpleCellNode('Inserted row cell A', inlineInsMark),
      makeSimpleCellNode('Inserted row cell B'),
    ],
  },
})
const decodedDelRow = trHandler.decode({
  ...makeRowDecodeParams(importedAllocator),
  node: {
    type: 'tableRow',
    attrs: encodedDelRow.attrs,
    content: [
      makeSimpleCellNode('Deleted row cell A'),
      makeSimpleCellNode('Deleted row cell B'),
    ],
  },
})

const importedIds = collectRevisionIds([decodedInsRow, decodedDelRow])
assert.deepEqual(importedIds, ['203', '401', '312'])
assert.equal(new Set(importedIds).size, importedIds.length, 'Imported row roundtrip must have zero duplicate w:id')
assert.equal(
  collectXmlElements(decodedDelRow, (el) => el.name === 'w:delText').length,
  0,
  'Imported row deletion must not rewrite unmodified cell <w:t> into <w:delText>',
)
assert.equal(
  collectXmlElements(decodedDelRow, (el) => el.name === 'w:t').length,
  2,
  'Imported row deletion must preserve unmodified cell <w:r><w:t> runs',
)

// 2. Newly created (non-imported) rowInsert & rowDelete allocate globally unique w:id via wordIdAllocator
const newRowAllocator = createWordIdAllocator()
newRowAllocator.reserve('word/document.xml', '203')
newRowAllocator.reserve('word/document.xml', '312')

const newInsRow = trHandler.decode({
  ...makeRowDecodeParams(newRowAllocator),
  node: {
    type: 'tableRow',
    attrs: {
      trackChange: {
        type: 'rowInsert',
        id: 'new-row-ins-uuid',
        author: 'EditorUser',
        date: '2026-01-15T09:00:00Z',
      },
    },
    content: [makeSimpleCellNode('New A'), makeSimpleCellNode('New B')],
  },
})
const newDelRow = trHandler.decode({
  ...makeRowDecodeParams(newRowAllocator),
  node: {
    type: 'tableRow',
    attrs: {
      trackChange: {
        type: 'rowDelete',
        id: 'new-row-del-uuid',
        author: 'EditorUser',
        date: '2026-01-15T09:01:00Z',
      },
    },
    content: [makeSimpleCellNode('Del A'), makeSimpleCellNode('Del B')],
  },
})

const newRowIds = collectRevisionIds([newInsRow, newDelRow])
assert.equal(newRowIds.length, 10, 'Each new row (1 trPr + 2 pPr/rPr + 2 wrapped runs) emits 5 markers')
assert.equal(new Set(newRowIds).size, newRowIds.length, 'Derived cell markers must all have unique w:id values')
assert.equal(
  collectXmlElements(newDelRow, (el) => el.name === 'w:delText').length,
  2,
  'Newly created rowDelete still converts cell <w:t> into <w:delText>',
)

// 3. Fallback monotonic counter allocates unique w:id when wordIdAllocator is unavailable
const fallbackRow = trHandler.decode({
  ...makeRowDecodeParams(null),
  node: {
    type: 'tableRow',
    attrs: {
      trackChange: {
        type: 'rowInsert',
        id: '50',
        author: 'FallbackUser',
        date: '2026-01-15T09:02:00Z',
      },
    },
    content: [makeSimpleCellNode('Fallback A'), makeSimpleCellNode('Fallback B')],
  },
})
const fallbackIds = collectRevisionIds([fallbackRow])
assert.equal(fallbackIds.length, 5)
assert.equal(new Set(fallbackIds).size, fallbackIds.length, 'Fallback allocator must never duplicate w:id')

console.log('SuperDoc inserted-table border and row track-change regression checks passed')

}

{
// Table diagonal border (w:tl2br / w:tr2bl) extraction & DOCX XML round-trip checks
const toFlowBlocks = converter.qr
assert.equal(typeof toFlowBlocks, 'function', 'SuperConverter must export toFlowBlocks')

const diagonalTableDocumentXml =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
  + '<w:body>'
  + '<w:tbl>'
  + '<w:tblPr>'
  + '<w:tblW w:w="9000" w:type="dxa"/>'
  + '<w:tblBorders>'
  + '<w:top w:val="single" w:sz="4" w:space="0" w:color="000000"/>'
  + '<w:left w:val="single" w:sz="4" w:space="0" w:color="000000"/>'
  + '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="000000"/>'
  + '<w:right w:val="single" w:sz="4" w:space="0" w:color="000000"/>'
  + '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="000000"/>'
  + '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="000000"/>'
  + '</w:tblBorders>'
  + '</w:tblPr>'
  + '<w:tblGrid><w:gridCol w:w="4500"/><w:gridCol w:w="4500"/></w:tblGrid>'
  + '<w:tr>'
  + '<w:tc>'
  + '<w:tcPr>'
  + '<w:tcW w:w="4500" w:type="dxa"/>'
  + '<w:tcBorders>'
  + '<w:tl2br w:val="single" w:sz="8" w:space="0" w:color="FF0000"/>'
  + '</w:tcBorders>'
  + '</w:tcPr>'
  + '<w:p><w:r><w:t>项目\\月份</w:t></w:r></w:p>'
  + '</w:tc>'
  + '<w:tc>'
  + '<w:tcPr>'
  + '<w:tcW w:w="4500" w:type="dxa"/>'
  + '<w:tcBorders>'
  + '<w:tr2bl w:val="dashed" w:sz="12" w:space="0" w:color="0000FF"/>'
  + '</w:tcBorders>'
  + '</w:tcPr>'
  + '<w:p><w:r><w:t>一月</w:t></w:r></w:p>'
  + '</w:tc>'
  + '</w:tr>'
  + '<w:tr>'
  + '<w:tc>'
  + '<w:tcPr>'
  + '<w:tcW w:w="4500" w:type="dxa"/>'
  + '<w:tcBorders>'
  + '<w:tl2br w:val="double" w:sz="6" w:space="0" w:color="008000"/>'
  + '<w:tr2bl w:val="dotted" w:sz="8" w:space="0" w:color="800080"/>'
  + '</w:tcBorders>'
  + '</w:tcPr>'
  + '<w:p><w:r><w:t>双斜线</w:t></w:r></w:p>'
  + '</w:tc>'
  + '<w:tc>'
  + '<w:tcPr><w:tcW w:w="4500" w:type="dxa"/></w:tcPr>'
  + '<w:p><w:r><w:t>普通对照</w:t></w:r></w:p>'
  + '</w:tc>'
  + '</w:tr>'
  + '</w:tbl>'
  + '<w:sectPr>'
  + '<w:pgSz w:w="12240" w:h="15840"/>'
  + '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>'
  + '</w:sectPr>'
  + '</w:body>'
  + '</w:document>'

const diagRoundTrip = runConverterRoundTrip(diagonalTableDocumentXml)
const { blocks: flowBlocks } = toFlowBlocks(diagRoundTrip.schema)
const tableBlock = flowBlocks.find((block) => block.kind === 'table')
assert.ok(tableBlock, 'toFlowBlocks must emit a table block for diagonal border document')
assert.equal(tableBlock.rows.length, 2, 'diagonal border table must have 2 rows')

const cell1Borders = tableBlock.rows[0].cells[0]?.attrs?.borders
const cell2Borders = tableBlock.rows[0].cells[1]?.attrs?.borders
const cell3Borders = tableBlock.rows[1].cells[0]?.attrs?.borders
const cell4Borders = tableBlock.rows[1].cells[1]?.attrs?.borders

assert.equal(cell1Borders?.tl2br?.style, 'single')
assert.equal(cell1Borders?.tl2br?.color, '#FF0000')
assert.ok((cell1Borders?.tl2br?.width ?? 0) > 0)
assert.equal(cell1Borders?.tr2bl, undefined)
assert.equal(cell1Borders?.top, undefined, 'cell with only tl2br must not synthesize orthogonal borders')

assert.equal(cell2Borders?.tr2bl?.style, 'dashed')
assert.equal(cell2Borders?.tr2bl?.color, '#0000FF')
assert.ok((cell2Borders?.tr2bl?.width ?? 0) > 0)
assert.equal(cell2Borders?.tl2br, undefined)

assert.equal(cell3Borders?.tl2br?.style, 'double')
assert.equal(cell3Borders?.tl2br?.color, '#008000')
assert.ok((cell3Borders?.tl2br?.width ?? 0) > 0)
assert.equal(cell3Borders?.tr2bl?.style, 'dotted')
assert.equal(cell3Borders?.tr2bl?.color, '#800080')
assert.ok((cell3Borders?.tr2bl?.width ?? 0) > 0)

assert.equal(cell4Borders, undefined)

// Legacy cellNode.attrs.borders fallback path must also extract tl2br / tr2bl
const legacySchema = {
  type: 'doc',
  content: [
    {
      type: 'table',
      attrs: {},
      content: [
        {
          type: 'tableRow',
          attrs: {},
          content: [
            {
              type: 'tableCell',
              attrs: {
                borders: {
                  tl2br: { val: 'single', size: 2, color: 'AA1122' },
                  tr2bl: { val: 'dashed', size: 1, color: '223344' },
                },
              },
              content: [{ type: 'paragraph', attrs: {}, content: [{ type: 'text', text: 'Legacy' }] }],
            },
          ],
        },
      ],
    },
  ],
}
const { blocks: legacyBlocks } = toFlowBlocks(legacySchema)
const legacyCellBorders = legacyBlocks.find((b) => b.kind === 'table')?.rows?.[0]?.cells?.[0]?.attrs?.borders
assert.equal(legacyCellBorders?.tl2br?.style, 'single')
assert.equal(legacyCellBorders?.tl2br?.color, '#AA1122')
assert.equal(legacyCellBorders?.tr2bl?.style, 'dashed')
assert.equal(legacyCellBorders?.tr2bl?.color, '#223344')

// Round-trip XML must preserve original w:tl2br and w:tr2bl nodes
assert.match(
  diagRoundTrip.xml,
  /<w:tl2br\b[^>]*w:val="single"[^>]*w:color="FF0000"[^>]*\/>/,
  'round-trip XML must preserve cell 1 w:tl2br',
)
assert.match(
  diagRoundTrip.xml,
  /<w:tr2bl\b[^>]*w:val="dashed"[^>]*w:color="0000FF"[^>]*\/>/,
  'round-trip XML must preserve cell 2 w:tr2bl',
)
assert.match(
  diagRoundTrip.xml,
  /<w:tl2br\b[^>]*w:val="double"[^>]*w:color="008000"[^>]*\/>/,
  'round-trip XML must preserve cell 3 w:tl2br',
)
assert.match(
  diagRoundTrip.xml,
  /<w:tr2bl\b[^>]*w:val="dotted"[^>]*w:color="800080"[^>]*\/>/,
  'round-trip XML must preserve cell 3 w:tr2bl',
)

console.log('SuperDoc table diagonal border (tl2br/tr2bl) extraction and round-trip checks passed')
}

