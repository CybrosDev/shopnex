// Compares the ledger with the store's live stock. Some changes send no stock event, and some events never arrive. A lasting
// difference becomes the sale of the order that explains it; any other is shown to staff, and recorded as unexplained when
// nobody says what it was. The store is always read outside a transaction, and what to write is decided inside one, from
// the ledger as it is then: at the time of the read, so changes since then do not count as differences.
import { randomUUID } from 'node:crypto'
import { type SQL, and, asc, eq, inArray, isNull, like, lte, max, notExists, or, sql } from 'drizzle-orm'
import type { ShopContext } from '@shopnex/app'
import { type Db, type ShopKey, type Tx, withShop } from './db'
import { type StoreProduct, applyRemovedVariant, reviewReadings, stopTracking } from './events'
import { type AdjustReason, balanceAt, balancesAt, postEvent, postReading } from './ledger'
import { log } from './log'
import { type StoreOrder, linkOrders, saveOrder, unexplainedOrderGroups } from './orders'
import { drifts, inbox, movements, orders, outbox, shops, variants } from './schema'
import { CLOCK_TOLERANCE_MS, onePerShop, readProducts, saveVariant } from './sync'

/** A shorter difference may be a webhook on its way */
export const SETTLE_MS = 5 * 60_000
/** Longer than the store keeps trying to deliver a webhook (about 25 hours) */
export const GIVE_UP_MS = 26 * 3_600_000
const HOUR_MS = 3_600_000
const ORDERS_MS = 48 * HOUR_MS
const PAGE = 100

export type Drift = typeof drifts.$inferSelect
type Item = { product: StoreProduct; variant: StoreProduct['variants'][number] }
type Read = { readAt: Date; items: Item[] }
/** `ordersRead`: the store's recent orders are here, so one of them may explain a difference */
type Check = { id: string; now: Date; ordersRead: boolean }

const ofShop = (table: typeof drifts | typeof inbox | typeof orders | typeof outbox | typeof variants, key: ShopKey) =>
  and(eq(table.instance, key.instance), eq(table.shopId, key.shopId))
const ofVariant = (key: ShopKey, variantId: string) => and(ofShop(drifts, key), eq(drifts.variantId, variantId))
const forget = (tx: Tx, key: ShopKey, variantId: string) => tx.delete(drifts).where(ofVariant(key, variantId))

const sharing = onePerShop()

/** Compares every variant of a shop. Throws, and removes nothing, when the store cannot be read. Calls at once share a run */
export const checkDrift = (db: Db, shop: ShopContext, now = new Date()): Promise<void> =>
  sharing(shop, () => runCheck(db, shop, now))

async function runCheck(db: Db, shop: ShopContext, now: Date): Promise<void> {
  const key: ShopKey = { instance: shop.instance, shopId: shop.shopId }
  const check: Check = { id: randomUUID(), now, ordersRead: false }
  const reads: Read[] = []
  for await (const { readAt, products } of readProducts(shop))
    reads.push({
      readAt,
      items: products.flatMap((product) => product.variants.map((variant) => ({ product, variant }))),
    })

  const unsettled: Read[] = []
  for (const read of reads) {
    const items = await whenReady(db, key, (tx) => compare(tx, key, check, read))
    if (items?.length) unsettled.push({ readAt: read.readAt, items })
  }
  await whenReady(db, key, (tx) => closeMissing(tx, key, check, reads))

  if (unsettled.length === 0) return
  await fetchOrders(db, shop, key, now)
  for (const read of unsettled) await whenReady(db, key, (tx) => compare(tx, key, { ...check, ordersRead: true }, read))
}

/** Does nothing for a shop whose products are being read again: that records everything */
const whenReady = <T>(db: Db, key: ShopKey, fn: (tx: Tx) => Promise<T>): Promise<T | undefined> =>
  withShop(db, key, async (tx, shop) => (shop.syncState === 'ready' ? fn(tx) : undefined))

