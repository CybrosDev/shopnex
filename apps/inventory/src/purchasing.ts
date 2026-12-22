// Who the shop buys from, and what it ordered at what price. An order keeps the names and the currency of its day.
// Call the functions inside `withShop`, whose lock makes the numbers count up without gaps.
import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import type { ShopKey, Tx } from './db'
import { parseQuantity } from './input'
import { itemName } from './pages/layout'
import { itemColumns } from './routes/shared'
import { type PoStatus, purchaseOrderLines, purchaseOrders, receiptLines, shops, suppliers, variants } from './schema'
import { text } from './text'

export type { PoStatus }
export type Supplier = typeof suppliers.$inferSelect
export type PurchaseOrder = typeof purchaseOrders.$inferSelect
export type PurchaseOrderLine = typeof purchaseOrderLines.$inferSelect

/** What was asked for cannot be done. The message is for staff */
export class PurchasingError extends Error {
  override name = 'PurchasingError'
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
  ) {
    super(message)
  }
}

const missing = () => new PurchasingError(404, text.notFound)

const ofSupplier = (key: ShopKey, id: string) =>
  and(eq(suppliers.instance, key.instance), eq(suppliers.shopId, key.shopId), eq(suppliers.id, id))
const ofOrder = (key: ShopKey, id: string) =>
  and(eq(purchaseOrders.instance, key.instance), eq(purchaseOrders.shopId, key.shopId), eq(purchaseOrders.id, id))
const ofLines = (key: ShopKey, poId: string) =>
  and(
    eq(purchaseOrderLines.instance, key.instance),
    eq(purchaseOrderLines.shopId, key.shopId),
    eq(purchaseOrderLines.purchaseOrderId, poId),
  )

/** Adds a supplier, or changes the one with this id. What is left out becomes empty */
export async function saveSupplier(
  tx: Tx,
  key: ShopKey,
  input: { id?: string; name: string; contact?: string; notes?: string },
): Promise<Supplier> {
  const { id, name, contact = null, notes = null } = input
  const values = { name, contact, notes }
  const [supplier] = id
    ? await tx.update(suppliers).set(values).where(ofSupplier(key, id)).returning()
    : await tx
        .insert(suppliers)
        .values({ ...values, instance: key.instance, shopId: key.shopId })
        .returning()
  if (!supplier) throw missing()
  return supplier
}

/** No longer offers a supplier for new orders. False when there is no such supplier */
export async function archiveSupplier(tx: Tx, key: ShopKey, id: string): Promise<boolean> {
  const archived = await tx
    .update(suppliers)
    .set({ archivedAt: sql`coalesce(${suppliers.archivedAt}, now())` })
    .where(ofSupplier(key, id))
    .returning({ id: suppliers.id })
  return archived.length > 0
}

/** Makes an empty draft. A repeated `requestId` gives the order it made */
export async function createPurchaseOrder(
  tx: Tx,
  key: ShopKey,
  input: { requestId: string; supplierId: string; userId: string },
): Promise<PurchaseOrder> {
  const { requestId: id, supplierId, userId } = input
  const [made] = await tx.select().from(purchaseOrders).where(ofOrder(key, id))
  if (made) return made
  const [supplier] = await tx.select().from(suppliers).where(ofSupplier(key, supplierId))
  if (!supplier) throw missing()
  if (supplier.archivedAt) throw new PurchasingError(409, text.purchasing.archivedSupplier)
  const ofShop = and(eq(shops.instance, key.instance), eq(shops.shopId, key.shopId))
  const [shop] = await tx.select().from(shops).where(ofShop)
  if (!shop?.currency) throw new PurchasingError(409, text.purchasing.noCurrency)
  await tx
    .update(shops)
    .set({ nextPoNumber: shop.nextPoNumber + 1 })
    .where(ofShop)
  const [order] = await tx
    .insert(purchaseOrders)
    .values({
      id,
      instance: key.instance,
      shopId: key.shopId,
      number: `PO-${String(shop.nextPoNumber).padStart(4, '0')}`,
      supplierId,
      supplierName: supplier.name,
      currency: shop.currency,
      createdBy: userId,
    })
    .returning()
  return order!
}

export async function orderWithLines(tx: Tx, key: ShopKey, poId: string) {
  const [order] = await tx.select().from(purchaseOrders).where(ofOrder(key, poId))
  if (!order) throw missing()
  const lines = await tx
    .select()
    .from(purchaseOrderLines)
    .where(ofLines(key, poId))
    .orderBy(asc(purchaseOrderLines.position))
  return { order, lines }
}

/** Whether goods may arrive for it. For one that is complete, more than was ordered */
export const canReceive = (status: PoStatus): boolean => status !== 'draft' && status !== 'cancelled'

/** Whether lines may still be added, changed and removed */
export const isOpen = (status: PoStatus): boolean => status !== 'received' && status !== 'cancelled'

async function openOrder(tx: Tx, key: ShopKey, poId: string) {
  const found = await orderWithLines(tx, key, poId)
  if (!isOpen(found.order.status)) throw new PurchasingError(409, text.purchasing.closed)
  return found
}

