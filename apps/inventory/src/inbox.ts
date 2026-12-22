// Webhooks are stored first and applied afterwards, so that one that fails, or that comes before its shop is ready, is
// not lost. The store may send one again: its `webhook-id` stays the same.
import { and, eq, isNull, lt, lte, or, sql } from 'drizzle-orm'
import { type Db, type ShopKey, withShop } from './db'
import { type StoreEvent, applyEvent, stripEvent } from './events'
import { log } from './log'
import { inbox, shops } from './schema'
import { TOPICS } from './sync'

const ofEvent = (key: ShopKey, webhookId: string) =>
  and(eq(inbox.instance, key.instance), eq(inbox.shopId, key.shopId), eq(inbox.webhookId, webhookId))

/** Stores an event without its customer data. Ignores a repeat, and types that we do not use */
export async function receive(db: Db, key: ShopKey, event: StoreEvent): Promise<void> {
  if (!TOPICS.some((topic) => topic === event.type)) return
  await db
    .insert(inbox)
    .values({
      ...key,
      webhookId: event.id,
      type: event.type,
      payload: stripEvent(event.type, event.data),
      eventAt: event.at,
    })
    .onConflictDoNothing()
}

/** Applies the events that are due, of shops that are ready. Returns how many went through */
export async function processInbox(db: Db, limit = 100): Promise<number> {
  const due = await db
    .select({ instance: inbox.instance, shopId: inbox.shopId, webhookId: inbox.webhookId, type: inbox.type })
    .from(inbox)
    .innerJoin(shops, and(eq(shops.instance, inbox.instance), eq(shops.shopId, inbox.shopId)))
    .where(
      and(
        isNull(inbox.processedAt),
        eq(shops.syncState, 'ready'),
        or(eq(inbox.attempts, 0), lte(inbox.nextAttemptAt, sql`now()`)),
      ),
    )
    // Retries come last, so that they cannot use up the limit
    .orderBy(sql`${inbox.attempts} > 0`, inbox.receivedAt)
    .limit(limit)
  let applied = 0
  for (const { webhookId, type, ...key } of due) {
    try {
      if (await applyStored(db, key, webhookId)) applied++
    } catch (error) {
      log.error({ err: error, ...key, webhookId, type }, 'Event failed, it will be tried again')
      await db
        .update(inbox)
        .set({
          attempts: sql`${inbox.attempts} + 1`,
          error: reasonOf(error),
          // 5 seconds, then twice as long each time, up to an hour
          nextAttemptAt: sql`now() + least(3600, 5 * power(2, least(${inbox.attempts}, 10))) * interval '1 second'`,
        })
        .where(and(ofEvent(key, webhookId), isNull(inbox.processedAt)))
    }
  }
  return applied
}

/** Marks the event in the transaction that applies it: a crash neither loses it nor applies it twice */
const applyStored = (db: Db, key: ShopKey, webhookId: string): Promise<boolean> =>
  withShop(db, key, async (tx, shop) => {
    if (shop.syncState !== 'ready') return false
    const [row] = await tx
      .update(inbox)
      .set({ processedAt: sql`now()`, error: null })
      .where(and(ofEvent(key, webhookId), isNull(inbox.processedAt)))
      .returning()
    if (!row) return false
    await applyEvent(tx, key, { id: webhookId, type: row.type, at: row.eventAt, data: row.payload })
    return true
  })

/** The kind of error only: its message can quote the event or the order */
export function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) return 'Error'
  const { code } = (error.cause ?? error) as { code?: unknown }
  return typeof code === 'string' ? `${error.name} ${code}` : error.name
}

/** Deletes events 30 days after they were applied. The store has long stopped sending them again */
export async function pruneInbox(db: Db): Promise<void> {
  await db.delete(inbox).where(lt(inbox.processedAt, sql`now() - interval '30 days'`))
}

/** Never runs `job` twice at once: a call during a run makes it run once more afterwards. An error is only logged */
export function oneAtATime(job: () => Promise<unknown>): () => Promise<void> {
  let current: Promise<void> | undefined
  let again = false
  const run = async () => {
    do {
      again = false
      await job().catch((error: unknown) => log.error({ err: error }, 'Background job failed'))
    } while (again)
    current = undefined
  }
  return () => {
    again = true
    return (current ??= run())
  }
}
