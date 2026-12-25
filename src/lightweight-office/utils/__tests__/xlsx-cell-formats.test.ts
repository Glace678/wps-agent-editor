import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Cell as ExcelCell } from 'exceljs'
import {
  fortuneColorToArgb,
  normalizeRgb,
  resolveExcelColor,
  toFortuneStyle,
} from '../xlsx-cell-formats'

describe('normalizeRgb', () => {
  it('returns undefined for fully transparent OOXML ARGB and CSS colors', () => {
    assert.equal(normalizeRgb('00000000'), undefined)
    assert.equal(normalizeRgb('00FF0000'), undefined)
    assert.equal(normalizeRgb('#FF000000'), undefined)
    assert.equal(normalizeRgb('#F000'), undefined)
    assert.equal(normalizeRgb('rgba(0,0,0,0)'), undefined)
    assert.equal(normalizeRgb('rgba(255, 0, 0, 0.0)'), undefined)
    assert.equal(normalizeRgb('rgba(255, 0, 0, .0)'), undefined)
    assert.equal(fortuneColorToArgb('rgba(0,0,0,0)'), undefined)
    assert.equal(fortuneColorToArgb('#FF000000'), undefined)
  })

  it('distinguishes CSS #RRGGBBAA from OOXML AARRGGBB', () => {
    assert.equal(normalizeRgb('#FF000080'), 'FF0000')
    assert.equal(normalizeRgb('#112233ff'), '112233')
    assert.equal(normalizeRgb('#F008'), 'FF0000')
    assert.equal(normalizeRgb('80FF0000'), 'FF0000')
    assert.equal(normalizeRgb('FF112233'), '112233')
  })

  it('preserves standard 3-digit, 6-digit, and opaque rgb/rgba formats', () => {
    assert.equal(normalizeRgb('#abc'), 'AABBCC')
    assert.equal(normalizeRgb('112233'), '112233')
    assert.equal(normalizeRgb('#112233'), '112233')
    assert.equal(normalizeRgb('rgb(0, 0, 0)'), '000000')
    assert.equal(normalizeRgb('rgba(255, 0, 0, 0.5)'), 'FF0000')
    assert.equal(normalizeRgb('rgba(16, 32, 48, .25)'), '102030')
  })
})

describe('resolveExcelColor indexed palette', () => {
  const EXPECTED_INDEXED_24_TO_63: Record<number, string> = {
    24: '#9999FF', 25: '#993366', 26: '#FFFFCC', 27: '#CCFFFF',
    28: '#660066', 29: '#FF8080', 30: '#0066CC', 31: '#CCCCFF',
    32: '#000080', 33: '#FF00FF', 34: '#FFFF00', 35: '#00FFFF',
    36: '#800080', 37: '#800000', 38: '#008080', 39: '#0000FF',
    40: '#00CCFF', 41: '#CCFFFF', 42: '#CCFFCC', 43: '#FFFF99',
    44: '#99CCFF', 45: '#FF99CC', 46: '#CC99FF', 47: '#FFCC99',
    48: '#3366FF', 49: '#33CCCC', 50: '#99CC00', 51: '#FFCC00',
    52: '#FF9900', 53: '#FF6600', 54: '#666699', 55: '#969696',
    56: '#003366', 57: '#339966', 58: '#003300', 59: '#333300',
    60: '#993300', 61: '#993366', 62: '#333399', 63: '#333333',
  }

  it('resolves all standard ECMA-376 OOXML indexed colors 24..63', () => {
    for (const [index, expected] of Object.entries(EXPECTED_INDEXED_24_TO_63)) {
      assert.equal(
        resolveExcelColor({ indexed: Number(index) }, []),
        expected,
        `indexed color ${index} should resolve to ${expected}`,
      )
    }
  })

  it('keeps system foreground (64) and background (65) implicit as undefined', () => {
    assert.equal(resolveExcelColor({ indexed: 64 }, []), undefined)
    assert.equal(resolveExcelColor({ indexed: 65 }, []), undefined)
  })
})

describe('toFortuneStyle fill fallback', () => {
  it('falls back to fill.bgColor when fill.fgColor is auto', () => {
    const cell = {
      fill: {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { auto: true },
        bgColor: { argb: 'FF16A05D' },
      },
    } as unknown as ExcelCell

    const style = toFortuneStyle(cell, [])
    assert.equal(style.bg, '#16A05D')
  })

  it('falls back to fill.bgColor when fill.fgColor is transparent argb 00000000', () => {
    const cell = {
      fill: {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: '00000000' },
        bgColor: { argb: 'FF3366FF' },
      },
    } as unknown as ExcelCell

    const style = toFortuneStyle(cell, [])
    assert.equal(style.bg, '#3366FF')
  })

  it('omits style.bg when both fgColor and bgColor are transparent or unresolved', () => {
    const cell = {
      fill: {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: '00000000' },
        bgColor: { indexed: 65 },
      },
    } as unknown as ExcelCell

    const style = toFortuneStyle(cell, [])
    assert.equal(style.bg, undefined)
  })
})
