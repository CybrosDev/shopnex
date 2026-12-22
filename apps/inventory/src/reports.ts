// What the reports show: profit by order, channel and product, stock losses, what the stock is worth, and all movements.
// The rules are in profit.ts. One currency at a time: amounts in another are left out, or count as unknown cost.
import { type SQL, and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, ne, notInArray, sql } from 'drizzle-orm'
import { currencyOf, reachedStore, splitCost } from './costing'
import type { Db, ShopKey } from './db'
import { removedStock } from './opening-costs'
import { itemName } from './pages/layout'
import { dayRange, lineRevenue, refundShare } from './profit'
import { itemColumns } from './routes/shared'
import {
  type MovementType,
  costLayers,
  layerAllocations,
  movements,
  orderLines,
  orders,
  shops,
  variants,
} from './schema'

/** `from` and `to`: YYYY-MM-DD, both included, as days in `tz` */
export type Filter = { from: string; to: string; tz: string; currency: string; payment?: 'paid' | 'unpaid' }
export type Page = { limit: number; offset: number }
/** `revenueMinor` is before refunds; gross profit and margin are after them. `unknownUnits`: sold, but not in `costMinor` */
export type Figures = {
  revenueMinor: number
  refundsMinor: number
  costMinor: number
  unknownUnits: number
  grossProfitMinor: number
  /** With one decimal. Null when there is no revenue */
  marginPercent: number | null
}

const PAID = ['paid', 'partially_refunded', 'refunded']
const LOSSES: MovementType[] = ['damaged', 'lost', 'internal_use', 'recount', 'unexplained']

type Table =
  | typeof costLayers
  | typeof layerAllocations
  | typeof movements
  | typeof orderLines
  | typeof orders
  | typeof shops
  | typeof variants
const ofShop = (table: Table, key: ShopKey) => and(eq(table.instance, key.instance), eq(table.shopId, key.shopId))
/** The orders placed since the app was installed. A webhook can bring an older one, whose cost we cannot know */
const counted = (db: Db, key: ShopKey) =>
  and(
    ofShop(orders, key),
    sql`${orders.placedAt} >= (${db.select({ at: shops.createdAt }).from(shops).where(ofShop(shops, key))})`,
  )
const total = (value: SQL | typeof costLayers.remaining, where: SQL = sql`true`) =>
  sql`coalesce(sum(${value}) filter (where ${where}), 0)`.mapWith(Number)

