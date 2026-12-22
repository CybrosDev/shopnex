// Sets a shop up: subscribes to its events, then reads its products and records what is in stock. Events wait in the
// inbox until that is done. Safe to repeat: installing, every load of the overview and the timer all call `setUp`.
// After a reinstall the products are read again, as nothing told us what changed in between.
import { randomUUID } from 'node:crypto'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { type ShopContext, ShopnexError } from '@shopnex/app'
import { type Db, type ShopKey, type Tx, withShop } from './db'
import { type StoreProduct, applyRemovedVariant, stopTracking } from './events'
import { postReading } from './ledger'
import { probeAdjust } from './outbox'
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
export const CLOCK_TOLERANCE_MS = 2000

const ofShop = (table: typeof shops | typeof variants, key: ShopKey) =>
  and(eq(table.instance, key.instance), eq(table.shopId, key.shopId))

/**
 * Makes sure that the app has one subscription, on, with every topic and the app's address. It is changed in place:
 * deleting it would delete the events that the store has yet to deliver. `onGap` runs before the change when events were
 * missed, or came twice (two subscriptions send each event under different ids). A new address alone is no gap.
 */
export async function ensureWebhook(shop: ShopContext, appUrl: string, onGap?: () => Promise<unknown>): Promise<void> {
  const { api } = shop.admin
  // Newest first, and only those made with this app's token
  const [own, ...extra] = await api.get('/webhooks')
  const url = `${appUrl}/shopnex/webhook`
  const complete = !!own?.active && TOPICS.every((topic) => own.topics.includes(topic))
  if (!complete || extra.length > 0) await onGap?.()

  const wanted = { url, topics: [...TOPICS], active: true }
  if (!own) await api.post('/webhooks', { body: { ...wanted, description: 'Inventory' } })
  else if (!complete || own.url !== url)
    await api.patch('/webhooks/{id}', { params: { path: { id: own.id } }, body: wanted })
  for (const { id } of extra) await api.delete('/webhooks/{id}', { params: { path: { id } } })
}

/** Every product, each once, with the time at which the store answered. Throws when it cannot read them all */
export async function* readProducts(shop: ShopContext): AsyncGenerator<{ readAt: Date; products: StoreProduct[] }> {
  const seen = new Set<string>()
  let offset = 0
  for (;;) {
    const response = await shop.admin.fetch(`/products?limit=${PAGE}&offset=${offset}`)
    const now = new Date()
    if (!response.ok) throw new ShopnexError(response.status, `GET /products: ${response.status}`)
    const storeTime = new Date(response.headers.get('date') ?? NaN)
    const readAt = Math.abs(+now - +storeTime) > CLOCK_TOLERANCE_MS ? storeTime : now
    const { items, total } = (await response.json()) as { items: StoreProduct[]; total: number }
    // Pages overlap by one product. When it is not there, others were deleted meanwhile and moved some past us: go back
    if (offset > 0 && !(items[0] && seen.has(items[0].id))) {
      offset = Math.max(0, offset - PAGE)
      continue
    }
    // A short page is the last one, unless the store gives fewer than we ask for. `total` is counted with each
    // page, so products deleted since the first one make no difference
    const last = items.length < PAGE
    if (last && !(offset + items.length >= total))
      throw new Error(`GET /products: ended at ${offset + items.length} of ${total}`)
    const products = items.filter((p) => !seen.has(p.id))
    for (const p of products) seen.add(p.id)
    yield { readAt, products }
    if (last) return
    offset += PAGE - 1
  }
}

/** For a job that must not run twice at once for a shop: calls at the same time share one run */
export function onePerShop(): (key: ShopKey, job: () => Promise<void>) => Promise<void> {
  const running = new Map<string, Promise<void>>()
  return (key, job) => {
    const id = `${key.instance}|${key.shopId}`
    const current = running.get(id)
    if (current) return current
    const run = job().finally(() => running.delete(id))
    running.set(id, run)
    return run
  }
}

