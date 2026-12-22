// The overview, and the actions that settle what it shows.
import { setTimeout as sleep } from 'node:timers/promises'
import { and, desc, eq, gt, isNotNull, isNull, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { Hono } from 'hono'
import type { ShopContext } from '@shopnex/app'
import { checkReason, resolveOverwrite } from '../adjustments'
import { currencyOf } from '../costing'
import { type Db, type ShopKey, withShop } from '../db'
import { acceptDrift, differenceNow, openDrifts } from '../drift'
import { InputError } from '../input'
import { log } from '../log'
import { carryOver, removedStock, writeOff } from '../opening-costs'
import { type Change, type Refusal, refusalText } from '../outbox'
import { type OverviewData, OverviewPage, SHOWN, SetupPage } from '../pages/overview'
import { last30Days } from '../profit'
import { purchasesOf } from '../receiving'
import { stockValue, summary } from '../reports'
import { drifts, movements, outbox, variants } from '../schema'
import { setUp } from '../sync'
import { text } from '../text'
import {
  type Deps,
  UUID,
  answer,
  changeName,
  findItems,
  keyOf,
  notFound,
  queryOf,
  readForm,
  readNote,
  readShop,
  requireName,
  searchItems,
  staffNames,
  zoneOf,
} from './shared'

// How long the overview waits for the setup before it says that the products are being read
const SETUP_WAIT_MS = 1000
const REFUSED_DAYS = 7
/** The most items that a search shows */
const FOUND = 10

export function overviewRoutes({ shopnex, db, appUrl }: Deps) {
  const app = new Hono()

  /** Whether the setup failed. One that is still going on has not */
  const setUpFailed = (shop: ShopContext): Promise<boolean> =>
    Promise.race([
      setUp(db, shop, appUrl).then(
        () => false,
        (error: unknown) => {
          log.error({ err: error, instance: shop.instance, shopId: shop.shopId }, 'Setup failed')
          return true
        },
      ),
      sleep(SETUP_WAIT_MS, false),
    ])

  app.get('/', async (c) => {
    const session = await shopnex.authenticate(c)
    const key = keyOf(session)
    const failed = await setUpFailed(session)
    const shop = await readShop(db, key)
    if (shop?.syncState !== 'ready') return c.html(<SetupPage failed={failed} />)
    const names = await staffNames(db, key)
    const data = await readOverview(db, key, names)
    const named = names.has(session.userId)
    // The search for the item that gets the cost of a removed one
    const [id, q] = [c.req.query('carry') ?? '', queryOf(c)]
    const found = id && q ? await searchItems(db, key, q, FOUND + 1) : []
    const carry = { id, q, found: found.slice(0, FOUND), more: found.length > FOUND }
    const zone = zoneOf(c)
    const tz = zone ?? 'UTC'
    const figures = shop.currency
      ? {
          currency: shop.currency,
          stock: await stockValue(db, key),
          last30: await summary(db, key, { ...last30Days(tz), tz, currency: shop.currency }),
        }
      : undefined
    return c.html(
      <OverviewPage
        data={data}
        figures={figures}
        carry={carry}
        currency={shop.currency}
        named={named}
        canAdjust={shop.canAdjust}
        zone={zone}
      />,
    )
  })

  app.post('/api/drifts/:variantId/accept', async (c) => {
    const { userId, ...session } = await shopnex.authenticate(c)
    const key = keyOf(session)
    const variantId = c.req.param('variantId')
    const ours = and(eq(drifts.instance, key.instance), eq(drifts.shopId, key.shopId), eq(drifts.variantId, variantId))
    if (variantId.includes('\0') || (await db.$count(drifts, ours)) === 0) return notFound(c)
    await requireName(db, key, userId)
    const form = await readForm(c)
    const shown = Number(form('difference') || NaN)
    const reason = form('reason')
    const note = readNote(form('note'))
    // The number that it is now, when that is not the one that was shown
    const changed = await withShop(db, key, async (tx) => {
      const [drift] = await tx.select().from(drifts).where(ours)
      const difference = drift ? await differenceNow(tx, key, drift) : 0
      if (difference !== shown || difference === 0) return difference
      checkReason(reason, difference)
      await acceptDrift(tx, key, variantId, { reason, note, userId })
      return null
    })
    if (changed !== null) return c.json({ error: text.review.changed(changed) }, 409)
    return c.json({ message: text.review.accepted })
  })

  /** Whether the shop has this movement */
  async function isMovement(key: ShopKey, id: string): Promise<boolean> {
    if (!UUID.test(id)) return false
    const ours = and(eq(movements.instance, key.instance), eq(movements.shopId, key.shopId), eq(movements.id, id))
    return (await db.$count(movements, ours)) > 0
  }

  app.post('/api/movements/:id/restore', async (c) => {
    const session = await shopnex.authenticate(c)
    const id = c.req.param('id')
    if (!(await isMovement(keyOf(session), id))) return notFound(c)
    await requireName(db, keyOf(session), session.userId)
    return answer(c, (await resolveOverwrite(db, session, id, 'restore', session.userId)) ?? { status: 'done' })
  })

  app.post('/api/movements/:id/keep', async (c) => {
    const session = await shopnex.authenticate(c)
    const key = keyOf(session)
    const id = c.req.param('id')
    if (!(await isMovement(key, id))) return notFound(c)
    await requireName(db, key, session.userId)
    await resolveOverwrite(db, session, id, 'keep', session.userId)
    return c.json({ message: text.review.kept })
  })

  app.post('/api/movements/:id/carry/:variantId', async (c) => {
    const { userId, ...session } = await shopnex.authenticate(c)
    const key = keyOf(session)
    const { id, variantId } = c.req.param()
    const target = and(
      eq(variants.instance, key.instance),
      eq(variants.shopId, key.shopId),
      eq(variants.variantId, variantId),
      isNull(variants.removedAt),
    )
    if (variantId.includes('\0') || !(await isMovement(key, id)) || (await db.$count(variants, target)) === 0)
      return notFound(c)
    await requireName(db, key, userId)
    const { units } = await withShop(db, key, (tx) => carryOver(tx, key, id, variantId, userId))
    if (units === 0) return c.json({ error: text.review.noTarget }, 409)
    return c.json({ message: text.review.carried(units) })
  })

  app.post('/api/movements/:id/write-off', async (c) => {
    const { userId, ...session } = await shopnex.authenticate(c)
    const key = keyOf(session)
    const id = c.req.param('id')
    if (!(await isMovement(key, id))) return notFound(c)
    await requireName(db, key, userId)
    if (!(await withShop(db, key, (tx) => writeOff(tx, key, id, userId)))) throw new InputError(text.review.settled)
    return c.json({ message: text.review.writtenOff })
  })

  return app
}

async function readOverview(db: Db, key: ShopKey, names: Map<string, string>): Promise<OverviewData> {
  const late = alias(movements, 'late')
  const corrections = db
    .select({ total: sql`coalesce(sum(${late.quantity}), 0)` })
    .from(late)
    .where(
      and(
        eq(late.instance, key.instance),
        eq(late.shopId, key.shopId),
        eq(late.correctsId, movements.id),
        eq(late.type, 'correction'),
      ),
    )
  const reviews = await db
    .select({
      id: movements.id,
      variantId: movements.variantId,
      review: movements.review,
      // With what we heard of later, as `resolveOverwrite` counts it
      change: sql`${movements.quantity} + (${corrections})`.mapWith(Number),
      liveAt: movements.liveAt,
      recordedAt: movements.recordedAt,
    })
    .from(movements)
    .where(
      and(
        eq(movements.instance, key.instance),
        eq(movements.shopId, key.shopId),
        isNotNull(movements.review),
        isNull(movements.resolution),
      ),
    )
    .orderBy(desc(movements.seq))
  const changes = await db
    .select()
    .from(outbox)
    .where(
      and(
        eq(outbox.instance, key.instance),
        eq(outbox.shopId, key.shopId),
        or(
          eq(outbox.status, 'pending'),
          and(
            eq(outbox.status, 'refused'),
            // The units of a receipt are on the books until staff act on it
            or(eq(outbox.kind, 'receipt'), gt(outbox.createdAt, sql`now() - ${REFUSED_DAYS} * interval '1 day'`)),
          ),
        ),
      ),
    )
    .orderBy(desc(outbox.createdAt))
  // One more than is shown, so that the page can say that there are more
  const open = await Promise.all(
    (await openDrifts(db, key))
      .slice(0, SHOWN + 1)
      .map(async (d) => ({ ...d, difference: await differenceNow(db, key, d) })),
  )
  const item = await findItems(
    db,
    key,
    [...open, ...reviews, ...changes].map((r) => r.variantId),
  )

  const purchases = await purchasesOf(
    db,
    key,
    changes.filter((c) => c.kind === 'receipt' || c.kind === 'reversal').flatMap((c) => c.movementId ?? []),
  )

  const removed = reviews.filter((r) => r.review === 'variant_removed').slice(0, SHOWN + 1)
  const stock = await removedStock(
    db,
    key,
    removed.map((r) => r.id),
    await currencyOf(db, key),
  )

  const toReview = reviews.map((r) => ({ ...r, item: item(r.variantId), at: r.liveAt ?? r.recordedAt }))
  const openIds = new Set(reviews.map((r) => r.id))
  const waiting = changes.filter((c) => c.status === 'pending')
  const restoring = new Set(waiting.map((c) => c.movementId))
  const change = (c: Change) => ({
    id: c.id,
    item: item(c.variantId),
    delta: c.delta,
    reason: changeName(c),
    order: purchases.get(c.movementId ?? ''),
    by: names.get(c.userId ?? ''),
    at: c.createdAt,
  })
  const refused = changes.filter((c) => c.status === 'refused')
  const refusedChange = (c: Change) => ({ ...change(c), why: refusalText(c.kind, c.refusal as Refusal) })
  return {
    // An event applied since the check may have explained it
    drifts: open
      .filter((d) => d.difference !== 0)
      .map((d) => ({ ...d, item: item(d.variantId), since: d.firstSeenAt })),
    overwrites: toReview
      .filter((r) => r.review === 'possible_overwrite')
      .map((r) => ({ ...r, restoring: restoring.has(r.id) })),
    removed: toReview.flatMap((r) => {
      const left = stock.get(r.id)
      return left ? [{ ...r, ...left }] : []
    }),
    waiting: waiting.map(change),
    refused: refused
      // A refused restore no longer matters once its edit was settled
      .filter((c) => c.kind !== 'receipt' && (c.kind !== 'restore' || openIds.has(c.movementId!)))
      .map(refusedChange),
    refusedReceipts: refused
      .filter((c) => c.kind === 'receipt' && purchases.get(c.movementId!)?.state === 'refused')
      .map(refusedChange),
  }
}
