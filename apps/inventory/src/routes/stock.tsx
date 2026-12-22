// The list of products and variants, the history of one, and changing its stock.
import { and, asc, desc, eq, getTableColumns, gt, inArray, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { adjust, checkReason } from '../adjustments'
import { currencyOf, latestUnitCost, reachedStore } from '../costing'
import type { Db, ShopKey } from '../db'
import { InputError, parseQuantity } from '../input'
import { type Movement, history } from '../ledger'
import { price } from '../pages/layout'
import { StockPage } from '../pages/stock'
import { type Explained, type HistoryRow, SHOWN, VariantPage, explain, notInStore } from '../pages/variant'
import { purchasesOf } from '../receiving'
import { type MovementCost, itemValues, movementCosts } from '../reports'
import { costChanges, costLayers, orders, outbox, variants } from '../schema'
import { text } from '../text'
import {
  ALL,
  type Deps,
  UUID,
  answer,
  changeName,
  csvAmount,
  csvDates,
  itemColumns,
  keyOf,
  matches,
  notFound,
  notFoundPage,
  pageOf,
  queryOf,
  readCost,
  readForm,
  readNote,
  readShop,
  requireName,
  sendCsv,
  staffNames,
  whole,
  zoneOf,
} from './shared'

const PAGE = 50
/** How many movements are explained at a time: Postgres takes 65,535 values in a query */
const EXPLAINED = 10_000

const ofShop = (key: ShopKey) => and(eq(variants.instance, key.instance), eq(variants.shopId, key.shopId))

async function findVariant(db: Db, key: ShopKey, variantId: string) {
  if (variantId.includes('\0')) return undefined
  const [row] = await db
    .select(itemColumns(db))
    .from(variants)
    .where(and(ofShop(key), eq(variants.variantId, variantId)))
  return row
}

async function ordersOf(db: Db, key: ShopKey, rows: Movement[]) {
  const ids = [...new Set(rows.flatMap((r) => r.orderId ?? []))]
  const found = await db
    .select({ id: orders.orderId, number: orders.number, channelId: orders.channelId })
    .from(orders)
    .where(and(eq(orders.instance, key.instance), eq(orders.shopId, key.shopId), inArray(orders.orderId, ids)))
  return new Map(found.map((o) => [o.id, o]))
}

/** What units that came in together cost, also when all were sold: a cost can still be corrected then */
const layersOf = (key: ShopKey, variantId: string) =>
  and(
    eq(costLayers.instance, key.instance),
    eq(costLayers.shopId, key.shopId),
    eq(costLayers.variantId, variantId),
    gt(costLayers.quantity, 0),
    reachedStore,
  )

const changesOf = (db: Db, key: ShopKey, variantId: string) =>
  db
    .select(getTableColumns(costChanges))
    .from(costChanges)
    .innerJoin(
      costLayers,
      and(
        eq(costLayers.instance, key.instance),
        eq(costLayers.shopId, key.shopId),
        eq(costLayers.id, costChanges.layerId),
      ),
    )
    .where(
      and(
        eq(costChanges.instance, key.instance),
        eq(costChanges.shopId, key.shopId),
        eq(costLayers.variantId, variantId),
      ),
    )
    .orderBy(desc(costChanges.at))
    .limit(SHOWN)

/** Movements with what explains them */
export async function explained<M extends Movement>(db: Db, key: ShopKey, rows: M[]): Promise<(M & Explained)[]> {
  if (rows.length > EXPLAINED)
    return [
      ...(await explained(db, key, rows.slice(0, EXPLAINED))),
      ...(await explained(db, key, rows.slice(EXPLAINED))),
    ]
  // A reversal is of the purchase that it corrects
  const purchaseOf = (m: Movement) => (m.type === 'purchase_reversed' ? m.correctsId : m.type === 'purchase' && m.id)
  const [shop, names, byId, purchases] = await Promise.all([
    readShop(db, key),
    staffNames(db, key),
    ordersOf(db, key, rows),
    purchasesOf(
      db,
      key,
      rows.flatMap((r) => purchaseOf(r) || []),
    ),
  ])
  return rows.map((row) => {
    const order = byId.get(row.orderId ?? '')
    return {
      ...row,
      order: order && { number: order.number, channel: shop?.channels[order.channelId ?? ''] },
      by: names.get(row.userId ?? ''),
      purchase: purchases.get(purchaseOf(row) || ''),
    }
  })
}

/** The history with what explains each change, and what its units cost */
async function withCosts(
  db: Db,
  key: ShopKey,
  found: Awaited<ReturnType<typeof history>>,
  currency: string | null,
): Promise<HistoryRow[]> {
  const costs = new Map<string, MovementCost>()
  for (let i = 0; i < found.length; i += EXPLAINED) {
    const ids = found.slice(i, i + EXPLAINED).map((r) => r.id)
    for (const [id, cost] of await movementCosts(db, key, ids, currency)) costs.set(id, cost)
  }
  return (await explained(db, key, found)).map((row) => ({ ...row, cost: costs.get(row.id) }))
}

export function stockRoutes({ shopnex, db }: Deps) {
  const app = new Hono()

  app.get('/stock', async (c) => {
    const key = keyOf(await shopnex.authenticate(c))
    const q = queryOf(c)
    const columns = itemColumns(db)
    const where = and(ofShop(key), q ? matches(columns, q) : undefined)
    const { page, pages, limit, offset } = pageOf(c, await db.$count(variants, where))
    const rows = await db
      .select(columns)
      .from(variants)
      .where(where)
      .orderBy(
        sql`${variants.removedAt} is not null`,
        asc(columns.product),
        asc(columns.variant),
        asc(variants.variantId),
      )
      .limit(limit)
      .offset(offset)
    return c.html(<StockPage rows={rows} q={q} page={page} pages={pages} />)
  })

  app.get('/stock/:variantId', async (c) => {
    const { userId, ...session } = await shopnex.authenticate(c)
    const key = keyOf(session)
    const item = await findVariant(db, key, c.req.param('variantId'))
    if (!item) return notFoundPage(c)
    const before = whole(c.req.query('before'))
    // One more than is shown, to know whether there are older ones
    const found = await history(db, key, item.variantId, { limit: PAGE + 1, before })
    const rows = found.slice(0, PAGE)
    const currency = await currencyOf(db, key)
    const ofItem = layersOf(key, item.variantId)
    const costs = pageOf(c, await db.$count(costLayers, ofItem), 'costs')
    const [shop, names, shown, [value], waiting, layers, changes, lastCostMinor] = await Promise.all([
      readShop(db, key),
      staffNames(db, key),
      withCosts(db, key, rows, currency),
      itemValues(db, key, currency, item.variantId),
      db
        .select()
        .from(outbox)
        .where(
          and(
            eq(outbox.instance, key.instance),
            eq(outbox.shopId, key.shopId),
            eq(outbox.variantId, item.variantId),
            eq(outbox.status, 'pending'),
          ),
        )
        .orderBy(asc(outbox.createdAt)),
      db
        .select()
        .from(costLayers)
        .where(ofItem)
        .orderBy(desc(costLayers.receivedAt), desc(costLayers.seq), desc(costLayers.part))
        .limit(costs.limit)
        .offset(costs.offset),
      changesOf(db, key, item.variantId),
      latestUnitCost(db, key, item.variantId),
    ])
    return c.html(
      <VariantPage
        item={item}
        value={value}
        rows={shown}
        waiting={waiting.map((c) => ({ delta: c.delta, name: changeName(c) }))}
        layers={layers}
        layerPage={costs.page}
        layerPages={costs.pages}
        changes={changes.map((change) => ({ ...change, by: names.get(change.userId) }))}
        currency={currency}
        lastCostMinor={lastCostMinor}
        paged={before !== undefined}
        older={found.length > PAGE ? rows.at(-1)!.seq : undefined}
        named={names.has(userId)}
        canAdjust={shop?.canAdjust ?? false}
        zone={zoneOf(c)}
      />,
    )
  })

  app.get('/export/stock/:file{[^/]+\\.csv}', async (c) => {
    const key = keyOf(await shopnex.authenticate(c))
    const item = await findVariant(db, key, c.req.param('file').slice(0, -'.csv'.length))
    if (!item) return notFound(c)
    const date = csvDates(zoneOf(c) ?? 'UTC')
    const found = await history(db, key, item.variantId, ALL)
    const rows = await withCosts(db, key, found, await currencyOf(db, key))
    const t = text.variant
    const header = [t.date, t.type, t.quantity, t.balance, t.unitCost, text.reports.unknownUnits, text.reports.currency]
    return sendCsv(c, 'stock-history', [
      [...header, t.source],
      ...rows.map((row) => [
        row.liveAt ? date(row.liveAt) : (notInStore(row) ?? null),
        text.types[row.type],
        row.quantity,
        row.balance,
        row.cost?.unitMinor == null ? null : csvAmount(row.cost.unitMinor, row.cost.currency),
        row.cost?.unknownUnits ?? null,
        row.cost?.currency ?? null,
        explain(row) ?? null,
      ]),
    ])
  })

  app.post('/api/adjust', async (c) => {
    const session = await shopnex.authenticate(c)
    const key = keyOf(session)
    const form = await readForm(c)
    const item = await findVariant(db, key, form('variantId'))
    if (!item) return notFound(c)
    await requireName(db, key, session.userId)
    const quantity = parseQuantity(form('quantity'), { allowNegative: true })
    if ('error' in quantity) throw new InputError(quantity.error)
    const reason = form('reason')
    checkReason(reason, quantity.value)
    const requestId = form('requestId')
    if (!UUID.test(requestId)) throw new InputError(text.adjust.alreadySent)
    const { variantId } = item
    const note = readNote(form('note'))
    const currency = await currencyOf(db, key)
    // Without a currency the form has no field for it
    const typed = quantity.value > 0 && currency ? { minor: readCost(form, currency), currency } : undefined
    const change = { requestId, variantId, quantity: quantity.value, reason, note, userId: session.userId }
    const result = await adjust(db, session, { ...change, unitCost: typed })
    const cost = typed && (typed.minor === null ? text.costs.unknown : price(typed.minor, typed.currency))
    return answer(c, result, 'adjustment', cost)
  })

  return app
}
