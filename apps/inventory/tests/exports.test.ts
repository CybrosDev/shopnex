// The reports as staff see them, on screen and as CSV. Which figures are right is tested in reports.test.ts.
import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { eq } from 'drizzle-orm'
import type { ShopnexApp } from '@shopnex/app'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { buildApp } from '../src/app'
import { parseCsv } from '../src/csv'
import { type ShopKey, withShop } from '../src/db'
import { type NewMovement, post } from '../src/ledger'
import { type StoreOrder, saveOrder } from '../src/orders'
import { shops, variants } from '../src/schema'
import { setUp } from '../src/sync'
import { text } from '../src/text'
import { testDatabase } from './db'
import { fakeShop, order, product } from './fake-shop'

let database: Awaited<ReturnType<typeof testDatabase>>
before(async () => void (database = await testDatabase()))
beforeEach(() => database.reset())
after(() => database.close())

const APP = 'https://inventory.example.com'
const V = '00000000-0000-4000-8000-000000000001'
let next = 0

/** A shop with one variant and no stock yet, as its staff see it. Installed long before the orders */
async function open(shopId = 'default', title = 'Shirt') {
  const variant = { id: V, title: 'M', inventoryQuantity: 0 }
  const { shop } = fakeShop({ shopId, products: [product({ id: 'p1', title, variants: [variant] })] })
  const { db } = database
  const key: ShopKey = { instance: shop.instance, shopId }
  await setUp(db, shop, APP)
  await db
    .update(shops)
    .set({ createdAt: new Date('2025-01-01') })
    .where(eq(shops.shopId, shopId))
  let signedIn = true
  const authenticate = async () => {
    if (!signedIn) throw new HTTPException(401)
    return { ...shop, userId: 'u1' }
  }
  const app = buildApp({ shopnex: { routes: new Hono(), authenticate } as unknown as ShopnexApp, db, appUrl: APP })
  const get = async (path: string) => {
    const response = await app.request(path)
    return { status: response.status, body: await response.text() }
  }
  const move = (quantity: number, m: Partial<NewMovement> = {}) =>
    withShop(db, key, (tx) =>
      post(tx, key, {
        variantId: V,
        quantity,
        type: quantity > 0 ? 'purchase' : 'sale',
        source: `test:${++next}`,
        liveAt: new Date(),
        ...m,
      }),
    )
  return {
    key,
    get,
    move,
    signOut: () => void (signedIn = false),
    csv: async (path: string) => parseCsv((await get(path)).body),
    /** An order of now, of the variant at 10.00 each */
    async sell(quantity: number, o: Record<string, unknown> = {}) {
      const at = new Date().toISOString()
      const items = [{ variantId: V, productId: 'p1', title, quantity }]
      const placed = order({ id: `o${++next}`, orderNumber: next, createdAt: at, updatedAt: at, ...o, items })
      placed.totalCents = quantity * 1000
      await withShop(db, key, (tx) => saveOrder(tx, key, placed as StoreOrder, {}))
      await move(-quantity, { orderId: placed.id })
    },
  }
}

test('the export has every row of a 3-page report, and the screen a page', async () => {
  const s = await open()
  for (let i = 0; i < 101; i++) await s.sell(1)
  for (const view of ['orders', 'movements']) {
    assert.equal((await s.csv(`/export/${view}.csv`)).length, 1 + 101)
    const { body } = await s.get(`/reports?view=${view}&page=3`)
    assert.ok(body.includes(text.stock.page(3, 3)))
    assert.equal(body.match(/<th scope="row">/g)?.length, 1)
  }
})

test('a product named like a formula is written as text, and a loss stays a number', async () => {
  const s = await open('default', '=HYPERLINK("x")')
  await s.move(2, { inCostMinor: 3100 })
  await s.sell(1)
  const [header, row] = await s.csv('/export/products.csv')
  assert.equal(row![0], `'=HYPERLINK("x")`)
  assert.equal(row![header!.indexOf(text.reports.grossProfit)], '-5.50')
  assert.equal(row![header!.indexOf(text.reports.currency)], 'USD')
  // Three decimals
  await s.sell(2, { currency: 'OMR' })
  const [, omr] = await s.csv('/export/products.csv?currency=OMR')
  assert.equal(omr![header!.indexOf(text.reports.revenueBefore)], '2.000')
})

test('bad dates answer 400 with what to enter, on screen and as a file', async () => {
  const s = await open()
  for (const query of ['from=2026-02-02&to=2026-02-01', 'from=2026-02-30&to=2026-03-01', 'to=0202-01-01', 'to=x']) {
    const page = await s.get(`/reports?${query}`)
    assert.equal(page.status, 400, query)
    assert.ok(page.body.includes(text.reports.badDates))
    assert.ok(!page.body.includes(text.reports.summary))
    const file = await s.get(`/export/orders.csv?${query}`)
    assert.deepEqual([file.status, JSON.parse(file.body)], [400, { error: text.reports.badDates }])
  }
  assert.equal((await s.get('/reports?from=2026-02-28&to=2026-02-28&tz=Asia/Karachi')).status, 200)
  // This one has no dates
  assert.equal((await s.get('/reports?view=value&from=x')).status, 200)
})

