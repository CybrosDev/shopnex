// Goods that arrive for a purchase order. A receipt, its movements and its cost layers are saved in one transaction; the
// store gets the units afterwards, through the outbox. Undoing a line goes to the store first, as it may have too few left.
import { randomUUID } from 'node:crypto'
import { type SQL, and, asc, desc, eq, inArray } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { ShopContext } from '@shopnex/app'
import { splitCost } from './costing'
import { type Db, type ShopKey, type Tx, withShop } from './db'
import { parseQuantity } from './input'
import { post } from './ledger'
import { log } from './log'
import { type PushResult, type Refusal, enqueue, push } from './outbox'
import { PurchasingError, addReceived, markReversed, orderWithLines } from './purchasing'
import { costLayers, movements, outbox, purchaseOrders, receiptLines, receipts, variants } from './schema'
import { text } from './text'

const conflict = (message: string) => new PurchasingError(409, message)

const ofShop = (
  table: typeof costLayers | typeof movements | typeof outbox | typeof receiptLines | typeof receipts | typeof variants,
  key: ShopKey,
) => and(eq(table.instance, key.instance), eq(table.shopId, key.shopId))

/** Divides extra costs over lines by what their goods cost, or by quantity when all were free. Adds up to `extra` */
export function spreadExtra(extra: number, lines: { quantity: number; goodsMinor: number }[]): number[] {
  const free = lines.every((l) => l.goodsMinor === 0)
  return splitCost(
    extra,
    lines.map((l) => (free ? l.quantity : l.goodsMinor)),
  )
}

/**
 * Saves what arrived and gives it to the store. Throws a PurchasingError, with nothing stored, for what cannot be. When the
 * store does not answer the receipt is saved all the same. A repeated `requestId` receives once.
 */
export async function receive(
  db: Db,
  shop: ShopContext,
  input: {
    requestId: string
    purchaseOrderId: string
    /** `lineId`: of the purchase order. A quantity of 0 is a line of which nothing arrived */
    lines: { lineId: string; quantity: number }[]
    /** In the order's currency */
    freightMinor: number
    dutyMinor: number
    otherMinor: number
    /** The untracked variants whose stock the store starts to count, from 0 */
    startTracking: string[]
    /** More than was ordered */
    allowMore: boolean
    note?: string
    userId: string
  },
): Promise<{ receiptId: string }> {
  const key: ShopKey = { instance: shop.instance, shopId: shop.shopId }
  const changes = await withShop(db, key, async (tx, { canAdjust }) => {
    const made = await repeated(tx, key, input)
    if (made) return made
    if (!canAdjust) throw conflict(text.adjust.unavailable)
    return save(tx, key, input)
  })
  for (const id of changes)
    try {
      // The store is probably down: the others stay due, for the timer
      if ((await push(db, shop, id)).status === 'pending') break
    } catch (error) {
      log.error({ err: error, ...key, id }, 'Received units could not be sent, it will be tried again')
      break
    }
  return { receiptId: input.requestId }
}

type Input = Parameters<typeof receive>[2]

/** The lines that this request made before. Refused when it has other values now: they were not saved */
async function repeated(tx: Tx, key: ShopKey, input: Input): Promise<string[] | undefined> {
  const [made] = await tx
    .select()
    .from(receipts)
    .where(and(ofShop(receipts, key), eq(receipts.id, input.requestId)))
  if (!made) return undefined
  const lines = await tx
    .select()
    .from(receiptLines)
    .where(and(ofShop(receiptLines, key), eq(receiptLines.receiptId, made.id)))
  const wanted = input.lines.filter((l) => l.quantity !== 0)
  const same =
    made.purchaseOrderId === input.purchaseOrderId &&
    made.freightMinor === input.freightMinor &&
    made.dutyMinor === input.dutyMinor &&
    made.otherMinor === input.otherMinor &&
    wanted.length === lines.length &&
    wanted.every((w) => lines.some((l) => l.purchaseOrderLineId === w.lineId && l.quantity === w.quantity))
  if (!same) throw conflict(text.adjust.alreadySent)
  return lines.map((l) => l.id)
}

