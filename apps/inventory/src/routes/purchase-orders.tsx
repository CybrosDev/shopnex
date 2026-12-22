// What the shop ordered from its suppliers: the list, one order, and what staff do to it.
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { formatMoney } from '@shopnex/storefront-sdk/money'
import { latestUnitCost } from '../costing'
import { type Db, type ShopKey, withShop } from '../db'
import { InputError, parsePrice, parseQuantity } from '../input'
import { type Found, PurchaseOrderPage } from '../pages/purchase-order'
import { PurchaseOrdersPage } from '../pages/purchase-orders'
import { ReceivePage } from '../pages/receive'
import { type PurchaseOrder, createPurchaseOrder, isOpen, removeLine, saveLine, setStatus } from '../purchasing'
import { receiptsOf, receive, retryLine, reverseLine } from '../receiving'
import { PO_STATUSES, purchaseOrderLines, purchaseOrders, suppliers, variants } from '../schema'
import { text } from '../text'
import {
  type Deps,
  UUID,
  answer,
  findItems,
  itemColumns,
  keyOf,
  matches,
  notFound,
  notFoundPage,
  pageOf,
  queryOf,
  readForm,
  readNote,
  readShop,
  requireName,
  staffNames,
  zoneOf,
} from './shared'

/** How many matches of a search are shown */
const FOUND = 20

async function findOrder(db: Db, key: ShopKey, id: string): Promise<PurchaseOrder | undefined> {
  if (!UUID.test(id)) return undefined
  const [order] = await db
    .select()
    .from(purchaseOrders)
    .where(
      and(eq(purchaseOrders.instance, key.instance), eq(purchaseOrders.shopId, key.shopId), eq(purchaseOrders.id, id)),
    )
  return order
}

const linesOf = (db: Db, key: ShopKey, order: PurchaseOrder) =>
  db
    .select()
    .from(purchaseOrderLines)
    .where(
      and(
        eq(purchaseOrderLines.instance, key.instance),
        eq(purchaseOrderLines.shopId, key.shopId),
        eq(purchaseOrderLines.purchaseOrderId, order.id),
      ),
    )
    .orderBy(asc(purchaseOrderLines.position))

/** Items to add to an order, each with what it cost last. One more than is shown, to know whether there are more */
async function search(db: Db, key: ShopKey, order: PurchaseOrder, q: string): Promise<Found[]> {
  const columns = itemColumns(db)
  const rows = await db
    .select(columns)
    .from(variants)
    .where(
      and(
        eq(variants.instance, key.instance),
        eq(variants.shopId, key.shopId),
        isNull(variants.removedAt),
        matches(columns, q),
      ),
    )
    .orderBy(asc(columns.product), asc(columns.variant), asc(variants.variantId))
    .limit(FOUND + 1)
  // Costs are in the shop's currency, which may have changed since the order was made
  const sameCurrency = (await readShop(db, key))?.currency === order.currency
  return db.transaction(async (tx) => {
    const found: Found[] = []
    for (const row of rows)
      found.push({ ...row, lastCostMinor: sameCurrency ? await latestUnitCost(tx, key, row.variantId) : null })
    return found
  })
}

