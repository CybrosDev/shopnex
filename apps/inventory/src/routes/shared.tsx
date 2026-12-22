// What the screens and their actions have in common.
import { type SQL, and, asc, eq, ilike, inArray, isNull, or, sql } from 'drizzle-orm'
import type { Context } from 'hono'
import type { ShopnexApp } from '@shopnex/app'
import { Card, Text } from '@shopnex/app/ui'
import { moneyAmount } from '@shopnex/storefront-sdk/money'
import { type Cell, toCsv } from '../csv'
import type { Db, ShopKey, Tx } from '../db'
import { InputError, parsePrice } from '../input'
import { type Change, type Kind, type PushResult, refusalText } from '../outbox'
import { type Item, Layout, type Tab } from '../pages/layout'
import { orderLines, shops, users, variants } from '../schema'
import { text } from '../text'

export type Deps = { shopnex: ShopnexApp; db: Db; appUrl: string }

const MAX_NOTE = 500
const PAGE = 50
export const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export const keyOf = ({ instance, shopId }: ShopKey): ShopKey => ({ instance, shopId })

/** What a form sent, trimmed. A ticked checkbox is "on", a field that is missing or no text is empty. Postgres cannot store the character 0 */
export async function readForm(c: Context): Promise<(name: string) => string> {
  const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>
  return (name) => {
    const value = body[name]
    if (value === true) return 'on'
    return typeof value === 'string' ? value.replaceAll('\0', '').trim() : ''
  }
}

export function readNote(typed: string): string | undefined {
  if (typed.length > MAX_NOTE) throw new InputError(text.input.note)
  return typed || undefined
}

/** What a form with a `CurrencyField` says that a unit cost, null when left empty. `of`: what it is the cost of, for errors */
export function readCost(
  form: (name: string) => string,
  currency: string | null,
  name = 'unitCost',
  of?: string,
): number | null {
  if (!currency) throw new InputError(text.purchasing.noCurrency)
  if (form('currency') !== currency) throw new InputError(text.costs.otherCurrency)
  const cost = parsePrice(form(name), currency)
  if ('error' in cost) throw new InputError(of ? `${of}: ${cost.error}` : cost.error)
  return cost.value
}

export const notFound = (c: Context) => c.json({ error: text.notFound }, 404)
export const notFoundPage = (c: Context, tab: Tab = 'stock') =>
  c.html(
    <Layout tab={tab} title={text.title}>
      <Card>
        <Text>{text.notFound}</Text>
      </Card>
    </Layout>,
    404,
  )

/** What a stock change is called, as in the history */
export function changeName({ kind, detail }: Pick<Change, 'kind' | 'detail'>): string {
  if (kind === 'receipt') return text.types.purchase
  if (kind === 'reversal') return text.types.purchase_reversed
  if (kind === 'restore') return text.overview.restoreChange
  return text.types[(detail as { type: keyof typeof text.types }).type]
}

/** Tells staff what became of a change that was sent to the store. `cost`: what was understood of the one they typed */
export function answer(
  c: Context,
  { status, refusal, available }: PushResult,
  kind: Kind = 'adjustment',
  cost?: string,
) {
  if (status !== 'refused')
    return c.json({ message: [text.result[status], cost && text.adjust.costSaved(cost)].filter(Boolean).join(' ') })
  const smaller = kind !== 'reversal' && available !== undefined
  const error = smaller ? text.onlyLeft(available) : refusalText(kind, refusal ?? 'INVALID')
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

/** All rows of a list that is read by the page */
export const ALL = { limit: Number.MAX_SAFE_INTEGER, offset: 0 }

/** `name`: of the file, without .csv */
export const sendCsv = (c: Context, name: string, rows: Cell[][]) =>
  c.body(toCsv(rows), 200, {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': `attachment; filename="${name}.csv"`,
  })
/** A number for spreadsheets, in major units. Empty without a currency */
export const csvAmount = (amountMinor: number, currencyCode: string | null): Cell =>
  currencyCode && { amount: moneyAmount({ amountMinor, currencyCode }) }
/** Writes dates as YYYY-MM-DD HH:mm. Make it once per file: that is the slow part */
export function csvDates(tz: string): (at: Date) => string {
  const format = new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeStyle: 'short', timeZone: tz })
  return (at) => format.format(at)
}

/** The columns of an item. One known only from a sale has no titles: its order has them, or else its SKU must do */
export function itemColumns(db: Db | Tx) {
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

/** What staff search for, from the address */
export const queryOf = (c: Context): string => (c.req.query('q') ?? '').replaceAll('\0', '').trim().slice(0, 200)

/** The items with this in a title or the SKU */
export function matches({ product, variant }: ReturnType<typeof itemColumns>, q: string): SQL | undefined {
  const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`
  return or(ilike(product, like), ilike(variant, like), ilike(variants.sku, like))
}

/** The items in the store that match, `limit` at most */
export async function searchItems(db: Db, key: ShopKey, q: string, limit: number): Promise<Item[]> {
  const columns = itemColumns(db)
  return db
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
    .limit(limit)
}

/** A whole number from an address, or undefined */
export const whole = (typed = '') => (/^\d{1,15}$/.test(typed) ? Number(typed) : undefined)

/** The page of a list that the address asks for, under `name`, or the nearest there is */
export function pageOf(c: Context, count: number, name = 'page') {
  const pages = Math.max(1, Math.ceil(count / PAGE))
  const page = Math.min(Math.max(whole(c.req.query(name)) ?? 1, 1), pages)
  return { page, pages, limit: PAGE, offset: (page - 1) * PAGE }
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
