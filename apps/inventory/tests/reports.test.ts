import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { type ShopKey, type Tx, withShop } from '../src/db'
import { type NewMovement, post } from '../src/ledger'
import { carryOver, setUnitCosts, writeOff } from '../src/opening-costs'
import { type StoreOrder, saveOrder } from '../src/orders'
import {
  type Filter,
  allMovements,
  byChannel,
  byOrder,
  byProduct,
  currenciesOf,
  stockValue,
  summary,
} from '../src/reports'
import { movements, outbox, receiptLines, shops, variants } from '../src/schema'
import { costingFailures, testDatabase } from './db'
import { order } from './fake-shop'

let database: Awaited<ReturnType<typeof testDatabase>>
const failures = costingFailures()
before(async () => void (database = await testDatabase()))
beforeEach(async () => {
  await database.reset()
  key = FIRST
  await openShop()
})
/** Of `key`, installed on 1 January, with the variants a and b of p1, and c of p2 */
async function openShop() {
  await inShop((tx) =>
    tx
      .update(shops)
      .set({ currency: 'PKR', channels: { web: 'Website' }, createdAt: new Date('2026-01-01') })
      .where(eq(shops.shopId, key.shopId)),
  )
  await database.db.insert(variants).values(
    ['a', 'b', 'c'].map((id) => ({
      ...key,
      variantId: id,
      productId: id === 'c' ? 'p2' : 'p1',
      productTitle: id === 'c' ? 'Cap' : 'Shirt',
      variantTitle: id,
      sku: `sku-${id}`,
      tracked: true,
    })),
  )
}
afterEach(() => assert.deepEqual(failures(), []))
after(() => database.close())

const FIRST: ShopKey = { instance: 'https://shop.example.com', shopId: 'default' }
let key = FIRST
const inShop = <T>(fn: (tx: Tx) => Promise<T>) => withShop(database.db, key, fn)
const PLACED = '2026-01-10T12:00:00.000Z'
const all: Filter = { from: '2026-01-01', to: '2099-12-31', tz: 'UTC', currency: 'PKR' }
const page = { limit: 1000, offset: 0 }

let next = 0
const add = (variantId: string, quantity: number, m: Partial<NewMovement> = {}) =>
  inShop((tx) =>
    post(tx, key, {
      variantId,
      quantity,
      type: quantity > 0 ? 'purchase' : 'sale',
      source: `test:${++next}`,
      liveAt: new Date(Date.UTC(2026, 0, 1) + next * 1000),
      ...m,
    }),
  )
const buy = (variantId: string, quantity: number, inCostMinor: number | null) =>
  add(variantId, quantity, { inCostMinor })

type Line = { variantId: string | null; quantity: number; unitPriceCents?: number; discountCents?: number }
/** An order placed on 10 January, and the sales of its lines with a variant. The total is that of its lines by default */
async function sell(lines: Line[], o: Record<string, unknown> = {}, tracked = true) {
  const id = `o${++next}`
  const items = lines.map((l) => ({ ...l, productId: l.variantId && (l.variantId === 'c' ? 'p2' : 'p1') }))
  const placed = order({ id, orderNumber: next, currency: 'PKR', createdAt: PLACED, updatedAt: PLACED, ...o, items })
  placed.transactions = o.transactions ?? []
  if (o.totalCents === undefined)
    placed.totalCents = placed.items.reduce((sum: number, i: Line) => sum + i.unitPriceCents! * i.quantity, 0)
  await inShop((tx) => saveOrder(tx, key, placed as StoreOrder, {}))
  const units = new Map<string, number>()
  for (const l of lines) if (l.variantId) units.set(l.variantId, (units.get(l.variantId) ?? 0) + l.quantity)
  if (tracked) for (const [variantId, quantity] of units) await add(variantId, -quantity, { orderId: id })
  return id
}
const refund = (amountCents: number) => ({
  transactions: [{ id: `r${++next}`, kind: 'refund', status: 'success', amountCents }],
})
const sum = (f: Filter = all) => summary(database.db, key, f)

