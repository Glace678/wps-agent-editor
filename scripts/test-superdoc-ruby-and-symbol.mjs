import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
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

function extractSlice(source, startMarker, endMarker, label) {
  const start = source.indexOf(startMarker)
  assert.ok(start !== -1, `${label}: start marker not found (${startMarker})`)
  const end = source.indexOf(endMarker, start)
  assert.ok(end !== -1, `${label}: end marker not found (${endMarker})`)
  return source.slice(start, end)
}

function createMockDocument() {
  const makeNode = (tag) => ({
    tagName: tag.toUpperCase(),
    className: '',
    style: {},
    dataset: {},
    children: [],
    textContent: '',
    appendChild(child) {
      this.children.push(child)
      return child
    },
  })
  return {
    createElement: (tag) => makeNode(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
  }
}

// 1. Verify both ESM and CJS layout chunks: RubyInline, SymbolInline, getRubyRunSize, renderRubyRun (no innerHTML)
for (const chunkName of layoutChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')
  assert.match(source, /const RubyInline = Node\$1\.create\(\{/, `${chunkName}: RubyInline extension missing`)
  assert.match(source, /const SymbolInline = Node\$1\.create\(\{/, `${chunkName}: SymbolInline extension missing`)
  assert.match(source, /const isRubyRun = \(run\) => run\.kind === "ruby";/, `${chunkName}: isRubyRun helper missing`)

  const renderBlock = extractSlice(
    source,
    'const mapRubyAlignToCss = (rubyAlign) => {',
    '\nconst isMathRun = (run) => run.kind === "math";',
    `${chunkName}: renderRubyRun`,
  )
  assert.ok(!renderBlock.includes('innerHTML'), `${chunkName}: renderRubyRun must never use innerHTML`)

  const sizeBlock = extractSlice(
    source,
    'var getRubyRunSize = (run, measureText$1) => {',
    '\nconst getAtomicRunLayoutSize =',
    `${chunkName}: getRubyRunSize`,
  )

  const harness = new Function(
    'resolvePhysicalFamily',
    `${renderBlock}\n${sizeBlock}\nreturn { mapRubyAlignToCss, renderRubyRun, getRubyRunSize };`,
  )((family) => family)

  // Verify ruby-align CSS mapping
  assert.equal(harness.mapRubyAlignToCss('distributeSpace'), 'space-around')
  assert.equal(harness.mapRubyAlignToCss('center'), 'center')
  assert.equal(harness.mapRubyAlignToCss('distributeLetter'), 'space-between')
  assert.equal(harness.mapRubyAlignToCss('left'), 'start')
  assert.equal(harness.mapRubyAlignToCss('right'), 'end')

  // Verify getRubyRunSize: width = max(baseWidth, rtWidth), height = baseHeight + rtHeight
  const measureText = (text, _run, fontSize) => text.length * fontSize * 0.6
  const measured = harness.getRubyRunSize(
    { kind: 'ruby', baseText: '中', rtText: 'zhōng', baseFontSize: 14, rtFontSize: 7, fontFamily: 'SimSun' },
    measureText,
  )
  assert.equal(measured.width, Math.max(1 * 14 * 0.6, 5 * 7 * 0.6, 14 * 0.5))
  assert.equal(measured.height, Math.ceil(14 * 1.2) + Math.ceil(7 * 1.3))

  // Verify renderRubyRun DOM output and textContent safety
  const doc = createMockDocument()
  const el = harness.renderRubyRun(
    {
      kind: 'ruby',
      baseText: '中',
      rtText: '<script>zhōng</script>',
      rubyAlign: 'center',
      baseFontSize: 14,
      rtFontSize: 7,
      fontFamily: 'SimSun',
      color: '#112233',
      pmStart: 12,
      pmEnd: 13,
    },
    { doc, layoutEpoch: 3, resolvePhysical: (f) => f },
  )
  assert.equal(el.tagName, 'RUBY')
  assert.equal(el.className, 'sd-ruby')
  assert.equal(el.style.rubyAlign, 'center')
  assert.equal(el.style.fontSize, '14px')
  assert.equal(el.style.color, '#112233')
  assert.equal(el.dataset.pmStart, '12')
  assert.equal(el.dataset.pmEnd, '13')
  assert.equal(el.children.length, 2)
  assert.equal(el.children[0].textContent, '中')
  assert.equal(el.children[1].tagName, 'RT')
  assert.equal(el.children[1].textContent, '<script>zhōng</script>')
  assert.equal(el.children[1].style.fontSize, '7px')
}

// 2. Verify both ESM and CJS SuperConverter chunks: handlers, converters, and symbol font mapping
for (const chunkName of converterChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')
  assert.match(source, /const rubyNodeHandlerEntity = \{/, `${chunkName}: rubyNodeHandlerEntity missing`)
  assert.match(source, /const symbolNodeHandlerEntity = \{/, `${chunkName}: symbolNodeHandlerEntity missing`)
  assert.match(source, /rubyInline:\s*translatePassthroughNode/, `${chunkName}: rubyInline export mapping missing`)
  assert.match(source, /symbolInline:\s*translatePassthroughNode/, `${chunkName}: symbolInline export mapping missing`)
  assert.match(source, /rubyInline:\s*\{\s*inlineConverter:\s*rubyInlineNodeToRun\s*\}/, `${chunkName}: rubyInline registry missing`)
  assert.match(source, /symbolInline:\s*\{\s*inlineConverter:\s*symbolInlineNodeToRun\s*\}/, `${chunkName}: symbolInline registry missing`)

  const symbolTableBlock = extractSlice(
    source,
    'const SYMBOL_FONT_TABLES = {',
    '\nfunction rubyInlineNodeToRun(',
    `${chunkName}: mapSymbolFontChar`,
  )
  const { mapSymbolFontChar } = new Function(`${symbolTableBlock}\nreturn { mapSymbolFontChar };`)()

  assert.equal(mapSymbolFontChar('Wingdings', 'F0FE').text, '☑')
  assert.equal(mapSymbolFontChar('Wingdings', 'F0A8').text, '☐')
  assert.equal(mapSymbolFontChar('Wingdings', 'F0FC').text, '✓')
  assert.equal(mapSymbolFontChar('Wingdings', 'F0FB').text, '✗')
  assert.equal(mapSymbolFontChar('Wingdings 2', 'F052').text, '☑')
  assert.equal(mapSymbolFontChar('Wingdings 3', 'F070').text, '▲')
  assert.equal(mapSymbolFontChar('Webdings', 'F061').text, '✓')
  assert.equal(mapSymbolFontChar('Symbol', 'F061').text, 'α')
  assert.equal(mapSymbolFontChar('Symbol', 'F053').text, 'Σ')
  assert.equal(mapSymbolFontChar('Arial', '00A9').text, '©')
  assert.equal(mapSymbolFontChar('Arial', '00A9').mappedFromSymbolFont, false)
}

// 3. End-to-end SuperConverter DOCX import -> schema -> FlowBlock -> XML export round-trip
function buildDocxParts(bodyXml) {
  return [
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
}

const sampleBodyXml = [
  '<w:p><w:r><w:rPr><w:color w:val="334455"/></w:rPr>',
  '<w:ruby>',
  '<w:rubyPr><w:rubyAlign w:val="distributeSpace"/><w:hps w:val="10"/><w:hpsRaise w:val="18"/><w:hpsBaseText w:val="21"/></w:rubyPr>',
  '<w:rt><w:r><w:rPr><w:sz w:val="10"/></w:rPr><w:t>zhōng</w:t></w:r></w:rt>',
  '<w:rubyBase><w:r><w:rPr><w:sz w:val="21"/></w:rPr><w:t>中</w:t></w:r></w:rubyBase>',
  '</w:ruby>',
  '</w:r><w:r><w:t>国测试</w:t></w:r></w:p>',
  '<w:p><w:r><w:rPr><w:b/></w:rPr><w:sym w:font="Wingdings" w:char="F0FE"/></w:r><w:r><w:t xml:space="preserve">  同意条款 </w:t></w:r><w:r><w:sym w:font="Wingdings" w:char="F0A8"/></w:r><w:r><w:sym w:font="Symbol" w:char="F061"/></w:r></w:p>',
].join('')

const conv = new SuperConverter({ docx: buildDocxParts(sampleBodyXml) })
const schema = conv.getSchema()

function collectNodesByType(node, type, acc = []) {
  if (!node || typeof node !== 'object') return acc
  if (node.type === type) acc.push(node)
  if (Array.isArray(node.content)) {
    for (const child of node.content) collectNodesByType(child, type, acc)
  }
  return acc
}

const rubyNodes = collectNodesByType(schema, 'rubyInline')
assert.equal(rubyNodes.length, 1, 'DOCX import must produce 1 rubyInline node')
assert.equal(rubyNodes[0].attrs.baseText, '中')
assert.equal(rubyNodes[0].attrs.rtText, 'zhōng')
assert.equal(rubyNodes[0].attrs.rubyAlign, 'distributeSpace')
assert.equal(rubyNodes[0].attrs.hps, 10)
assert.equal(rubyNodes[0].attrs.hpsRaise, 18)
assert.equal(rubyNodes[0].attrs.hpsBaseText, 21)
assert.ok(rubyNodes[0].attrs.originalXml?.name === 'w:ruby', 'rubyInline must retain originalXml')
assert.ok(
  Array.isArray(rubyNodes[0].marks) && rubyNodes[0].marks.some((m) => m.type === 'textStyle'),
  'rubyInline must inherit outer w:rPr marks instead of clearing marks',
)

const symbolNodes = collectNodesByType(schema, 'symbolInline')
assert.equal(symbolNodes.length, 3, 'DOCX import must produce 3 symbolInline nodes')
assert.equal(symbolNodes[0].attrs.font, 'Wingdings')
assert.equal(symbolNodes[0].attrs.char, 'F0FE')
assert.ok(symbolNodes[0].attrs.originalXml?.name === 'w:sym', 'symbolInline must retain originalXml')
assert.ok(
  Array.isArray(symbolNodes[0].marks) && symbolNodes[0].marks.some((m) => m.type === 'bold'),
  'symbolInline must inherit outer w:rPr marks (bold)',
)

// Export round-trip check
const { result } = conv.exportToXmlJson({ data: schema })
const exportedXml = conv.schemaToXml(result)
assert.ok(exportedXml.includes('<w:ruby>'), 'exported XML must preserve <w:ruby>')
assert.ok(exportedXml.includes('<w:rubyAlign w:val="distributeSpace"'), 'exported XML must preserve w:rubyAlign')
assert.ok(exportedXml.includes('<w:rt>'), 'exported XML must preserve <w:rt>')
assert.ok(exportedXml.includes('<w:rubyBase>'), 'exported XML must preserve <w:rubyBase>')
assert.ok(exportedXml.includes('zhōng'), 'exported XML must preserve rt text')
assert.ok(exportedXml.includes('<w:sym w:font="Wingdings" w:char="F0FE"'), 'exported XML must preserve Wingdings F0FE w:sym')
assert.ok(exportedXml.includes('<w:sym w:font="Wingdings" w:char="F0A8"'), 'exported XML must preserve Wingdings F0A8 w:sym')
assert.ok(exportedXml.includes('<w:sym w:font="Symbol" w:char="F061"'), 'exported XML must preserve Symbol F061 w:sym')

// FlowBlock conversion check via ESM SuperConverter chunk export
const esmConverterMod = await import(pathToFileURL(path.join(chunksDir, 'SuperConverter-SsIUcBUk.es.js')).href)
const toFlowBlocks = esmConverterMod.toFlowBlocks || esmConverterMod.qr
assert.equal(typeof toFlowBlocks, 'function', 'SuperConverter chunk must export toFlowBlocks')
const flowResult = toFlowBlocks(schema)
const flowBlocks = Array.isArray(flowResult) ? flowResult : flowResult?.blocks ?? []
const paraBlocks = flowBlocks.filter((b) => b.kind === 'paragraph')
assert.ok(paraBlocks.length >= 2, 'toFlowBlocks must produce at least 2 paragraph blocks')

const rubyRun = paraBlocks[0].runs.find((r) => r.kind === 'ruby')
assert.ok(rubyRun, 'first paragraph must contain a kind="ruby" run')
assert.equal(rubyRun.baseText, '中')
assert.equal(rubyRun.rtText, 'zhōng')
assert.equal(rubyRun.rubyAlign, 'distributeSpace')
assert.equal(rubyRun.baseFontSize, 14)
assert.equal(rubyRun.rtFontSize, 6.67)
assert.ok(paraBlocks[0].runs.some((r) => r.text === '国测试'), 'following text run 国测试 must remain intact')

const p2Text = paraBlocks[1].runs.map((r) => r.text ?? '').join('')
assert.ok(p2Text.includes('☑'), `second paragraph must contain ☑, got: ${JSON.stringify(p2Text)}`)
assert.ok(p2Text.includes('同意条款'), `second paragraph must contain 同意条款, got: ${JSON.stringify(p2Text)}`)
assert.ok(p2Text.includes('☐'), `second paragraph must contain ☐, got: ${JSON.stringify(p2Text)}`)
assert.ok(p2Text.includes('α'), `second paragraph must contain α, got: ${JSON.stringify(p2Text)}`)
