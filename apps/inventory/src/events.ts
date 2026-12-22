// Turns what the store tells us into ledger entries. Webhooks arrive late, twice and in any order: a movement is always
// recorded (the ledger's late rule keeps the balance right), but the state of a variant or an order only moves forward.
import { type SQL, and, eq, isNull, like, not, sql } from 'drizzle-orm'
import type { ShopKey, Tx } from './db'
import { balanceAt, postEvent, postReading, setLive } from './ledger'
import { matchNearest } from './matching'
import { type StoreOrder, linkOrders, saveOrder } from './orders'
import { finish } from './outbox'
import { movements, orderLines, orders, variants } from './schema'
import { text } from './text'

export type StoreEvent = { id: string /* webhook-id */; type: string; at: Date; data: unknown }

type StockEvent = {
  variantId: string
  productId: string
  sku: string | null
  /** After the change; null when tracking stopped */
  inventoryQuantity: number | null
  /** Null when the variant was not tracked before or is not now. Otherwise not to be trusted: two changes at once */
  change: number | null
  reason: 'order' | 'restock' | 'edit'
  updatedAt: string
  /** Set on a change this app asked for */
  adjustmentId?: string
}
type StoreVariant = { id: string; title: string; sku: string | null; inventoryQuantity: number | null }
/** What we use of a product as the store's API and webhooks give it */
export type StoreProduct = { id: string; title: string; variants: StoreVariant[] }
type RefundedOrder = StoreOrder & { refund: { id: string; amountCents: number } }

type VariantRow = typeof variants.$inferSelect

const ofVariant = (key: ShopKey, variantId: string) =>
  and(eq(variants.instance, key.instance), eq(variants.shopId, key.shopId), eq(variants.variantId, variantId))
const ofShop = (key: ShopKey) => and(eq(movements.instance, key.instance), eq(movements.shopId, key.shopId))

const isCurrent = (row: VariantRow, at: Date) => !row.stateAt || at >= row.stateAt

async function findVariant(tx: Tx, key: ShopKey, variantId: string): Promise<VariantRow | undefined> {
  const [row] = await tx.select().from(variants).where(ofVariant(key, variantId))
  return row
}

const setVariant = (tx: Tx, key: ShopKey, variantId: string, set: Partial<VariantRow>) =>
  tx.update(variants).set(set).where(ofVariant(key, variantId))

export async function applyEvent(tx: Tx, key: ShopKey, event: StoreEvent): Promise<void> {
  switch (event.type) {
    case 'inventory.updated':
      return applyStock(tx, key, event, event.data as StockEvent)
    case 'order.created':
    case 'order.paid':
    case 'order.cancelled':
    case 'order.refunded':
      return applyOrder(tx, key, event)
    case 'product.created':
    case 'product.updated':
      return applyProduct(tx, key, event, event.data as StoreProduct)
    case 'product.deleted': {
      const { id } = event.data as { id: string }
      for (const variantId of await listVariants(tx, key, id))
        await applyRemovedVariant(tx, key, variantId, event.at, `event:${event.id}:${variantId}`)
    }
  }
}

