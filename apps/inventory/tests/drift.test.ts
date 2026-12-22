import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, beforeEach, test } from 'node:test'
import { and, asc, eq } from 'drizzle-orm'
import { ShopnexError } from '@shopnex/app'
import { type ShopKey, withShop } from '../src/db'
import { GIVE_UP_MS, SETTLE_MS, acceptDrift, checkDrift, driftTimer, openDrifts } from '../src/drift'
import type { StoreEvent } from '../src/events'
import { processInbox, receive } from '../src/inbox'
import { balance } from '../src/ledger'
import { drifts, inbox, movements, orders, outbox, shops, variants } from '../src/schema'
import { ensureWebhook } from '../src/sync'
import { testDatabase } from './db'
import { liveStore } from './live-store'

let database: Awaited<ReturnType<typeof testDatabase>>
before(async () => void (database = await testDatabase()))
beforeEach(() => database.reset())
after(() => database.close())

type Row = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any -- the store's loosely typed JSON
const t = (seconds: number) => new Date(Date.UTC(2026, 0, 1) + seconds * 1000)
const APP = 'https://inventory.example.com'
const MINUTE = 60
const HOUR = 3600
const SETTLED = SETTLE_MS / 1000
const GIVEN_UP = GIVE_UP_MS / 1000

const setState = (key: ShopKey, syncState: 'syncing' | 'ready') =>
  withShop(database.db, key, (tx) =>
    tx
      .update(shops)
      .set({ syncState })
      .where(and(eq(shops.instance, key.instance), eq(shops.shopId, key.shopId))),
  )

/** A ready shop whose variants, all of product p1, were opened by a first check at 0. No event has been delivered */
async function open(stock: Record<string, number | null>, shopId = 'default') {
  const store = liveStore({ shopId })
  const key: ShopKey = { instance: store.shop.instance, shopId }
  await setState(key, 'ready')
  const check = (seconds: number) => {
    store.clock.at = t(seconds)
    return checkDrift(database.db, store.shop, t(seconds))
  }
  store.create('p1', stock)
  await check(0)
  store.sent.length = 0
  return {
    ...store,
    key,
    check,
    /** Runs an action of the store at a time, and gives the events that it sent */
    during: (seconds: number, action: () => unknown): StoreEvent[] => {
      store.clock.at = t(seconds)
      action()
      return store.sent.splice(0)
    },
    deliver: async (...events: StoreEvent[]) => {
      for (const event of events) await receive(database.db, key, event)
      await processInbox(database.db)
    },
    bal: (variantId = 'v1') => withShop(database.db, key, (tx) => balance(tx, key, variantId)),
    all: (variantId = 'v1') =>
      database.db
        .select()
        .from(movements)
        .where(
          and(
            eq(movements.instance, key.instance),
            eq(movements.shopId, key.shopId),
            eq(movements.variantId, variantId),
          ),
        )
        .orderBy(asc(movements.liveAt), asc(movements.seq)),
    async rows(variantId = 'v1') {
      return (await this.all(variantId)).map((m) => [m.type, m.quantity])
    },
    drift: async () => (await database.db.select().from(drifts).where(eq(drifts.shopId, shopId)))[0],
    variant: async (variantId = 'v1') =>
      (
        await database.db
          .select()
          .from(variants)
          .where(and(eq(variants.shopId, shopId), eq(variants.variantId, variantId)))
      )[0],
    accept: (variantId = 'v1') =>
      withShop(database.db, key, (tx) =>
        acceptDrift(tx, key, variantId, { reason: 'damaged', note: 'Fell', userId: 'u1' }),
      ),
  }
}
const stockOnly = (events: StoreEvent[]) => events.filter((e) => e.type === 'inventory.updated')
const orderOnly = (events: StoreEvent[]) => events.filter((e) => e.type.startsWith('order.'))

test('no difference leaves no row and posts nothing', async () => {
  const s = await open({ v1: 10 })
  await s.deliver(...s.during(10, () => s.sell(['v1', 2])))
  await s.check(HOUR)
  await s.check(2 * HOUR)
  assert.equal(await s.drift(), undefined)
  assert.deepEqual(await s.rows(), [
    ['opening', 10],
    ['sale', -2],
  ])
})

test('a difference is hidden at 4 minutes and listed at 5', async () => {
  const s = await open({ v1: 10 })
  s.setStock('v1', 7)
  await s.check(HOUR)
  assert.equal((await s.drift())?.difference, -3)
  await s.check(HOUR + 4 * MINUTE)
  assert.deepEqual(await openDrifts(database.db, s.key), [])
  await s.check(HOUR + SETTLED)
  const [listed, ...rest] = await openDrifts(database.db, s.key)
  assert.deepEqual(
    [listed?.variantId, listed?.difference, listed?.liveQuantity, listed?.firstSeenAt, listed?.readAt, rest.length],
    ['v1', -3, 7, t(HOUR), t(HOUR + SETTLED), 0],
  )
  assert.equal(await s.bal(), 10)
  assert.equal((await s.variant())?.liveQuantity, 7)
  // Gone by itself
  s.setStock('v1', 10)
  await s.check(2 * HOUR)
  assert.equal(await s.drift(), undefined)
  assert.equal((await s.all()).length, 1)
})

