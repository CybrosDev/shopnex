// What stock cost that came in without a cost: entered by hand or from a file, or taken over from a variant that was removed.
// Call the functions with a `tx` inside `withShop`.
import { type SQL, and, asc, count, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import {
  type Layer,
  currencyOf,
  lacksCost,
  leaveSold,
  oldestFirst,
  priceLayers,
  reachedStore,
  saveLayer,
  splitCost,
  splitLayer,
  unitsToCost,
} from './costing'
import type { Db, ShopKey, Tx } from './db'
import { InputError, parsePrice } from './input'
import { type Item, itemName } from './pages/layout'
import { itemColumns } from './routes/shared'
import { costChanges, costLayers, layerAllocations, movements, variants } from './schema'
import { text } from './text'

const ofShop = (
  table: typeof costChanges | typeof costLayers | typeof layerAllocations | typeof movements | typeof variants,
  key: ShopKey,
) => and(eq(table.instance, key.instance), eq(table.shopId, key.shopId))

/** Layers to cost, of variants that the store still has. A removed one is on its own page only: others may have its SKU */
const toCost = (key: ShopKey, currency: string | null): SQL | undefined =>
  and(ofShop(costLayers, key), ofShop(variants, key), isNull(variants.removedAt), lacksCost(currency), reachedStore)

const ofLayer = eq(costLayers.variantId, variants.variantId)

export type ItemToCost = Item & { units: number }

/** How many items have units without a cost */
export async function countToCost(db: Db, key: ShopKey, currency: string | null): Promise<number> {
  const [row] = await db
    .select({ items: sql`count(distinct ${costLayers.variantId})`.mapWith(Number) })
    .from(costLayers)
    .innerJoin(variants, ofLayer)
    .where(toCost(key, currency))
  return row!.items
}

/** The items with units without a cost, and how many units: those sold already are among them */
export async function itemsToCost(
  db: Db,
  key: ShopKey,
  currency: string | null,
  page?: { limit: number; offset: number },
): Promise<ItemToCost[]> {
  const { variantId, product, variant, sku } = itemColumns(db)
  const query = db
    .select({ variantId, product, variant, sku, units: sql`sum(${unitsToCost(currency)})`.mapWith(Number) })
    .from(variants)
    .innerJoin(costLayers, ofLayer)
    .where(toCost(key, currency))
    .groupBy(variants.instance, variants.shopId, variants.variantId)
    .orderBy(asc(product), asc(variant), asc(variants.variantId))
  return page ? query.limit(page.limit).offset(page.offset) : query
}

/** The SKUs that more than one item has */
export async function sharedSkus(db: Db | Tx, key: ShopKey): Promise<Set<string>> {
  const sku = sql<string>`trim(${variants.sku})`
  const rows = await db
    .select({ sku })
    .from(variants)
    .where(and(ofShop(variants, key), isNull(variants.removedAt)))
    .groupBy(sku)
    .having(sql`count(*) > 1`)
  return new Set(rows.map((r) => r.sku))
}

async function layersToCost(tx: Tx, key: ShopKey, currency: string | null): Promise<Map<string, Layer[]>> {
  const rows = await tx
    .select({ layer: costLayers })
    .from(costLayers)
    .innerJoin(variants, ofLayer)
    .where(toCost(key, currency))
  const layers = new Map<string, Layer[]>()
  for (const { layer } of rows) layers.set(layer.variantId, [...(layers.get(layer.variantId) ?? []), layer])
  return layers
}

const entered = (layers: Layer[], unitMinor: number) => layers.map((layer) => ({ layer, unitMinor }))
const tooLarge = (layers: Layer[], unitMinor: number) =>
  layers.some((l) => !Number.isSafeInteger(l.quantity * unitMinor))

/**
 * Enters unit costs by SKU, for the units that have none. The good rows are saved. `row` counts as a spreadsheet does: the
 * header is row 1. `totalMinor`: what all units that got a cost cost together. A row with a `problem` is only reported; an empty one is skipped.
 */
export async function setUnitCosts(
  tx: Tx,
  key: ShopKey,
  rows: { sku: string; cost: string; problem?: string }[],
  userId: string,
): Promise<{ updated: number; totalMinor: number; problems: { row: number; message: string }[] }> {
  const currency = await currencyOf(tx, key)
  if (!currency) throw new InputError(text.purchasing.noCurrency)
  const known = await tx
    .select({ id: variants.variantId, sku: variants.sku })
    .from(variants)
    .where(and(ofShop(variants, key), isNull(variants.removedAt)))
  const bySku = new Map(known.flatMap((v) => (v.sku?.trim() ? [[v.sku.trim(), v.id]] : [])))
  const shared = await sharedSkus(tx, key)
  const layers = await layersToCost(tx, key, currency)

  // The template has a ' before a SKU such as =1 (`toCsv`)
  const skuOf = (typed: string) => {
    const sku = typed.trim()
    return bySku.has(sku) ? sku : sku.replace(/^'(?=[=+\-@])/, '')
  }
  const times = new Map<string, number>()
  for (const row of rows) times.set(skuOf(row.sku), (times.get(skuOf(row.sku)) ?? 0) + 1)

  const problems: { row: number; message: string }[] = []
  const costs: { layer: Layer; unitMinor: number }[] = []
  let updated = 0
  for (const [i, row] of rows.entries()) {
    const sku = skuOf(row.sku)
    if (!sku && !row.cost.trim()) continue
    const problem = (message: string) => void problems.push({ row: i + 2, message })
    const variantId = bySku.get(sku)
    const cost = parsePrice(row.cost, currency)
    if (row.problem) problem(row.problem)
    else if (!sku) problem(text.costs.noSku)
    else if (!variantId) problem(text.costs.unknownSku(sku))
    else if (shared.has(sku)) problem(text.costs.sharedSku(sku))
    else if (times.get(sku)! > 1) problem(text.costs.skuTwice(sku))
    else if ('error' in cost) problem(cost.error)
    else if (cost.value === null) problem(text.costs.noCost)
    else {
      const of = layers.get(variantId) ?? []
      if (tooLarge(of, cost.value)) problem(text.input.price)
      else if (of.length > 0) {
        costs.push(...entered(of, cost.value))
        updated++
      }
    }
  }
  const totalMinor = await priceLayers(tx, key, costs, { userId, reason: text.costs.imported })
  return { updated, totalMinor, problems }
}

/** Enters unit costs by variant, for the units that have none. Returns which variants had some, and what these cost together */
export async function setVariantCosts(
  tx: Tx,
  key: ShopKey,
  unitCosts: Map<string, number>,
  userId: string,
): Promise<{ updated: string[]; totalMinor: number }> {
  const layers = await layersToCost(tx, key, await currencyOf(tx, key))
  const updated = [...unitCosts.keys()].filter((id) => layers.has(id))
  const costs = updated.flatMap((id) => entered(layers.get(id)!, unitCosts.get(id)!))
  return { updated, totalMinor: await priceLayers(tx, key, costs, { userId, reason: text.costs.entered }) }
}

/**
 * `units`: how many are still to settle. `known`: those of them with a cost in the shop's currency, `costMinor`.
 * `toEnter`: units whose cost is unknown and can still be entered.
 */
export type Removed = {
  units: number
  carried: number
  known: number
  costMinor: number
  toEnter: number
  /** All units with a cost in the shop's currency, and those of them that were carried over */
  all: { units: number; costMinor: number; carried: number }
}

/** What is left to settle of removed variants, by the movement that removed each */
export async function removedStock(
  db: Db | Tx,
  key: ShopKey,
  movementIds: string[],
  currency: string | null,
): Promise<Map<string, Removed>> {
  // With what we heard of later
  const removal = sql<string>`coalesce(${movements.correctsId}, ${movements.id})`
  const ofRemoval = and(
    ofShop(movements, key),
    or(inArray(movements.id, movementIds), inArray(movements.correctsId, movementIds)),
  )
  const left = await db
    .select({ id: removal, units: sql`-sum(${movements.quantity})`.mapWith(Number) })
    .from(movements)
    .where(ofRemoval)
    .groupBy(removal)
  const known = sql`${layerAllocations.costMinor} is not null
    and ${costLayers.currency} is not distinct from ${currency}::text`
  const costs = await db
    .select({
      id: removal,
      units: sql`coalesce(sum(${layerAllocations.quantity}) filter (where ${known}), 0)`.mapWith(Number),
      costMinor: sql`coalesce(sum(${layerAllocations.costMinor}) filter (where ${known}), 0)`.mapWith(Number),
      toEnter: sql`coalesce(sum(${layerAllocations.quantity}) filter (where ${layerAllocations.costMinor} is null
        and coalesce(${costLayers.currency}, ${currency}::text) is not distinct from ${currency}::text), 0)`.mapWith(
        Number,
      ),
    })
    .from(movements)
    .innerJoin(layerAllocations, and(ofShop(layerAllocations, key), eq(layerAllocations.movementId, movements.id)))
    .innerJoin(costLayers, and(ofShop(costLayers, key), eq(costLayers.id, layerAllocations.layerId)))
    .where(ofRemoval)
    .groupBy(removal)
  const carried = await db
    .select({
      id: costChanges.fromMovementId,
      units: sql`sum(${costChanges.quantity})`.mapWith(Number),
      // Of those with a cost in the shop's currency
      known: sql`coalesce(sum(${costChanges.quantity})
        filter (where ${costChanges.currency} is not distinct from ${currency}::text), 0)`.mapWith(Number),
    })
    .from(costChanges)
    .where(and(ofShop(costChanges, key), inArray(costChanges.fromMovementId, movementIds)))
    .groupBy(costChanges.fromMovementId)
  const costOf = new Map(costs.map((c) => [c.id, c]))
  const carriedOf = new Map(carried.map((c) => [c.id, c]))
  return new Map(
    left.map(({ id, units }) => {
      const cost = costOf.get(id) ?? { units: 0, costMinor: 0, toEnter: 0 }
      const gone = carriedOf.get(id) ?? { units: 0, known: 0 }
      const all = { units: cost.units, costMinor: cost.costMinor, carried: Math.min(gone.known, cost.units) }
      const known = all.units - all.carried
      return [
        id,
        {
          units: Math.max(0, units - gone.units),
          carried: gone.units,
          known,
          // Their share of what all cost now: the cost may have been corrected since the others were carried
          costMinor: splitCost(all.costMinor, [all.carried, known])[1]!,
          toEnter: cost.toEnter,
          all,
        },
      ]
    }),
  )
}

const openRemoval = (key: ShopKey, movementId: string) =>
  and(
    ofShop(movements, key),
    eq(movements.id, movementId),
    eq(movements.review, 'variant_removed'),
    isNull(movements.resolution),
  )

/**
 * Gives the cost of a removed variant's units to units of another variant that have none, the oldest first. The stock stays
 * as it is. When that takes all units the review is settled. Throws an InputError when there is no cost to give, or more of it
 * can still be entered: the units all count for their average, so what was carried before would no longer be right.
 */
export async function carryOver(
  tx: Tx,
  key: ShopKey,
  movementId: string,
  toVariantId: string,
  userId: string,
): Promise<{ units: number }> {
  const [removal] = await tx
    .select({ variantId: movements.variantId })
    .from(movements)
    .where(openRemoval(key, movementId))
  if (!removal) throw new InputError(text.review.settled)
  const currency = await currencyOf(tx, key)
  const { units, known, toEnter, all } = (await removedStock(tx, key, [movementId], currency)).get(movementId)!
  if (toEnter > 0) throw new InputError(text.review.enterFirst)
  if (known === 0) throw new InputError(text.review.nothingToCarry)

  const [from] = await tx
    .select(itemColumns(tx))
    .from(variants)
    .where(and(ofShop(variants, key), eq(variants.variantId, removal.variantId)))
  const reason = text.costs.carriedFrom(from ? itemName(from) : text.item.unknown)
  const targets = await tx
    .select({ layer: costLayers, units: unitsToCost(currency).mapWith(Number) })
    .from(costLayers)
    .innerJoin(variants, ofLayer)
    .where(and(toCost(key, currency), eq(costLayers.variantId, toVariantId)))
    .orderBy(...oldestFirst)
  const parts: { layer: Layer; units: number }[] = []
  let left = known
  for (const target of targets) {
    if (left === 0) break
    const part = Math.min(left, target.units)
    parts.push({ layer: target.layer, units: part })
    left -= part
  }
  // With those carried before, so that the parts add up however often some are carried
  const [, ...shares] = splitCost(all.costMinor, [all.carried, ...parts.map((p) => p.units), left])
  for (const [i, part] of parts.entries()) {
    let [layer] = await leaveSold({ tx, key }, [part.layer], currency)
    if (part.units < layer!.quantity) layer = await splitLayer({ tx, key }, layer!, part.units)
    const { id: layerId, quantity, remaining, totalMinor: oldMinor, currency: oldCurrency } = layer!
    const cost = { newMinor: shares[i]!, currency, reason, userId, fromMovementId: movementId }
    await tx.insert(costChanges).values({ ...key, layerId, quantity, oldMinor, oldCurrency, ...cost })
    await saveLayer({ tx, key }, { ...layer!, remaining, totalMinor: shares[i]!, currency })
  }
  const given = known - left
  if (given === units)
    await tx
      .update(movements)
      .set({ resolution: 'carried', resolvedBy: userId, resolvedAt: new Date() })
      .where(openRemoval(key, movementId))
  return { units: given }
}

/** Settles the review of a removed variant: what was not carried over is lost. False when it was settled otherwise */
export async function writeOff(tx: Tx, key: ShopKey, movementId: string, userId: string): Promise<boolean> {
  const settled = await tx
    .update(movements)
    .set({ resolution: 'written_off', resolvedBy: userId, resolvedAt: new Date() })
    .where(openRemoval(key, movementId))
    .returning({ id: movements.id })
  if (settled.length > 0) return true
  const [row] = await tx
    .select({ times: count() })
    .from(movements)
    .where(and(ofShop(movements, key), eq(movements.id, movementId), eq(movements.resolution, 'written_off')))
  return row!.times > 0
}
