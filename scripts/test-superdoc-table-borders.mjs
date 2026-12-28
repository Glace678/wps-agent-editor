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
