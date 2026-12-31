import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import JSZip from 'jszip'
import * as esmCore from '@fortune-sheet/core'
import type { Cell, CellMatrix, Context, Sheet } from '@fortune-sheet/core'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../src/lightweight-office/utils/xlsx-convert'

const require = createRequire(import.meta.url)
const cjsCore = require('@fortune-sheet/core') as typeof esmCore
type CoreModule = typeof esmCore

function makeCtx(core: CoreModule, matrix: CellMatrix, calcChain: NonNullable<Sheet['calcChain']> = []): Context {
  const sheetId = 'sheet_replace_1'
  const sheet: Sheet = {
    id: sheetId,
    name: 'Sheet1',
    status: 1,
    order: 0,
    row: matrix.length,
    column: matrix[0]?.length ?? 1,
    data: matrix,
    calcChain: calcChain.map((item) => ({ ...item, id: sheetId })),
  }
  const ctx = core.defaultContext({} as Parameters<CoreModule['defaultContext']>[0])
  core.ensureSheetIndex([sheet], () => sheetId)
  ctx.luckysheetfile = [sheet]
  ctx.currentSheetId = sheetId
  ctx.allowEdit = true
  if (sheet.calcChain && sheet.calcChain.length > 0) {
    core.setFormulaCellInfoMap(ctx, sheet.calcChain, matrix)
  }
  return ctx
}

function buildFormulaChainMatrix(): {
  matrix: CellMatrix
  calcChain: NonNullable<Sheet['calcChain']>
} {
  const matrix: CellMatrix = [
    [
      { v: 100, m: '100', ct: { fa: 'General', t: 'n' } },
      { f: '=A1*2', v: 200, m: '200', ct: { fa: 'General', t: 'n' } },
      { f: '=B1+10', v: 210, m: '210', ct: { fa: 'General', t: 'n' } },
    ],
  ]
  const calcChain: NonNullable<Sheet['calcChain']> = [
    { r: 0, c: 1, id: 'sheet_replace_1', func: [true, 200, '=A1*2'] },
    { r: 0, c: 2, id: 'sheet_replace_1', func: [true, 210, '=B1+10'] },
  ]
  return { matrix, calcChain }
}

const defaultModes = { regCheck: false, wordCheck: false, caseCheck: false }

