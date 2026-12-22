// Sets a shop up: subscribes to its events, then reads its products and records what is in stock. Events wait in the
// inbox until that is done. Safe to repeat: installing, the first page load and every later one all call `setUp`.
// After a reinstall the products are read again, as nothing told us what changed in between.
import { randomUUID } from 'node:crypto'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import type { ShopContext } from '@shopnex/app'
import { type Db, type ShopKey, type Tx, withShop } from './db'
import { type StoreProduct, applyRemovedVariant, stopTracking } from './events'
import { postReading } from './ledger'
import { shops, variants } from './schema'
import { text } from './text'

export const TOPICS = [
  'order.created',
  'order.paid',
  'order.cancelled',
  'order.refunded',
  'inventory.updated',
  'product.created',
  'product.updated',
  'product.deleted',
] as const

const PAGE = 100
// The `Date` header has whole seconds, so a smaller difference says nothing about the clocks
const CLOCK_TOLERANCE_MS = 2000

const ofShop = (table: typeof shops | typeof variants, key: ShopKey) =>
  and(eq(table.instance, key.instance), eq(table.shopId, key.shopId))

/**
 * The app's subscriptions (its token sees no others), and the one that serves: it is alone, on and has every topic.
 * With two, each event would come twice under different ids, and count twice.
 */
async function findWebhooks(shop: ShopContext, appUrl: string) {
  const all = await shop.admin.api.get('/webhooks')
  const url = `${appUrl}/shopnex/webhook`
  const [first, ...others] = all
  const serves =
    others.length === 0 && first?.url === url && first.active && TOPICS.every((t) => first.topics.includes(t))
  return { all, url, current: serves ? first : undefined }
}

/** Replaces whatever subscriptions there are, unless the one that serves is there already */
export async function ensureWebhook(shop: ShopContext, appUrl: string): Promise<void> {
  const { all, url, current } = await findWebhooks(shop, appUrl)
  if (current) return
  for (const { id } of all) await shop.admin.api.delete('/webhooks/{id}', { params: { path: { id } } })
  await shop.admin.api.post('/webhooks', { body: { url, description: 'Inventory', topics: [...TOPICS], active: true } })
}

/** Every product, each once, with the time at which the store answered. Throws when a page cannot be read */
export async function* readProducts(shop: ShopContext): AsyncGenerator<{ readAt: Date; products: StoreProduct[] }> {
  const seen = new Set<string>()
  let offset = 0
  for (;;) {
    const response = await shop.admin.fetch(`/products?limit=${PAGE}&offset=${offset}`)
    const now = new Date()
    if (!response.ok) throw new Error(`GET /products: ${response.status}`)
    const storeTime = new Date(response.headers.get('date') ?? NaN)
    const readAt = Math.abs(+now - +storeTime) > CLOCK_TOLERANCE_MS ? storeTime : now
    const { items } = (await response.json()) as { items: StoreProduct[] }
    // Pages overlap by one product. When it is not there, others were deleted meanwhile and moved some past us: go back
    if (offset > 0 && !(items[0] && seen.has(items[0].id))) {
      offset = Math.max(0, offset - PAGE)
      continue
    }
    const products = items.filter((p) => !seen.has(p.id))
    for (const p of products) seen.add(p.id)
    yield { readAt, products }
    if (items.length < PAGE) return
    offset += PAGE - 1
  }
}

const running = new Map<string, Promise<void>>()

/** Leaves the shop ready, or throws and leaves it to the next call. Calls at the same time share one run */
export function setUp(db: Db, shop: ShopContext, appUrl: string): Promise<void> {
  const id = `${shop.instance}|${shop.shopId}`
  const current = running.get(id)
  if (current) return current
  const run = sync(db, shop, appUrl).finally(() => running.delete(id))
  running.set(id, run)
  return run
}

