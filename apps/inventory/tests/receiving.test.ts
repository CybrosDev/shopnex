import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, afterEach, before, beforeEach, test } from 'node:test'
import type { ShopnexApp } from '@shopnex/app'
import { and, asc, eq, isNull } from 'drizzle-orm'
import { Hono } from 'hono'
import { adjust, resolveOverwrite } from '../src/adjustments'
import { buildApp } from '../src/app'
import { parseCsv } from '../src/csv'
import { type ShopKey, withShop } from '../src/db'
import { GIVE_UP_MS, SETTLE_MS, checkDrift, openDrifts } from '../src/drift'
import { processInbox, receive as receiveEvent } from '../src/inbox'
import { balance } from '../src/ledger'
import { pushDue } from '../src/outbox'
import { createPurchaseOrder, saveLine, saveSupplier, setStatus } from '../src/purchasing'
import { receiptsOf, receive, retryLine, reverseLine, spreadExtra } from '../src/receiving'
import {
  costLayers,
  drifts,
  layerAllocations,
  movements,
  outbox,
  purchaseOrderLines,
  purchaseOrders,
  receipts,
  users,
  variants,
} from '../src/schema'
import { setUp } from '../src/sync'
import { text } from '../src/text'
import { costingFailures, testDatabase } from './db'
import { product } from './fake-shop'
import { liveStore } from './live-store'

let database: Awaited<ReturnType<typeof testDatabase>>
const failures = costingFailures()
before(async () => void (database = await testDatabase()))
beforeEach(() => database.reset())
afterEach(() => assert.deepEqual(failures(), []))
after(() => database.close())

const APP = 'https://inventory.example.com'
const V = '00000000-0000-4000-8000-000000000001'
const W = '00000000-0000-4000-8000-000000000002'
const userId = 'u1'
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000)

/** A shop that is set up, with an order for 50 of V at 5.00 */
async function ready({ stock = 10 as number | null, more = [] as { variantId: string; quantity: number }[] } = {}) {
  const { db } = database
  const store = liveStore({
    products: [
      product({ id: 'p', title: 'Shirt', variants: [{ id: V, title: 'M', inventoryQuantity: stock }] }),
      product({ id: 'q', title: 'Mug', variants: [{ id: W, title: 'Red' }] }),
    ],
  })
  await setUp(db, store.shop, APP)
  store.clock.at = new Date(+store.clock.at + 60_000)
  const key: ShopKey = { instance: store.shop.instance, shopId: store.shop.shopId }
  const poId = await withShop(db, key, async (tx) => {
    const supplier = await saveSupplier(tx, key, { name: 'Karachi Textiles' })
    const { id } = await createPurchaseOrder(tx, key, { requestId: randomUUID(), supplierId: supplier.id, userId })
    for (const line of [{ variantId: V, quantity: 50 }, ...more])
      await saveLine(tx, key, id, { ...line, unitCostMinor: 500 })
    await setStatus(tx, key, id, 'ordered')
    return id
  })
  const poLines = () =>
    db
      .select()
      .from(purchaseOrderLines)
      .where(eq(purchaseOrderLines.purchaseOrderId, poId))
      .orderBy(asc(purchaseOrderLines.position))
  const lineIds = (await poLines()).map((l) => l.id)
  const states = async () => (await receiptsOf(db, key, poId)).flatMap((r) => r.lines)
  return {
    ...store,
    key,
    poId,
    lineIds,
    states,
    /** Receives units of V, or of each line */
    receive: (quantity: number | number[], input: Partial<Parameters<typeof receive>[2]> = {}) =>
      receive(db, store.shop, {
        requestId: randomUUID(),
        purchaseOrderId: poId,
        lines: [quantity].flat().map((q, i) => ({ lineId: lineIds[i]!, quantity: q })),
        freightMinor: 0,
        dutyMinor: 0,
        otherMinor: 0,
        startTracking: [],
        allowMore: false,
        userId,
        ...input,
      }),
    /** Reverses the first line that arrived */
    reverse: async () => reverseLine(db, store.shop, { receiptLineId: (await states())[0]!.id, userId }),
    send: () => pushDue(db, async () => store.shop, later(1)),
    async deliver() {
      for (const event of store.sent.splice(0)) await receiveEvent(db, key, event)
      await processInbox(db)
    },
    pass: (ms = 60_000) => void (store.clock.at = new Date(+store.clock.at + ms)),
    check: () => checkDrift(db, store.shop, store.clock.at),
    order: async () => {
      const [{ status } = { status: null }] = await db.select().from(purchaseOrders).where(eq(purchaseOrders.id, poId))
      return [status, ...(await poLines()).map((l) => l.received)]
    },
    ledger: (variantId = V) => withShop(db, key, (tx) => balance(tx, key, variantId)),
    entries: (type: 'purchase' | 'purchase_reversed' | 'correction' | 'sale') =>
      db.select().from(movements).where(eq(movements.type, type)).orderBy(asc(movements.seq)),
    /** What each movement took: units and cost */
    taken: async (movementId: string) =>
      (
        await db
          .select()
          .from(layerAllocations)
          .where(eq(layerAllocations.movementId, movementId))
          .orderBy(asc(layerAllocations.seq))
      ).map((a) => [a.quantity, a.costMinor]),
    layers: async () =>
      (await db.select().from(costLayers).where(eq(costLayers.variantId, V)).orderBy(asc(costLayers.seq))).map((l) => [
        l.remaining,
        l.remainingMinor,
      ]),
  }
}
const conflict = (message: string | RegExp) => ({ name: 'PurchasingError', status: 409, message })

