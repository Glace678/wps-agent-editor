import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  collectIgnoredEnvFiles,
  literalCredential,
  scanText,
} from './check-sensitive-data.mjs'

// Build synthetic credential lines dynamically so this test file itself never
// contains literal credential assignments when scanned by check-sensitive-data.
const makeAssignment = (name, sep, value) => `${name}${sep}${value}`

// 1. Regression cases: 6 previously missed prefixed/suffixed/camelCase variables.
const syntheticSamples = [
  ['OPENAI_API_KEY', '=', '"live_synthetic_key_9f8a2b7c"'],
  ['DB_PASSWORD', '=', '"Sup3rS3cret!Pass"'],
  ['OAUTH_CLIENT_SECRET', '=', '"oauth_sec_7d6e5f4a3b2c"'],
  ['GITHUB_ACCESS_TOKEN', '=', '"token_val_8899aabbccdd"'],
  ['myApiKey', ' = ', "'camel_secret_12345678'"],
  ['API_KEY_PROD', ': ', '`prod_secret_abcdef9876`'],
]

for (const [varName, sep, val] of syntheticSamples) {
  const sample = makeAssignment(varName, sep, val)
  const matches = [...sample.matchAll(literalCredential)]
  assert.equal(matches.length, 1, `literalCredential should match ${varName}`)
  const findings = scanText(sample, 'synthetic.ts')
  assert.ok(
    findings.some((finding) => finding.rule === 'literal-credential'),
    `scanText should report literal-credential for ${varName}`,
  )
}

// 2. False-positive protection cases: env references, type annotations, safe placeholders.
const safeSamples = [
  makeAssignment('const key', ' = ', 'process.env.OPENAI_API_KEY'),
  makeAssignment('OPENAI_API_KEY', ' = ', 'process.env.OPENAI_API_KEY'),
  makeAssignment('apiKey', ': ', 'string'),
  makeAssignment('DB_PASSWORD', '=', '"placeholder"'),
]

for (const sample of safeSamples) {
  const findings = scanText(sample, 'safe.ts')
  assert.deepEqual(
    findings,
    [],
    `scanText should not flag safe sample: ${sample}`,
  )
}

// 3. Recursive .env* discovery: nested .env.local detected, .env.example and node_modules skipped.
const tempRoot = mkdtempSync(path.join(tmpdir(), 'check-sensitive-data-test-'))
try {
  mkdirSync(path.join(tempRoot, 'packages', 'sub'), { recursive: true })
  mkdirSync(path.join(tempRoot, 'node_modules'), { recursive: true })
  mkdirSync(path.join(tempRoot, '.git'), { recursive: true })

  writeFileSync(path.join(tempRoot, 'packages', 'sub', '.env.local'), 'PORT=3000\n', 'utf8')
  writeFileSync(path.join(tempRoot, 'packages', 'sub', '.env.example'), 'PORT=3000\n', 'utf8')
  writeFileSync(path.join(tempRoot, '.env.example'), 'PORT=3000\n', 'utf8')
  writeFileSync(path.join(tempRoot, 'node_modules', '.env'), 'PORT=3000\n', 'utf8')
  writeFileSync(path.join(tempRoot, '.git', '.env'), 'PORT=3000\n', 'utf8')

  const seen = new Set()
  const found = collectIgnoredEnvFiles(tempRoot, seen)
  assert.deepEqual(found, ['packages/sub/.env.local'])
  assert.ok(seen.has('packages/sub/.env.local'))
  assert.ok(!seen.has('packages/sub/.env.example'))
  assert.ok(!seen.has('node_modules/.env'))

  // Calling again with the same seen set must not duplicate already-seen files.
  const secondPass = collectIgnoredEnvFiles(tempRoot, seen)
  assert.deepEqual(secondPass, [])
} finally {
  rmSync(tempRoot, { recursive: true, force: true })
}

console.log('PASS check-sensitive-data regression checks')