test('a lost stock event of a known order becomes its sale; arriving late, it only links', async () => {
  const s = await open({ v1: 10 })
  // One variant on two lines: one sale of 3
  const events = s.during(100, () => s.sell(['v1', 1], ['v1', 2]))
  await s.deliver(...orderOnly(events))
  await s.check(HOUR)
  assert.equal(await s.bal(), 10)
  await s.check(HOUR + SETTLED)
  const [, sale] = await s.all()
  const placed = s.orders[0]!
  assert.deepEqual(
    [sale?.type, sale?.quantity, sale?.source, sale?.orderId, sale?.liveAt, sale?.isReading],
    ['sale', -3, `recovered:${placed.id}:v1`, placed.id, orderOnly(events)[0]!.at, false],
  )
  assert.equal(await s.bal(), 7)
  assert.equal(await s.drift(), undefined)

  const [late] = stockOnly(events)
  await s.deliver(late!)
  assert.equal(await s.bal(), 7)
  assert.deepEqual(
    (await s.all()).map((m) => m.eventId),
    [null, late!.id],
  )
})

test('orders the app never heard of are fetched first, once, for 48 hours back, without customer data', async () => {
  const s = await open({ v1: 10, v2: 10 })
  const day = 24 * HOUR
  s.during(day, () => s.sell(['v2', 9]))
  s.setStock('v2', 10) // in the store's list only: too long ago
  // No day without a check: that would be a gap
  await s.check(4 * day - 3 * HOUR)
  const known = s.during(4 * day - 2 * HOUR, () => s.sell(['v1', 5]))
  await s.deliver(...known)
  s.during(4 * day - HOUR, () => s.sell(['v1', 2], ['v2', 1]))
  s.during(4 * day - 0.5 * HOUR, () => s.sell(['v2', 3]))
  s.calls.length = 0
  await s.check(4 * day)
  assert.ok(!s.calls.some((c) => c.path.startsWith('/orders')), 'nothing to explain yet')
  await s.check(4 * day + SETTLED)
  const asked = s.calls.filter((c) => c.path.startsWith('/orders')).map((c) => c.path.replace(/\?.*/, ''))
  assert.deepEqual(asked.sort(), ['/orders', ...[2, 3].map((i) => `/orders/${s.orders[i]!.id}`)].sort())
  assert.deepEqual([await s.bal('v1'), await s.bal('v2')], [3, 6])
  // Of v2, both orders together make the difference
  assert.deepEqual(
    (await s.all('v2')).map((m) => [m.type, m.quantity, m.orderId]),
    [
      ['opening', 10, null],
      ['sale', -1, s.orders[2]!.id],
      ['sale', -3, s.orders[3]!.id],
    ],
  )
  const kept = JSON.stringify([await database.db.select().from(orders), await database.db.select().from(inbox)])
  assert.ok(!kept.includes('buyer@example.com'))
  // Their events, late, change nothing
  await s.check(4 * day + HOUR)
  assert.equal(await s.drift(), undefined)
})

test('reads on past a full page of recent orders, and past an order deleted meanwhile', async () => {
  const s = await open({ v1: 500 })
  for (let i = 0; i < 101; i++) s.during(HOUR + i * 20, () => s.sell(['v1', 1]))
  s.setStock('v1', 498)
  const gone = s.orders[60]!
  const { api } = s.shop.admin
  const get = api.get as unknown as (path: string, init?: { params?: { path?: { id?: string } } }) => Promise<unknown>
  api.get = (async (path: string, init?: { params?: { path?: { id?: string } } }) => {
    if (init?.params?.path?.id === gone.id) throw new ShopnexError(404, 'Order not found')
    return get(path, init)
  }) as never
  await s.check(4 * HOUR)
  await s.check(4 * HOUR + SETTLED)
  assert.equal((await database.db.select().from(orders)).length, 100)
})

test('only orders since the last reading can explain a difference, the earliest of equals', async () => {
  const s = await open({ v1: 10 })
  await s.deliver(...orderOnly(s.during(10, () => s.sell(['v1', 1]))))
  // Counted again since: a reading, though without a difference for the ledger to add
  s.setStock('v1', 11)
  await s.deliver(...stockOnly(s.during(20, () => s.edit('v1', 10))))
  assert.deepEqual((await s.rows()).at(-1), ['store_edit', 0])
  await s.deliver(...orderOnly(s.during(30, () => s.sell(['v1', 1]))))
  await s.deliver(...orderOnly(s.during(60, () => s.sell(['v1', 1]))))
  s.setStock('v1', 9)
  await s.check(HOUR)
  await s.check(HOUR + SETTLED)
  assert.equal(await s.bal(), 9)
  assert.equal((await s.all()).at(-1)!.orderId, s.orders[1]!.id)
})

test('an order placed after the read explains nothing in it', async () => {
  const s = await open({ v1: 10 })
  s.setStock('v1', 9)
  await s.check(HOUR)
  const { admin } = s.shop
  const real = admin.fetch
  admin.fetch = async (path, init) => {
    const answer = await real(path, init)
    await s.deliver(...orderOnly(s.during(HOUR + SETTLED + 5, () => s.sell(['v1', 1]))))
    return answer
  }
  await s.check(HOUR + SETTLED)
  assert.deepEqual(await s.rows(), [['opening', 10]])
  assert.equal((await s.drift())?.difference, -1)
})

test('an order that was cancelled and restocked does not explain a difference that others do', async () => {
  for (const quantities of [[1], [1, 2]]) {
    await database.reset()
    const s = await open({ v1: 10 })
    s.during(100, () => s.cancel(s.sell(['v1', 1])))
    for (const [i, quantity] of quantities.entries()) s.during(200 + i * 100, () => s.sell(['v1', quantity]))
    await s.check(HOUR)
    await s.check(HOUR + SETTLED)
    const sales = (await s.all()).filter((m) => m.type === 'sale')
    assert.deepEqual(
      sales.map((m) => m.orderId),
      s.orders.slice(1).map((o) => o.id as string),
    )
    assert.equal(await s.bal(), s.stockOf('v1'))
  }
})

