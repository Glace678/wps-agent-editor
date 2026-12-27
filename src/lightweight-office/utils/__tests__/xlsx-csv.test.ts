import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import type { Sheet } from '@fortune-sheet/core'
import { authoredCells } from '../excel-cell-data'
import { asArrayBuffer, validCellCoord } from '../xlsx-coordinates'
import { collectCsvSampleLines, csvBufferToSheets, sheetsToCsvBuffer } from '../xlsx-csv'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** Reference legacy dense implementation for byte-for-byte equivalence and A/B benchmarking. */
function legacySheetsToCsvBuffer(sheets: Sheet[]): ArrayBuffer {
  const sheet = sheets[0]
  if (!sheet) return new ArrayBuffer(0)
  const cells = authoredCells(sheet)

  let maxRow = -1
  let maxColumn = -1
  const values = new Map<string, string>()
  for (const entry of cells || []) {
    if (!validCellCoord(entry.r, entry.c)) continue
    let text = ''
    if (entry.v) {
      if (typeof entry.v.m === 'string' && entry.v.m.length > 0) {
        text = entry.v.m
      } else if (entry.v.v !== undefined && entry.v.v !== null) {
        text = String(entry.v.v)
      } else if (entry.v.ct?.t === 'inlineStr' && Array.isArray(entry.v.ct.s)) {
        text = entry.v.ct.s
          .map((run: { v?: unknown }) => (run && typeof run === 'object' ? String(run.v ?? '') : ''))
          .join('')
      }
    }
    values.set(`${entry.r}_${entry.c}`, text)
    maxRow = Math.max(maxRow, entry.r)
    maxColumn = Math.max(maxColumn, entry.c)
  }

  const escapeCsvField = (value: string): string => {
    if (/[",\r\n]/.test(value)) {
      return `"${value.replace(/"/g, '""')}"`
    }
    return value
  }

  const lines: string[] = []
  for (let row = 0; row <= maxRow; row += 1) {
    const fields: string[] = []
    for (let column = 0; column <= maxColumn; column += 1) {
      fields.push(values.get(`${row}_${column}`) ?? '')
    }
    lines.push(fields.map(escapeCsvField).join(','))
  }
  return asArrayBuffer(encoder.encode(lines.join('\r\n')))
}

/** Reference legacy unbounded implementation for A/B benchmarking. */
function legacyCollectCsvSampleLines(text: string, maxLines: number): string[] {
  const lines: string[] = []
  let current = ''
  let quoted = false
  for (let index = 0; index < text.length && lines.length < maxLines; index++) {
    const character = text[index]
    if (character === '"') {
      if (quoted && text[index + 1] === '"') {
        current += '""'
        index++
        continue
      }
      quoted = !quoted
      current += character
      continue
    }
    if ((character === '\n' || character === '\r') && !quoted) {
      if (character === '\r' && text[index + 1] === '\n') index++
      lines.push(current)
      current = ''
      continue
    }
    current += character
  }
  if (lines.length < maxLines) lines.push(current)
  return lines
}

function measureStats(fn: () => void, iterations = 7): { medianMs: number; p95Ms: number; samples: number[] } {
  // 1 warmup run
  fn()
  const samples: number[] = []
  for (let i = 0; i < iterations; i += 1) {
    const t0 = performance.now()
    fn()
    samples.push(performance.now() - t0)
  }
  const sorted = [...samples].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const medianMs = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  const p95Index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)
  return { medianMs, p95Ms: sorted[p95Index], samples }
}

// 1. Empty sheets and zero authored cells
assert.equal(sheetsToCsvBuffer([]).byteLength, 0)
assert.equal(sheetsToCsvBuffer([{ name: 'Empty', celldata: [] } as Sheet]).byteLength, 0)
assert.equal(
  sheetsToCsvBuffer([{
    name: 'InvalidCoords',
    celldata: [{ r: -1, c: 0, v: { v: 'bad' } }, { r: 0, c: -2, v: { v: 'bad' } }],
  } as Sheet]).byteLength,
  0,
)

// 2. RFC 4180 escaping, display text (`m`) precedence, inlineStr runs, and duplicate coordinates
const richSheet: Sheet = {
  name: 'Rich',
  celldata: [
    { r: 0, c: 0, v: { v: 1234.5, m: '1,234.50' } },
    { r: 0, c: 1, v: { v: 'say "hi"' } },
    { r: 0, c: 2, v: { v: 'line1\nline2' } },
    { r: 1, c: 0, v: { v: 'first' } },
    { r: 1, c: 0, v: { v: 'second' } }, // duplicate coordinate: last-write-wins
    {
      r: 1,
      c: 2,
      v: {
        ct: {
          fa: 'General',
          t: 'inlineStr',
          s: [{ v: 'Hello, ' }, { v: '"world"' }],
        },
      },
    },
    { r: 2, c: 1, v: { bg: '#ffffff' } }, // styled empty cell
  ],
} as Sheet

const richActual = new Uint8Array(sheetsToCsvBuffer([richSheet]))
const richExpected = new Uint8Array(legacySheetsToCsvBuffer([richSheet]))
assert.deepEqual(richActual, richExpected)
assert.equal(
  decoder.decode(richActual),
  [
    '"1,234.50","say ""hi""","line1\nline2"',
    'second,,"Hello, ""world"""',
    ',,',
  ].join('\r\n'),
)