async function sync(db: Db, shop: ShopContext, appUrl: string): Promise<void> {
  const key: ShopKey = { instance: shop.instance, shopId: shop.shopId }
  if (!(await findWebhooks(shop, appUrl)).current) {
    // Events were missed. Say so before subscribing: a crash in between must not leave the shop ready
    await withShop(db, key, (tx) => tx.update(shops).set({ syncState: 'syncing' }).where(ofShop(shops, key)))
    await ensureWebhook(shop, appUrl)
  }

  const [{ name, currency }, channels] = await Promise.all([
    shop.admin.api.get('/shop'),
    shop.admin.api.get('/channels'),
  ])
  const ready = await withShop(db, key, async (tx, row) => {
    const ready = row.syncState === 'ready'
    const names = { ...row.channels, ...Object.fromEntries(channels.map((c) => [c.id, c.name])) }
    await tx
      .update(shops)
      .set({ name, currency, channels: names, syncState: ready ? 'ready' : 'syncing' })
      .where(ofShop(shops, key))
    return ready
  })
  if (ready) return

  const webhook = (await findWebhooks(shop, appUrl)).current
  if (!webhook) throw new Error('The webhook subscription is gone')
  const run = { id: randomUUID(), subscribedAt: new Date(webhook.createdAt) }
  const found = new Set<string>()
  let lastReadAt = new Date()
  for await (const { readAt, products } of readProducts(shop)) {
    lastReadAt = readAt
    for (const p of products) for (const v of p.variants) found.add(v.id)
    await withShop(db, key, (tx) => saveProducts(tx, key, run, readAt, products))
  }

  await withShop(db, key, async (tx) => {
    const known = await tx
      .select({ id: variants.variantId })
      .from(variants)
      .where(and(ofShop(variants, key), isNull(variants.removedAt)))
    for (const { id } of known)
      if (!found.has(id)) await applyRemovedVariant(tx, key, id, lastReadAt, `sync:${run.id}:${id}`)
    await tx.update(shops).set({ syncState: 'ready', syncedAt: new Date() }).where(ofShop(shops, key))
  })
}

async function saveProducts(
  tx: Tx,
  key: ShopKey,
  run: { id: string; subscribedAt: Date },
  readAt: Date,
  products: StoreProduct[],
): Promise<void> {
  const ids = products.flatMap((p) => p.variants.map((v) => v.id))
  const known = await tx
    .select()
    .from(variants)
    .where(and(ofShop(variants, key), inArray(variants.variantId, ids)))
  const rows = new Map(known.map((row) => [row.variantId, row]))
  for (const product of products)
    for (const v of product.variants) {
      const row = rows.get(v.id)
      // Read by an earlier run since we subscribed: the events in the inbox tell the rest
      if (row?.stateAt && (row.stateAt >= run.subscribedAt || row.stateAt > readAt)) continue
      const quantity = v.inventoryQuantity
      const state = {
        productId: product.id,
        productTitle: product.title,
        variantTitle: v.title,
        sku: v.sku,
        tracked: quantity !== null,
        liveQuantity: quantity,
        removedAt: null,
        stateAt: readAt,
      }
      await tx
        .insert(variants)
        .values({ ...key, ...state, variantId: v.id })
        .onConflictDoUpdate({ target: [variants.instance, variants.shopId, variants.variantId], set: state })

      const reading = { variantId: v.id, readAt, source: row ? `sync:${run.id}:${v.id}` : `opening:${v.id}` }
      if (!row?.tracked) {
        if (quantity !== null) await postReading(tx, key, { ...reading, liveQuantity: quantity, type: 'opening' })
      }
      // Also when the number is what we have: a sale still in the inbox may have hidden a change that we never heard of
      else if (quantity === null) await stopTracking(tx, key, v.id, readAt, reading.source)
      else
        await postReading(tx, key, {
          ...reading,
          liveQuantity: quantity,
          type: 'unexplained',
          note: text.notes.whileUninstalled,
        })
    }
}
