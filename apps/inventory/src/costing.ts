// What the stock cost, first in, first out. Units that come in make a layer; units that go out take from the oldest layers
// by allocations, or wait for the next layer when there are none left. Movements are costed once each, in the order they
// were recorded, whatever their store time. Always true of a variant: what its layers have left minus the units that wait
// is the sum of its costed movements, and the parts of a layer with a cost add up to that cost.
// Call the functions with a `tx` inside `withShop`. `ledger.post` costs each movement as it is recorded.
import { type SQL, and, asc, desc, eq, getTableColumns, gt, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { type Db, type ShopKey, type Tx, withShop } from './db'
import { log } from './log'
import { costChanges, costLayers, layerAllocations, movements, shops } from './schema'

/** How long a return waits for the order it belongs to, by the app's clock. Later, its cost is unknown */
export const WAIT_MS = 10 * 60_000

type Movement = typeof movements.$inferSelect
type Layer = typeof costLayers.$inferSelect
type Of = { tx: Tx; key: ShopKey; variantId: string; currency: string | null }

const ofShop = (
  table: typeof costLayers | typeof layerAllocations | typeof movements | typeof shops,
  key: ShopKey,
): SQL | undefined => and(eq(table.instance, key.instance), eq(table.shopId, key.shopId))

/** Divides a cost over units. The rounding is cumulative, so the parts always add up to the total */
export function splitCost(total: number, parts: number[]): number[] {
  const quantity = parts.reduce((sum, part) => sum + part, 0)
  let running = 0
  let before = 0
  return parts.map((part) => {
    running += part
    const until = running === quantity ? total : Math.round((total * running) / quantity)
    const share = until - before
    before = until
    return share
  })
}

/** Costs the variant's movements that are not costed yet. Stops at a return whose order may still become known */
export async function costVariant(tx: Tx, key: ShopKey, variantId: string, now = new Date()): Promise<void> {
  const uncosted = await tx
    .select()
    .from(movements)
    .where(and(ofShop(movements, key), eq(movements.variantId, variantId), eq(movements.costed, false)))
    .orderBy(asc(movements.seq))
  if (uncosted.length === 0) return
  const of: Of = { tx, key, variantId, currency: await currencyOf(tx, key) }
  for (const m of uncosted) {
    if (m.type === 'sale_returned' && !m.orderId && +now - +m.recordedAt < WAIT_MS) return
    if (m.quantity !== 0) await costMovement(of, m)
    if (m.quantity > 0) await serveWaiting(of)
    await tx
      .update(movements)
      .set({ costed: true })
      .where(and(ofShop(movements, key), eq(movements.id, m.id)))
  }
}

async function costMovement(of: Of, m: Movement): Promise<void> {
  const { tx, key } = of
  let units = Math.abs(m.quantity)
  if (m.type === 'sale_returned' && m.orderId) {
    const sales = await tx
      .select({ id: movements.id })
      .from(movements)
      .where(
        and(
          ofShop(movements, key),
          eq(movements.variantId, of.variantId),
          eq(movements.type, 'sale'),
          eq(movements.orderId, m.orderId),
        ),
      )
    units = await giveBack(
      of,
      sales.map((s) => s.id),
      units,
    )
  } else if (m.type === 'correction' && m.correctsId) {
    const [reading] = await tx
      .select({ id: movements.id, quantity: movements.quantity })
      .from(movements)
      .where(and(ofShop(movements, key), eq(movements.id, m.correctsId)))
    if (reading && reading.quantity > 0) units = await resize(of, reading.id, m.quantity)
    // It took more, or less, than it seemed
    else if (reading && reading.quantity < 0) {
      if (m.quantity < 0) return take(of, reading.id, units)
      units = await giveBack(of, [reading.id], units)
    }
  } else if (m.type === 'purchase_reversed' && m.correctsId) {
    const layer = await layerOf(of, m.correctsId)
    if (layer) units = await allocate(of, m.id, layer, units)
  }
  if (units === 0) return
  if (m.quantity > 0) await addLayer(of, m, units)
  else await take(of, m.id, units)
}

async function addLayer({ tx, key, variantId, currency }: Of, m: Movement, units: number): Promise<void> {
  await tx.insert(costLayers).values({
    ...key,
    variantId,
    locationId: m.locationId,
    movementId: m.id,
    quantity: units,
    remaining: units,
    totalMinor: m.inCostMinor,
    remainingMinor: m.inCostMinor,
    currency,
    receivedAt: m.liveAt ?? m.recordedAt,
    seq: m.seq,
  })
}

async function layerOf({ tx, key }: Of, movementId: string): Promise<Layer | undefined> {
  const [layer] = await tx
    .select()
    .from(costLayers)
    .where(and(ofShop(costLayers, key), eq(costLayers.movementId, movementId)))
  return layer
}

/** Stores a layer, and divides its cost again over its allocations and what is left */
async function save({ tx, key }: Pick<Of, 'tx' | 'key'>, layer: Layer): Promise<void> {
  const { id, quantity, remaining, totalMinor, currency } = layer
  const taken = await tx
    .select({ id: layerAllocations.id, quantity: layerAllocations.quantity, costMinor: layerAllocations.costMinor })
    .from(layerAllocations)
    .where(and(ofShop(layerAllocations, key), eq(layerAllocations.layerId, id)))
    .orderBy(asc(layerAllocations.seq))
  const costs = totalMinor === null ? null : splitCost(totalMinor, [...taken.map((a) => a.quantity), remaining])
  for (const [i, allocation] of taken.entries()) {
    const costMinor = costs ? costs[i]! : null
    if (costMinor === allocation.costMinor) continue
    await tx
      .update(layerAllocations)
      .set({ costMinor })
      .where(and(ofShop(layerAllocations, key), eq(layerAllocations.id, allocation.id)))
  }
  await tx
    .update(costLayers)
    .set({ quantity, remaining, totalMinor, currency, remainingMinor: costs ? costs.at(-1)! : null })
    .where(and(ofShop(costLayers, key), eq(costLayers.id, id)))
}

/** Gives a movement units of a layer, as many as it has. Returns how many are still needed */
async function allocate(of: Of, movementId: string, layer: Layer, units: number): Promise<number> {
  const quantity = Math.min(units, layer.remaining)
  if (quantity === 0) return units
  await of.tx.insert(layerAllocations).values({ ...of.key, movementId, layerId: layer.id, quantity })
  await save(of, { ...layer, remaining: layer.remaining - quantity })
  return units - quantity
}

/** Gives a movement units of the oldest layers that have some. Returns how many are still needed */
async function takeOldest(of: Of, movementId: string, units: number): Promise<number> {
  const layers = await of.tx
    .select()
    .from(costLayers)
    .where(and(ofShop(costLayers, of.key), eq(costLayers.variantId, of.variantId), gt(costLayers.remaining, 0)))
    .orderBy(asc(costLayers.receivedAt), asc(costLayers.seq))
  let needed = units
  for (const layer of layers) {
    if (needed === 0) break
    needed = await allocate(of, movementId, layer, needed)
  }
  return needed
}

/** As `takeOldest`. What is missing waits for the next stock */
async function take(of: Of, movementId: string, units: number): Promise<void> {
  const quantity = await takeOldest(of, movementId, units)
  if (quantity > 0) await of.tx.insert(layerAllocations).values({ ...of.key, movementId, quantity })
}

/** Lowers an allocation, or deletes it when nothing is left of it */
async function lower({ tx, key }: Of, { id, quantity }: { id: string; quantity: number }, by: number): Promise<void> {
  const row = and(ofShop(layerAllocations, key), eq(layerAllocations.id, id))
  if (by === quantity) await tx.delete(layerAllocations).where(row)
  else
    await tx
      .update(layerAllocations)
      .set({ quantity: quantity - by })
      .where(row)
}

/** Stock came in: gives it to the units that wait, oldest first */
async function serveWaiting(of: Of): Promise<void> {
  const waiting = await of.tx
    .select(getTableColumns(layerAllocations))
    .from(layerAllocations)
    .innerJoin(movements, and(ofShop(movements, of.key), eq(movements.id, layerAllocations.movementId)))
    .where(
      and(ofShop(layerAllocations, of.key), isNull(layerAllocations.layerId), eq(movements.variantId, of.variantId)),
    )
    .orderBy(asc(layerAllocations.seq))
  for (const allocation of waiting) {
    const needed = await takeOldest(of, allocation.movementId, allocation.quantity)
    if (needed < allocation.quantity) await lower(of, allocation, allocation.quantity - needed)
    if (needed > 0) return
  }
}

/**
 * Undoes what these movements took: units that still wait first, then the last taken, which go back to their layers.
 * Returns how many units they had not taken.
 */
async function giveBack(of: Of, movementIds: string[], units: number): Promise<number> {
  const { tx, key } = of
  const taken = await tx
    .select()
    .from(layerAllocations)
    .where(and(ofShop(layerAllocations, key), inArray(layerAllocations.movementId, movementIds)))
    .orderBy(sql`${layerAllocations.layerId} is null desc`, desc(layerAllocations.seq))
  let left = units
  for (const allocation of taken) {
    if (left === 0) break
    const quantity = Math.min(left, allocation.quantity)
    await lower(of, allocation, quantity)
    left -= quantity
    if (!allocation.layerId) continue
    const [layer] = await tx
      .select()
      .from(costLayers)
      .where(and(ofShop(costLayers, key), eq(costLayers.id, allocation.layerId)))
    await save(of, { ...layer!, remaining: layer!.remaining + quantity })
  }
  return left
}

/**
 * Changes how many units a reading brought in, at the same unit cost. Only units that are left can be taken away. Returns
 * how many could not be.
 */
async function resize(of: Of, readingId: string, change: number): Promise<number> {
  const layer = await layerOf(of, readingId)
  if (!layer) return Math.abs(change)
  const applied = Math.max(change, -layer.remaining)
  const quantity = layer.quantity + applied
  // A layer without units has lost its unit cost
  const totalMinor =
    layer.totalMinor === null || layer.quantity === 0
      ? null
      : Math.round((layer.totalMinor * quantity) / layer.quantity)
  await save(of, { ...layer, quantity, remaining: layer.remaining + applied, totalMinor })
  return Math.abs(change - applied)
}

async function currencyOf(tx: Tx, key: ShopKey): Promise<string | null> {
  const [shop] = await tx.select({ currency: shops.currency }).from(shops).where(ofShop(shops, key))
  return shop?.currency ?? null
}

/** Enters or corrects what a layer cost, in the shop's currency. What was sold from it changes too. Null: unknown */
export async function setLayerCost(
  tx: Tx,
  key: ShopKey,
  layerId: string,
  totalMinor: number | null,
  by: { userId: string; reason: string },
): Promise<void> {
  const [layer] = await tx
    .select()
    .from(costLayers)
    .where(and(ofShop(costLayers, key), eq(costLayers.id, layerId)))
  if (!layer) throw new Error('No such cost layer')
  const currency = await currencyOf(tx, key)
  if (layer.totalMinor === totalMinor && layer.currency === currency) return
  await tx.insert(costChanges).values({ ...key, ...by, layerId, oldMinor: layer.totalMinor, newMinor: totalMinor })
  await save({ tx, key }, { ...layer, totalMinor, currency })
}

/** What a unit cost in the newest layer with a cost in the shop's currency */
export async function latestUnitCost(tx: Tx, key: ShopKey, variantId: string): Promise<number | null> {
  const [layer] = await tx
    .select({ quantity: costLayers.quantity, totalMinor: costLayers.totalMinor })
    .from(costLayers)
    .where(
      and(
        ofShop(costLayers, key),
        eq(costLayers.variantId, variantId),
        gt(costLayers.quantity, 0),
        isNotNull(costLayers.totalMinor),
        sql`${costLayers.currency} is not distinct from ${await currencyOf(tx, key)}`,
      ),
    )
    .orderBy(desc(costLayers.receivedAt), desc(costLayers.seq))
    .limit(1)
  return layer ? Math.round(layer.totalMinor! / layer.quantity) : null
}

/**
 * Costs what is left to cost, in every shop: what was recorded before the app kept costs, and returns that waited for
 * their order. Each variant in a transaction of its own; one that fails is logged and tried again by the next run.
 */
export async function costAll(db: Db): Promise<void> {
  const uncosted = await db
    .selectDistinct({ instance: movements.instance, shopId: movements.shopId, variantId: movements.variantId })
    .from(movements)
    .where(eq(movements.costed, false))
  for (const { variantId, ...key } of uncosted)
    try {
      await withShop(db, key, (tx) => costVariant(tx, key, variantId))
    } catch (error) {
      log.error({ err: error, ...key, variantId }, 'Stock could not be costed, it will be tried again')
    }
}
