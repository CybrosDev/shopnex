import { randomUUID } from 'node:crypto'
import { Badge, Banner, Button, Card, Disclosure, Disclosures, Form, Inline, Select, Text } from '@shopnex/app/ui'
import { formatMoney } from '@shopnex/storefront-sdk/money'
import type { PurchaseOrder } from '../purchasing'
import { PO_STATUSES, type PoStatus } from '../schema'
import { text } from '../text'
import { Layout, NeedName, Pager, Table, formatDate } from './layout'

type Row = Pick<PurchaseOrder, 'id' | 'number' | 'supplierName' | 'status' | 'currency' | 'createdAt'> & {
  totalMinor: number
}
type Option = { value: string; label: string }

const t = text.purchaseOrders

const TONES = { ordered: 'warning', partly_received: 'warning', received: 'success' } as const
export const StatusBadge = ({ status }: { status: PoStatus }) => (
  <Badge tone={status in TONES ? TONES[status as keyof typeof TONES] : 'default'}>
    {text.purchasing.statuses[status]}
  </Badge>
)

function NewOrder({ suppliers, named }: { suppliers: Option[]; named: boolean }) {
  if (!named) return <NeedName />
  if (suppliers.length === 0)
    return (
      <Banner title={t.needSupplier}>
        <a href="/suppliers" data-nav>
          {t.openSuppliers}
        </a>
      </Banner>
    )
  return (
    <Form action="/api/purchase-orders">
      <input type="hidden" name="requestId" value={randomUUID()} />
      <Select label={t.supplier} name="supplierId" options={suppliers} />
      <Inline>
        <Button>{t.create}</Button>
      </Inline>
    </Form>
  )
}

export function PurchaseOrdersPage({
  rows,
  status,
  page,
  pages,
  suppliers,
  named,
  zone,
}: {
  rows: Row[]
  /** The only one shown */
  status?: PoStatus
  page: number
  pages: number
  suppliers: Option[]
  named: boolean
  zone?: string
}) {
  const statuses = PO_STATUSES.map((value) => ({ value, label: text.purchasing.statuses[value] }))
  return (
    <Layout tab="purchaseOrders" title={text.title}>
      <Disclosures>
        <Disclosure title={t.add}>
          <NewOrder suppliers={suppliers} named={named} />
        </Disclosure>
      </Disclosures>
      <Card>
        <form action="/purchase-orders" data-nav class="inv-search">
          <Select
            label={t.status}
            name="status"
            value={status}
            options={[{ value: '', label: t.anyStatus }, ...statuses]}
          />
          <Button variant="secondary">{t.filter}</Button>
        </form>
        {rows.length === 0 ? (
          <Text tone="subdued">{status ? t.noMatch : t.empty}</Text>
        ) : (
          <Table
            label={text.tabs.purchaseOrders}
            columns={[
              { label: t.number },
              { label: t.supplier },
              { label: t.status },
              { label: t.created },
              { label: t.total, number: true },
            ]}
          >
            {rows.map((row) => (
              <tr>
                <th scope="row" class="inv-date">
                  <a href={`/purchase-orders/${row.id}`} data-nav>
                    {row.number}
                  </a>
                </th>
                <td>{row.supplierName}</td>
                <td>
                  <StatusBadge status={row.status} />
                </td>
                <td class="inv-date">{formatDate(row.createdAt, zone)}</td>
                <td class="inv-num">{formatMoney({ amountMinor: row.totalMinor, currencyCode: row.currency })}</td>
              </tr>
            ))}
          </Table>
        )}
        <Pager
          page={page}
          pages={pages}
          at={(n) => `/purchase-orders?${new URLSearchParams({ ...(status && { status }), page: String(n) })}`}
        />
      </Card>
    </Layout>
  )
}