test('freight is split by value and adds up', () => {
  const of = (...lines: [number, number][]) => lines.map(([quantity, goodsMinor]) => ({ quantity, goodsMinor }))
  assert.deepEqual(spreadExtra(100, of([1, 200], [1, 100])), [67, 33])
  assert.deepEqual(spreadExtra(10, of([1, 0], [3, 0])), [3, 7])
  assert.deepEqual(spreadExtra(100, of([1, 100], [5, 0])), [100, 0])
})

test('receive 30 of 50: store +30, partly received, layer cost = goods + freight', async () => {
  const s = await ready()
  const { at } = s.clock
  const { receiptId } = await s.receive(30, { freightMinor: 301, dutyMinor: 200, note: 'Box 1' })
  assert.deepEqual([s.stockOf(V), await s.ledger()], [40, 40])
  assert.deepEqual(await s.order(), ['partly_received', 30])
  const [purchase] = await s.entries('purchase')
  assert.deepEqual([purchase!.quantity, purchase!.inCostMinor, purchase!.currency], [30, 15_501, 'USD'])
  assert.deepEqual(purchase!.liveAt, at)
  assert.deepEqual((await s.layers()).at(-1), [30, 15_501])
  const [receipt] = await receiptsOf(database.db, s.key, s.poId)
  assert.deepEqual([receipt!.id, receipt!.note, receipt!.lines[0]!.state], [receiptId, 'Box 1', 'received'])
  // Its own webhook adds nothing
  await s.deliver()
  assert.equal(await s.ledger(), 40)
  await s.receive(20)
  assert.deepEqual([s.stockOf(V), await s.order()], [60, ['received', 50]])
})

test('the same requestId twice receives once', async () => {
  const s = await ready()
  const requestId = randomUUID()
  const both = await Promise.all([s.receive(30, { requestId }), s.receive(30, { requestId })])
  assert.deepEqual(both, [{ receiptId: requestId }, { receiptId: requestId }])
  assert.deepEqual([s.stockOf(V), await s.ledger(), await s.order()], [40, 40, ['partly_received', 30]])
  // Corrected and sent again: it must not look as if these numbers were saved
  for (const changed of [s.receive(20, { requestId }), s.receive(30, { requestId, freightMinor: 5 })])
    await assert.rejects(changed, conflict(text.adjust.alreadySent))
})

test('two people receiving the last 20 at once: the second is refused without allowMore', async () => {
  const s = await ready()
  await s.receive(30)
  const [first, second] = await Promise.allSettled([s.receive(20), s.receive(20)])
  assert.deepEqual([first.status, second.status], ['fulfilled', 'rejected'])
  assert.deepEqual([s.stockOf(V), await s.order()], [60, ['received', 50]])
})

