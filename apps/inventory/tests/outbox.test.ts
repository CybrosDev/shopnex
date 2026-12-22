import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, beforeEach, test } from 'node:test'
import { and, asc, eq, ne } from 'drizzle-orm'
import { adjust, resolveOverwrite } from '../src/adjustments'
import { type ShopKey, withShop } from '../src/db'
import { processInbox, receive } from '../src/inbox'
import { balance } from '../src/ledger'
import { push, pushDue } from '../src/outbox'
import { movements, outbox, shops, variants } from '../src/schema'
import { setUp } from '../src/sync'
import { text } from '../src/text'
import { testDatabase } from './db'
import { product } from './fake-shop'
import { liveStore } from './live-store'

let database: Awaited<ReturnType<typeof testDatabase>>
before(async () => void (database = await testDatabase()))
beforeEach(() => database.reset())
after(() => database.close())

const APP = 'https://inventory.example.com'
const V = '00000000-0000-4000-8000-000000000001'
const userId = 'u1'
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000)
type Store = Awaited<ReturnType<typeof ready>>

/** A shop that is set up, with one variant */
async function ready(stock: number | null = 10) {
  const store = liveStore({ products: [product({ id: 'p', variants: [{ id: V, inventoryQuantity: stock }] })] })
  await setUp(database.db, store.shop, APP)
  const key: ShopKey = { instance: store.shop.instance, shopId: store.shop.shopId }
  store.clock.at = new Date(+store.clock.at + 60_000)
  return {
    ...store,
    key,
    /** The answers of the route in turn, for the requests that come next. Undefined asks the store itself */
    answers(...answers: (Response | undefined)[]) {
      const { admin } = store.shop
      const real = admin.fetch
      admin.fetch = async (path, init) => {
        const answer = path.endsWith('/adjust-stock') ? answers.shift() : undefined
        return answer ?? real(path, init)
      }
    },
    async deliver() {
      for (const event of store.sent.splice(0)) await receive(database.db, key, event)
      await processInbox(database.db)
    },
    ledger: () => withShop(database.db, key, (tx) => balance(tx, key, V)),
    variant: async () => (await database.db.select().from(variants))[0]!,
    entries: () =>
      database.db
        .select()
        .from(movements)
        .where(and(ne(movements.type, 'opening'), ne(movements.quantity, 0)))
        .orderBy(asc(movements.seq)),
  }
}
const damage = (store: Store, quantity = -2, requestId: string = randomUUID()) =>
  adjust(database.db, store.shop, { requestId, variantId: V, quantity, reason: 'damaged', note: 'Broken', userId })
const requests = (store: Store) => store.calls.filter((c) => c.body?.delta !== undefined && c.path.includes(V)).length

test('damage of 2: the store and the ledger both drop by 2', async () => {
  const store = await ready()
  const requestId = randomUUID()
  const { at } = store.clock
  assert.deepEqual(await damage(store, -2, requestId), { status: 'done' })
  assert.deepEqual([store.stockOf(V), await store.ledger()], [8, 8])
  const [entry] = await store.entries()
  assert.deepEqual(
    [entry!.type, entry!.quantity, entry!.note, entry!.userId, entry!.source, entry!.liveAt],
    ['damaged', -2, 'Broken', userId, `outbox:${requestId}`, at],
  )
  const row = await store.variant()
  assert.deepEqual([row.liveQuantity, row.stateAt], [8, at])
})

test('the same requestId twice changes stock once', async () => {
  const store = await ready()
  const requestId = randomUUID()
  const both = await Promise.all([damage(store, -2, requestId), damage(store, -2, requestId)])
  assert.deepEqual(both, [{ status: 'done' }, { status: 'done' }])
  assert.deepEqual([store.stockOf(V), await store.ledger(), requests(store)], [8, 8, 1])
})

test('a requestId sent again with other values is refused, whether the first was done or is pending', async () => {
  const store = await ready()
  const other = { name: 'InputError', message: text.adjust.alreadySent }
  const change = { variantId: V, quantity: -2, reason: 'damaged', userId } as const
  for (const status of ['done', 'pending']) {
    if (status === 'pending') store.hooks.failNext('before')
    const requestId = randomUUID()
    assert.equal((await damage(store, -2, requestId)).status, status)
    const stock = store.stockOf(V)
    for (const changed of [{ quantity: -3 }, { reason: 'lost' as const }, { variantId: randomUUID() }])
      await assert.rejects(adjust(database.db, store.shop, { ...change, requestId, ...changed }), other)
    const otherShop = { ...store.shop, shopId: 'other' }
    await assert.rejects(adjust(database.db, otherShop, { ...change, requestId }), other)
    assert.equal(store.stockOf(V), stock)
    assert.deepEqual(await damage(store, -2, requestId), { status: 'done' })
  }
  assert.deepEqual([store.stockOf(V), await store.ledger()], [6, 6])
})

