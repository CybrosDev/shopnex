import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, test } from 'node:test'
import { asc, eq } from 'drizzle-orm'
import { WAIT_MS, costAll, costVariant, latestUnitCost, setLayerCost, splitCost } from '../src/costing'
import { type ShopKey, type Tx, withShop } from '../src/db'
import { type NewMovement, balance, post, postEvent, postReading } from '../src/ledger'
import { type StoreOrder, linkOrders, saveOrder } from '../src/orders'
import { costChanges, costLayers, layerAllocations, movements, shops } from '../src/schema'
import { costingFailures, testDatabase } from './db'
import { order } from './fake-shop'

let database: Awaited<ReturnType<typeof testDatabase>>
before(async () => void (database = await testDatabase()))
beforeEach(() => database.reset())
const failures = costingFailures()
afterEach(() => assert.deepEqual(failures(), []))
after(() => database.close())

const key: ShopKey = { instance: 'https://shop.example.com', shopId: 'default' }
const variantId = 'v1'
const t = (seconds: number) => new Date(Date.UTC(2026, 0, 1) + seconds * 1000)
const inShop = <T>(fn: (tx: Tx) => Promise<T>) => withShop(database.db, key, fn)

let next = 0
const add = (m: Partial<NewMovement> & { quantity: number }) =>
  inShop((tx) => post(tx, key, { variantId, type: 'purchase', source: `test:${++next}`, liveAt: t(next), ...m }))
const buy = (quantity: number, inCostMinor: number | null) => add({ quantity, inCostMinor })
const sell = (quantity: number, orderId?: string) => add({ quantity: -quantity, type: 'sale', orderId })
const giveBack = (quantity: number, orderId?: string) => add({ quantity, type: 'sale_returned', orderId })
const cost = (now?: Date) => inShop((tx) => costVariant(tx, key, variantId, now))

/** Of each layer, oldest first: units left and what they cost */
const layers = async () =>
  (
    await database.db
      .select()
      .from(costLayers)
      .where(eq(costLayers.variantId, variantId))
      .orderBy(asc(costLayers.receivedAt), asc(costLayers.seq))
  ).map((l) => [l.remaining, l.remainingMinor])
/** What a movement took: units and their cost. A null layer is one still to come */
const taken = async (movement: { id: string } | null) =>
  (
    await database.db
      .select()
      .from(layerAllocations)
      .where(eq(layerAllocations.movementId, movement!.id))
      .orderBy(asc(layerAllocations.seq))
  ).map((a) => [a.quantity, a.costMinor])
const costOf = async (movement: { id: string } | null) =>
  (await taken(movement)).reduce<number | null>((sum, [, c]) => (sum === null || c === null ? null : sum + c!), 0)
const layerIds = async () =>
  (await database.db.select().from(costLayers).orderBy(asc(costLayers.receivedAt), asc(costLayers.seq))).map(
    (l) => l.id,
  )
const by = { userId: 'u1', reason: 'freight' }

test('parts always add up', () => {
  assert.deepEqual(splitCost(100, [1, 1, 1]), [33, 34, 33])
  assert.deepEqual(splitCost(5, [0, 2]), [0, 5])
  let seed = 1
  const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below
  for (let i = 0; i < 200; i++) {
    const total = random(100_000)
    const parts = Array.from({ length: 1 + random(8) }, () => random(20))
    const split = splitCost(total, parts)
    assert.equal(
      split.reduce((a, b) => a + b, 0),
      total,
      `${total} over ${parts.join()}`,
    )
    assert.ok(split.every((part) => part >= 0))
  }
})

test('12 sold from 10 at 500 and 10 at 600 cost 6,200', async () => {
  await buy(10, 5000)
  await buy(10, 6000)
  const sale = await sell(12)
  assert.equal(await costOf(sale), 6200)
  assert.deepEqual(await layers(), [
    [0, 0],
    [8, 4800],
  ])
})

test('a sale before any stock takes the cost of the next receipt', async () => {
  const sale = await sell(3)
  assert.deepEqual(await taken(sale), [[3, null]])
  await buy(2, 200)
  await buy(10, 5000)
  assert.equal(await costOf(sale), 700)
  assert.deepEqual(await layers(), [
    [0, 0],
    [9, 4500],
  ])
})