test('an order cancelled without restock explains its difference, alone and with others', async () => {
  for (const others of [0, 1]) {
    await database.reset()
    const s = await open({ v1: 10 })
    s.during(100, () => s.cancel(s.sell(['v1', 2]), false))
    if (others) s.during(200, () => s.sell(['v1', 1]))
    await s.check(HOUR)
    await s.check(HOUR + SETTLED)
    assert.deepEqual((await s.rows()).slice(1), [['sale', -2], ...(others ? [['sale', -1]] : [])])
  }
})

test('an order cancelled only after the read counts as sold', async () => {
  const s = await open({ v1: 10 })
  const placed = s.during(100, () => s.sell(['v1', 1]))
  await s.check(HOUR)
  const { admin } = s.shop
  const real = admin.fetch
  admin.fetch = async (path, init) => {
    const answer = await real(path, init)
    s.during(HOUR + SETTLED + 5, () => s.cancel(s.orders[0]))
    s.during(150, () => s.sell(['v1', 1])) // its stock event is lost too, and it is later
    return answer
  }
  await s.check(HOUR + SETTLED)
  assert.equal((await s.all()).at(-1)!.orderId, (orderOnly(placed)[0]!.data as { id: string }).id)
})

test('orders from before the last reading are not fetched', async () => {
  const s = await open({ v1: 10, v2: 10 })
  for (let i = 0; i < 5; i++) s.during(100 + i, () => s.sell(['v1', 1]))
  // Both are read again, v2 first: the oldest of the two counts
  await s.deliver(...stockOnly(s.during(1000, () => s.edit('v2', 9))))
  s.during(1500, () => s.sell(['v2', 1]))
  await s.deliver(...stockOnly(s.during(2000, () => s.edit('v1', 9))))
  s.during(3000, () => s.sell(['v1', 1]))
  s.calls.length = 0
  await s.check(HOUR)
  await s.check(HOUR + SETTLED)
  const asked = s.calls.map((c) => c.path).filter((path) => path.startsWith('/orders/'))
  assert.deepEqual(asked.sort(), [5, 6].map((i) => `/orders/${s.orders[i]!.id}`).sort())
  assert.deepEqual([await s.bal('v1'), await s.bal('v2')], [8, 8])
})

test('after a gap, what changed of known orders is read again once, and refunds whatever our newest news', async () => {
  const s = await open({ v1: 10 })
  for (let i = 0; i < 3; i++) await s.deliver(...s.during(100 + i, () => s.sell(['v1', 1])))
  const [refunded, cancelled, newer] = s.orders as [Row, Row, Row]
  const lost = [
    { id: 'r1', kind: 'refund', status: 'success', amountCents: 300 },
    { id: 'r2', kind: 'refund', status: 'pending', amountCents: 500 },
  ]
  for (const o of [refunded, newer])
    Object.assign(o, { financialStatus: 'partially_refunded', transactions: lost, updatedAt: t(200).toISOString() })
  s.during(200, () => s.cancel(cancelled, false))
  await database.db
    .update(orders)
    .set({ stateAt: t(300) })
    .where(eq(orders.orderId, newer.id))
  await s.check(HOUR)
  const state = async () =>
    (await database.db.select().from(orders).orderBy(asc(orders.placedAt))).map((o) => [
      o.financialStatus,
      o.refundedMinor,
      o.cancelledAt !== null,
    ])
  const before = ['paid', 0, false]
  assert.deepEqual(await state(), [before, before, before], 'no gap')

  // The products were read again since the last check
  await database.db.update(shops).set({ createdAt: t(0), checkedAt: t(HOUR), syncedAt: t(2 * HOUR) })
  s.calls.length = 0
  await s.check(2 * HOUR)
  // Of the last, only the refund was news
  assert.deepEqual(await state(), [
    ['partially_refunded', 300, false],
    ['paid', 0, true],
    ['paid', 300, false],
  ])
  await s.check(3 * HOUR)
  assert.equal(s.calls.filter((c) => c.path.startsWith('/orders?')).length, 1)
  // Its event, late after all, does not count twice
  const data = { ...refunded, refund: { id: 'r1', amountCents: 300 } }
  await s.deliver({ id: 'wh-late', type: 'order.refunded', at: t(200), data })
  assert.equal((await state())[0]![1], 300)
})

test('a day without a check is a gap, which stays open until every order was read', async () => {
  const s = await open({ v1: 10, v2: 10 })
  await s.deliver(...s.during(HOUR, () => s.sell(['v1', 1])))
  const [refunded] = s.orders as [Row]
  // The app was down: nothing was delivered, and nothing was subscribed or read again
  await database.db.update(shops).set({ createdAt: t(0), checkedAt: t(2 * HOUR) })
  const transactions = [{ id: 'r1', kind: 'refund', status: 'success', amountCents: 300 }]
  const updatedAt = t(3 * HOUR).toISOString()
  Object.assign(refunded, { financialStatus: 'partially_refunded', transactions, updatedAt })
  s.during(4 * HOUR, () => s.sell(['v2', 1]))
  const refundedMinor = async () =>
    (await database.db.select().from(orders).where(eq(orders.orderId, refunded.id)))[0]!.refundedMinor
  await s.check(25 * HOUR)
  assert.equal(await refundedMinor(), 0, 'checked 23 hours ago')

  await database.db.update(shops).set({ checkedAt: t(2 * HOUR) })
  let fails = true
  refuse(s, 500, (id) => fails && id === refunded.id)
  await s.check(27 * HOUR)
  assert.deepEqual([await refundedMinor(), await s.bal('v2')], [0, 9], 'the difference is explained all the same')
  fails = false
  await s.check(28 * HOUR)
  assert.equal(await refundedMinor(), 300)
})

