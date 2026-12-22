import { Banner, Button, Card, Form, Inline, Select, Stack, Text, TextField } from '@shopnex/app/ui'
import type { PropsWithChildren } from 'hono/jsx'
import { reasonsFor } from '../adjustments'
import type { Removed } from '../opening-costs'
import type { StockValue, Summary } from '../reports'
import { text } from '../text'
import { ProfitStats, StockStat, hasPutBack } from './reports'
import { type Item, ItemLink, Layout, LinkButton, NeedName, formatDate, itemName, price, signed } from './layout'

type Change = {
  id: string
  item: Item
  delta: number
  reason: string
  by?: string
  at: Date
  /** The purchase order it belongs to */
  order?: { orderId: string; number: string }
}
export type OverviewData = {
  drifts: { item: Item; difference: number; liveQuantity: number; since: Date }[]
  /** `change`: what the edit did to the stock */
  overwrites: { id: string; item: Item; change: number; at: Date; restoring: boolean }[]
  removed: (Removed & { id: string; item: Item; at: Date })[]
  waiting: Change[]
  refused: (Change & { why: string })[]
  /** Units of a receipt that the store does not have */
  refusedReceipts: (Change & { why: string })[]
}

/** The search for an item that gets the cost of a removed one. `id`: of the review */
export type CarrySearch = { id: string; q: string; found: Item[]; more: boolean }

const t = text.overview

/** In the shop's currency */
export type OverviewFigures = { currency: string; stock: StockValue; last30: Summary }

/** The most of each kind on the page */
export const SHOWN = 50

/** Only what there is data for: zeros would look like figures */
function FiguresCard({ currency, stock, last30 }: OverviewFigures) {
  const { orders, lossesMinor, lossUnknownUnits } = last30
  if (stock.rows.length + orders + lossesMinor + lossUnknownUnits === 0 && !hasPutBack(last30)) return null
  return (
    <Card title={t.figures} description={t.figuresHelp}>
      <div class="inv-stats">
        {stock.rows.length > 0 && <StockStat stock={stock} currency={currency} />}
        <ProfitStats summary={last30} currency={currency} />
      </div>
      {hasPutBack(last30) && (
        <Text tone="subdued" size="small">
          {text.reports.putBackHelp}
        </Text>
      )}
      <Inline>
        <LinkButton href="/reports">{t.openReports}</LinkButton>
      </Inline>
    </Card>
  )
}

/** One kind of thing to look at. Nothing when there is none */
function Section<T>({
  title,
  help,
  rows,
  children,
}: {
  title: string
  help: string
  rows: T[]
  children: (row: T) => unknown
}) {
  if (rows.length === 0) return null
  return (
    <Card title={title} description={help}>
      <div>
        {rows.slice(0, SHOWN).map((row) => (
          <div class="sx-item">
            <Stack gap={2}>{children(row) as PropsWithChildren['children']}</Stack>
          </div>
        ))}
      </div>
      {rows.length > SHOWN && <Text tone="subdued">{t.more}</Text>}
    </Card>
  )
}

function RemovedReview({
  removed: r,
  carry,
  currency,
  named,
  zone,
}: {
  removed: OverviewData['removed'][number]
  carry: CarrySearch
  currency: string | null
  named: boolean
  zone?: string
}) {
  const q = carry.id === r.id ? carry.q : ''
  const found = q ? carry.found : []
  return (
    <>
      <Text strong>
        <ItemLink item={r.item} />
      </Text>
      <Text>
        {[
          t.removedUnits(r.units),
          r.known > 0 && currency && t.removedCost(price(r.costMinor, currency)),
          r.known < r.units && text.costs.unknownFor(r.units - r.known),
          r.carried > 0 && t.removedCarried(r.carried),
        ]
          .filter(Boolean)
          .join(' · ')}
      </Text>
      <Text tone="subdued" size="small">
        {formatDate(r.at, zone)}
      </Text>
      {r.toEnter > 0 && <Text>{text.review.enterFirst}</Text>}
      {named && r.known > 0 && r.toEnter === 0 && (
        <form action="/" data-nav class="inv-search" role="search">
          <input type="hidden" name="carry" value={r.id} />
          <TextField label={t.carrySearch} name="q" value={q} />
          <Button variant="secondary">{text.stock.find}</Button>
        </form>
      )}
      {q && found.length === 0 && <Text tone="subdued">{text.stock.noMatch}</Text>}
      {named &&
        found.map((item) => (
          <Inline justify="between">
            <Text>{[itemName(item), item.sku].filter(Boolean).join(' · ')}</Text>
            <Button
              variant="secondary"
              action={`/api/movements/${r.id}/carry/${encodeURIComponent(item.variantId)}`}
              confirm={{ title: t.carryTitle(itemName(item)), message: t.carryHelp, label: t.carry }}
              reload
            >
              {t.carry}
            </Button>
          </Inline>
        ))}
      {q && carry.more && <Text tone="subdued">{text.purchaseOrder.more}</Text>}
      {named && (
        <Inline>
          <Button
            variant="secondary"
            action={`/api/movements/${r.id}/write-off`}
            confirm={{ title: t.writeOffTitle, message: t.writeOffHelp, label: t.writeOff }}
            reload
          >
            {t.writeOff}
          </Button>
        </Inline>
      )}
    </>
  )
}

