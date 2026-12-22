import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, beforeEach, test } from 'node:test'
import { eq } from 'drizzle-orm'
import type { ShopnexApp } from '@shopnex/app'
import { Hono } from 'hono'
import { buildApp } from '../src/app'
import { type ShopKey, withShop } from '../src/db'
import { balance, postEvent, postReading } from '../src/ledger'
import {
  costLayers,
  drifts,
  movements,
  orderLines,
  orders,
  outbox,
  shops,
  suppliers,
  users,
  variants,
} from '../src/schema'
import { setUp } from '../src/sync'
import { text } from '../src/text'
import { testDatabase } from './db'
import { type FakeShopOptions, fakeShop, product } from './fake-shop'

let database: Awaited<ReturnType<typeof testDatabase>>
before(async () => void (database = await testDatabase()))
beforeEach(() => database.reset())
after(() => database.close())

const APP = 'https://inventory.example.com'
const V = '00000000-0000-4000-8000-000000000001'
const minutes = (n: number) => new Date(Date.now() + n * 60_000)

/** A shop that is set up, with the app as its staff see it */
async function open(opts: FakeShopOptions = {}, name: string | null = 'Ayesha') {
  const fake = fakeShop({ products: [product({ title: 'Shirt', variants: [{ id: V, title: 'M' }] })], ...opts })
  const { db } = database
  const key: ShopKey = { instance: fake.shop.instance, shopId: fake.shop.shopId }
  await setUp(db, fake.shop, APP)
  if (name) await db.insert(users).values({ ...key, userId: 'u1', name })
  const authenticate = async () => ({ ...fake.shop, userId: 'u1' })
  const app = buildApp({ shopnex: { routes: new Hono(), authenticate } as unknown as ShopnexApp, db, appUrl: APP })
  return {
    ...fake,
    key,
    page: async (path: string) => {
      const response = await app.request(path)
      return { status: response.status, html: await response.text() }
    },
    async post(path: string, body: object = {}) {
      const response = await app.request(path, { method: 'POST', body: JSON.stringify(body) })
      const answer = (await response.json()) as { error?: string; message?: string; open?: string }
      return { status: response.status, ...answer }
    },
    ledger: () => withShop(db, key, (tx) => balance(tx, key, V)),
    /** The last check found `liveQuantity`, and so did the one 10 minutes before it */
    differs: (liveQuantity: number, difference: number) =>
      db.insert(drifts).values({
        ...key,
        variantId: V,
        difference,
        liveQuantity,
        readAt: minutes(1),
        firstSeenAt: minutes(-9),
        lastSeenAt: minutes(1),
      }),
    /** The variant is deleted in the store with its 10 units. Gives the id of the movement */
    async remove() {
      const removal = { variantId: V, liveQuantity: 0, readAt: minutes(1), source: 'removed' }
      const movement = await withShop(db, key, (tx) =>
        postReading(tx, key, { ...removal, type: 'variant_removed', review: 'variant_removed' }),
      )
      return movement!.id
    },
  }
}
const adjustment = (values: object = {}) => ({
  requestId: randomUUID(),
  variantId: V,
  quantity: '-2',
  reason: 'damaged',
  ...values,
})
const rows = (html: string) => html.match(/href="\/stock\/[^"?]+"/g)?.length ?? 0

test('120 variants give 3 pages', async () => {
  const list = Array.from({ length: 120 }, (_, i) => ({ title: `Size ${i}` }))
  const s = await open({ products: [product({ variants: list })] })
  assert.equal(rows((await s.page('/stock')).html), 50)
  const last = (await s.page('/stock?page=3')).html
  assert.equal(rows(last), 20)
  assert.ok(last.includes(text.stock.page(3, 3)))
})

test('search finds a SKU', async () => {
  const s = await open({
    products: [
      product({ title: 'Mug', variants: [{ sku: 'MUG_1' }] }),
      product({ title: 'Cap', variants: [{ sku: 'MUGX1' }] }),
    ],
  })
  const { html } = await s.page('/stock?q=mug_1')
  assert.equal(rows(html), 1)
  assert.match(html, /Mug/)
})