test('figures with unknown cost say for how many units, never zero', async () => {
  const s = await open()
  await s.sell(3)
  for (const view of ['orders', 'products', 'channels']) {
    const { body } = await s.get(`/reports?view=${view}`)
    // Cost, gross profit and profit after losses, and the row
    assert.equal(body.split('Cost unknown for 3 units').length - 1, 4, view)
    assert.ok(!body.includes('100% margin'))
    // The profit and margin of the row
    assert.equal(body.split('<td class="inv-num">Unknown</td>').length - 1, 2)
  }
  const [header, row] = await s.csv('/export/orders.csv')
  const t = text.reports
  const cells = [t.cost, t.grossProfit, t.marginPercent, t.unknownUnits].map((name) => row![header!.indexOf(name)])
  assert.deepEqual(cells, ['', '', '', '3'])
})

test('product figures are labelled "before refunds"', async () => {
  const s = await open()
  await s.sell(1)
  assert.match((await s.get('/reports?view=products')).body, /before refunds/)
  assert.doesNotMatch((await s.get('/reports')).body, /before refunds/)
})

test('an export without a session answers 401, and an unknown one 404', async () => {
  const s = await open()
  assert.equal((await s.get('/export/nope.csv')).status, 404)
  s.signOut()
  for (const file of ['orders.csv', 'nope.csv', `stock/${V}.csv`])
    assert.equal((await s.get(`/export/${file}`)).status, 401)
})

test('the overview shows figures only when there is data for them', async () => {
  const s = await open()
  assert.ok(!(await s.get('/')).body.includes(text.overview.figures))
  await s.move(10, { inCostMinor: 5000 })
  const stockOnly = (await s.get('/')).body
  assert.match(stockOnly, /\$50\.00/)
  assert.ok(!stockOnly.includes(text.reports.grossProfit))
  await s.sell(1)
  await s.move(-1, { type: 'damaged' })
  const { body } = await s.get('/')
  // 10.00 sold for a cost of 5.00, and as much lost
  assert.ok(!body.includes(text.reports.putBack))
  for (const shown of ['$40.00', text.reports.grossProfit, '$5.00', '50% margin', '$0.00'])
    assert.ok(body.includes(shown), shown)
})

test('the item page shows what units cost, and exports the whole history', async () => {
  const s = await open()
  await s.move(10, { inCostMinor: 5000 })
  await s.move(10)
  await s.move(-15, { type: 'damaged' })
  await s.move(15, { inCostMinor: 3000 })
  assert.match((await s.get(`/stock/${V}`)).body, /\$5\.00<span class="inv-note">Cost unknown for 5 units/)
  for (let i = 0; i < 51; i++) await s.move(i % 2 ? 1 : -1, i % 2 ? { inCostMinor: 200 } : { type: 'damaged' })
  const { body } = await s.get(`/stock/${V}`)
  assert.ok(body.includes(text.variant.averageCost))
  assert.ok(body.includes('<td class="inv-num">$2.00</td>'))
  const [header, ...rows] = await s.csv(`/export/stock/${V}.csv?tz=Asia/Karachi`)
  // With the opening, which has no units and so no cost
  assert.equal(rows.length, 1 + 4 + 51)
  assert.match(rows[0]![0]!, /^\d{4}-\d\d-\d\d \d\d:\d\d$/)
  const costs = rows.map((r) => [text.variant.unitCost, text.reports.unknownUnits].map((n) => r[header!.indexOf(n)]))
  assert.deepEqual(costs.slice(-3), [
    ['', '10'],
    ['5.00', '0'],
    ['', ''],
  ])
  await database.db.update(variants).set({ removedAt: new Date() })
  assert.ok(!(await s.get(`/stock/${V}`)).body.includes(text.variant.averageCost))
})

test('another shop’s reports and items stay its own', async () => {
  const other = await open('other', 'Secret')
  await other.move(5, { inCostMinor: 100 })
  await other.sell(1)
  const s = await open()
  for (const view of ['orders', 'products', 'channels', 'value', 'movements'])
    assert.equal((await s.csv(`/export/${view}.csv`)).length, 1, view)
  await database.db.delete(variants).where(eq(variants.shopId, s.key.shopId))
  assert.equal((await s.get(`/export/stock/${V}.csv`)).status, 404)
})

test('currency and payment are kept between views, and unknown ones fall back', async () => {
  const s = await open()
  await s.sell(1)
  await s.move(1, { type: 'found', inCostMinor: 700 })
  await s.sell(2, { currency: 'EUR', financialStatus: 'pending' })
  const { body } = await s.get('/reports?payment=unpaid&currency=EUR')
  assert.match(body, /€20\.00/)
  // Losses are not about paid or unpaid orders
  assert.ok(!body.includes(text.reports.putBack))
  assert.ok(!body.includes(text.reports.losses) && !body.includes(text.reports.afterLosses))
  assert.match(body, /payment=unpaid&amp;currency=EUR&amp;view=movements/)
  const fallback = (await s.get('/reports?payment=x&currency=x&view=x')).body
  assert.match(fallback, /\$10\.00/)
  assert.ok(fallback.includes(text.reports.losses))
  assert.match(fallback, /Put back in stock<\/span><span class="sx-stat-value">\$7\.00/)
  assert.ok((await s.get('/')).body.includes(text.reports.putBack))
  assert.doesNotMatch(fallback, /€\d/)
})
