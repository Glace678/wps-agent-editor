import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  generateCjsFromEsm,
  normalizeCjsToEsm,
  runFortuneReactParityCheck,
  transformEsmBodyToCjs,
  verifyInstalledParity,
  verifyPatchParity,
} from './sync-fortune-react-cjs.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const patchPath = path.join(root, 'patches', '@fortune-sheet+react+1.0.4.patch')
const esmPath = path.join(root, 'node_modules', '@fortune-sheet', 'react', 'dist', 'index.esm.js')
const cjsPath = path.join(root, 'node_modules', '@fortune-sheet', 'react', 'dist', 'index.js')

const patchText = readFileSync(patchPath, 'utf8')
const esmText = readFileSync(esmPath, 'utf8')
const cjsText = readFileSync(cjsPath, 'utf8')

// 1. Positive case: committed patch and installed ESM/CJS bundles pass parity gate.
const baselineResult = runFortuneReactParityCheck(root)
assert.equal(baselineResult.ok, true, `Baseline parity check should pass: ${baselineResult.failures.join('; ')}`)
assert.equal(baselineResult.failures.length, 0)
assert.ok(baselineResult.businessHunks >= 31, `Expected at least 31 synced business hunks, got ${baselineResult.businessHunks}`)
assert.equal(baselineResult.exportHunks, 0)

// 2. Deterministic --write generation reproduces installed CJS byte-for-byte.
const generatedCjs = generateCjsFromEsm(esmText, cjsText)
assert.equal(generatedCjs, cjsText.replace(/\r\n/g, '\n'), 'Generated CJS must match installed CJS byte-for-byte')
assert.equal(verifyInstalledParity(esmText, generatedCjs).ok, true)

// 3. Negative case A: mutating one side of a business hunk triggers failure with hunk index.
const businessTarget = '+  var resolveFilterFrozenAxes = function resolveFilterFrozenAxes('
const firstIdx = patchText.indexOf(businessTarget)
const secondIdx = patchText.indexOf(businessTarget, firstIdx + 1)
assert.ok(firstIdx !== -1 && secondIdx !== -1, 'Expected business marker in both ESM and CJS patch sections')

const brokenBusinessPatch = `${patchText.slice(0, secondIdx)}+  var resolveFilterFrozenAxes = function resolveFilterFrozenAxesDrifted(${patchText.slice(secondIdx + businessTarget.length)}`
const brokenBusinessResult = verifyPatchParity(brokenBusinessPatch)
assert.equal(brokenBusinessResult.ok, false, 'Business hunk drift must fail parity verification')
assert.ok(
  brokenBusinessResult.failures.some((msg) => /hunk #\d+/.test(msg)),
  `Failure message should identify the drifted hunk index, got: ${brokenBusinessResult.failures.join('; ')}`,
)

// 4. Negative case B: missing export symbol in CJS triggers explicit failure naming the symbol.
const cjsExportTarget = 'exports.Workbook = Workbook;'
assert.ok(cjsText.includes(cjsExportTarget), 'Expected CJS export line for Workbook')

const mismatchedExportCjs = cjsText.replace(cjsExportTarget, 'exports.MissingWorkbook = Workbook;')
const mismatchedExportResult = verifyInstalledParity(esmText, mismatchedExportCjs)
assert.equal(mismatchedExportResult.ok, false, 'Missing Workbook export in CJS must fail parity verification')
assert.ok(
  mismatchedExportResult.failures.some((msg) => msg.includes('Workbook')),
  `Failure message should name missing Workbook export, got: ${mismatchedExportResult.failures.join('; ')}`,
)

const strippedExportCjs = cjsText.replace(cjsExportTarget, '')
const strippedExportResult = verifyInstalledParity(esmText, strippedExportCjs)
assert.equal(strippedExportResult.ok, false, 'Stripped CJS export block must fail parity verification')
assert.ok(
  strippedExportResult.failures.some((msg) => msg.includes('Anchor not found')),
  `Failure message should report missing export anchor, got: ${strippedExportResult.failures.join('; ')}`,
)

// 5. Negative case C: missing body anchor or altered ESM import header throws loudly.
assert.throws(
  () => generateCjsFromEsm(esmText, "'use strict';\nexports.Workbook = Workbook;\n"),
  /Anchor not found/,
  'Missing body anchor in CJS template must throw loudly',
)
assert.throws(
  () => generateCjsFromEsm(`import extra from 'extra';\n${esmText}`, cjsText),
  /ESM import header changed/,
  'Unexpected ESM import header must throw loudly',
)

// 6. Lexical transform handles strings, regexes, template literals, interop bindings, and local shadowing.
const sampleEsm = [
  'function demo(ctx, x) {',
  '  var r = /[A-Za-z0-9_]+/;',
  '  var s = "React produce _ regeneratorRuntime";',
  '  var t = `id=${_.trim(x)}-${api.getSheet(ctx)}`;',
  '  var state = useState(0);',
  '  var next = produce(state, function (draft) { enablePatches(); update(draft); updateCell(draft); });',
  '  selectAll(ctx);',
  '  function inner() {',
  '    var selectAll = useCallback(function () { return 1; }, []);',
  '    return React.createElement("span", { onClick: selectAll });',
  '  }',
  '  return regeneratorRuntime.wrap(inner);',
  '}',
].join('\n')
const sampleCjs = transformEsmBodyToCjs(sampleEsm)
assert.ok(sampleCjs.includes('var r = /[A-Za-z0-9_]+/;'), 'Regex character class must not be mutated')
assert.ok(sampleCjs.includes('var s = "React produce _ regeneratorRuntime";'), 'String literals must not be mutated')
assert.ok(
  sampleCjs.includes("`id=${___default['default'].trim(x)}-${core.api.getSheet(ctx)}`"),
  'Template interpolation must transform default and named interop identifiers',
)
assert.ok(sampleCjs.includes('React.useState(0)'), 'React named imports must be prefixed with React.')
assert.ok(sampleCjs.includes("produce__default['default'](state,"), 'Immer default import must use interop default')
assert.ok(sampleCjs.includes('produce.enablePatches()'), 'Immer named imports must be prefixed with produce.')
assert.ok(sampleCjs.includes('core.update(draft); core.updateCell(draft);'), 'Prefix-overlapping core imports must both transform')
assert.ok(sampleCjs.includes('core.selectAll(ctx);'), 'Unshadowed selectAll must transform to core.selectAll')
assert.ok(
  sampleCjs.includes("React__default['default'].createElement(\"span\", { onClick: selectAll })"),
  'Locally shadowed var selectAll must not be rewritten to core.selectAll',
)
assert.ok(sampleCjs.includes("regeneratorRuntime__default['default'].wrap(inner)"), 'regeneratorRuntime must use interop default')
assert.equal(normalizeCjsToEsm(sampleCjs), sampleEsm, 'Transform must be round-trip reversible')

console.log('PASS sync-fortune-react-cjs parity and sync tests')