test('cancelled orders leave profit; not restocked, their cost is a loss', async () => {
  await buy('a', 10, 1000)
  await sell([{ variantId: 'a', quantity: 2 }])
  const cancelledAt = '2026-02-05T00:00:00.000Z'
  await sell([{ variantId: 'a', quantity: 3 }], { cancelledAt })
  const restocked = await sell([{ variantId: 'a', quantity: 1 }], { cancelledAt })
  await add('a', 1, { type: 'sale_returned', orderId: restocked })
  const total = await sum()
  assert.deepEqual(
    [total.revenueMinor, total.costMinor, total.grossProfitMinor, total.marginPercent, total.lossesMinor],
    [2000, 200, 1800, 90, 300],
  )
  assert.equal(total.profitAfterLossesMinor, 1500)
  // On the day it was cancelled
  assert.equal((await sum({ ...all, to: '2026-02-04' })).lossesMinor, 0)
  assert.equal((await sum({ ...all, from: '2026-02-05' })).lossesMinor, 300)
})

test('unpaid orders count, and the filter separates them', async () => {
  for (const [i, financialStatus] of ['paid', 'partially_refunded', 'refunded', 'pending'].entries())
    await sell([{ variantId: null, quantity: 1, unitPriceCents: 10 ** i }], { financialStatus })
  assert.equal((await sum()).revenueMinor, 1111)
  assert.equal((await sum({ ...all, payment: 'paid' })).revenueMinor, 111)
  assert.equal((await sum({ ...all, payment: 'unpaid' })).revenueMinor, 1000)
})

test('unknown cost is counted in units, and margin says so', async () => {
  await buy('a', 2, 200)
  await buy('b', 5, null)
  // 1 of a waits for stock, b has no cost, one line has no variant, and c is not tracked
  await sell([
    { variantId: 'a', quantity: 3 },
    { variantId: 'b', quantity: 4 },
    { variantId: null, quantity: 5 },
  ])
  await sell([{ variantId: 'c', quantity: 6 }], {}, false)
  const { costMinor, unknownUnits, marginPercent } = await sum()
  assert.deepEqual([costMinor, unknownUnits, marginPercent], [200, 1 + 4 + 5 + 6, 98.9])
  const nothing = await sell([{ variantId: 'b', quantity: 1 }], { ...refund(1000), currency: 'OMR' })
  const [row] = await byOrder(database.db, key, { ...all, currency: 'OMR' })
  assert.deepEqual([row!.orderId, row!.refundsMinor, row!.marginPercent], [nothing, 1000, null])
})

test('a cost in another currency than the order’s is unknown', async () => {
  await buy('a', 10, 1000)
  await inShop((tx) => tx.update(shops).set({ currency: 'USD' }))
  await sell([{ variantId: 'a', quantity: 2 }], { currency: 'USD' })
  const { costMinor, unknownUnits } = await sum({ ...all, currency: 'USD' })
  assert.deepEqual([costMinor, unknownUnits], [0, 2])
})

/** 60 orders of random lines, channels, taxes, discounts and refunds, on stock with and without a cost */
async function randomShop() {
  let seed = 7
  const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below
  for (const id of ['a', 'b', 'c'])
    for (let i = 0; i < 4; i++) await buy(id, 10 + random(30), i === 1 ? null : 1000 + random(9000))
  for (let i = 0; i < 60; i++) {
    const lines = Array.from({ length: 1 + random(4) }, () => ({
      variantId: ['a', 'a', 'b', 'c', null][random(5)]!,
      quantity: 1 + random(4),
      unitPriceCents: random(2000),
      discountCents: random(300),
    }))
    await sell(lines, {
      channelId: ['web', 'gone', null][random(3)],
      taxesIncluded: random(2) === 0,
      taxLines: [{ title: 'VAT', ratePercent: 17.5, amountCents: 0 }],
      totalCents: 5000 + random(5000),
      ...(random(3) === 0 && refund(random(9000))),
    })
  }
}
const FIGURES = ['revenueMinor', 'refundsMinor', 'costMinor', 'unknownUnits', 'grossProfitMinor'] as const
const totals = <K extends string>(rows: Record<K, number>[], names: readonly K[]) =>
  names.map((name) => rows.reduce((total, row) => total + row[name], 0))

