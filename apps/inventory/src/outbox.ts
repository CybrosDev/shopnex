// Stock changes that the app asks of the store. A change is stored first and sent afterwards, outside any transaction,
// so a crash or a lost answer loses nothing: it is sent again under the same id, which the store applies only once. The
// ledger hears of it when the store has said yes, in its answer or by its webhook, in the transaction that marks the change
// as done. The store knows only the last 500 ids, so a change without an answer goes before all others. The others wait for
// it, but not for ever: from its 10th attempt on they follow it.
import { randomUUID } from 'node:crypto'
import { and, asc, eq, gt, isNull, lte } from 'drizzle-orm'
import type { ShopContext } from '@shopnex/app'
import type { Adjustment } from './adjustments'
import { type Db, type ShopKey, type Tx, withShop } from './db'
import { applyAdjusted, reviewReadings } from './events'
import { type NewMovement, postEvent, postReading, setLive } from './ledger'
import { log } from './log'
import { markReversed } from './purchasing'
import { movements, outbox } from './schema'
import { text } from './text'

export type Change = typeof outbox.$inferSelect
export type Kind = Change['kind']
/** NOT_FOUND, NOT_TRACKED and INSUFFICIENT_STOCK are the store's. INVALID: it did not accept the request as such */
export type Refusal = 'NOT_FOUND' | 'NOT_TRACKED' | 'INSUFFICIENT_STOCK' | 'INVALID'
export type PushResult = {
  status: 'done' | 'refused' | 'pending'
  refusal?: Refusal
  /** What the store had when it refused with INSUFFICIENT_STOCK. Only known to the call that sent the request */
  available?: number
}
type Result = { inventoryQuantity: number; updatedAt: Date }
type Answer =
  | { status: 'done'; result: Result }
  | { status: 'refused'; refusal: Refusal; available?: number }
  /** No clear answer: the store may or may not have applied it */
  | { status: 'unknown'; error?: unknown; httpStatus?: number }

/** Why the store refused a change, and what to do about it */
export function refusalText(kind: Kind, refusal: Refusal): string {
  if (kind === 'receipt') return text.receiving.refused[refusal]
  return kind === 'reversal' ? text.receiving.reversalRefused[refusal] : text.refused[refusal]
}

const RETRY_SECONDS = [5, 30, 120, 600]
/** From this attempt on, a change without an answer no longer holds back the others */
const PATIENCE = 10
const NO_VARIANT = '00000000-0000-0000-0000-000000000000'

export const ofRow = (key: ShopKey, id: string) =>
  and(eq(outbox.instance, key.instance), eq(outbox.shopId, key.shopId), eq(outbox.id, id))

/** Stores a change to send. The same id twice does nothing, unless the store refused it: then it is queued as given now */
export async function enqueue(
  tx: Tx,
  key: ShopKey,
  row: {
    id: string
    variantId: string
    delta: number
    startTracking?: boolean
    kind: Kind
    detail: Record<string, unknown>
    movementId?: string
    userId: string
  },
): Promise<void> {
  const { id, ...rest } = row
  await tx
    .insert(outbox)
    .values({ ...row, instance: key.instance, shopId: key.shopId })
    .onConflictDoUpdate({
      target: outbox.id,
      set: { ...rest, status: 'pending', refusal: null, attempts: 0, nextAttemptAt: new Date() },
      setWhere: and(ofRow(key, id), eq(outbox.status, 'refused')),
    })
}

/** Records a change that the store applied, from its answer */
async function postChange(
  tx: Tx,
  key: ShopKey,
  row: Change,
  { updatedAt: liveAt }: Result,
  m: Pick<NewMovement, 'type' | 'note' | 'correctsId' | 'inCostMinor' | 'currency'>,
): Promise<void> {
  const { variantId, delta: quantity } = row
  const source = `outbox:${row.id}`
  const userId = row.userId ?? undefined
  if (!(await postEvent(tx, key, { ...m, variantId, quantity, source, userId, liveAt }))) {
    const [movement] = await tx
      .select({ id: movements.id })
      .from(movements)
      .where(and(eq(movements.instance, key.instance), eq(movements.shopId, key.shopId), eq(movements.source, source)))
    await setLive(tx, key, movement!.id, liveAt)
  }
  await reviewReadings(tx, key, variantId, liveAt)
}