async function save(tx: Tx, key: ShopKey, input: Input): Promise<string[]> {
  const { requestId, purchaseOrderId, freightMinor, dutyMinor, otherMinor, userId } = input
  const { order, lines } = await orderWithLines(tx, key, purchaseOrderId)
  if (order.status === 'draft' || order.status === 'cancelled') throw conflict(text.receiving.notOpen[order.status])

  const typed = input.lines.filter((l) => l.quantity !== 0)
  if (typed.length === 0) throw new PurchasingError(400, text.receiving.nothing)
  const quantities = new Map(typed.map((l) => [l.lineId, l.quantity]))
  const arrived = lines.flatMap((line) => {
    const quantity = quantities.get(line.id)
    return quantity === undefined ? [] : [{ line, quantity, goodsMinor: quantity * line.unitCostMinor }]
  })
  // A line that is not of this order, or is there twice
  if (arrived.length !== typed.length) throw new PurchasingError(404, text.notFound)
  for (const { line, quantity } of arrived) {
    const checked = parseQuantity(String(quantity))
    if ('error' in checked) throw new PurchasingError(400, `${line.title}: ${checked.error}`)
    if (line.received + quantity > line.quantity && !input.allowMore)
      throw conflict(text.receiving.tooMany(line.title, Math.max(0, line.quantity - line.received)))
  }
  const costs = [freightMinor, dutyMinor, otherMinor]
  const extra = costs.reduce((sum, cost) => sum + cost, 0)
  const total = arrived.reduce((sum, a) => sum + a.goodsMinor, extra)
  if (costs.some((cost) => !Number.isInteger(cost) || cost < 0) || !Number.isSafeInteger(total))
    throw new PurchasingError(400, text.input.price)

  const known = await tx
    .select({ id: variants.variantId, tracked: variants.tracked, removedAt: variants.removedAt })
    .from(variants)
    .where(
      and(
        ofShop(variants, key),
        inArray(
          variants.variantId,
          arrived.map((a) => a.line.variantId),
        ),
      ),
    )
  const items = new Map(known.map((v) => [v.id, v]))
  for (const { line } of arrived) {
    const item = items.get(line.variantId)
    if (!item || item.removedAt) throw conflict(text.receiving.removed(line.title))
    if (!item.tracked && !input.startTracking.includes(line.variantId))
      throw conflict(text.receiving.notTracked(line.title))
  }

  const shares = spreadExtra(extra, arrived)
  const saved: (typeof receiptLines.$inferSelect)[] = []
  let locationId = ''
  for (const [i, { line, quantity, goodsMinor }] of arrived.entries()) {
    const id = randomUUID()
    const { variantId } = line
    const extraMinor = shares[i]!
    // A new id, so its source is new too
    const movement = (await post(tx, key, {
      variantId,
      quantity,
      type: 'purchase',
      source: `outbox:${id}`,
      liveAt: null,
      userId,
      inCostMinor: goodsMinor + extraMinor,
      currency: order.currency,
    }))!
    locationId = movement.locationId
    await enqueue(tx, key, {
      id,
      variantId,
      delta: quantity,
      startTracking: !items.get(variantId)!.tracked,
      kind: 'receipt',
      detail: {},
      movementId: movement.id,
      userId,
    })
    await addReceived(tx, key, line.id, quantity)
    const of = { receiptId: requestId, purchaseOrderLineId: line.id, movementId: movement.id, reversedAt: null }
    saved.push({ ...key, ...of, id, variantId, quantity, goodsMinor, extraMinor })
  }
  const receipt = { id: requestId, purchaseOrderId, locationId, freightMinor, dutyMinor, otherMinor, userId }
  const inserted = await tx
    .insert(receipts)
    .values({ ...key, ...receipt, note: input.note })
    .onConflictDoNothing()
    .returning({ id: receipts.id })
  // The id is taken by another shop
  if (inserted.length === 0) throw conflict(text.adjust.alreadySent)
  await tx.insert(receiptLines).values(saved)
  return saved.map((l) => l.id)
}

/**
 * waiting: for the store to answer. refused: the store does not have the units. reversing: waiting for the store to take
 * them back. A line that is received with a `refusal` is one that the store refused to take back
 */
export type LineState = 'waiting' | 'received' | 'refused' | 'reversing' | 'reversed'
export type ReceiptLine = typeof receiptLines.$inferSelect & { state: LineState; refusal?: Refusal; costed: boolean }
export type Receipt = typeof receipts.$inferSelect & { lines: ReceiptLine[] }

async function readLines(db: Db | Tx, key: ShopKey, where: SQL): Promise<ReceiptLine[]> {
  const back = alias(outbox, 'back')
  const rows = await db
    .select({
      line: receiptLines,
      liveAt: movements.liveAt,
      costed: movements.costed,
      sent: outbox.status,
      refusal: outbox.refusal,
      back: back.status,
      backRefusal: back.refusal,
    })
    .from(receiptLines)
    .innerJoin(movements, and(ofShop(movements, key), eq(movements.id, receiptLines.movementId)))
    .innerJoin(outbox, and(ofShop(outbox, key), eq(outbox.id, receiptLines.id)))
    .leftJoin(
      back,
      and(eq(back.instance, key.instance), eq(back.shopId, key.shopId), eq(back.id, receiptLines.movementId)),
    )
    .where(and(ofShop(receiptLines, key), where))
    .orderBy(asc(movements.seq))
  return rows.map(({ line, costed, ...row }) => {
    const of = (state: LineState, refusal?: string | null) => ({
      ...line,
      costed,
      state,
      ...(refusal && { refusal: refusal as Refusal }),
    })
    if (line.reversedAt) return of('reversed')
    if (row.back === 'pending') return of('reversing')
    if (row.sent === 'pending') return of('waiting')
    // The store's webhook can tell that it has them, whatever it answered
    return row.sent === 'done' || row.liveAt ? of('received', row.backRefusal) : of('refused', row.refusal)
  })
}

