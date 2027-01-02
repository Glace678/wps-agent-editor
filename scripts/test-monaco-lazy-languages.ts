import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { MonacoLanguageGrammarModule } from '../src/lightweight-office/utils/monaco-languages'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const mockMonacoModule = {
  languages: {
    register: () => {},
    setMonarchTokensProvider: () => ({ dispose() {} }),
    setLanguageConfiguration: () => ({ dispose() {} }),
  },
  typescript: {},
  json: {},
  css: {},
  html: {},
}

const moduleWithLoad = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown
}
const originalLoad = moduleWithLoad._load
moduleWithLoad._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request === 'monaco-editor/editor/editor.api') {
    return mockMonacoModule
  }
  if (
    request.startsWith('monaco-editor/features/')
    || request.startsWith('monaco-editor/editor/contrib/')
    || request.startsWith('monaco-editor/languages/features/')
  ) {
    return {}
  }
  return originalLoad.call(this, request, parent, isMain)
}

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      collectSourceFiles(full, out)
    } else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

async function main(): Promise<void> {
  // 1. Source guard: zero bare `'monaco-editor'` imports remain anywhere under src/.
  const srcFiles = collectSourceFiles(path.join(root, 'src'))
  const bareImports: string[] = []
  const bareImportRe = /(?:from\s+['"]monaco-editor['"]|import\s*\(\s*['"]monaco-editor['"]\s*\))/
  for (const file of srcFiles) {
    const content = fs.readFileSync(file, 'utf8')
    if (bareImportRe.test(content)) {
      bareImports.push(path.relative(root, file))
    }
  }
  assert.deepEqual(
    bareImports,
    [],
    `All src/ imports must go through monaco-core facade instead of full 'monaco-editor': ${bareImports.join(', ')}`,
  )

  // 2. Source guard: monaco-core.ts must not import monaco-lsp-client or diffEditor.
  const monacoCoreSrc = fs.readFileSync(
    path.join(root, 'src', 'lightweight-office', 'utils', 'monaco-core.ts'),
    'utf8',
  )
  assert.match(
    monacoCoreSrc,
    /monaco-editor\/editor\/editor\.api/,
    'monaco-core.ts must re-export from monaco-editor/editor/editor.api',
  )
  assert.doesNotMatch(
    monacoCoreSrc,
    /(?:from|import)\s+['"][^'"]*(?:monaco-lsp-client|diffEditor)[^'"]*['"]/,
    'monaco-core.ts must not import monaco-lsp-client or diffEditor contributions',
  )

  const mod = await import('../src/lightweight-office/utils/monaco-languages')

  // 3. Every language ID declared in src/lib/code-languages.ts must be supported.
  const codeLanguagesSrc = fs.readFileSync(
    path.join(root, 'src', 'lib', 'code-languages.ts'),
    'utf8',
  )
  const declaredLanguages = [
    ...new Set(
      [...codeLanguagesSrc.matchAll(/language:\s*'([^']+)'/g)].map((match) => match[1]),
    ),
  ].sort()
  assert.ok(declaredLanguages.length > 0, 'Expected code-languages.ts to declare languages')
  for (const lang of declaredLanguages) {
    assert.equal(
      mod.isSupportedMonacoLanguage(lang),
      true,
      `monaco-languages.ts must support language "${lang}" from code-languages.ts`,
    )
  }

  // 4. Idempotent registration & concurrent deduplication.
  let pythonLoads = 0
  let resolvePython: ((value: MonacoLanguageGrammarModule) => void) | null = null
  const registeredIds: string[] = []
  const tokenProviderIds: string[] = []
  const configIds: string[] = []
  const recordedErrors: Array<{ languageId: string; error: unknown }> = []

  let failOnce = true
  let rustLoads = 0

  const registry = mod.createMonacoLanguageRegistry({
    loaders: {
      python: () => {
        pythonLoads += 1
        return new Promise((resolve) => {
          resolvePython = resolve
        })
      },
      rust: async () => {
        rustLoads += 1
        if (failOnce) {
          failOnce = false
          throw new Error('simulated chunk load error')
        }
        return { conf: {}, language: { tokenizer: {} } }
      },
    },
    registrar: {
      register: ({ id }) => {
        registeredIds.push(id)
      },
      setMonarchTokensProvider: (id) => {
        tokenProviderIds.push(id)
      },
      setLanguageConfiguration: (id) => {
        configIds.push(id)
      },
    },
    onLoadError: (languageId, error) => {
      recordedErrors.push({ languageId, error })
    },
  })

  // Concurrent calls for the same language share one in-flight loader.
  const firstPython = registry.ensureLanguage('python')
  const secondPython = registry.ensureLanguage('python')
  assert.equal(pythonLoads, 1, 'Concurrent ensureLanguage calls must share a single loader call')
  assert.notEqual(resolvePython, null)
  resolvePython!({ conf: {}, language: { tokenizer: {} } })
  const [pyResult1, pyResult2] = await Promise.all([firstPython, secondPython])
  assert.equal(pyResult1, 'python')
  assert.equal(pyResult2, 'python')
  assert.equal(registry.isRegistered('python'), true)

  // Subsequent call is an idempotent cache hit.
  const pyResult3 = await registry.ensureLanguage('python')
  assert.equal(pyResult3, 'python')
  assert.equal(pythonLoads, 1, 'Already-registered language must not reload grammar')
  assert.deepEqual(registeredIds, ['python'])
  assert.deepEqual(tokenProviderIds, ['python'])
  assert.deepEqual(configIds, ['python'])

  // 5. Built-in languages (`plaintext`, `json`) resolve without calling loaders.
  assert.equal(await registry.ensureLanguage('plaintext'), 'plaintext')
  assert.equal(await registry.ensureLanguage('json'), 'json')
  assert.deepEqual(registeredIds, ['python'])

  // 6. Unknown / empty languages fall back cleanly to `plaintext`.
  assert.equal(await registry.ensureLanguage(''), 'plaintext')
  assert.equal(await registry.ensureLanguage('   '), 'plaintext')
  assert.equal(await registry.ensureLanguage('unknown-exotic-lang'), 'plaintext')
  assert.equal(registry.isSupported('unknown-exotic-lang'), false)
  assert.deepEqual(registeredIds, ['python'])

  // 7. Failed load reports error, falls back to `plaintext`, and allows retry to succeed.
  const rustFirst = await registry.ensureLanguage('rust')
  assert.equal(rustFirst, 'plaintext')
  assert.equal(recordedErrors.length, 1)
  assert.equal(recordedErrors[0].languageId, 'rust')
  assert.equal(registry.isRegistered('rust'), false)

  const rustRetry = await registry.ensureLanguage('rust')
  assert.equal(rustRetry, 'rust')
  assert.equal(rustLoads, 2)
  assert.equal(registry.isRegistered('rust'), true)

  // 8. getCodeLanguage / isCodeFile must ignore Object.prototype property names
  //    while preserving .env.*, normal extensions, and special filenames.
  const { getCodeLanguage, isCodeFile } = await import('../src/lib/code-languages')
  const prototypePaths = [
    'constructor',
    'CONSTRUCTOR',
    'src/file.constructor',
    '__proto__',
    'src/file.__proto__',
    'toString',
    'src/file.toString',
    'hasOwnProperty',
    'src/file.hasOwnProperty',
    'valueOf',
    '',
    '/',
    '\\',
    'foo.',
  ]
  for (const samplePath of prototypePaths) {
    assert.equal(
      getCodeLanguage(samplePath),
      null,
      `Expected getCodeLanguage(${JSON.stringify(samplePath)}) to return null`,
    )
    assert.equal(
      isCodeFile(samplePath),
      false,
      `Expected isCodeFile(${JSON.stringify(samplePath)}) to return false`,
    )
  }

  assert.deepEqual(getCodeLanguage('.env'), { language: 'ini', label: 'Environment' })
  assert.deepEqual(getCodeLanguage('.env.constructor'), { language: 'ini', label: 'Environment' })
  assert.equal(getCodeLanguage('Dockerfile')?.language, 'dockerfile')
  assert.equal(getCodeLanguage('Makefile')?.language, 'shell')
  assert.equal(getCodeLanguage('CMakeLists.txt')?.language, 'plaintext')
  assert.equal(getCodeLanguage('src/app.ts')?.language, 'typescript')
  assert.equal(getCodeLanguage('src/App.TSX')?.language, 'typescript')
  assert.equal(getCodeLanguage('tools/main.py')?.language, 'python')
  assert.equal(isCodeFile('Dockerfile'), true)
  assert.equal(isCodeFile('src/app.ts'), true)

  console.log('Monaco lazy language registration & fallback tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