test('a cancelled sale goes back to the layers it came from', async () => {
  await buy(10, 5000)
  await buy(10, 6000)
  const sale = await sell(12, 'o1')
  await giveBack(12, 'o1')
  assert.deepEqual(await taken(sale), [])
  assert.deepEqual(await layers(), [
    [10, 5000],
    [10, 6000],
  ])
})

test('one of two lines returned gives back only its quantity', async () => {
  await buy(10, 5000)
  await buy(10, 6000)
  const sale = await sell(12, 'o1')
  await giveBack(4, 'o1')
  assert.equal(await costOf(sale), 4000)
  assert.deepEqual(await layers(), [
    [2, 1000],
    [10, 6000],
  ])
})

test('units given back go to a sale that waits for stock', async () => {
  await buy(2, 200)
  await sell(2, 'o1')
  const waiting = await sell(2, 'o2')
  await giveBack(2, 'o1')
  assert.deepEqual(await taken(waiting), [[2, 200]])
})

test('a return waits for its order, with all that comes after it, for 10 minutes at most', async () => {
  await buy(5, 500)
  await sell(2, 'o1')
  const other = await giveBack(2)
  const later = await sell(1)
  assert.deepEqual(await taken(later), [])
  // Linked by hand here: `costVariant` goes on with it
  await database.db.update(movements).set({ orderId: 'o1' }).where(eq(movements.id, other!.id))
  await cost()
  assert.deepEqual(await layers(), [[4, 400]])

  await giveBack(1)
  await cost(new Date(Date.now() + WAIT_MS + 1000))
  assert.deepEqual(await layers(), [
    [4, 400],
    [1, null],
  ])
})

test('a return that comes before its sale leaves no cost behind', async () => {
  await buy(10, 1000)
  await giveBack(2, 'o1')
  const sale = await sell(2, 'o1')
  assert.deepEqual(await layers(), [[10, 1000]])
  assert.deepEqual(await taken(sale), [])

  // This sale never comes
  await giveBack(1, 'o2')
  await cost()
  assert.deepEqual(await layers(), [[10, 1000]])
  await cost(new Date(Date.now() + WAIT_MS + 1000))
  assert.deepEqual(await layers(), [
    [10, 1000],
    [1, null],
  ])
})

test('a sale that changes order after a return leaves its cost with the right one', async () => {
  await buy(10, 1000)
  const move = (movement: { id: string } | null, orderId: string) =>
    database.db.update(movements).set({ orderId }).where(eq(movements.id, movement!.id))
  // Taken for the sale of order b, which was cancelled
  const first = await sell(2, 'b')
  await giveBack(2, 'b')
  const second = await sell(2)
  await move(first, 'a')
  await move(second, 'b')
  await cost()
  assert.deepEqual([await taken(first), await taken(second)], [[[2, 200]], []])

  // The same, but the right sale is not costed yet when the order changes
  const third = await sell(3, 'd')
  await giveBack(3, 'd')
  await move(third, 'c')
  const fourth = await sell(3, 'd')
  assert.deepEqual([await taken(third), await taken(fourth)], [[[3, 300]], []])
  assert.deepEqual(await layers(), [[5, 500]])
})

test('linking a return to its order costs it', async () => {
  await buy(5, 500)
  const placed = order({ id: 'o1', createdAt: t(100).toISOString(), items: [{ id: 'l1', variantId, quantity: 2 }] })
  await add({ quantity: -2, type: 'sale', liveAt: t(100) })
  await add({ quantity: 2, type: 'sale_returned', liveAt: t(200) })
  assert.deepEqual(await layers(), [[3, 300]])
  await inShop(async (tx) => {
    const cancelled = { ...placed, cancelledAt: t(201).toISOString() } as StoreOrder
    await saveOrder(tx, key, cancelled, { createdEventAt: t(101), cancelEventAt: t(201) })
    await linkOrders(tx, key, [variantId])
  })
  assert.deepEqual(await layers(), [[5, 500]])
})

