import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { and, asc, eq } from 'drizzle-orm'
import { type ShopKey, withShop } from '../src/db'
import {
  type MovementType,
  type NewMovement,
  balance,
  balanceAt,
  history,
  post,
  postEvent,
  postReading,
  setLive,
} from '../src/ledger'
import { movements } from '../src/schema'
import { testDatabase } from './db'

let database: Awaited<ReturnType<typeof testDatabase>>
before(async () => void (database = await testDatabase()))
beforeEach(() => database.reset())
after(() => database.close())

const key: ShopKey = { instance: 'https://shop.example.com', shopId: 'default' }
const variantId = 'v1'
const t = (seconds: number) => new Date(Date.UTC(2026, 0, 1) + seconds * 1000)

let next = 0
const source = () => `test:${++next}`

const add = (m: Partial<NewMovement> & { quantity: number; liveAt: Date | null }, shop = key) =>
  withShop(database.db, shop, (tx) => post(tx, shop, { variantId, type: 'purchase', source: source(), ...m }))
const event = (quantity: number, liveAt: Date, type: MovementType = 'sale', from = source(), shop = key) =>
  withShop(database.db, shop, (tx) => postEvent(tx, shop, { variantId, quantity, type, source: from, liveAt }))
const reading = (liveQuantity: number, readAt: Date, type: MovementType, from = source(), shop = key) =>
  withShop(database.db, shop, (tx) => postReading(tx, shop, { variantId, liveQuantity, readAt, type, source: from }))
const live = (movementId: string, at: Date, shop = key) =>
  withShop(database.db, shop, (tx) => setLive(tx, shop, movementId, at))
const bal = (shop = key) => withShop(database.db, shop, (tx) => balance(tx, shop, variantId))
const balAt = (at: Date) => withShop(database.db, key, (tx) => balanceAt(tx, key, variantId, at))
const all = () =>
  database.db
    .select()
    .from(movements)
    .where(and(eq(movements.instance, key.instance), eq(movements.shopId, key.shopId)))
    .orderBy(asc(movements.seq))
const rows = async () => (await all()).map((m) => [m.type, m.quantity])

test('a source is recorded once', async () => {
  assert.equal((await add({ quantity: 5, liveAt: t(1), source: 'a' }))?.quantity, 5)
  assert.equal(await add({ quantity: 5, liveAt: t(1), source: 'a' }), null)
  assert.equal(await bal(), 5)
})

test('a repeated event or reading adds no second correction', async () => {
  await reading(10, t(10), 'opening')
  await event(-2, t(5), 'sale', 'sale')
  assert.equal(await event(-2, t(5), 'sale', 'sale'), null)
  await reading(7, t(30), 'recount')
  await reading(9, t(20), 'store_edit', 'edit')
  const recorded = await rows()
  assert.equal(await reading(9, t(20), 'store_edit', 'edit'), null)
  // Even when the repeat says something else
  assert.equal(await reading(4, t(20), 'store_edit', 'edit'), null)
  assert.deepEqual(await rows(), recorded)
  assert.equal(await bal(), 7)
})

test('a reading posts only the difference', async () => {
  await add({ quantity: 10, liveAt: t(1) })
  const first = await reading(7, t(2), 'store_edit')
  assert.equal(first?.quantity, -3)
  assert.equal(first?.isReading, true)
  const same = await reading(7, t(3), 'store_edit')
  assert.deepEqual([same?.quantity, same?.isReading], [0, true])
  assert.equal(await bal(), 7)
})

test('an opening of zero is recorded', async () => {
  assert.equal((await reading(0, t(0), 'opening'))?.quantity, 0)
  assert.deepEqual(await rows(), [['opening', 0]])
})

test('a reading ignores later movements', async () => {
  await reading(10, t(0), 'opening')
  await event(-2, t(20))
  await reading(15, t(10), 'store_edit') // 15 at t10, before the sale
  assert.equal(await bal(), 13)
})

