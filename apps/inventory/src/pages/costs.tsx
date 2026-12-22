import { Button, Card, Form, Inline, Text, TextField } from '@shopnex/app/ui'
import type { ItemToCost } from '../opening-costs'
import { text } from '../text'
import { CurrencyField, ItemLink, Layout, NeedName, Pager, Table, itemName, number } from './layout'

const t = text.costs

export function CostsPage({
  rows,
  currency,
  named,
  page,
  pages,
  maxBytes,
}: {
  rows: ItemToCost[]
  currency: string | null
  named: boolean
  page: number
  pages: number
  /** Of the file */
  maxBytes: number
}) {
  const form = () => (
    <>
      <Card title={t.import} description={t.importHelp}>
        <div>
          <a href="/costs/template.csv" data-download class="sx-btn sx-btn-secondary">
            {t.template}
          </a>
        </div>
        <Form action="/api/costs/import">
          <div class="sx-field">
            <label for="cost-file">{t.file}</label>
            <input id="cost-file" type="file" accept=".csv,text/csv,text/plain" data-file={maxBytes} />
          </div>
          <TextField label={t.paste} name="csv" multiline required />
          <div role="status" data-problems class="sx-text sx-critical" style="white-space:pre-line" />
          <Inline>
            <Button>{t.submitImport}</Button>
          </Inline>
        </Form>
      </Card>
      <Card title={t.byHand} description={t.byHandHelp}>
        <Form action="/api/costs" reload>
          <CurrencyField currency={currency!} />
          <Table
            label={t.byHand}
            columns={[
              { label: text.stock.product },
              { label: text.stock.sku },
              { label: t.units, number: true },
              { label: text.purchaseOrder.unitCostIn(currency!) },
            ]}
          >
            {rows.map((row) => (
              <tr>
                <th scope="row">
                  <ItemLink item={row} />
                </th>
                <td>{row.sku}</td>
                <td class="inv-num">{number(row.units)}</td>
                <td>
                  <input
                    class="sx-input"
                    name={`cost.${row.variantId}`}
                    aria-label={itemName(row)}
                    autocomplete="off"
                  />
                </td>
              </tr>
            ))}
          </Table>
          <Inline>
            <Button>{t.save}</Button>
          </Inline>
        </Form>
        <Pager page={page} pages={pages} at={(n) => `/costs?page=${n}`} />
      </Card>
    </>
  )
  return (
    <Layout tab="settings" title={t.title} subtitle={t.subtitle}>
      <a href="/settings" data-nav>
        {t.back}
      </a>
      {rows.length === 0 ? (
        <Card>
          <Text tone="subdued">{t.empty}</Text>
        </Card>
      ) : !currency ? (
        <Card>
          <Text>{text.purchasing.noCurrency}</Text>
        </Card>
      ) : !named ? (
        <NeedName />
      ) : (
        form()
      )}
    </Layout>
  )
}
