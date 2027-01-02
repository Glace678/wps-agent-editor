import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

interface FormulaCeilingFn {
  (number: unknown, significance?: unknown): unknown
  MATH: (number: unknown, significance?: unknown, mode?: unknown) => unknown
  PRECISE: (number: unknown, significance?: unknown) => unknown
}

interface FormulaFloorFn {
  (number: unknown, significance?: unknown): unknown
  MATH: (number: unknown, significance?: unknown, mode?: unknown) => unknown
  PRECISE: (number: unknown, significance?: unknown) => unknown
}

interface FormulajsModule {
  MOD: (dividend: unknown, divisor: unknown) => unknown
  CEILING: FormulaCeilingFn
  CEILINGMATH: (number: unknown, significance?: unknown, mode?: unknown) => unknown
  CEILINGPRECISE: (number: unknown, significance?: unknown) => unknown
  ISOCEILING: (number: unknown, significance?: unknown) => unknown
  ISO: {
    CEILING: (number: unknown, significance?: unknown) => unknown
  }
  FLOOR: FormulaFloorFn
  FLOORMATH: (number: unknown, significance?: unknown, mode?: unknown) => unknown
  FLOORPRECISE: (number: unknown, significance?: unknown) => unknown
  utils: {
    errors: {
      div0: Error
      num: Error
      value: Error
      na: Error
    }
  }
}

const formulajs = require('@formulajs/formulajs') as FormulajsModule

function assertErrorMessage(actual: unknown, expectedMessage: string, label: string): void {
  assert.ok(actual instanceof Error, `${label}: 应返回 Error(${expectedMessage})，实际为 ${String(actual)}`)
  assert.equal(actual.message, expectedMessage, `${label}: 错误码不匹配`)
}

function assertPositiveZero(actual: unknown, label: string): void {
  assert.equal(Object.is(actual, 0), true, `${label}: 应返回 +0 而非 ${String(actual)}`)
}

function runModSuite(): void {
  // 正数、负数、异号组合：严格遵循 Excel n - d * INT(n / d)
  assert.equal(formulajs.MOD(5, 3), 2, 'MOD(5, 3) = 2')
  assert.equal(formulajs.MOD(-5, 3), 1, 'MOD(-5, 3) = 1')
  assert.equal(formulajs.MOD(5, -3), -1, 'MOD(5, -3) = -1')
  assert.equal(formulajs.MOD(-5, -3), -2, 'MOD(-5, -3) = -2')
  assert.equal(formulajs.MOD(-10, -3), -1, 'MOD(-10, -3) = -1')

  // 零与整除边界：禁止返回 -0
  assertPositiveZero(formulajs.MOD(0, -3), 'MOD(0, -3)')
  assertPositiveZero(formulajs.MOD(0, 3), 'MOD(0, 3)')
  assertPositiveZero(formulajs.MOD(6, -3), 'MOD(6, -3)')
  assertPositiveZero(formulajs.MOD(-6, -3), 'MOD(-6, -3)')
  assertPositiveZero(formulajs.MOD(-6, 3), 'MOD(-6, 3)')

  // 小数步长浮点精度边界
  assertPositiveZero(formulajs.MOD(0.3, 0.1), 'MOD(0.3, 0.1)')
  assertPositiveZero(formulajs.MOD(-0.3, -0.1), 'MOD(-0.3, -0.1)')
  assertPositiveZero(formulajs.MOD(0.3, -0.1), 'MOD(0.3, -0.1)')
  assertPositiveZero(formulajs.MOD(-0.3, 0.1), 'MOD(-0.3, 0.1)')

  // 除零与错误传播
  assertErrorMessage(formulajs.MOD(5, 0), '#DIV/0!', 'MOD(5, 0)')
  assertErrorMessage(formulajs.MOD(-5, 0), '#DIV/0!', 'MOD(-5, 0)')
  assertErrorMessage(formulajs.MOD(formulajs.utils.errors.na, 3), '#N/A', 'MOD(#N/A, 3)')
  assertErrorMessage(formulajs.MOD('abc', 3), '#VALUE!', 'MOD("abc", 3)')
}