test('an event older than the opening does not change the balance', async () => {
  await reading(8, t(10), 'opening')
  await event(-2, t(5), 'sale')
  assert.equal(await bal(), 8)
  assert.deepEqual(await rows(), [
    ['opening', 8],
    ['correction', 2],
    ['sale', -2],
  ])
})

test('a late sale is not counted again when an edit had already put its units back', async () => {
  await reading(10, t(0), 'opening')
  await reading(10, t(2), 'store_edit') // no difference yet: the sale at t1 has not arrived
  await event(-2, t(1))
  assert.equal(await bal(), 10)
  assert.deepEqual(await rows(), [
    ['opening', 10],
    ['store_edit', 0],
    ['correction', 2],
    ['sale', -2],
  ])
})

test('an event at the time of a reading is already in it', async () => {
  await reading(8, t(10), 'opening')
  await event(-2, t(10))
  assert.equal(await bal(), 8)
})

test('an event older than two readings corrects only the earliest', async () => {
  await reading(10, t(0), 'opening')
  const earliest = await reading(8, t(10), 'store_edit')
  await reading(5, t(20), 'store_edit')
  await event(-2, t(5), 'sale', 'late')
  const corrections = (await all()).filter((m) => m.type === 'correction')
  assert.equal(corrections.length, 1)
  const [correction] = corrections
  assert.equal(correction!.quantity, 2)
  assert.equal(correction!.correctsId, earliest!.id)
  assert.deepEqual(correction!.liveAt, t(10))
  assert.equal(correction!.source, 'correction:late')
  assert.equal(correction!.isReading, false)
  assert.equal(await balAt(t(5)), 8)
  assert.equal(await balAt(t(10)), 8)
  assert.equal(await bal(), 5)
})

test('a reading older than another keeps the balance', async () => {
  await reading(10, t(0), 'opening')
  const later = await reading(4, t(20), 'store_edit')
  await reading(15, t(10), 'store_edit', 'late')
  assert.equal(await balAt(t(10)), 15)
  assert.equal(await bal(), 4)
  const correction = (await all()).find((m) => m.type === 'correction')
  assert.deepEqual([correction?.quantity, correction?.correctsId], [-5, later!.id])
})

test('a reading older than the opening is ignored', async () => {
  await reading(8, t(10), 'opening')
  assert.equal(await reading(3, t(5), 'store_edit'), null)
  assert.deepEqual(await rows(), [['opening', 8]])
})

test('a receipt not yet in the store is left out of a reading', async () => {
  await reading(10, t(0), 'opening')
  await add({ quantity: 30, liveAt: null })
  // The store still says 10: counting the receipt would make this -30
  assert.equal((await reading(10, t(5), 'store_edit'))?.quantity, 0)
  assert.equal(await balAt(t(5)), 10)
  assert.equal(await bal(), 40)
})

test('a receipt whose store time is older than a reading is not counted twice', async () => {
  await reading(10, t(0), 'opening')
  const receipt = await add({ quantity: 30, liveAt: null })
  assert.equal((await reading(40, t(6), 'store_edit'))?.quantity, 30)
  await live(receipt!.id, t(5))
  assert.equal(await bal(), 40)
  assert.equal(await balAt(t(5)), 40)
  // Its time is set once
  await live(receipt!.id, t(9))
  assert.deepEqual((await all()).find((m) => m.id === receipt!.id)?.liveAt, t(5))
  assert.equal(await bal(), 40)
})

test('a receipt whose store time is newer than every reading is only dated', async () => {
  await reading(10, t(0), 'opening')
  const receipt = await add({ quantity: 30, liveAt: null })
  await live(receipt!.id, t(5))
  assert.equal(await balAt(t(5)), 40)
  assert.deepEqual(await rows(), [
    ['opening', 10],
    ['purchase', 30],
  ])
})

