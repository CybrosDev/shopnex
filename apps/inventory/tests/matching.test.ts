import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type Timed, matchNearest } from '../src/matching'

const at = (id: string, ms: number, quantity = 1, variantId = 'v1'): Timed => ({
  id,
  variantId,
  quantity,
  at: new Date(ms),
})
const pairs = (events: Timed[], candidates: Timed[], windowMs?: number) =>
  matchNearest(events, candidates, windowMs)
    .map((p) => `${p.eventId}-${p.candidateId}`)
    .sort()

test('pairs each sale with the closest order', () => {
  const sales = [at('s1', 0), at('s2', 1000)]
  const orders = [at('o2', 1020), at('o1', 20)]
  assert.deepEqual(pairs(sales, orders), ['s1-o1', 's2-o2'])
  assert.deepEqual(pairs(sales.reverse(), orders.reverse()), ['s1-o1', 's2-o2'])
})

test('nothing outside 10 seconds or with another quantity', () => {
  assert.deepEqual(pairs([at('s', 0)], [at('o', 10_000)]), ['s-o'])
  assert.deepEqual(pairs([at('s', 0)], [at('o', 10_001)]), [])
  assert.deepEqual(pairs([at('s', 0)], [at('o', 50)], 40), [])
  assert.deepEqual(pairs([at('s', 0, 2)], [at('o', 0, 3)]), [])
  assert.deepEqual(pairs([at('s', 0)], [at('o', 0, 1, 'v2')]), [])
})

test('the closest pair wins, each side is used once, and ties go to the earlier candidate, then the lower id', () => {
  assert.deepEqual(pairs([at('s1', 0), at('s2', 900)], [at('o', 1000)]), ['s2-o'])
  assert.deepEqual(pairs([at('s', 100)], [at('late', 200), at('early', 0)]), ['s-early'])
  assert.deepEqual(pairs([at('s', 0)], [at('b', 5), at('a', 5)]), ['s-a'])
})

test('in a burst, each sale gets the order event that follows it', () => {
  const orders = [at('oA', 20), at('oB', 40)].map((o) => ({ ...o, followsEvent: true }))
  assert.deepEqual(pairs([at('sA', 0), at('sB', 22)], orders), ['sA-oA', 'sB-oB'])
})

test('a candidate before its event matches only when its time is not that of an order event', () => {
  assert.deepEqual(pairs([at('s', 10)], [{ ...at('o', 9), followsEvent: true }]), [])
  assert.deepEqual(pairs([at('s', 10)], [{ ...at('o', 10), followsEvent: true }]), ['s-o'])
  assert.deepEqual(pairs([at('s', 10)], [at('o', 9)]), ['s-o'])
})

test('the time of an order event goes before a closer time that is not', () => {
  const orders = [{ ...at('oA', 20), followsEvent: true }, at('oB', -9)]
  assert.deepEqual(pairs([at('sA', 0), at('sB', 22)], orders), ['sA-oA', 'sB-oB'])
})
