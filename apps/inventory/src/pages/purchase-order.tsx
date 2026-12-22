import { Badge, Button, Card, Form, Inline, Panel, Stat, Text, TextField } from '@shopnex/app/ui'
import { formatMoney, moneyAmount } from '@shopnex/storefront-sdk/money'
import { refusalText } from '../outbox'
import { type PurchaseOrder, type PurchaseOrderLine, canReceive, isOpen } from '../purchasing'
import type { LineState, Receipt, ReceiptLine } from '../receiving'
import { text } from '../text'
import { type Item, ItemLink, Layout, LinkButton, Table, formatDate, itemName, number } from './layout'
import { StatusBadge } from './purchase-orders'

/** A variant that can be added, with its latest unit cost if that is known */
export type Found = Item & { lastCostMinor: number | null }

const t = text.purchaseOrder
const r = text.receiving

function LineForm({
  order,
  variantId,
  line,
  costMinor,
}: {
  order: PurchaseOrder
  variantId: string
  /** The one that the order has for the variant */
  line?: PurchaseOrderLine
  costMinor: number | null
}) {
  const cost = costMinor === null ? null : moneyAmount({ amountMinor: costMinor, currencyCode: order.currency })
  return (
    <Form action={`/api/purchase-orders/${order.id}/lines`} reload>
      <input type="hidden" name="variantId" value={variantId} />
      <div class="inv-search">
        <TextField label={t.quantity} name="quantity" value={line?.quantity} required />
        <TextField label={t.unitCostIn(order.currency)} name="unitCost" value={cost} required />
        <Button variant="secondary">{line ? t.save : t.add}</Button>
      </div>
    </Form>
  )
}

const TONES = {
  waiting: 'warning',
  received: 'success',
  refused: 'critical',
  reversing: 'warning',
  reversed: 'default',
} as const satisfies Record<LineState, string>

function LineStatus({ line }: { line: ReceiptLine }) {
  const { state, refusal } = line
  const path = `/api/receipt-lines/${line.id}`
  return (
    <>
      <Badge tone={TONES[state]}>{r.states[state]}</Badge>
      {refusal && <Text tone="subdued">{refusalText(state === 'refused' ? 'receipt' : 'reversal', refusal)}</Text>}
      {(state === 'received' || state === 'refused') && (
        <Inline>
          {state === 'refused' && (
            <Button variant="secondary" action={`${path}/retry`} reload>
              {r.retry}
            </Button>
          )}
          <Button
            variant="plain"
            action={`${path}/reverse`}
            confirm={{ title: r.reverseTitle, message: r.reverseHelp, label: r.reverse }}
            reload
          >
            {r.reverse}
          </Button>
        </Inline>
      )}
    </>
  )
}