/** Makes requests for some orders, or for the list, fail */
function refuse(s: Awaited<ReturnType<typeof open>>, status: number, fails: (id: string | undefined) => boolean) {
  const { api } = s.shop.admin
  type Get = (path: string, init?: { params?: { path?: { id?: string } } }) => Promise<unknown>
  const get = api.get as unknown as Get
  const failing: Get = async (path, init) => {
    if (path.startsWith('/orders') && fails(init?.params?.path?.id)) throw new ShopnexError(status, 'No')
    return get(path, init)
  }
  api.get = failing as never
}

test('an order that cannot be read does not hold up the others', async () => {
  const s = await open({ v1: 10, v2: 10 })
  s.during(100, () => s.sell(['v1', 1]))
  s.during(200, () => s.sell(['v2', 3]))
  refuse(s, 500, (id) => id === s.orders[1]!.id)
  await s.check(HOUR)
  await s.check(HOUR + SETTLED)
  assert.deepEqual([await s.bal('v1'), await s.bal('v2')], [9, 10])
  await s.check(HOUR + GIVEN_UP)
  assert.deepEqual((await s.rows('v2')).at(-1), ['unexplained', -3])
})

test('without the list of orders, a difference waits, but not past 26 hours', async () => {
  const s = await open({ v1: 10, v2: 10 })
  await s.deliver(...orderOnly(s.during(100, () => s.sell(['v1', 5]))))
  refuse(s, 403, (id) => !id)
  await s.check(HOUR)
  await assert.rejects(s.check(HOUR + SETTLED), /No/)
  s.setStock('v2', 9)
  await assert.rejects(s.check(HOUR + GIVEN_UP - 1), /No/)
  assert.deepEqual([await s.bal('v1'), await s.bal('v2')], [10, 10])
  await assert.rejects(s.check(HOUR + GIVEN_UP), /No/)
  assert.deepEqual([await s.bal('v1'), await s.bal('v2')], [5, 10])
  assert.equal((await s.drift())?.variantId, 'v2')
})

test('a difference first looked at again after 26 hours is still explained by its order', async () => {
  const s = await open({ v1: 10 })
  s.during(100, () => s.sell(['v1', 2]))
  await s.check(HOUR)
  await s.check(HOUR + GIVEN_UP)
  assert.deepEqual(await s.rows(), [
    ['opening', 10],
    ['sale', -2],
  ])
})

test('a fetched order is linked to the sale that came without it', async () => {
  const s = await open({ v1: 10 })
  await s.deliver(...stockOnly(s.during(100, () => s.sell(['v1', 1]))))
  s.setStock('v1', 4)
  await s.check(HOUR)
  assert.equal((await s.all()).at(-1)!.orderId, null)
  await s.check(HOUR + SETTLED)
  assert.equal((await s.all()).at(-1)!.orderId, s.orders[0]!.id)
})

test('accepting can show that a later edit undid a sale', async () => {
  const s = await open({ v1: 10 })
  s.setStock('v1', 8)
  await s.check(HOUR)
  await s.deliver(...s.during(2 * HOUR, () => s.sell(['v1', 1])))
  await s.deliver(...s.during(3 * HOUR, () => s.edit('v1', 8)))
  const review = async () => (await s.all()).find((m) => m.type === 'store_edit')!.review
  assert.equal(await review(), null)
  assert.equal(await s.accept(), true)
  assert.equal(await review(), 'possible_overwrite')
  assert.equal(await s.bal(), 8)
})

test('a product with more variants than are compared at once', async () => {
  const s = await open(Object.fromEntries(Array.from({ length: 230 }, (_, i) => [`v${i}`, 10])))
  assert.equal((await database.db.select().from(variants)).length, 230)
  for (const id of ['v0', 'v99', 'v100', 'v229']) s.setStock(id, 9)
  await s.check(HOUR)
  assert.equal((await database.db.select().from(drifts)).length, 4)
  await s.check(HOUR + GIVEN_UP)
  for (const id of ['v0', 'v99', 'v100', 'v229']) assert.equal(await s.bal(id), 9)
})

test('orders that do not add up to the difference are left alone', async () => {
  const s = await open({ v1: 10 })
  await s.deliver(...orderOnly(s.during(30, () => s.sell(['v1', 2]))))
  s.setStock('v1', 5)
  await s.check(HOUR)
  await s.check(HOUR + SETTLED)
  assert.deepEqual(await s.rows(), [['opening', 10]])
  assert.equal((await s.drift())?.difference, -5)
})

test('a difference that changes starts its time again', async () => {
  const s = await open({ v1: 10 })
  s.setStock('v1', 7)
  await s.check(HOUR)
  s.setStock('v1', 6)
  await s.check(HOUR + GIVEN_UP - 1)
  await s.check(HOUR + GIVEN_UP)
  const { difference, firstSeenAt, readAt } = (await s.drift())!
  assert.deepEqual([difference, firstSeenAt, readAt], [-4, t(HOUR + GIVEN_UP), t(HOUR + GIVEN_UP)])
  assert.equal(await s.bal(), 10)
  await s.check(HOUR + 2 * GIVEN_UP - 1)
  assert.equal(await s.bal(), 10)
  await s.check(HOUR + 2 * GIVEN_UP)
  assert.equal(await s.bal(), 6)
})