test('more than ordered needs allowMore', async () => {
  const s = await ready()
  await assert.rejects(s.receive(51), conflict(/Shirt \/ M/))
  assert.equal(await database.db.$count(receipts), 0)
  await s.receive(51, { allowMore: true })
  assert.deepEqual([s.stockOf(V), await s.order()], [61, ['received', 51]])
  await assert.rejects(s.receive(1), conflict(/Shirt \/ M/))
  await s.receive(1, { allowMore: true })
  assert.equal(s.stockOf(V), 62)
})

test('a draft and a cancelled order receive nothing', async () => {
  const s = await ready()
  for (const status of ['draft', 'cancelled'] as const) {
    await database.db.update(purchaseOrders).set({ status })
    await assert.rejects(s.receive(1, { allowMore: true }), conflict(text.receiving.notOpen[status]))
  }
  assert.equal(s.stockOf(V), 10)
})

test('an untracked variant needs to be in startTracking', async () => {
  const s = await ready({ stock: null })
  await assert.rejects(s.receive(30), conflict(/Shirt \/ M/))
  await s.receive(30, { startTracking: [V] })
  await s.deliver()
  assert.deepEqual([s.stockOf(V), await s.ledger()], [30, 30])
  const [row] = await database.db.select().from(variants).where(eq(variants.variantId, V))
  assert.deepEqual([row!.tracked, row!.liveQuantity], [true, 30])
  assert.deepEqual(await s.layers(), [[30, 15_000]])
})

for (const news of ['answer', 'webhook', 'answer, with stock that was counted meanwhile'] as const)
  test(`an order from before the start of counting explains no loss after it: ${news} first`, async () => {
    const s = await ready({ stock: null })
    s.sell([V, 2])
    await s.deliver()
    s.pass(10 * 24 * 3_600_000)
    const before = news.includes('meanwhile') ? 10 : 0
    // Its event comes after the answer to the receipt
    if (before) s.edit(V, before)
    if (news === 'webhook') s.hooks.failNext('after')
    await s.receive(30, { startTracking: [V] })
    await s.deliver()
    await s.send()
    assert.deepEqual([s.stockOf(V), await s.ledger()], [before + 30, before + 30])
    s.pass(5 * 24 * 3_600_000)
    s.setStock(V, before + 28)
    await s.check()
    s.pass(SETTLE_MS)
    await s.check()
    assert.equal((await s.entries('sale')).length, 0)
    assert.deepEqual(
      (await openDrifts(database.db, s.key)).map((d) => d.difference),
      [-2],
    )
  })

test('the store is down: the receipt is saved, and pushed later exactly once', async () => {
  const s = await ready({ more: [{ variantId: W, quantity: 5 }] })
  // It applied the first line, but its answer is lost
  s.hooks.failNext('after')
  await s.receive([30, 5])
  assert.deepEqual([s.stockOf(V), s.stockOf(W)], [40, 10])
  assert.deepEqual(
    (await s.states()).map((l) => l.state),
    ['waiting', 'waiting'],
  )
  // Nobody knows yet whether the store has the units
  await assert.rejects(s.reverse(), conflict(text.receiving.stillWaiting))
  s.pass()
  await Promise.all([s.send(), s.send()])
  assert.deepEqual([s.stockOf(V), s.stockOf(W), await s.ledger(), await s.ledger(W)], [40, 15, 40, 15])
  assert.deepEqual(
    (await s.states()).map((l) => l.state),
    ['received', 'received'],
  )
})