function runCeilingSuite(): void {
  // 经典 CEILING：正/负/异号/零边界
  assert.equal(formulajs.CEILING(2.5, 2), 4, 'CEILING(2.5, 2) = 4')
  assert.equal(formulajs.CEILING(-2.5, -2), -4, 'CEILING(-2.5, -2) = -4（负数同号远离零）')
  assert.equal(formulajs.CEILING(-7, -2), -8, 'CEILING(-7, -2) = -8（负数同号远离零）')
  assert.equal(formulajs.CEILING(-2.5, 2), -2, 'CEILING(-2.5, 2) = -2（负正异号向零）')
  assert.equal(formulajs.CEILING(-7, 2), -6, 'CEILING(-7, 2) = -6（负正异号向零）')
  assertErrorMessage(formulajs.CEILING(2.5, -2), '#NUM!', 'CEILING(2.5, -2) 正负异号应返回 #NUM!')

  // 零值与 -0 规范化
  assertPositiveZero(formulajs.CEILING(-1, 2), 'CEILING(-1, 2) 应返回 +0')
  assertPositiveZero(formulajs.CEILING(0, 2), 'CEILING(0, 2)')
  assertPositiveZero(formulajs.CEILING(0, -2), 'CEILING(0, -2)')
  assertPositiveZero(formulajs.CEILING(2.5, 0), 'CEILING(2.5, 0) 保留 0 契约')
  assertPositiveZero(formulajs.CEILING(-2.5, 0), 'CEILING(-2.5, 0) 保留 0 契约')

  // 小数步长与非 10 幂步长精度（避免负精度舍入或浮点尾差）
  assert.equal(formulajs.CEILING(-2.5, -0.5), -2.5, 'CEILING(-2.5, -0.5) = -2.5')
  assert.equal(formulajs.CEILING(-2.3, -0.5), -2.5, 'CEILING(-2.3, -0.5) = -2.5')
  assert.equal(formulajs.CEILING(-2.3, 0.5), -2, 'CEILING(-2.3, 0.5) = -2')
  assert.equal(formulajs.CEILING(0.1, 0.25), 0.25, 'CEILING(0.1, 0.25) = 0.25')
  assert.equal(formulajs.CEILING(0.28, 0.01), 0.28, 'CEILING(0.28, 0.01) = 0.28')
  assert.equal(formulajs.CEILING(10, 25), 25, 'CEILING(10, 25) = 25')

  // 错误传播
  assertErrorMessage(formulajs.CEILING(formulajs.utils.errors.div0, 2), '#DIV/0!', 'CEILING(#DIV/0!, 2)')
  assertErrorMessage(formulajs.CEILING(2.5, 'bad'), '#VALUE!', 'CEILING(2.5, "bad")')

  // CEILING.MATH / CEILING.PRECISE / ISO.CEILING 独立语义
  assert.equal(formulajs.CEILING.MATH(2.5, -2), 4, 'CEILING.MATH(2.5, -2) 忽略 significance 符号')
  assert.equal(formulajs.CEILING.MATH(-2.5, 2), -2, 'CEILING.MATH(-2.5, 2) 默认 mode=0 向零')
  assert.equal(formulajs.CEILING.MATH(-2.5, -2), -2, 'CEILING.MATH(-2.5, -2) 默认 mode=0 向零')
  assert.equal(formulajs.CEILING.MATH(-2.5, 2, 1), -4, 'CEILING.MATH(-2.5, 2, 1) 非零 mode 远离零')
  assert.equal(formulajs.CEILING.MATH(-2.5, -2, -1), -4, 'CEILING.MATH(-2.5, -2, -1) 非零 mode 远离零')
  assert.equal(formulajs.CEILING.MATH(2.5), 3, 'CEILING.MATH(2.5) 默认 significance=1')
  assert.equal(formulajs.CEILING.MATH(-2.5), -2, 'CEILING.MATH(-2.5) 默认 significance=1')
  assertPositiveZero(formulajs.CEILING.MATH(-1, 2, 0), 'CEILING.MATH(-1, 2, 0) 应返回 +0')
  assertPositiveZero(formulajs.CEILING.MATH(2.5, 0), 'CEILING.MATH(2.5, 0) = 0')
  assert.equal(formulajs.CEILINGMATH(-2.5, 2, 1), -4, 'CEILINGMATH 别名一致')
  assert.equal(formulajs.CEILING.PRECISE(-2.5, -2), -2, 'CEILING.PRECISE(-2.5, -2) = -2')
  assert.equal(formulajs.CEILING.PRECISE(2.5, -2), 4, 'CEILING.PRECISE(2.5, -2) = 4')
  assert.equal(formulajs.CEILINGPRECISE(-2.5, -2), -2, 'CEILINGPRECISE 别名一致')
  assert.equal(formulajs.ISO.CEILING(-2.5, -2), -2, 'ISO.CEILING(-2.5, -2) = -2')
  assert.equal(formulajs.ISO.CEILING(2.5, -2), 4, 'ISO.CEILING(2.5, -2) = 4')
  assert.equal(formulajs.ISOCEILING(-2.5, -2), -2, 'ISOCEILING 别名一致')
}