test('the variant page shows the order, its channel and the running balance', async () => {
  const s = await open({ channels: [{ id: 'c1', name: 'Online Store' }] })
  await database.db.insert(orders).values({
    ...s.key,
    orderId: 'o1',
    number: '1042',
    channelId: 'c1',
    currency: 'USD',
    placedAt: new Date(),
    financialStatus: 'paid',
    totalMinor: 0,
  })
  await withShop(database.db, s.key, (tx) =>
    postEvent(tx, s.key, { variantId: V, quantity: -3, type: 'sale', source: 's', liveAt: minutes(1), orderId: 'o1' }),
  )
  const { html } = await s.page(`/stock/${V}`)
  assert.match(html, /Order #1042 · Online Store/)
  assert.match(html, /<td class="inv-num">-3<\/td><td class="inv-num">7<\/td>/)
})

test('a bad quantity answers what to enter', async () => {
  const s = await open()
  const answer = await s.post('/api/adjust', adjustment({ quantity: '1.5' }))
  assert.deepEqual(answer, { status: 400, error: text.input.quantity })
})

test('an adjustment needs a name', async () => {
  const s = await open({}, null)
  assert.deepEqual(await s.post('/api/adjust', adjustment()), {
    status: 400,
    error: 'Enter your name in Settings first',
  })
  assert.equal((await s.post('/api/name', { name: ' '.repeat(3) })).status, 400)
  assert.equal((await s.post('/api/name', { name: 'Ayesha' })).status, 200)
  assert.equal((await s.post('/api/adjust', adjustment())).status, 200)
  assert.equal(s.stockOf(V), 8)
})

test('product titles are escaped', async () => {
  const s = await open({ products: [product({ title: '<script>alert(1)</script>', variants: [{ id: V }] })] })
  await s.differs(7, -3)
  for (const path of ['/', '/stock', `/stock/${V}`]) {
    const { html } = await s.page(path)
    assert.ok(html.includes('&lt;script&gt;alert(1)'), path)
    assert.ok(!html.includes('<script>alert'), path)
  }
})

test('what belongs to another shop, or to none, answers 404', async () => {
  const other = await open({ shopId: 'other' })
  await other.differs(0, -10)
  const removed = await other.remove()
  const s = await open({ products: [] })
  assert.equal((await s.page(`/stock/${V}`)).status, 404)
  assert.equal((await s.post('/api/adjust', adjustment())).status, 404)
  assert.equal((await s.post(`/api/drifts/${V}/accept`, { difference: '-10', reason: 'lost' })).status, 404)
  for (const id of [removed, randomUUID(), 'nope'])
    for (const action of ['restore', 'keep', `carry/${V}`, 'write-off'])
      assert.equal((await s.post(`/api/movements/${id}/${action}`)).status, 404)
  assert.equal((await database.db.select().from(drifts)).length, 1)
})

test('a refused change says what to do, and one without an answer is no error', async () => {
  const s = await open()
  const refused = await s.post('/api/adjust', adjustment({ quantity: '-11' }))
  assert.equal(refused.status, 409)
  assert.match(refused.error!, /The store has only 10 left/)
  s.hooks.failNext('before')
  assert.deepEqual(await s.post('/api/adjust', adjustment()), { status: 200, message: text.result.pending })
  const { html } = await s.page('/')
  assert.match(html, /Waiting for the store/)
  assert.ok(html.includes(text.refused.INSUFFICIENT_STOCK))
})

test('a removed variant is written off, and the ledger stays as it is', async () => {
  const s = await open()
  const id = await s.remove()
  assert.ok((await s.page('/')).html.includes(text.overview.removedUnits(10)))
  assert.equal((await s.post(`/api/movements/${id}/write-off`)).status, 200)
  const [movement] = await database.db.select().from(movements).where(eq(movements.id, id))
  assert.equal(movement!.resolution, 'written_off')
  assert.equal(await s.ledger(), 0)
  assert.ok((await s.page('/')).html.includes(text.overview.empty))
})

test('a difference is accepted only as it was shown', async () => {
  const s = await open()
  await s.differs(7, -3)
  const accept = (difference: number) =>
    s.post(`/api/drifts/${V}/accept`, { difference: String(difference), reason: 'damaged' })
  assert.deepEqual(await accept(-2), { status: 409, error: text.review.changed(-3) })
  assert.equal(await s.ledger(), 10)
  assert.equal((await accept(-3)).status, 200)
  assert.equal(await s.ledger(), 7)
})

test('units that staff find in a difference cost what the last ones did', async () => {
  const s = await open()
  assert.equal((await s.post('/api/costs', { currency: 'USD', [`cost.${V}`]: '5' })).status, 200)
  await s.differs(13, 3)
  assert.equal((await s.post(`/api/drifts/${V}/accept`, { difference: '3', reason: 'found' })).status, 200)
  const layers = await database.db.select().from(costLayers).orderBy(costLayers.seq)
  assert.deepEqual(
    layers.map((l) => [l.quantity, l.totalMinor]),
    [
      [10, 5000],
      [3, 1500],
    ],
  )
})

test('a variant without a title is named by its order, then its SKU', async () => {
  const s = await open({ products: [] })
  const blank = { ...s.key, productId: 'p', productTitle: '', variantTitle: '' }
  await database.db.insert(variants).values([
    { ...blank, variantId: 'sold', sku: 'S-1' },
    { ...blank, variantId: 'coded', sku: 'S-2' },
    { ...blank, variantId: 'bare' },
  ])
  const line = { ...s.key, lineId: 'l1', orderId: 'o1', unitPriceMinor: 0, quantity: 1 }
  await database.db.insert(orderLines).values({ ...line, variantId: 'sold', title: 'Old lamp', variantTitle: 'Red' })
  assert.match((await s.page('/stock/sold')).html, /<h1>Old lamp \/ Red<\/h1>/)
  assert.match((await s.page('/stock/coded')).html, /<h1>S-2<\/h1>/)
  assert.match((await s.page('/stock/bare')).html, /<h1>Unknown product<\/h1>/)
})

test('a shop that is ready shows no setup banner when a later setup fails', async () => {
  const s = await open()
  s.hooks.failNext('before')
  const { html } = await s.page('/')
  assert.ok(!html.includes(text.overview.setupFailed))
  assert.ok(html.includes(text.overview.empty))
})

test('"Check now" records when the check was done', async () => {
  const s = await open()
  assert.ok((await s.page('/settings')).html.includes(text.settings.never))
  assert.equal((await s.post('/api/check-now')).status, 200)
  assert.ok(!(await s.page('/settings')).html.includes(text.settings.never))
  assert.equal((await database.db.select().from(outbox)).length, 0)
})

test('a purchase order is made, filled and ordered', async () => {
  const s = await open()
  await database.db.update(shops).set({ currency: 'OMR' })
  assert.equal((await s.post('/api/suppliers', { name: ' ' })).status, 400)
  assert.equal((await s.post('/api/suppliers', { name: '<b>Textiles' })).status, 200)
  assert.ok((await s.page('/suppliers')).html.includes('&lt;b&gt;Textiles'))
  const [supplier] = await database.db.select().from(suppliers)
  const made = await s.post('/api/purchase-orders', { requestId: randomUUID(), supplierId: supplier!.id })
  const path = made.open!
  assert.ok((await s.page(`${path}?q=shirt`)).html.includes('Shirt / M'))

  const add = (unitCost: string) => s.post(`/api${path}/lines`, { variantId: V, quantity: '2', unitCost })
  assert.deepEqual(await add(''), { status: 400, error: text.input.price })
  // Thousands, not a decimal comma: what was understood is shown back
  assert.match((await add('1,250')).message!, /OMR\s1,250\.000/)
  assert.equal((await s.post(`/api${path}/ordered`)).status, 200)
  const { html } = await s.page(path)
  assert.match(html, /OMR\s2,500\.000/)
  assert.ok(html.includes(text.purchasing.statuses.ordered))
  assert.ok((await s.page('/purchase-orders?status=ordered')).html.includes('PO-0001'))
  assert.ok(!(await s.page('/purchase-orders?status=draft')).html.includes('PO-0001'))
})

test('purchase orders are newest first, and archived suppliers are not offered', async () => {
  const s = await open()
  await database.db.update(shops).set({ currency: 'USD' })
  await s.post('/api/suppliers', { name: 'Textiles' })
  const [supplier] = await database.db.select().from(suppliers)
  for (let i = 0; i < 51; i++)
    await s.post('/api/purchase-orders', { requestId: randomUUID(), supplierId: supplier!.id })
  const { html } = await s.page('/purchase-orders')
  assert.ok(html.indexOf('PO-0051') < html.indexOf('PO-0050'))
  assert.ok(!html.includes('PO-0001'))
  assert.ok((await s.page('/purchase-orders?page=2')).html.includes('PO-0001'))
  assert.ok(html.includes(`value="${supplier!.id}"`))
  assert.equal((await s.post(`/api/suppliers/${supplier!.id}/archive`)).status, 200)
  assert.ok(!(await s.page('/purchase-orders')).html.includes(`value="${supplier!.id}"`))
})

test('a purchase order or supplier that does not exist answers 404', async () => {
  const s = await open()
  for (const id of [randomUUID(), 'nope']) {
    assert.equal((await s.page(`/purchase-orders/${id}`)).status, 404)
    for (const path of [
      `suppliers/${id}/archive`,
      `purchase-orders/${id}/cancelled`,
      `purchase-orders/${id}/lines`,
      `purchase-orders/${id}/lines/${id}/remove`,
    ])
      assert.equal((await s.post(`/api/${path}`)).status, 404, path)
    assert.equal((await s.post('/api/suppliers', { id, name: 'X' })).status, 404)
    assert.equal((await s.post('/api/purchase-orders', { requestId: randomUUID(), supplierId: id })).status, 404)
  }
})
