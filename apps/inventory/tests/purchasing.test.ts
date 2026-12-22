import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, beforeEach, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { type ShopKey, type Tx, withShop } from '../src/db'
import {
  PurchasingError,
  archiveSupplier,
  createPurchaseOrder,
  removeLine,
  saveLine,
  saveSupplier,
  setStatus,
  statusOf,
} from '../src/purchasing'
import { purchaseOrderLines, purchaseOrders, shops, suppliers, variants } from '../src/schema'
import { text } from '../src/text'
import { testDatabase } from './db'

const key: ShopKey = { instance: 'https://shop.example.com', shopId: 'default' }
const other: ShopKey = { ...key, shopId: 'other' }

let database: Awaited<ReturnType<typeof testDatabase>>
before(async () => void (database = await testDatabase()))
beforeEach(async () => {
  await database.reset()
  for (const shop of [key, other]) {
    await inShop((tx) => tx.update(shops).set({ currency: 'OMR' }).where(eq(shops.shopId, shop.shopId)), shop)
    const row = { ...shop, productId: 'p', productTitle: 'Shirt', sku: 'S-1' }
    await database.db.insert(variants).values([
      { ...row, variantId: `${shop.shopId}-1`, variantTitle: 'M' },
      { ...row, variantId: `${shop.shopId}-2`, variantTitle: 'L' },
      { ...row, variantId: `${shop.shopId}-gone`, variantTitle: 'S', removedAt: new Date() },
    ])
  }
})
after(() => database.close())

const inShop = <T>(fn: (tx: Tx) => Promise<T>, shop = key) => withShop(database.db, shop, fn)
const supplier = (name = 'Karachi Textiles', shop = key) => inShop((tx) => saveSupplier(tx, shop, { name }), shop)
const create = (supplierId: string, requestId: string = randomUUID(), shop = key) =>
  inShop((tx) => createPurchaseOrder(tx, shop, { requestId, supplierId, userId: 'u1' }), shop)
const line = (poId: string, quantity = 10, unitCostMinor = 1250, variantId = 'default-1') =>
  inShop((tx) => saveLine(tx, key, poId, { variantId, quantity, unitCostMinor }))
const status = (poId: string, to: 'ordered' | 'cancelled') => inShop((tx) => setStatus(tx, key, poId, to))
const linesOf = (poId: string) =>
  database.db
    .select()
    .from(purchaseOrderLines)
    .where(eq(purchaseOrderLines.purchaseOrderId, poId))
    .orderBy(purchaseOrderLines.position)
const orderOf = async (poId: string) =>
  (await database.db.select().from(purchaseOrders).where(eq(purchaseOrders.id, poId)))[0]!
const newOrder = async () => (await create((await supplier()).id)).id
/** As receiving will leave it */
const received = async (poId: string, quantity: number) => {
  await database.db
    .update(purchaseOrderLines)
    .set({ received: quantity })
    .where(eq(purchaseOrderLines.purchaseOrderId, poId))
  await database.db.update(purchaseOrders).set({ status: 'partly_received' }).where(eq(purchaseOrders.id, poId))
}
const fails = (promise: Promise<unknown>, expected: number) =>
  assert.rejects(promise, (e) => e instanceof PurchasingError && e.status === expected)

test('numbers count up per shop, and one request makes one order', async () => {
  const { id } = await supplier()
  const requestId = randomUUID()
  const [first, again] = await Promise.all([create(id, requestId), create(id, requestId)])
  assert.equal(first.number, 'PO-0001')
  assert.deepEqual(again, first)
  assert.equal((await create(id)).number, 'PO-0002')
  assert.equal((await create((await supplier('B', other)).id, randomUUID(), other)).number, 'PO-0001')
})

test('an order keeps the currency of its day, and needs one', async () => {
  const { id } = await supplier()
  const order = await create(id)
  await database.db.update(shops).set({ currency: null })
  await assert.rejects(create(id), { status: 409, message: text.purchasing.noCurrency })
  await database.db.update(shops).set({ currency: 'USD' })
  assert.equal((await orderOf(order.id)).currency, 'OMR')
  assert.equal((await create(id)).number, 'PO-0002')
})

