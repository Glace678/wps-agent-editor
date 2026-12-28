import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createEmptyUnmodeledPartCounts } from '../src/lightweight-office/utils/xlsx-charts'
import {
  createXlsxConvertLoader,
  type XlsxConvertModule,
} from '../src/lightweight-office/utils/xlsx-convert-loader'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function createStubModule(): XlsxConvertModule {
  return {
    xlsxBufferToSheetsWithMetadata: async () => ({
      sheets: [],
      hasUnsupportedCharts: false,
      unsupportedChartCount: 0,
      hasUnmodeledParts: false,
      unmodeledPartCount: 0,
      counts: createEmptyUnmodeledPartCounts(),
      workbookMetadata: undefined,
    }),
    sheetsToXlsxBuffer: async () => new ArrayBuffer(0),
  }
}

async function run(): Promise<void> {
  // 1. Sequential calls reuse the cached module without re-invoking the importer.
  {
    const stub = createStubModule()
    let calls = 0
    const load = createXlsxConvertLoader(async () => {
      calls += 1
      return stub
    })

    const first = await load()
    const second = await load()
    assert.equal(first, stub)
    assert.equal(second, stub)
    assert.equal(calls, 1, 'sequential calls must reuse the cached module')
  }

  // 2. Concurrent calls share a single in-flight import promise.
  {
    const stub = createStubModule()
    let calls = 0
    let resolveImport: ((mod: XlsxConvertModule) => void) | null = null
    const load = createXlsxConvertLoader(() => {
      calls += 1
      return new Promise<XlsxConvertModule>((resolve) => {
        resolveImport = resolve
      })
    })

    const p1 = load()
    const p2 = load()
    assert.equal(calls, 1, 'concurrent calls must share a single in-flight import')
    assert.equal(p1, p2, 'concurrent calls must receive the exact same promise')
    if (resolveImport === null) {
      throw new Error('expected importer promise resolver to be captured')
    }
    const resolver: (mod: XlsxConvertModule) => void = resolveImport
    resolver(stub)
    const [m1, m2] = await Promise.all([p1, p2])
    assert.equal(m1, stub)
    assert.equal(m2, stub)
  }

  // 3. Rejections propagate unmodified and clear the cache so retries can succeed.
  {
    const stub = createStubModule()
    const boom = new Error('simulated chunk load failure')
    let calls = 0
    const load = createXlsxConvertLoader(async () => {
      calls += 1
      if (calls === 1) {
        throw boom
      }
      return stub
    })

    await assert.rejects(
      () => load(),
      (err: unknown) => {
        assert.equal(err, boom, 'rejection error must propagate unmodified')
        return true
      },
    )
    assert.equal(calls, 1)

    const recovered = await load()
    assert.equal(recovered, stub, 'subsequent call after rejection must retry and succeed')
    assert.equal(calls, 2)

    const cachedAfterRetry = await load()
    assert.equal(cachedAfterRetry, stub)
    assert.equal(calls, 2, 'recovered module must remain cached')
  }

  // 4. Synchronous throws from importer also reject cleanly and clear the cache.
  {
    const stub = createStubModule()
    const syncError = new Error('synchronous importer error')
    let calls = 0
    const load = createXlsxConvertLoader(() => {
      calls += 1
      if (calls === 1) {
        throw syncError
      }
      return Promise.resolve(stub)
    })

    await assert.rejects(
      () => load(),
      (err: unknown) => {
        assert.equal(err, syncError)
        return true
      },
    )
    const recovered = await load()
    assert.equal(recovered, stub)
    assert.equal(calls, 2)
  }

  // 5. Structural guard: ExcelEditor and use-excel-input-style must not statically import runtime xlsx-convert or excel-print.
  {
    const excelEditorSrc = fs.readFileSync(
      path.join(root, 'src/lightweight-office/editors/ExcelEditor.tsx'),
      'utf8',
    )
    const inputStyleSrc = fs.readFileSync(
      path.join(root, 'src/lightweight-office/editors/use-excel-input-style.tsx'),
      'utf8',
    )

    const runtimeImportsOf = (source: string, specifier: string): string[] => {
      const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const importPattern = new RegExp(
        `^import\\s+(?!type\\b)(?:[^'"]|\\n)*?from\\s+['"]${escaped}['"]`,
        'gm',
      )
      return [...source.matchAll(importPattern)].map((match) => match[0])
    }

    assert.deepEqual(
      runtimeImportsOf(excelEditorSrc, '../utils/xlsx-convert'),
      [],
      'ExcelEditor.tsx must only use type-only imports from ../utils/xlsx-convert',
    )
    assert.deepEqual(
      runtimeImportsOf(excelEditorSrc, '../excel-print'),
      [],
      'ExcelEditor.tsx must only use type-only imports from ../excel-print',
    )
    const importClientSrc = fs.readFileSync(
      path.join(root, 'src/lightweight-office/utils/xlsx-import-client.ts'),
      'utf8',
    )
    const exportClientSrc = fs.readFileSync(
      path.join(root, 'src/lightweight-office/utils/xlsx-export-worker-client.ts'),
      'utf8',
    )
    assert.deepEqual(
      runtimeImportsOf(importClientSrc, './xlsx-convert'),
      [],
      'xlsx-import-client.ts must only use type-only imports from ./xlsx-convert',
    )
    assert.deepEqual(
      runtimeImportsOf(exportClientSrc, './xlsx-convert'),
      [],
      'xlsx-export-worker-client.ts must only use type-only imports from ./xlsx-convert',
    )
    assert.match(
      importClientSrc,
      /loadXlsxConvert\(\)/,
      'xlsx-import-client.ts must load xlsx-convert via loadXlsxConvert() on main-thread fallback',
    )
    assert.match(
      exportClientSrc,
      /loadXlsxConvert\(\)/,
      'xlsx-export-worker-client.ts must load xlsx-convert via loadXlsxConvert() on main-thread fallback',
    )
    assert.match(
      excelEditorSrc,
      /import\(['"]\.\.\/excel-print['"]\)/,
      'ExcelEditor.tsx must dynamically import ../excel-print on demand',
    )
    assert.doesNotMatch(
      inputStyleSrc,
      /from\s+['"]\.\.\/utils\/xlsx-convert['"]/,
      'use-excel-input-style.tsx must not statically import ../utils/xlsx-convert',
    )
  }

  console.log('test-xlsx-convert-loader: OK')
}

run().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
