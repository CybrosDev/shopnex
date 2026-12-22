// What staff do to the stock from the app: changes with a reason, and settling an edit that undid other changes.
import { and, eq, sql } from 'drizzle-orm'
import type { ShopContext } from '@shopnex/app'
import { latestUnitCost } from './costing'
import { type Db, type ShopKey, withShop } from './db'
import { InputError } from './input'
import type { AdjustReason, NewMovement } from './ledger'
import { type PushResult, enqueue, ofRow, push } from './outbox'
import { movements, outbox } from './schema'
import { text } from './text'

/** What the outbox keeps of an adjustment, for its movement */
export type Adjustment = Pick<NewMovement, 'type' | 'note' | 'inCostMinor' | 'currency'>

/** Which way each reason may change the stock. 0: both */
const DIRECTION: Record<AdjustReason, -1 | 0 | 1> = {
  damaged: -1,
  lost: -1,
  internal_use: -1,
  found: 1,
  customer_return: 1,
  recount: 0,
}

/** The reasons that can explain a change of this size, for a form. 0: any */
export const reasonsFor = (delta: number): { value: AdjustReason; label: string }[] =>
  (Object.keys(DIRECTION) as AdjustReason[])
    .filter((reason) => DIRECTION[reason] * delta >= 0)
    .map((value) => ({ value, label: text.types[value] }))

/** Throws an InputError when the reason is not one, or cannot be why the stock changed that way */
export function checkReason(reason: string, delta: number): asserts reason is AdjustReason {
  if (!Object.hasOwn(DIRECTION, reason)) throw new InputError(text.adjust.unknownReason)
  if (DIRECTION[reason as AdjustReason] * delta < 0)
    throw new InputError(delta > 0 ? text.adjust.onlyReduces : text.adjust.onlyAdds)
}

/** Changes the store's stock. Throws an InputError, with nothing stored, for what makes no sense. A repeated `requestId` changes it once */
export async function adjust(
  db: Db,
  shop: ShopContext,
  input: {
    requestId: string
    variantId: string
    quantity: number
    reason: AdjustReason
    note?: string
    /** Of units that come in, null when unknown. Left out: the latest known */
    unitCost?: { minor: number | null; currency: string }
    userId: string
  },
): Promise<PushResult> {
  const { requestId: id, variantId, quantity: delta, reason, note, unitCost, userId } = input
  if (!Number.isInteger(delta) || delta === 0) throw new InputError(text.input.quantity)
  checkReason(reason, delta)
  const key: ShopKey = { instance: shop.instance, shopId: shop.shopId }
  await withShop(db, key, async (tx, { canAdjust, currency }) => {
    if (!canAdjust) throw new InputError(text.adjust.unavailable)
    const detail: Adjustment = { type: reason, note }
    if (delta > 0) {
      const minor = unitCost ? unitCost.minor : await latestUnitCost(tx, key, variantId)
      detail.inCostMinor = minor === null ? null : minor * delta
      if (!Number.isSafeInteger(detail.inCostMinor ?? 0)) throw new InputError(text.input.price)
      // The shop's can change while the store does not answer
      detail.currency = unitCost?.currency ?? currency ?? undefined
    }
    await enqueue(tx, key, { id, variantId, delta, kind: 'adjustment', detail, userId })
    // A form sent again with other values: the first ones stand, so it must not look as if these were applied
    const [row] = await tx.select().from(outbox).where(ofRow(key, id))
    const sent = row?.detail as Adjustment | undefined
    const same =
      row?.kind === 'adjustment' &&
      row.variantId === variantId &&
      row.delta === delta &&
      sent?.type === reason &&
      (!unitCost || delta < 0 || sent.inCostMinor === detail.inCostMinor)
    if (!same) throw new InputError(text.adjust.alreadySent)
  })
  return push(db, shop, id)
}

/**
 * Settles an edit that may have undone other changes: `restore` gives the store what the edit took, `keep` leaves it.
 * Null when nothing had to be sent. Throws an InputError when there is nothing to settle, or it was settled the other way.
 */
export async function resolveOverwrite(
  db: Db,
  shop: ShopContext,
  movementId: string,
  action: 'restore' | 'keep',
  userId: string,
): Promise<PushResult | null> {
  const key: ShopKey = { instance: shop.instance, shopId: shop.shopId }
  const ours = and(eq(movements.instance, key.instance), eq(movements.shopId, key.shopId))
  const settled = await withShop(db, key, async (tx, { canAdjust }): Promise<PushResult | null | undefined> => {
    const [edit] = await tx
      .select()
      .from(movements)
      .where(and(ours, eq(movements.id, movementId), eq(movements.review, 'possible_overwrite')))
    if (!edit) throw new InputError(text.review.settled)
    if (edit.resolution === 'restored' && action === 'restore') return { status: 'done' }
    if (edit.resolution === 'kept' && action === 'keep') return null
    if (edit.resolution) throw new InputError(text.review.settled)

    if (action === 'keep') {
      const sending = and(ofRow(key, movementId), eq(outbox.status, 'pending'))
      if ((await tx.$count(outbox, sending)) > 0) throw new InputError(text.review.restoring)
      await tx
        .update(movements)
        .set({ resolution: 'kept', resolvedBy: userId, resolvedAt: new Date() })
        .where(and(ours, eq(movements.id, movementId)))
      return null
    }
    if (!canAdjust) throw new InputError(text.adjust.unavailable)
    // An overwritten change that we heard of after the edit is in its corrections, not in its own quantity
    const [late] = await tx
      .select({ quantity: sql`coalesce(sum(${movements.quantity}), 0)`.mapWith(Number) })
      .from(movements)
      .where(and(ours, eq(movements.correctsId, movementId), eq(movements.type, 'correction')))
    const delta = -(edit.quantity + late!.quantity)
    if (delta === 0) throw new InputError(text.review.settled)
    // The movement's id, so that a second click is the same change
    const { variantId } = edit
    await enqueue(tx, key, { id: movementId, variantId, delta, kind: 'restore', detail: {}, movementId, userId })
    return undefined
  })
  return settled === undefined ? push(db, shop, movementId) : settled
}