test('a drift check while a receipt waits reports nothing', async () => {
  const s = await ready()
  s.hooks.failNext('after')
  await s.receive(30)
  for (const wait of [0, SETTLE_MS, GIVE_UP_MS]) {
    s.pass(wait)
    await s.check()
  }
  assert.equal(await database.db.$count(drifts), 0)
  await s.send()
  await s.check()
  assert.deepEqual([await s.ledger(), await database.db.$count(drifts)], [40, 0])
  // And while a reversal does
  s.hooks.failNext('after')
  assert.deepEqual(await s.reverse(), { status: 'pending' })
  assert.equal((await s.states())[0]!.state, 'reversing')
  s.pass(GIVE_UP_MS)
  await s.check()
  await s.send()
  s.pass(SETTLE_MS)
  await s.check()
  assert.deepEqual([s.stockOf(V), await s.ledger(), await database.db.$count(drifts)], [10, 10, 0])
  assert.equal((await s.entries('correction')).length, 0)
})

test('a variant deleted meanwhile: shown as refused, and can be reversed', async () => {
  const s = await ready()
  s.remove('p')
  await s.receive(30)
  const [line] = await s.states()
  assert.deepEqual([line!.state, line!.refusal], ['refused', 'NOT_FOUND'])
  const requests = () => s.calls.filter((c) => c.path.includes(V)).length
  const again = { receiptLineId: line!.id, userId }
  assert.deepEqual(await retryLine(database.db, s.shop, again), { status: 'refused', refusal: 'NOT_FOUND' })
  const sent = requests()
  const both = await Promise.all([s.reverse(), s.reverse()])
  assert.deepEqual(both, [{ status: 'done' }, { status: 'done' }])
  assert.deepEqual([requests(), (await s.states())[0]!.state], [sent, 'reversed'])
  assert.deepEqual([await s.ledger(), await s.order()], [10, ['ordered', 0]])
  assert.deepEqual((await s.layers()).at(-1), [0, 0])
  await assert.rejects(retryLine(database.db, s.shop, again), conflict(text.receiving.settled))
})

test('a refused line is sent again once the cause is gone', async () => {
  const s = await ready()
  // Staff stopped counting it, which we have yet to hear
  s.setStock(V, null)
  await s.receive(30)
  assert.equal((await s.states())[0]!.refusal, 'NOT_TRACKED')
  s.setStock(V, 10)
  const again = { receiptLineId: (await s.states())[0]!.id, userId }
  await Promise.all([1, 2].map(() => retryLine(database.db, s.shop, again)))
  assert.deepEqual([s.stockOf(V), await s.ledger(), (await s.states())[0]!.state], [40, 40, 'received'])
})

test('reverse returns stock, cost and the order’s received count; refused once a unit is sold', async () => {
  const s = await ready()
  await s.receive(30, { freightMinor: 300 })
  s.pass()
  // A double click, and two people at once
  assert.deepEqual(await Promise.all([s.reverse(), s.reverse()]), [{ status: 'done' }, { status: 'done' }])
  assert.deepEqual(await s.reverse(), { status: 'done' })
  assert.deepEqual([s.stockOf(V), await s.ledger(), await s.order()], [10, 10, ['ordered', 0]])
  const [purchase] = await s.entries('purchase')
  const [reversal, ...none] = await s.entries('purchase_reversed')
  assert.deepEqual([reversal!.quantity, reversal!.correctsId, none.length], [-30, purchase!.id, 0])
  assert.deepEqual(await s.taken(reversal!.id), [[30, 15_300]])
  await s.deliver()
  assert.equal(await s.ledger(), 10)

  await database.db.delete(receipts)
  await s.receive(30)
  // The 10 of before, and one of these
  s.sell([V, 11])
  await s.deliver()
  await assert.rejects(s.reverse(), conflict(/^Some of these units were already sold/))
  assert.equal(s.stockOf(V), 29)
})

test('units sold while a reversal waits: the sale takes other stock, and the whole cost is taken back', async () => {
  const s = await ready({ stock: 0 })
  await s.receive(30)
  const [line] = await s.states()
  await s.receive(20, { freightMinor: 2000 })
  s.hooks.failNext('before')
  const reversed = await reverseLine(database.db, s.shop, { receiptLineId: line!.id, userId })
  assert.deepEqual(reversed, { status: 'pending' })
  // 3 are sold, which the ledger takes from the oldest: the units that go back
  s.pass()
  s.sell([V, 3])
  await s.deliver()
  const [sale] = await s.entries('sale')
  assert.deepEqual(await s.taken(sale!.id), [[3, 1500]])
  await s.send()
  const [reversal] = await s.entries('purchase_reversed')
  assert.deepEqual(await s.taken(reversal!.id), [[30, 15_000]])
  assert.deepEqual(await s.taken(sale!.id), [[3, 1800]])
  assert.deepEqual((await s.layers()).slice(-2), [
    [0, 0],
    [17, 10_200],
  ])
  assert.deepEqual([s.stockOf(V), await s.ledger(), await s.order()], [17, 17, ['partly_received', 20]])
})

