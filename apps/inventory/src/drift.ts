// Compares the ledger with the store's live stock. Some changes send no stock event, and some events never arrive. A lasting
// difference becomes the sale of the order that explains it; any other is shown to staff, and recorded as unexplained when
// nobody says what it was. The store is always read outside a transaction, and what to write is decided inside one, from
// the ledger as it is then: at the time of the read, so changes since then do not count as differences.
import { randomUUID } from 'node:crypto'
import { type SQL, and, asc, eq, inArray, isNull, like, lte, max, notExists, or, sql } from 'drizzle-orm'
import type { ShopContext } from '@shopnex/app'
import { latestUnitCost } from './costing'
import { type Db, type ShopKey, type Tx, withShop } from './db'
import { type StoreProduct, applyRemovedVariant, reviewReadings, stopTracking } from './events'
import { type AdjustReason, balanceAt, balancesAt, postEvent, postReading } from './ledger'
import { reasonOf } from './inbox'
import { log } from './log'
import { type StoreOrder, linkOrders, saveOrder, unexplainedOrderGroups } from './orders'
import { drifts, inbox, movements, orders, outbox, shops, variants } from './schema'
import { CLOCK_TOLERANCE_MS, onePerShop, readProducts, saveVariant, setUp } from './sync'

/** A shorter difference may be a webhook on its way */
export const SETTLE_MS = 5 * 60_000
/** Longer than the store keeps trying to deliver a webhook (about 25 hours) */
export const GIVE_UP_MS = 26 * 3_600_000
const HOUR_MS = 3_600_000
const ORDERS_MS = 48 * HOUR_MS
const GAP_MS = 24 * HOUR_MS
const PAGE = 100
/** Variants compared in one transaction, which holds up the shop's events */
const CHUNK = 100

export type Drift = typeof drifts.$inferSelect
type Item = { product: StoreProduct; variant: StoreProduct['variants'][number] }
type Read = { readAt: Date; items: Item[] }
/** `orders`: whether the store's recent orders are here, as one of them may explain a difference */
type Check = { id: string; now: Date; orders: 'not read' | 'read' | 'failed' }

const ofShop = (
  table: typeof drifts | typeof inbox | typeof orders | typeof outbox | typeof shops | typeof variants,
  key: ShopKey,
) => and(eq(table.instance, key.instance), eq(table.shopId, key.shopId))
const ofVariant = (key: ShopKey, variantId: string) => and(ofShop(drifts, key), eq(drifts.variantId, variantId))
const forget = (tx: Tx, key: ShopKey, variantId: string) => tx.delete(drifts).where(ofVariant(key, variantId))

const sharing = onePerShop()

/** Compares every variant of a shop. Throws, and removes nothing, when the store cannot be read. Calls at once share a run */
export const checkDrift = (db: Db, shop: ShopContext, now = new Date()): Promise<void> =>
  sharing(shop, () => runCheck(db, shop, now))

async function runCheck(db: Db, shop: ShopContext, now: Date): Promise<void> {
  const key: ShopKey = { instance: shop.instance, shopId: shop.shopId }
  const check: Check = { id: randomUUID(), now, orders: 'not read' }
  const reads: Read[] = []
  for await (const { readAt, products } of readProducts(shop))
    reads.push({
      readAt,
      items: products.flatMap((product) => product.variants.map((variant) => ({ product, variant }))),
    })

  const unsettled: Read[] = []
  for (const { readAt, items } of reads)
    for (let from = 0; from < items.length; from += CHUNK) {
      const read = { readAt, items: items.slice(from, from + CHUNK) }
      const left = await whenReady(db, key, (tx) => compare(tx, key, check, read))
      if (left?.length) unsettled.push({ readAt, items: left })
    }
  await whenReady(db, key, (tx) => closeMissing(tx, key, check, reads))

  // When the check began: if the products were read again meanwhile, the next one must see that
  const done = () => whenReady(db, key, (tx) => tx.update(shops).set({ checkedAt: now }).where(ofShop(shops, key)))
  const missedSince = await gapSince(db, key, now)
  if (unsettled.length === 0 && !missedSince) return void (await done())
  let failure: unknown
  let complete = true
  try {
    const since = await ordersSince(db, key, now, unsettled)
    complete = await fetchOrders(db, shop, key, missedSince && missedSince < since ? missedSince : since, !!missedSince)
    check.orders = 'read'
  } catch (error) {
    failure = error
    check.orders = 'failed'
  }
  for (const read of unsettled) await whenReady(db, key, (tx) => compare(tx, key, check, read))
  if (failure) throw failure
  // What a gap hid is only looked for until a check is complete
  if (complete || !missedSince) await done()
}

