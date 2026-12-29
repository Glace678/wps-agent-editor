import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  generateCjsFromEsm,
  normalizeCjsToEsm,
  runFortuneCoreParityCheck,
  transformEsmBodyToCjs,
  verifyInstalledParity,
  verifyPatchParity,
} from './sync-fortune-core-cjs.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const patchPath = path.join(root, 'patches', '@fortune-sheet+core+1.0.4.patch')
const esmPath = path.join(root, 'node_modules', '@fortune-sheet', 'core', 'dist', 'index.esm.js')
const cjsPath = path.join(root, 'node_modules', '@fortune-sheet', 'core', 'dist', 'index.js')

const patchText = readFileSync(patchPath, 'utf8')
const esmText = readFileSync(esmPath, 'utf8')
const cjsText = readFileSync(cjsPath, 'utf8')

// 1. Positive case: committed patch and installed ESM/CJS bundles pass parity gate.
const baselineResult = runFortuneCoreParityCheck(root)
assert.equal(baselineResult.ok, true, `Baseline parity check should pass: ${baselineResult.failures.join('; ')}`)
assert.equal(baselineResult.failures.length, 0)
assert.ok(baselineResult.businessHunks >= 111, `Expected at least 111 synced business hunks, got ${baselineResult.businessHunks}`)
assert.equal(baselineResult.exportHunks, 1)

// 2. Negative case A: mutating one side of a business hunk triggers failure with hunk index.
const businessTarget = '+function isSortHeaderRow('
const firstIdx = patchText.indexOf(businessTarget)
const secondIdx = patchText.indexOf(businessTarget, firstIdx + 1)
assert.ok(firstIdx !== -1 && secondIdx !== -1, 'Expected business marker in both ESM and CJS patch sections')

const brokenBusinessPatch = `${patchText.slice(0, secondIdx)}+function isSortHeaderRowDrifted(${patchText.slice(secondIdx + businessTarget.length)}`
const brokenBusinessResult = verifyPatchParity(brokenBusinessPatch)
assert.equal(brokenBusinessResult.ok, false, 'Business hunk drift must fail parity verification')
assert.ok(
  brokenBusinessResult.failures.some((msg) => /hunk #\d+/.test(msg)),
  `Failure message should identify the drifted hunk index, got: ${brokenBusinessResult.failures.join('; ')}`,
)

// 3. Negative case B: missing an added export symbol on CJS triggers failure naming that symbol.
const exportLineTarget = '+exports.rewriteFormulaSheetNames = rewriteFormulaSheetNames;\n'
assert.ok(patchText.includes(exportLineTarget), 'Expected added CJS export line in patch')

const missingExportPatch = patchText.replace(exportLineTarget, '')
const missingExportResult = verifyPatchParity(missingExportPatch)
assert.equal(missingExportResult.ok, false, 'Missing CJS export symbol must fail parity verification')
assert.ok(
  missingExportResult.failures.some((msg) => msg.includes('rewriteFormulaSheetNames')),
  `Failure message should name missing export symbol, got: ${missingExportResult.failures.join('; ')}`,
)

// 4. Deterministic --write generation reproduces installed CJS byte-for-byte and rejects missing anchors.
const generatedCjs = generateCjsFromEsm(esmText, cjsText)
assert.equal(generatedCjs, cjsText.replace(/\r\n/g, '\n'), 'Generated CJS must match installed CJS byte-for-byte')
assert.equal(verifyInstalledParity(esmText, generatedCjs).ok, true)

// Verify lexical transform handles strings, regexes, template literals, and interop identifiers.
const sampleEsm = [
  'function demo(x) {',
  '  var r = /[A-Za-z0-9_]+/;',
  '  var s = "dayjs numeral _";',
  '  var t = `id=${v4()}-${_.trim(x)}`;',
  '  return dayjs(numeral(x).value()) || new Parser() || ERROR_REF;',
  '}',
].join('\n')
const sampleCjs = transformEsmBodyToCjs(sampleEsm)
assert.ok(sampleCjs.includes('var r = /[A-Za-z0-9_]+/;'), 'Regex character class must not be mutated')
assert.ok(sampleCjs.includes('var s = "dayjs numeral _";'), 'String literals must not be mutated')
assert.ok(sampleCjs.includes("`id=${uuid.v4()}-${___default['default'].trim(x)}`"), 'Template interpolation must be transformed')
assert.equal(normalizeCjsToEsm(sampleCjs), sampleEsm, 'Transform must be round-trip reversible')

assert.throws(
  () => generateCjsFromEsm(esmText, "'use strict';\nexports.a = a;\n"),
  /Anchor not found/,
  'Missing body anchor in CJS template must throw loudly',
)

console.log('PASS sync-fortune-core-cjs parity and sync tests')
