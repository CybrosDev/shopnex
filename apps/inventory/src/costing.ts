// What the stock cost, first in, first out. Units that come in make a layer; units that go out take from the oldest layers
// by allocations, or wait for the next layer when there are none left. Movements are costed once each, in the order they
// were recorded, whatever their store time; only a sale goes before the return of its units. Always true of a variant: what its layers have left minus the units that wait
// is the sum of its costed movements, and the parts of a layer with a cost add up to that cost.
// Call the functions with a `tx` inside `withShop`. `ledger.post` costs each movement as it is recorded. A failure there
// must not undo the recording: the movement stays uncosted, and `costAll` tries again.
import { type SQL, and, asc, desc, eq, getTableColumns, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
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

/** `costVariant` for whoever records movements: a failure is undone and logged, and what was recorded stays */
export async function tryCostVariant(tx: Tx, key: ShopKey, variantId: string): Promise<void> {
  try {
    await tx.transaction((savepoint) => costVariant(savepoint, key, variantId))
  } catch (error) {
    logFailure(error, key, variantId)
  }
}

const logFailure = (error: unknown, key: ShopKey, variantId: string) =>
  log.error({ err: error, ...key, variantId }, 'Stock could not be costed, it will be tried again')

/**
 * Costs the variant's movements that are not costed yet. Stops at a return while its order, or the sale of that order, may
 * still become known.
 */
export async function costVariant(tx: Tx, key: ShopKey, variantId: string, now = new Date()): Promise<void> {
  await followOrders(tx, key, variantId)
  const uncosted = await tx
    .select()
    .from(movements)
    .where(and(ofShop(movements, key), eq(movements.variantId, variantId), eq(movements.costed, false)))
    .orderBy(asc(movements.seq))
  if (uncosted.length === 0) return
  const of: Of = { tx, key, variantId, currency: await currencyOf(tx, key) }
  const costed = new Set<string>()
  const costOnce = async (m: Movement) => {
    if (costed.has(m.id)) return
    costed.add(m.id)
    if (m.quantity !== 0) await costMovement(of, m)
    if (m.quantity > 0) await serveWaiting(of)
    await tx
      .update(movements)
      .set({ costed: true })
      .where(and(ofShop(movements, key), eq(movements.id, m.id)))
  }
  for (const m of uncosted) {
    if (m.type === 'sale_returned') {
      const { orderId } = m
      if (orderId)
        for (const sale of uncosted) if (sale.type === 'sale' && sale.orderId === orderId) await costOnce(sale)
      const mayWait = +now - +m.recordedAt < WAIT_MS
      if (mayWait && (!orderId || (await takenFor(of, orderId)) < m.quantity)) return
    }
    await costOnce(m)
  }
}

/**
 * Events out of order can give a sale to another order after a return was costed. The units given back were those of the
 * return's order, so when one sale has less than its order kept and another more, they change places.
 */
async function followOrders(tx: Tx, key: ShopKey, variantId: string): Promise<void> {
  const ours = and(ofShop(movements, key), eq(movements.variantId, variantId))
  const returned = and(ours, eq(movements.type, 'sale_returned'), eq(movements.costed, true))
  if ((await tx.$count(movements, and(returned, isNotNull(movements.orderId)))) === 0) return
  const back = tx
    .select({ orderId: movements.orderId, units: sql<number>`sum(${movements.quantity})`.as('back_units') })
    .from(movements)
    .where(returned)
    .groupBy(movements.orderId)
    .as('back')
  const taken = tx
    .select({ units: sql<number>`sum(${layerAllocations.quantity})` })
    .from(layerAllocations)
    .where(and(ofShop(layerAllocations, key), eq(layerAllocations.movementId, movements.id)))
  // ponytail: reads all sales of a variant that ever had a return, limit it by time if that gets slow
  const sales = await tx
    .select({
      id: movements.id,
      quantity: movements.quantity,
      costed: movements.costed,
      // One that is not costed yet will take all its units
      has: sql`case when ${movements.costed} then coalesce((${taken}), 0) else -${movements.quantity} end`.mapWith(
        Number,
      ),
      due: sql`greatest(0, -${movements.quantity} - coalesce(${back.units}, 0))`.mapWith(Number),
    })
    .from(movements)
    .leftJoin(back, eq(back.orderId, movements.orderId))
    .where(and(ours, eq(movements.type, 'sale')))
    .orderBy(asc(movements.seq))
  const wrong = sales.filter((s) => s.has !== s.due)
  for (const sale of wrong) {
    if (sale.has === sale.due) continue
    const other = wrong.find((o) => o.quantity === sale.quantity && o.has === sale.due && o.has !== o.due)
    if (!other) continue
    const pair = [sale.id, other.id]
    await tx
      .update(layerAllocations)
      .set({
        movementId: sql`case when ${layerAllocations.movementId} = ${sale.id} then ${other.id}::uuid else ${sale.id}::uuid end`,
      })
      .where(and(ofShop(layerAllocations, key), inArray(layerAllocations.movementId, pair)))
    if (sale.costed !== other.costed)
      await tx
        .update(movements)
        .set({ costed: sql`not ${movements.costed}` })
        .where(and(ours, inArray(movements.id, pair)))
    ;[sale.has, other.has] = [other.has, sale.has]
    ;[sale.costed, other.costed] = [other.costed, sale.costed]
  }
}

const salesOf = ({ tx, key, variantId }: Of, orderId: string) =>
  tx
    .select({ id: movements.id })
    .from(movements)
    .where(
      and(
        ofShop(movements, key),
        eq(movements.variantId, variantId),
        eq(movements.type, 'sale'),
        eq(movements.orderId, orderId),
      ),
    )

/** The units that the sales of an order have now */
async function takenFor(of: Of, orderId: string): Promise<number> {
  const [row] = await of.tx
    .select({ units: sql`coalesce(sum(${layerAllocations.quantity}), 0)`.mapWith(Number) })
    .from(layerAllocations)
    .where(and(ofShop(layerAllocations, of.key), inArray(layerAllocations.movementId, salesOf(of, orderId))))
  return row!.units
}

async function costMovement(of: Of, m: Movement): Promise<void> {
  let units = Math.abs(m.quantity)
  if (m.type === 'sale_returned' && m.orderId) {
    const sales = await salesOf(of, m.orderId)
    units = await giveBack(
      of,
      sales.map((s) => s.id),
      units,
    )
  } else if (m.type === 'correction' && m.correctsId) units = await correct(of, m, m.correctsId)
  else if (m.type === 'purchase_reversed' && m.correctsId) {
    const [layer] = await layersOf(of, [m.correctsId])
    if (layer) units = await takeBack(of, m.id, layer, units)
  }
  if (units === 0) return
  if (m.quantity > 0) await addLayer(of, m, units)
  else await take(of, m.id, units)
}

/**
 * Corrects a reading: what it brought in or took was more, or less, than it seemed. Its earlier corrections are undone
 * first, so that opposite ones cancel out. Returns how many units are left to bring in or take.
 */
async function correct(of: Of, m: Movement, readingId: string): Promise<number> {
  const { tx, key } = of
  const group = await tx
    .select({ id: movements.id, quantity: movements.quantity })
    .from(movements)
    .where(
      and(
        ofShop(movements, key),
        or(eq(movements.id, readingId), and(eq(movements.correctsId, readingId), eq(movements.costed, true))),
      ),
    )
  const ids = group.map((g) => g.id)
  const reading = group.find((g) => g.id === readingId)
  let units = Math.abs(m.quantity)
  if (m.quantity > 0) {
    units = await giveBack(of, ids, units)
    const [layer] = reading && reading.quantity > 0 ? await layersOf(of, [readingId]) : []
    if (!layer || units === 0) return units
    await resize(of, layer, units)
    return 0
  }
  // The last correction first, the reading itself last
  for (const layer of await layersOf(of, ids)) {
    const quantity = Math.min(units, layer.remaining)
    if (quantity === 0) continue
    // A layer without units would lose its unit cost: the correction takes them instead
    if (quantity === layer.quantity && layer.totalMinor !== null) await allocate(of, m.id, layer, quantity)
    else await resize(of, layer, -quantity)
    units -= quantity
  }
  if (units === 0 || !reading || reading.quantity >= 0) return units
  await take(of, readingId, units)
  return 0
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
    currency: m.currency ?? currency,
    receivedAt: m.liveAt ?? m.recordedAt,
    seq: m.seq,
  })
}

