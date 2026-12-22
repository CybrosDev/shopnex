import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dayRange, lineRevenue, refundShare } from '../src/profit'

test('revenue leaves out included tax', () => {
  const line = { unitPriceMinor: 1180, quantity: 2, discountMinor: 0 }
  assert.equal(lineRevenue(line, { taxesIncluded: true, taxLines: [{ ratePercent: 18 }] }), 2000)
  assert.equal(lineRevenue(line, { taxesIncluded: true, taxLines: [{ ratePercent: 10 }, { ratePercent: 8 }] }), 2000)
  assert.equal(lineRevenue(line, { taxesIncluded: false, taxLines: [{ ratePercent: 18 }] }), 2360)
  assert.equal(lineRevenue({ ...line, discountMinor: 9999 }, { taxesIncluded: false, taxLines: [] }), 0)
})

test('a full refund brings revenue to zero, half to half', () => {
  assert.equal(refundShare(2560, 2000, 2560), 2000)
  assert.equal(refundShare(1280, 2000, 2560), 1000)
  assert.equal(refundShare(9999, 2000, 2560), 2000)
  assert.equal(refundShare(10, 0, 0), 0)
})

test('01:00 in Karachi is that day in Karachi', () => {
  const { start, end } = dayRange('2026-12-22', '2026-12-22', 'Asia/Karachi')
  assert.equal(start.toISOString(), '2026-12-21T19:00:00.000Z')
  assert.equal(end.toISOString(), '2026-12-22T19:00:00.000Z')
  assert.equal(dayRange('2026-12-22', '2026-12-22', 'Nowhere').start.toISOString(), '2026-12-22T00:00:00.000Z')
})

test('days when the clock changes are 23 or 25 hours', () => {
  const day = (date: string, tz: string) => {
    const { start, end } = dayRange(date, date, tz)
    return [start.toISOString(), (+end - +start) / 3_600_000]
  }
  assert.deepEqual(day('2026-03-29', 'Europe/London'), ['2026-03-29T00:00:00.000Z', 23])
  assert.deepEqual(day('2026-10-25', 'Europe/London'), ['2026-10-24T23:00:00.000Z', 25])
  // Where the clock changes at midnight: a day without a 00:00, and one whose last hour comes twice
  assert.deepEqual(day('2026-09-06', 'America/Santiago'), ['2026-09-06T04:00:00.000Z', 23])
  assert.deepEqual(day('2026-04-04', 'America/Santiago'), ['2026-04-04T03:00:00.000Z', 25])
})
