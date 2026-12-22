import { Banner, Button, Card, Inline, Select, Stat, Text } from '@shopnex/app/ui'
import {
  type ChannelFigures,
  type Figures,
  type MovementRow,
  type OrderFigures,
  type ProductFigures,
  type StockValue,
  type Summary,
  hasCost,
} from '../reports'
import { text } from '../text'
import { type Explained, details, notInStore } from './variant'
import { Figure, ItemLink, Layout, Pager, Table, formatDate, number, price, signed } from './layout'

const t = text.reports

export const VIEWS = ['orders', 'products', 'channels', 'value', 'movements'] as const
export type View = (typeof VIEWS)[number]

/** What the reader chose. The dates are as they were typed when they are no good */
export type Query = { from: string; to: string; payment?: 'paid' | 'unpaid'; currency: string | null }

export type Report =
  | { view: 'orders'; summary: Summary; rows: OrderFigures[] }
  | { view: 'products'; summary: Summary; rows: ProductFigures[] }
  | { view: 'channels'; summary: Summary; rows: ChannelFigures[] }
  | { view: 'value'; stock: StockValue; rows: StockValue['rows'] }
  | { view: 'movements'; rows: (MovementRow & Explained)[] }

export const channelOf = ({ channelId, channelName }: { channelId: string | null; channelName: string | null }) =>
  channelName ?? (channelId === null ? t.admin : t.unknownChannel)

const address = (path: string, { from, to, payment, currency }: Query, more: Record<string, string> = {}) =>
  `${path}?${new URLSearchParams({ from, to, ...(payment && { payment }), ...(currency && { currency }), ...more })}`

export const hasPutBack = (s: Summary): boolean => s.putBackMinor !== 0 || s.putBackUnknownUnits > 0

/** Gross profit, stock losses, what was put back and what is left of the profit. Without orders there is no profit to show, only losses */
export function ProfitStats({
  summary: s,
  currency,
  losses = true,
}: {
  summary: Summary
  currency: string
  losses?: boolean
}) {
  const known = hasCost(s)
  const lossesKnown = s.lossesMinor !== 0 || s.lossUnknownUnits === 0
  return (
    <>
      {s.orders > 0 && (
        <Stat
          label={t.grossProfit}
          value={
            <Figure known={known} unknownUnits={s.unknownUnits}>
              {price(s.grossProfitMinor, currency)}
              {s.marginPercent !== null && <span class="inv-note">{t.marginOf(s.marginPercent)}</span>}
            </Figure>
          }
        />
      )}
      {losses && (s.orders > 0 || s.lossesMinor !== 0 || s.lossUnknownUnits > 0) && (
        <Stat
          label={t.losses}
          value={
            <Figure known={lossesKnown} unknownUnits={s.lossUnknownUnits}>
              {price(s.lossesMinor, currency)}
            </Figure>
          }
        />
      )}
      {losses && hasPutBack(s) && (
        <Stat
          label={t.putBack}
          value={
            <Figure known={s.putBackMinor !== 0} unknownUnits={s.putBackUnknownUnits}>
              {price(s.putBackMinor, currency)}
            </Figure>
          }
        />
      )}
      {losses && s.orders > 0 && (
        <Stat
          label={t.afterLosses}
          value={
            <Figure known={known} unknownUnits={s.unknownUnits + s.lossUnknownUnits + s.putBackUnknownUnits}>
              {price(s.profitAfterLossesMinor, currency)}
            </Figure>
          }
        />
      )}
    </>
  )
}

function SummaryCard({
  summary: s,
  currency,
  products,
  losses,
}: {
  summary: Summary
  currency: string
  products: boolean
  /** Not with only paid or unpaid orders: those losses and edits are not only about these */
  losses: boolean
}) {
  return (
    <Card title={t.summary}>
      <div class="inv-stats">
        {s.orders > 0 && (
          <>
            <Stat label={t.revenue} value={price(s.revenueMinor, currency)} />
            <Stat label={t.refunds} value={price(s.refundsMinor, currency)} />
            <Stat
              label={t.cost}
              value={
                <Figure known={hasCost(s)} unknownUnits={s.unknownUnits}>
                  {price(s.costMinor, currency)}
                </Figure>
              }
            />
          </>
        )}
        <ProfitStats summary={s} currency={currency} losses={losses} />
        {losses && (s.editsMinor !== 0 || s.editsUnknownUnits > 0) && (
          <Stat
            label={t.edits}
            value={
              <Figure known={s.editsMinor !== 0} unknownUnits={s.editsUnknownUnits}>
                {price(s.editsMinor, currency)}
              </Figure>
            }
          />
        )}
      </div>
      <div>
        {[
          t.leftOut,
          t.beforeInstall,
          t.unpaidCount,
          products && t.beforeRefunds,
          losses && hasPutBack(s) && t.putBackHelp,
        ]
          .filter(Boolean)
          .map((line) => (
            <Text tone="subdued" size="small">
              {line}
            </Text>
          ))}
      </div>
    </Card>
  )
}