test('unknown cost stays unknown until it is entered, then sales get it', async () => {
  await buy(10, null)
  const sale = await sell(4)
  assert.deepEqual(await taken(sale), [[4, null]])
  assert.deepEqual(await layers(), [[6, null]])
  const [id] = await layerIds()
  await inShop((tx) => setLayerCost(tx, key, id!, 1000, by))
  assert.equal(await costOf(sale), 400)
  assert.deepEqual(await layers(), [[6, 600]])
})

test('a corrected cost changes past sales and is logged', async () => {
  await buy(10, 1000)
  const sale = await sell(4)
  const [id] = await layerIds()
  await inShop((tx) => setLayerCost(tx, key, id!, 1500, by))
  assert.equal(await costOf(sale), 600)
  assert.deepEqual(await layers(), [[6, 900]])
  const [change, ...more] = await database.db.select().from(costChanges)
  assert.equal(more.length, 0)
  assert.deepEqual(
    [change!.layerId, change!.oldMinor, change!.newMinor, change!.reason, change!.userId],
    [id, 1000, 1500, 'freight', 'u1'],
  )
})

const reading = (liveQuantity: number, at: Date, type: NewMovement['type']) =>
  inShop((tx) => postReading(tx, key, { variantId, liveQuantity, readAt: at, type, source: `test:${++next}` }))
const late = (quantity: number, at: Date, type: NewMovement['type'] = 'sale', orderId?: string) =>
  inShop((tx) => postEvent(tx, key, { variantId, quantity, type, source: `test:${++next}`, liveAt: at, orderId }))

test('a late event before the opening keeps the opening’s unit cost', async () => {
  await reading(8, t(10), 'opening')
  const [id] = await layerIds()
  await inShop((tx) => setLayerCost(tx, key, id!, 800, by))
  const sale = await late(-2, t(5))
  assert.equal(await costOf(sale), 200)
  assert.deepEqual(await layers(), [[8, 800]])
})

test('a correction of a reading that took more than is left is taken from other stock', async () => {
  await reading(5, t(10), 'opening')
  await sell(4)
  await buy(10, 1000)
  // 3 units that came in before the opening, which has only one left: the correction, recorded first, takes 2 others
  await inShop((tx) =>
    postEvent(tx, key, { variantId, quantity: 3, type: 'found', source: 'found', liveAt: t(5), inCostMinor: 30 }),
  )
  assert.deepEqual(await layers(), [
    [3, 30],
    [0, null],
    [8, 800],
  ])
})

test('corrections of a reading that removed stock or found no difference', async () => {
  await buy(10, 1000)
  const base = next
  const edit = await reading(6, t(base + 1000), 'store_edit')
  assert.equal(await costOf(edit), 400)
  // A sale before the edit explains part of what it took
  const sale = await late(-3, t(base + 500))
  assert.deepEqual([await costOf(edit), await costOf(sale)], [100, 300])
  // Units before the edit: it took those too
  await inShop((tx) =>
    postEvent(tx, key, { variantId, quantity: 2, type: 'found', source: 'found', liveAt: t(base + 600) }),
  )
  assert.equal(await costOf(edit), 300)
  assert.deepEqual(await layers(), [
    [4, 400],
    [2, null],
  ])

  await reading(6, t(base + 2000), 'recount')
  await late(-1, t(base + 1500))
  // The unit put back by the correction has a cost nobody knows
  assert.deepEqual(await layers(), [
    [3, 300],
    [2, null],
    [1, null],
  ])
})

test('opposite corrections of one reading cancel out', async () => {
  await buy(10, 1000)
  const base = next
  const edit = await reading(9, t(base + 1000), 'store_edit')
  await late(-2, t(base + 100), 'sale', 'o1')
  await late(2, t(base + 200), 'sale_returned', 'o1')
  assert.equal(await costOf(edit), 100)
  assert.deepEqual(await layers(), [
    [9, 900],
    [0, null],
  ])

  await reading(9, t(base + 3000), 'recount')
  await late(-1, t(base + 2000), 'sale', 'o2')
  await late(1, t(base + 2100), 'sale_returned', 'o2')
  assert.deepEqual(await layers(), [
    [9, 900],
    [0, null],
    [0, null],
  ])
})

