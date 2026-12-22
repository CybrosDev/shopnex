// The stock ledger. The store owns the live number; this is the list of changes that explains it. `live_at` is the
// store's time at which its number changed. A reading is a movement made from looking at the store's number: it holds the
// difference that made the ledger agree at that moment, so it already includes everything that happened before it, also
// what this app hears of later. Call the writing functions inside `withShop`, whose lock makes check-then-insert safe.
import { type SQL, and, asc, desc, eq, getTableColumns, gte, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm'
import { tryCostVariant } from './costing'
import type { Db, ShopKey, Tx } from './db'
import { type MovementType, locations, movements } from './schema'

export type { MovementType }
export type AdjustReason = Extract<
  MovementType,
  'damaged' | 'lost' | 'internal_use' | 'found' | 'recount' | 'customer_return'
>
export type Movement = typeof movements.$inferSelect
export type NewMovement = {
  variantId: string
  quantity: number
  type: MovementType
  /** Where it came from: a source is recorded once per shop */
  source: string
  /** When the store's number changed, null when it is not in the store yet */
  liveAt: Date | null
  note?: string
  userId?: string
  orderId?: string
  orderLineId?: string
  eventId?: string
  isReading?: boolean
  correctsId?: string
  inCostMinor?: number | null
  /** Of the cost. By default the shop's */
  currency?: string
  review?: 'possible_overwrite' | 'variant_removed'
}

const ofShop = (key: ShopKey) => and(eq(movements.instance, key.instance), eq(movements.shopId, key.shopId))
const ofVariant = (key: ShopKey, variantId: string) => and(ofShop(key), eq(movements.variantId, variantId))

/** Adds a movement as it is, and costs it. Every movement goes through here. Null when its source was already recorded */
export async function post(tx: Tx, key: ShopKey, m: NewMovement): Promise<Movement | null> {
  const [location] = await tx
    .select({ id: locations.id })
    .from(locations)
    .where(and(eq(locations.instance, key.instance), eq(locations.shopId, key.shopId), eq(locations.isDefault, true)))
  const [movement] = await tx
    .insert(movements)
    .values({ ...m, instance: key.instance, shopId: key.shopId, locationId: location!.id })
    .onConflictDoNothing({ target: [movements.instance, movements.shopId, movements.source] })
    .returning()
  if (!movement) return null
  await tryCostVariant(tx, key, m.variantId)
  return movement
}

async function sum(tx: Db | Tx, where: SQL | undefined): Promise<number> {
  const [row] = await tx
    .select({ total: sql`coalesce(sum(${movements.quantity}), 0)`.mapWith(Number) })
    .from(movements)
    .where(where)
  return row!.total
}

/** Every movement, also those not in the store yet */
export const balance = (tx: Tx, key: ShopKey, variantId: string): Promise<number> => sum(tx, ofVariant(key, variantId))

/** What the store's number was at a moment, as far as the ledger knows */
export const balanceAt = (tx: Db | Tx, key: ShopKey, variantId: string, at: Date): Promise<number> =>
  sum(tx, and(ofVariant(key, variantId), lte(movements.liveAt, at)))

/** `balanceAt` for many variants. One without movements is left out */
export async function balancesAt(tx: Tx, key: ShopKey, variantIds: string[], at: Date): Promise<Map<string, number>> {
  const rows = await tx
    .select({ id: movements.variantId, total: sql`sum(${movements.quantity})`.mapWith(Number) })
    .from(movements)
    .where(and(ofShop(key), inArray(movements.variantId, variantIds), lte(movements.liveAt, at)))
    .groupBy(movements.variantId)
  return new Map(rows.map((r) => [r.id, r.total]))
}

const recorded = async (tx: Tx, key: ShopKey, source: string): Promise<boolean> =>
  (await tx.$count(movements, and(ofShop(key), eq(movements.source, source)))) > 0

/**
 * The late rule: a reading taken at or after `liveAt` already includes this change, so the earliest such reading gets an
 * opposite correction. That one is enough: readings after it were compared with a balance that includes it.
 * Of two readings in the same millisecond, the first to arrive wins: the second's difference is taken back here.
 */
async function offsetLater(
  tx: Tx,
  key: ShopKey,
  m: { variantId: string; quantity: number; source: string; liveAt: Date },
): Promise<void> {
  if (m.quantity === 0) return
  const [reading] = await tx
    .select({ id: movements.id, liveAt: movements.liveAt })
    .from(movements)
    .where(and(ofVariant(key, m.variantId), eq(movements.isReading, true), gte(movements.liveAt, m.liveAt)))
    .orderBy(asc(movements.liveAt), asc(movements.seq))
    .limit(1)
  if (!reading) return
  await post(tx, key, {
    variantId: m.variantId,
    quantity: -m.quantity,
    type: 'correction',
    source: `correction:${m.source}`,
    liveAt: reading.liveAt,
    correctsId: reading.id,
  })
}

/** Adds a change the store reported, which may arrive late. Null when its source was already recorded */
export async function postEvent(tx: Tx, key: ShopKey, m: NewMovement & { liveAt: Date }): Promise<Movement | null> {
  if (await recorded(tx, key, m.source)) return null
  await offsetLater(tx, key, m)
  return post(tx, key, m)
}

/**
 * Makes the ledger agree with the store's number at `readAt`. Null when the source was already recorded, or when the
 * reading is older than the variant's first opening, so there is no baseline to compare it with.
 */
export async function postReading(
  tx: Tx,
  key: ShopKey,
  r: {
    variantId: string
    liveQuantity: number
    readAt: Date
    type: MovementType
    source: string
    note?: string
    userId?: string
    review?: NewMovement['review']
    /** Of units that the reading brings in, null when unknown */
    unitCostMinor?: number | null
  },
): Promise<Movement | null> {
  const { liveQuantity, readAt, unitCostMinor, ...rest } = r
  if (await recorded(tx, key, r.source)) return null
  const [opening] = await tx
    .select({ liveAt: movements.liveAt })
    .from(movements)
    .where(and(ofVariant(key, r.variantId), eq(movements.type, 'opening')))
    .orderBy(asc(movements.liveAt))
    .limit(1)
  if (opening?.liveAt && readAt < opening.liveAt) return null
  const quantity = liveQuantity - (await balanceAt(tx, key, r.variantId, readAt))
  // Also posted when there is no difference: a change that happened before this reading may still arrive, and
  // `offsetLater` must find the reading to know that its number already included it
  const inCostMinor = quantity > 0 && unitCostMinor != null ? unitCostMinor * quantity : undefined
  const movement = { ...rest, quantity, inCostMinor, liveAt: readAt }
  await offsetLater(tx, key, movement)
  return post(tx, key, { ...movement, isReading: true })
}

/** Dates a movement that was not in the store yet. Does nothing when it already has a time */
export async function setLive(tx: Tx, key: ShopKey, movementId: string, at: Date): Promise<void> {
  const [movement] = await tx
    .update(movements)
    .set({ liveAt: at })
    .where(and(ofShop(key), eq(movements.id, movementId), isNull(movements.liveAt)))
    .returning()
  if (movement) await offsetLater(tx, key, { ...movement, liveAt: at })
}

/**
 * A variant's movements with the balance after each, newest first; those not in the store yet come before all others.
 * Readings that found no difference are left out, except openings. `before` is the `seq` of the last movement on the
 * previous page.
 */
export async function history(
  db: Db | Tx,
  key: ShopKey,
  variantId: string,
  page: { limit: number; before?: number },
): Promise<(Movement & { balance: number })[]> {
  const time = sql`coalesce(${movements.liveAt}, 'infinity')`
  const running = db.$with('running').as(
    db
      .select({
        ...getTableColumns(movements),
        time: time.as('time'),
        balance: sql`sum(${movements.quantity}) over (order by ${time}, ${movements.seq})`
          .mapWith(Number)
          .as('balance'),
      })
      .from(movements)
      .where(ofVariant(key, variantId)),
  )
  const found = await db
    .with(running)
    .select()
    .from(running)
    .where(
      and(
        or(ne(running.quantity, 0), eq(running.type, 'opening')),
        page.before === undefined
          ? undefined
          : sql`(${running.time}, ${running.seq}) < (select c.time, c.seq from running c where c.seq = ${page.before})`,
      ),
    )
    .orderBy(desc(running.time), desc(running.seq))
    .limit(page.limit)
  return found.map(({ time: _, ...movement }) => movement)
}
