// The adjust-stock route of the Inventory app and staff: +/- N, never below zero, and for an app once per adjustmentId.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { call } from '@orpc/server'
import { apiTokens, apps, shops, type ApiToken } from '@shopnex/core/schema'

// Set before the modules load: @shopnex/db picks its database when it is first imported
process.env.DATABASE_URL = 'pglite:memory'
process.env.SHOPNEX_SECRET = 'test-secret-test-secret-test-secret-0123'

const { db, prepareDatabase, requireEmbeddedDatabase } = await import('@shopnex/db')
const { appData, appInstallations } = await import('@shopnex/apps/schema')
requireEmbeddedDatabase()
const { configureRpc } = await import('@shopnex/rpc')
const { router } = await import('../src/router')
const { products, productVariants } = await import('@shopnex/catalog/schema')
const { webhookDeliveries, webhookEndpoints } = await import('@shopnex/webhooks/schema')
const { hasScope } = await import('@shopnex/core/scopes')
const { and, desc, eq } = await import('drizzle-orm')

const SHOP = 'default'
const OTHER = 'other-shop'
const KEY = 'getstore.stock-adjustments'
const stock = (router as unknown as { admin: { stock: { adjust: unknown } } }).admin.stock

let appToken: ApiToken
let plainToken: ApiToken
let installationId = ''
let bearer = 'app'
let session = false

const run = (input: unknown) =>
  call(stock.adjust as Parameters<typeof call>[0], input, {
    context: { headers: new Headers(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
  } as never) as Promise<{ inventoryQuantity: number; applied: boolean; updatedAt: string }>
const adjust = (variantId: string, delta: number, extra: Record<string, unknown> = {}) =>
  run({ variantId, adjustmentId: randomUUID(), delta, ...extra })

let n = 0
async function variant(quantity: number | null, shopId = SHOP) {
  n++
  const [product] = await db
    .insert(products)
    .values({ shopId, slug: `adjust-${n}-${shopId}`, title: `Adjust ${n}`, priceCents: 100 })
    .returning()
  const [v] = await db
    .insert(productVariants)
    .values({
      shopId,
      productId: product!.id,
      optionsKey: '',
      title: 'Default',
      priceCents: 100,
      inventoryQuantity: quantity,
    })
    .returning()
  return v!.id
}
const stockOf = async (id: string) =>
  (await db.select().from(productVariants).where(eq(productVariants.id, id)))[0]!.inventoryQuantity
const remembered = async () =>
  (
    await db
      .select()
      .from(appData)
      .where(and(eq(appData.installationId, installationId), eq(appData.key, KEY)))
  )[0]!.value as { id: string; q: number; at: string }[]
const lastDelivery = async (topic: string) => {
  const [row] = await db
    .select()
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.topic, topic))
    .orderBy(desc(webhookDeliveries.createdAt))
    .limit(1)
  return JSON.parse(row!.body) as { data: Record<string, unknown> }
}

before(async () => {
  await prepareDatabase()
  await db.insert(shops).values({ id: OTHER, name: 'Other', slug: OTHER }).onConflictDoNothing()
  const [app] = await db
    .insert(apps)
    .values({
      name: 'Inventory test',
      appUrl: 'http://127.0.0.1:1',
      redirectUrls: [],
      scopes: [],
      clientId: 'adjust-test',
    })
    .returning()
  const token = (name: string, appId: string | null) =>
    db
      .insert(apiTokens)
      .values({ shopId: SHOP, name, scopes: ['write_products'], tokenHash: name, tokenPrefix: name, appId })
      .returning()
      .then((r) => r[0]!)
  appToken = await token('app', app!.id)
  plainToken = await token('plain', null)
  const [installation] = await db
    .insert(appInstallations)
    .values({ appId: app!.id, shopId: SHOP, scopes: ['write_products'], apiTokenId: appToken.id })
    .returning()
  installationId = installation!.id
  await db
    .insert(webhookEndpoints)
    .values({ shopId: SHOP, url: 'http://127.0.0.1:1/hook', topics: ['inventory.updated'], secret: 'whsec_test' })
  configureRpc({
    session: () =>
      Promise.resolve(session ? ({ session: { activeOrganizationId: SHOP }, user: { id: 'u1' } } as never) : null),
    adminShop: () => Promise.resolve({ shop: { id: SHOP } as never, role: 'admin' as const, superAdmin: false }),
    token: (b) =>
      Promise.resolve(
        b === 'app'
          ? { shop: { id: SHOP } as never, token: appToken }
          : b === 'plain'
            ? { shop: { id: SHOP } as never, token: plainToken }
            : null,
      ),
    hasScope,
  })
})

after(async () => {
  await db.delete(apps).where(eq(apps.id, appToken.appId!))
})