/** What each kind of change does to the ledger once the store applied it */
export const onDone: Record<Kind, (tx: Tx, key: ShopKey, row: Change, result: Result) => Promise<void>> = {
  adjustment: (tx, key, row, result) => postChange(tx, key, row, result, row.detail as Adjustment),
  // Recorded when the units arrived. Only its time was missing
  async receipt(tx, key, row, { inventoryQuantity, updatedAt }) {
    // Counting starts with what was there before these units, so that no older order can explain a later difference
    if (row.startTracking)
      await postReading(tx, key, {
        variantId: row.variantId,
        liveQuantity: inventoryQuantity - row.delta,
        readAt: new Date(+updatedAt - 1),
        type: 'opening',
        source: `start:${row.id}`,
      })
    await setLive(tx, key, row.movementId!, updatedAt)
    await reviewReadings(tx, key, row.variantId, updatedAt)
  },
  async reversal(tx, key, row, result) {
    const purchaseId = row.movementId!
    await postChange(tx, key, row, result, { type: 'purchase_reversed', correctsId: purchaseId })
    await markReversed(tx, key, purchaseId)
  },
  async restore(tx, key, row, result) {
    await postChange(tx, key, row, result, {
      type: 'store_edit',
      note: text.notes.restored,
      correctsId: row.movementId!,
    })
    await tx
      .update(movements)
      .set({ resolution: 'restored', resolvedBy: row.userId, resolvedAt: new Date() })
      .where(
        and(
          eq(movements.instance, key.instance),
          eq(movements.shopId, key.shopId),
          eq(movements.id, row.movementId!),
          isNull(movements.resolution),
        ),
      )
  },
}

/** Records that the store applied a change. False when that was done before, or it is not one that waits for the store */
export async function finish(tx: Tx, key: ShopKey, id: string, result: Result): Promise<boolean> {
  const [row] = await tx
    .update(outbox)
    .set({ status: 'done' })
    .where(and(ofRow(key, id), eq(outbox.status, 'pending')))
    .returning()
  if (row) await onDone[row.kind](tx, key, row, result)
  return !!row
}