async function findLine(tx: Tx, key: ShopKey, id: string): Promise<ReceiptLine> {
  const [line] = await readLines(tx, key, eq(receiptLines.id, id))
  if (!line) throw new PurchasingError(404, text.notFound)
  return line
}

/**
 * Takes a line back out of the stock. One that the store refused never reached it, so nothing is sent for that. The change
 * has the id of the purchase, so a second request, by whoever, is the same change.
 */
export async function reverseLine(
  db: Db,
  shop: ShopContext,
  input: { receiptLineId: string; userId: string },
): Promise<PushResult> {
  const { receiptLineId, userId } = input
  const key: ShopKey = { instance: shop.instance, shopId: shop.shopId }
  const change = await withShop(db, key, async (tx, { canAdjust }): Promise<string | null> => {
    const { state, costed, variantId, quantity, movementId } = await findLine(tx, key, receiptLineId)
    if (state === 'reversed') return null
    if (state === 'reversing') return movementId
    if (state === 'waiting') throw conflict(text.receiving.stillWaiting)
    if (state === 'refused') {
      // Whatever took units of it meanwhile gets other ones, as these were never there: see `takeBack` in costing.ts
      await post(tx, key, {
        variantId,
        quantity: -quantity,
        type: 'purchase_reversed',
        source: `outbox:${movementId}`,
        liveAt: null,
        correctsId: movementId,
        userId,
      })
      await markReversed(tx, key, movementId)
      return null
    }
    if (!canAdjust) throw conflict(text.adjust.unavailable)
    const layers = await tx
      .select()
      .from(costLayers)
      .where(and(ofShop(costLayers, key), eq(costLayers.movementId, movementId)))
    if (!costed || layers.length === 0) throw conflict(text.receiving.tryLater)
    if (layers.some((l) => l.remaining !== l.quantity)) throw conflict(text.receiving.sold)
    const row = { id: movementId, movementId, variantId, delta: -quantity, userId }
    await enqueue(tx, key, { ...row, kind: 'reversal', detail: {} })
    return movementId
  })
  return change ? push(db, shop, change) : { status: 'done' }
}

/** Sends a line that the store refused again, under the same id */
export async function retryLine(
  db: Db,
  shop: ShopContext,
  input: { receiptLineId: string; userId: string },
): Promise<PushResult> {
  const { receiptLineId: id, userId } = input
  const key: ShopKey = { instance: shop.instance, shopId: shop.shopId }
  await withShop(db, key, async (tx, { canAdjust }) => {
    const { state, movementId } = await findLine(tx, key, id)
    if (state === 'reversed' || state === 'reversing') throw conflict(text.receiving.settled)
    if (state !== 'refused') return
    if (!canAdjust) throw conflict(text.adjust.unavailable)
    const [row] = await tx
      .select()
      .from(outbox)
      .where(and(ofShop(outbox, key), eq(outbox.id, id)))
    const { variantId, delta, startTracking } = row!
    await enqueue(tx, key, { id, variantId, delta, startTracking, kind: 'receipt', detail: {}, movementId, userId })
  })
  return push(db, shop, id)
}

/** What arrived for an order, the newest first */
export async function receiptsOf(db: Db, key: ShopKey, purchaseOrderId: string): Promise<Receipt[]> {
  const found = await db
    .select()
    .from(receipts)
    .where(and(ofShop(receipts, key), eq(receipts.purchaseOrderId, purchaseOrderId)))
    .orderBy(desc(receipts.receivedAt))
  const ids = found.map((r) => r.id)
  const lines = await readLines(db, key, inArray(receiptLines.receiptId, ids))
  return found.map((r) => ({ ...r, lines: lines.filter((l) => l.receiptId === r.id) }))
}

export type Purchase = { orderId: string; number: string; supplier: string; state: LineState }

/** The purchase order of each of these movements, by movement: purchases */
export async function purchasesOf(db: Db, key: ShopKey, movementIds: string[]): Promise<Map<string, Purchase>> {
  const lines = await readLines(db, key, inArray(receiptLines.movementId, movementIds))
  const found = await db
    .select({
      receiptId: receipts.id,
      orderId: purchaseOrders.id,
      number: purchaseOrders.number,
      supplier: purchaseOrders.supplierName,
    })
    .from(receipts)
    .innerJoin(
      purchaseOrders,
      and(
        eq(purchaseOrders.instance, key.instance),
        eq(purchaseOrders.shopId, key.shopId),
        eq(purchaseOrders.id, receipts.purchaseOrderId),
      ),
    )
    .where(
      and(
        ofShop(receipts, key),
        inArray(
          receipts.id,
          lines.map((l) => l.receiptId),
        ),
      ),
    )
  const byReceipt = new Map(found.map(({ receiptId, ...order }) => [receiptId, order]))
  return new Map(lines.map((l) => [l.movementId, { ...byReceipt.get(l.receiptId)!, state: l.state }]))
}