function groupBy<T, K>(rows: T[], keyOf: (row: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>()
  for (const row of rows) {
    const group = groups.get(keyOf(row))
    if (group) group.push(row)
    else groups.set(keyOf(row), [row])
  }
  return groups
}

type Sums = Pick<Figures, 'revenueMinor' | 'refundsMinor' | 'costMinor' | 'unknownUnits'>

function figures(rows: Sums[]): Figures {
  const sum = { revenueMinor: 0, refundsMinor: 0, costMinor: 0, unknownUnits: 0 }
  for (const row of rows) for (const name of Object.keys(sum) as (keyof Sums)[]) sum[name] += row[name]
  const kept = sum.revenueMinor - sum.refundsMinor
  const grossProfitMinor = kept - sum.costMinor
  return {
    ...sum,
    grossProfitMinor,
    marginPercent: kept === 0 ? null : Math.round((grossProfitMinor * 1000) / kept) / 10,
  }
}

type Line = {
  variantId: string | null
  productId: string | null
  title: string
  unitPriceMinor: number
  quantity: number
  discountMinor: number
}

/**
 * The orders of the filter that count, the newest first, each with its lines and what is known of their cost. One row per
 * order: the rounding is per line, so the figures are finished here to add up the same in every report.
 */
async function readOrders(db: Db, key: ShopKey, f: Filter, page?: Page) {
  const { start, end } = dayRange(f.from, f.to, f.tz)
  const lines = db
    .select({
      lines: sql`json_agg(json_build_object('variantId', ${orderLines.variantId}, 'productId', ${orderLines.productId},
        'title', ${orderLines.title}, 'unitPriceMinor', ${orderLines.unitPriceMinor}, 'quantity', ${orderLines.quantity},
        'discountMinor', ${orderLines.discountMinor}) order by ${orderLines.lineId})`,
    })
    .from(orderLines)
    .where(and(ofShop(orderLines, key), eq(orderLines.orderId, orders.orderId)))
  // Units that wait for stock have no layer, and an unknown cost adds nothing: `costedLines` finds what is missing
  const sold = db
    .select({
      variantId: movements.variantId,
      units: sql`sum(${layerAllocations.quantity})`.as('units'),
      costMinor: sql`sum(${layerAllocations.costMinor})`.as('cost_minor'),
    })
    .from(movements)
    .innerJoin(layerAllocations, and(ofShop(layerAllocations, key), eq(layerAllocations.movementId, movements.id)))
    .innerJoin(costLayers, and(ofShop(costLayers, key), eq(costLayers.id, layerAllocations.layerId)))
    .where(
      and(
        ofShop(movements, key),
        eq(movements.orderId, orders.orderId),
        eq(movements.type, 'sale'),
        eq(costLayers.currency, f.currency),
        isNotNull(layerAllocations.costMinor),
      ),
    )
    .groupBy(movements.variantId)
    .as('sold')
  const costs = db
    .select({
      costs: sql`json_agg(json_build_object('variantId', ${sold.variantId}, 'units', ${sold.units},
        'costMinor', ${sold.costMinor}))`,
    })
    .from(sold)
  const found = db
    .select({
      orderId: orders.orderId,
      number: orders.number,
      channelId: orders.channelId,
      placedAt: orders.placedAt,
      taxesIncluded: orders.taxesIncluded,
      taxLines: orders.taxLines,
      totalMinor: orders.totalMinor,
      refundedMinor: orders.refundedMinor,
      lines: sql<Line[] | null>`(${lines})`,
      costs: sql<{ variantId: string; units: number; costMinor: number }[] | null>`(${costs})`,
    })
    .from(orders)
    .where(
      and(
        counted(db, key),
        eq(orders.currency, f.currency),
        isNull(orders.cancelledAt),
        gte(orders.placedAt, start),
        lt(orders.placedAt, end),
        f.payment && (f.payment === 'paid' ? inArray : notInArray)(orders.financialStatus, PAID),
      ),
    )
    .orderBy(desc(orders.placedAt), desc(orders.orderId))
  return page ? found.limit(page.limit).offset(page.offset) : found
}
type OrderRow = Awaited<ReturnType<typeof readOrders>>[number]

/**
 * The lines of an order with their figures, before refunds. The store takes a variant once per order, so its cost is
 * divided over its lines. Units without a known cost are unknown, whatever the reason: also those given back while the
 * order is not cancelled, as far as we know.
 */
function costedLines(order: OrderRow): (Line & Sums)[] {
  const costs = new Map(order.costs?.map((c) => [c.variantId, c]))
  return [...groupBy(order.lines ?? [], (l) => l.variantId)].flatMap(([variantId, lines]) => {
    const { units, costMinor } = costs.get(variantId ?? '') ?? { units: 0, costMinor: 0 }
    const quantities = lines.map((l) => l.quantity)
    const ordered = quantities.reduce((sum, quantity) => sum + quantity, 0)
    const shares = splitCost(costMinor, quantities)
    const unknown = splitCost(Math.max(0, ordered - units), quantities)
    return lines.map((line, i) => ({
      ...line,
      revenueMinor: lineRevenue(line, order),
      refundsMinor: 0,
      costMinor: shares[i]!,
      unknownUnits: unknown[i]!,
    }))
  })
}

function orderFigures(order: OrderRow): Figures {
  const sum = figures(costedLines(order))
  return figures([{ ...sum, refundsMinor: refundShare(order.refundedMinor, sum.revenueMinor, order.totalMinor) }])
}

/** Channel names by id. The store may not let us read them */
async function channelNames(db: Db, key: ShopKey): Promise<(id: string | null) => string | null> {
  const [shop] = await db.select({ channels: shops.channels }).from(shops).where(ofShop(shops, key))
  return (id) => shop?.channels[id ?? ''] ?? null
}

/** What stock losses and store edits cost, whatever the payment filter: `f.payment` is about orders */
async function readLosses(db: Db, key: ShopKey, f: Filter) {
  const { start, end } = dayRange(f.from, f.to, f.tz)
  const [from, until] = [start.toISOString(), end.toISOString()]
  const writtenOff = and(eq(movements.type, 'variant_removed'), eq(movements.resolution, 'written_off'))
  // Before `resolved_at` was kept, only the time of the removal is known
  const writtenOffAt = sql`coalesce(${movements.resolvedAt}, ${movements.recordedAt})`
  const during = (at: SQL) => sql`${at} >= ${from} and ${at} < ${until}`
  const lostAt = sql`case when ${inArray(movements.type, [...LOSSES, 'store_edit'])} then ${movements.recordedAt}
    when ${movements.type} = 'sale' then ${orders.cancelledAt} when ${writtenOff} then ${writtenOffAt} end`
  const rows = await db
    .select({
      type: movements.type,
      costMinor: total(sql`${layerAllocations.costMinor}`),
      unknownUnits: total(sql`${layerAllocations.quantity}`, sql`${layerAllocations.costMinor} is null`),
    })
    .from(movements)
    .innerJoin(shops, ofShop(shops, key))
    .innerJoin(layerAllocations, and(ofShop(layerAllocations, key), eq(layerAllocations.movementId, movements.id)))
    .leftJoin(costLayers, and(ofShop(costLayers, key), eq(costLayers.id, layerAllocations.layerId)))
    .leftJoin(orders, and(ofShop(orders, key), eq(orders.orderId, movements.orderId)))
    .where(
      and(
        ofShop(movements, key),
        during(lostAt),
        // Units without a layer, or that came in before the shop's currency was known, are in the shop's
        sql`coalesce(${costLayers.currency}, ${shops.currency}) = ${f.currency}`,
      ),
    )
    .groupBy(movements.type)
  // Part of a removal's cost may have been carried over before the rest was written off
  const removals = await db
    .select({ id: movements.id })
    .from(movements)
    .where(and(ofShop(movements, key), writtenOff, during(writtenOffAt)))
  const removed = await removedStock(
    db,
    key,
    removals.map((r) => r.id),
    f.currency,
  )
  const costOf = new Map(rows.map((r) => [r.type, r]))
  const edits = costOf.get('store_edit')
  const losses = rows.filter((r) => r.type !== 'store_edit')
  const taken = losses.filter((r) => r.type !== 'variant_removed').reduce((sum, r) => sum + r.costMinor, 0)
  return {
    lossesMinor: [...removed.values()].reduce((sum, r) => sum + r.costMinor, taken),
    lossUnknownUnits: losses.reduce((sum, r) => sum + r.unknownUnits, 0),
    editsMinor: edits?.costMinor ?? 0,
    editsUnknownUnits: edits?.unknownUnits ?? 0,
  }
}

/** The currencies that there is something to report in */
async function currenciesOf(db: Db, key: ShopKey): Promise<string[]> {
  const ofOrders = await db.selectDistinct({ currency: orders.currency }).from(orders).where(counted(db, key))
  const ofLayers = await db
    .selectDistinct({ currency: costLayers.currency })
    .from(costLayers)
    .where(ofShop(costLayers, key))
  return [...new Set([...ofOrders, ...ofLayers].flatMap((r) => r.currency ?? []))].sort()
}

/** `editsMinor`: what the stock cost that edits in the store removed. That is neither profit nor loss */
export type Summary = Figures & {
  lossesMinor: number
  lossUnknownUnits: number
  profitAfterLossesMinor: number
  editsMinor: number
  editsUnknownUnits: number
  currencies: string[]
}

export async function summary(db: Db, key: ShopKey, f: Filter): Promise<Summary> {
  const [found, losses, currencies] = await Promise.all([
    readOrders(db, key, f),
    readLosses(db, key, f),
    currenciesOf(db, key),
  ])
  const sum = figures(found.map(orderFigures))
  return { ...sum, ...losses, profitAfterLossesMinor: sum.grossProfitMinor - losses.lossesMinor, currencies }
}

export type OrderFigures = Figures & { orderId: string; number: string; channelName: string | null; placedAt: Date }

/** The newest first */
export async function byOrder(db: Db, key: ShopKey, f: Filter, page: Page): Promise<OrderFigures[]> {
  const [found, nameOf] = await Promise.all([readOrders(db, key, f, page), channelNames(db, key)])
  return found.map((order) => {
    const { orderId, number, placedAt, channelId } = order
    return { ...orderFigures(order), orderId, number, placedAt, channelName: nameOf(channelId) }
  })
}

const byRevenue = (a: { revenueMinor: number }, b: { revenueMinor: number }) => b.revenueMinor - a.revenueMinor

export type ChannelFigures = Figures & { channelId: string | null; channelName: string | null }

/** Most revenue first. Orders made in the admin have no channel */
export async function byChannel(db: Db, key: ShopKey, f: Filter): Promise<ChannelFigures[]> {
  const [found, nameOf] = await Promise.all([readOrders(db, key, f), channelNames(db, key)])
  return [...groupBy(found, (order) => order.channelId)]
    .map(([channelId, rows]) => ({ ...figures(rows.map(orderFigures)), channelId, channelName: nameOf(channelId) }))
    .sort(byRevenue)
}

/** `productId` is null for a line that was never of a product, or whose product was deleted before we heard of the order */
export type ProductFigures = Omit<Figures, 'refundsMinor'> & { productId: string | null; title: string; units: number }

/** Before refunds: the store does not say which product a refund was for. Most revenue first */
export async function byProduct(db: Db, key: ShopKey, f: Filter, page: Page): Promise<ProductFigures[]> {
  const lines = (await readOrders(db, key, f)).flatMap(costedLines)
  // Lines without a product go by their title
  const products = [...groupBy(lines, (l) => JSON.stringify([l.productId, l.productId ? '' : l.title])).values()]
    .map((of) => {
      const { refundsMinor: _, ...sum } = figures(of)
      const { productId, title } = of[0]!
      return { ...sum, productId, title, units: of.reduce((units, l) => units + l.quantity, 0) }
    })
    .sort(byRevenue)
    .slice(page.offset, page.offset + page.limit)
  const ids = products.flatMap((p) => p.productId ?? [])
  const named = await db
    .selectDistinct({ id: variants.productId, title: variants.productTitle })
    .from(variants)
    .where(and(ofShop(variants, key), inArray(variants.productId, ids), ne(variants.productTitle, '')))
  const titles = new Map(named.map((v) => [v.id, v.title]))
  return products.map((p) => ({ ...p, title: titles.get(p.productId ?? '') ?? p.title }))
}

export type StockValue = {
  currency: string | null
  valueMinor: number
  unknownUnits: number
  /** Of removed variants, not settled yet */
  removed: { valueMinor: number; units: number; unknownUnits: number }
  rows: {
    variantId: string
    title: string
    sku: string | null
    quantity: number
    valueMinor: number
    unknownUnits: number
  }[]
}

/** What the units left cost, now, in the shop's currency */
export async function stockValue(db: Db, key: ShopKey): Promise<StockValue> {
  const currency = await currencyOf(db, key)
  const known = sql`${costLayers.remainingMinor} is not null and ${costLayers.currency} is not distinct from ${currency}::text`
  const { variantId, product, variant, sku } = itemColumns(db)
  const found = await db
    .select({
      variantId,
      product,
      variant,
      sku,
      quantity: total(costLayers.remaining),
      valueMinor: total(sql`${costLayers.remainingMinor}`, known),
      unknownUnits: total(costLayers.remaining, sql`not (${known})`),
    })
    .from(costLayers)
    .innerJoin(variants, and(ofShop(variants, key), eq(variants.variantId, costLayers.variantId)))
    .where(and(ofShop(costLayers, key), gt(costLayers.remaining, 0), isNull(variants.removedAt), reachedStore))
    .groupBy(variants.instance, variants.shopId, variants.variantId)
    .orderBy(asc(product), asc(variant), asc(variants.variantId))
  const open = await db
    .select({ id: movements.id })
    .from(movements)
    .where(and(ofShop(movements, key), eq(movements.review, 'variant_removed'), isNull(movements.resolution)))
  const removed = { valueMinor: 0, units: 0, unknownUnits: 0 }
  const byRemoval = await removedStock(
    db,
    key,
    open.map((m) => m.id),
    currency,
  )
  for (const r of byRemoval.values()) {
    removed.valueMinor += r.costMinor
    removed.units += r.units
    removed.unknownUnits += Math.max(0, r.units - r.known)
  }
  const rows = found.map(({ product, variant, ...row }) => ({ ...row, title: itemName({ product, variant }) }))
  return {
    currency,
    valueMinor: rows.reduce((sum, r) => sum + r.valueMinor, 0),
    unknownUnits: rows.reduce((sum, r) => sum + r.unknownUnits, 0),
    removed,
    rows,
  }
}

export type MovementRow = {
  id: string
  recordedAt: Date
  type: MovementType
  quantity: number
  variantId: string
  title: string
  sku: string | null
  note: string | null
  orderNumber: string | null
}

/** Every change of stock recorded in these days, the newest first. Payment and currency do not matter here */
export async function allMovements(db: Db, key: ShopKey, f: Filter, page: Page): Promise<MovementRow[]> {
  const { start, end } = dayRange(f.from, f.to, f.tz)
  const { product, variant, sku } = itemColumns(db)
  const found = await db
    .select({
      id: movements.id,
      recordedAt: movements.recordedAt,
      type: movements.type,
      quantity: movements.quantity,
      variantId: movements.variantId,
      product,
      variant,
      sku,
      note: movements.note,
      orderNumber: orders.number,
    })
    .from(movements)
    .leftJoin(variants, and(ofShop(variants, key), eq(variants.variantId, movements.variantId)))
    .leftJoin(orders, and(ofShop(orders, key), eq(orders.orderId, movements.orderId)))
    .where(
      and(
        ofShop(movements, key),
        ne(movements.quantity, 0),
        gte(movements.recordedAt, start),
        lt(movements.recordedAt, end),
      ),
    )
    .orderBy(desc(movements.seq))
    .limit(page.limit)
    .offset(page.offset)
  return found.map(({ product, variant, ...row }) => ({ ...row, title: itemName({ product, variant }) }))
}
