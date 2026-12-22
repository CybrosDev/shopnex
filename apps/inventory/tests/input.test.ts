import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parsePrice, parseQuantity } from '../src/input'

test('quantities', () => {
  assert.deepEqual(parseQuantity('1,250'), { value: 1250 })
  assert.deepEqual(parseQuantity(' 1,000,000 '), { value: 1_000_000 })
  for (const bad of ['2.5', '', 'abc', '0', '1e3', '12abc', '1,2', '0,500', '1000001', undefined])
    assert.ok('error' in parseQuantity(bad), bad)
  assert.ok('error' in parseQuantity('-3'))
  assert.deepEqual(parseQuantity('-3', { allowNegative: true }), { value: -3 })
})

test('prices follow the currency', () => {
  assert.deepEqual(parsePrice('1,250.50', 'USD'), { value: 125050 })
  assert.deepEqual(parsePrice('550', 'PKR'), { value: 550 })
  assert.deepEqual(parsePrice('1.250', 'OMR'), { value: 1250 })
  assert.deepEqual(parsePrice(' ', 'USD'), { value: null })
  assert.ok('error' in parsePrice('12.5', 'PKR'))
  assert.ok('error' in parsePrice('-1', 'USD'))
  assert.ok('error' in parsePrice('0,500', 'OMR'))
  // A decimal comma would be read as 120 dollars
  for (const bad of ['1,20', 'abc', '9'.repeat(20), undefined]) assert.ok('error' in parsePrice(bad, 'USD'), bad)
})