const sharing = onePerShop()

/** Leaves the shop ready, or throws and leaves it to the next call. Calls at the same time share one run */
export const setUp = (db: Db, shop: ShopContext, appUrl: string): Promise<void> =>
  sharing(shop, () => sync(db, shop, appUrl))

async function sync(db: Db, shop: ShopContext, appUrl: string): Promise<void> {
  const key: ShopKey = { instance: shop.instance, shopId: shop.shopId }
  // Before the subscription is changed: a crash in between must not leave the shop ready
  await ensureWebhook(shop, appUrl, () =>
    withShop(db, key, (tx) =>
      tx.update(shops).set({ syncState: 'syncing', syncRunId: randomUUID() }).where(ofShop(shops, key)),
    ),
  )

  const [{ name, currency }, channels, canAdjust] = await Promise.all([
    shop.admin.api.get('/shop'),
    // Only for their names in the history. The store's form for registering an app cannot grant `read_publications`
    shop.admin.api.get('/channels').catch((error: unknown) => {
      if (error instanceof ShopnexError && error.status === 403) return []
      throw error
    }),
    probeAdjust(shop),
  ])
  const runId = await withShop(db, key, async (tx, row) => {
    const ready = row.syncState === 'ready'
    const runId = row.syncRunId ?? randomUUID()
    const names = { ...row.channels, ...Object.fromEntries(channels.map((c) => [c.id, c.name])) }
    await tx
      .update(shops)
      .set({ name, currency, canAdjust, channels: names, syncState: ready ? 'ready' : 'syncing', syncRunId: runId })
      .where(ofShop(shops, key))
    return ready ? null : runId
  })
  if (!runId) return

  const found = new Set<string>()
  let lastReadAt = new Date()
  for await (const { readAt, products } of readProducts(shop)) {
    lastReadAt = readAt
    for (const p of products) for (const v of p.variants) found.add(v.id)
    await withShop(db, key, (tx) => saveProducts(tx, key, runId, readAt, products))
  }

  await withShop(db, key, async (tx) => {
    const known = await tx
      .select({ id: variants.variantId })
      .from(variants)
      .where(and(ofShop(variants, key), isNull(variants.removedAt)))
    for (const { id } of known)
      // A source of its own: an earlier try of this run may have recorded a reading of the variant
      if (!found.has(id)) await applyRemovedVariant(tx, key, id, lastReadAt, `sync:${runId}:removed:${id}`)
    await tx.update(shops).set({ syncState: 'ready', syncedAt: new Date() }).where(ofShop(shops, key))
  })
}

/** Adds a variant or brings it up to date with what the store answered at `readAt` */
export async function saveVariant(
  tx: Tx,
  key: ShopKey,
  product: StoreProduct,
  v: StoreProduct['variants'][number],
  readAt: Date,
  syncRunId?: string,
): Promise<void> {
  const state = {
    productId: product.id,
    productTitle: product.title,
    variantTitle: v.title,
    sku: v.sku,
    tracked: v.inventoryQuantity !== null,
    liveQuantity: v.inventoryQuantity,
    removedAt: null,
    stateAt: readAt,
    syncRunId,
  }
  await tx
    .insert(variants)
    .values({ ...key, ...state, variantId: v.id })
    .onConflictDoUpdate({ target: [variants.instance, variants.shopId, variants.variantId], set: state })
}

async function saveProducts(
  tx: Tx,
  key: ShopKey,
  runId: string,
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
      // Read by an earlier try of this run: the events in the inbox tell the rest
      if (row?.syncRunId === runId) continue
      if (row?.stateAt && row.stateAt > readAt) continue
      const quantity = v.inventoryQuantity
      await saveVariant(tx, key, product, v, readAt, runId)

      const reading = { variantId: v.id, readAt, source: row ? `sync:${runId}:${v.id}` : `opening:${v.id}` }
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
