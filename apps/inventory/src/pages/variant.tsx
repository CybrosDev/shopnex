import { randomUUID } from 'node:crypto'
import { Button, Card, Disclosure, Disclosures, Form, Inline, Select, Stat, Text, TextField } from '@shopnex/app/ui'
import { reasonsFor } from '../adjustments'
import type { Movement } from '../ledger'
import type { Purchase } from '../receiving'
import { text } from '../text'
import { Layout, LinkButton, NeedName, Table, formatDate, itemName, number, signed } from './layout'
import type { StockRow } from './stock'

export type HistoryRow = Movement & {
  balance: number
  order?: { number: string; channel?: string }
  by?: string
  /** The purchase order that the units arrived for */
  purchase?: Purchase
}

const t = text.variant

/** When it happened, or why the store does not have it */
function when({ liveAt, purchase }: HistoryRow, zone?: string): string {
  if (liveAt) return formatDate(liveAt, zone)
  if (purchase?.state === 'refused') return t.refused
  return purchase?.state === 'reversed' ? t.neverLive : t.notLive
}

function details({ type, order, by, note, purchase }: HistoryRow) {
  if (purchase)
    return (
      <>
        <a href={`/purchase-orders/${purchase.orderId}`} data-nav>
          {purchase.number}
        </a>
        {by && ` · ${by}`}
      </>
    )
  if (order) return [t.order(order.number), order.channel].filter(Boolean).join(' · ')
  return [by, note].filter(Boolean).join(': ') || text.explained[type]
}

function AdjustForm({ item, named, canAdjust }: { item: StockRow; named: boolean; canAdjust: boolean }) {
  const impossible = !canAdjust
    ? text.adjust.unavailable
    : item.removedAt
      ? text.adjust.removed
      : item.liveQuantity === null && text.adjust.notTracked
  if (impossible) return <Text tone="subdued">{impossible}</Text>
  if (!named) return <NeedName />
  return (
    <Form action="/api/adjust" reload>
      <input type="hidden" name="requestId" value={randomUUID()} />
      <input type="hidden" name="variantId" value={item.variantId} />
      <TextField label={text.adjust.quantity} name="quantity" help={text.adjust.quantityHelp} required />
      <Select label={text.adjust.reason} name="reason" options={reasonsFor(0)} />
      <TextField label={text.adjust.note} name="note" />
      <Inline>
        <Button>{text.adjust.submit}</Button>
      </Inline>
    </Form>
  )
}

export function VariantPage({
  item,
  rows,
  waiting,
  paged,
  older,
  named,
  canAdjust,
  zone,
}: {
  item: StockRow
  rows: HistoryRow[]
  /** Changes that the store has not answered yet */
  waiting: { delta: number; name: string }[]
  /** Not the newest page */
  paged: boolean
  /** The `seq` to go on from, when there are more */
  older?: number
  named: boolean
  canAdjust: boolean
  zone?: string
}) {
  const here = `/stock/${encodeURIComponent(item.variantId)}`
  const onHand = item.removedAt
    ? text.item.removed
    : item.liveQuantity === null
      ? text.item.notCounted
      : number(item.liveQuantity)
  return (
    <Layout tab="stock" title={itemName(item)} subtitle={item.sku ? `${text.stock.sku}: ${item.sku}` : ''}>
      <a href="/stock" data-nav>
        {t.back}
      </a>
      <Card>
        <Stat label={t.onHand} value={onHand} />
        {waiting.map((w) => (
          <Text tone="subdued">{t.waiting(`${signed(w.delta)} · ${w.name}`)}</Text>
        ))}
      </Card>
      <Disclosures>
        <Disclosure title={text.adjust.title}>
          <AdjustForm item={item} named={named} canAdjust={canAdjust} />
        </Disclosure>
      </Disclosures>
      <Card title={t.history}>
        {rows.length === 0 ? (
          <Text tone="subdued">{t.empty}</Text>
        ) : (
          <Table
            label={t.history}
            columns={[
              { label: t.date },
              { label: t.type },
              { label: t.quantity, number: true },
              { label: t.balance, number: true },
              { label: t.source },
            ]}
          >
            {rows.map((row) => (
              <tr>
                <td class="inv-date">{when(row, zone)}</td>
                <th scope="row">{text.types[row.type]}</th>
                <td class="inv-num">{signed(row.quantity)}</td>
                <td class="inv-num">{number(row.balance)}</td>
                <td>{details(row)}</td>
              </tr>
            ))}
          </Table>
        )}
        {(paged || older !== undefined) && (
          <Inline justify="end">
            {paged && <LinkButton href={here}>{t.newest}</LinkButton>}
            {older !== undefined && <LinkButton href={`${here}?before=${older}`}>{t.older}</LinkButton>}
          </Inline>
        )}
      </Card>
    </Layout>
  )
}