export function purchaseOrderRoutes({ shopnex, db }: Deps) {
  const app = new Hono()

  app.get('/purchase-orders', async (c) => {
    const { userId, ...session } = await shopnex.authenticate(c)
    const key = keyOf(session)
    const status = PO_STATUSES.find((s) => s === c.req.query('status'))
    const where = and(
      eq(purchaseOrders.instance, key.instance),
      eq(purchaseOrders.shopId, key.shopId),
      status && eq(purchaseOrders.status, status),
    )
    const { page, pages, limit, offset } = pageOf(c, await db.$count(purchaseOrders, where))
    const total = db
      .select({ total: sql`coalesce(sum(${purchaseOrderLines.quantity} * ${purchaseOrderLines.unitCostMinor}), 0)` })
      .from(purchaseOrderLines)
      .where(
        and(
          eq(purchaseOrderLines.instance, purchaseOrders.instance),
          eq(purchaseOrderLines.shopId, purchaseOrders.shopId),
          eq(purchaseOrderLines.purchaseOrderId, purchaseOrders.id),
        ),
      )
    const [rows, offered, names] = await Promise.all([
      db
        .select({
          id: purchaseOrders.id,
          number: purchaseOrders.number,
          supplierName: purchaseOrders.supplierName,
          status: purchaseOrders.status,
          currency: purchaseOrders.currency,
          createdAt: purchaseOrders.createdAt,
          totalMinor: sql`(${total})`.mapWith(Number),
        })
        .from(purchaseOrders)
        .where(where)
        .orderBy(desc(purchaseOrders.createdAt), desc(purchaseOrders.number))
        .limit(limit)
        .offset(offset),
      db
        .select({ value: suppliers.id, label: suppliers.name })
        .from(suppliers)
        .where(
          and(eq(suppliers.instance, key.instance), eq(suppliers.shopId, key.shopId), isNull(suppliers.archivedAt)),
        )
        .orderBy(asc(suppliers.name), asc(suppliers.id)),
      staffNames(db, key),
    ])
    return c.html(
      <PurchaseOrdersPage
        rows={rows}
        status={status}
        page={page}
        pages={pages}
        suppliers={offered}
        named={names.has(userId)}
        zone={zoneOf(c)}
      />,
    )
  })

  app.get('/purchase-orders/:id', async (c) => {
    const key = keyOf(await shopnex.authenticate(c))
    const order = await findOrder(db, key, c.req.param('id'))
    if (!order) return notFoundPage(c, 'purchaseOrders')
    const q = queryOf(c)
    const [lines, names, found, receipts] = await Promise.all([
      linesOf(db, key, order),
      staffNames(db, key),
      q && isOpen(order.status) ? search(db, key, order, q) : [],
      receiptsOf(db, key, order.id),
    ])
    // Not from the lines: one can be removed after what arrived for it was reversed
    const arrived = receipts.flatMap((r) => r.lines.map((l) => l.variantId))
    const item = await findItems(db, key, arrived)
    return c.html(
      <PurchaseOrderPage
        order={order}
        lines={lines}
        receipts={receipts.map((r) => ({
          ...r,
          by: names.get(r.userId),
          lines: r.lines.map((l) => ({ ...l, item: item(l.variantId) })),
        }))}
        by={names.get(order.createdBy)}
        q={q}
        found={found.slice(0, FOUND)}
        more={found.length > FOUND}
        zone={zoneOf(c)}
      />,
    )
  })

  app.get('/purchase-orders/:id/receive', async (c) => {
    const { userId, ...session } = await shopnex.authenticate(c)
    const key = keyOf(session)
    const order = await findOrder(db, key, c.req.param('id'))
    if (!order) return notFoundPage(c, 'purchaseOrders')
    const lines = await linesOf(db, key, order)
    const ids = lines.map((l) => l.variantId)
    const [known, shop, names] = await Promise.all([
      db
        .select({ id: variants.variantId, tracked: variants.tracked, removedAt: variants.removedAt })
        .from(variants)
        .where(
          and(eq(variants.instance, key.instance), eq(variants.shopId, key.shopId), inArray(variants.variantId, ids)),
        ),
      readShop(db, key),
      staffNames(db, key),
    ])
    const items = new Map(known.map((v) => [v.id, v]))
    return c.html(
      <ReceivePage
        order={order}
        lines={lines.map((line) => {
          const item = items.get(line.variantId)
          return { ...line, tracked: !!item?.tracked, removed: !item || item.removedAt !== null }
        })}
        named={names.has(userId)}
        canAdjust={shop?.canAdjust ?? false}
      />,
    )
  })

  app.post('/api/purchase-orders', async (c) => {
    const { userId, ...session } = await shopnex.authenticate(c)
    const key = keyOf(session)
    const form = await readForm(c)
    const supplierId = form('supplierId')
    if (!UUID.test(supplierId)) return notFound(c)
    await requireName(db, key, userId)
    const requestId = form('requestId')
    if (!UUID.test(requestId)) throw new InputError(text.adjust.alreadySent)
    const { id } = await withShop(db, key, (tx) => createPurchaseOrder(tx, key, { requestId, supplierId, userId }))
    return c.json({ open: `/purchase-orders/${id}` })
  })

  app.post('/api/purchase-orders/:id/lines', async (c) => {
    const key = keyOf(await shopnex.authenticate(c))
    const order = await findOrder(db, key, c.req.param('id'))
    if (!order) return notFound(c)
    const form = await readForm(c)
    const quantity = parseQuantity(form('quantity'))
    if ('error' in quantity) throw new InputError(quantity.error)
    const cost = parsePrice(form('unitCost'), order.currency)
    if ('error' in cost) throw new InputError(cost.error)
    // Goods that were free cost 0. Empty is more likely forgotten
    if (cost.value === null) throw new InputError(text.input.price)
    const line = { variantId: form('variantId'), quantity: quantity.value, unitCostMinor: cost.value }
    await withShop(db, key, (tx) => saveLine(tx, key, order.id, line))
    const price = formatMoney({ amountMinor: cost.value, currencyCode: order.currency })
    return c.json({ message: text.purchaseOrder.saved(quantity.value, price) })
  })

  app.post('/api/purchase-orders/:id/lines/:lineId/remove', async (c) => {
    const key = keyOf(await shopnex.authenticate(c))
    const { id, lineId } = c.req.param()
    if (!UUID.test(id)) return notFound(c)
    await withShop(db, key, (tx) => removeLine(tx, key, id, lineId))
    return c.json({ message: text.purchaseOrder.removed })
  })

  app.post('/api/purchase-orders/:id/receive', async (c) => {
    const session = await shopnex.authenticate(c)
    const key = keyOf(session)
    const order = await findOrder(db, key, c.req.param('id'))
    if (!order) return notFound(c)
    await requireName(db, key, session.userId)
    const form = await readForm(c)
    const requestId = form('requestId')
    if (!UUID.test(requestId)) throw new InputError(text.adjust.alreadySent)
    const all = await linesOf(db, key, order)
    const lines = all.map((line) => {
      const typed = form(`qty.${line.id}`)
      if (/^0*$/.test(typed)) return { lineId: line.id, quantity: 0 }
      const quantity = parseQuantity(typed)
      if ('error' in quantity) throw new InputError(`${line.title}: ${quantity.error}`)
      return { lineId: line.id, quantity: quantity.value }
    })
    const cost = (name: string) => {
      const price = parsePrice(form(name), order.currency)
      if ('error' in price) throw new InputError(price.error)
      return price.value ?? 0
    }
    await receive(db, session, {
      requestId,
      purchaseOrderId: order.id,
      lines,
      freightMinor: cost('freight'),
      dutyMinor: cost('duty'),
      otherMinor: cost('other'),
      startTracking: all.map((l) => l.variantId).filter((id) => form(`track.${id}`)),
      allowMore: form('allowMore') !== '',
      note: readNote(form('note')),
      userId: session.userId,
    })
    return c.json({ message: text.receiving.saved, open: `/purchase-orders/${order.id}` })
  })

  for (const [action, run, kind] of [
    ['retry', retryLine, 'receipt'],
    ['reverse', reverseLine, 'reversal'],
  ] as const)
    app.post(`/api/receipt-lines/:id/${action}`, async (c) => {
      const session = await shopnex.authenticate(c)
      const receiptLineId = c.req.param('id')
      if (!UUID.test(receiptLineId)) return notFound(c)
      await requireName(db, keyOf(session), session.userId)
      return answer(c, await run(db, session, { receiptLineId, userId: session.userId }), kind)
    })

  for (const to of ['ordered', 'cancelled'] as const)
    app.post(`/api/purchase-orders/:id/${to}`, async (c) => {
      const key = keyOf(await shopnex.authenticate(c))
      const id = c.req.param('id')
      if (!UUID.test(id)) return notFound(c)
      await withShop(db, key, (tx) => setStatus(tx, key, id, to))
      return c.json({ message: text.purchaseOrder.statusSaved[to] })
    })

  return app
}
