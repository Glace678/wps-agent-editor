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

// 4. Advanced revisions: w:tblPrEx (tblW + tblBorders + tblCellMar + tblPrExChange),
// w:numPr/w:numberingChange, and strict removal of non-standard w:authorEmail on w:ins/w:del.
const advancedRevisionDocumentXml =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
  + '<w:body>'
  + '<w:p>'
  + '<w:pPr>'
  + '<w:numPr>'
  + '<w:ilvl w:val="0"/>'
  + '<w:numId w:val="1"/>'
  + '<w:numberingChange w:id="601" w:author="Reviewer C" w:date="2026-02-01T10:00:00Z" w:original="1."/>'
  + '</w:numPr>'
  + '</w:pPr>'
  + '<w:r><w:t>Clause body text</w:t></w:r>'
  + '<w:ins w:id="602" w:author="Reviewer C" w:authorEmail="reviewer@example.com" w:date="2026-02-01T10:01:00Z">'
  + '<w:r><w:t> inserted phrase</w:t></w:r>'
  + '</w:ins>'
  + '<w:del w:id="603" w:author="Reviewer C" w:authorEmail="" w:date="2026-02-01T10:02:00Z">'
  + '<w:r><w:delText> removed phrase</w:delText></w:r>'
  + '</w:del>'
  + '</w:p>'
  + '<w:tbl>'
  + '<w:tblPr><w:tblW w:w="9000" w:type="dxa"/></w:tblPr>'
  + '<w:tblGrid><w:gridCol w:w="4500"/><w:gridCol w:w="4500"/></w:tblGrid>'
  + '<w:tr>'
  + '<w:tblPrEx>'
  + '<w:tblW w:w="8800" w:type="dxa"/>'
  + '<w:tblBorders>'
  + '<w:top w:val="single" w:sz="6" w:space="0" w:color="333333"/>'
  + '</w:tblBorders>'
  + '<w:tblCellMar>'
  + '<w:top w:w="120" w:type="dxa"/>'
  + '<w:left w:w="180" w:type="dxa"/>'
  + '</w:tblCellMar>'
  + '<w:tblPrExChange w:id="604" w:author="Reviewer C" w:date="2026-02-01T10:03:00Z">'
  + '<w:tblPrEx><w:tblCellMar><w:top w:w="60" w:type="dxa"/></w:tblCellMar></w:tblPrEx>'
  + '</w:tblPrExChange>'
  + '</w:tblPrEx>'
  + '<w:trPr>'
  + '<w:trHeight w:val="400" w:hRule="atLeast"/>'
  + '<w:ins w:id="605" w:author="Reviewer C" w:authorEmail="row@example.com" w:date="2026-02-01T10:04:00Z"/>'
  + '</w:trPr>'
  + '<w:tc><w:tcPr><w:tcW w:w="4500" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>Ex Cell A</w:t></w:r></w:p></w:tc>'
  + '<w:tc><w:tcPr><w:tcW w:w="4500" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>Ex Cell B</w:t></w:r></w:p></w:tc>'
  + '</w:tr>'
  + '</w:tbl>'
  + '</w:body>'
  + '</w:document>'