const costColumns = [
  { label: t.cost, number: true },
  { label: t.grossProfit, number: true },
  { label: t.margin, number: true },
]
function CostCells({ of, currency }: { of: Omit<Figures, 'refundsMinor'>; currency: string }) {
  const known = hasCost(of)
  return (
    <>
      <td class="inv-num">
        <Figure known={known} unknownUnits={of.unknownUnits}>
          {price(of.costMinor, currency)}
        </Figure>
      </td>
      <td class="inv-num">{known ? price(of.grossProfitMinor, currency) : text.costs.unknownShort}</td>
      <td class="inv-num">
        {!known ? text.costs.unknownShort : of.marginPercent === null ? '' : `${of.marginPercent}%`}
      </td>
    </>
  )
}

function Rows({ report, currency, zone }: { report: Report; currency: string; zone?: string }) {
  const { view } = report
  const label = t.views[view]
  const money = (minor: number) => <td class="inv-num">{price(minor, currency)}</td>
  if (report.rows.length === 0)
    return (
      <Text tone="subdued">{view === 'value' ? t.noStock : view === 'movements' ? t.noMovements : t.noOrders}</Text>
    )
  switch (view) {
    case 'orders':
      return (
        <Table
          label={label}
          columns={[
            { label: t.order },
            { label: t.date },
            { label: t.channel },
            { label: t.revenue, number: true },
            { label: t.refunds, number: true },
            ...costColumns,
          ]}
        >
          {report.rows.map((row) => (
            <tr>
              <th scope="row">#{row.number}</th>
              <td class="inv-date">{formatDate(row.placedAt, zone)}</td>
              <td>{channelOf(row)}</td>
              {money(row.revenueMinor)}
              {money(row.refundsMinor)}
              <CostCells of={row} currency={currency} />
            </tr>
          ))}
        </Table>
      )
    case 'products':
      return (
        <Table
          label={label}
          columns={[
            { label: text.stock.product },
            { label: t.units, number: true },
            { label: t.revenueBefore, number: true },
            ...costColumns,
          ]}
        >
          {report.rows.map((row) => (
            <tr>
              <th scope="row">{row.title}</th>
              <td class="inv-num">{number(row.units)}</td>
              {money(row.revenueMinor)}
              <CostCells of={row} currency={currency} />
            </tr>
          ))}
        </Table>
      )
    case 'channels':
      return (
        <Table
          label={label}
          columns={[
            { label: t.channel },
            { label: t.revenue, number: true },
            { label: t.refunds, number: true },
            ...costColumns,
          ]}
        >
          {report.rows.map((row) => (
            <tr>
              <th scope="row">{channelOf(row)}</th>
              {money(row.revenueMinor)}
              {money(row.refundsMinor)}
              <CostCells of={row} currency={currency} />
            </tr>
          ))}
        </Table>
      )
    case 'value':
      return (
        <Table
          label={label}
          columns={[
            { label: text.stock.product },
            { label: text.stock.sku },
            { label: t.units, number: true },
            { label: t.views.value, number: true },
          ]}
        >
          {report.rows.map((row) => (
            <tr>
              <th scope="row">
                <ItemLink item={{ ...row, product: row.title, variant: null }} />
              </th>
              <td>{row.sku}</td>
              <td class="inv-num">{number(row.quantity)}</td>
              <td class="inv-num">
                <Figure known={row.unknownUnits < row.quantity} unknownUnits={row.unknownUnits}>
                  {price(row.valueMinor, currency)}
                </Figure>
              </td>
            </tr>
          ))}
        </Table>
      )
    case 'movements':
      return (
        <Table
          label={label}
          columns={[
            { label: t.date },
            { label: text.stock.product },
            { label: text.stock.sku },
            { label: text.variant.type },
            { label: text.variant.quantity, number: true },
            { label: text.variant.source },
          ]}
        >
          {report.rows.map((row) => (
            <tr>
              <td class="inv-date">
                {formatDate(row.recordedAt, zone)}
                {!row.liveAt && <span class="inv-note">{notInStore(row)}</span>}
              </td>
              <th scope="row">
                <ItemLink item={{ ...row, product: row.title, variant: null }} />
              </th>
              <td>{row.sku}</td>
              <td>{text.types[row.type]}</td>
              <td class="inv-num">{signed(row.quantity)}</td>
              <td>{details(row)}</td>
            </tr>
          ))}
        </Table>
      )
  }
}

