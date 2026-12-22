import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseCsv, toCsv } from '../src/csv'

test('a BOM, quotes, CRLF, a semicolon header and a blank last line', () => {
  assert.deepEqual(parseCsv('\uFEFFSKU,Cost\r\nA,"1,250"\r\n\r\n"B ""x""\r\ny",5\r\n\r\n'), [
    ['SKU', 'Cost'],
    ['A', '1,250'],
    [''],
    ['B "x"\r\ny', '5'],
  ])
  assert.deepEqual(parseCsv('"SKU, or code";Cost\nA;1,250\n'), [
    ['SKU, or code', 'Cost'],
    ['A', '1,250'],
  ])
  // Copied from a spreadsheet
  assert.deepEqual(parseCsv('SKU\tCost\nA\t1,250'), [
    ['SKU', 'Cost'],
    ['A', '1,250'],
  ])
  assert.deepEqual(parseCsv(''), [])
})

test('text that a spreadsheet would run as a formula is written as text, numbers are left alone', () => {
  assert.equal(
    toCsv([
      ['=1+1', -5, null],
      ['a,"b"', '-5', 'x;y'],
    ]),
    `\uFEFF'=1+1,-5,\r\n"a,""b""",'-5,"x;y"\r\n`,
  )
})
