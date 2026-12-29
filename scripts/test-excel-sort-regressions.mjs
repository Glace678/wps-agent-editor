import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import * as coreEsm from '@fortune-sheet/core'

const require = createRequire(import.meta.url)
const coreCjs = require('@fortune-sheet/core')

function makeCtx(data, selection) {
  const ctx = coreEsm.defaultContext()
  ctx.currentSheetId = 'sheet-1'
  ctx.allowEdit = true
  ctx.luckysheetfile = [
    {
      id: 'sheet-1',
      name: 'Sheet1',
      status: 1,
      order: 0,
      data,
      calcChain: [],
      config: {},
    },
  ]
  ctx.luckysheet_select_save = selection ? [selection] : []
  return ctx
}

function runSuite(label, core) {
  const { orderbydata, sortSelection, sortDataRange } = core

  // 1. Booleans do not throw TypeError and follow FALSE < TRUE (asc) / TRUE < FALSE (desc)
  {
    const rows = [
      [{ v: true, m: 'TRUE' }, { v: 'r0' }],
      [{ v: false, m: 'FALSE' }, { v: 'r1' }],
      [{ v: true, m: 'TRUE' }, { v: 'r2' }],
      [{ v: false, m: 'FALSE' }, { v: 'r3' }],
    ]
    const asc = orderbydata(true, 0, rows)
    assert.deepEqual(
      asc.sortedData.map((r) => [r[0].v, r[1].v]),
      [
        [false, 'r1'],
        [false, 'r3'],
        [true, 'r0'],
        [true, 'r2'],
      ],
      `${label}: booleans asc order and stability`,
    )
    assert.deepEqual(asc.rowOffsets, [-1, -2, 2, 1], `${label}: booleans asc rowOffsets`)

    const desc = orderbydata(false, 0, rows)
    assert.deepEqual(
      desc.sortedData.map((r) => [r[0].v, r[1].v]),
      [
        [true, 'r0'],
        [true, 'r2'],
        [false, 'r1'],
        [false, 'r3'],
      ],
      `${label}: booleans desc order and stability`,
    )
    assert.deepEqual(desc.rowOffsets, [0, -1, 1, 0], `${label}: booleans desc rowOffsets`)
  }

  // 2. Mixed types follow Excel precedence: numbers < dates < text < booleans < errors < blanks
  //    Blanks always sort last in both ascending and descending order.
  {
    const rows = [
      [{ v: null }, { v: 'blank-null' }],
      [{ v: '#DIV/0!' }, { v: 'err-1' }],
      [{ v: true }, { v: 'bool-true' }],
      [{ v: 'banana' }, { v: 'text-b' }],
      [{ v: 10 }, { v: 'num-10' }],
      [{ v: '' }, { v: 'blank-empty' }],
      [{ v: false }, { v: 'bool-false' }],
      [{ v: '#N/A' }, { v: 'err-2' }],
      [{ v: 'apple' }, { v: 'text-a' }],
      [{ v: -2 }, { v: 'num-neg2' }],
      [{ v: '2024-01-10' }, { v: 'date-later' }],
      [{ v: '2023-12-31' }, { v: 'date-earlier' }],
      [{ v: '   ' }, { v: 'blank-space' }],
      [{ v: '5' }, { v: 'num-str5' }],
    ]

    const asc = orderbydata(true, 0, rows)
    assert.deepEqual(
      asc.sortedData.map((r) => r[1].v),
      [
        'num-neg2',
        'num-str5',
        'num-10',
        'date-earlier',
        'date-later',
        'text-a',
        'text-b',
        'bool-false',
        'bool-true',
        'err-1',
        'err-2',
        'blank-null',
        'blank-empty',
        'blank-space',
      ],
      `${label}: Excel precedence asc`,
    )

    const desc = orderbydata(false, 0, rows)
    assert.deepEqual(
      desc.sortedData.map((r) => r[1].v),
      [
        'err-1',
        'err-2',
        'bool-true',
        'bool-false',
        'text-b',
        'text-a',
        'date-later',
        'date-earlier',
        'num-10',
        'num-str5',
        'num-neg2',
        'blank-null',
        'blank-empty',
        'blank-space',
      ],
      `${label}: Excel precedence desc (blanks still last)`,
    )
  }

  // 3. Stable tie-breaking and O(N) rowOffsets on duplicate values
  {
    const rows = [
      [{ v: 10 }, { v: 'first-10' }],
      [{ v: 5 }, { v: 'first-5' }],
      [{ v: 10 }, { v: 'second-10' }],
      [{ v: 5 }, { v: 'second-5' }],
    ]
    const asc = orderbydata(true, 0, rows)
    assert.deepEqual(
      asc.sortedData.map((r) => r[1].v),
      ['first-5', 'second-5', 'first-10', 'second-10'],
      `${label}: tie-break asc`,
    )
    assert.deepEqual(asc.rowOffsets, [-1, -2, 2, 1], `${label}: tie-break rowOffsets`)

    const desc = orderbydata(false, 0, rows)
    assert.deepEqual(
      desc.sortedData.map((r) => r[1].v),
      ['first-10', 'second-10', 'first-5', 'second-5'],
      `${label}: tie-break desc`,
    )
  }

  // 4. Single-row & empty data no-op safely in orderbydata and sortSelection
  {
    const single = [[{ v: 42 }]]
    const res = orderbydata(true, 0, single)
    assert.deepEqual(res.sortedData, single)
    assert.deepEqual(res.rowOffsets, [0])

    const ctx = makeCtx([[{ v: 'OnlyRow' }, { v: 1 }]], {
      row: [0, 0],
      column: [0, 1],
    })
    sortSelection(ctx, true, 0)
    assert.equal(ctx.luckysheetfile[0].data[0][0].v, 'OnlyRow')
  }

  // 5. English header + numeric row 2 -> header preserved
  {
    const data = [
      [{ v: 'Name' }, { v: 'Score' }],
      [{ v: 'Charlie' }, { v: 30 }],
      [{ v: 'Alice' }, { v: 10 }],
      [{ v: 'Bob' }, { v: 20 }],
    ]
    const ctx = makeCtx(data, { row: [0, 3], column: [0, 1] })
    sortSelection(ctx, true, 0)
    assert.deepEqual(
      data.map((r) => [r[0].v, r[1].v]),
      [
        ['Name', 'Score'],
        ['Alice', 10],
        ['Bob', 20],
        ['Charlie', 30],
      ],
      `${label}: English header preserved with numeric row 2`,
    )
  }

  // 6. English header + boolean / date / formula row 2 -> header preserved
  {
    const boolData = [
      [{ v: 'Flag' }],
      [{ v: true }],
      [{ v: false }],
    ]
    const ctxBool = makeCtx(boolData, { row: [0, 2], column: [0, 0] })
    sortSelection(ctxBool, true, 0)
    assert.deepEqual(
      boolData.map((r) => r[0].v),
      ['Flag', false, true],
      `${label}: English header preserved with boolean row 2`,
    )

    const dateData = [
      [{ v: 'Date' }],
      [{ v: '2024-03-01' }],
      [{ v: '2024-01-01' }],
    ]
    const ctxDate = makeCtx(dateData, { row: [0, 2], column: [0, 0] })
    sortSelection(ctxDate, true, 0)
    assert.deepEqual(
      dateData.map((r) => r[0].v),
      ['Date', '2024-01-01', '2024-03-01'],
      `${label}: English header preserved with date row 2`,
    )
  }

  // 7. Chinese header + numeric row 2 -> header preserved
  {
    const data = [
      [{ v: '姓名' }, { v: '分数' }],
      [{ v: '张三' }, { v: 90 }],
      [{ v: '李四' }, { v: 70 }],
    ]
    const ctx = makeCtx(data, { row: [0, 2], column: [0, 1] })
    sortSelection(ctx, true, 1)
    assert.deepEqual(
      data.map((r) => [r[0].v, r[1].v]),
      [
        ['姓名', '分数'],
        ['李四', 70],
        ['张三', 90],
      ],
      `${label}: Chinese header preserved with numeric row 2`,
    )
  }

  // 8. Headerless Chinese and English text data -> first row IS sorted (not skipped)
  {
    const zhData = [
      [{ v: '赵' }],
      [{ v: '白' }],
      [{ v: '安' }],
    ]
    const ctxZh = makeCtx(zhData, { row: [0, 2], column: [0, 0] })
    sortSelection(ctxZh, true, 0)
    assert.deepEqual(
      zhData.map((r) => r[0].v),
      ['安', '白', '赵'],
      `${label}: headerless Chinese text sorted including row 0`,
    )

    const enData = [
      [{ v: 'Charlie' }],
      [{ v: 'Alice' }],
      [{ v: 'Bob' }],
    ]
    const ctxEn = makeCtx(enData, { row: [0, 2], column: [0, 0] })
    sortSelection(ctxEn, true, 0)
    assert.deepEqual(
      enData.map((r) => r[0].v),
      ['Alice', 'Bob', 'Charlie'],
      `${label}: headerless English text sorted including row 0`,
    )
  }

  // 9. Distinct bold/fill header styling on all-text table -> header preserved;
  //    uniform bold across all rows -> not falsely treated as header.
  {
    const boldHeaderData = [
      [{ v: 'Name', bl: 1 }, { v: 'City', bl: 1 }],
      [{ v: 'Charlie' }, { v: 'NYC' }],
      [{ v: 'Alice' }, { v: 'LA' }],
    ]
    const ctxBold = makeCtx(boldHeaderData, { row: [0, 2], column: [0, 1] })
    sortSelection(ctxBold, true, 0)
    assert.deepEqual(
      boldHeaderData.map((r) => r[0].v),
      ['Name', 'Alice', 'Charlie'],
      `${label}: bold header preserved`,
    )

    const fillHeaderData = [
      [{ v: 'Name', bg: '#e5e7eb' }, { v: 'City', bg: '#e5e7eb' }],
      [{ v: 'Charlie' }, { v: 'NYC' }],
      [{ v: 'Alice' }, { v: 'LA' }],
    ]
    const ctxFill = makeCtx(fillHeaderData, { row: [0, 2], column: [0, 1] })
    sortSelection(ctxFill, true, 0)
    assert.deepEqual(
      fillHeaderData.map((r) => r[0].v),
      ['Name', 'Alice', 'Charlie'],
      `${label}: fill header preserved`,
    )

    const allBoldData = [
      [{ v: 'Charlie', bl: 1 }],
      [{ v: 'Alice', bl: 1 }],
      [{ v: 'Bob', bl: 1 }],
    ]
    const ctxAllBold = makeCtx(allBoldData, { row: [0, 2], column: [0, 0] })
    sortSelection(ctxAllBold, true, 0)
    assert.deepEqual(
      allBoldData.map((r) => r[0].v),
      ['Alice', 'Bob', 'Charlie'],
      `${label}: uniform bold rows not falsely treated as header`,
    )
  }

  // 10. Deferred formula recalculation in sortDataRange:
  //     Formula in col A references col B (to its right), so evaluating before
  //     writing sorted rows into sheetData would read the unsorted B1 value.
  {
    const data = [
      [{ v: 30, m: '30', f: '=B1*10' }, { v: 3, m: '3' }],
      [{ v: 10, m: '10', f: '=B2*10' }, { v: 1, m: '1' }],
      [{ v: 20, m: '20', f: '=B3*10' }, { v: 2, m: '2' }],
    ]
    const ctx = makeCtx(data, { row: [0, 2], column: [0, 1] })
    sortDataRange(ctx, data, [data[0], data[1], data[2]], 1, true, 0, 2, 0, 1)
    assert.deepEqual(
      data.map((r) => [r[0].f, r[0].v, r[1].v]),
      [
        ['=B1*10', 10, 1],
        ['=B2*10', 20, 2],
        ['=B3*10', 30, 3],
      ],
      `${label}: formulas referencing right-hand column recalculate against sorted sheetData`,
    )
  }

  // 11. Formula referencing another row in the sorted range & external dependent formula
  {
    const data = [
      [{ v: 30, m: '30' }, { v: 40, m: '40', f: '=A1+10' }, { v: 30, m: '30', f: '=A1' }],
      [{ v: 10, m: '10' }, { v: 20, m: '20', f: '=A2+10' }, null],
    ]
    const ctx = makeCtx(data, { row: [0, 1], column: [0, 1] })
    ctx.luckysheetfile[0].calcChain = [
      { r: 0, c: 1, id: 'sheet-1' },
      { r: 1, c: 1, id: 'sheet-1' },
      { r: 0, c: 2, id: 'sheet-1' },
    ]
    core.setFormulaCellInfoMap(ctx, ctx.luckysheetfile[0].calcChain, data)
    sortDataRange(ctx, data, [[data[0][0], data[0][1]], [data[1][0], data[1][1]]], 0, true, 0, 1, 0, 1)
    assert.deepEqual(
      [
        [data[0][0].v, data[0][1].f, data[0][1].v],
        [data[1][0].v, data[1][1].f, data[1][1].v],
      ],
      [
        [10, '=A1+10', 20],
        [30, '=A2+10', 40],
      ],
      `${label}: sorted range formulas updated`,
    )
    assert.equal(data[0][2].v, 10, `${label}: external dependent formula updated after sort`)
  }

  // 12. Cached Intl.Collator("zh") sort order matches localeCompare("zh") for Chinese & mixed strings
  {
    const samples = [
      '重庆', '北京', '上海', '广州', '深圳', '杭州', '成都', '武汉',
      '西安', '南京', '张三', '李四', '王五', '赵六', '安庆', '白城',
      'alpha', 'Beta', '北京', '上海1', '上海2', '财务部', '研发部', '运营部',
    ]
    const rows = samples.map((s, idx) => [{ v: s, m: s }, { v: idx }])

    const expectedAsc = samples
      .map((s, idx) => ({ s, idx }))
      .sort((a, b) => a.s.localeCompare(b.s, 'zh') || a.idx - b.idx)
    const asc = orderbydata(true, 0, rows)
    assert.deepEqual(
      asc.sortedData.map((r) => [r[0].v, r[1].v]),
      expectedAsc.map((x) => [x.s, x.idx]),
      `${label}: Chinese asc sort matches localeCompare("zh") with stability`,
    )

    const expectedDesc = samples
      .map((s, idx) => ({ s, idx }))
      .sort((a, b) => -a.s.localeCompare(b.s, 'zh') || a.idx - b.idx)
    const desc = orderbydata(false, 0, rows)
    assert.deepEqual(
      desc.sortedData.map((r) => [r[0].v, r[1].v]),
      expectedDesc.map((x) => [x.s, x.idx]),
      `${label}: Chinese desc sort matches localeCompare("zh") with stability`,
    )
  }

  // 13. Explicit hasHeader parameter overrides auto-detection in sortSelection
  {
    const allTextForceHeader = [
      [{ v: 'Charlie' }],
      [{ v: 'Bob' }],
      [{ v: 'Alice' }],
    ]
    const ctxForceHeader = makeCtx(allTextForceHeader, { row: [0, 2], column: [0, 0] })
    sortSelection(ctxForceHeader, true, 0, true)
    assert.deepEqual(
      allTextForceHeader.map((r) => r[0].v),
      ['Charlie', 'Alice', 'Bob'],
      `${label}: hasHeader=true preserves row 0 even on headerless all-text data`,
    )

    const headerLikeForceNoHeader = [
      [{ v: 'Score' }, { v: 'Label' }],
      [{ v: 30 }, { v: 'thirty' }],
      [{ v: 10 }, { v: 'ten' }],
    ]
    const ctxForceNoHeader = makeCtx(headerLikeForceNoHeader, { row: [0, 2], column: [0, 1] })
    sortSelection(ctxForceNoHeader, true, 0, false)
    assert.deepEqual(
      headerLikeForceNoHeader.map((r) => [r[0].v, r[1].v]),
      [
        [10, 'ten'],
        [30, 'thirty'],
        ['Score', 'Label'],
      ],
      `${label}: hasHeader=false includes row 0 in sort even when row 0 looks like a header`,
    )

    const autoDetectData = [
      [{ v: 'Score' }, { v: 'Label' }],
      [{ v: 30 }, { v: 'thirty' }],
      [{ v: 10 }, { v: 'ten' }],
    ]
    const ctxAuto = makeCtx(autoDetectData, { row: [0, 2], column: [0, 1] })
    sortSelection(ctxAuto, true, 0, undefined)
    assert.deepEqual(
      autoDetectData.map((r) => [r[0].v, r[1].v]),
      [
        ['Score', 'Label'],
        [10, 'ten'],
        [30, 'thirty'],
      ],
      `${label}: hasHeader=undefined retains isSortHeaderRow auto-detection`,
    )
  }

  // 14. Mixed sort with formulas, defined names, error propagation, circular references,
  //     and 3D sheet references: each formula evaluates once and matches full recalc 100%.
  {
    const buildMixedWorkbook = () => {
      const sheet1Data = [
        [
          { v: 30, m: '30', ct: { fa: 'General', t: 'n' } },
          { f: '=A1*RATE', v: 0, m: '0', ct: { fa: 'General', t: 'n' } },
          { f: '=SUM(S2:S3!A1)', v: 0, m: '0', ct: { fa: 'General', t: 'n' } },
        ],
        [
          { v: 10, m: '10', ct: { fa: 'General', t: 'n' } },
          { f: '=A2/0', v: 0, m: '0', ct: { fa: 'General', t: 'n' } },
          { f: '=B2+1', v: 0, m: '0', ct: { fa: 'General', t: 'n' } },
        ],
        [
          { v: 20, m: '20', ct: { fa: 'General', t: 'n' } },
          { f: '=C3+1', v: 0, m: '0', ct: { fa: 'General', t: 'n' } },
          { f: '=B3+1', v: 0, m: '0', ct: { fa: 'General', t: 'n' } },
        ],
        [
          { v: 40, m: '40', ct: { fa: 'General', t: 'n' } },
          { v: 400, m: '400', ct: { fa: 'General', t: 'n' } },
          { v: 4000, m: '4000', ct: { fa: 'General', t: 'n' } },
        ],
      ]
      const calcChain = [
        { r: 0, c: 1, id: 'sheet-1' },
        { r: 0, c: 2, id: 'sheet-1' },
        { r: 1, c: 1, id: 'sheet-1' },
        { r: 1, c: 2, id: 'sheet-1' },
        { r: 2, c: 1, id: 'sheet-1' },
        { r: 2, c: 2, id: 'sheet-1' },
      ]
      const ctx = makeCtx(sheet1Data, { row: [0, 3], column: [0, 2] })
      ctx.luckysheetfile[0].calcChain = calcChain
      ctx.workbookMetadata = {
        definedNames: [{ name: 'RATE', formula: '10' }],
      }
      ctx.luckysheetfile.push(
        {
          id: 'sheet-2',
          name: 'S2',
          status: 0,
          order: 1,
          data: [
            [{ v: 5, m: '5', ct: { fa: 'General', t: 'n' } }],
            [{ v: 15, m: '15', ct: { fa: 'General', t: 'n' } }],
            [{ v: 25, m: '25', ct: { fa: 'General', t: 'n' } }],
            [{ v: 35, m: '35', ct: { fa: 'General', t: 'n' } }],
          ],
          calcChain: [],
          config: {},
        },
        {
          id: 'sheet-3',
          name: 'S3',
          status: 0,
          order: 2,
          data: [
            [{ v: 7, m: '7', ct: { fa: 'General', t: 'n' } }],
            [{ v: 17, m: '17', ct: { fa: 'General', t: 'n' } }],
            [{ v: 27, m: '27', ct: { fa: 'General', t: 'n' } }],
            [{ v: 37, m: '37', ct: { fa: 'General', t: 'n' } }],
          ],
          calcChain: [],
          config: {},
        },
      )
      core.execFunctionGroup(ctx, undefined, undefined, undefined, undefined, sheet1Data, true)
      core.groupValuesRefresh(ctx)
      return ctx
    }

    const ctx = buildMixedWorkbook()
    let parseCount = 0
    const origParse = ctx.formulaCache.parser.parse.bind(ctx.formulaCache.parser)
    ctx.formulaCache.parser.parse = (...args) => {
      parseCount += 1
      return origParse(...args)
    }

    const data = ctx.luckysheetfile[0].data
    sortDataRange(ctx, data, data, 0, true, 0, 3, 0, 2)

    // 4 non-circular formulas should each be parsed at most once (circular pair is detected without re-eval)
    assert.ok(parseCount <= 6, `${label}: mixed sort must evaluate each formula at most once (got ${parseCount})`)

    // Compare against a fresh full recalculation on the post-sort formulas
    const refCtx = buildMixedWorkbook()
    refCtx.luckysheetfile[0].data = structuredClone(data)
    refCtx.luckysheetfile[0].calcChain = structuredClone(ctx.luckysheetfile[0].calcChain)
    refCtx.formulaCache.formulaCellInfoMap = {}
    core.execFunctionGroup(refCtx, undefined, undefined, undefined, undefined, refCtx.luckysheetfile[0].data, true)
    core.groupValuesRefresh(refCtx)

    assert.deepEqual(
      data.map((row) => row.map((cell) => [cell?.f, cell?.v])),
      refCtx.luckysheetfile[0].data.map((row) => row.map((cell) => [cell?.f, cell?.v])),
      `${label}: mixed sort (defined names, errors, cycles, 3D refs) must match full recalculation`,
    )
    // Verify specific expected semantics after ascending sort by col A (10, 20, 30, 40)
    assert.equal(data[0][1].v, '#DIV/0!', `${label}: row 0 error formula`)
    assert.equal(data[0][2].v, '#DIV/0!', `${label}: row 0 error propagation`)
    assert.equal(data[1][1].v, '#REF!', `${label}: row 1 circular ref B2`)
    assert.equal(data[1][2].v, '#REF!', `${label}: row 1 circular ref C2`)
    assert.equal(data[2][1].v, 300, `${label}: row 2 defined name formula =A3*RATE`)
  }
}

runSuite('ESM', coreEsm)
runSuite('CJS', coreCjs)

// 14. Verify @fortune-sheet/react CustomSort forwards isTitleChange in both ESM and CJS builds
//     while quick sort (orderAZ / orderZA) omits hasHeader to keep auto-detection.
{
  const { readFileSync } = await import('node:fs')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  for (const file of ['index.esm.js', 'index.js']) {
    const src = readFileSync(
      path.join(root, 'node_modules', '@fortune-sheet', 'react', 'dist', file),
      'utf8',
    )
    assert.ok(
      src.includes('sortSelection(draftCtx, ascOrDesc, parseInt(selectedValue, 10), isTitleChange)'),
      `@fortune-sheet/react dist/${file}: CustomSort must forward isTitleChange to sortSelection`,
    )
    assert.ok(
      src.includes('sortSelection(draftCtx, true);') && src.includes('sortSelection(draftCtx, false);'),
      `@fortune-sheet/react dist/${file}: context-menu quick sort must omit hasHeader`,
    )
  }
}

console.log('PASS test-excel-sort-regressions (ESM + CJS)')