async function applyStock(tx: Tx, key: ShopKey, event: StoreEvent, data: StockEvent): Promise<void> {
  const { variantId, inventoryQuantity: quantity } = data
  const at = new Date(data.updatedAt)
  const source = `event:${event.id}`
  const row = await findVariant(tx, key, variantId)
  const state = { sku: data.sku, liveQuantity: quantity, stateAt: at }

  if (data.adjustmentId) {
    // Its answer may have been lost, or be on its way
    await finish(tx, key, data.adjustmentId, { inventoryQuantity: quantity!, updatedAt: at })
    const [movement] = await tx
      .select({ id: movements.id })
      .from(movements)
      .where(and(ofShop(key), eq(movements.source, `outbox:${data.adjustmentId}`)))
    if (movement) await setLive(tx, key, movement.id, at)
    await applyAdjusted(tx, key, variantId, quantity!, at, data.sku)
  } else if (data.reason === 'edit') {
    await applyEdit(tx, key, row, data, at, source)
  } else {
    if (data.reason === 'restock')
      await postEvent(tx, key, {
        variantId,
        quantity: data.change!,
        type: 'sale_returned',
        source,
        liveAt: at,
        eventId: event.id,
      })
    else await applySale(tx, key, event, variantId, data.change!, at)
    // Every movement has a variant to show. Without a state, so any product event or edit still counts as newer
    if (!row)
      await tx.insert(variants).values({
        ...key,
        variantId,
        productId: data.productId,
        productTitle: '',
        variantTitle: '',
        sku: data.sku,
      })
    // Tracking starts with an edit or a product event, which may still be on its way: it brings the opening balance
    if (row?.tracked && isCurrent(row, at)) await setVariant(tx, key, variantId, state)
    await linkOrders(tx, key, [variantId])
  }
  await reviewReadings(tx, key, variantId, at)
}

/** Brings a variant up to date with a change that this app asked for, unless there is newer news of it */
export async function applyAdjusted(
  tx: Tx,
  key: ShopKey,
  variantId: string,
  quantity: number,
  at: Date,
  sku?: string | null,
): Promise<void> {
  const row = await findVariant(tx, key, variantId)
  if (!row || !isCurrent(row, at)) return
  // It started tracking when that is all there is to its number. Otherwise we have yet to hear of the start
  if (row.tracked || quantity === (await balanceAt(tx, key, variantId, at)))
    await setVariant(tx, key, variantId, { sku, tracked: true, liveQuantity: quantity, stateAt: at })
}

/** A sale that was already recovered from its order is only linked to its event */
async function applySale(tx: Tx, key: ShopKey, event: StoreEvent, variantId: string, quantity: number, at: Date) {
  const applied = await tx.$count(movements, and(ofShop(key), eq(movements.eventId, event.id)))
  if (applied > 0) return
  const recovered = await tx
    .select({ id: movements.id, variantId: movements.variantId, quantity: movements.quantity, at: movements.liveAt })
    .from(movements)
    .where(
      and(
        ofShop(key),
        eq(movements.variantId, variantId),
        eq(movements.type, 'sale'),
        like(movements.source, 'recovered:%'),
        isNull(movements.eventId),
      ),
    )
  const [match] = matchNearest(
    [{ id: event.id, variantId, quantity, at }],
    recovered.map((r) => ({ ...r, at: r.at! })),
  )
  if (match)
    await tx
      .update(movements)
      .set({ eventId: event.id })
      .where(and(ofShop(key), eq(movements.id, match.candidateId)))
  else
    await postEvent(tx, key, {
      variantId,
      quantity,
      type: 'sale',
      source: `event:${event.id}`,
      liveAt: at,
      eventId: event.id,
    })
}

async function applyEdit(
  tx: Tx,
  key: ShopKey,
  row: VariantRow | undefined,
  data: StockEvent,
  at: Date,
  source: string,
): Promise<void> {
  const { variantId, inventoryQuantity: quantity } = data
  const current = !row || isCurrent(row, at)
  if (quantity === null) await stopTracking(tx, key, variantId, at, source)
  else {
    // `change` is null when tracking started. A product event may have opened the balance already
    const starts =
      !row ||
      (current && !row.tracked) ||
      (data.change === null && (await balanceAt(tx, key, variantId, at)) !== quantity)
    const type = starts ? 'opening' : 'store_edit'
    await postReading(tx, key, { variantId, liveQuantity: quantity, readAt: at, type, source })
  }
  if (!current) return
  const state = { sku: data.sku, tracked: quantity !== null, liveQuantity: quantity, removedAt: null, stateAt: at }
  if (row) await setVariant(tx, key, variantId, state)
  // The next product event, sync or stock check fills in the titles
  else
    await tx
      .insert(variants)
      .values({ ...key, ...state, variantId, productId: data.productId, productTitle: '', variantTitle: '' })
}