/** The layers that movements brought in, last recorded first */
const layersOf = ({ tx, key }: Of, movementIds: string[]): Promise<Layer[]> =>
  tx
    .select()
    .from(costLayers)
    .where(and(ofShop(costLayers, key), inArray(costLayers.movementId, movementIds)))
    .orderBy(desc(costLayers.seq))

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

/**
 * Takes the units of a purchase out again. Those sold from it meanwhile must have been other units, as these all went back:
 * who took them takes from the other stock instead. So the reversal costs what the purchase did. Returns as `allocate`.
 */
async function takeBack(of: Of, movementId: string, layer: Layer, units: number): Promise<number> {
  const taken = await of.tx
    .select()
    .from(layerAllocations)
    .where(and(ofShop(layerAllocations, of.key), eq(layerAllocations.layerId, layer.id)))
    .orderBy(desc(layerAllocations.seq))
  let { remaining } = layer
  const moved: { movementId: string; quantity: number }[] = []
  for (const allocation of taken) {
    const quantity = Math.min(units - remaining, allocation.quantity)
    if (quantity <= 0) break
    await lower(of, allocation, quantity)
    remaining += quantity
    moved.unshift({ movementId: allocation.movementId, quantity })
  }
  const needed = await allocate(of, movementId, { ...layer, remaining }, units)
  for (const m of moved) await take(of, m.movementId, m.quantity)
  return needed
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

/** Changes how many units came in with a layer, at the same unit cost */
async function resize(of: Of, layer: Layer, change: number): Promise<void> {
  const quantity = layer.quantity + change
  const totalMinor =
    layer.totalMinor === null || layer.quantity === 0
      ? null
      : Math.round((layer.totalMinor * quantity) / layer.quantity)
  await save(of, { ...layer, quantity, remaining: layer.remaining + change, totalMinor })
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
      logFailure(error, key, variantId)
    }
}