export const StockStat = ({ stock, currency }: { stock: StockValue; currency: string }) => (
  <Stat
    label={t.views.value}
    value={
      <Figure
        known={stock.unknownUnits === 0 || stock.rows.some((row) => row.unknownUnits < row.quantity)}
        unknownUnits={stock.unknownUnits}
      >
        {price(stock.valueMinor, currency)}
      </Figure>
    }
  />
)

function ValueStats({ stock, currency }: { stock: StockValue; currency: string }) {
  const { removed } = stock
  return (
    <Card title={t.views.value} description={t.valueHelp}>
      <div class="inv-stats">
        <StockStat stock={stock} currency={currency} />
        {removed.units > 0 && (
          <Stat
            label={t.removed}
            value={
              <Figure known={removed.unknownUnits < removed.units} unknownUnits={removed.unknownUnits}>
                {price(removed.valueMinor, currency)}
              </Figure>
            }
          />
        )}
      </div>
      {removed.units > 0 && (
        <a href="/" data-nav>
          {t.settle}
        </a>
      )}
    </Card>
  )
}

export function ReportsPage({
  view,
  query,
  currencies,
  report,
  page = 1,
  pages = 1,
  zone,
}: {
  view: View
  query: Query
  /** To choose from */
  currencies: string[]
  /** Undefined when the dates are no good */
  report?: Report
  page?: number
  pages?: number
  zone?: string
}) {
  // Stock value is always in the shop's
  const currency = report?.view === 'value' ? report.stock.currency : query.currency
  const ofOrders = view !== 'value' && view !== 'movements'
  const dateField = (name: 'from' | 'to') => (
    <div class="sx-field">
      <label for={`report-${name}`}>{t[name]}</label>
      <input id={`report-${name}`} type="date" name={name} class="sx-input" value={query[name]} />
    </div>
  )
  return (
    <Layout tab="reports" title={text.title}>
      <nav class="sx-nav" aria-label={text.tabs.reports}>
        {VIEWS.map((v) => (
          <a
            href={address('/reports', query, { view: v })}
            data-nav
            class="sx-nav-tab"
            aria-current={v === view ? 'page' : undefined}
            aria-selected={String(v === view)}
          >
            {t.views[v]}
          </a>
        ))}
      </nav>
      {view !== 'value' && (
        <Card>
          <form action="/reports" data-nav class="inv-search">
            <input type="hidden" name="view" value={view} />
            {dateField('from')}
            {dateField('to')}
            {ofOrders ? (
              <>
                <Select
                  label={t.payment}
                  name="payment"
                  value={query.payment ?? 'all'}
                  options={(['all', 'paid', 'unpaid'] as const).map((value) => ({ value, label: t.payments[value] }))}
                />
                {currencies.length > 1 && (
                  <Select
                    label={t.currency}
                    name="currency"
                    value={currency!}
                    options={currencies.map((value) => ({ value, label: value }))}
                  />
                )}
              </>
            ) : (
              <>
                {query.payment && <input type="hidden" name="payment" value={query.payment} />}
                {currency && <input type="hidden" name="currency" value={currency} />}
              </>
            )}
            <Button variant="secondary">{t.show}</Button>
          </form>
        </Card>
      )}
      {!report && <Banner tone="critical">{t.badDates}</Banner>}
      {report && 'summary' in report && currency && (
        <SummaryCard
          summary={report.summary}
          currency={currency}
          products={view === 'products'}
          losses={!query.payment}
        />
      )}
      {report?.view === 'value' && currency && report.stock.rows.length + report.stock.removed.units > 0 && (
        <ValueStats stock={report.stock} currency={currency} />
      )}
      {report && (
        <Card title={t.views[view]}>
          {report.rows.length > 0 && (
            <Inline justify="end">
              <a
                href={address(`/export/${view}.csv`, query, zone ? { tz: zone } : {})}
                data-download
                class="sx-btn sx-btn-secondary"
              >
                {t.export}
              </a>
            </Inline>
          )}
          {/* Without a currency there are no amounts, so no rows with one either */}
          <Rows report={report} currency={currency ?? 'USD'} zone={zone} />
          <Pager page={page} pages={pages} at={(n) => address('/reports', query, { view, page: String(n) })} />
        </Card>
      )}
    </Layout>
  )
}
