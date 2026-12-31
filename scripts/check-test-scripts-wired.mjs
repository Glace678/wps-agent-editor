// Fails when a managed test/verify script under scripts/ (test-*, *.test.*,
// verify-*) is not reachable from .github/workflows/ci.yml (including
// transitively invoked npm scripts and runner scripts), so new regression
// scripts cannot silently rot behind an unwired package.json entry or
// subdirectory.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { STRUCTURAL_TESTS } from './run-structural-tests.mjs'
import { stripComments as stripJsComments } from './lib/comment-utils.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const scriptsDir = path.join(root, 'scripts')
const ciWorkflowPath = path.join(root, '.github', 'workflows', 'ci.yml')

// Explicit allowlist for scripts that are intentionally excluded from PR CI
// (.github/workflows/ci.yml). Each entry must map relative path under scripts/
// -> reason and is printed on every run so excluded scripts never go unnoticed.
const MANUAL_ONLY_ALLOWLIST = new Map([
  [
    'release/verify-release-smoke.mjs',
    'Invoked in .github/workflows/staging-smoke.yml against signed release artifacts and TAURI_UPDATER_PUBLIC_KEY (not PR CI)',
  ],
])

// 项16 + recursive multi-naming discovery: managed test/verify scripts may use
// test-*, *.test.*, or verify-* naming with .mjs, .ts, or .js extensions.
const MANAGED_SCRIPT_PATTERNS = [
  /^test-.*\.(mjs|ts|js)$/,
  /\.test\.(mjs|ts|js)$/,
  /^verify-.*\.(mjs|ts|js)$/,
]

function isManagedScriptFile(baseName) {
  return MANAGED_SCRIPT_PATTERNS.some((pattern) => pattern.test(baseName))
}

function collectManagedTestScripts(dirPath, relPrefix = '') {
  const results = []
  const entries = fs.readdirSync(dirPath, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.isDirectory()) {
      // Explicitly skip scripts/lib/ helper utilities.
      if (relPrefix === '' && entry.name === 'lib') {
        continue
      }
      const nextPrefix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      results.push(...collectManagedTestScripts(path.join(dirPath, entry.name), nextPrefix))
    } else if (entry.isFile() && isManagedScriptFile(entry.name)) {
      results.push(relPrefix ? `${relPrefix}/${entry.name}` : entry.name)
    }
  }
  return results.sort()
}

// B6: a bare mention of the filename (documentation text, a string literal, a
// commented-out reference) must NOT count as wiring evidence. Require an
// executable invocation verb within the text immediately preceding the
// relative script path: `node scripts/test-x.mjs`, `node --test scripts/x.test.mjs`,
// `tsx scripts/test-x.ts`, or spawn/exec calls passing the script as an argument.
const INVOCATION_GAP = String.raw`[^\n]{0,160}?`
const INVOCATION_VERBS = [
  'node',
  'npx',
  'tsx',
  'spawnSync',
  'spawn',
  'execFileSync',
  'execSync',
  'execFile',
  'exec',
].join('|')

const NPM_RUN_PATTERN = /\bnpm\s+run\s+([a-zA-Z0-9:_-]+)/g
const DRIVER_INVOCATION_PATTERN = new RegExp(
  `\\b(?:${INVOCATION_VERBS})\\b${INVOCATION_GAP}(?:\\.\\/)?scripts\\/([a-zA-Z0-9._/-]+\\.(?:mjs|cjs|js|ts))(?![\\w.-])`,
  'g',
)

function readCiWorkflowCommands() {
  if (!fs.existsSync(ciWorkflowPath)) {
    throw new Error(`Missing CI workflow file: ${ciWorkflowPath}`)
  }
  return fs.readFileSync(ciWorkflowPath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n')
}

function collectCiReachableWiring() {
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const packageScripts = packageJson.scripts ?? {}

  const pendingTexts = [readCiWorkflowCommands()]
  const reachableChunks = []
  const visitedScripts = new Set()
  const visitedDrivers = new Set()

  while (pendingTexts.length > 0) {
    const text = pendingTexts.shift()
    reachableChunks.push(text)

    for (const match of text.matchAll(NPM_RUN_PATTERN)) {
      const scriptName = match[1]
      if (visitedScripts.has(scriptName)) {
        continue
      }
      if (!Object.prototype.hasOwnProperty.call(packageScripts, scriptName)) {
        continue
      }
      visitedScripts.add(scriptName)
      pendingTexts.push(String(packageScripts[scriptName]))
    }

    for (const match of text.matchAll(DRIVER_INVOCATION_PATTERN)) {
      const relPath = match[1].replace(/\\/g, '/')
      const baseName = path.basename(relPath)
      // Exclude managed test/verify scripts themselves (项17) and this wiring
      // checker so a script cannot wire itself or other test files indirectly.
      if (isManagedScriptFile(baseName) || relPath === 'check-test-scripts-wired.mjs') {
        continue
      }
      if (visitedDrivers.has(relPath)) {
        continue
      }
      const fullPath = path.join(scriptsDir, ...relPath.split('/'))
      if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
        continue
      }
      visitedDrivers.add(relPath)
      pendingTexts.push(stripJsComments(fs.readFileSync(fullPath, 'utf8')))
    }
  }

  return {
    reachableText: reachableChunks.join('\n'),
    structuralRunnerReached: visitedDrivers.has('run-structural-tests.mjs'),
  }
}

const { reachableText, structuralRunnerReached } = collectCiReachableWiring()

function isInvoked(relPath) {
  const escaped = relPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(
    `\\b(?:${INVOCATION_VERBS})\\b${INVOCATION_GAP}(?:\\.\\/)?scripts\\/${escaped}(?![\\w.-])`,
  )
  return pattern.test(reachableText)
}

const structural = structuralRunnerReached ? new Set(STRUCTURAL_TESTS) : new Set()
const testFiles = collectManagedTestScripts(scriptsDir)

const unwired = testFiles.filter((relPath) => (
  !structural.has(relPath)
  && !MANUAL_ONLY_ALLOWLIST.has(relPath)
  && !isInvoked(relPath)
))

if (unwired.length > 0) {
  console.error('These test/verify scripts are not reachable from .github/workflows/ci.yml (or run-structural-tests.mjs):')
  for (const relPath of unwired) {
    console.error(`  scripts/${relPath}`)
  }
  console.error('Wire them into run-structural-tests.mjs or a CI-reachable runner, or add genuinely manual diagnostics to MANUAL_ONLY_ALLOWLIST with a reason.')
  process.exit(1)
}

console.log(`All ${testFiles.length} managed scripts/ test/verify files are reachable from CI (or explicitly allowlisted)`)
if (MANUAL_ONLY_ALLOWLIST.size > 0) {
  console.log(`MANUAL_ONLY_ALLOWLIST (${MANUAL_ONLY_ALLOWLIST.size}):`)
  for (const [relPath, reason] of MANUAL_ONLY_ALLOWLIST) {
    console.log(`  scripts/${relPath} — ${reason}`)
  }
} else {
  console.log('MANUAL_ONLY_ALLOWLIST (0): none')
}
