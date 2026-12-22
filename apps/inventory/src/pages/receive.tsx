import { randomUUID } from 'node:crypto'
import { Button, Card, Checkbox, Form, Inline, Stack, Text, TextField } from '@shopnex/app/ui'
import type { PurchaseOrder, PurchaseOrderLine } from '../purchasing'
import { text } from '../text'
import { Layout, NeedName } from './layout'

const t = text.receiving

export type ToReceive = PurchaseOrderLine & { tracked: boolean; removed: boolean }

export function ReceivePage({
  order,
  lines,
  named,
  canAdjust,
}: {
  order: PurchaseOrder
  lines: ToReceive[]
  named: boolean
  canAdjust: boolean
}) {
  const { status, currency } = order
  const here = `/purchase-orders/${order.id}`
  const impossible =
    status === 'draft' || status === 'cancelled' ? t.notOpen[status] : !canAdjust && text.adjust.unavailable
  return (
    <Layout tab="purchaseOrders" title={t.title(order.number)} subtitle={order.supplierName}>
      <a href={here} data-nav>
        {t.back}
      </a>
      {impossible ? (
        <Card>
          <Text>{impossible}</Text>
        </Card>
      ) : !named ? (
        <NeedName />
      ) : (
        <Form action={`/api${here}/receive`}>
          <input type="hidden" name="requestId" value={randomUUID()} />
          <Card title={text.purchaseOrder.lines} description={t.help}>
            {lines.map((line) => (
              <section class="sx-item" aria-label={line.title}>
                <Stack gap={2}>
                  <Text strong>{line.title}</Text>
                  {line.sku && (
                    <Text tone="subdued" size="small">
                      {text.stock.sku}: {line.sku}
                    </Text>
                  )}
                  {line.removed ? (
                    <Text tone="subdued">{text.item.removed}</Text>
                  ) : (
                    <>
                      <TextField
                        label={t.arrived}
                        name={`qty.${line.id}`}
                        help={t.counts(line.quantity, line.received)}
                        autocomplete="off"
                      />
                      {!line.tracked && (
                        <Checkbox label={t.track} name={`track.${line.variantId}`} help={t.trackHelp} />
                      )}
                    </>
                  )}
                </Stack>
              </section>
            ))}
          </Card>
          <Card title={t.extra} description={t.extraHelp}>
            <div class="inv-search">
              <TextField label={t.freight(currency)} name="freight" />
              <TextField label={t.duty(currency)} name="duty" />
              <TextField label={t.other(currency)} name="other" />
            </div>
            <TextField label={text.adjust.note} name="note" />
            <Checkbox label={t.allowMore} name="allowMore" />
            <Inline>
              <Button>{t.submit}</Button>
            </Inline>
          </Card>
        </Form>
      )}
    </Layout>
  )
}