/** One request to the store's adjust-stock route (modules/api/src/getstore/adjust-stock.ts). Never throws */
async function send(
  shop: ShopContext,
  variantId: string,
  body: { adjustmentId: string; delta: number; startTracking?: boolean },
): Promise<Answer> {
  let httpStatus: number | undefined
  try {
    const response = await shop.admin.fetch(`/variants/${encodeURIComponent(variantId)}/adjust-stock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    httpStatus = response.status
    const answer = (await response.json().catch(() => null)) as {
      inventoryQuantity?: number
      updatedAt?: string
      message?: string
      data?: { code?: string; available?: number }
    } | null
    if (response.ok) {
      const { inventoryQuantity } = answer ?? {}
      const updatedAt = new Date(answer?.updatedAt ?? NaN)
      if (Number.isInteger(inventoryQuantity) && !Number.isNaN(+updatedAt))
        return { status: 'done', result: { inventoryQuantity: inventoryQuantity!, updatedAt } }
    }
    if (httpStatus === 400) return { status: 'refused', refusal: 'INVALID' }
    // Another 404 is of a store without the route, or of a proxy while the store restarts
    if (httpStatus === 404 && String(answer?.message).includes('Variant not found'))
      return { status: 'refused', refusal: 'NOT_FOUND' }
    const code = answer?.data?.code
    if (httpStatus === 409 && code === 'NOT_TRACKED') return { status: 'refused', refusal: code }
    if (httpStatus === 409 && code === 'INSUFFICIENT_STOCK')
      return { status: 'refused', refusal: code, available: answer?.data?.available }
    return { status: 'unknown', httpStatus }
  } catch (error) {
    return { status: 'unknown', error, httpStatus }
  }
}

/** Whether the store has the route, asked with a variant that no store has. Undefined when the answer does not tell */
export async function probeAdjust(shop: ShopContext): Promise<boolean | undefined> {
  const answer = await send(shop, NO_VARIANT, { adjustmentId: randomUUID(), delta: 1 })
  if (answer.status === 'refused' && answer.refusal === 'NOT_FOUND') return true
  return answer.status === 'unknown' && !answer.error && answer.httpStatus === 404 ? false : undefined
}

const last = new Map<string, Promise<unknown>>()
/** Runs the jobs of a shop one after another */
function inTurn<T>(key: ShopKey, job: () => Promise<T>): Promise<T> {
  const id = `${key.instance}|${key.shopId}`
  const run = (last.get(id) ?? Promise.resolve()).then(job)
  const settled: Promise<unknown> = run
    .catch(() => undefined)
    .then(() => {
      if (last.get(id) === settled) last.delete(id)
    })
  last.set(id, settled)
  return run
}

/**
 * Sends a stored change now, and records the answer. One that was answered before is not sent again. Changes sent before
 * without an answer go first, due or not, and can hold this one back while they have none: see the top of this file.
 */
export const push = (db: Db, shop: ShopContext, id: string, now = new Date()): Promise<PushResult> =>
  inTurn(shop, async () => {
    const unanswered = await db
      .select({ id: outbox.id, attempts: outbox.attempts })
      .from(outbox)
      .where(
        and(
          eq(outbox.instance, shop.instance),
          eq(outbox.shopId, shop.shopId),
          eq(outbox.status, 'pending'),
          gt(outbox.attempts, 0),
        ),
      )
      .orderBy(asc(outbox.createdAt))
    for (const earlier of unanswered) {
      const result = await sendRow(db, shop, earlier.id, now)
      if (earlier.id === id) return result
      if (result.status === 'pending' && earlier.attempts + 1 < PATIENCE) return { status: 'pending' }
    }
    return sendRow(db, shop, id, now)
  })

async function sendRow(db: Db, shop: ShopContext, id: string, now: Date): Promise<PushResult> {
  const key: ShopKey = { instance: shop.instance, shopId: shop.shopId }
  const [row] = await db.select().from(outbox).where(ofRow(key, id))
  if (!row) throw new Error('No such stock change')
  if (row.status !== 'pending') return { status: row.status, ...(row.refusal && { refusal: row.refusal as Refusal }) }

  const { variantId, delta, startTracking } = row
  const answer = await send(shop, variantId, { adjustmentId: id, delta, startTracking })
  if (answer.status === 'unknown') {
    log.warn({ ...key, id, err: answer.error, status: answer.httpStatus }, 'Stock change not confirmed, will try again')
    await postpone(db, key, row, now)
    return { status: 'pending' }
  }
  if (answer.status === 'refused') {
    const { refusal, available } = answer
    const refused = await db
      .update(outbox)
      .set({ status: 'refused', refusal })
      .where(and(ofRow(key, id), eq(outbox.status, 'pending')))
      .returning({ id: outbox.id })
    // Its webhook came meanwhile
    if (refused.length === 0) return { status: 'done' }
    return { status: 'refused', refusal, ...(available !== undefined && { available }) }
  }
  const { result } = answer
  try {
    await withShop(db, key, async (tx, { syncState }) => {
      if (!(await finish(tx, key, id, result))) return
      // The read of the products skips a variant with newer news than its own. The webhook, which waits for it, does this too
      if (syncState === 'ready') await applyAdjusted(tx, key, variantId, result.inventoryQuantity, result.updatedAt)
    })
  } catch (error) {
    log.error({ err: error, ...key, id }, 'Stock change could not be recorded, will try again')
    await postpone(db, key, row, now)
    return { status: 'pending' }
  }
  return { status: 'done' }
}

const postpone = (db: Db, key: ShopKey, { id, attempts }: Pick<Change, 'id' | 'attempts'>, now: Date) =>
  db
    .update(outbox)
    .set({
      attempts: attempts + 1,
      nextAttemptAt: new Date(+now + RETRY_SECONDS[Math.min(attempts, RETRY_SECONDS.length - 1)]! * 1000),
    })
    .where(and(ofRow(key, id), eq(outbox.status, 'pending')))

/** Sends the changes that are due, the shops side by side. Returns how many of them are done */
export async function pushDue(
  db: Db,
  shopFor: (key: ShopKey) => Promise<ShopContext>,
  now = new Date(),
): Promise<number> {
  const due = await db
    .select({ instance: outbox.instance, shopId: outbox.shopId, id: outbox.id, attempts: outbox.attempts })
    .from(outbox)
    .where(and(eq(outbox.status, 'pending'), lte(outbox.nextAttemptAt, now)))
    .orderBy(asc(outbox.nextAttemptAt))
  const shops = new Map<string, typeof due>()
  for (const row of due) {
    const id = `${row.instance}|${row.shopId}`
    shops.set(id, [...(shops.get(id) ?? []), row])
  }
  const counts = await Promise.all(
    [...shops.values()].map(async (rows) => {
      let done = 0
      for (const { id, attempts, ...key } of rows) {
        try {
          const shop = await shopFor(key)
          const { status } = await push(db, shop, id, now)
          if (status === 'done') done++
          // The store is probably down: the others stay due, for the next run
          if (status === 'pending' && attempts + 1 < PATIENCE) break
        } catch (error) {
          log.error({ err: error, ...key, id }, 'Stock change failed, it will be tried again')
          await postpone(db, key, { id, attempts }, now)
          break
        }
      }
      return done
    }),
  )
  return counts.reduce((sum, n) => sum + n, 0)
}
