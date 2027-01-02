import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const formulajs = require('@formulajs/formulajs')

function fmt(date) {
  assert.equal(date instanceof Date, true, `expected Date, got ${String(date)}`)
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function assertFormulaError(actual, expectedCode, label) {
  assert.equal(actual instanceof Error, true, `${label}: expected Error, got ${String(actual)}`)
  assert.equal(actual.message, expectedCode, `${label}: expected ${expectedCode}, got ${actual.message}`)
}

// 1. WORKDAY / WORKDAY.INTL: negative days, zero days, truncation, holidays, 2D ranges, non-mutation, positive regression.
{
  const mon = new Date(2024, 0, 8)
  const monOriginalTime = mon.getTime()
  const prevWorkday = formulajs.WORKDAY(mon, -1)
  assert.equal(mon.getTime(), monOriginalTime, 'WORKDAY must not mutate input Date')
  assert.equal(fmt(prevWorkday), '2024-01-05', 'WORKDAY(-1) from Monday skips weekend to Friday')

  // Negative days skipping both weekend and holiday
  assert.equal(
    fmt(formulajs.WORKDAY(new Date(2024, 0, 8), -1, new Date(2024, 0, 5))),
    '2024-01-04',
    'WORKDAY(-1) skips Friday holiday to Thursday',
  )

  // Negative multi-week stepping across multiple weekends and holidays
  assert.equal(
    fmt(formulajs.WORKDAY(new Date(2024, 0, 15), -6, [new Date(2024, 0, 10), new Date(2024, 0, 5)])),
    '2024-01-03',
    'WORKDAY(-6) skips multiple weekends and holidays',
  )

  // Zero days on a weekend returns start_date unchanged (fresh copy)
  const sat = new Date(2024, 0, 6)
  const zeroResult = formulajs.WORKDAY(sat, 0)
  assert.notEqual(zeroResult, sat, 'WORKDAY(start, 0) returns a new Date instance')
  assert.equal(fmt(zeroResult), '2024-01-06', 'WORKDAY(weekend, 0) returns start_date unchanged')

  // Fractional days truncated toward zero
  assert.equal(fmt(formulajs.WORKDAY(new Date(2024, 0, 8), -1.9)), '2024-01-05', 'WORKDAY(-1.9) truncates to -1')
  assert.equal(fmt(formulajs.WORKDAY(new Date(2024, 0, 8), 1.9)), '2024-01-09', 'WORKDAY(1.9) truncates to 1')
  assert.equal(fmt(formulajs.WORKDAY(new Date(2024, 0, 6), -0.9)), '2024-01-06', 'WORKDAY(-0.9) truncates to 0')

  // 2D holiday range flattening with empty cells ignored
  const holidayMatrix = [[new Date(2024, 0, 5), null], [undefined, ''], [new Date(2024, 0, 4)]]
  assert.equal(
    fmt(formulajs.WORKDAY(new Date(2024, 0, 8), -1, holidayMatrix)),
    '2024-01-03',
    'WORKDAY flattens 2D holiday range and ignores empty cells',
  )

  // Positive days regression
  assert.equal(fmt(formulajs.WORKDAY(new Date(2024, 0, 5), 1)), '2024-01-08', 'WORKDAY(+1) from Friday skips weekend to Monday')

  // WORKDAY.INTL custom weekend mask + all-weekend guard + error propagation
  assert.equal(
    fmt(formulajs.WORKDAY.INTL(new Date(2024, 0, 7), -1, '0000110')),
    '2024-01-04',
    'WORKDAY.INTL negative step with custom Fri/Sat weekend mask',
  )
  assertFormulaError(
    formulajs.WORKDAY.INTL(new Date(2024, 0, 8), 1, '1111111'),
    '#VALUE!',
    'WORKDAY.INTL rejects all-weekend mask 1111111',
  )
  assertFormulaError(
    formulajs.WORKDAY(new Date(2024, 0, 8), -1, [[new Error('#REF!')]]),
    '#REF!',
    'WORKDAY propagates error inside 2D holiday range',
  )
}

// 2. NETWORKDAYS / NETWORKDAYS.INTL: reversed dates, weekends, holidays, 2D ranges, +0, positive regression.
{
  // Reversed weekday-only range (Fri -> Mon)
  assert.equal(
    formulajs.NETWORKDAYS(new Date(2024, 0, 12), new Date(2024, 0, 8)),
    -5,
    'NETWORKDAYS reversed Mon..Fri returns -5',
  )

  // Reversed range spanning weekend (Mon -> Mon)
  assert.equal(
    formulajs.NETWORKDAYS(new Date(2024, 0, 15), new Date(2024, 0, 8)),
    -6,
    'NETWORKDAYS reversed range spanning weekend excludes Sat/Sun',
  )

  // Reversed range spanning weekend and holiday
  assert.equal(
    formulajs.NETWORKDAYS(new Date(2024, 0, 15), new Date(2024, 0, 8), new Date(2024, 0, 10)),
    -5,
    'NETWORKDAYS reversed range excludes weekend and holiday',
  )

  // Reversed range with 2D holiday range containing blanks
  const holidayMatrix = [[new Date(2024, 0, 5), null], [undefined, ''], [new Date(2024, 0, 4)]]
  assert.equal(
    formulajs.NETWORKDAYS(new Date(2024, 0, 8), new Date(2024, 0, 3), holidayMatrix),
    -2,
    'NETWORKDAYS reversed with 2D holiday matrix ignores blanks',
  )

  // Reversed weekend-only range returns +0 (not -0)
  const weekendOnly = formulajs.NETWORKDAYS(new Date(2024, 0, 7), new Date(2024, 0, 6))
  assert.equal(Object.is(weekendOnly, 0), true, 'NETWORKDAYS reversed weekend-only returns +0')

  // Forward positive regression (including same-day and holiday)
  assert.equal(
    formulajs.NETWORKDAYS(new Date(2024, 0, 8), new Date(2024, 0, 15), new Date(2024, 0, 10)),
    5,
    'NETWORKDAYS forward range spanning weekend and holiday',
  )
  assert.equal(
    formulajs.NETWORKDAYS(new Date(2024, 0, 8), new Date(2024, 0, 8)),
    1,
    'NETWORKDAYS same weekday returns 1',
  )
  assert.equal(
    formulajs.NETWORKDAYS.INTL(new Date(2024, 0, 14), new Date(2024, 0, 7), '0000110'),
    -6,
    'NETWORKDAYS.INTL reversed with custom Fri/Sat weekend mask',
  )
}

// 3. DATEDIF: all 6 units (Y, M, D, MD, YM, YD), Jan cross-year MD, same-month YD, leap-day, start > end, invalid unit.
{
  // Unit Y
  assert.equal(
    formulajs.DATEDIF(new Date(2020, 0, 31), new Date(2021, 0, 30), 'Y'),
    0,
    'DATEDIF Y one day before anniversary returns 0',
  )
  assert.equal(
    formulajs.DATEDIF(new Date(2020, 0, 31), new Date(2021, 0, 31), 'Y'),
    1,
    'DATEDIF Y on anniversary returns 1',
  )

  // Unit M
  assert.equal(
    formulajs.DATEDIF(new Date(2023, 0, 15), new Date(2024, 2, 10), 'M'),
    13,
    'DATEDIF M returns completed months',
  )

  // Unit D
  assert.equal(
    formulajs.DATEDIF(new Date(2023, 11, 20), new Date(2024, 0, 10), 'D'),
    21,
    'DATEDIF D returns exact day difference',
  )

  // Unit MD: cross-year January boundary (previously setMonth(12) -> -10)
  assert.equal(
    formulajs.DATEDIF(new Date(2023, 11, 20), new Date(2024, 0, 10), 'MD'),
    21,
    'DATEDIF MD across January boundary uses December of previous year',
  )
  // Unit MD: month-end clamping (31st clamped to Feb 28 in non-leap year)
  assert.equal(
    formulajs.DATEDIF(new Date(2023, 0, 31), new Date(2023, 2, 10), 'MD'),
    10,
    'DATEDIF MD clamps 31st to Feb 28',
  )
  // Unit MD: start_day <= end_day
  assert.equal(
    formulajs.DATEDIF(new Date(2023, 0, 10), new Date(2024, 0, 25), 'MD'),
    15,
    'DATEDIF MD when start_day <= end_day',
  )

  // Unit YM
  assert.equal(
    formulajs.DATEDIF(new Date(2022, 9, 20), new Date(2024, 0, 10), 'YM'),
    2,
    'DATEDIF YM returns remaining completed months mod 12',
  )

  // Unit YD: same-month end_day >= start_day (previously returned 375/376)
  assert.equal(
    formulajs.DATEDIF(new Date(2023, 4, 10), new Date(2024, 4, 20), 'YD'),
    10,
    'DATEDIF YD same month with end_day >= start_day returns non-negative small delta',
  )
  // Unit YD: same-month end_day < start_day (previously returned -5)
  assert.equal(
    formulajs.DATEDIF(new Date(2022, 4, 20), new Date(2023, 4, 15), 'YD'),
    360,
    'DATEDIF YD same month with end_day < start_day wraps to previous year',
  )
  // Unit YD: same month and day
  assert.equal(
    formulajs.DATEDIF(new Date(2022, 4, 10), new Date(2024, 4, 10), 'YD'),
    0,
    'DATEDIF YD same month and day returns 0',
  )
  // Unit YD: leap-day start into non-leap year
  assert.equal(
    formulajs.DATEDIF(new Date(2020, 1, 29), new Date(2023, 2, 1), 'YD'),
    1,
    'DATEDIF YD clamps Feb 29 in non-leap year instead of overflowing to Mar 1',
  )
  assert.equal(
    formulajs.DATEDIF(new Date(2020, 1, 29), new Date(2023, 1, 28), 'YD'),
    365,
    'DATEDIF YD leap-day to Feb 28 in non-leap year returns 365',
  )

  // Case-insensitive unit
  assert.equal(
    formulajs.DATEDIF(new Date(2023, 11, 20), new Date(2024, 0, 10), 'md'),
    21,
    'DATEDIF accepts lowercase unit',
  )

  // Validation: start_date > end_date -> #NUM!
  assertFormulaError(
    formulajs.DATEDIF(new Date(2024, 4, 20), new Date(2024, 4, 10), 'D'),
    '#NUM!',
    'DATEDIF start > end returns #NUM!',
  )
  // Validation: invalid unit -> #NUM!
  assertFormulaError(
    formulajs.DATEDIF(new Date(2024, 0, 1), new Date(2024, 1, 1), 'INVALID'),
    '#NUM!',
    'DATEDIF invalid unit string returns #NUM!',
  )
  assertFormulaError(
    formulajs.DATEDIF(new Date(2024, 0, 1), new Date(2024, 1, 1), 123),
    '#NUM!',
    'DATEDIF non-string unit returns #NUM!',
  )
  // Validation: invalid date & error propagation
  assertFormulaError(
    formulajs.DATEDIF('not-a-date', new Date(2024, 1, 1), 'D'),
    '#VALUE!',
    'DATEDIF invalid date string returns #VALUE!',
  )
  assertFormulaError(
    formulajs.DATEDIF(new Error('#N/A'), new Date(2024, 1, 1), 'D'),
    '#N/A',
    'DATEDIF propagates Error argument',
  )
}

console.log('excel date boundary semantics regression tests passed')