// 3. Sparse 5,001 x 702 sheet byte-for-byte equivalence (3,515,709 bytes)
const sparseSheet: Sheet = {
  name: 'Sparse',
  celldata: [
    { r: 0, c: 0, v: { v: 'head' } },
    { r: 5000, c: 701, v: { v: 'tail' } },
  ],
} as Sheet

const sparseActual = new Uint8Array(sheetsToCsvBuffer([sparseSheet]))
const sparseExpected = new Uint8Array(legacySheetsToCsvBuffer([sparseSheet]))
assert.equal(sparseActual.byteLength, 3_515_709)
assert.deepEqual(sparseActual, sparseExpected)

// 4. collectCsvSampleLines correctness: multi-line, CRLF, quoted newlines, escaped quotes, and 64 KiB cap
assert.deepEqual(collectCsvSampleLines('', 10), [''])
assert.deepEqual(collectCsvSampleLines('a;b\r\nc;d\ne;f', 2), ['a;b', 'c;d'])
assert.deepEqual(collectCsvSampleLines('"a\nb";"c""d"\r\ne;f', 10), ['"a\nb";"c""d"', 'e;f'])

// Valid multi-line delimiter detection via csvBufferToSheets
const semiSheets = csvBufferToSheets(asArrayBuffer(encoder.encode('title\r\n"a\nb";c;d\r\n1;2;3')))
assert.equal(semiSheets[0].celldata?.find((c) => c.r === 1 && c.c === 1)?.v?.v, 'c')
assert.equal(semiSheets[0].celldata?.find((c) => c.r === 2 && c.c === 2)?.v?.v, 3)

// Valid quoted field exceeding 64 KiB: collectCsvSampleLines returns partial sample up to limit without mutating parseCsv
const largeQuotedValue = `${'x\n'.repeat(40_000)}end`
const largeQuotedCsv = `"${largeQuotedValue}",ok\r\n1,2`
const boundedSample = collectCsvSampleLines(largeQuotedCsv, 10)
assert.equal(boundedSample.length, 1)
assert.equal(boundedSample[0].length, 65_536)
const parsedLarge = csvBufferToSheets(asArrayBuffer(encoder.encode(largeQuotedCsv)))
assert.equal(parsedLarge[0].celldata?.find((c) => c.r === 0 && c.c === 0)?.v?.v, largeQuotedValue)
assert.equal(parsedLarge[0].celldata?.find((c) => c.r === 0 && c.c === 1)?.v?.v, 'ok')
assert.equal(parsedLarge[0].celldata?.find((c) => c.r === 1 && c.c === 1)?.v?.v, 2)

// 5. 2.16 MB unclosed-quote input still throws the exact parser error
const unclosedQuoteCsv = `"${'alpha,beta,gamma\n'.repeat(133_000)}`
assert.ok(unclosedQuoteCsv.length > 2_160_000)
const unclosedSample = collectCsvSampleLines(unclosedQuoteCsv, 10)
assert.equal(unclosedSample.length, 1)
assert.equal(unclosedSample[0].length, 65_536)
assert.throws(
  () => csvBufferToSheets(asArrayBuffer(encoder.encode(unclosedQuoteCsv))),
  /CSV contains an unterminated quoted field\./,
)

// 6. 7-iteration same-machine A/B benchmark (1 warmup + 7 measured runs)
const sparseBaseline = measureStats(() => {
  const out = legacySheetsToCsvBuffer([sparseSheet])
  assert.equal(out.byteLength, 3_515_709)
})
const sparseOptimized = measureStats(() => {
  const out = sheetsToCsvBuffer([sparseSheet])
  assert.equal(out.byteLength, 3_515_709)
})

const sampleBaseline = measureStats(() => {
  const lines = legacyCollectCsvSampleLines(unclosedQuoteCsv, 10)
  assert.equal(lines.length, 1)
})
const sampleOptimized = measureStats(() => {
  const lines = collectCsvSampleLines(unclosedQuoteCsv, 10)
  assert.equal(lines.length, 1)
})

console.log(
  JSON.stringify(
    {
      sparseExport: {
        baselineMedianMs: Number(sparseBaseline.medianMs.toFixed(3)),
        baselineP95Ms: Number(sparseBaseline.p95Ms.toFixed(3)),
        optimizedMedianMs: Number(sparseOptimized.medianMs.toFixed(3)),
        optimizedP95Ms: Number(sparseOptimized.p95Ms.toFixed(3)),
        speedup: Number((sparseBaseline.medianMs / sparseOptimized.medianMs).toFixed(2)),
      },
      unclosedQuoteSampling: {
        inputBytes: unclosedQuoteCsv.length,
        baselineMedianMs: Number(sampleBaseline.medianMs.toFixed(3)),
        baselineP95Ms: Number(sampleBaseline.p95Ms.toFixed(3)),
        optimizedMedianMs: Number(sampleOptimized.medianMs.toFixed(3)),
        optimizedP95Ms: Number(sampleOptimized.p95Ms.toFixed(3)),
        speedup: Number((sampleBaseline.medianMs / sampleOptimized.medianMs).toFixed(2)),
      },
    },
    null,
    2,
  ),
)

assert.ok(
  sparseOptimized.medianMs < 25,
  `Expected sparse export median < 25 ms, got ${sparseOptimized.medianMs.toFixed(3)} ms`,
)
assert.ok(
  sampleOptimized.medianMs < 5,
  `Expected unclosed-quote sampling median < 5 ms, got ${sampleOptimized.medianMs.toFixed(3)} ms`,
)

console.log('xlsx-csv regression and benchmark checks passed')
