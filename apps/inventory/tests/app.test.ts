/* eslint-disable @typescript-eslint/no-explicit-any -- the store's answers are loosely typed JSON */
import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import type { ShopnexApp } from '@shopnex/app'
import { Hono } from 'hono'
import { buildApp } from '../src/app'
import { refreshStatistics, withShop } from '../src/db'
import { text } from '../src/text'
import { locations, shops } from '../src/schema'
import { testDatabase } from './db'
import { fakeShop, order, product } from './fake-shop'

let database: Awaited<ReturnType<typeof testDatabase>>
before(async () => void (database = await testDatabase()))
beforeEach(() => database.reset())
after(() => database.close())

const key = { instance: 'https://shop.example.com', shopId: 'default' }

describe('pages', () => {
  const { shop } = fakeShop()
  let seen: unknown
  const shopnex = {
    routes: new Hono(),
    // The real one sets frame-ancestors on the context it is given
    authenticate: async (c: { header?: (name: string, value: string) => void }) => {
      seen = c
      c.header?.('Content-Security-Policy', 'frame-ancestors https://shop.example.com')
      return { ...shop, shop: { id: 'default', name: 'Fake shop', currency: 'USD' }, userId: 'u1' }
    },
  } as unknown as ShopnexApp
  const app = () => buildApp({ shopnex, db: database.db, appUrl: 'https://inventory.example.com' })
  const open = (fake: ReturnType<typeof fakeShop>) => {
    const authenticate = async () => ({ ...fake.shop, shop: { id: 'default' }, userId: 'u1' })
    const its = { ...shopnex, authenticate } as unknown as ShopnexApp
    return buildApp({ shopnex: its, db: database.db, appUrl: 'https://inventory.example.com' }).request('/')
  }

  test('the overview opens with the tabs', async () => {
    const response = await app().request('/')
    assert.equal(response.status, 200)
    const html = await response.text()
    assert.match(html, /Inventory/)
    assert.match(html, /Overview/)
    assert.match(html, /Stock/)
  })

  test('authenticate gets the request context, so only the shop frames the page', async () => {
    const response = await app().request('/')
    assert.ok(seen && typeof seen === 'object' && 'req' in seen)
    assert.equal(response.headers.get('content-security-policy'), 'frame-ancestors https://shop.example.com')
  })

  test('the text nav.js shows comes from the page', async () => {
    const html = await (await app().request('/')).text()
    assert.match(html, new RegExp(`data-download-failed="${text.nav.downloadFailed}"`))
    assert.match(html, new RegExp(`data-move-failed="${text.nav.moveFailed}"`))
  })

  test('the first page load sets the shop up', async () => {
    const fake = fakeShop({ products: [product()] })
    const html = await (await open(fake)).text()
    assert.match(html, new RegExp(text.overview.empty))
    assert.equal(fake.webhooks.length, 1)
    assert.equal((await database.db.select().from(shops))[0]?.syncState, 'ready')
  })

  test('shows that the products are being read, for as long as it takes', async () => {
    const fake = fakeShop({ products: [product()] })
    let finish = () => {}
    fake.hooks.before(() => new Promise<void>((resolve) => void (finish = resolve)))
    const html = await (await open(fake)).text()
    assert.match(html, new RegExp(text.overview.reading))
    assert.doesNotMatch(html, new RegExp(text.overview.setupFailed))
    finish()
    assert.match(await (await open(fake)).text(), new RegExp(text.overview.empty))
  })

  test('a failed setup is told in plain words, and tried again on the next load', async () => {
    const fake = fakeShop({ products: [product()] })
    fake.hooks.failNext('before')
    const response = await open(fake)
    assert.equal(response.status, 200)
    const html = await response.text()
    assert.match(html, new RegExp(text.overview.setupFailed))
    assert.doesNotMatch(html, /fetch failed/)
    const retried = await (await open(fake)).text()
    assert.doesNotMatch(retried, new RegExp(text.overview.setupFailed))
    assert.match(retried, new RegExp(text.overview.empty))
  })

  test('nav.js is JavaScript', async () => {
    const response = await app().request('/nav.js')
    assert.equal(response.headers.get('content-type'), 'text/javascript')
    assert.match(await response.text(), /session_token/)
  })
})

describe('withShop', () => {
  test('called twice leaves one shop and one Main location', async () => {
    await withShop(database.db, key, async () => {})
    await withShop(database.db, key, async () => {})
    assert.equal((await database.db.select().from(shops)).length, 1)
    const rows = await database.db.select().from(locations)
    assert.deepEqual(
      rows.map((l) => [l.name, l.isDefault]),
      [['Main', true]],
    )
  })

  test('the same shop id on two instances gets separate rows', async () => {
    const other = { ...key, instance: 'https://other.example.com' }
    await withShop(database.db, key, async () => {})
    await withShop(database.db, other, async () => {})
    assert.equal((await database.db.select().from(shops)).length, 2)
    const main = await database.db
      .select()
      .from(locations)
      .where(and(eq(locations.instance, other.instance), eq(locations.shopId, other.shopId)))
    assert.equal(main.length, 1)
  })
})

