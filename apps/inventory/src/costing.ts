// What the stock cost, first in, first out. Units that come in make a layer; units that go out take from the oldest layers
// by allocations, or wait for the next layer when there are none left. Movements are costed once each, in the order they
// were recorded, whatever their store time; only a sale goes before the return of its units. Always true of a variant: what its layers have left minus the units that wait
// is the sum of its costed movements, and the parts of a layer with a cost add up to that cost.
// Call the functions with a `tx` inside `withShop`. `ledger.post` costs each movement as it is recorded. A failure there
// must not undo the recording: the movement stays uncosted, and `costAll` tries again.
import { randomUUID } from 'node:crypto'
import { type SQL, and, asc, desc, eq, getTableColumns, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import { type Db, type ShopKey, type Tx, withShop } from './db'
import { InputError } from './input'
import { log } from './log'
import { costChanges, costLayers, layerAllocations, movements, outbox, receiptLines, shops } from './schema'
import { text } from './text'

/** How long a return waits for the order it belongs to, by the app's clock. Later, its cost is unknown */
export const WAIT_MS = 10 * 60_000

type Movement = typeof movements.$inferSelect
export type Layer = typeof costLayers.$inferSelect
type InShop = { tx: Tx; key: ShopKey }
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
  else if (m.type === 'purchase_reversed' && m.correctsId)
    units = await takeBack(of, m.id, await layersOf(of, [m.correctsId]), units)
  else if (m.type === 'store_edit' && m.correctsId) {
    // Staff undid an edit: its units go back to where they came from
    const ids = (await withCorrections(of, m.correctsId)).map((g) => g.id)
    units = m.quantity > 0 ? await giveBack(of, ids, units) : await takeBack(of, m.id, await layersOf(of, ids), units)
  }
  if (units === 0) return
  if (m.quantity > 0) await addLayer(of, m, units)
  else await take(of, m.id, units)
}

/** A reading and its costed corrections */
const withCorrections = ({ tx, key }: Of, readingId: string) =>
  tx
    .select({ id: movements.id, quantity: movements.quantity })
    .from(movements)
    .where(
      and(
        ofShop(movements, key),
        or(
          eq(movements.id, readingId),
          and(eq(movements.correctsId, readingId), eq(movements.type, 'correction'), eq(movements.costed, true)),
        ),
      ),
    )

/**
 * Corrects a reading: what it brought in or took was more, or less, than it seemed. Its earlier corrections are undone
 * first, so that opposite ones cancel out. Returns how many units are left to bring in or take.
 */
