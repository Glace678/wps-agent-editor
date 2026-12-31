import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  COMMITTED_ENGINE_PATCHES,
  checkJsFileSyntax,
  collectPatchedJsTargets,
  resolveJsModuleKind,
  verifyPatchedJsSyntax,
} from './check-engine-patches.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// 1. Positive case: all committed patches' JS targets in the repo parse cleanly.
const repoTargets = collectPatchedJsTargets(root, COMMITTED_ENGINE_PATCHES)
assert.ok(
  repoTargets.includes('node_modules/@fortune-sheet/formula-parser/es/error.js'),
  'Expected es/error.js in collected patched JS targets',
)
assert.ok(
  repoTargets.includes('node_modules/@fortune-sheet/formula-parser/lib/error.js'),
  'Expected lib/error.js in collected patched JS targets',
)
assert.equal(
  repoTargets.some((target) => target.endsWith('.d.ts') || target.endsWith('.d.cts')),
  false,
  'TypeScript declaration files must not be included as JS syntax targets',
)

const repoSyntaxFailures = verifyPatchedJsSyntax(root, COMMITTED_ENGINE_PATCHES)
assert.deepEqual(
  repoSyntaxFailures,
  [],
  `Expected all patched JS files in repo to parse cleanly, got: ${repoSyntaxFailures.join('; ')}`,
)

// 2. Module kind resolution explicitly distinguishes ESM and CJS targets.
assert.equal(
  resolveJsModuleKind(root, 'node_modules/@fortune-sheet/formula-parser/es/error.js'),
  'esm',
)
assert.equal(
  resolveJsModuleKind(root, 'node_modules/@fortune-sheet/formula-parser/lib/error.js'),
  'cjs',
)
assert.equal(
  resolveJsModuleKind(root, 'node_modules/@fortune-sheet/core/dist/index.esm.js'),
  'esm',
)
assert.equal(
  resolveJsModuleKind(root, 'node_modules/@fortune-sheet/core/dist/index.js'),
  'cjs',
)
assert.equal(
  resolveJsModuleKind(root, 'node_modules/superdoc/dist/chunks/src-VzGe-_l_.cjs'),
  'cjs',
)

// 3. Negative cases on isolated temp fixtures: truncated ESM, truncated CJS,
//    ESM syntax leaked into CJS, and missing target file.
const tempRoot = mkdtempSync(path.join(tmpdir(), 'check-engine-patches-test-'))
try {
  const pkgRoot = path.join(tempRoot, 'node_modules', 'demo-pkg')
  mkdirSync(path.join(pkgRoot, 'es'), { recursive: true })
  mkdirSync(path.join(pkgRoot, 'lib'), { recursive: true })
  mkdirSync(path.join(tempRoot, 'patches'), { recursive: true })

  // Valid ESM & CJS files
  writeFileSync(
    path.join(pkgRoot, 'es', 'ok.js'),
    'export function ok() {\n  return 1;\n}\n',
    'utf8',
  )
  writeFileSync(
    path.join(pkgRoot, 'lib', 'ok.js'),
    'exports.ok = function ok() {\n  return 1;\n};\n',
    'utf8',
  )

  // Truncated ESM (missing closing brace, matching formula-parser regression)
  writeFileSync(
    path.join(pkgRoot, 'es', 'truncated.js'),
    'export function firstError(values) {\n  return null;\n',
    'utf8',
  )

  // Truncated CJS (missing closing brace, matching formula-parser regression)
  writeFileSync(
    path.join(pkgRoot, 'lib', 'truncated.js'),
    'function firstError(values) {\n  return null;\n',
    'utf8',
  )

  // ESM syntax accidentally placed in a CJS file
  writeFileSync(
    path.join(pkgRoot, 'lib', 'esm-in-cjs.js'),
    'export const leaked = 42;\n',
    'utf8',
  )

  const patchRel = 'patches/demo-pkg+1.0.0.patch'
  writeFileSync(
    path.join(tempRoot, patchRel),
    [
      'diff --git a/node_modules/demo-pkg/es/ok.js b/node_modules/demo-pkg/es/ok.js',
      '--- a/node_modules/demo-pkg/es/ok.js',
      '+++ b/node_modules/demo-pkg/es/ok.js',
      'diff --git a/node_modules/demo-pkg/lib/ok.js b/node_modules/demo-pkg/lib/ok.js',
      '--- a/node_modules/demo-pkg/lib/ok.js',
      '+++ b/node_modules/demo-pkg/lib/ok.js',
      'diff --git a/node_modules/demo-pkg/es/truncated.js b/node_modules/demo-pkg/es/truncated.js',
      '--- a/node_modules/demo-pkg/es/truncated.js',
      '+++ b/node_modules/demo-pkg/es/truncated.js',
      'diff --git a/node_modules/demo-pkg/lib/truncated.js b/node_modules/demo-pkg/lib/truncated.js',
      '--- a/node_modules/demo-pkg/lib/truncated.js',
      '+++ b/node_modules/demo-pkg/lib/truncated.js',
      'diff --git a/node_modules/demo-pkg/lib/esm-in-cjs.js b/node_modules/demo-pkg/lib/esm-in-cjs.js',
      '--- a/node_modules/demo-pkg/lib/esm-in-cjs.js',
      '+++ b/node_modules/demo-pkg/lib/esm-in-cjs.js',
      'diff --git a/node_modules/demo-pkg/es/missing.js b/node_modules/demo-pkg/es/missing.js',
      '--- a/node_modules/demo-pkg/es/missing.js',
      '+++ b/node_modules/demo-pkg/es/missing.js',
      '',
    ].join('\n'),
    'utf8',
  )

  const okEsm = checkJsFileSyntax(tempRoot, 'node_modules/demo-pkg/es/ok.js')
  assert.equal(okEsm.ok, true)
  assert.equal(okEsm.kind, 'esm')

  const okCjs = checkJsFileSyntax(tempRoot, 'node_modules/demo-pkg/lib/ok.js')
  assert.equal(okCjs.ok, true)
  assert.equal(okCjs.kind, 'cjs')

  const failures = verifyPatchedJsSyntax(tempRoot, [patchRel])
  assert.equal(
    failures.length,
    4,
    `Expected 4 syntax/missing failures, got ${failures.length}: ${failures.join(' | ')}`,
  )
  assert.ok(
    failures.some((msg) => msg.includes('ESM') && msg.includes('es/truncated.js')),
    `Expected truncated ESM failure, got: ${failures.join(' | ')}`,
  )
  assert.ok(
    failures.some((msg) => msg.includes('CJS') && msg.includes('lib/truncated.js')),
    `Expected truncated CJS failure, got: ${failures.join(' | ')}`,
  )
  assert.ok(
    failures.some((msg) => msg.includes('CJS') && msg.includes('lib/esm-in-cjs.js')),
    `Expected ESM-in-CJS failure, got: ${failures.join(' | ')}`,
  )
  assert.ok(
    failures.some((msg) => msg.includes('missing patched JS file') && msg.includes('es/missing.js')),
    `Expected missing file failure, got: ${failures.join(' | ')}`,
  )
} finally {
  rmSync(tempRoot, { recursive: true, force: true })
}

console.log('PASS check-engine-patches JS syntax verification tests')
