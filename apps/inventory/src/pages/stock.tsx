import { Badge, Button, Card, Inline, Text, TextField } from '@shopnex/app/ui'
import { text } from '../text'
import { type Item, ItemLink, Layout, LinkButton, Table, number } from './layout'

export type StockRow = Item & { liveQuantity: number | null; removedAt: Date | null }

const t = text.stock

export function StockPage({ rows, q, page, pages }: { rows: StockRow[]; q: string; page: number; pages: number }) {
  const at = (n: number) => `/stock?${new URLSearchParams({ ...(q && { q }), page: String(n) })}`
  return (
    <Layout tab="stock" title={text.title}>
      <Card>
        <form action="/stock" data-nav class="inv-search" role="search">
          <TextField label={t.search} name="q" value={q} />
          <Button variant="secondary">{t.find}</Button>
        </form>
        {rows.length === 0 ? (
          <Text tone="subdued">{q ? t.noMatch : t.empty}</Text>
        ) : (
          <Table
            label={text.tabs.stock}
            columns={[{ label: t.product }, { label: t.sku }, { label: t.onHand, number: true }]}
          >
            {rows.map((row) => (
              <tr>
                <th scope="row">
                  <ItemLink item={row} /> {row.removedAt && <Badge>{text.item.removed}</Badge>}
                </th>
                <td>{row.sku}</td>
                <td class="inv-num">
                  {row.removedAt ? '' : row.liveQuantity === null ? text.item.notCounted : number(row.liveQuantity)}
                </td>
              </tr>
            ))}
          </Table>
        )}
        {pages > 1 && (
          <nav aria-label={t.pages}>
            <Inline justify="between">
              <Text tone="subdued">{t.page(page, pages)}</Text>
              <Inline>
                {page > 1 && <LinkButton href={at(page - 1)}>{t.previous}</LinkButton>}
                {page < pages && <LinkButton href={at(page + 1)}>{t.next}</LinkButton>}
              </Inline>
            </Inline>
          </nav>
        )}
      </Card>
    </Layout>
  )
}
