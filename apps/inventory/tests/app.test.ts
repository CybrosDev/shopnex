import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, test } from 'node:test'
import { and, eq } from 'drizzle-orm'
import type { ShopnexApp } from '@shopnex/app'
import { Hono } from 'hono'
import { buildApp } from '../src/app'
import { withShop } from '../src/db'
import { locations, shops } from '../src/schema'
import { testDatabase } from './db'
import { fakeShop, product } from './fake-shop'

let database: Awaited<ReturnType<typeof testDatabase>>
before(async () => void (database = await testDatabase()))
beforeEach(() => database.reset())
after(() => database.close())

const key = { instance: 'https://shop.example.com', shopId: 'default' }

describe('pages', () => {
  const { shop } = fakeShop()
  const shopnex = {
    routes: new Hono(),
    authenticate: async () => ({ ...shop, shop: { id: 'default', name: 'Fake shop', currency: 'USD' }, userId: 'u1' }),
  } as unknown as ShopnexApp
  const app = () => buildApp({ shopnex, db: database.db, appUrl: 'https://inventory.example.com' })

  test('the overview opens with the tabs', async () => {
    const response = await app().request('/')
    assert.equal(response.status, 200)
    const html = await response.text()
    assert.match(html, /Inventory/)
    assert.match(html, /Overview/)
    assert.match(html, /Stock/)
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

describe('fakeShop', () => {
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
