// Single-source ESM -> CJS synchronizer and normalized parity gate for
// @fortune-sheet/core@1.0.4 (MIT).
//
// Usage:
//   node scripts/sync-fortune-core-cjs.mjs --check
//   node scripts/sync-fortune-core-cjs.mjs --write
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFortuneRollupCjsSync } from './lib/fortune-rollup-cjs-sync.mjs'

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_PATCH_REL = path.join('patches', '@fortune-sheet+core+1.0.4.patch')
const DEFAULT_ESM_REL = path.join('node_modules', '@fortune-sheet', 'core', 'dist', 'index.esm.js')
const DEFAULT_CJS_REL = path.join('node_modules', '@fortune-sheet', 'core', 'dist', 'index.js')

const PATCH_ESM_PATH = 'node_modules/@fortune-sheet/core/dist/index.esm.js'
const PATCH_CJS_PATH = 'node_modules/@fortune-sheet/core/dist/index.js'

const BODY_START_ANCHOR = 'function _arrayLikeToArray(r, a) {'

// Explicit Rollup ESM <-> CJS interop mapping for @fortune-sheet/core@1.0.4.
export const ROLLUP_INTEROP_MAP = Object.freeze([
  Object.freeze({ esm: '_', cjs: "___default['default']" }),
  Object.freeze({ esm: 'dayjs', cjs: "dayjs__default['default']" }),
  Object.freeze({ esm: 'numeral', cjs: "numeral__default['default']" }),
  Object.freeze({ esm: 'v4', cjs: 'uuid.v4' }),
  Object.freeze({ esm: 'Parser', cjs: 'formulaParser.Parser' }),
  Object.freeze({ esm: 'ERROR_REF', cjs: 'formulaParser.ERROR_REF' }),
])

const EXPECTED_ESM_IMPORTS = Object.freeze([
  "import _ from 'lodash';",
  "import numeral from 'numeral';",
  "import dayjs from 'dayjs';",
  "import { Parser, ERROR_REF } from '@fortune-sheet/formula-parser';",
  "import { v4 } from 'uuid';",
])

const REQUIRED_CJS_PREAMBLE_LINES = Object.freeze([
  "'use strict';",
  "Object.defineProperty(exports, '__esModule', { value: true });",
  "var _ = require('lodash');",
  "var numeral = require('numeral');",
  "var dayjs = require('dayjs');",
  "var formulaParser = require('@fortune-sheet/formula-parser');",
  "var uuid = require('uuid');",
  'var ___default = /*#__PURE__*/_interopDefaultLegacy(_);',
  'var numeral__default = /*#__PURE__*/_interopDefaultLegacy(numeral);',
  'var dayjs__default = /*#__PURE__*/_interopDefaultLegacy(dayjs);',
])

const syncEngine = createFortuneRollupCjsSync({
  packageName: '@fortune-sheet/core',
  scriptName: 'sync-fortune-core-cjs.mjs',
  defaultRoot: DEFAULT_ROOT,
  defaultPatchRel: DEFAULT_PATCH_REL,
  defaultEsmRel: DEFAULT_ESM_REL,
  defaultCjsRel: DEFAULT_CJS_REL,
  patchEsmPath: PATCH_ESM_PATH,
  patchCjsPath: PATCH_CJS_PATH,
  bodyStartAnchor: BODY_START_ANCHOR,
  rollupInteropMap: ROLLUP_INTEROP_MAP,
  expectedEsmImports: EXPECTED_ESM_IMPORTS,
  requiredCjsPreambleLines: REQUIRED_CJS_PREAMBLE_LINES,
})

export const normalizeCjsToEsm = syncEngine.normalizeCjsToEsm
export const transformEsmBodyToCjs = syncEngine.transformEsmBodyToCjs
export const parseEsmExports = syncEngine.parseEsmExports
export const parseCjsExports = syncEngine.parseCjsExports
export const parsePatchFileSections = syncEngine.parsePatchFileSections
export const verifyPatchParity = syncEngine.verifyPatchParity
export const verifyInstalledParity = syncEngine.verifyInstalledParity
export const generateCjsFromEsm = syncEngine.generateCjsFromEsm
export const runFortuneCoreParityCheck = syncEngine.runParityCheck
export const runFortuneCoreSyncWrite = syncEngine.runSyncWrite

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  syncEngine.runSyncCli(process.argv, DEFAULT_ROOT)
}