function assertAdvancedRevisionsAndSchemaCompliance(xml, label) {
  // 1) w:tblPrEx preserves non-border children, borders, and tblPrExChange in ECMA-376 CT_TblPrEx order
  const tblPrExMatch = xml.match(/<w:tblPrEx>([\s\S]*?)<\/w:tblPrEx>/)
  assert.ok(tblPrExMatch, `${label}: w:tblPrEx must be preserved`)
  const tblPrExInner = tblPrExMatch[1]
  const tblWPos = tblPrExInner.indexOf('<w:tblW')
  const tblBordersPos = tblPrExInner.indexOf('<w:tblBorders')
  const tblCellMarPos = tblPrExInner.indexOf('<w:tblCellMar')
  const tblPrExChangePos = tblPrExInner.indexOf('<w:tblPrExChange')
  assert.ok(tblWPos !== -1, `${label}: w:tblPrEx/w:tblW must be preserved`)
  assert.ok(tblBordersPos !== -1, `${label}: w:tblPrEx/w:tblBorders must be preserved`)
  assert.ok(tblCellMarPos !== -1, `${label}: w:tblPrEx/w:tblCellMar must be preserved`)
  assert.ok(tblPrExChangePos !== -1, `${label}: w:tblPrEx/w:tblPrExChange must be preserved`)
  assert.ok(
    tblWPos < tblBordersPos && tblBordersPos < tblCellMarPos && tblCellMarPos < tblPrExChangePos,
    `${label}: w:tblPrEx child order must follow ECMA-376 CT_TblPrEx (tblW < tblBorders < tblCellMar < tblPrExChange)`,
  )
  assert.match(
    xml,
    /<w:tblPrExChange\b[^>]*w:id="604"[^>]*w:author="Reviewer C"[^>]*w:date="2026-02-01T10:03:00Z"[^>]*>[\s\S]*?<w:top\b[^>]*w:w="60"[^>]*\/>[\s\S]*?<\/w:tblPrExChange><\/w:tblPrEx>/,
    `${label}: w:tblPrExChange(id=604) must preserve metadata, nested xml, and stay last inside w:tblPrEx`,
  )

  // 2) w:numPr preserves w:numberingChange after w:ilvl and w:numId
  const numPrMatch = xml.match(/<w:numPr>([\s\S]*?)<\/w:numPr>/)
  assert.ok(numPrMatch, `${label}: w:numPr must be preserved`)
  const numPrInner = numPrMatch[1]
  const ilvlPos = numPrInner.indexOf('<w:ilvl')
  const numIdPos = numPrInner.indexOf('<w:numId')
  const numberingChangePos = numPrInner.indexOf('<w:numberingChange')
  assert.ok(
    ilvlPos !== -1 && numIdPos !== -1 && numberingChangePos !== -1 && ilvlPos < numIdPos && numIdPos < numberingChangePos,
    `${label}: w:numPr must preserve w:ilvl < w:numId < w:numberingChange`,
  )
  assert.match(
    numPrInner,
    /<w:numberingChange\b[^>]*w:id="601"[^>]*w:author="Reviewer C"[^>]*w:date="2026-02-01T10:00:00Z"[^>]*w:original="1\."[^>]*\/>/,
    `${label}: w:numberingChange(id=601) must preserve metadata and w:original`,
  )

  // 3) Strict ECMA-376 compliance: zero w:authorEmail on any w:ins or w:del
  const trackChangeTags = xml.match(/<w:(?:ins|del)\b[^>]*>/g) ?? []
  assert.ok(trackChangeTags.length >= 3, `${label}: expected run-level w:ins/w:del and row-level w:ins tags`)
  for (const tag of trackChangeTags) {
    assert.doesNotMatch(
      tag,
      /\bw:authorEmail=/,
      `${label}: exported ${tag} must not emit non-standard w:authorEmail attribute`,
    )
    assert.match(tag, /\bw:id="/, `${label}: exported ${tag} must keep w:id`)
    assert.match(tag, /\bw:author="Reviewer C"/, `${label}: exported ${tag} must keep w:author`)
  }

  // 4) Zero duplicate revision w:id values across all revision elements
  const revisionIdMatches = [...xml.matchAll(/<w:(?:ins|del|numberingChange|tblPrExChange)\b[^>]*\bw:id="([^"]+)"/g)]
  const revisionIds = revisionIdMatches.map((m) => m[1])
  assert.equal(new Set(revisionIds).size, revisionIds.length, `${label}: revision w:id values must be unique`)
}

const advPass1 = runConverterRoundTrip(advancedRevisionDocumentXml, { reserveWithAllocator: true })
assertAdvancedRevisionsAndSchemaCompliance(advPass1.xml, 'advanced pass 1')

const advSnapshot = advPass1.conv.wordIdAllocator.__snapshot()
const advReservedIds = new Set(advSnapshot['word/document.xml']?.reservedDecimal ?? [])
for (const expectedId of [601, 604]) {
  assert.ok(advReservedIds.has(expectedId), `wordIdAllocator must reserve passthrough revision id ${expectedId}`)
}

const advPass2 = runConverterRoundTrip(advPass1.xml, {
  reserveWithAllocator: true,
  mutateSchema(schema) {
    const edited = replaceTextInNode(schema, 'Clause body text', 'Clause body text (revised)')
    assert.equal(edited, true, 'expected to edit Clause body text in pass 2')
  },
})
assertAdvancedRevisionsAndSchemaCompliance(advPass2.xml, 'advanced pass 2 (after body edit)')
assert.ok(advPass2.xml.includes('Clause body text (revised)'), 'advanced pass 2 must persist edited body text')

console.log('SuperDoc inserted-table border and row track-change regression checks passed')

}