test('a webhook of our change stands for its lost answer: the change is done, once, and not sent again', async () => {
  const s = await ready()
  const requests = () => s.calls.filter((c) => c.path.includes(V)).length
  const change = { variantId: V, quantity: -2, reason: 'damaged', userId } as const
  const changes = [
    () => adjust(database.db, s.shop, { ...change, requestId: randomUUID() }),
    () => s.receive(30),
    () => s.reverse(),
  ]
  const expected = [
    [8, 'ordered', 0],
    [38, 'partly_received', 30],
    [8, 'ordered', 0],
  ]
  for (const [i, send] of changes.entries()) {
    s.pass()
    s.hooks.failNext('after')
    await send()
    await s.deliver()
    const [units, ...order] = expected[i]!
    assert.deepEqual([s.stockOf(V), await s.ledger(), await s.order()], [units, units, order])
    assert.equal(await database.db.$count(outbox, eq(outbox.status, 'pending')), 0)
    const [sent, entries] = [requests(), await database.db.$count(movements)]
    await s.send()
    assert.deepEqual([requests(), await database.db.$count(movements)], [sent, entries])
  }
  assert.equal((await s.states())[0]!.state, 'reversed')

  // The webhook overtakes the answer
  const { admin } = s.shop
  const request = admin.fetch
  admin.fetch = async (path, init) => {
    const answer = await request(path, init)
    await s.deliver()
    return answer
  }
  s.pass()
  assert.deepEqual(await changes[0]!(), { status: 'done' })
  assert.deepEqual([s.stockOf(V), await s.ledger()], [6, 6])
})

test('a receipt that an old form undid and staff restored keeps its cost, and can be reversed', async () => {
  const s = await ready()
  await database.db.update(costLayers).set({ totalMinor: 3000, remainingMinor: 3000 })
  await s.receive(30)
  await s.deliver()
  s.pass()
  s.edit(V, 10)
  await s.deliver()
  const [edit] = await database.db.select().from(movements).where(eq(movements.review, 'possible_overwrite'))
  s.pass()
  assert.deepEqual(await resolveOverwrite(database.db, s.shop, edit!.id, 'restore', userId), { status: 'done' })
  assert.deepEqual(await s.layers(), [
    [10, 3000],
    [30, 15_000],
  ])
  s.pass()
  assert.deepEqual(await s.reverse(), { status: 'done' })
  assert.deepEqual([s.stockOf(V), await s.ledger(), await s.order()], [10, 10, ['ordered', 0]])
  assert.deepEqual(await s.layers(), [
    [10, 3000],
    [0, 0],
  ])
})

test('a reversal that the store refuses leaves the line received, and says why', async () => {
  const s = await ready()
  await s.receive(30)
  // Sold, but we have yet to hear of it
  s.sell([V, 35])
  assert.deepEqual(await s.reverse(), { status: 'refused', refusal: 'INSUFFICIENT_STOCK', available: 5 })
  const [line] = await s.states()
  assert.deepEqual(
    [line!.state, line!.refusal, await s.order()],
    ['received', 'INSUFFICIENT_STOCK', ['partly_received', 30]],
  )
  assert.equal((await s.entries('purchase_reversed')).length, 0)
})

test('a line whose cost is not known yet is reversed later', async () => {
  const s = await ready()
  await s.receive(30)
  await database.db.update(movements).set({ costed: false }).where(eq(movements.type, 'purchase'))
  await assert.rejects(s.reverse(), conflict(text.receiving.tryLater))
})

