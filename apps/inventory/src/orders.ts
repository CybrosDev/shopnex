// The app's copy of orders (no customer data), and the links from stock movements to them. The store takes stock once per
// variant of an order, but gives it back once per line, so sales are matched to variants and returns to lines.
import { type SQL, and, arrayContained, eq, isNotNull, isNull, like, not, notExists, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { tryCostVariant } from './costing'
import type { ShopKey, Tx } from './db'
import { type Timed, matchNearest } from './matching'
import { movements, orderLines, orders } from './schema'

/** What we use of an order as the store's API and webhooks give it */
export type StoreOrder = {
  id: string
  orderNumber: number
  channelId: string | null
  currency: string
  financialStatus: string
  cancelledAt: string | null
  totalCents: number
  taxesIncluded: boolean
  taxLines: { title: string; ratePercent: number; amountCents: number }[]
  createdAt: string
  updatedAt: string
  items: {
    id: string
    productId: string | null
    variantId: string | null
    title: string
    variantTitle: string | null
    sku: string | null
    unitPriceCents: number
    quantity: number
    discountCents: number
  }[]
  /** Not in what we keep of a webhook */
  transactions?: { id: string; kind: string; status: string; amountCents: number }[]
}

const ofShop = (table: typeof orders | typeof orderLines | typeof movements, key: ShopKey) =>
  and(eq(table.instance, key.instance), eq(table.shopId, key.shopId))

/**
 * Adds the order or brings it up to date. `stateAt` is the store's time of this copy (by default when the order last
 * changed): a copy older than the one we have adds only its event times, a cancellation, which is never undone, and refunds.
 * Call `linkOrders` for its variants afterwards.
 */
export async function saveOrder(
  tx: Tx,
  key: ShopKey,
  order: StoreOrder,
  at: { createdEventAt?: Date; cancelEventAt?: Date; stateAt?: Date },
): Promise<void> {
  const state = {
    number: String(order.orderNumber),
    channelId: order.channelId,
    currency: order.currency,
    financialStatus: order.financialStatus,
    totalMinor: order.totalCents,
    taxesIncluded: order.taxesIncluded,
    taxLines: order.taxLines.map((t) => ({ title: t.title, ratePercent: t.ratePercent, amountMinor: t.amountCents })),
    stateAt: at.stateAt ?? new Date(order.updatedAt),
  }
  if (at.createdEventAt) await unlinkGuess(tx, key, order.id)
  await tx
    .insert(orders)
    .values({
      ...key,
      ...state,
      orderId: order.id,
      placedAt: new Date(order.createdAt),
      createdEventAt: at.createdEventAt,
      cancelledAt: order.cancelledAt ? new Date(order.cancelledAt) : null,
      cancelEventAt: at.cancelEventAt,
    })
    .onConflictDoUpdate({
      target: [orders.instance, orders.shopId, orders.orderId],
      // `least` skips nulls
      set: {
        createdEventAt: sql`least(${orders.createdEventAt}, excluded.created_event_at)`,
        cancelledAt: sql`least(${orders.cancelledAt}, excluded.cancelled_at)`,
        cancelEventAt: sql`least(${orders.cancelEventAt}, excluded.cancel_event_at)`,
      },
    })
  await tx
    .update(orders)
    .set(state)
    .where(
      and(ofShop(orders, key), eq(orders.orderId, order.id), sql`${orders.stateAt} <= ${state.stateAt.toISOString()}`),
    )
  // All refunds up to now. They only grow in number, so this is older than what we have only when we know one that it lacks
  const refunds = order.transactions?.filter((t) => t.kind === 'refund' && t.status === 'success') ?? []
  if (refunds.length > 0) {
    const refundIds = refunds.map((t) => t.id)
    await tx
      .update(orders)
      .set({ refundIds, refundedMinor: refunds.reduce((sum, t) => sum + t.amountCents, 0) })
      .where(and(ofShop(orders, key), eq(orders.orderId, order.id), arrayContained(orders.refundIds, refundIds)))
  }
  if (order.items.length === 0) return
  // Lines never change in the store, except that a deleted product or variant is no longer named: keep what we had
  await tx
    .insert(orderLines)
    .values(
      order.items.map((i) => ({
        ...key,
        lineId: i.id,
        orderId: order.id,
        variantId: i.variantId,
        productId: i.productId,
        title: i.title,
        variantTitle: i.variantTitle,
        sku: i.sku,
        unitPriceMinor: i.unitPriceCents,
        quantity: i.quantity,
        discountMinor: i.discountCents,
      })),
    )
    .onConflictDoNothing()
}

/**
 * Without its created event, an order's sales were linked by the time it was placed, which can be off by one order in a
 * burst. Now that the event is here, free them, so that `linkOrders` matches them and their neighbours again.
 */
async function unlinkGuess(tx: Tx, key: ShopKey, orderId: string): Promise<void> {
  const order = and(ofShop(orders, key), eq(orders.orderId, orderId), isNull(orders.createdEventAt))
  if ((await tx.$count(orders, order)) === 0) return
  await tx
    .update(movements)
    .set({ orderId: null })
    .where(
      and(
        ofShop(movements, key),
        eq(movements.orderId, orderId),
        eq(movements.type, 'sale'),
        not(like(movements.source, 'recovered:%')),
      ),
    )
}

// When the store took the stock of an order, or gave it back. Without the event, the order's own time is close enough
const soldAt = sql`coalesce(${orders.createdEventAt}, ${orders.placedAt})`.mapWith(orders.placedAt)
const cancelledAt = sql`coalesce(${orders.cancelEventAt}, ${orders.cancelledAt})`.mapWith(orders.placedAt)

/** Links sales to orders, and returned units to the lines of cancelled orders */
export async function linkOrders(tx: Tx, key: ShopKey, variantIds: string[]): Promise<void> {
  const orderOfLine = and(ofShop(orders, key), eq(orders.orderId, orderLines.orderId))
  const holds = (type: 'sale' | 'sale_returned') =>
    and(ofShop(movements, key), eq(movements.type, type), eq(movements.variantId, orderLines.variantId))
  for (const variantId of new Set(variantIds)) {
    const line = and(ofShop(orderLines, key), eq(orderLines.variantId, variantId))
    await link(tx, key, variantId, 'sale', soldAt, (near) =>
      tx
        .select({
          id: orders.orderId,
          orderId: orders.orderId,
          quantity: sql`sum(${orderLines.quantity})`.mapWith(Number),
          at: soldAt,
          followsEvent: sql<boolean>`${orders.createdEventAt} is not null`,
          movementId: movements.id,
        })
        .from(orderLines)
        .innerJoin(orders, orderOfLine)
        .leftJoin(movements, and(holds('sale'), eq(movements.orderId, orders.orderId)))
        .where(and(line, near))
        .groupBy(orders.orderId, soldAt, orders.createdEventAt, movements.id),
    )
    await link(tx, key, variantId, 'sale_returned', cancelledAt, (near) =>
      tx
        .select({
          id: orderLines.lineId,
          orderId: orders.orderId,
          quantity: orderLines.quantity,
          at: cancelledAt,
          followsEvent: sql<boolean>`true`, // `cancelled_at` too is set after the units are back
          movementId: movements.id,
        })
        .from(orderLines)
        .innerJoin(orders, orderOfLine)
        .leftJoin(movements, and(holds('sale_returned'), eq(movements.orderLineId, orderLines.lineId)))
        .where(and(line, isNotNull(cancelledAt), near)),
    )
    // A return may have waited for its order
    await tryCostVariant(tx, key, variantId)
  }
}

type Candidate = Omit<Timed, 'variantId'> & { orderId: string; movementId: string | null }

/**
 * Matches the movements around those without an order again, also the ones that have one: when events arrive out of
 * order, a sale may first have been given the order of its neighbour. What was recovered from an order stays with it.
 */
async function link(
  tx: Tx,
  key: ShopKey,
  variantId: string,
  type: 'sale' | 'sale_returned',
  time: SQL<Date>,
  candidatesNear: (near: SQL) => Promise<Candidate[]>,
): Promise<void> {
  const loose = alias(movements, 'loose')
  const near = (at: SQL | typeof movements.liveAt) =>
    sql`exists (${tx
      .select({ one: sql`1` })
      .from(loose)
      .where(
        and(
          eq(loose.instance, key.instance),
          eq(loose.shopId, key.shopId),
          eq(loose.variantId, variantId),
          eq(loose.type, type),
          isNull(loose.orderId),
          sql`${loose.liveAt} between ${at} - interval '1 minute' and ${at} + interval '1 minute'`,
        ),
      )})`
  const moves = await tx
    .select({
      id: movements.id,
      quantity: sql`abs(${movements.quantity})`.mapWith(Number),
      at: sql`${movements.liveAt}`.mapWith(orders.placedAt),
      orderId: movements.orderId,
      lineId: movements.orderLineId,
    })
    .from(movements)
    .where(
      and(
        ofShop(movements, key),
        eq(movements.variantId, variantId),
        eq(movements.type, type),
        not(like(movements.source, 'recovered:%')),
        near(movements.liveAt),
      ),
    )
  if (moves.length === 0) return
  const heldBy = (m: (typeof moves)[number]) => (type === 'sale' ? m.orderId : m.lineId)
  // Leave out both sides of a pair that is only half within reach
  const moveIds = new Set(moves.map((m) => m.id))
  const candidates = (await candidatesNear(near(time))).filter((c) => !c.movementId || moveIds.has(c.movementId))
  const byId = new Map(candidates.map((c) => [c.id, c]))
  const free = moves.filter((m) => !heldBy(m) || byId.has(heldBy(m)!))
  const timed = <T extends { id: string; quantity: number; at: Date }>(rows: T[]) =>
    rows.map((r) => ({ ...r, variantId }))
  const matched = new Map(matchNearest(timed(free), timed(candidates)).map((p) => [p.eventId, byId.get(p.candidateId)]))
  for (const move of free) {
    const to = matched.get(move.id)
    if ((to?.id ?? null) === heldBy(move)) continue
    await tx
      .update(movements)
      .set({ orderId: to?.orderId ?? null, ...(type === 'sale_returned' && { orderLineId: to?.id ?? null }) })
      .where(and(ofShop(movements, key), eq(movements.id, move.id)))
  }
}

/** What each order took of a variant, for orders without a sale movement: a stock event was lost, or stock not tracked */
export async function unexplainedOrderGroups(
  tx: Tx,
  key: ShopKey,
  variantId: string,
): Promise<{ orderId: string; quantity: number; at: Date; cancelledAt: Date | null }[]> {
  return tx
    .select({
      orderId: orders.orderId,
      quantity: sql`sum(${orderLines.quantity})`.mapWith(Number),
      at: soldAt,
      cancelledAt: cancelledAt as SQL<Date | null>,
    })
    .from(orderLines)
    .innerJoin(orders, and(ofShop(orders, key), eq(orders.orderId, orderLines.orderId)))
    .where(
      and(
        ofShop(orderLines, key),
        eq(orderLines.variantId, variantId),
        notExists(
          tx
            .select({ one: sql`1` })
            .from(movements)
            .where(
              and(
                ofShop(movements, key),
                eq(movements.variantId, variantId),
                eq(movements.type, 'sale'),
                eq(movements.orderId, orders.orderId),
              ),
            ),
        ),
      ),
    )
    .groupBy(orders.orderId, soldAt, cancelledAt)
    .orderBy(soldAt, orders.orderId)
}