test('orders, channels and the summary add up to the same totals', async () => {
  await randomShop()
  const expected = totals([await sum()], FIGURES)
  assert.ok(expected.every((n) => n !== 0))
  const rows = await byOrder(database.db, key, all)
  assert.equal(new Set(rows.map((o) => o.orderId)).size, 60)
  assert.deepEqual(totals(rows, FIGURES), expected)
  const channels = await byChannel(database.db, key, all)
  assert.deepEqual(totals(channels, FIGURES), expected)
  assert.deepEqual(new Map(channels.map((c) => [c.channelId, c.channelName])), new Map([['web', 'Website'], ['gone', null], [null, null]])) // prettier-ignore
})

test('product costs add up to order costs', async () => {
  await randomShop()
  const products = await byProduct(database.db, key, all)
  const names = ['revenueMinor', 'costMinor', 'unknownUnits'] as const
  assert.deepEqual(totals(products, names), totals([await sum()], names))
  assert.deepEqual(products.map((p) => p.title).sort(), ['Cap', 'Item', 'Shirt'])
})

test('two currencies are never added together', async () => {
  await buy('a', 10, 1000)
  await sell([{ variantId: 'a', quantity: 1 }])
  await add('a', -1, { type: 'damaged' })
  await inShop((tx) => tx.update(shops).set({ currency: 'USD' }))
  await buy('b', 10, 7000)
  await sell([{ variantId: 'b', quantity: 1, unitPriceCents: 5000 }], { currency: 'USD' })
  await add('b', -1, { type: 'lost' })
  const figures = async (currency: string) => {
    const { revenueMinor, costMinor, lossesMinor, lossUnknownUnits } = await sum({ ...all, currency })
    return [revenueMinor, costMinor, lossesMinor, lossUnknownUnits]
  }
  assert.deepEqual(await figures('PKR'), [1000, 100, 100, 0])
  assert.deepEqual(await figures('USD'), [5000, 700, 700, 0])
  assert.deepEqual(await currenciesOf(database.db, key), ['PKR', 'USD'])
})

test('losses: written off removals by that date, never corrections; store edits apart', async () => {
  await buy('a', 10, 1000)
  for (const type of ['damaged', 'recount', 'store_edit', 'correction'] as const) await add('a', -1, { type })
  const gone = await add('a', -6, { type: 'variant_removed', review: 'variant_removed' })
  await buy('b', 3, null)
  const old = await add('b', -3, { type: 'variant_removed', review: 'variant_removed' })
  assert.equal((await sum()).lossesMinor, 200)
  assert.deepEqual((await stockValue(database.db, key)).removed, { valueMinor: 600, units: 9, unknownUnits: 3 })

  await database.db.update(movements).set({ recordedAt: new Date('2026-03-01') })
  await inShop((tx) => writeOff(tx, key, gone!.id, 'u1'))
  // Written off before that was dated
  await inShop((tx) => writeOff(tx, key, old!.id, 'u1'))
  await database.db.update(movements).set({ resolvedAt: null }).where(eq(movements.id, old!.id))
  const losses = async (f: Partial<Filter>) => {
    const { lossesMinor, lossUnknownUnits, editsMinor } = await sum({ ...all, ...f })
    return [lossesMinor, lossUnknownUnits, editsMinor]
  }
  assert.deepEqual(await losses({ to: '2026-03-01' }), [200, 3, 100])
  assert.deepEqual(await losses({ from: '2026-03-02' }), [600, 0, 0])
  assert.equal((await stockValue(database.db, key)).removed.units, 0)
})

const putBack = async (f: Partial<Filter> = {}) => {
  const { putBackMinor, putBackUnknownUnits, profitAfterLossesMinor } = await sum({ ...all, ...f })
  return [putBackMinor, putBackUnknownUnits, profitAfterLossesMinor]
}

