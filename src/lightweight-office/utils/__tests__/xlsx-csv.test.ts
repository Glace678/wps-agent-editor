import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { csvBufferToSheets } from '../xlsx-csv'

function encodeCsv(text: string): ArrayBuffer {
  const bytes = new TextEncoder().encode(text)
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

function sheetCellMatrix(csvText: string): Array<Array<string | number | boolean | undefined>> {
  const [sheet] = csvBufferToSheets(encodeCsv(csvText))
  const cells = sheet.celldata ?? []
  let maxRow = -1
  let maxCol = -1
  for (const cell of cells) {
    maxRow = Math.max(maxRow, cell.r)
    maxCol = Math.max(maxCol, cell.c)
  }
  const matrix: Array<Array<string | number | boolean | undefined>> = Array.from(
    { length: maxRow + 1 },
    () => Array.from({ length: maxCol + 1 }, () => undefined),
  )
  for (const cell of cells) {
    matrix[cell.r][cell.c] = cell.v?.v as string | number | boolean | undefined
  }
  return matrix
}

describe('xlsx-csv delimiter detection and RFC 4180 quoting', () => {
  it('ignores semicolons inside quoted fields when detecting comma delimiter', () => {
    const csv = [
      '"Tag;A;B",Amount',
      '"X;Y;Z",100',
      '"P;Q;R",200',
    ].join('\n')

    assert.deepEqual(sheetCellMatrix(csv), [
      ['Tag;A;B', 'Amount'],
      ['X;Y;Z', 100],
      ['P;Q;R', 200],
    ])
  })

  it('ignores tabs inside quoted fields when detecting comma delimiter', () => {
    const csv = [
      '"Col1\tCol2\tCol3",Value',
      '"A\tB\tC",42',
    ].join('\n')

    assert.deepEqual(sheetCellMatrix(csv), [
      ['Col1\tCol2\tCol3', 'Value'],
      ['A\tB\tC', 42],
    ])
  })

  it('preserves escaped double quotes so trailing quoted semicolons stay quoted', () => {
    const csv = [
      '"12"" pipe;a;b;c",Amount',
      '"Say ""hello"";d;e;f",99',
    ].join('\n')

    assert.deepEqual(sheetCellMatrix(csv), [
      ['12" pipe;a;b;c', 'Amount'],
      ['Say "hello";d;e;f', 99],
    ])
  })

  it('handles consecutive escaped quotes followed by quoted semicolons', () => {
    const csv = [
      '"""","a;b;c;d",1',
      '""""";e;f;g",2,3',
    ].join('\n')

    assert.deepEqual(sheetCellMatrix(csv), [
      ['"', 'a;b;c;d', 1],
      ['"";e;f;g', 2, 3],
    ])
  })

  it('ignores delimiters inside multiline quoted fields', () => {
    const csv = [
      '"line1;a;b',
      'line2;c;d",10',
      '"line3;e;f",20',
    ].join('\n')

    assert.deepEqual(sheetCellMatrix(csv), [
      ['line1;a;b\nline2;c;d', 10],
      ['line3;e;f', 20],
    ])
  })

  it('still detects genuine semicolon-delimited CSVs with quoted commas', () => {
    const csv = [
      '"Last, First";Role;Score',
      '"Doe, Jane";Admin;95',
    ].join('\n')

    assert.deepEqual(sheetCellMatrix(csv), [
      ['Last, First', 'Role', 'Score'],
      ['Doe, Jane', 'Admin', 95],
    ])
  })

  it('still detects genuine tab-delimited CSVs with quoted commas and semicolons', () => {
    const csv = [
      '"A, B; C"\tCount\tActive',
      '"D, E; F"\t7\tTRUE',
    ].join('\n')

    assert.deepEqual(sheetCellMatrix(csv), [
      ['A, B; C', 'Count', 'Active'],
      ['D, E; F', 7, true],
    ])
  })

  it('falls back cleanly on malformed unclosed quote on final line', () => {
    const csv = '"unterminated;a;b,c'
    assert.throws(() => csvBufferToSheets(encodeCsv(csv)), /unterminated quoted field/)
  })
})