test('an opening corrected to nothing and back has its cost again', async () => {
  await reading(5, t(10), 'opening')
  const [id] = await layerIds()
  await inShop((tx) => setLayerCost(tx, key, id!, 500, by))
  await late(5, t(5), 'found')
  await late(-5, t(6))
  assert.deepEqual(await layers(), [
    [0, null],
    [5, 500],
  ])
})

test('a removed variant’s units keep their cost on that movement', async () => {
  await buy(10, 1000)
  await sell(3)
  const removed = await reading(0, t(next + 100), 'variant_removed')
  assert.deepEqual(await taken(removed), [[7, 700]])
  assert.deepEqual(await layers(), [[0, 0]])
})

test('a reversed purchase takes its own units', async () => {
  await buy(10, 1000)
  const second = await buy(5, 1000)
  const reversal = await add({ quantity: -5, type: 'purchase_reversed', correctsId: second!.id })
  assert.equal(await costOf(reversal), 1000)
  assert.deepEqual(await layers(), [
    [10, 1000],
    [0, 0],
  ])
})

test('the latest unit cost is of the newest layer with a cost in the shop’s currency', async () => {
  const latest = () => inShop((tx) => latestUnitCost(tx, key, variantId))
  assert.equal(await latest(), null)
  await inShop((tx) => tx.update(shops).set({ currency: 'PKR' }))
  await buy(10, 5000)
  await buy(10, 6000)
  await buy(10, null)
  await add({ quantity: 1, inCostMinor: 700, currency: 'EUR' })
  assert.equal(await latest(), 600)
  await inShop((tx) => tx.update(shops).set({ currency: 'USD' }))
  assert.equal(await latest(), null)
})

// As part 1 left them: in the ledger only
const uncosted = async (id: string, ...quantities: number[]) => {
  const { locationId } = (await add({ quantity: 0, variantId: 'any' }))!
  const rows = quantities.map((quantity) => ({
    ...key,
    variantId: id,
    locationId,
    quantity,
    type: quantity > 0 ? ('opening' as const) : ('sale' as const),
    source: `part1:${++next}`,
    liveAt: t(next),
  }))
  return database.db.insert(movements).values(rows).returning()
}

test('movements recorded by part 1 are costed on start, in order', async () => {
  const [, sale] = await uncosted(variantId, 10, -4, 0)
  await costAll(database.db)
  assert.deepEqual(await layers(), [[6, null]])
  assert.deepEqual(await taken(sale!), [[4, null]])
  assert.equal(await database.db.$count(movements, eq(movements.costed, false)), 0)
  // Again: nothing changes
  await costAll(database.db)
  await cost()
  assert.deepEqual(await layers(), [[6, null]])
  assert.deepEqual(await taken(sale!), [[4, null]])
})

test('a variant that cannot be costed does not keep the others from it', async () => {
  const [broken] = await uncosted('v0', 5)
  await uncosted(variantId, 10)
  // Its layer is there already, so adding it fails
  const { id: movementId, locationId, seq } = broken!
  await database.db
    .insert(costLayers)
    .values({ ...key, variantId: 'v0', locationId, movementId, quantity: 5, remaining: 5, receivedAt: t(0), seq })
  await costAll(database.db)
  assert.deepEqual(await layers(), [[10, null]])
  assert.equal(failures()[0], 'v0')

  // Nor from being recorded: only its costs wait
  const sale = await add({ quantity: -2, type: 'sale', variantId: 'v0' })
  assert.equal(await inShop((tx) => balance(tx, key, 'v0')), 3)
  assert.deepEqual(await taken(sale), [])
  await inShop((tx) => linkOrders(tx, key, ['v0']))
  assert.equal(failures().length, 4)
  await database.db.delete(costLayers).where(eq(costLayers.movementId, movementId))
  await costAll(database.db)
  assert.deepEqual(await taken(sale), [[2, null]])
})
