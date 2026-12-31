import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const superdocDistDir = path.join(root, 'node_modules', 'superdoc', 'dist')
const chunksDir = path.join(superdocDistDir, 'chunks')
const require = createRequire(import.meta.url)

// 1. Verify embedded JSZip is deduplicated in both ESM and CJS chunks.
const jszipEsmSource = readFileSync(path.join(chunksDir, 'jszip-C49i9kUs.es.js'), 'utf8')
assert.equal(
  jszipEsmSource.includes('import JSZip from "jszip";'),
  true,
  'jszip-C49i9kUs.es.js must import workspace jszip',
)
assert.equal(
  jszipEsmSource.includes("Corrupted zip: can't find end of central directory"),
  false,
  'jszip-C49i9kUs.es.js must not embed a duplicate copy of jszip.min.js',
)

const jszipCjsSource = readFileSync(path.join(chunksDir, 'jszip-4KbV_vHe.cjs'), 'utf8')
assert.equal(
  jszipCjsSource.includes('return require("jszip");'),
  true,
  'jszip-4KbV_vHe.cjs must delegate to workspace require("jszip")',
)
assert.equal(
  jszipCjsSource.includes("Corrupted zip: can't find end of central directory"),
  false,
  'jszip-4KbV_vHe.cjs must not embed a duplicate copy of jszip.min.js',
)

const workspaceJszip = require('jszip')
const cjsJszipChunk = require(path.join(chunksDir, 'jszip-4KbV_vHe.cjs'))
const delegatedJszip = cjsJszipChunk.require_jszip_min()
assert.equal(
  delegatedJszip,
  workspaceJszip,
  'SuperDoc CJS require_jszip_min() must return the exact workspace JSZip constructor',
)
const testZip = new delegatedJszip()
testZip.file('hello.txt', 'superdoc-deduped-jszip')
const generatedZipBytes = await testZip.generateAsync({ type: 'uint8array' })
assert.equal(generatedZipBytes.byteLength > 0, true, 'delegated JSZip must generate non-empty zip bytes')

// 2. Verify no static remark-gfm / unified / micromark imports remain in main SuperDoc ESM chunks.
const superdocEntrySource = readFileSync(path.join(superdocDistDir, 'superdoc.es.js'), 'utf8')
assert.equal(
  superdocEntrySource.includes('unified-BDuVPlMu.es.js'),
  false,
  'superdoc.es.js must not statically import unified-BDuVPlMu.es.js',
)

const superConverterEsm = readFileSync(path.join(chunksDir, 'SuperConverter-SsIUcBUk.es.js'), 'utf8')
for (const forbidden of [
  'from "./remark-gfm-BUJjZJLy.es.js"',
  'from "./unified-BDuVPlMu.es.js"',
  'from "./micromark-util-decode-string-BhDR0CIV.es.js"',
  'from "./handle-DtPpeyk_.es.js"',
  'from "./lib-DNO_8CRl.es.js"',
  'from "./lib-D0eMe2YO.es.js"',
]) {
  assert.equal(
    superConverterEsm.includes(forbidden),
    false,
    `SuperConverter-SsIUcBUk.es.js must not statically import ${forbidden}`,
  )
}
assert.equal(
  superConverterEsm.includes('import { getLoadedSuperdocMarkdownRuntime, loadSuperdocMarkdownRuntime } from "./superdoc-markdown-loader.es.js";'),
  true,
  'SuperConverter-SsIUcBUk.es.js must import the lazy Markdown loader',
)

const srcEsm = readFileSync(path.join(chunksDir, 'src-CcBJnYZd.es.js'), 'utf8')
for (const forbidden of [
  'from "./remark-gfm-BUJjZJLy.es.js"',
  'from "./remark-stringify-BZvKOjUX.es.js"',
  'from "./unified-BDuVPlMu.es.js"',
]) {
  assert.equal(
    srcEsm.includes(forbidden),
    false,
    `src-CcBJnYZd.es.js must not statically import ${forbidden}`,
  )
}

// 3. Verify loader idempotency, error propagation, and cache reset on failure.
const {
  createSuperdocMarkdownRuntimeLoader,
  getLoadedSuperdocMarkdownRuntime,
  loadSuperdocMarkdownRuntime,
} = await import(pathToFileURL(path.join(chunksDir, 'superdoc-markdown-loader.es.js')).href)

assert.equal(
  getLoadedSuperdocMarkdownRuntime(),
  null,
  'default Markdown runtime must be null before on-demand loading',
)

let resolveLoad = null
let invokeCount = 0
const fakeRuntime = {
  parseMarkdownToAst() { return { type: 'root', children: [] } },
}
const idempotent = createSuperdocMarkdownRuntimeLoader(() => {
  invokeCount += 1
  return new Promise((resolve) => {
    resolveLoad = () => resolve({ getSuperdocMarkdownRuntime: () => fakeRuntime })
  })
})
const p1 = idempotent.loadSuperdocMarkdownRuntime()
const p2 = idempotent.loadSuperdocMarkdownRuntime()
assert.equal(p1, p2, 'concurrent loader calls must share one in-flight promise')
await Promise.resolve()
assert.equal(invokeCount, 1, 'concurrent loader calls must invoke importer once')
resolveLoad()
const [r1, r2] = await Promise.all([p1, p2])
assert.equal(r1, fakeRuntime)
assert.equal(r2, fakeRuntime)
assert.equal(idempotent.getLoadedSuperdocMarkdownRuntime(), fakeRuntime)

let flakyCount = 0
const expectedFailure = new Error('Simulated markdown chunk failure')
const flaky = createSuperdocMarkdownRuntimeLoader(async () => {
  flakyCount += 1
  if (flakyCount === 1) {
    throw expectedFailure
  }
  return { getSuperdocMarkdownRuntime: () => fakeRuntime }
})
await assert.rejects(
  () => flaky.loadSuperdocMarkdownRuntime(),
  (error) => error === expectedFailure,
  'loader must propagate dynamic import errors without swallowing them',
)
assert.equal(flaky.getLoadedSuperdocMarkdownRuntime(), null)
const recovered = await flaky.loadSuperdocMarkdownRuntime()
assert.equal(recovered, fakeRuntime, 'loader must clear rejected promise so retry succeeds')
assert.equal(flakyCount, 2)

// 4. Verify real on-demand Markdown runtime loads and converts GFM / HTML accurately.
const [realA, realB] = await Promise.all([
  loadSuperdocMarkdownRuntime(),
  loadSuperdocMarkdownRuntime(),
])
assert.equal(realA, realB, 'real loadSuperdocMarkdownRuntime() must cache the runtime instance')
assert.equal(getLoadedSuperdocMarkdownRuntime(), realA)

const ast = realA.parseMarkdownToAst('# Heading\n\n| Col1 | Col2 |\n| --- | --- |\n| A | B |\n')
assert.deepEqual(
  ast.children.map((node) => node.type),
  ['heading', 'table'],
  'lazy Markdown runtime must parse GFM headings and tables',
)

const roundtripMd = realA.stringifyMdastToMarkdown(ast)
assert.equal(roundtripMd.includes('# Heading'), true)
assert.equal(roundtripMd.includes('| Col1 | Col2 |'), true)

const htmlToMd = realA.exportHtmlToMarkdown('<h2>Doc</h2><p>Hello <strong>SuperDoc</strong></p>')
assert.equal(htmlToMd.includes('## Doc'), true)
assert.equal(htmlToMd.includes('**SuperDoc**'), true)

console.log('superdoc jszip deduplication and lazy markdown runtime tests passed')