test('sales on their way at a check do not start the time again', async () => {
  const s = await open({ v1: 50 })
  s.setStock('v1', 45)
  await s.check(HOUR)
  const first = await s.drift()
  for (const [i, quantity] of [1, 2, 1].entries()) {
    const at = (3 + 4 * i) * HOUR
    const events = s.during(at - 1, () => s.sell(['v1', quantity]))
    await s.check(at)
    // Only what it saw is new
    const { difference, liveQuantity, readAt, firstSeenAt } = (await s.drift())!
    assert.deepEqual([difference, firstSeenAt], [-5, first!.firstSeenAt])
    assert.ok(readAt < t(at) && liveQuantity > s.stockOf('v1')!)
    await s.deliver(...events)
    await s.check(at + HOUR)
    assert.deepEqual((await s.drift())!.readAt, t(at + HOUR))
  }
  // Nor is a difference given up, or explained by an order, at a check that shows another
  const events = s.during(HOUR + GIVEN_UP - 1, () => s.sell(['v1', 1]))
  await s.deliver(...orderOnly(events))
  await s.check(HOUR + GIVEN_UP)
  assert.equal(await s.bal(), 46)
  await s.deliver(...events)
  await s.check(HOUR + GIVEN_UP + SETTLED)
  assert.deepEqual((await s.rows()).at(-1), ['unexplained', -5])
  assert.deepEqual([await s.bal(), await s.drift()], [40, undefined])
})

test('accepting while the last check showed another difference takes what was shown', async () => {
  const s = await open({ v1: 10 })
  s.setStock('v1', 7)
  await s.check(HOUR)
  await s.check(HOUR + SETTLED)
  const events = s.during(2 * HOUR - 1, () => s.sell(['v1', 1]))
  await s.check(2 * HOUR)
  assert.equal(await s.accept(), true)
  const posted = (await s.all()).at(-1)!
  assert.deepEqual([posted.type, posted.quantity, posted.liveAt], ['damaged', -3, t(HOUR + SETTLED)])
  await s.deliver(...events)
  assert.equal(await s.bal(), s.stockOf('v1'))
})

test('after 26 hours it is unexplained, and its event arriving afterwards leaves the balance right', async () => {
  const s = await open({ v1: 10, v2: 10 })
  const less = s.during(100, () => s.edit('v1', 4))
  const more = s.during(200, () => s.edit('v2', 13))
  await s.check(HOUR)
  await s.check(HOUR + GIVEN_UP - 1)
  assert.deepEqual([await s.bal('v1'), await s.bal('v2')], [10, 10])
  await s.check(HOUR + GIVEN_UP)
  assert.deepEqual(await s.rows('v1'), [
    ['opening', 10],
    ['unexplained', -6],
  ])
  assert.deepEqual([await s.bal('v1'), await s.bal('v2'), await s.drift()], [4, 13, undefined])
  // The same difference again is a new one: its reading is recorded too
  s.setStock('v1', 3)
  await s.check(2 * GIVEN_UP)
  await s.check(3 * GIVEN_UP)
  assert.equal(await s.bal('v1'), 3)
  await s.deliver(...less, ...more)
  assert.deepEqual([await s.bal('v1'), await s.bal('v2')], [3, 13])
})

test('a variant with a stock change on its way to the store is skipped', async () => {
  const s = await open({ v1: 10, v2: 10 })
  s.setStock('v1', 12)
  s.setStock('v2', 12)
  const id = randomUUID()
  await database.db.insert(outbox).values({ ...s.key, id, variantId: 'v1', delta: 2, kind: 'adjustment' })
  await s.check(HOUR)
  assert.equal((await s.drift())?.variantId, 'v2')
  await database.db.update(outbox).set({ status: 'done' }).where(eq(outbox.id, id))
  await s.check(2 * HOUR)
  assert.equal((await database.db.select().from(drifts)).length, 2)
})

test('a failed page read removes no variant and changes nothing', async () => {
  const s = await open({ v1: 10 })
  for (let i = 0; i < 120; i++) s.create(`p-${i}`, { [`n-${i}`]: 5 })
  const { admin } = s.shop
  const real = admin.fetch
  let page = 0
  admin.fetch = async (path, init) => (++page === 2 ? Response.json({}, { status: 500 }) : real(path, init))
  await assert.rejects(s.check(HOUR), /500/)
  assert.equal((await database.db.select().from(variants)).length, 1)
  assert.equal((await s.variant())?.removedAt, null)
  admin.fetch = real
  await s.check(HOUR)
  assert.equal((await database.db.select().from(variants)).length, 121)
})

test('accepting posts the chosen reason and clears the row', async () => {
  const s = await open({ v1: 10 })
  assert.equal(await s.accept(), false)
  s.setStock('v1', 8)
  await s.check(HOUR)
  await s.check(HOUR + SETTLED)
  assert.equal(await s.accept(), true)
  const posted = (await s.all()).at(-1)!
  assert.deepEqual(
    [posted.type, posted.quantity, posted.note, posted.userId, posted.liveAt, posted.isReading],
    ['damaged', -2, 'Fell', 'u1', t(HOUR + SETTLED), true],
  )
  assert.equal(await s.drift(), undefined)
  assert.equal(await s.accept(), false)
  // A second time for the same variant
  s.setStock('v1', 7)
  await s.check(2 * HOUR)
  assert.equal(await s.accept(), true)
  assert.equal(await s.bal(), 7)
})