describe('adjust-stock', () => {
  test('adds and removes', async () => {
    const v = await variant(10)
    assert.equal((await adjust(v, 5)).inventoryQuantity, 15)
    assert.equal((await adjust(v, -15)).inventoryQuantity, 0)
  })

  test('the same id is applied once and answers with its first result', async () => {
    const v = await variant(10)
    const adjustmentId = randomUUID()
    const first = await adjust(v, 5, { adjustmentId })
    await adjust(v, 1)
    const again = await adjust(v, 5, { adjustmentId })
    assert.deepEqual(again, { inventoryQuantity: 15, applied: false, updatedAt: first.updatedAt })
    assert.equal(await stockOf(v), 16)
  })

  test('refuses to go below zero and changes nothing', async () => {
    const v = await variant(2)
    await assert.rejects(
      adjust(v, -3),
      (e: any) =>
        e.code === 'CONFLICT' && e.status === 409 && e.data.code === 'INSUFFICIENT_STOCK' && e.data.available === 2,
    )
    assert.equal(await stockOf(v), 2)
  })

  test('an untracked variant needs startTracking, and counts from 0', async () => {
    const v = await variant(null)
    await assert.rejects(adjust(v, 5), (e: any) => e.data.code === 'NOT_TRACKED')
    assert.equal((await adjust(v, 5, { startTracking: true })).inventoryQuantity, 5)
  })

  test('a refused id can be used again', async () => {
    const v = await variant(0)
    const adjustmentId = randomUUID()
    await assert.rejects(adjust(v, -1, { adjustmentId }))
    await adjust(v, 1)
    assert.equal((await adjust(v, -1, { adjustmentId })).applied, true)
  })

  test('emits inventory.updated with its adjustmentId', async () => {
    const v = await variant(1)
    const adjustmentId = randomUUID()
    const { updatedAt } = await adjust(v, 4, { adjustmentId })
    const { data } = await lastDelivery('inventory.updated')
    assert.deepEqual(
      [data.variantId, data.inventoryQuantity, data.change, data.reason, data.adjustmentId, data.updatedAt],
      [v, 5, 4, 'edit', adjustmentId, updatedAt],
    )
  })

  describe('signed-in staff', () => {
    before(() => {
      bearer = ''
      session = true
    })
    after(() => {
      bearer = 'app'
      session = false
    })

    test('adjust stock again and again, and never below zero', async () => {
      const v = await variant(5)
      assert.equal((await adjust(v, 5)).inventoryQuantity, 10)
      assert.equal((await adjust(v, -3)).inventoryQuantity, 7)
      await assert.rejects(adjust(v, -8), (e: any) => e.data.code === 'INSUFFICIENT_STOCK')
      assert.equal(await stockOf(v), 7)
    })

    test('emits inventory.updated as an edit, without an adjustmentId', async () => {
      const v = await variant(20)
      await adjust(v, 10)
      const { data } = await lastDelivery('inventory.updated')
      assert.deepEqual([data.variantId, data.inventoryQuantity, data.change, data.reason], [v, 30, 10, 'edit'])
      assert.equal('adjustmentId' in data, false)
    })

    test('a repeated id is applied again', async () => {
      const v = await variant(5)
      const adjustmentId = randomUUID()
      await adjust(v, 1, { adjustmentId })
      assert.equal((await adjust(v, 1, { adjustmentId })).inventoryQuantity, 7)
    })

    test('cannot adjust another shop’s variant', async () => {
      const other = await variant(5, OTHER)
      await assert.rejects(adjust(other, 1), (e: any) => e.code === 'NOT_FOUND' && e.message === 'Variant not found')
      assert.equal(await stockOf(other), 5)
    })
  })

  test('refuses visitors, plain API tokens and another shop’s variant', async () => {
    const v = await variant(5)
    const other = await variant(5, OTHER)
    bearer = ''
    await assert.rejects(adjust(v, 1), (e: any) => e.code === 'UNAUTHORIZED')
    bearer = 'plain'
    await assert.rejects(adjust(v, 1), (e: any) => e.code === 'FORBIDDEN')
    bearer = 'app'
    await assert.rejects(adjust(other, 1), (e: any) => e.code === 'NOT_FOUND' && e.message === 'Variant not found')
    assert.equal(await stockOf(v), 5)
    assert.equal(await stockOf(other), 5)
  })

  test('a malformed variant id is a 400, and the nil id is a 404', async () => {
    await assert.rejects(adjust('abc', 1), (e: any) => e.status === 400)
    await assert.rejects(
      adjust('00000000-0000-0000-0000-000000000000', 1),
      (e: any) => e.code === 'NOT_FOUND' && e.message === 'Variant not found',
    )
  })

  test('starting to track with a negative delta is INSUFFICIENT_STOCK with 0 available', async () => {
    const v = await variant(null)
    await assert.rejects(
      adjust(v, -1, { startTracking: true }),
      (e: any) => e.data.code === 'INSUFFICIENT_STOCK' && e.data.available === 0,
    )
    assert.equal(await stockOf(v), null)
  })

  test('remembers 500 ids', async () => {
    const v = await variant(0)
    const seed = Array.from({ length: 500 }, (_, i) => ({ id: `old-${i}`, q: 0, at: 'x' }))
    await db
      .update(appData)
      .set({ value: seed })
      .where(and(eq(appData.installationId, installationId), eq(appData.key, KEY)))
    const adjustmentId = randomUUID()
    await adjust(v, 1, { adjustmentId })
    const kept = await remembered()
    assert.equal(kept.length, 500)
    assert.equal(kept[0]!.id, 'old-1')
    assert.equal(kept[499]!.id, adjustmentId)
  })
})
