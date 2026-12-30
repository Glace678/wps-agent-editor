import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  COMMITTED_PATCHES,
  collectPatchedTargets,
  findUncoveredPatchedTargets,
  normalizeRelPath,
  parseDiffGitTargets,
  runEnginePatchVerification,
} from './check-engine-patches.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// 1. Real repository positive verification: all 67 patched files must be covered,
//    including the 5 previously missed round5 files.
const liveResult = runEnginePatchVerification(repoRoot)
assert.equal(liveResult.ok, true, `expected live engine patch gate to pass, got failures: ${liveResult.failures.join('; ')}`)
assert.deepEqual(liveResult.uncoveredTargets, [])
assert.equal(liveResult.patchedTargets.length, 67)

const expectedNewlyCoveredTargets = [
  'node_modules/@aiden0z/pptx-renderer/dist/types/model/Presentation.d.ts',
  'node_modules/@aiden0z/pptx-renderer/dist/types/model/Slide.d.ts',
  'node_modules/@fortune-sheet/react/dist/components/Workbook/index.d.ts',
  'node_modules/superdoc/dist/chunks/create-headless-toolbar-C2R4-qkZ.cjs',
  'node_modules/superdoc/dist/chunks/create-headless-toolbar-JMykgI82.es.js',
]
for (const target of expectedNewlyCoveredTargets) {
  assert.ok(
    liveResult.patchedTargets.includes(target),
    `expected patchedTargets to include ${target}`,
  )
  assert.ok(
    liveResult.checkedTargets.includes(target),
    `expected checkedTargets to include ${target}`,
  )
}

// 2. CLI smoke check on the real repository exits 0.
const cliOutput = execFileSync(
  process.execPath,
  [path.join(repoRoot, 'scripts', 'check-engine-patches.mjs')],
  { cwd: repoRoot, encoding: 'utf8' },
)
assert.ok(cliOutput.includes('diff target coverage (67/67)'))

// 3. Unit tests for pure helpers: modified files, new files (--- /dev/null),
//    Windows path normalization, and ignoring diff --git lines inside hunk bodies.
const syntheticPatch = [
  'diff --git a/node_modules/demo/dist/covered.js b/node_modules/demo/dist/covered.js',
  'index 1111111..2222222 100644',
  '--- a/node_modules/demo/dist/covered.js',
  '+++ b/node_modules/demo/dist/covered.js',
  '@@ -1,2 +1,3 @@',
  ' const ok = true;',
  '+// diff --git a/node_modules/demo/dist/comment-ignored.js b/node_modules/demo/dist/comment-ignored.js',
  '+diff --git a/node_modules/demo/dist/hunk-body-ignored.js b/node_modules/demo/dist/hunk-body-ignored.js',
  'diff --git a/node_modules/demo/dist/added.d.ts b/node_modules/demo/dist/added.d.ts',
  'new file mode 100644',
  'index 0000000..3333333',
  '--- /dev/null',
  '+++ b/node_modules/demo/dist/added.d.ts',
  '@@ -0,0 +1 @@',
  '+export interface Added {}',
  'diff --git a/node_modules/demo/dist/uncovered-leak.js b/node_modules/demo/dist/uncovered-leak.js',
  'index 4444444..5555555 100644',
  '--- a/node_modules/demo/dist/uncovered-leak.js',
  '+++ b/node_modules/demo/dist/uncovered-leak.js',
  '@@ -1 +1 @@',
  '-old()',
  '+new()',
].join('\r\n')

assert.deepEqual(parseDiffGitTargets(syntheticPatch), [
  'node_modules/demo/dist/added.d.ts',
  'node_modules/demo/dist/covered.js',
  'node_modules/demo/dist/uncovered-leak.js',
])
assert.equal(
  normalizeRelPath('.\\node_modules\\demo\\dist\\covered.js'),
  'node_modules/demo/dist/covered.js',
)

const unitTempRoot = mkdtempSync(path.join(tmpdir(), 'check-engine-patches-unit-'))
try {
  mkdirSync(path.join(unitTempRoot, 'patches'), { recursive: true })
  writeFileSync(path.join(unitTempRoot, 'patches', 'demo+1.0.0.patch'), syntheticPatch, 'utf8')
  const collected = collectPatchedTargets(unitTempRoot, ['patches/demo+1.0.0.patch'])
  assert.deepEqual(collected, [
    'node_modules/demo/dist/added.d.ts',
    'node_modules/demo/dist/covered.js',
    'node_modules/demo/dist/uncovered-leak.js',
  ])
  const uncovered = findUncoveredPatchedTargets(collected, [
    'node_modules\\demo\\dist\\covered.js',
    'node_modules/demo/dist/added.d.ts',
  ])
  assert.deepEqual(uncovered, ['node_modules/demo/dist/uncovered-leak.js'])
} finally {
  rmSync(unitTempRoot, { recursive: true, force: true })
}

// 4. End-to-end negative test: inject an unregistered diff --git section into a
//    temporary copy of committed patches and confirm the reverse-scan fails
//    with the exact uncovered node_modules target path.
const e2eTempRoot = mkdtempSync(path.join(tmpdir(), 'check-engine-patches-e2e-'))
try {
  mkdirSync(path.join(e2eTempRoot, 'patches'), { recursive: true })
  mkdirSync(path.join(e2eTempRoot, 'src'), { recursive: true })
  symlinkSync(
    path.join(repoRoot, 'node_modules'),
    path.join(e2eTempRoot, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  for (const patchFile of COMMITTED_PATCHES) {
    copyFileSync(path.join(repoRoot, patchFile), path.join(e2eTempRoot, patchFile))
  }
  const injectedTarget = 'node_modules/superdoc/dist/chunks/unverified-regression-target.es.js'
  const superdocCopyPath = path.join(e2eTempRoot, 'patches', 'superdoc+1.44.0.patch')
  const extraSection = [
    '',
    `diff --git a/${injectedTarget} b/${injectedTarget}`,
    'new file mode 100644',
    'index 0000000..1234567',
    '--- /dev/null',
    `+++ b/${injectedTarget}`,
    '@@ -0,0 +1 @@',
    '+export const leaked = true;',
    '',
  ].join('\n')
  writeFileSync(superdocCopyPath, extraSection, { flag: 'a', encoding: 'utf8' })

  const failedResult = runEnginePatchVerification(e2eTempRoot)
  assert.equal(failedResult.ok, false)
  assert.deepEqual(failedResult.uncoveredTargets, [injectedTarget])
  assert.ok(
    failedResult.failures.some((msg) => msg.includes(injectedTarget)),
    `expected failure message to mention ${injectedTarget}, got: ${failedResult.failures.join('; ')}`,
  )
} finally {
  rmSync(e2eTempRoot, { recursive: true, force: true })
}

console.log('PASS check-engine-patches coverage & reverse-scan checks')