/** Returns the variants that need the store's recent orders first */
async function compare(tx: Tx, key: ShopKey, check: Check, { readAt, items }: Read): Promise<Item[]> {
  if (items.length === 0) return []
  const { now } = check
  const ids = items.map((i) => i.variant.id)
  const isWaiting = await waiting(tx, key, now)
  const balances = await balancesAt(tx, key, ids, readAt)
  const known = await tx
    .select()
    .from(variants)
    .where(and(ofShop(variants, key), inArray(variants.variantId, ids)))
  const rows = new Map(known.map((row) => [row.variantId, row]))
  const open = await tx
    .select()
    .from(drifts)
    .where(and(ofShop(drifts, key), inArray(drifts.variantId, ids)))
  const earlier = new Map(open.map((d) => [d.variantId, d]))

  const needOrders: Item[] = []
  for (const item of items) {
    const { product, variant } = item
    const { id: variantId, inventoryQuantity: liveQuantity } = variant
    const row = rows.get(variantId)
    if (isWaiting(variantId, product.id) || (row?.stateAt && row.stateAt > readAt)) continue
    const balance = balances.get(variantId) ?? 0
    // Not tracked in the store, so nothing may be left here, also when we never heard that it was tracked
    const stops = liveQuantity === null && (row?.tracked || balance !== 0)
    const changed =
      !row ||
      stops ||
      row.removedAt !== null ||
      row.liveQuantity !== liveQuantity ||
      row.tracked !== (liveQuantity !== null) ||
      row.productTitle !== product.title ||
      row.variantTitle !== variant.title ||
      row.sku !== variant.sku
    if (changed) await saveVariant(tx, key, product, variant, readAt)

    const reading = { variantId, readAt, source: `check:${check.id}:${variantId}` }
    if (liveQuantity === null) {
      if (!stops) continue
      await stopTracking(tx, key, variantId, readAt, reading.source)
      await reviewReadings(tx, key, variantId, readAt)
      continue
    }
    if (!row?.tracked) {
      await postReading(tx, key, { ...reading, liveQuantity, type: 'opening' })
      await reviewReadings(tx, key, variantId, readAt)
      await forget(tx, key, variantId)
      continue
    }

    const difference = liveQuantity - balance
    const before = earlier.get(variantId)
    if (difference === 0) {
      // No reading: it would be one per variant per hour
      if (before) await forget(tx, key, variantId)
      continue
    }
    const firstSeenAt = before?.difference === difference ? before.firstSeenAt : now
    const lasted = +now - +firstSeenAt
    if (difference < 0 && lasted >= SETTLE_MS) {
      if (!check.ordersRead) needOrders.push(item)
      else if (await recoverSales(tx, key, variantId, -difference, readAt)) {
        await forget(tx, key, variantId)
        continue
      }
    }
    if (lasted >= GIVE_UP_MS && (difference > 0 || check.ordersRead)) {
      await postReading(tx, key, { ...reading, liveQuantity, type: 'unexplained' })
      await reviewReadings(tx, key, variantId, readAt)
      await forget(tx, key, variantId)
      continue
    }
    const seen = { difference, liveQuantity, readAt, firstSeenAt, lastSeenAt: now }
    await tx
      .insert(drifts)
      .values({ ...key, ...seen, variantId })
      .onConflictDoUpdate({ target: [drifts.instance, drifts.shopId, drifts.variantId], set: seen })
  }
  return needOrders
}

/** Which variants have a stock change on its way to the store, or an event that is not applied yet */
async function waiting(tx: Tx, key: ShopKey, now: Date): Promise<(variantId: string, productId: string) => boolean> {
  const changes = await tx
    .select({ id: outbox.variantId })
    .from(outbox)
    .where(and(ofShop(outbox, key), eq(outbox.status, 'pending')))
  const events = await tx
    .select({
      variantId: sql<string | null>`${inbox.payload} ->> 'variantId'`,
      productId: sql<string | null>`case when ${inbox.type} like 'product.%' then ${inbox.payload} ->> 'id' end`,
    })
    .from(inbox)
    .where(
      and(
        ofShop(inbox, key),
        isNull(inbox.processedAt),
        or(eq(inbox.type, 'inventory.updated'), like(inbox.type, 'product.%')),
        // An event that fails every time must not hold its variant back for ever
        sql`${inbox.receivedAt} > ${new Date(+now - GIVE_UP_MS).toISOString()}`,
      ),
    )
  const variantIds = new Set([...changes.map((c) => c.id), ...events.map((e) => e.variantId)])
  const productIds = new Set(events.map((e) => e.productId))
  return (variantId, productId) => variantIds.has(variantId) || productIds.has(productId)
}