test('refused below zero: nothing in the ledger, refusal INSUFFICIENT_STOCK', async () => {
  const store = await ready(1)
  const requestId = randomUUID()
  assert.deepEqual(await damage(store, -2, requestId), {
    status: 'refused',
    refusal: 'INSUFFICIENT_STOCK',
    available: 1,
  })
  assert.deepEqual([store.stockOf(V), await store.entries()], [1, []])
  // Staff correct the number and send the form again
  assert.deepEqual(await damage(store, -1, requestId), { status: 'done' })
  assert.deepEqual([store.stockOf(V), await store.ledger()], [0, 0])
})

test('other refusals: untracked, gone, not valid', async () => {
  const store = await ready(null)
  assert.deepEqual(await damage(store), { status: 'refused', refusal: 'NOT_TRACKED' })
  store.remove('p')
  assert.deepEqual(await damage(store), { status: 'refused', refusal: 'NOT_FOUND' })
  store.answers(Response.json({ message: 'Input validation failed' }, { status: 400 }))
  assert.deepEqual(await damage(store), { status: 'refused', refusal: 'INVALID' })
  assert.deepEqual(await store.entries(), [])
})

test('an answer lost after the store applied it: the retry records it once', async () => {
  const store = await ready()
  store.hooks.failNext('after')
  assert.deepEqual(await damage(store), { status: 'pending' })
  assert.deepEqual([store.stockOf(V), await store.ledger()], [8, 10])
  const at = store.clock.at
  store.clock.at = new Date(+at + 60_000)
  const shopFor = async () => store.shop
  assert.equal(await pushDue(database.db, shopFor), 0)
  await Promise.all([1, 2].map(() => pushDue(database.db, shopFor, later(1))))
  assert.deepEqual([store.stockOf(V), await store.ledger()], [8, 8])
  const entries = await store.entries()
  assert.deepEqual([entries.length, +entries[0]!.liveAt! < +store.clock.at], [1, true])
})

test('a change without an answer goes before all others, and holds them back until it has one', async () => {
  const store = await ready(100)
  const [lost, next] = [randomUUID(), randomUUID()]
  store.hooks.failNext('after')
  await damage(store, -1, lost)
  // The store is down again: neither the timer nor staff get past it
  let asked = 0
  const { admin } = store.shop
  const real = admin.fetch
  admin.fetch = async (_path, init) => {
    assert.equal(JSON.parse(String(init!.body)).adjustmentId, lost)
    asked++
    return new Response(null, { status: 503 })
  }
  assert.deepEqual(await damage(store, -1, next), { status: 'pending' })
  await pushDue(database.db, async () => store.shop)
  assert.equal(asked, 2)
  admin.fetch = real
  // `lost` is not due yet, the other is
  const from = store.calls.length
  await pushDue(database.db, async () => store.shop)
  assert.deepEqual(
    store.calls.slice(from).map((c) => c.body.adjustmentId),
    [lost, next],
  )
  assert.deepEqual([store.stockOf(V), await store.ledger()], [98, 98])
})

test('anything but a clear answer is tried again after 5 s, 30 s, 2 min, then every 10 min', async () => {
  const store = await ready()
  const id = randomUUID()
  store.answers(
    new Response('404 page not found', { status: 404 }),
    Response.json({ message: 'Forbidden' }, { status: 403 }),
    new Response('<html>', { status: 200 }),
    Response.json({ message: 'Conflict' }, { status: 409 }),
    Response.json({}, { status: 500 }),
  )
  await damage(store, -2, id)
  for (const seconds of [5, 30, 120, 600, 600]) {
    const [row] = await database.db.select().from(outbox)
    const wait = (+row!.nextAttemptAt - Date.now()) / 1000
    assert.ok(row!.status === 'pending' && wait > seconds - 5 && wait <= seconds, `${wait} for ${seconds}`)
    await push(database.db, store.shop, id)
  }
  assert.deepEqual([store.stockOf(V), await store.ledger()], [8, 8])
})

test('its own webhook posts nothing, before or after the answer', async () => {
  const store = await ready()
  await damage(store)
  await store.deliver()
  assert.deepEqual([await store.ledger(), (await store.entries()).length], [8, 1])

  store.clock.at = new Date(+store.clock.at + 60_000)
  store.hooks.failNext('after')
  await damage(store)
  await store.deliver()
  // The answer was lost, but the webhook tells the same
  assert.deepEqual([await store.ledger(), (await store.entries()).length], [6, 2])
  await pushDue(database.db, async () => store.shop, later(1))
  assert.deepEqual([await store.ledger(), (await store.entries()).length], [6, 2])
  assert.equal((await store.variant()).liveQuantity, 6)
})

