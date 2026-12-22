import { Banner, Button, Card, Form, Inline, Select, Stack, Text, TextField } from '@shopnex/app/ui'
import type { PropsWithChildren } from 'hono/jsx'
import { reasonsFor } from '../adjustments'
import { text } from '../text'
import { type Item, ItemLink, Layout, LinkButton, NeedName, formatDate, signed } from './layout'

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
  removed: { id: string; item: Item; units: number; at: Date }[]
  waiting: Change[]
  refused: (Change & { why: string })[]
  /** Units of a receipt that the store does not have */
  refusedReceipts: (Change & { why: string })[]
}

const t = text.overview

/** The most of each kind on the page */
export const SHOWN = 50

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

export function OverviewPage({
  data,
  named,
  canAdjust,
  zone,
}: {
  data: OverviewData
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
        {(r) => (
          <>
            <Text strong>
              <ItemLink item={r.item} />
            </Text>
            <Text>{t.removedUnits(r.units)}</Text>
            <Text tone="subdued" size="small">
              {formatDate(r.at, zone)}
            </Text>
            {named && (
              <Inline>
                <Button variant="secondary" action={`/api/movements/${r.id}/keep`} reload>
                  {t.seen}
                </Button>
              </Inline>
            )}
          </>
        )}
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