/**
 * Records the sale of an order without one that took exactly the units missing, or of all such orders when together they
 * did. A reading already includes the orders before it, so only later ones count.
 */
async function recoverSales(tx: Tx, key: ShopKey, variantId: string, missing: number, readAt: Date): Promise<boolean> {
  const [last] = await tx
    .select({ at: max(movements.liveAt) })
    .from(movements)
    .where(
      and(
        eq(movements.instance, key.instance),
        eq(movements.shopId, key.shopId),
        eq(movements.variantId, variantId),
        eq(movements.isReading, true),
        lte(movements.liveAt, readAt),
      ),
    )
  // Earliest first
  const groups = (await unexplainedOrderGroups(tx, key, variantId)).filter(
    (g) => g.at <= readAt && (!last?.at || g.at > last.at),
  )
  const single = groups.find((g) => g.quantity === missing)
  const found = single ? [single] : groups.reduce((sum, g) => sum + g.quantity, 0) === missing ? groups : []
  for (const { orderId, quantity, at } of found)
    await postEvent(tx, key, {
      variantId,
      quantity: -quantity,
      type: 'sale',
      source: `recovered:${orderId}:${variantId}`,
      liveAt: at,
      orderId,
    })
  if (!found[0]) return false
  await reviewReadings(tx, key, variantId, found[0].at)
  return true
}

/**
 * Closes the variants that a complete read did not find, also those closed before that have units again: a sale came later
 * than the removal. Drops the differences of variants no longer tracked.
 */
async function closeMissing(tx: Tx, key: ShopKey, check: Check, reads: Read[]): Promise<void> {
  const found = new Set(reads.flatMap((r) => r.items.map((i) => i.variant.id)))
  // One that is newer than the first page may have been created while the others were read, and be on none
  const since = new Date(+reads[0]!.readAt - CLOCK_TOLERANCE_MS)
  const { readAt } = reads.at(-1)!
  const known = await tx
    .select({ id: variants.variantId, productId: variants.productId, removedAt: variants.removedAt })
    .from(variants)
    .where(and(ofShop(variants, key), or(isNull(variants.stateAt), lte(variants.stateAt, since))))
  const isWaiting = await waiting(tx, key, check.now)
  const missing = known.filter((v) => !found.has(v.id) && !isWaiting(v.id, v.productId))
  const closed = missing.filter((v) => v.removedAt).map((v) => v.id)
  const balances = closed.length > 0 ? await balancesAt(tx, key, closed, readAt) : new Map<string, number>()
  for (const { id: variantId, removedAt } of missing) {
    const source = `check:${check.id}:${variantId}`
    if (!removedAt) await applyRemovedVariant(tx, key, variantId, readAt, source)
    else if (balances.get(variantId)) {
      await postReading(tx, key, { variantId, liveQuantity: 0, readAt, type: 'variant_removed', source })
      await reviewReadings(tx, key, variantId, readAt)
    }
  }
  await tx.delete(drifts).where(
    and(
      ofShop(drifts, key),
      notExists(
        tx
          .select({ one: sql`1` })
          .from(variants)
          .where(and(ofShop(variants, key), eq(variants.variantId, drifts.variantId), eq(variants.tracked, true))),
      ),
    ),
  )
}