async function correct(of: Of, m: Movement, readingId: string): Promise<number> {
  const group = await withCorrections(of, readingId)
  const ids = group.map((g) => g.id)
  const reading = group.find((g) => g.id === readingId)
  let units = Math.abs(m.quantity)
  if (m.quantity > 0) {
    units = await giveBack(of, ids, units)
    // Of several, the last: its cost is the one entered last, or still unknown
    const [layer] = reading && reading.quantity > 0 ? await layersOf(of, [readingId]) : []
    if (!layer || units === 0) return units
    await resize(of, layer, units)
    return 0
  }
  // The last correction first, the reading itself last
  const layers = await layersOf(of, ids)
  for (const layer of layers) {
    const quantity = Math.min(units, layer.remaining)
    if (quantity === 0) continue
    // A layer without units would lose its unit cost, and of several layers nobody would know which to give units back to:
    // the correction takes them instead
    const several = layers.some((l) => l.movementId === layer.movementId && l.id !== layer.id)
    if (several || (quantity === layer.quantity && layer.totalMinor !== null)) await allocate(of, m.id, layer, quantity)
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
    .orderBy(desc(costLayers.seq), desc(costLayers.part))

/** Stores a layer, and divides its cost again over its allocations and what is left */
export async function saveLayer({ tx, key }: InShop, layer: Layer): Promise<void> {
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
  await saveLayer(of, { ...layer, remaining: layer.remaining - quantity })
  return units - quantity
}

export const oldestFirst = [asc(costLayers.receivedAt), asc(costLayers.seq), asc(costLayers.part)]

/** Gives a movement units of the oldest layers that have some. Returns how many are still needed */
async function takeOldest(of: Of, movementId: string, units: number): Promise<number> {
  const layers = await of.tx
    .select()
    .from(costLayers)
    .where(and(ofShop(costLayers, of.key), eq(costLayers.variantId, of.variantId), gt(costLayers.remaining, 0)))
    .orderBy(...oldestFirst)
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
 * Takes the units of a purchase, or of an edit that staff undid, out again. Those sold from it meanwhile must have been other units, as these all went back:
 * who took them takes from the other stock instead. So the reversal costs what the purchase did. Returns as `allocate`.
 */
async function takeBack(of: Of, movementId: string, layers: Layer[], units: number): Promise<number> {
  let needed = units
  const moved: { movementId: string; quantity: number }[] = []
  for (const layer of layers) {
    const taken = await of.tx
      .select()
      .from(layerAllocations)
      .where(and(ofShop(layerAllocations, of.key), eq(layerAllocations.layerId, layer.id)))
      .orderBy(desc(layerAllocations.seq))
    let { remaining } = layer
    for (const allocation of taken) {
      const quantity = Math.min(needed - remaining, allocation.quantity)
      if (quantity <= 0) break
      await lower(of, allocation, quantity)
      remaining += quantity
      moved.unshift({ movementId: allocation.movementId, quantity })
    }
    needed = await allocate(of, movementId, { ...layer, remaining }, needed)
  }
  // Not before all its layers are empty: they must not take units of the same purchase again
  for (const m of moved) await take(of, m.movementId, m.quantity)
  return needed
}

/** Lowers an allocation, or deletes it when nothing is left of it */
async function lower(
  { tx, key }: InShop,
  { id, quantity }: { id: string; quantity: number },
  by: number,
): Promise<void> {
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
    await saveLayer(of, { ...layer!, remaining: layer!.remaining + quantity })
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
  await saveLayer(of, { ...layer, quantity, remaining: layer.remaining + change, totalMinor })
}

export async function currencyOf(tx: Db | Tx, key: ShopKey): Promise<string | null> {
  const [shop] = await tx.select({ currency: shops.currency }).from(shops).where(ofShop(shops, key))
  return shop?.currency ?? null
}

/** Made while the shop had another currency than now */
const isForeign = (layer: Layer, currency: string | null): boolean =>
  currency !== null && layer.currency !== null && layer.currency !== currency

const foreign = (currency: string | null): SQL =>
  currency === null ? sql`false` : sql`coalesce(${costLayers.currency} <> ${currency}, false)`

/**
 * The layers whose cost is to be entered: it is unknown, or units are left with a cost in another currency than the shop's.
 * Of the latter only the units left count: those sold keep the cost they had.
 */
export const lacksCost = (currency: string | null): SQL =>
  sql`case when ${foreign(currency)} then ${costLayers.remaining} > 0
    else ${costLayers.totalMinor} is null and ${costLayers.quantity} > 0 end`

/** How many units of a layer that `lacksCost` need one */
export const unitsToCost = (currency: string | null): SQL =>
  sql`case when ${foreign(currency)} then ${costLayers.remaining} else ${costLayers.quantity} end`

/** Not a layer of a receipt line that the store refused, whose units it does not have (`readLines` in receiving.ts) */
export const reachedStore: SQL = sql`not exists (
  select 1 from ${receiptLines} r
    join ${outbox} o on o.instance = r.instance and o.shop_id = r.shop_id and o.id = r.id
    join ${movements} m on m.instance = r.instance and m.shop_id = r.shop_id and m.id = r.movement_id
  where r.instance = ${costLayers.instance} and r.shop_id = ${costLayers.shopId}
    and r.movement_id = ${costLayers.movementId} and o.status = 'refused' and m.live_at is null)`

/** Moves the later parts of the movements of these layers up, so that one more fits after each layer */
const makeRoom = (tx: Tx, key: ShopKey, layerIds: string[]) =>
  tx.execute(sql`
    with later as materialized (
      select id, movement_id, part from ${costLayers}
      where instance = ${key.instance} and shop_id = ${key.shopId} and part > 0
    ), room as (
      select later.id, count(*) as parts
      from json_to_recordset(${JSON.stringify(layerIds.map((id) => ({ id })))}::json) as v(id uuid)
        join ${costLayers} s on s.id = v.id and s.instance = ${key.instance} and s.shop_id = ${key.shopId}
        join later on later.movement_id = s.movement_id and later.part > s.part
      group by later.id
    )
    update ${costLayers} l set part = l.part + room.parts from room
    where l.id = room.id and l.instance = ${key.instance} and l.shop_id = ${key.shopId}`)

/**
 * Gives the units left of layers in another currency a layer of their own, as the sold ones keep their cost and currency.
 * Returns for each layer the one that now has the units to cost: itself when nothing had to be split.
 */
export async function leaveSold({ tx, key }: InShop, layers: Layer[], currency: string | null): Promise<Layer[]> {
  const next = new Map(
    layers.filter((l) => isForeign(l, currency) && l.remaining < l.quantity).map((l) => [l.id, randomUUID()]),
  )
  if (next.size === 0) return layers
  await makeRoom(tx, key, [...next.keys()])
  const rows = sql`json_to_recordset(${JSON.stringify([...next].map(([id, to]) => ({ id, to_id: to })))}::json) as v(id uuid, to_id uuid)`
  const ours = sql`l.id = v.id and l.instance = ${key.instance} and l.shop_id = ${key.shopId}`
  await tx.execute(sql`
    insert into ${costLayers} (id, instance, shop_id, variant_id, location_id, movement_id, part, quantity, remaining,
      total_minor, remaining_minor, currency, received_at, seq)
    select v.to_id, l.instance, l.shop_id, l.variant_id, l.location_id, l.movement_id, l.part + 1, l.remaining, l.remaining,
      l.remaining_minor, l.remaining_minor, l.currency, l.received_at, l.seq
    from ${costLayers} l join ${rows} on ${ours}`)
  // An unknown cost stays null
  await tx.execute(sql`
    update ${costLayers} l set quantity = l.quantity - l.remaining, remaining = 0,
      total_minor = l.total_minor - l.remaining_minor, remaining_minor = l.remaining_minor * 0
    from ${rows} where ${ours}`)
  return layers.map((l) => {
    const id = next.get(l.id)
    return id ? { ...l, id, quantity: l.remaining, totalMinor: l.remainingMinor } : l
  })
}

/** Leaves a layer its first units and gives the others, sold or not, a layer right after it. Returns the first */
export async function splitLayer(of: InShop, layer: Layer, units: number): Promise<Layer> {
  const { tx, key } = of
  const id = randomUUID()
  await makeRoom(tx, key, [layer.id])
  // Making room, here or for an earlier split, may have moved it since `layer` was read
  const [now] = await tx
    .select({ part: costLayers.part })
    .from(costLayers)
    .where(and(ofShop(costLayers, key), eq(costLayers.id, layer.id)))
  const totals = layer.totalMinor === null ? null : splitCost(layer.totalMinor, [units, layer.quantity - units])
  const taken = await tx
    .select()
    .from(layerAllocations)
    .where(and(ofShop(layerAllocations, key), eq(layerAllocations.layerId, layer.id)))
    .orderBy(asc(layerAllocations.seq))
  let room = units
  for (const { id: allocationId, movementId, quantity } of taken) {
    const stays = Math.min(room, quantity)
    room -= stays
    if (stays === quantity) continue
    if (stays > 0) {
      await lower(of, { id: allocationId, quantity }, quantity - stays)
      await tx.insert(layerAllocations).values({ ...key, movementId, layerId: id, quantity: quantity - stays })
    } else
      await tx
        .update(layerAllocations)
        .set({ layerId: id })
        .where(and(ofShop(layerAllocations, key), eq(layerAllocations.id, allocationId)))
  }
  const first = { ...layer, quantity: units, remaining: room, totalMinor: totals && totals[0]! }
  const rest = {
    ...layer,
    id,
    part: now!.part + 1,
    quantity: layer.quantity - units,
    remaining: layer.remaining - room,
    totalMinor: totals && totals[1]!,
  }
  await tx.insert(costLayers).values(rest)
  await saveLayer(of, first)
  await saveLayer(of, rest)
  return first
}

/**
 * Enters what a unit of each of these layers cost, in the shop's currency, and logs it. What was sold from them changes too,
 * unless the layer had a cost in another currency. A few queries, however many layers. Each must have units to cost.
 * Returns the total cost of all their units.
 */
export async function priceLayers(
  tx: Tx,
  key: ShopKey,
  costs: { layer: Layer; unitMinor: number }[],
  by: { userId: string; reason: string },
): Promise<number> {
  if (costs.length === 0) return 0
  if (costs.some((c) => !Number.isSafeInteger(c.unitMinor * c.layer.quantity))) throw new InputError(text.input.price)
  const currency = await currencyOf(tx, key)
  const layers = await leaveSold(
    { tx, key },
    costs.map((c) => c.layer),
    currency,
  )
  const values = JSON.stringify(costs.map((c, i) => ({ id: layers[i]!.id, unit: c.unitMinor })))
  const rows = sql`json_to_recordset(${values}::json) as v(id uuid, unit bigint)`
  const ours = sql`l.id = v.id and l.instance = ${key.instance} and l.shop_id = ${key.shopId}`
  await tx.execute(sql`
    insert into ${costChanges} (instance, shop_id, layer_id, quantity, old_minor, old_currency, new_minor, currency,
      reason, user_id)
    select l.instance, l.shop_id, l.id, l.quantity, l.total_minor, l.currency, v.unit * l.quantity,
      coalesce(${currency}::text, l.currency), ${by.reason}::text, ${by.userId}::text
    from ${costLayers} l join ${rows} on ${ours}`)
  // The total is a multiple of the unit cost, so the parts need no rounding
  await tx.execute(sql`
    update ${layerAllocations} a set cost_minor = v.unit * a.quantity from ${rows}
    where a.layer_id = v.id and a.instance = ${key.instance} and a.shop_id = ${key.shopId}`)
  await tx.execute(sql`
    update ${costLayers} l set total_minor = v.unit * l.quantity, remaining_minor = v.unit * l.remaining,
      currency = coalesce(${currency}::text, l.currency)
    from ${rows} where ${ours}`)
  return costs.reduce((sum, c, i) => sum + c.unitMinor * layers[i]!.quantity, 0)
}

/** Enters or corrects what a unit of one layer cost. See `priceLayers`. Throws an InputError when it has no units to cost */
export async function setLayerCost(
  tx: Tx,
  key: ShopKey,
  layerId: string,
  unitMinor: number,
  by: { userId: string; reason: string },
): Promise<void> {
  const [layer] = await tx
    .select()
    .from(costLayers)
    .where(and(ofShop(costLayers, key), eq(costLayers.id, layerId)))
  if (!layer) throw new Error('No such cost layer')
  const other = isForeign(layer, await currencyOf(tx, key))
  if (layer.quantity === 0 || (other && layer.remaining === 0)) throw new InputError(text.costs.noUnits)
  // Sent as it was shown, rounded: its exact total stays
  if (!other && unitCostOf(layer) === unitMinor) return
  await priceLayers(tx, key, [{ layer, unitMinor }], by)
}

/** What a unit cost, rounded. Null when unknown */
export const unitCostOf = ({ quantity, totalMinor }: { quantity: number; totalMinor: number | null }) =>
  totalMinor === null || quantity === 0 ? null : Math.round(totalMinor / quantity)

/** What a unit cost in the newest layer with a cost in the shop's currency */
export async function latestUnitCost(tx: Db | Tx, key: ShopKey, variantId: string): Promise<number | null> {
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
    .orderBy(desc(costLayers.receivedAt), desc(costLayers.seq), desc(costLayers.part))
    .limit(1)
  return layer ? unitCostOf(layer) : null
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