test('accepting after the missing event arrived posts nothing', async () => {
  const s = await open({ v1: 10 })
  const events = s.during(100, () => s.edit('v1', 8))
  await s.check(HOUR)
  await s.check(HOUR + SETTLED)
  await s.deliver(...stockOnly(events))
  assert.equal(await s.accept(), false)
  assert.equal(await s.drift(), undefined)
  assert.deepEqual(await s.rows(), [
    ['opening', 10],
    ['store_edit', -2],
  ])
  assert.equal(await s.bal(), s.stockOf('v1'))
})

test('accepting after a newer reading explains that one', async () => {
  const s = await open({ v1: 10 })
  s.setStock('v1', 8)
  await s.check(HOUR)
  await s.deliver(...stockOnly(s.during(2 * HOUR, () => s.edit('v1', 5))))
  assert.equal(await s.accept(), true)
  assert.equal(await s.bal(), 5)
})

test('variants that began, stopped or came back without an event', async () => {
  const s = await open({ v1: 10, v2: null, v3: 4 })
  assert.deepEqual([(await s.variant('v2'))?.tracked, (await s.all('v2')).length], [false, 0])
  s.setStock('v1', null)
  s.setStock('v2', 6)
  await s.check(HOUR)
  assert.deepEqual(await s.rows('v1'), [
    ['opening', 10],
    ['store_edit', -10],
  ])
  assert.deepEqual(await s.rows('v2'), [['opening', 6]])
  assert.deepEqual([(await s.variant('v1'))?.tracked, (await s.variant('v2'))?.tracked], [false, true])
  // Twice the same way: each reading counts
  s.setStock('v1', 3)
  await s.check(2 * HOUR)
  assert.equal(await s.bal('v1'), 3)
  s.setStock('v1', null)
  await s.check(3 * HOUR)
  assert.equal(await s.bal('v1'), 0)

  // Closed here, there in the store
  const [p] = s.products.splice(0)
  await s.check(4 * HOUR)
  assert.deepEqual([await s.bal('v3'), (await s.variant('v3'))?.removedAt], [0, t(4 * HOUR)])
  assert.equal((await s.all('v3')).at(-1)?.review, 'variant_removed')
  s.products.push(p!)
  await s.check(5 * HOUR)
  assert.deepEqual([await s.bal('v3'), (await s.variant('v3'))?.removedAt], [4, null])
})

test('a difference of a variant that is gone is not kept', async () => {
  const s = await open({ v1: 10 })
  s.setStock('v1', 8)
  await s.check(HOUR)
  assert.ok(await s.drift())
  await s.deliver(...s.during(2 * HOUR, () => s.remove('p1')))
  await s.check(3 * HOUR)
  assert.equal(await s.drift(), undefined)
})

test('a product deleted before the app heard of it, and then created, is closed', async () => {
  const s = await open({ v1: 10 })
  const created = s.during(100, () => s.create('p2', { v2: 5 }))
  const deleted = s.during(200, () => s.remove('p2'))
  await s.deliver(...deleted)
  await s.deliver(...created)
  assert.equal(await s.bal('v2'), 5)
  await s.check(HOUR)
  assert.equal(await s.bal('v2'), 0)
  assert.deepEqual((await s.variant('v2'))?.removedAt, t(HOUR))
  assert.equal(await s.bal('v1'), 10)
})

test('a variant known only from its sale, and gone, is closed', async () => {
  const s = await open({ v1: 10 })
  const lost = s.during(100, () => s.create('p2', { v2: 5 }))
  await s.deliver(...s.during(200, () => s.sell(['v2', 1])))
  s.during(300, () => s.remove('p2'))
  assert.equal(await s.bal('v2'), -1)
  await s.check(HOUR)
  const closed = [
    ['sale', -1],
    ['variant_removed', 1],
  ]
  assert.deepEqual(await s.rows('v2'), closed)
  assert.deepEqual([(await s.variant('v2'))?.productId, (await s.variant('v2'))?.removedAt], ['p2', t(HOUR)])
  await s.check(2 * HOUR)
  assert.deepEqual(await s.rows('v2'), closed)
  await s.deliver(...lost)
  assert.equal(await s.bal('v2'), 0)
  assert.equal((await s.variant('v2'))?.productTitle, 'Product p2')
  await s.check(3 * HOUR)
  assert.equal(await s.bal('v2'), 0)
})

test('a sale of a variant that is tracked on neither side is closed', async () => {
  const s = await open({ v1: null })
  const started = s.during(100, () => s.edit('v1', 5))
  await s.deliver(...s.during(200, () => s.sell(['v1', 1])))
  const stopped = s.during(300, () => s.edit('v1', null))
  assert.equal(await s.bal(), -1)
  await s.check(HOUR)
  const closed = [
    ['sale', -1],
    ['store_edit', 1],
  ]
  assert.deepEqual(await s.rows(), closed)
  await s.check(2 * HOUR)
  assert.deepEqual(await s.rows(), closed)
  for (const event of [...started, ...stopped]) {
    await s.deliver(event)
    assert.equal(await s.bal(), 0, event.type)
    assert.equal((await s.variant())?.tracked, false, event.type)
  }
  await s.check(3 * HOUR)
  assert.equal(await s.bal(), 0)
})