test('ordering without lines is refused', async () => {
  const id = await newOrder()
  await fails(status(id, 'ordered'), 409)
  await line(id)
  await status(id, 'ordered')
  const order = await orderOf(id)
  assert.equal(order.status, 'ordered')
  assert.ok(order.orderedAt)
  // It stays an order for something
  const [only] = await linesOf(id)
  await fails(
    inShop((tx) => removeLine(tx, key, id, only!.id)),
    409,
  )
})

test('a line needs a whole quantity above zero and a cost that is not negative', async () => {
  const id = await newOrder()
  for (const [quantity, message] of [
    [0, text.input.quantity],
    [2.5, text.input.quantity],
    [-1, text.input.negativeQuantity],
  ] as const)
    await assert.rejects(line(id, quantity), { status: 400, message })
  for (const cost of [-1, 1.5, Number.MAX_SAFE_INTEGER])
    await assert.rejects(line(id, 10, cost), { status: 400, message: text.input.price })
  await line(id, 10, 0)
  assert.equal((await linesOf(id))[0]!.unitCostMinor, 0)
})

test('the same variant again changes its line, and not below what was received', async () => {
  const id = await newOrder()
  await line(id)
  await line(id, 5, 10, 'default-2')
  await line(id, 20, 1300)
  const [first, second] = await linesOf(id)
  assert.deepEqual([first!.title, first!.sku, first!.quantity, first!.unitCostMinor], ['Shirt / M', 'S-1', 20, 1300])
  assert.equal(second!.title, 'Shirt / L')
  await status(id, 'ordered')
  await received(id, 5)
  await fails(line(id, 4), 409)
  await fails(
    inShop((tx) => removeLine(tx, key, id, first!.id)),
    409,
  )
  // Nothing more is expected
  await line(id, 5)
  assert.equal((await orderOf(id)).status, 'received')
  await fails(line(id, 30), 409)
})

test('an order is cancelled until something was received, and then stays as it is', async () => {
  const id = await newOrder()
  await line(id)
  await status(id, 'ordered')
  await received(id, 1)
  await fails(status(id, 'cancelled'), 409)
  const second = await newOrder()
  await line(second)
  await status(second, 'cancelled')
  await fails(status(second, 'ordered'), 409)
  await fails(line(second), 409)
})

test('a renamed supplier keeps its old name on past orders', async () => {
  const { id } = await supplier('Old name')
  const order = await create(id)
  await inShop((tx) => saveSupplier(tx, key, { id, name: 'New name' }))
  assert.equal((await orderOf(order.id)).supplierName, 'Old name')
  assert.equal((await create(id)).supplierName, 'New name')
})

test('an archived supplier gets no new orders, and its orders remain', async () => {
  const { id } = await supplier()
  const order = await create(id)
  assert.equal(await inShop((tx) => archiveSupplier(tx, key, id)), true)
  await fails(create(id), 409)
  assert.equal((await orderOf(order.id)).supplierId, id)
})

test('what belongs to another shop is not found', async () => {
  const theirs = await supplier('Theirs', other)
  await fails(create(theirs.id), 404)
  await fails(
    inShop((tx) => saveSupplier(tx, key, { id: theirs.id, name: 'Mine' })),
    404,
  )
  assert.equal(await inShop((tx) => archiveSupplier(tx, key, theirs.id)), false)
  assert.deepEqual(await database.db.select().from(suppliers), [theirs])
  const mine = await newOrder()
  await fails(line(mine, 1, 1, 'other-1'), 404)
  await fails(line(mine, 1, 1, 'default-gone'), 404)
  const { id } = await create(theirs.id, randomUUID(), other)
  await fails(line(id), 404)
  await fails(status(id, 'cancelled'), 404)
})

test('the status follows what was received', () => {
  const of = (...received: number[]) => statusOf(received.map((n) => ({ quantity: 10, received: n })))
  assert.equal(of(0, 0), 'ordered')
  assert.equal(of(10, 0), 'partly_received')
  assert.equal(of(12, 9), 'partly_received')
  assert.equal(of(10, 10), 'received')
  assert.equal(of(12, 10), 'received')
})