test('a unit returned by a customer and sold again costs once, and a recount that is undone costs nothing', async () => {
  await buy('a', 1, 500)
  await sell([{ variantId: 'a', quantity: 1 }])
  await add('a', 1, { type: 'customer_return', inCostMinor: 500 })
  await sell([{ variantId: 'a', quantity: 1 }])
  // Sold twice for 1000, and the unit cost 500
  assert.deepEqual(await putBack(), [500, 0, 1500])
  assert.equal((await sum()).grossProfitMinor, 1000)

  await buy('b', 10, 5000)
  await add('b', -10, { type: 'recount' })
  await add('b', 10, { type: 'recount', inCostMinor: 5000 })
  assert.deepEqual(await putBack(), [5500, 0, 1500])
  // Neither a cancelled order nor an edit in the store puts units back
  const cancelled = await sell([{ variantId: 'b', quantity: 1 }], { cancelledAt: '2026-02-05T00:00:00.000Z' })
  await add('b', 1, { type: 'sale_returned', orderId: cancelled })
  await add('b', 1, { type: 'store_edit', inCostMinor: 500 })
  await add('b', 2, { type: 'found' })
  assert.deepEqual(await putBack(), [5500, 2, 1500])
  assert.deepEqual(await putBack({ to: '2026-02-01' }), [0, 0, 1000])
})

test('found units that a late event explains were never put back', async () => {
  await buy('a', 1, 500)
  const reading = await add('a', 5, { type: 'unexplained', isReading: true, inCostMinor: 2500 })
  assert.deepEqual(await putBack(), [2500, 0, 2500])
  const correct = (quantity: number) => add('a', quantity, { type: 'correction', correctsId: reading!.id })
  await correct(-2)
  assert.deepEqual(await putBack(), [1500, 0, 1500])
  // Also when they were sold meanwhile, so that the correction takes other units
  await sell([{ variantId: 'a', quantity: 4 }])
  await buy('a', 9, 900)
  await correct(-3)
  assert.deepEqual((await putBack()).slice(0, 2), [0, 0])
})

test('stock put back keeps its currency, and is not counted with a cost that was carried over', async () => {
  await buy('a', 1, 500)
  await add('a', 4, { type: 'found', inCostMinor: 2000 })
  await add('a', -2, { type: 'damaged' })
  await inShop((tx) => tx.update(shops).set({ currency: 'USD' }))
  // 3 are left, of the found ones. Their cost in the new currency splits them from the one that is gone
  await inShop((tx) => setUnitCosts(tx, key, [{ sku: 'sku-a', cost: '7.00' }], 'u1'))
  assert.deepEqual((await putBack()).slice(0, 2), [500, 0])
  assert.deepEqual((await putBack({ currency: 'USD' })).slice(0, 2), [2100, 0])

  await buy('c', 5, 4000)
  const gone = await add('c', -5, { type: 'variant_removed', review: 'variant_removed' })
  await add('b', 5, { type: 'found' })
  assert.deepEqual((await putBack({ currency: 'USD' })).slice(0, 2), [2100, 5])
  await inShop((tx) => carryOver(tx, key, gone!.id, 'b', 'u1'))
  assert.deepEqual((await putBack({ currency: 'USD' })).slice(0, 2), [2100, 0])
})