test('a receipt of only zero quantities is refused', async () => {
  const s = await ready({ more: [{ variantId: W, quantity: 5 }] })
  for (const lines of [[], [0], [0, 0]]) await assert.rejects(s.receive(lines), { status: 400 })
  for (const lines of [[-1], [1.5], [0, -2]]) await assert.rejects(s.receive(lines), { status: 400 })
  assert.equal(await database.db.$count(receipts), 0)
  await s.receive([0, 5])
  assert.deepEqual([s.stockOf(V), s.stockOf(W)], [10, 15])
})

test('what belongs to another shop is not found', async () => {
  const s = await ready()
  await s.receive(30)
  const [line] = await s.states()
  const other = { ...s.shop, shopId: 'other' }
  const input = { receiptLineId: line!.id, userId }
  for (const act of [reverseLine, retryLine]) await assert.rejects(act(database.db, other, input), { status: 404 })
  assert.deepEqual(await receiptsOf(database.db, { ...s.key, shopId: 'other' }, s.poId), [])
  assert.equal(s.stockOf(V), 40)
})

test('the screens: receive, see why a line was refused, reverse it', async () => {
  const s = await ready()
  const { db } = database
  await db.insert(users).values({ ...s.key, userId, name: 'Ayesha' })
  const authenticate = async () => ({ ...s.shop, userId })
  const app = buildApp({ shopnex: { routes: new Hono(), authenticate } as unknown as ShopnexApp, db, appUrl: APP })
  const page = async (path: string) => (await app.request(path)).text()
  const post = async (path: string, body: object = {}) => {
    const response = await app.request(path, { method: 'POST', body: JSON.stringify(body) })
    return { status: response.status, ...((await response.json()) as { error?: string; open?: string }) }
  }
  const here = `/purchase-orders/${s.poId}`
  const form = await page(`${here}/receive`)
  assert.ok(form.includes(`name="qty.${s.lineIds[0]}"`))
  const requestId = /name="requestId" value="([^"]+)"/.exec(form)![1]
  const body = { requestId, [`qty.${s.lineIds[0]}`]: '30', freight: '1,200', duty: '', other: '', allowMore: false }
  assert.equal((await post(`/api${here}/receive`, { ...body, freight: '1,2' })).status, 400)

  s.remove('p')
  assert.equal((await post(`/api${here}/receive`, body)).open, here)
  // 30 at 5.00 and 1,200.00 of freight: 45.00 each
  const order = await page(here)
  assert.match(order, /\$1,200\.00/)
  assert.match(order, /\$45\.00/)
  const why = text.receiving.refused.NOT_FOUND
  assert.ok(order.includes(why))
  const overview = await page('/')
  assert.ok(overview.includes(why) && overview.includes(`href="${here}"`))
  assert.ok((await page(`/stock/${V}`)).includes(text.variant.refused))
  // The reports say the same as the item's page, in both forms
  const report = await page('/reports?view=movements')
  assert.ok(report.includes(text.variant.refused) && report.includes(`href="${here}"`))
  const refused = parseCsv(await page('/export/movements.csv')).filter((row) => row.includes(text.variant.refused))
  assert.deepEqual(
    refused.map((row) => row.slice(-3)),
    [['30', text.variant.refused, 'PO-0001 · Karachi Textiles · Ayesha']],
  )

  for (const id of ['nope', randomUUID()]) assert.equal((await post(`/api/receipt-lines/${id}/reverse`)).status, 404)
  const [line] = await s.states()
  assert.equal((await post(`/api/receipt-lines/${line!.id}/retry`)).error, why)
  assert.equal((await post(`/api/receipt-lines/${line!.id}/reverse`)).status, 200)
  assert.ok(!(await page('/')).includes(why))
  const history = await page(`/stock/${V}`)
  assert.ok(history.includes('Received') && history.includes('Receipt reversed') && history.includes('PO-0001'))
  assert.equal(
    (
      await db
        .select()
        .from(movements)
        .where(and(eq(movements.type, 'purchase'), isNull(movements.liveAt)))
    ).length,
    1,
  )
})