test('a closed variant with a sale that came after its removal is closed again', async () => {
  const s = await open({ v1: 10 })
  // An older list of the product, from before v2 was in it, closes v2 when only its sale is known
  const older = s.during(100, () => s.setStock('v1', 10, 'product.updated'))
  s.during(200, () => s.replace('v1', 'v2', 5))
  await s.deliver(...s.during(300, () => s.sell(['v2', 1])), ...older)
  assert.deepEqual([(await s.variant('v2'))?.removedAt, await s.bal('v2')], [older[0]!.at, -1])
  await s.deliver(...s.during(400, () => s.remove('p1')))
  await s.check(HOUR)
  assert.equal(await s.bal('v2'), 0)
  const count = (await s.all('v2')).length
  await s.check(2 * HOUR)
  assert.equal((await s.all('v2')).length, count)
})

test('a sale on the wrong side of a reading because of the clocks', async () => {
  const correct = async (s: Awaited<ReturnType<typeof open>>, from: number) => {
    await s.check(from)
    await s.check(from + GIVEN_UP)
  }
  for (const eventFirst of [true, false]) {
    // Read before the sale, but dated 1.5 seconds later
    await database.reset()
    let s = await open({})
    s.products.length = 0
    s.create('p1', { v1: 10 })
    await s.check(102)
    let events = s.during(100.5, () => s.sell(['v1', 1]))
    if (eventFirst) await s.deliver(...events)
    assert.equal(await s.bal(), 10)
    await correct(s, HOUR)
    assert.equal(await s.bal(), 9, `read early, event first: ${eventFirst}`)
    if (!eventFirst) await s.deliver(...events)
    assert.equal(await s.bal(), 9, `read early, event first: ${eventFirst}`)

    // Read after the sale, but dated 1.5 seconds before it
    await database.reset()
    s = await open({})
    s.products.length = 0
    s.create('p1', { v1: 10 })
    events = s.during(101.5, () => s.sell(['v1', 1]))
    await s.check(100)
    assert.equal(await s.bal(), 9)
    if (!eventFirst) await correct(s, HOUR)
    await s.deliver(...events)
    await correct(s, 2 * GIVEN_UP)
    assert.equal(await s.bal(), 9, `read late, event first: ${eventFirst}`)
  }
})

test('events in the inbox hold a variant back, but not for ever', async () => {
  const s = await open({ v1: 10, v2: 10 })
  s.create('p2', { w1: 10 })
  s.create('p3', { w2: 10 })
  await s.check(1)
  for (const id of ['v1', 'v2', 'w1', 'w2']) s.setStock(id, 8)
  const wait = (id: string, type: string, payload: object) =>
    database.db.insert(inbox).values({ ...s.key, webhookId: id, type, payload, eventAt: t(2), receivedAt: t(2) })
  await wait('a', 'inventory.updated', { variantId: 'v1', productId: 'p1' })
  await wait('b', 'product.updated', { id: 'p2' })
  await wait('c', 'order.created', { id: 'p3' }) // changes no stock
  const seen = async () => (await database.db.select().from(drifts)).map((d) => d.variantId).sort()
  await s.check(HOUR)
  assert.deepEqual(await seen(), ['v2', 'w2'])
  // Nor is a product closed or opened meanwhile
  const [p2] = s.products.splice(1, 1)
  await s.check(2 * HOUR)
  assert.equal((await s.variant('w1'))?.removedAt, null)
  s.products.push(p2!)
  await s.check(2 + GIVEN_UP - 1)
  assert.deepEqual(await seen(), ['v2', 'w2'])
  await s.check(2 + GIVEN_UP)
  assert.deepEqual(await seen(), ['v1', 'v2', 'w1', 'w2'])
  await s.check(2 + 2 * GIVEN_UP)
  assert.equal(await s.bal('v1'), 8)
})

test('an event applied between reading the products and writing the result', async () => {
  const s = await open({ v1: 10, v2: 10, v3: 10 })
  const { admin } = s.shop
  const real = admin.fetch
  // Before the answer is dated, but not in the number: a change after the read
  admin.fetch = async (path, init) => {
    const answer = await real(path, init)
    await s.deliver(...s.during(HOUR + 2, () => s.sell(['v1', 1])))
    await s.deliver(...s.during(HOUR + 3, () => s.edit('v2', 4)))
    await s.deliver(...s.during(HOUR + 4, () => s.create('p2', { w1: 3 })))
    return answer
  }
  await s.check(HOUR)
  admin.fetch = real
  assert.deepEqual([await s.bal('v1'), await s.bal('v2'), await s.bal('w1')], [9, 4, 3])
  assert.equal(await s.drift(), undefined)
  assert.equal((await s.variant('w1'))?.removedAt, null)
  assert.equal((await s.variant('v2'))?.liveQuantity, 4)
})

test('a product created while the pages are read is not taken for a deleted one', async () => {
  const s = await open({ v1: 10 })
  for (let i = 0; i < 120; i++) s.create(`p-${i}`, { [`n-${i}`]: 5 })
  s.sent.length = 0
  const { admin } = s.shop
  const real = admin.fetch
  let page = 0
  admin.fetch = async (path, init) => {
    if (++page === 2) {
      await s.deliver(...s.during(HOUR + 10, () => s.create('new', { w1: 3 })))
      s.clock.at = t(HOUR + 20)
    }
    return real(path, init)
  }
  await s.check(HOUR)
  assert.equal(page, 2)
  assert.deepEqual([await s.bal('w1'), (await s.variant('w1'))?.removedAt], [3, null])
})

test('a shop that is read again meanwhile is left alone', async () => {
  const s = await open({ v1: 10 })
  s.setStock('v1', 8)
  s.create('p2', { v2: 5 })
  s.hooks.before(async () => void (await setState(s.key, 'syncing')))
  await s.check(HOUR)
  assert.deepEqual([await s.drift(), await s.variant('v2')], [undefined, undefined])
})