export const stopTracking = (tx: Tx, key: ShopKey, variantId: string, at: Date, source: string) =>
  postReading(tx, key, {
    variantId,
    liveQuantity: 0,
    readAt: at,
    type: 'store_edit',
    source,
    note: text.notes.stoppedTracking,
  })

async function applyOrder(tx: Tx, key: ShopKey, event: StoreEvent): Promise<void> {
  const order = event.data as StoreOrder
  await saveOrder(tx, key, order, {
    createdEventAt: event.type === 'order.created' ? event.at : undefined,
    cancelEventAt: event.type === 'order.cancelled' ? event.at : undefined,
    stateAt: event.at,
  })
  if (event.type === 'order.refunded') {
    const { refund } = event.data as RefundedOrder
    await tx
      .update(orders)
      .set({
        refundedMinor: sql`${orders.refundedMinor} + ${refund.amountCents}`,
        refundIds: sql`array_append(${orders.refundIds}, ${refund.id})`,
      })
      .where(
        and(
          eq(orders.instance, key.instance),
          eq(orders.shopId, key.shopId),
          eq(orders.orderId, order.id),
          not(sql`${refund.id} = any(${orders.refundIds})`),
        ),
      )
  }
  // Our lines, not the event's: it no longer names a variant that was deleted since
  const lines = await tx
    .select({ variantId: orderLines.variantId })
    .from(orderLines)
    .where(
      and(eq(orderLines.instance, key.instance), eq(orderLines.shopId, key.shopId), eq(orderLines.orderId, order.id)),
    )
  await linkOrders(
    tx,
    key,
    lines.flatMap((l) => l.variantId ?? []),
  )
}

async function applyProduct(tx: Tx, key: ShopKey, event: StoreEvent, product: StoreProduct): Promise<void> {
  const { at } = event
  for (const v of product.variants) {
    const source = `event:${event.id}:${v.id}`
    const row = await findVariant(tx, key, v.id)
    const titles = { productTitle: product.title, variantTitle: v.title }
    if (row && !isCurrent(row, at)) {
      // Known from an edit only: an old title is better than none
      if (!row.productTitle) await setVariant(tx, key, v.id, titles)
      continue
    }
    const tracked = v.inventoryQuantity !== null
    const state = { ...titles, sku: v.sku, tracked, liveQuantity: v.inventoryQuantity, removedAt: null, stateAt: at }
    if (row) await setVariant(tx, key, v.id, state)
    else await tx.insert(variants).values({ ...key, ...state, variantId: v.id, productId: product.id })
    // Saving a product's options sends no stock event. Another number for a variant that stays tracked is left to the
    // drift check, as this event cannot tell it from a sale that we have yet to hear of
    if (v.inventoryQuantity !== null && !row?.tracked)
      await postReading(tx, key, {
        variantId: v.id,
        liveQuantity: v.inventoryQuantity,
        readAt: at,
        type: 'opening',
        source,
      })
    else if (v.inventoryQuantity === null && row?.tracked) await stopTracking(tx, key, v.id, at, source)
    else continue
    await reviewReadings(tx, key, v.id, at)
  }
  const listed = new Set(product.variants.map((v) => v.id))
  for (const variantId of await listVariants(tx, key, product.id))
    if (!listed.has(variantId)) await applyRemovedVariant(tx, key, variantId, at, `event:${event.id}:${variantId}`)
}

async function listVariants(tx: Tx, key: ShopKey, productId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: variants.variantId })
    .from(variants)
    .where(
      and(
        eq(variants.instance, key.instance),
        eq(variants.shopId, key.shopId),
        eq(variants.productId, productId),
        isNull(variants.removedAt),
      ),
    )
  return rows.map((r) => r.id)
}