/** Adds the orders of the last 48 hours that we never heard of */
async function fetchOrders(db: Db, shop: ShopContext, key: ShopKey, now: Date): Promise<void> {
  const { api } = shop.admin
  const recent = new Set<string>()
  // Newest first
  for (let offset = 0; ; offset += PAGE) {
    const { items } = await api.get('/orders', { params: { query: { limit: PAGE, offset } } })
    const inTime = items.filter((o) => +new Date(o.createdAt) >= +now - ORDERS_MS)
    for (const { id } of inTime) recent.add(id)
    if (inTime.length < PAGE) break
  }
  if (recent.size === 0) return
  const known = await db
    .select({ id: orders.orderId })
    .from(orders)
    .where(and(ofShop(orders, key), inArray(orders.orderId, [...recent])))
  for (const { id } of known) recent.delete(id)
  for (const id of recent) {
    let order: StoreOrder
    try {
      order = (await api.get('/orders/{id}', { params: { path: { id } } })) as StoreOrder
    } catch (error) {
      // Deleted since the list was read
      if ((error as { status?: number }).status === 404) continue
      throw error
    }
    await whenReady(db, key, async (tx) => {
      await saveOrder(tx, key, order, {})
      const variantIds = order.items.flatMap((i) => i.variantId ?? [])
      await linkOrders(tx, key, variantIds)
    })
  }
}

/** The differences to show to staff: those that lasted */
export const openDrifts = (db: Db | Tx, key: ShopKey): Promise<Drift[]> => {
  const lasted: SQL = sql`${drifts.lastSeenAt} - ${drifts.firstSeenAt} >= ${SETTLE_MS} * interval '1 millisecond'`
  return db
    .select()
    .from(drifts)
    .where(and(ofShop(drifts, key), lasted))
    .orderBy(asc(drifts.firstSeenAt), asc(drifts.variantId))
}

/**
 * Records what staff say a difference was. Call it inside `withShop`. It goes by the store's number at the time of the read, not
 * by the stored difference: an event applied since may explain it. False when there is nothing left to accept.
 */
export async function acceptDrift(
  tx: Tx,
  key: ShopKey,
  variantId: string,
  input: { reason: AdjustReason; note?: string; userId: string },
): Promise<boolean> {
  const [drift] = await tx.delete(drifts).where(ofVariant(key, variantId)).returning()
  if (!drift) return false
  const { liveQuantity, readAt } = drift
  if ((await balanceAt(tx, key, variantId, readAt)) === liveQuantity) return false
  const { reason: type, note, userId } = input
  const source = `accepted:${randomUUID()}`
  const posted = await postReading(tx, key, { variantId, liveQuantity, readAt, type, source, note, userId })
  await reviewReadings(tx, key, variantId, readAt)
  return posted !== null
}

/** The app is not installed there any more: the store refuses the token (401), its scopes (403), or to give one */
const isRefusal = (error: unknown): boolean => {
  const { status, code } = error as { status?: number; code?: string }
  return status === 401 || status === 403 || code === 'invalid_grant'
}

/**
 * A job to run every minute or so: checks the ready shops that are due. That is each hour, or every 5 minutes while
 * something differs. A shop that refuses the app is asked again after an hour.
 */
export function driftTimer(
  db: Db,
  shopFor: (key: ShopKey) => Promise<ShopContext>,
  clock = () => new Date(),
): () => Promise<void> {
  const last = new Map<string, { at: Date; refused: boolean }>()
  return async () => {
    const differs = db
      .select({ one: sql`1` })
      .from(drifts)
      .where(and(eq(drifts.instance, shops.instance), eq(drifts.shopId, shops.shopId)))
    const ready = await db
      .select({ instance: shops.instance, shopId: shops.shopId, differs: sql<boolean>`exists (${differs})` })
      .from(shops)
      .where(eq(shops.syncState, 'ready'))
    for (const { differs, ...key } of ready) {
      const id = `${key.instance}|${key.shopId}`
      const before = last.get(id)
      const now = clock()
      if (before && +now - +before.at < (differs && !before.refused ? SETTLE_MS : HOUR_MS)) continue
      let refused = false
      try {
        await checkDrift(db, await shopFor(key), now)
      } catch (error) {
        refused = isRefusal(error)
        if (refused) log.info(key, 'The store refuses the app, its stock is checked again in an hour')
        else log.error({ err: error, ...key }, 'Stock check failed')
      }
      last.set(id, { at: now, refused })
    }
  }
}
