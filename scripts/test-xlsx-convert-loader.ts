import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  locale as coreLocale,
  rewriteFormulaSheetNames as coreRewriteFormulaSheetNames,
  update as coreUpdate,
  type Context,
} from '@fortune-sheet/core'
import { createEmptyUnmodeledPartCounts } from '../src/lightweight-office/utils/xlsx-charts'
import {
  createXlsxConvertLoader,
  type XlsxConvertModule,
} from '../src/lightweight-office/utils/xlsx-convert-loader'
import {
  FORTUNE_EN_FONT_ARRAY,
  formatFortuneValue,
  rewriteFormulaSheetNames,
} from '../src/lightweight-office/utils/xlsx-fortune-helpers'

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

    // 6. Structural guard: zero runtime imports from @fortune-sheet/core in any xlsx-*.ts utility.
    const utilsDir = path.join(root, 'src/lightweight-office/utils')
    const xlsxFiles = fs
      .readdirSync(utilsDir)
      .filter((name) => name.startsWith('xlsx-') && name.endsWith('.ts'))
      .sort()
    assert.ok(xlsxFiles.length > 0, 'expected xlsx-*.ts files in src/lightweight-office/utils')
    for (const fileName of xlsxFiles) {
      const fileSource = fs.readFileSync(path.join(utilsDir, fileName), 'utf8')
      assert.deepEqual(
        runtimeImportsOf(fileSource, '@fortune-sheet/core'),
        [],
        `${fileName} must not have runtime imports from @fortune-sheet/core`,
      )
    }
  }

  // 7. Equivalence guard: FORTUNE_EN_FONT_ARRAY matches @fortune-sheet/core en locale fontarray.
  {
    const enLocale = coreLocale({ lang: 'en' } as unknown as Context) as unknown as {
      fontarray?: readonly string[]
    }
    assert.deepEqual(
      [...FORTUNE_EN_FONT_ARRAY],
      enLocale.fontarray,
      'FORTUNE_EN_FONT_ARRAY must match @fortune-sheet/core locale({ lang: "en" }).fontarray',
    )
  }

  // 8. Equivalence guard: formatFortuneValue matches @fortune-sheet/core update(fmt, v).
  {
    const formatCases: ReadonlyArray<readonly [string | number, unknown]> = [
      ['General', 0],
      ['General', 12345],
      ['General', -1234.5678],
      ['General', 0.0001234],
      ['General', 1234567890123],
      ['General', true],
      ['General', false],
      ['General', 'hello'],
      ['0', 42.6],
      ['0.00', 42.6],
      ['#,##0', 1234567.89],
      ['#,##0.00', -1234567.89],
      ['$#,##0.00', 1234.5],
      ['"¥"#,##0.00', 98765.43],
      ['#,##0.00;(#,##0.00);"-"', 1234.5],
      ['#,##0.00;(#,##0.00);"-"', -1234.5],
      ['#,##0.00;(#,##0.00);"-"', 0],
      ['0%', 0.256],
      ['0.00%', 0.12345],
      ['0.00E+00', 123456.78],
      ['##0.0E+0', 123456.78],
      ['# ?/?', 2.25],
      ['# ??/??', 3.14159],
      ['[>100]#,##0;[<=100]0.00', 150],
      ['[>100]#,##0;[<=100]0.00', 50],
      ['[Red](#,##0.00)', -99.5],
      ['yyyy-mm-dd', 46188],
      ['yyyy-mm-dd hh:mm:ss', 46188 + (14 * 3600 + 30 * 60 + 45) / 86_400],
      ['hh:mm:ss', 0],
      ['hh:mm:ss', 0.5],
      ['hh:mm:ss', 0.75],
      ['h:mm:ss AM/PM', 0.75],
      ['m/d/yy', 1],
      ['m/d/yy', 59],
      ['m/d/yy', 60],
      ['m/d/yy', 61],
      ['d-mmm-yy', 45000],
      ['[h]:mm:ss', 1.5],
      ['mm:ss.0', 0.001234],
      ['w', 22500],
      ['w0', 22500],
      ['w0.00', 22500.234],
      ['w0.00', -100530611.5],
      [14, 46188],
    ]
    for (const [fmt, val] of formatCases) {
      const actual = formatFortuneValue(fmt, val)
      const expected = coreUpdate(fmt as string, val)
      assert.equal(
        actual,
        expected,
        `formatFortuneValue(${JSON.stringify(fmt)}, ${JSON.stringify(val)}) must match @fortune-sheet/core update()`,
      )
    }
  }

  // 9. Equivalence guard: rewriteFormulaSheetNames matches @fortune-sheet/core rewriteFormulaSheetNames.
  {
    const renameMap = new Map<string, string>([
      ['Data', 'Q1 Sales'],
      ['My Data', 'CleanName'],
      ["O'Reilly", 'A1'],
      ['Sheet1', 'Start Sheet'],
      ['Sheet3', 'End Sheet'],
      ['表2', '汇总表'],
      ['Flag', 'TRUE'],
    ])
    const deleted = new Set<string>(['DeletedSheet', 'Old Sheet'])
    const formulaCases: ReadonlyArray<
      readonly [string, { requireLeadingEquals?: boolean; deletedSheetNames?: ReadonlySet<string> }?]
    > = [
      ['=Data!A1+Data!A2'],
      ['Data!A1+Data!A2'],
      ['Data!A1+Data!A2', { requireLeadingEquals: true }],
      ['=data!A1+SUM(Data!B1:B5)'],
      ["='My Data'!A1+'O''Reilly'!B2"],
      ['="Data!A1"&"Say ""Data!A1"""&Data!C3'],
      ['=Data2!A1+MyData!A1+IF(Data!=1,Data!A1,0)'],
      ['=SUM(Sheet1:Sheet3!A1:A10)'],
      ["=SUM('Sheet1:Sheet3'!A1:A10)"],
      ["=SUM('Sheet1':Sheet3!A1:A10)"],
      ["=SUM(Sheet1:'Sheet3'!A1:A10)"],
      ['=表2!A1+Flag!B1'],
      ["=DeletedSheet!A1:B2+'Old Sheet'!C3+Data!D4", { deletedSheetNames: deleted }],
    ]
    for (const [formula, opts] of formulaCases) {
      const actual = rewriteFormulaSheetNames(formula, renameMap, opts)
      const expected = coreRewriteFormulaSheetNames(formula, renameMap, opts)
      assert.equal(
        actual,
        expected,
        `rewriteFormulaSheetNames(${JSON.stringify(formula)}) must match @fortune-sheet/core`,
      )
    }
  }

  console.log('test-xlsx-convert-loader: OK')
}

run().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
