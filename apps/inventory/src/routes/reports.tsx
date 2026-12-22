// The reports, on screen and as CSV. The figures are made in reports.ts.
import { type Context, Hono } from 'hono'
import type { Cell } from '../csv'
import type { Db, ShopKey } from '../db'
import { InputError } from '../input'
import { type Query, type Report, ReportsPage, VIEWS, type View, channelOf } from '../pages/reports'
import { explain, notInStore } from '../pages/variant'
import { dayRange, last30Days } from '../profit'
import {
  type Figures,
  type Filter,
  type Page,
  allMovements,
  byChannel,
  byOrder,
  byProduct,
  countMovements,
  currenciesOf,
  hasCost,
  readOrders,
  stockValue,
  summary,
} from '../reports'
import { text } from '../text'
import { ALL, type Deps, csvAmount, csvDates, keyOf, notFound, pageOf, readShop, sendCsv, zoneOf } from './shared'
import { explained } from './stock'

const t = text.reports

/** A day of the calendar, as a date input sends it. Years that are only half typed are refused */
const isDate = (typed: string): boolean => {
  const at = /^[12]\d{3}-\d\d-\d\d$/.test(typed) ? new Date(typed) : new Date(NaN)
  return !Number.isNaN(+at) && at.toISOString().startsWith(typed)
}

/** What the address asks for. `filter` is undefined when the dates are no good */
async function readQuery(c: Context, db: Db, key: ShopKey) {
  const [shop, used] = await Promise.all([readShop(db, key), currenciesOf(db, key)])
  const currencies = [...new Set([shop?.currency ?? [], used].flat())]
  const chosen = c.req.query('currency') ?? ''
  const currency = currencies.includes(chosen) ? chosen : (currencies[0] ?? null)
  const payment = (['paid', 'unpaid'] as const).find((p) => p === c.req.query('payment'))
  const tz = zoneOf(c) ?? 'UTC'
  const to = c.req.query('to') || last30Days(tz).to
  const from = c.req.query('from') || (isDate(to) ? last30Days(tz, to).from : '')
  const query: Query = { from, to, payment, currency }
  const { start, end } = isDate(from) && isDate(to) ? dayRange(from, to, tz) : { start: 1, end: 0 }
  // No order has the currency '', so a shop without any gets empty reports
  const filter: Filter | undefined = start < end ? { from, to, tz, payment, currency: currency ?? '' } : undefined
  return { query, currencies, filter }
}

/** With all rows of the view, except that only `page` of the movements is read. Stock value needs no filter */
async function readReport(db: Db, key: ShopKey, view: View, filter: Filter | undefined, page: Page) {
  if (view === 'value') {
    const stock = await stockValue(db, key)
    return { view, stock, rows: stock.rows } satisfies Report
  }
  if (!filter) return undefined
  if (view === 'movements') {
    const rows = await explained(db, key, await allMovements(db, key, filter, page))
    return { view, rows } satisfies Report
  }
  const found = await readOrders(db, key, filter)
  const totals = await summary(db, key, filter, found)
  if (view === 'orders') return { view, summary: totals, rows: await byOrder(db, key, filter, found) } satisfies Report
  if (view === 'products')
    return { view, summary: totals, rows: await byProduct(db, key, filter, found) } satisfies Report
  return { view, summary: totals, rows: await byChannel(db, key, filter, found) } satisfies Report
}

/** The header and the rows of a report */
function cellsOf(report: Report, currency: string | null, tz: string): Cell[][] {
  const amount = (minor: number) => csvAmount(minor, currency)
  const date = csvDates(tz)
  const costColumns = [t.cost, t.grossProfit, t.marginPercent, t.unknownUnits, t.currency]
  const costs = (f: Omit<Figures, 'refundsMinor'>): Cell[] => [
    ...(hasCost(f) ? [amount(f.costMinor), amount(f.grossProfitMinor), f.marginPercent] : [null, null, null]),
    f.unknownUnits,
    currency,
  ]
  switch (report.view) {
    case 'orders':
      return [
        [t.order, t.date, t.channel, t.revenue, t.refunds, ...costColumns],
        ...report.rows.map((r) => [
          r.number,
          date(r.placedAt),
          channelOf(r),
          amount(r.revenueMinor),
          amount(r.refundsMinor),
          ...costs(r),
        ]),
      ]
    case 'products':
      return [
        [text.stock.product, t.units, t.revenueBefore, ...costColumns],
        ...report.rows.map((r) => [r.title, r.units, amount(r.revenueMinor), ...costs(r)]),
      ]
    case 'channels':
      return [
        [t.channel, t.revenue, t.refunds, ...costColumns],
        ...report.rows.map((r) => [channelOf(r), amount(r.revenueMinor), amount(r.refundsMinor), ...costs(r)]),
      ]
    case 'value':
      return [
        [text.stock.product, text.stock.sku, t.units, t.views.value, t.unknownUnits, t.currency],
        ...report.rows.map((r) => [
          r.title,
          r.sku,
          r.quantity,
          r.unknownUnits < r.quantity ? amount(r.valueMinor) : null,
          r.unknownUnits,
          currency,
        ]),
      ]
    case 'movements':
      return [
        [
          t.date,
          text.stock.product,
          text.stock.sku,
          text.variant.type,
          text.variant.quantity,
          t.inStore,
          text.variant.source,
        ],
        ...report.rows.map((r) => [
          date(r.recordedAt),
          r.title,
          r.sku,
          text.types[r.type],
          r.quantity,
          notInStore(r) ?? t.yes,
          explain(r) ?? null,
        ]),
      ]
  }
}

export function reportRoutes({ shopnex, db }: Deps) {
  const app = new Hono()

  app.get('/reports', async (c) => {
    const key = keyOf(await shopnex.authenticate(c))
    const view = VIEWS.find((v) => v === c.req.query('view')) ?? 'orders'
    const { query, currencies, filter } = await readQuery(c, db, key)
    const base = { view, query, currencies, zone: zoneOf(c) }
    const counted = view === 'movements' && filter ? await countMovements(db, key, filter) : 0
    const report = await readReport(db, key, view, filter, pageOf(c, counted))
    if (!report) return c.html(<ReportsPage {...base} />, 400)
    const { page, pages, limit, offset } = pageOf(c, view === 'movements' ? counted : report.rows.length)
    // One page of them, with the figures of all
    const shown = view === 'movements' ? report.rows : report.rows.slice(offset, offset + limit)
    return c.html(<ReportsPage {...base} report={{ ...report, rows: shown } as Report} page={page} pages={pages} />)
  })

  app.get('/export/:file{[^/]+\\.csv}', async (c) => {
    const key = keyOf(await shopnex.authenticate(c))
    const view = VIEWS.find((v) => `${v}.csv` === c.req.param('file'))
    if (!view) return notFound(c)
    const { query, filter } = await readQuery(c, db, key)
    const report = await readReport(db, key, view, filter, ALL)
    if (!report) throw new InputError(t.badDates)
    const currency = report.view === 'value' ? report.stock.currency : query.currency
    const name = view === 'value' ? 'stock-value' : `${view}-${query.from}-${query.to}`
    return sendCsv(c, name, cellsOf(report, currency, zoneOf(c) ?? 'UTC'))
  })

  return app
}