/** Fewer units on order, and more that arrived, can mean that the order is complete */
async function updateStatus(tx: Tx, key: ShopKey, poId: string): Promise<void> {
  const { order, lines } = await orderWithLines(tx, key, poId)
  if (order.status === 'draft') return
  await tx
    .update(purchaseOrders)
    .set({ status: statusOf(lines) })
    .where(ofOrder(key, poId))
}

/** Adds a variant to an order that is not complete or cancelled, or changes the line it has */
export async function saveLine(
  tx: Tx,
  key: ShopKey,
  poId: string,
  input: { variantId: string; quantity: number; unitCostMinor: number },
): Promise<void> {
  const { variantId, quantity, unitCostMinor } = input
  const { lines } = await openOrder(tx, key, poId)
  const checked = parseQuantity(String(quantity))
  if ('error' in checked) throw new PurchasingError(400, checked.error)
  // The line's total must be exact too
  if (!Number.isInteger(unitCostMinor) || unitCostMinor < 0 || !Number.isSafeInteger(unitCostMinor * quantity))
    throw new PurchasingError(400, text.input.price)

  const line = lines.find((l) => l.variantId === variantId)
  if (line) {
    if (quantity < line.received) throw new PurchasingError(409, text.purchasing.belowReceived(line.received))
    await tx
      .update(purchaseOrderLines)
      .set({ quantity, unitCostMinor })
      .where(and(ofLines(key, poId), eq(purchaseOrderLines.id, line.id)))
  } else {
    const [item] = await tx
      .select(itemColumns(tx))
      .from(variants)
      .where(
        and(
          eq(variants.instance, key.instance),
          eq(variants.shopId, key.shopId),
          eq(variants.variantId, variantId),
          isNull(variants.removedAt),
        ),
      )
    if (!item) throw missing()
    await tx.insert(purchaseOrderLines).values({
      instance: key.instance,
      shopId: key.shopId,
      purchaseOrderId: poId,
      position: (lines.at(-1)?.position ?? 0) + 1,
      variantId,
      title: itemName(item),
      sku: item.sku,
      quantity,
      unitCostMinor,
    })
  }
  await updateStatus(tx, key, poId)
}

/** Removes a line of which nothing arrived. An order that was placed keeps at least one */
export async function removeLine(tx: Tx, key: ShopKey, poId: string, lineId: string): Promise<void> {
  const { order, lines } = await openOrder(tx, key, poId)
  const line = lines.find((l) => l.id === lineId)
  if (!line) throw missing()
  if (line.received > 0) throw new PurchasingError(409, text.purchasing.lineReceived)
  if (order.status !== 'draft' && lines.length === 1) throw new PurchasingError(409, text.purchasing.lastLine)
  await tx.delete(purchaseOrderLines).where(and(ofLines(key, poId), eq(purchaseOrderLines.id, lineId)))
  await updateStatus(tx, key, poId)
}

/** Counts units that arrived for a line, or that go back when below zero */
export async function addReceived(tx: Tx, key: ShopKey, lineId: string, units: number): Promise<void> {
  const [line] = await tx
    .update(purchaseOrderLines)
    .set({ received: sql`${purchaseOrderLines.received} + ${units}` })
    .where(
      and(
        eq(purchaseOrderLines.instance, key.instance),
        eq(purchaseOrderLines.shopId, key.shopId),
        eq(purchaseOrderLines.id, lineId),
      ),
    )
    .returning({ poId: purchaseOrderLines.purchaseOrderId })
  await updateStatus(tx, key, line!.poId)
}

/** Marks the receipt line of a purchase as reversed: its units count as not received. Does nothing the second time */
export async function markReversed(tx: Tx, key: ShopKey, movementId: string): Promise<void> {
  const [line] = await tx
    .update(receiptLines)
    .set({ reversedAt: new Date() })
    .where(
      and(
        eq(receiptLines.instance, key.instance),
        eq(receiptLines.shopId, key.shopId),
        eq(receiptLines.movementId, movementId),
        isNull(receiptLines.reversedAt),
      ),
    )
    .returning()
  if (line) await addReceived(tx, key, line.purchaseOrderLineId, -line.quantity)
}

/** Marks a draft as ordered, or cancels an order of which nothing arrived. The same again does nothing */
export async function setStatus(tx: Tx, key: ShopKey, poId: string, to: 'ordered' | 'cancelled'): Promise<void> {
  const { order, lines } = await orderWithLines(tx, key, poId)
  if (order.status === to) return
  if (to === 'cancelled') {
    if (lines.some((l) => l.received > 0)) throw new PurchasingError(409, text.purchasing.cancelReceived)
  } else {
    if (order.status !== 'draft') throw new PurchasingError(409, text.purchasing.closed)
    if (lines.length === 0) throw new PurchasingError(409, text.purchasing.noLines)
  }
  await tx
    .update(purchaseOrders)
    .set({ status: to, ...(to === 'ordered' && { orderedAt: new Date() }) })
    .where(ofOrder(key, poId))
}

/** The status of an order that was placed, from what arrived */
export function statusOf(lines: { quantity: number; received: number }[]): PoStatus {
  if (!lines.some((l) => l.received > 0)) return 'ordered'
  return lines.every((l) => l.received >= l.quantity) ? 'received' : 'partly_received'
}