test('stock value equals remaining layers; removed variants are apart', async () => {
  const { db } = database
  await buy('a', 10, 1000)
  await buy('a', 5, null)
  await add('a', -4)
  await buy('c', 2, 500)
  await add('c', -2, { type: 'variant_removed', review: 'variant_removed' })
  await db.update(variants).set({ removedAt: new Date() }).where(eq(variants.variantId, 'c'))
  // Goods that the store refused
  const refused = await add('b', 7, { inCostMinor: 7000, liveAt: null })
  const id = '00000000-0000-4000-8000-000000000001'
  const row = { ...key, id, variantId: 'b', movementId: refused!.id }
  await db.insert(outbox).values({ ...row, delta: 7, kind: 'receipt', status: 'refused' })
  await db
    .insert(receiptLines)
    .values({ ...row, receiptId: id, purchaseOrderLineId: id, quantity: 7, goodsMinor: 7000, extraMinor: 0 })

  const a = { variantId: 'a', title: 'Shirt / a', sku: 'sku-a', quantity: 11, valueMinor: 600, unknownUnits: 5 }
  const removed = { valueMinor: 500, units: 2, unknownUnits: 0 }
  assert.deepEqual(await stockValue(db, key), { currency: 'PKR', valueMinor: 600, unknownUnits: 5, removed, rows: [a] })

  await inShop((tx) => tx.update(shops).set({ currency: 'USD' }))
  const { valueMinor, unknownUnits } = await stockValue(db, key)
  assert.deepEqual([valueMinor, unknownUnits], [0, 11])
  await inShop((tx) => setUnitCosts(tx, key, [{ sku: 'sku-a', cost: '2.00' }], 'u1'))
  assert.deepEqual((await stockValue(db, key)).rows, [{ ...a, valueMinor: 2200, unknownUnits: 0 }])
})

test('an order from before the install is in no report, also when a later webhook brings it', async () => {
  await sell([{ variantId: 'a', quantity: 1 }], { createdAt: '2025-12-31T23:59:59.000Z', currency: 'USD' }, false)
  const { db } = database
  const f = { ...all, from: '2025-01-01', currency: 'USD' }
  const { revenueMinor, unknownUnits } = await sum(f)
  assert.deepEqual([revenueMinor, unknownUnits, await currenciesOf(db, key)], [0, 0, []])
  const lists = [await byOrder(db, key, f), await byChannel(db, key, f), await byProduct(db, key, f)]
  assert.deepEqual(lists, [[], [], []])
})

test('two shops with the same variants and orders stay apart', async () => {
  const { db } = database
  const fill = async (quantity: number) => {
    next = 0
    await buy('a', 10 * quantity, 1000 * quantity)
    await sell([{ variantId: 'a', quantity }], { channelId: 'web', ...refund(100) })
    await sell([{ variantId: 'a', quantity }], { cancelledAt: '2026-02-05T00:00:00.000Z' })
    await add('a', -quantity, { type: 'damaged' })
    await add('a', quantity, { type: 'found', inCostMinor: 100 })
    await add('a', -quantity, { type: 'variant_removed', review: 'variant_removed' })
  }
  const reports = async () => [
    await sum(),
    await byOrder(db, key, all),
    await byChannel(db, key, all),
    await byProduct(db, key, all),
    await stockValue(db, key),
    await allMovements(db, key, all, page),
  ]
  await fill(1)
  const alone = await reports()
  key = { ...FIRST, shopId: 'other' }
  await openShop()
  await fill(2)
  key = FIRST
  assert.deepEqual(await reports(), alone)
})

test('all movements, the newest first, without readings that found no difference', async () => {
  await buy('a', 5, 500)
  await add('a', 0, { type: 'recount', isReading: true })
  const id = await sell([{ variantId: 'a', quantity: 1 }])
  const rows = await allMovements(database.db, key, all, page)
  assert.deepEqual(
    rows.map((r) => [r.type, r.quantity, r.title, r.sku, r.orderId]),
    [
      ['sale', -1, 'Shirt / a', 'sku-a', id],
      ['purchase', 5, 'Shirt / a', 'sku-a', null],
    ],
  )
  assert.equal((await allMovements(database.db, key, { ...all, to: '2026-01-02' }, page)).length, 0)
})

test('units given back without a cancellation count as unknown, not as free', async () => {
  await buy('a', 5, 500)
  const id = await sell([{ variantId: 'a', quantity: 2 }])
  await add('a', 1, { type: 'sale_returned', orderId: id })
  const { costMinor, unknownUnits } = await sum()
  assert.deepEqual([costMinor, unknownUnits], [100, 1])
})