/** Closes a variant that is gone from the store since `at`. Does nothing when we have newer news of it */
export async function applyRemovedVariant(
  tx: Tx,
  key: ShopKey,
  variantId: string,
  at: Date,
  source: string,
): Promise<void> {
  const row = await findVariant(tx, key, variantId)
  if (!row || row.removedAt || !isCurrent(row, at)) return
  await postReading(tx, key, { variantId, liveQuantity: 0, readAt: at, type: 'variant_removed', source })
  await setVariant(tx, key, variantId, { tracked: false, liveQuantity: null, removedAt: at, stateAt: at })
  await reviewReadings(tx, key, variantId, at)
}

/**
 * Decides what staff should look at among a variant's readings since `from`: a removal with units left, and an edit that
 * put the stock back to what it was before a change of the 24 hours before it, but not from before an opening, when the
 * ledger did not know the store's number. Call it after each dated movement, as one
 * that arrives late can change the answer for a later reading. What staff already settled stays as it is.
 */
export async function reviewReadings(tx: Tx, key: ShopKey, variantId: string, from: Date): Promise<void> {
  const ours: SQL | undefined = and(ofShop(key), eq(movements.variantId, variantId))
  await tx.execute(sql`
    with known as (
      select id, live_at, type, note, is_reading, quantity,
        sum(quantity) over (order by live_at) as after,
        sum(quantity) over (order by live_at) - sum(quantity) over (partition by live_at) as before
      from ${movements} where ${ours} and live_at is not null
    ), reviewed as (
      select r.id, case
        when r.type = 'variant_removed' and r.before > 0 then 'variant_removed'
        when r.type = 'store_edit' and r.note is null and r.after <> r.before and exists (
          select 1 from known m
          where not m.is_reading and m.type <> 'correction' and m.quantity <> 0
            and m.live_at < r.live_at and m.live_at >= r.live_at - interval '24 hours' and m.before = r.after
            and not exists (
              select 1 from known o where o.type = 'opening' and o.live_at between m.live_at and r.live_at
            )
        ) then 'possible_overwrite'
      end as review
      from known r
      where r.is_reading and r.type in ('store_edit', 'variant_removed') and r.live_at >= ${from.toISOString()}
    )
    update ${movements} set review = reviewed.review from reviewed
    where ${movements.id} = reviewed.id and ${ours} and ${movements.resolution} is null
      and ${movements.review} is distinct from reviewed.review`)
}

const VARIANT = ['id', 'title', 'sku', 'inventoryQuantity']
const ORDER = [
  'id',
  'orderNumber',
  'channelId',
  'currency',
  'financialStatus',
  'cancelledAt',
  'totalCents',
  'taxesIncluded',
  'createdAt',
  'updatedAt',
]
const LINE = [
  'id',
  'productId',
  'variantId',
  'title',
  'variantTitle',
  'sku',
  'unitPriceCents',
  'quantity',
  'discountCents',
]

/** Only the fields used here, by name, so that customer data and whatever the store adds later are never stored */
export function stripEvent(type: string, data: unknown): unknown {
  const from = (data ?? {}) as Record<string, unknown>
  const pick = (row: unknown, fields: string[]) =>
    Object.fromEntries(Object.entries(row ?? {}).filter(([name]) => fields.includes(name)))
  const list = (name: string, fields: string[]) => ((from[name] ?? []) as unknown[]).map((row) => pick(row, fields))
  switch (type) {
    case 'inventory.updated':
      return pick(from, [
        'variantId',
        'productId',
        'sku',
        'inventoryQuantity',
        'change',
        'reason',
        'updatedAt',
        'adjustmentId',
      ])
    case 'product.created':
    case 'product.updated':
      return { ...pick(from, ['id', 'title']), variants: list('variants', VARIANT) }
    case 'product.deleted':
      return pick(from, ['id'])
    case 'order.created':
    case 'order.paid':
    case 'order.cancelled':
    case 'order.refunded':
      return {
        ...pick(from, ORDER),
        items: list('items', LINE),
        taxLines: list('taxLines', ['title', 'ratePercent', 'amountCents']),
        ...(type === 'order.refunded' && { refund: pick(from.refund, ['id', 'amountCents']) }),
      }
    default:
      return {}
  }
}