test('two checks of a shop at once are one', async () => {
  const s = await open({ v1: 10 })
  s.calls.length = 0
  await Promise.all([s.check(HOUR), s.check(HOUR)])
  assert.equal(s.calls.length, 1)
})

test('two shops with the same variants stay apart', async () => {
  const [a, b] = [await open({ v1: 10 }), await open({ v1: 20 }, 'other')]
  a.setStock('v1', 8)
  b.sell(['v1', 2]) // explains nothing in the other shop
  b.setStock('v1', 20)
  await b.deliver(...orderOnly(b.sent.splice(0)))
  await database.db.insert(outbox).values({ ...b.key, variantId: 'v1', delta: 2, kind: 'adjustment' })
  await b.deliver() // nothing
  for (const s of [a, b]) await s.check(HOUR)
  for (const s of [a, b]) await s.check(HOUR + SETTLED)
  assert.equal((await openDrifts(database.db, a.key)).length, 1)
  assert.deepEqual(await openDrifts(database.db, b.key), [])
  assert.equal(await b.accept(), false)
  assert.equal(await a.accept(), true)
  assert.deepEqual([await a.bal(), await b.bal()], [8, 20])
  a.products.length = 0
  await a.check(2 * HOUR)
  assert.deepEqual([await a.bal(), await b.bal()], [0, 20])
})

test('the timer checks hourly, every 5 minutes while something differs, and a refusing shop does not stop others', async () => {
  const names = ['a', 'b', 'c', 'd', 'e']
  const stores = new Map<string, Awaited<ReturnType<typeof open>>>()
  for (const name of names) {
    stores.set(name, await open({ v1: 10 }, name))
    await ensureWebhook(stores.get(name)!.shop, APP)
  }
  await setState({ ...stores.get('e')!.key }, 'syncing')
  stores.get('d')!.setStock('v1', 11)
  // Something differs in the refusing shops too: they still wait an hour
  for (const name of ['a', 'b']) {
    stores.get(name)!.setStock('v1', 11)
    await stores.get(name)!.check(MINUTE)
  }
  let asked: string[] = []
  let now = t(HOUR)
  const answers: Record<string, () => never> = {
    a: () => {
      throw new ShopnexError(401, 'Unauthorized')
    },
    // What the store answers when it is asked for a token after the app was uninstalled
    b: () => {
      throw new ShopnexError(400, 'App is not installed on this shop', 'invalid_grant')
    },
  }
  const tick = driftTimer(
    database.db,
    ({ shopId }) => {
      asked.push(shopId)
      answers[shopId]?.()
      return Promise.resolve(stores.get(shopId)!.shop)
    },
    APP,
    () => now,
  )
  const at = async (seconds: number) => {
    asked = []
    now = t(seconds)
    for (const s of stores.values()) s.clock.at = now
    await tick()
    return asked.sort().join('')
  }
  assert.equal(await at(HOUR), 'abcde')
  assert.equal(await at(HOUR + 4 * MINUTE), '')
  assert.equal(await at(HOUR + 5 * MINUTE), 'd')
  assert.equal(await at(HOUR + 59 * MINUTE), 'd')
  assert.equal(await at(2 * HOUR), 'abce')
  assert.equal((await stores.get('d')!.drift())?.difference, 1)
  // A refused read counts too, also while a difference is open
  stores.get('d')!.shop.admin.fetch = () => Promise.resolve(Response.json({}, { status: 403 }))
  assert.equal(await at(2 * HOUR + 10 * MINUTE), 'd')
  assert.equal(await at(2 * HOUR + 30 * MINUTE), '')
  delete answers.a
  assert.equal(await at(3 * HOUR), 'abce')
  assert.equal(await at(3 * HOUR + 10 * MINUTE), 'ad')
})

test('the timer alone finishes a setup that was cut short, trying every 5 minutes', async () => {
  const s = await open({ v1: 10 })
  await setState(s.key, 'syncing')
  s.setStock('v1', 7)
  const { fetch } = s.shop.admin
  s.shop.admin.fetch = () => Promise.resolve(Response.json({}, { status: 500 }))
  const state = async () => (await database.db.select().from(shops))[0]?.syncState
  const tick = driftTimer(
    database.db,
    () => Promise.resolve(s.shop),
    APP,
    () => s.clock.at,
  )
  const at = async (seconds: number) => {
    s.clock.at = t(seconds)
    await tick()
    return [await state(), await s.bal()]
  }
  assert.deepEqual(await at(HOUR), ['syncing', 10])
  s.shop.admin.fetch = fetch
  assert.deepEqual(await at(HOUR + 4 * MINUTE), ['syncing', 10])
  assert.deepEqual(await at(HOUR + 5 * MINUTE), ['ready', 7])
})

test('the timer subscribes a ready shop again whose subscription is gone, and reads it again', async () => {
  const s = await open({ v1: 10 })
  s.setStock('v1', 7)
  s.clock.at = t(HOUR)
  assert.equal(s.webhooks.length, 0)
  await driftTimer(
    database.db,
    () => Promise.resolve(s.shop),
    APP,
    () => s.clock.at,
  )()
  assert.deepEqual(
    s.webhooks.map((w) => [w.url, w.active]),
    [[`${APP}/shopnex/webhook`, true]],
  )
  assert.equal((await database.db.select().from(shops))[0]?.syncState, 'ready')
  assert.equal(await s.bal(), 7)
})