async function runSuite(core: CoreModule, label: string): Promise<void> {
  // 1. replaceAll on formula cell clears cell.f, removes from calcChain, recalculates downstream C1,
  //    and exports clean XLSX without conflicting <f> tag on B1.
  {
    const { matrix, calcChain } = buildFormulaChainMatrix()
    const ctx = makeCtx(core, matrix, calcChain)

    core.replaceAll(ctx, '200', '999', defaultModes)

    const b1 = ctx.luckysheetfile[0].data?.[0]?.[1]
    const c1 = ctx.luckysheetfile[0].data?.[0]?.[2]
    assert.equal(b1?.v, 999, `[${label}] replaceAll: B1.v should be 999`)
    assert.equal(b1?.m, '999', `[${label}] replaceAll: B1.m should be "999"`)
    assert.equal(b1?.f, undefined, `[${label}] replaceAll: B1.f must be cleared`)
    assert.equal(
      ctx.luckysheetfile[0].calcChain?.some((entry) => entry.r === 0 && entry.c === 1),
      false,
      `[${label}] replaceAll: B1 must be removed from calcChain`,
    )
    assert.equal(c1?.v, 1009, `[${label}] replaceAll: C1 must recalculate to 1009`)
    assert.equal(c1?.m, '1009', `[${label}] replaceAll: C1.m must recalculate to "1009"`)
    assert.equal(c1?.f, '=B1+10', `[${label}] replaceAll: C1 formula preserved`)

    const xlsxBuffer = await sheetsToXlsxBuffer(ctx.luckysheetfile)
    const zip = await JSZip.loadAsync(xlsxBuffer)
    const sheetXml = await zip.file('xl/worksheets/sheet1.xml')?.async('string')
    assert.ok(sheetXml, `[${label}] sheet1.xml must exist in exported XLSX`)
    const b1XmlMatch = sheetXml.match(/<c\s+r="B1"[^>]*>[\s\S]*?<\/c>/)
    assert.ok(b1XmlMatch, `[${label}] B1 cell XML must exist`)
    assert.equal(
      b1XmlMatch[0].includes('<f'),
      false,
      `[${label}] B1 XML must not contain <f> tag after formula replacement: ${b1XmlMatch[0]}`,
    )

    const reopened = await xlsxBufferToSheets(xlsxBuffer)
    const reopenedB1 = reopened[0].celldata?.find((cell) => cell.r === 0 && cell.c === 1)?.v
    const reopenedC1 = reopened[0].celldata?.find((cell) => cell.r === 0 && cell.c === 2)?.v
    assert.equal(reopenedB1?.v, 999, `[${label}] reopened B1.v should remain 999`)
    assert.equal(reopenedB1?.f, undefined, `[${label}] reopened B1.f should remain undefined`)
    assert.equal(reopenedC1?.v, 1009, `[${label}] reopened C1.v should remain 1009`)
    assert.equal(reopenedC1?.f, '=B1+10', `[${label}] reopened C1.f should remain "=B1+10"`)
  }

  // 2. Single replace on formula cell clears cell.f, removes from calcChain, recalculates downstream C1.
  {
    const { matrix, calcChain } = buildFormulaChainMatrix()
    const ctx = makeCtx(core, matrix, calcChain)

    const res = core.replace(ctx, '200', '777', defaultModes)
    assert.equal(res, null, `[${label}] replace should succeed without warning`)

    const b1 = ctx.luckysheetfile[0].data?.[0]?.[1]
    const c1 = ctx.luckysheetfile[0].data?.[0]?.[2]
    assert.equal(b1?.v, 777, `[${label}] replace: B1.v should be 777`)
    assert.equal(b1?.m, '777', `[${label}] replace: B1.m should be "777"`)
    assert.equal(b1?.f, undefined, `[${label}] replace: B1.f must be cleared`)
    assert.equal(
      ctx.luckysheetfile[0].calcChain?.some((entry) => entry.r === 0 && entry.c === 1),
      false,
      `[${label}] replace: B1 must be removed from calcChain`,
    )
    assert.equal(c1?.v, 787, `[${label}] replace: C1 must recalculate to 787`)
  }

  // 3. replaceAll on plain upstream cell A1 triggers transitive recalc of B1 and C1.
  {
    const { matrix, calcChain } = buildFormulaChainMatrix()
    const ctx = makeCtx(core, matrix, calcChain)

    core.replaceAll(ctx, '100', '500', defaultModes)

    assert.equal(ctx.luckysheetfile[0].data?.[0]?.[0]?.v, 500, `[${label}] A1 should be 500`)
    assert.equal(ctx.luckysheetfile[0].data?.[0]?.[1]?.v, 1000, `[${label}] B1 must recalculate to 1000`)
    assert.equal(ctx.luckysheetfile[0].data?.[0]?.[2]?.v, 1010, `[${label}] C1 must recalculate to 1010`)
  }

  // 4. Replacing a cell with a new formula ("=A1*3") evaluates the formula, updates calcChain, and recalculates C1.
  {
    const { matrix, calcChain } = buildFormulaChainMatrix()
    const ctx = makeCtx(core, matrix, calcChain)

    const res = core.replace(ctx, '200', '=A1*3', defaultModes)
    assert.equal(res, null, `[${label}] replace with formula should succeed`)

    const b1 = ctx.luckysheetfile[0].data?.[0]?.[1]
    const c1 = ctx.luckysheetfile[0].data?.[0]?.[2]
    assert.equal(b1?.f, '=A1*3', `[${label}] B1.f should be updated to "=A1*3"`)
    assert.equal(b1?.v, 300, `[${label}] B1.v should evaluate to 300`)
    assert.equal(c1?.v, 310, `[${label}] C1.v should recalculate to 310`)
    assert.equal(
      ctx.luckysheetfile[0].calcChain?.some((entry) => entry.r === 0 && entry.c === 1),
      true,
      `[${label}] B1 should remain registered in calcChain`,
    )

    // Subsequent edit on A1 should still propagate through updated B1 formula.
    core.replaceAll(ctx, '100', '50', defaultModes)
    assert.equal(ctx.luckysheetfile[0].data?.[0]?.[1]?.v, 150, `[${label}] updated B1 formula should react to A1=50`)
    assert.equal(ctx.luckysheetfile[0].data?.[0]?.[2]?.v, 160, `[${label}] C1 should react to B1=150`)
  }

  // 5. inlineStr cell search & replace + XLSX round-trip, including clearing inlineStr on empty replacement and @ format.
  {
    const inlineCell: Cell = {
      ct: {
        fa: 'General',
        t: 'inlineStr',
        s: [
          { v: 'hello\n' },
          { v: 'world', bl: 1 },
        ],
      },
    }
    const inlineAtCell: Cell = {
      ct: {
        fa: '@',
        t: 'inlineStr',
        s: [
          { v: '00' },
          { v: 'world', it: 1 },
        ],
      },
    }
    const inlineClearCell: Cell = {
      ct: {
        fa: 'General',
        t: 'inlineStr',
        s: [{ v: 'remove_me', bl: 1 }],
      },
    }
    const matrix: CellMatrix = [[inlineCell, inlineAtCell, inlineClearCell]]
    const ctx = makeCtx(core, matrix)

    assert.equal(core.valueShowEs(0, 0, matrix), 'hello\nworld', `[${label}] valueShowEs should concatenate inlineStr runs`)
    const found = core.searchAll(ctx, 'world', defaultModes)
    assert.equal(found.length, 2, `[${label}] searchAll should match both inlineStr cells`)
    assert.equal(found[0].value, 'hello\nworld')

    core.replaceAll(ctx, 'world', 'earth', defaultModes)

    const updated0 = ctx.luckysheetfile[0].data?.[0]?.[0]
    const updated1 = ctx.luckysheetfile[0].data?.[0]?.[1]
    assert.equal(updated0?.v, 'hello\nearth', `[${label}] inlineStr cell should be updated to "hello\\nearth"`)
    assert.notEqual(updated0?.ct?.t, 'inlineStr', `[${label}] stale inlineStr type must be cleared`)
    assert.equal(updated0?.ct?.s, undefined, `[${label}] stale inlineStr runs must be cleared`)

    assert.equal(updated1?.v, '00earth', `[${label}] @ inlineStr cell should preserve leading zeros`)
    assert.equal(updated1?.ct?.fa, '@', `[${label}] @ inlineStr cell should keep @ format`)
    assert.equal(updated1?.ct?.t, 's', `[${label}] @ inlineStr cell should transition to text type`)
    assert.equal(updated1?.ct?.s, undefined, `[${label}] @ inlineStr cell must clear stale ct.s`)

    // Replacing inlineStr content with empty string must also clear stale ct.s.
    core.replaceAll(ctx, 'remove_me', '', defaultModes)
    const cleared = ctx.luckysheetfile[0].data?.[0]?.[2]
    assert.equal(cleared?.ct?.s, undefined, `[${label}] empty replacement must clear inlineStr ct.s`)
    assert.notEqual(cleared?.ct?.t, 'inlineStr', `[${label}] empty replacement must clear inlineStr type`)
    assert.equal(core.valueShowEs(0, 2, ctx.luckysheetfile[0].data!), null)

    // Export and reopen round-trip for inlineStr replacement.
    const xlsxBuffer = await sheetsToXlsxBuffer(ctx.luckysheetfile)
    const reopened = await xlsxBufferToSheets(xlsxBuffer)
    const reopenedCell0 = reopened[0].celldata?.find((cell) => cell.r === 0 && cell.c === 0)?.v
    assert.equal(reopenedCell0?.v, 'hello\nearth', `[${label}] reopened replaced inlineStr cell must keep "hello\\nearth"`)
  }

  // 6. Regression: non-formula 0, FALSE, and @ text "00123" preserve n, b, @/s types and leading zeros.
  {
    const matrix: CellMatrix = [
      [
        { v: 0, m: '0', ct: { fa: 'General', t: 'n' } },
        { v: false, m: 'FALSE', ct: { fa: 'General', t: 'b' } },
        { v: '00123', m: '00123', ct: { fa: '@', t: 's' } },
      ],
    ]
    const ctx = makeCtx(core, matrix)

    core.replace(ctx, '0', '0', { regCheck: false, wordCheck: true, caseCheck: false })
    assert.equal(ctx.luckysheetfile[0].data?.[0]?.[0]?.v, 0, `[${label}] numeric 0 stays 0`)
    assert.equal(ctx.luckysheetfile[0].data?.[0]?.[0]?.ct?.t, 'n', `[${label}] numeric 0 stays type n`)

    core.replace(ctx, 'FALSE', 'TRUE', { regCheck: false, wordCheck: true, caseCheck: false })
    assert.equal(ctx.luckysheetfile[0].data?.[0]?.[1]?.v, true, `[${label}] boolean FALSE -> TRUE stays boolean`)
    assert.equal(ctx.luckysheetfile[0].data?.[0]?.[1]?.ct?.t, 'b', `[${label}] boolean stays type b`)

    core.replace(ctx, '123', '456', defaultModes)
    assert.equal(ctx.luckysheetfile[0].data?.[0]?.[2]?.v, '00456', `[${label}] @ text preserves leading zeros`)
    assert.equal(ctx.luckysheetfile[0].data?.[0]?.[2]?.m, '00456', `[${label}] @ text m preserves leading zeros`)
    assert.equal(ctx.luckysheetfile[0].data?.[0]?.[2]?.ct?.fa, '@', `[${label}] @ text preserves @ format`)
    assert.equal(ctx.luckysheetfile[0].data?.[0]?.[2]?.ct?.t, 's', `[${label}] @ text preserves s type`)
  }
}

async function main(): Promise<void> {
  await runSuite(esmCore, 'ESM')
  await runSuite(cjsCore, 'CJS')
  console.log('test-excel-find-replace-formulas passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