function runFloorSuite(): void {
  // 经典 FLOOR：正/负/异号/零边界
  assert.equal(formulajs.FLOOR(2.5, 2), 2, 'FLOOR(2.5, 2) = 2')
  assert.equal(formulajs.FLOOR(-2.5, -2), -2, 'FLOOR(-2.5, -2) = -2（负数同号向零）')
  assert.equal(formulajs.FLOOR(-7, -2), -6, 'FLOOR(-7, -2) = -6（负数同号向零）')
  assertErrorMessage(formulajs.FLOOR(-2.5, 2), '#NUM!', 'FLOOR(-2.5, 2) 负正异号应返回 #NUM!')
  assertErrorMessage(formulajs.FLOOR(2.5, -2), '#NUM!', 'FLOOR(2.5, -2) 正负异号应返回 #NUM!')

  // 零值与 -0 规范化，以及 significance === 0 既有 0 契约
  assertPositiveZero(formulajs.FLOOR(-1, -2), 'FLOOR(-1, -2) 应返回 +0')
  assertPositiveZero(formulajs.FLOOR(0, 2), 'FLOOR(0, 2)')
  assertPositiveZero(formulajs.FLOOR(0, -2), 'FLOOR(0, -2)')
  assertPositiveZero(formulajs.FLOOR(2.5, 0), 'FLOOR(2.5, 0) 保留 0 契约')
  assertPositiveZero(formulajs.FLOOR(-2.5, 0), 'FLOOR(-2.5, 0) 保留 0 契约')

  // 小数步长与非 10 幂步长精度
  assert.equal(formulajs.FLOOR(-2.5, -0.5), -2.5, 'FLOOR(-2.5, -0.5) = -2.5')
  assert.equal(formulajs.FLOOR(-2.7, -0.5), -2.5, 'FLOOR(-2.7, -0.5) = -2.5')
  assert.equal(formulajs.FLOOR(0.3, 0.1), 0.3, 'FLOOR(0.3, 0.1) = 0.3')
  assert.equal(formulajs.FLOOR(-0.3, -0.1), -0.3, 'FLOOR(-0.3, -0.1) = -0.3')
  assert.equal(formulajs.FLOOR(30, 25), 25, 'FLOOR(30, 25) = 25')

  // 错误传播
  assertErrorMessage(formulajs.FLOOR(formulajs.utils.errors.num, -2), '#NUM!', 'FLOOR(#NUM!, -2)')
  assertErrorMessage(formulajs.FLOOR(-2.5, 'bad'), '#VALUE!', 'FLOOR(-2.5, "bad")')

  // FLOOR.MATH / FLOOR.PRECISE 独立语义
  assert.equal(formulajs.FLOOR.MATH(2.5, -2), 2, 'FLOOR.MATH(2.5, -2) 忽略 significance 符号')
  assert.equal(formulajs.FLOOR.MATH(-2.5, 2), -4, 'FLOOR.MATH(-2.5, 2) 默认 mode=0 远离零')
  assert.equal(formulajs.FLOOR.MATH(-2.5, -2), -4, 'FLOOR.MATH(-2.5, -2) 默认 mode=0 远离零')
  assert.equal(formulajs.FLOOR.MATH(-2.5, 2, 1), -2, 'FLOOR.MATH(-2.5, 2, 1) 非零 mode 向零')
  assert.equal(formulajs.FLOOR.MATH(-2.5, -2, -1), -2, 'FLOOR.MATH(-2.5, -2, -1) 非零 mode 向零')
  assert.equal(formulajs.FLOOR.MATH(2.5), 2, 'FLOOR.MATH(2.5) 默认 significance=1')
  assert.equal(formulajs.FLOOR.MATH(-2.5), -3, 'FLOOR.MATH(-2.5) 默认 significance=1')
  assertPositiveZero(formulajs.FLOOR.MATH(-1, 2, 1), 'FLOOR.MATH(-1, 2, 1) 应返回 +0')
  assertPositiveZero(formulajs.FLOOR.MATH(2.5, 0), 'FLOOR.MATH(2.5, 0) = 0')
  assert.equal(formulajs.FLOORMATH(-2.5, 2, 1), -2, 'FLOORMATH 别名一致')
  assert.equal(formulajs.FLOOR.PRECISE(-2.5, -2), -4, 'FLOOR.PRECISE(-2.5, -2) = -4')
  assert.equal(formulajs.FLOOR.PRECISE(2.5, -2), 2, 'FLOOR.PRECISE(2.5, -2) = 2')
  assert.equal(formulajs.FLOORPRECISE(-2.5, -2), -4, 'FLOORPRECISE 别名一致')
}

runModSuite()
runCeilingSuite()
runFloorSuite()
console.log('excel negative math formulas regression tests passed')