test('history shows running balances, newest first, across pages', async () => {
  await reading(10, t(0), 'opening')
  await event(-1, t(30))
  await event(-2, t(10)) // arrives after the one at t30
  await add({ quantity: 5, liveAt: null }) // not in the store yet: newest
  await event(-3, t(20))
  const page = async (before?: number) => {
    const found = await history(database.db, key, variantId, { limit: 2, before })
    return { shown: found.map((m) => [m.quantity, m.balance]), last: found.at(-1)?.seq }
  }
  const first = await page()
  assert.deepEqual(first.shown, [
    [5, 9],
    [-1, 4],
  ])
  const second = await page(first.last)
  assert.deepEqual(second.shown, [
    [-3, 5],
    [-2, 8],
  ])
  const third = await page(second.last)
  assert.deepEqual(third.shown, [[10, 10]])
  assert.deepEqual((await page(third.last)).shown, [])
})

test('history leaves out readings without a difference, and pages stay full', async () => {
  await reading(0, t(0), 'opening')
  await event(5, t(10), 'sale_returned')
  await reading(5, t(20), 'recount')
  await reading(5, t(30), 'recount')
  await event(-1, t(40))
  await reading(4, t(50), 'recount')
  const first = await history(database.db, key, variantId, { limit: 2 })
  assert.deepEqual(
    first.map((m) => [m.type, m.quantity, m.balance]),
    [
      ['sale', -1, 4],
      ['sale_returned', 5, 5],
    ],
  )
  const second = await history(database.db, key, variantId, { limit: 2, before: first[1]!.seq })
  assert.deepEqual(
    second.map((m) => [m.type, m.quantity, m.balance]),
    [['opening', 0, 0]],
  )
})

test('another shop’s movements never count', async () => {
  for (const other of [
    { ...key, shopId: 'other' },
    { ...key, instance: 'https://other.example.com' },
  ]) {
    await reading(50, t(10), 'opening', 'same', other)
    const theirs = await add({ quantity: 7, liveAt: null, source: 'receipt' }, other)
    await live(theirs!.id, t(3)) // not ours to date
    assert.equal(await bal(other), 57)
  }
  assert.equal(await bal(), 0)
  assert.equal((await reading(8, t(0), 'opening', 'same'))?.quantity, 8)
  await event(-2, t(5)) // no reading of ours is newer
  assert.deepEqual(await rows(), [
    ['opening', 8],
    ['sale', -2],
  ])
  assert.equal((await history(database.db, key, variantId, { limit: 10 })).length, 2)
})

// mulberry32: the same numbers for the same seed
const generator = (seed: number) => (below: number) => {
  seed = (seed + 0x6d2b79f5) | 0
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
  return Math.floor((((x ^ (x >>> 14)) >>> 0) / 2 ** 32) * below)
}

test('whatever order the store’s changes arrive in, the balance ends at the store’s number', async () => {
  for (let seed = 1; seed <= 40; seed++) {
    await database.reset()
    const random = generator(seed)
    let stock = random(10)
    const log = [`opening ${stock}`]
    const deliveries = [
      {
        step: 0,
        deliver: (
          (n) => () =>
            reading(n, t(0), 'opening', 's0')
        )(stock),
      },
    ]
    for (let step = 1; step <= 7; step++) {
      const at = t(step)
      const from = `s${step}`
      const kind = ['sale', 'sale_returned', 'store_edit', 'recount'][random(4)] as MovementType
      if (kind === 'sale' || kind === 'sale_returned') {
        const change = kind === 'sale' ? -1 - random(3) : 1 + random(3)
        stock += change
        deliveries.push({ step, deliver: () => event(change, at, kind, from) })
      } else {
        if (kind === 'store_edit') stock = random(10)
        const seen = stock
        deliveries.push({ step, deliver: () => reading(seen, at, kind, from) })
      }
      log.push(`${kind} → ${stock}`)
    }
    for (let i = 0; i < 3; i++) deliveries.push(deliveries[random(8)]!)
    for (let i = deliveries.length - 1; i > 0; i--) {
      const j = random(i + 1)
      ;[deliveries[i], deliveries[j]] = [deliveries[j]!, deliveries[i]!]
    }
    for (const { deliver } of deliveries) await deliver()
    const order = deliveries.map((d) => d.step).join(' ')
    assert.equal(await bal(), stock, `seed ${seed}: ${log.join(', ')}; delivered ${order}`)
  }
})
