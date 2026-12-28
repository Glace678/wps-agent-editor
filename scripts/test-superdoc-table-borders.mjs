import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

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
