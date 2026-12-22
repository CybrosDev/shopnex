// What the screens and their actions have in common.
import { type SQL, and, eq, inArray, sql } from 'drizzle-orm'
import type { Context } from 'hono'
import type { ShopnexApp } from '@shopnex/app'
import { Card, Text } from '@shopnex/app/ui'
import type { Db, ShopKey } from '../db'
import { InputError } from '../input'
import type { PushResult } from '../outbox'
import { type Item, Layout } from '../pages/layout'
import { orderLines, shops, users, variants } from '../schema'
import { text } from '../text'

export type Deps = { shopnex: ShopnexApp; db: Db; appUrl: string }

const MAX_NOTE = 500
export const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export const keyOf = ({ instance, shopId }: ShopKey): ShopKey => ({ instance, shopId })

/** What a form sent, trimmed. A field that is missing or no text is empty. Postgres cannot store the character 0 */
export async function readForm(c: Context): Promise<(name: string) => string> {
  const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>
  return (name) => {
    const value = body[name]
    return typeof value === 'string' ? value.replaceAll('\0', '').trim() : ''
  }
}

export function readNote(typed: string): string | undefined {
  if (typed.length > MAX_NOTE) throw new InputError(text.input.note)
  return typed || undefined
}

export const notFound = (c: Context) => c.json({ error: text.notFound }, 404)
export const notFoundPage = (c: Context) =>
  c.html(
    <Layout tab="stock" title={text.title}>
      <Card>
        <Text>{text.notFound}</Text>
      </Card>
    </Layout>,
    404,
  )

/** Tells staff what became of a change that was sent to the store */
export function answer(c: Context, { status, refusal, available }: PushResult) {
  if (status !== 'refused') return c.json({ message: text.result[status] })
  const error = available === undefined ? text.refused[refusal ?? 'INVALID'] : text.onlyLeft(available)
  return c.json({ error }, 409)
}

export async function readShop(db: Db, key: ShopKey) {
  const [row] = await db
    .select()
    .from(shops)
    .where(and(eq(shops.instance, key.instance), eq(shops.shopId, key.shopId)))
  return row
}

/** The names of the shop's staff, by user id */
export async function staffNames(db: Db, key: ShopKey): Promise<Map<string, string>> {
  const rows = await db
    .select({ id: users.userId, name: users.name })
    .from(users)
    .where(and(eq(users.instance, key.instance), eq(users.shopId, key.shopId)))
  return new Map(rows.map((r) => [r.id, r.name]))
}

/** For actions that record who did them */
export async function requireName(db: Db, key: ShopKey, userId: string): Promise<void> {
  if (!(await staffNames(db, key)).has(userId)) throw new InputError(text.needName)
}

/** The viewer's time zone, which nav.js puts in the address */
export function zoneOf(c: Context): string | undefined {
  const zone = c.req.query('tz')
  if (!zone) return undefined
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: zone }).resolvedOptions().timeZone
  } catch {
    return undefined
  }
}

/** The columns of an item. One known only from a sale has no titles: its order has them, or else its SKU must do */
export function itemColumns(db: Db) {
  const fromLine = (column: typeof orderLines.title | typeof orderLines.variantTitle) =>
    db
      .select({ value: column })
      .from(orderLines)
      .where(
        and(
          eq(orderLines.instance, variants.instance),
          eq(orderLines.shopId, variants.shopId),
          eq(orderLines.variantId, variants.variantId),
        ),
      )
      .orderBy(orderLines.lineId)
      .limit(1)
  const product: SQL<string | null> =
    sql`coalesce(nullif(${variants.productTitle}, ''), (${fromLine(orderLines.title)}), nullif(${variants.sku}, ''))`
  const variant: SQL<string | null> =
    sql`coalesce(nullif(${variants.variantTitle}, ''), (${fromLine(orderLines.variantTitle)}))`
  return {
    variantId: variants.variantId,
    product,
    variant,
    sku: variants.sku,
    liveQuantity: variants.liveQuantity,
    removedAt: variants.removedAt,
  }
}

/** Gives the item of each of these variants */
export async function findItems(db: Db, key: ShopKey, variantIds: string[]): Promise<(variantId: string) => Item> {
  const rows = await db
    .select(itemColumns(db))
    .from(variants)
    .where(
      and(
        eq(variants.instance, key.instance),
        eq(variants.shopId, key.shopId),
        inArray(variants.variantId, [...new Set(variantIds)]),
      ),
    )
  const items = new Map<string, Item>(rows.map((row) => [row.variantId, row]))
  return (variantId) => items.get(variantId) ?? { variantId, product: null, variant: null, sku: null }
}