describe('reset', () => {
  test('empties the tables and the database still works', async () => {
    await withShop(database.db, key, async () => {})
    await database.reset()
    assert.equal((await database.db.select().from(shops)).length, 0)
    assert.equal((await database.db.select().from(locations)).length, 0)
    await withShop(database.db, key, async () => {})
    assert.equal((await database.db.select().from(locations)).length, 1)
  })
})

describe('fakeShop', () => {
  const get = (fake: ReturnType<typeof fakeShop>, path: string) => fake.shop.admin.fetch(path)
  const adjustWith = (fake: ReturnType<typeof fakeShop>, id: string, body: object) =>
    fake.shop.admin.fetch(`/variants/${id}/adjust-stock`, { method: 'POST', body: JSON.stringify(body) })

  test('lists answer 20 by default, refuse a limit outside 1 to 100', async () => {
    const fake = fakeShop({ products: Array.from({ length: 30 }, () => product()) })
    assert.equal(((await (await get(fake, '/products')).json()) as any).items.length, 20)
    assert.equal(((await (await get(fake, '/products?limit=100')).json()) as any).items.length, 30)
    for (const limit of ['0', '101', '-1', 'x']) assert.equal((await get(fake, `/products?limit=${limit}`)).status, 400)
  })

  test('products and orders come newest first; the order list has no lines or customer', async () => {
    const fake = fakeShop({
      products: [
        product({ title: 'old', createdAt: '2026-01-01T00:00:00.000Z' }),
        product({ title: 'new', createdAt: '2026-02-01T00:00:00.000Z' }),
      ],
      orders: [
        order({ createdAt: '2026-01-01T00:00:00.000Z' }),
        order({ createdAt: '2026-03-01T00:00:00.000Z', items: [{}] }),
      ],
    })
    const products = (await (await get(fake, '/products')).json()) as any
    assert.deepEqual(
      products.items.map((p: any) => p.title),
      ['new', 'old'],
    )
    const orders = (await (await get(fake, '/orders')).json()) as any
    assert.equal(orders.items[0].createdAt, '2026-03-01T00:00:00.000Z')
    for (const key of ['items', 'shippingLines', 'transactions', 'fulfillments', 'customer'])
      assert.ok(!(key in orders.items[0]), key)
    assert.equal(orders.items[0].customerName, null)
    const detail = await fake.shop.admin.api.get('/orders/{id}', { params: { path: { id: fake.orders[1]!.id } } })
    assert.equal(detail.items.length, 1)
  })

  test('typed calls return copies, not the store itself', async () => {
    const fake = fakeShop({ products: [product()] })
    const { items } = await fake.shop.admin.api.get('/products')
    items[0]!.title = 'changed'
    assert.equal(fake.products[0]!.title, 'Product')
  })

  test('adjust-stock refuses what the real route refuses', async () => {
    const fake = fakeShop({ products: [product()] })
    const id = fake.products[0]!.variants[0].id
    const ok = { adjustmentId: crypto.randomUUID(), delta: 1 }
    assert.equal((await adjustWith(fake, id, ok)).status, 200)
    for (const body of [
      { ...ok, adjustmentId: 'nope' },
      { ...ok, delta: 0 },
      { ...ok, delta: 1.5 },
      { ...ok, delta: 1_000_001 },
      { ...ok, delta: -1_000_001 },
    ])
      assert.equal((await adjustWith(fake, id, { ...body })).status, 400, JSON.stringify(body))
    assert.equal((await adjustWith(fake, 'not-a-uuid', { ...ok, adjustmentId: crypto.randomUUID() })).status, 400)
  })

  test('adjusts stock with the rules of the store, and repeats safely', async () => {
    const fake = fakeShop({ products: [product({ variants: [{ inventoryQuantity: 5 }] })] })
    const id = fake.products[0]!.variants[0].id
    const adjustmentId = crypto.randomUUID()
    const params = { path: { variantId: id } }
    const first = await fake.shop.admin.api.post('/variants/{variantId}/adjust-stock', {
      params,
      body: { adjustmentId, delta: -2 },
    })
    assert.deepEqual([first.applied, first.inventoryQuantity], [true, 3])
    const again = await fake.shop.admin.api.post('/variants/{variantId}/adjust-stock', {
      params,
      body: { adjustmentId, delta: -2 },
    })
    assert.deepEqual([again.applied, again.inventoryQuantity, fake.stockOf(id)], [false, 3, 3])
    const refused = await fake.shop.admin.fetch(`/variants/${id}/adjust-stock`, {
      method: 'POST',
      body: JSON.stringify({ adjustmentId: crypto.randomUUID(), delta: -9 }),
    })
    assert.equal(refused.status, 409)
    assert.deepEqual(((await refused.json()) as any).data, { code: 'INSUFFICIENT_STOCK', available: 3 })
  })
})

test('the query planner is told how much the tables hold', async () => {
  await withShop(database.db, key, async () => {})
  await refreshStatistics(database.db)
  const { rows } = await database.db.execute(
    sql`select reltuples::int as n from pg_class where oid = 'app_inventory.shops'::regclass`,
  )
  assert.deepEqual(rows, [{ n: 1 }])
})
