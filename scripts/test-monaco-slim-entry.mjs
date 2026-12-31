import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripComments } from './lib/comment-utils.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const srcDir = path.join(root, 'src')
const slimEntryPath = path.join(srcDir, 'lightweight-office', 'utils', 'monaco-core.ts')
const contribEntryPath = path.join(srcDir, 'lightweight-office', 'utils', 'monaco-contrib.ts')
const lazyLanguagesPath = path.join(srcDir, 'lightweight-office', 'utils', 'monaco-languages.ts')
const setupPath = path.join(srcDir, 'lightweight-office', 'utils', 'code-monaco-setup.ts')
const codeLanguagesPath = path.join(srcDir, 'lib', 'code-languages.ts')
const monacoDefsDir = path.join(root, 'node_modules', 'monaco-editor', 'esm', 'vs', 'languages', 'definitions')

function collectSourceFiles(directory) {
  const results = []
  const entries = fs.readdirSync(directory, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(fullPath))
    } else if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) {
      results.push(fullPath)
    }
  }
  return results
}

// 1. No file under src/ may directly import the full 'monaco-editor' entrypoint.
const bareMonacoImportPattern = /(?:from\s+['"]monaco-editor['"]|import\(\s*['"]monaco-editor['"]\s*\))/
const srcFiles = collectSourceFiles(srcDir)
const directFullImports = []
for (const filePath of srcFiles) {
  const content = fs.readFileSync(filePath, 'utf8')
  if (bareMonacoImportPattern.test(content)) {
    directFullImports.push(path.relative(root, filePath).replaceAll('\\', '/'))
  }
}
assert.deepEqual(
  directFullImports,
  [],
  `Direct full 'monaco-editor' imports must be converged to monaco-core.ts: ${directFullImports.join(', ')}`,
)

// 2. Slim entry & contrib must exist and exclude monaco-lsp-client, diffEditor, and eager grammars.
const slimEntrySource = stripComments(fs.readFileSync(slimEntryPath, 'utf8'))
const contribEntrySource = stripComments(fs.readFileSync(contribEntryPath, 'utf8'))
for (const [label, source] of [['monaco-core.ts', slimEntrySource], ['monaco-contrib.ts', contribEntrySource]]) {
  assert.equal(
    source.includes('monaco-lsp-client'),
    false,
    `${label} must not import monaco-lsp-client`,
  )
  assert.equal(
    source.includes('diffEditor'),
    false,
    `${label} must not import diffEditor or diffEditorBreadcrumbs contributions`,
  )
  assert.equal(
    source.includes('monaco-editor/languages/definitions/'),
    false,
    `${label} must not eagerly import Monarch language definitions`,
  )
}

// 3. Lazy language loader must register the exact 47 basic language definitions mapped by code-languages.ts.
const codeLanguagesSource = fs.readFileSync(codeLanguagesPath, 'utf8')
const supportedLanguageIds = new Set(
  [...codeLanguagesSource.matchAll(/language:\s*'([^']+)'/g)].map((match) => match[1]),
)
assert.equal(
  supportedLanguageIds.size,
  49,
  'Expected 49 unique language IDs in src/lib/code-languages.ts',
)

const lazyLanguagesSource = stripComments(fs.readFileSync(lazyLanguagesPath, 'utf8'))
const registeredDefs = new Set(
  [...lazyLanguagesSource.matchAll(/monaco-editor\/languages\/definitions\/([^/]+)\//g)]
    .map((match) => match[1]),
)
assert.equal(
  registeredDefs.size,
  47,
  `monaco-languages.ts must lazily register exactly 47 basic language definitions (found ${registeredDefs.size})`,
)

// Verify every Monaco basic language definition directory is either needed (47) or excluded (34).
const allMonacoDefDirs = fs.readdirSync(monacoDefsDir)
  .filter((dir) => fs.existsSync(path.join(monacoDefsDir, dir, 'register.js')))
  .sort()
const aliasIdToDefDir = new Map([
  ['coffee', 'coffee'],
  ['protobuf', 'protobuf'],
  ['sol', 'solidity'],
])
const expectedDefDirs = new Set()
for (const defDir of allMonacoDefDirs) {
  const registerSource = fs.readFileSync(path.join(monacoDefsDir, defDir, 'register.js'), 'utf8')
  const declaredIds = [...registerSource.matchAll(/id:\s*["']([^"']+)["']/g)].map((match) => match[1])
  for (const id of declaredIds) {
    if (supportedLanguageIds.has(id)) {
      expectedDefDirs.add(defDir)
    }
  }
}
for (const [langId, defDir] of aliasIdToDefDir.entries()) {
  if (supportedLanguageIds.has(langId)) {
    expectedDefDirs.add(defDir)
  }
}

assert.deepEqual(
  [...registeredDefs].sort(),
  [...expectedDefDirs].sort(),
  'Lazily registered basic language definitions in monaco-languages.ts must exactly match src/lib/code-languages.ts',
)

const unusedDefDirs = allMonacoDefDirs.filter((dir) => !expectedDefDirs.has(dir))
assert.equal(unusedDefDirs.length, 34, 'Expected 34 unused Monaco basic languages to be excluded')
for (const unusedDir of unusedDefDirs) {
  assert.equal(
    registeredDefs.has(unusedDir),
    false,
    `Unused basic language "${unusedDir}" must not be registered in monaco-languages.ts`,
  )
}

// 4. Language feature services (CSS, HTML, JSON, TypeScript) must all be re-exported.
for (const feature of ['css', 'html', 'json', 'typescript']) {
  assert.ok(
    slimEntrySource.includes(`import * as ${feature} from 'monaco-editor/languages/features/${feature}/register'`)
    || slimEntrySource.includes(`export * as ${feature} from 'monaco-editor/languages/features/${feature}/register'`),
    `monaco-core.ts must re-export language feature "${feature}"`,
  )
}

// 5. code-monaco-setup.ts must not reset unused handlebarDefaults or razorDefaults.
const setupSource = fs.readFileSync(setupPath, 'utf8')
assert.equal(
  setupSource.includes('handlebarDefaults'),
  false,
  'code-monaco-setup.ts must not reset unused handlebarDefaults',
)
assert.equal(
  setupSource.includes('razorDefaults'),
  false,
  'code-monaco-setup.ts must not reset unused razorDefaults',
)

// 6. Pure monaco-workers-shim.ts must replace monaco-editor/esm/vs/internal/common/workers.js
//    without any side-effect contribution imports, and stay aligned with upstream signature.
const workersShimPath = path.join(srcDir, 'lightweight-office', 'utils', 'monaco-workers-shim.ts')
assert.equal(
  fs.existsSync(workersShimPath),
  true,
  'monaco-workers-shim.ts must exist to replace Monaco internal/common/workers.js',
)
const workersShimSource = stripComments(fs.readFileSync(workersShimPath, 'utf8'))
assert.match(
  workersShimSource,
  /import\s+\{\s*editor\s*\}\s+from\s+['"]monaco-editor\/editor\/editor\.api['"]/,
  'monaco-workers-shim.ts must import editor from monaco-editor/editor/editor.api',
)
assert.match(
  workersShimSource,
  /export\s+function\s+createWebWorker/,
  'monaco-workers-shim.ts must export createWebWorker',
)
assert.equal(
  /^\s*import\s+['"][^'"]+['"]/m.test(workersShimSource),
  false,
  'monaco-workers-shim.ts must not contain side-effect imports',
)
for (const forbidden of ['diffEditor', 'inlineCompletions', 'gpuActions', 'quickAccess']) {
  assert.equal(
    workersShimSource.includes(forbidden),
    false,
    `monaco-workers-shim.ts must not reference excluded contribution "${forbidden}"`,
  )
}

const viteConfigSource = fs.readFileSync(path.join(root, 'vite.config.ts'), 'utf8')
assert.equal(
  viteConfigSource.includes('monaco-editor/esm/vs/internal/common/workers.js')
  && viteConfigSource.includes('monaco-workers-shim.ts'),
  true,
  'vite.config.ts must alias monaco-editor/esm/vs/internal/common/workers.js to monaco-workers-shim.ts',
)

// Lock upstream monaco-editor workers.js contract so future upgrades cannot silently
// drift createWebWorker's export shape or worker handshake protocol.
const upstreamWorkersPath = path.join(
  root,
  'node_modules',
  'monaco-editor',
  'esm',
  'vs',
  'internal',
  'common',
  'workers.js',
)
const upstreamWorkersSource = fs.readFileSync(upstreamWorkersPath, 'utf8')
assert.match(
  upstreamWorkersSource,
  /export\s*\{\s*createWebWorker\s*\}\s*;/,
  'Upstream Monaco workers.js export shape changed; update monaco-workers-shim.ts',
)
for (const contractToken of [
  'function createWebWorker(opts)',
  'w.postMessage("ignore")',
  'w.postMessage(opts.createData)',
  'editor.createWebWorker({',
  'keepIdleModels: opts.keepIdleModels',
]) {
  assert.equal(
    upstreamWorkersSource.includes(contractToken),
    true,
    `Upstream Monaco workers.js contract changed (missing ${JSON.stringify(contractToken)}); review monaco-workers-shim.ts`,
  )
}

console.log('Monaco slim entry structural guards passed')