/** Does nothing for a shop whose products are being read again: that records everything */
const whenReady = <T>(db: Db, key: ShopKey, fn: (tx: Tx) => Promise<T>): Promise<T | undefined> =>
  withShop(db, key, async (tx, shop) => (shop.syncState === 'ready' ? fn(tx) : undefined))

/** Returns the variants that need the store's recent orders first */
async function compare(tx: Tx, key: ShopKey, check: Check, { readAt, items }: Read): Promise<Item[]> {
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
    if (before && before.difference !== difference && before.otherDifference !== difference) {
      // Perhaps a sale whose event is on its way: a busy variant has one at many checks, and they must not start the time
      // of a real difference again
      await tx.update(drifts).set({ otherDifference: difference }).where(ofVariant(key, variantId))
      continue
    }
    const firstSeenAt = before?.difference === difference ? before.firstSeenAt : now
    const lasted = +now - +firstSeenAt
    if (difference < 0 && lasted >= SETTLE_MS) {
      if (check.orders === 'not read') needOrders.push(item)
      else if (check.orders === 'read' && (await recoverSales(tx, key, variantId, -difference, readAt))) {
        await forget(tx, key, variantId)
        continue
      }
    }
    if (lasted >= GIVE_UP_MS && (difference > 0 || check.orders !== 'not read')) {
      await postReading(tx, key, { ...reading, liveQuantity, type: 'unexplained' })
      await reviewReadings(tx, key, variantId, readAt)
      await forget(tx, key, variantId)
      continue
    }
    const seen = { difference, liveQuantity, readAt, firstSeenAt, lastSeenAt: now, otherDifference: null }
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

/** When the store's number of each variant was last recorded. An older order is included in it */
async function lastReadings(db: Db | Tx, key: ShopKey, variantIds: string[], readAt: Date): Promise<Map<string, Date>> {
  const rows = await db
    .select({ id: movements.variantId, at: max(movements.liveAt) })
    .from(movements)
    .where(
      and(
        eq(movements.instance, key.instance),
        eq(movements.shopId, key.shopId),
        inArray(movements.variantId, variantIds),
        eq(movements.isReading, true),
        lte(movements.liveAt, readAt),
      ),
    )
    .groupBy(movements.variantId)
  return new Map(rows.map((r) => [r.id, r.at!]))
}

/**
 * Records the sale of an order without one that took exactly the units missing, or of all such orders when together they
 * did. A reading already includes the orders before it, so only later ones count. Cancelled orders come last: most were
 * restocked.
 */
async function recoverSales(tx: Tx, key: ShopKey, variantId: string, missing: number, readAt: Date): Promise<boolean> {
  const last = (await lastReadings(tx, key, [variantId], readAt)).get(variantId)
  // Earliest first
  const groups = (await unexplainedOrderGroups(tx, key, variantId)).filter(
    (g) => g.at <= readAt && (!last || g.at > last),
  )
  const explaining = (from: typeof groups) => {
    const single = from.find((g) => g.quantity === missing)
    if (single) return [single]
    return from.reduce((sum, g) => sum + g.quantity, 0) === missing ? from : undefined
  }
  const standing = groups.filter((g) => !g.cancelledAt || g.cancelledAt > readAt)
  const found = explaining(standing) ?? explaining(groups) ?? []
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

/** 48 hours ago, or the oldest last reading of these variants when that is later: no older order can explain anything */
async function ordersSince(db: Db, key: ShopKey, now: Date, reads: Read[]): Promise<Date> {
  let oldest = now
  for (const { readAt, items } of reads) {
    const ids = items.map((i) => i.variant.id)
    const last = await lastReadings(db, key, ids, readAt)
    for (const id of ids) oldest = new Date(Math.min(+oldest, +(last.get(id) ?? 0)))
  }
  return new Date(Math.max(+oldest, +now - ORDERS_MS))
}

/**
 * Events were missed when the products were read again since the last complete check, or may have been when that is a day
 * ago: the store gives up on a webhook after about 25 hours. Orders may have been paid, refunded or cancelled without us.
 * Gives the time from which to read them again.
 */
async function gapSince(db: Db, key: ShopKey, now: Date): Promise<Date | undefined> {
  const [shop] = await db.select().from(shops).where(ofShop(shops, key))
  if (!shop?.checkedAt) return undefined
  const readAgain = shop.syncedAt !== null && shop.syncedAt > shop.checkedAt
  if (!readAgain && +now - +shop.checkedAt <= GAP_MS) return undefined
  // ponytail: an older order that changed in the gap keeps its old state, go further back if that shows in the profit
  return new Date(Math.max(+shop.checkedAt - ORDERS_MS, +shop.createdAt))
}

/**
 * Adds the orders since then that we never heard of, and brings those that changed since our copy up to date. Throws when
 * the list cannot be read. An order that cannot is left out, and makes the answer false unless the store no longer has it.
 * After a gap those with a refund are read whatever our copy: a later event may have hidden that its webhook was lost.
 */
async function fetchOrders(db: Db, shop: ShopContext, key: ShopKey, since: Date, afterGap: boolean): Promise<boolean> {
  const { api } = shop.admin
  const recent = new Map<string, { updatedAt: Date; refunded: boolean }>()
  // Newest first
  for (let offset = 0; ; offset += PAGE) {
    const { items } = await api.get('/orders', { params: { query: { limit: PAGE, offset } } })
    const inTime = items.filter((o) => new Date(o.createdAt) >= since)
    for (const { id, updatedAt, financialStatus } of inTime)
      recent.set(id, { updatedAt: new Date(updatedAt), refunded: financialStatus.endsWith('refunded') })
    if (inTime.length < PAGE) break
  }
  if (recent.size === 0) return true
  const known = await db
    .select({ id: orders.orderId, stateAt: orders.stateAt })
    .from(orders)
    .where(and(ofShop(orders, key), inArray(orders.orderId, [...recent.keys()])))
  for (const { id, stateAt } of known) {
    const { updatedAt, refunded } = recent.get(id)!
    if (stateAt && stateAt >= updatedAt && !(afterGap && refunded)) recent.delete(id)
  }
  let complete = true
  for (const id of recent.keys())
    try {
      const order = (await api.get('/orders/{id}', { params: { path: { id } } })) as StoreOrder
      await whenReady(db, key, async (tx) => {
        await saveOrder(tx, key, order, {})
        const variantIds = order.items.flatMap((i) => i.variantId ?? [])
        await linkOrders(tx, key, variantIds)
      })
    } catch (error) {
      const { status } = error as { status?: number }
      if (status !== 404) complete = false
      log.warn({ ...key, orderId: id, reason: reasonOf(error), status }, 'Order could not be read')
    }
  return complete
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

/** The difference as it is now: an event applied since the check may explain some of it */
export const differenceNow = async (db: Db | Tx, key: ShopKey, { variantId, liveQuantity, readAt }: Drift) =>
  liveQuantity - (await balanceAt(db, key, variantId, readAt))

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
  if ((await differenceNow(tx, key, drift)) === 0) return false
  const { reason: type, note, userId } = input
  const reading = { variantId, liveQuantity, readAt, type, source: `accepted:${randomUUID()}`, note, userId }
  // Units that come in cost what the last ones did, as in an adjustment
  const unitCostMinor = await latestUnitCost(tx, key, variantId)
  const posted = await postReading(tx, key, { ...reading, unitCostMinor })
  await reviewReadings(tx, key, variantId, readAt)
  return posted !== null
}

/** The app is not installed there any more: the store refuses the token (401), its scopes (403), or to give one */
const isRefusal = (error: unknown): boolean => {
  const { status, code } = error as { status?: number; code?: string }
  return status === 401 || status === 403 || code === 'invalid_grant'
}

/**
 * A job to run every minute or so: sets up the shops that are due, then checks their stock. That is each hour, or every
 * 5 minutes while something differs or the shop is not ready. A shop that refuses the app is asked again after an hour.
 * The setup resumes one that was cut short, and repairs the subscription, without anyone opening the app.
 */
export function driftTimer(
  db: Db,
  shopFor: (key: ShopKey) => Promise<ShopContext>,
  appUrl: string,
  clock = () => new Date(),
): () => Promise<void> {
  const last = new Map<string, { at: Date; refused: boolean }>()
  return async () => {
    const differs = db
      .select({ one: sql`1` })
      .from(drifts)
      .where(and(eq(drifts.instance, shops.instance), eq(drifts.shopId, shops.shopId)))
    const all = await db
      .select({
        instance: shops.instance,
        shopId: shops.shopId,
        soon: sql<boolean>`${shops.syncState} <> 'ready' or exists (${differs})`,
      })
      .from(shops)
    for (const { soon, ...key } of all) {
      const id = `${key.instance}|${key.shopId}`
      const before = last.get(id)
      const now = clock()
      if (before && +now - +before.at < (soon && !before.refused ? SETTLE_MS : HOUR_MS)) continue
      let refused = false
      try {
        const shop = await shopFor(key)
        await setUp(db, shop, appUrl)
        // The setup may have taken minutes
        await checkDrift(db, shop, clock())
      } catch (error) {
        refused = isRefusal(error)
        if (refused) log.info(key, 'The store refuses the app, its stock is checked again in an hour')
        else log.error({ err: error, ...key }, 'Setup or stock check failed')
      }
      last.set(id, { at: now, refused })
    }
  }
}