export function OverviewPage({
  data,
  figures,
  carry,
  currency,
  named,
  canAdjust,
  zone,
}: {
  data: OverviewData
  /** Undefined while the shop's currency is not known */
  figures?: OverviewFigures
  carry: CarrySearch
  /** The shop's */
  currency: string | null
  named: boolean
  canAdjust: boolean
  zone?: string
}) {
  const { drifts, overwrites, removed, waiting, refused, refusedReceipts } = data
  const toSettle = drifts.length + overwrites.length + removed.length
  const line = (c: Change) =>
    [signed(c.delta), c.reason, c.order?.number, c.by, formatDate(c.at, zone)].filter(Boolean).join(' · ')
  const refusedChange = (c: Change & { why: string }) => (
    <>
      <Text strong>
        <ItemLink item={c.item} />
      </Text>
      <Text>{line(c)}</Text>
      <Text>{c.why}</Text>
      {c.order && (
        <Inline>
          <LinkButton href={`/purchase-orders/${c.order.orderId}`}>{t.openOrder(c.order.number)}</LinkButton>
        </Inline>
      )}
    </>
  )
  return (
    <Layout tab="overview" title={text.title}>
      {figures && <FiguresCard {...figures} />}
      {toSettle + waiting.length + refused.length + refusedReceipts.length === 0 && (
        <Card>
          <Text tone="subdued">{t.empty}</Text>
        </Card>
      )}
      {toSettle > 0 && !named && <NeedName />}
      <Section title={t.drifts} help={t.driftsHelp} rows={drifts}>
        {(d) => (
          <>
            <Text strong>
              <ItemLink item={d.item} />
            </Text>
            <Text>{t.drift(d.difference, d.liveQuantity)}</Text>
            <Text tone="subdued" size="small">
              {t.since(formatDate(d.since, zone))}
            </Text>
            {named && (
              <Form action={`/api/drifts/${encodeURIComponent(d.item.variantId)}/accept`} reload>
                <input type="hidden" name="difference" value={String(d.difference)} />
                <Select label={text.adjust.reason} name="reason" options={reasonsFor(d.difference)} />
                <TextField label={text.adjust.note} name="note" />
                <Inline>
                  <Button variant="secondary">{t.accept}</Button>
                </Inline>
              </Form>
            )}
          </>
        )}
      </Section>
      <Section title={t.overwrites} help={t.overwritesHelp} rows={overwrites}>
        {(o) => (
          <>
            <Text strong>
              <ItemLink item={o.item} />
            </Text>
            <Text>{t.overwrite(o.change)}</Text>
            <Text tone="subdued" size="small">
              {formatDate(o.at, zone)}
            </Text>
            {o.restoring && <Text tone="subdued">{t.restoring}</Text>}
            {!o.restoring && !canAdjust && <Text tone="subdued">{text.adjust.unavailable}</Text>}
            {!o.restoring && named && (
              <Inline>
                {canAdjust && o.change !== 0 && (
                  <Button variant="secondary" action={`/api/movements/${o.id}/restore`} reload>
                    {t.restore(-o.change)}
                  </Button>
                )}
                <Button variant="secondary" action={`/api/movements/${o.id}/keep`} reload>
                  {t.keep}
                </Button>
              </Inline>
            )}
          </>
        )}
      </Section>
      <Section title={t.removed} help={t.removedHelp} rows={removed}>
        {(r) => <RemovedReview removed={r} carry={carry} currency={currency} named={named} zone={zone} />}
      </Section>
      <Section title={t.refusedReceipts} help={t.refusedReceiptsHelp} rows={refusedReceipts}>
        {refusedChange}
      </Section>
      <Section title={t.waiting} help={t.waitingHelp} rows={waiting}>
        {(c) => (
          <>
            <Text strong>
              <ItemLink item={c.item} />
            </Text>
            <Text>{line(c)}</Text>
          </>
        )}
      </Section>
      <Section title={t.refused} help={t.refusedHelp} rows={refused}>
        {refusedChange}
      </Section>
    </Layout>
  )
}

/** Before the shop is ready */
export const SetupPage = ({ failed }: { failed: boolean }) => (
  <Layout tab="overview" title={text.title}>
    {failed ? (
      <Banner tone="critical">{t.setupFailed}</Banner>
    ) : (
      <Card>
        <Text tone="subdued">{t.reading}</Text>
        <a href="/" data-nav>
          {t.checkAgain}
        </a>
      </Card>
    )}
  </Layout>
)