test('restore gives back the overwritten units; keep only closes the review', async () => {
  const store = await ready()
  const overwrite = async () => {
    // A form opened before the sale of 3 and saved after it. The sale is heard of last
    const before = store.stockOf(V)!
    store.clock.at = new Date(+store.clock.at + 60_000)
    store.sell([V, 3])
    store.clock.at = new Date(+store.clock.at + 60_000)
    store.edit(V, before)
    store.sent.reverse()
    await store.deliver()
    const open = (await database.db.select().from(movements).where(eq(movements.review, 'possible_overwrite'))).filter(
      (m) => !m.resolution,
    )
    assert.equal(open.length, 1)
    return open[0]!.id
  }
  const resolution = async (id: string) =>
    (await database.db.select().from(movements).where(eq(movements.id, id)))[0]!.resolution

  const restored = await overwrite()
  store.clock.at = new Date(+store.clock.at + 60_000)
  const restore = () => resolveOverwrite(database.db, store.shop, restored, 'restore', userId)
  assert.deepEqual(await Promise.all([restore(), restore()]), [{ status: 'done' }, { status: 'done' }])
  assert.deepEqual(await restore(), { status: 'done' })
  assert.deepEqual([store.stockOf(V), await store.ledger(), await resolution(restored)], [7, 7, 'restored'])

  const kept = await overwrite()
  const sent = requests(store)
  const otherShop = { ...store.shop, shopId: 'other' }
  await assert.rejects(resolveOverwrite(database.db, otherShop, kept, 'keep', userId))
  assert.equal(await resolveOverwrite(database.db, store.shop, kept, 'keep', userId), null)
  assert.deepEqual([store.stockOf(V), await store.ledger(), await resolution(kept)], [7, 7, 'kept'])
  await assert.rejects(resolveOverwrite(database.db, store.shop, kept, 'restore', userId))
  assert.equal(requests(store), sent)
})

test('a change that the store never answers holds the others back for 10 attempts', async () => {
  const store = await ready()
  const { admin } = store.shop
  const real = admin.fetch
  const stuck = randomUUID()
  admin.fetch = async (path, init) =>
    String(init?.body).includes(stuck) ? Response.json({}, { status: 500 }) : real(path, init)
  await damage(store, -1, stuck)
  const second = randomUUID()
  for (let attempts = 2; attempts < 10; attempts++)
    assert.deepEqual(await damage(store, -2, second), { status: 'pending' })
  assert.equal(store.stockOf(V), 10)
  assert.deepEqual(await damage(store, -2, second), { status: 'done' })
  // The timer goes on after it too
  store.hooks.failNext('before')
  assert.equal((await damage(store, -3)).status, 'pending')
  assert.equal(await pushDue(database.db, async () => store.shop, later(60)), 1)
  assert.deepEqual([store.stockOf(V), await store.ledger()], [5, 5])
  const [row] = await database.db.select().from(outbox).where(eq(outbox.id, stuck))
  assert.equal(row!.status, 'pending')
})

test('a wrong sign or an unknown reason is refused before anything is stored', async () => {
  const store = await ready()
  for (const [reason, quantity] of [
    ['damaged', 1],
    ['lost', 1],
    ['internal_use', 1],
    ['found', -1],
    ['customer_return', -1],
    ['recount', 0],
    ['recount', 1.5],
    ['sale', -1],
    ['toString', 1],
  ] as const)
    await assert.rejects(
      adjust(database.db, store.shop, {
        requestId: randomUUID(),
        variantId: V,
        quantity,
        reason: reason as 'recount',
        userId,
      }),
      { name: 'InputError' },
      reason,
    )
  assert.deepEqual([await database.db.$count(outbox), requests(store)], [0, 0])
})

test('a store without the route turns adjusting off', async () => {
  const store = await ready()
  const canAdjust = async () => (await database.db.select().from(shops))[0]!.canAdjust
  assert.equal(await canAdjust(), true)
  store.answers(Response.json({ message: 'Not found' }, { status: 404 }), Response.json({}, { status: 500 }))
  await setUp(database.db, store.shop, APP)
  assert.equal(await canAdjust(), false)
  await assert.rejects(damage(store), { name: 'InputError' })
  assert.equal(await database.db.$count(outbox), 0)
  // Neither an error of the store nor a lost answer says anything about the route
  await setUp(database.db, store.shop, APP)
  assert.equal(await canAdjust(), false)
  await setUp(database.db, store.shop, APP)
  assert.equal(await canAdjust(), true)
})