export function PurchaseOrderPage({
  order,
  lines,
  receipts,
  by,
  q,
  found,
  more,
  zone,
}: {
  order: PurchaseOrder
  lines: PurchaseOrderLine[]
  receipts: (Omit<Receipt, 'lines'> & { by?: string; lines: (ReceiptLine & { item: Item })[] })[]
  /** Who made it */
  by?: string
  q: string
  found: Found[]
  /** There are more matches than `found` */
  more: boolean
  zone?: string
}) {
  const here = `/purchase-orders/${order.id}`
  const open = isOpen(order.status)
  const price = (amountMinor: number) => formatMoney({ amountMinor, currencyCode: order.currency })
  return (
    <Layout tab="purchaseOrders" title={order.number} subtitle={order.supplierName}>
      <a href="/purchase-orders" data-nav>
        {t.back}
      </a>
      <Card>
        <Inline justify="between">
          <Stat
            label={text.purchaseOrders.total}
            value={price(lines.reduce((sum, l) => sum + l.quantity * l.unitCostMinor, 0))}
          />
          <StatusBadge status={order.status} />
        </Inline>
        <Text tone="subdued">
          {[
            t.createdBy(formatDate(order.createdAt, zone), by),
            order.orderedAt && t.ordered(formatDate(order.orderedAt, zone)),
          ]
            .filter(Boolean)
            .join(' · ')}
        </Text>
        {canReceive(order.status) && (
          <Inline>
            <LinkButton href={`${here}/receive`}>{open ? r.receive : r.receiveMore}</LinkButton>
          </Inline>
        )}
        {open && lines.every((l) => l.received === 0) && (
          <Inline>
            {order.status === 'draft' && (
              <Button action={`/api${here}/ordered`} reload>
                {t.markOrdered}
              </Button>
            )}
            <Button
              variant="secondary"
              action={`/api${here}/cancelled`}
              confirm={{ title: t.cancelTitle, message: t.cancelHelp, label: t.cancel }}
              reload
            >
              {t.cancel}
            </Button>
          </Inline>
        )}
      </Card>
      <Card title={t.lines}>
        {lines.length === 0 ? (
          <Text tone="subdued">{open ? t.empty : t.emptyClosed}</Text>
        ) : (
          <Table
            label={t.lines}
            columns={[
              { label: text.stock.product },
              { label: text.stock.sku },
              { label: t.quantity, number: true },
              { label: t.received, number: true },
              { label: t.unitCost, number: true },
              { label: text.purchaseOrders.total, number: true },
            ]}
          >
            {lines.map((line) => (
              <tr>
                <th scope="row">
                  <a href={`/stock/${encodeURIComponent(line.variantId)}`} data-nav>
                    {line.title}
                  </a>
                  {open && (
                    <>
                      <Inline>
                        <Button variant="plain" toggles={`line-${line.id}`}>
                          {t.change}
                        </Button>
                        {line.received === 0 && (
                          <Button variant="plain" action={`/api${here}/lines/${line.id}/remove`} reload>
                            {t.remove}
                          </Button>
                        )}
                      </Inline>
                      <Panel id={`line-${line.id}`}>
                        <LineForm order={order} variantId={line.variantId} line={line} costMinor={line.unitCostMinor} />
                      </Panel>
                    </>
                  )}
                </th>
                <td>{line.sku}</td>
                <td class="inv-num">{number(line.quantity)}</td>
                <td class="inv-num">{number(line.received)}</td>
                <td class="inv-num">{price(line.unitCostMinor)}</td>
                <td class="inv-num">{price(line.quantity * line.unitCostMinor)}</td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
      {receipts.map((receipt) => (
        <Card
          title={r.receipt(formatDate(receipt.receivedAt, zone))}
          description={[receipt.by, receipt.note].filter(Boolean).join(': ')}
        >
          <Text tone="subdued">
            {r.costs(price(receipt.freightMinor), price(receipt.dutyMinor), price(receipt.otherMinor))}
          </Text>
          <Table
            label={r.receipt(formatDate(receipt.receivedAt, zone))}
            columns={[
              { label: text.stock.product },
              { label: t.quantity, number: true },
              { label: r.goods, number: true },
              { label: r.share, number: true },
              { label: t.unitCost, number: true },
              { label: r.state },
            ]}
          >
            {receipt.lines.map((line) => (
              <tr>
                <th scope="row">
                  <ItemLink item={line.item} />
                </th>
                <td class="inv-num">{number(line.quantity)}</td>
                <td class="inv-num">{price(line.goodsMinor)}</td>
                <td class="inv-num">{price(line.extraMinor)}</td>
                <td class="inv-num">{price(Math.round((line.goodsMinor + line.extraMinor) / line.quantity))}</td>
                <td>
                  <LineStatus line={line} />
                </td>
              </tr>
            ))}
          </Table>
        </Card>
      ))}
      {open && (
        <Card title={t.addItems}>
          <form action={here} data-nav class="inv-search" role="search">
            <TextField label={text.stock.search} name="q" value={q} />
            <Button variant="secondary">{text.stock.find}</Button>
          </form>
          {q && found.length === 0 && <Text tone="subdued">{text.stock.noMatch}</Text>}
          {found.map((item) => {
            const line = lines.find((l) => l.variantId === item.variantId)
            return (
              <section aria-label={itemName(item)}>
                <Inline>
                  <Text strong>{itemName(item)}</Text>
                  {item.sku && <Text tone="subdued">{item.sku}</Text>}
                  {line && <Badge>{t.onOrder}</Badge>}
                </Inline>
                <LineForm
                  order={order}
                  variantId={item.variantId}
                  line={line}
                  costMinor={line ? line.unitCostMinor : item.lastCostMinor}
                />
              </section>
            )
          })}
          {more && <Text tone="subdued">{t.more}</Text>}
        </Card>
      )}
    </Layout>
  )
}
