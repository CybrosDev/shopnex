import { randomUUID } from 'node:crypto'
import {
  Button,
  Card,
  Disclosure,
  Disclosures,
  Form,
  Inline,
  Panel,
  Select,
  Stat,
  Text,
  TextField,
} from '@shopnex/app/ui'
import { moneyAmount } from '@shopnex/storefront-sdk/money'
import { reasonsFor } from '../adjustments'
import { type Layer, unitCostOf } from '../costing'
import type { Movement } from '../ledger'
import type { Purchase } from '../receiving'
import type { ItemValue, MovementCost } from '../reports'
import type { costChanges } from '../schema'
import { text } from '../text'
import {
  CurrencyField,
  Figure,
  Layout,
  LinkButton,
  NeedName,
  Pager,
  Table,
  formatDate,
  itemName,
  number,
  price,
  signed,
} from './layout'
import type { StockRow } from './stock'

/** What is known about a movement */
export type Explained = Movement & {
  order?: { number: string; channel?: string }
  by?: string
  /** The purchase order that the units arrived for */
  purchase?: Purchase
}
export type HistoryRow = Explained & {
  balance: number
  /** Undefined when it has no units of its own to cost, or not yet */
  cost?: MovementCost
}

export type CostChange = typeof costChanges.$inferSelect & { by?: string }

const t = text.variant

/** The most cost changes on the page */
export const SHOWN = 50

const typed = (minor: number | null, currency: string) =>
  minor === null ? null : moneyAmount({ amountMinor: minor, currencyCode: currency })

/** Why the store does not have it. Undefined when it does */
export function notInStore({ liveAt, purchase }: Explained): string | undefined {
  if (liveAt) return undefined
  if (purchase?.state === 'refused') return t.refused
  return purchase?.state === 'reversed' ? t.neverLive : t.notLive
}

/** What explains a movement, as text */
export function explain({ type, order, by, note, purchase }: Explained): string | undefined {
  if (purchase) return [purchase.number, purchase.supplier, by].filter(Boolean).join(' · ')
  if (order) return [t.order(order.number), order.channel].filter(Boolean).join(' · ')
  return [by, note].filter(Boolean).join(': ') || text.explained[type]
}

export function details(row: Explained) {
  const { purchase, by } = row
  if (purchase)
    return (
      <>
        <a href={`/purchase-orders/${purchase.orderId}`} data-nav>
          {purchase.number}
        </a>
        {[purchase.supplier, by].filter(Boolean).map((part) => ` · ${part}`)}
      </>
    )
  return explain(row)
}

const unitCost = ({ unitMinor, currency, unknownUnits }: MovementCost) => (
  <Figure known={unitMinor !== null} unknownUnits={unknownUnits}>
    {price(unitMinor ?? 0, currency ?? 'USD')}
  </Figure>
)

function AdjustForm({
  item,
  named,
  canAdjust,
  currency,
  lastCostMinor,
}: {
  item: StockRow
  named: boolean
  canAdjust: boolean
  currency: string | null
  lastCostMinor: number | null
}) {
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
      {currency && (
        <>
          <CurrencyField currency={currency} />
          <TextField
            label={text.purchaseOrder.unitCostIn(currency)}
            name="unitCost"
            value={typed(lastCostMinor, currency)}
            help={text.adjust.costHelp}
            autocomplete="off"
          />
        </>
      )}
      <TextField label={text.adjust.note} name="note" />
      <Inline>
        <Button>{text.adjust.submit}</Button>
      </Inline>
    </Form>
  )
}

/** What units that came in together cost, with the form to enter or correct it */
function LayerRow({
  layer,
  currency,
  named,
  zone,
}: {
  layer: Layer
  currency: string | null
  named: boolean
  zone?: string
}) {
  const unitMinor = unitCostOf(layer)
  const other = currency !== null && layer.currency !== null && layer.currency !== currency
  const known = unitMinor !== null && !other
  // In another currency the cost of units that are gone stays as it is
  const settled = other && layer.remaining === 0
  return (
    <tr>
      <th scope="row">
        <span class="inv-date">{formatDate(layer.receivedAt, zone)}</span>
        {currency && named && !settled && (
          <>
            <Inline>
              <Button variant="plain" toggles={`layer-${layer.id}`}>
                {known ? t.correctCost : t.enterCost}
              </Button>
            </Inline>
            <Panel id={`layer-${layer.id}`}>
              <Form action={`/api/layers/${layer.id}/cost`} reload>
                <CurrencyField currency={currency} />
                <TextField
                  label={text.purchaseOrder.unitCostIn(currency)}
                  name="unitCost"
                  value={known ? typed(unitMinor, currency) : null}
                  help={other ? t.leftOnly(layer.remaining) : t.alsoSold}
                  autocomplete="off"
                  required
                />
                <TextField
                  label={unitMinor === null ? t.reasonOptional : t.reason}
                  name="reason"
                  required={unitMinor !== null}
                />
                <Inline>
                  <Button variant="secondary">{t.saveCost}</Button>
                </Inline>
              </Form>
            </Panel>
          </>
        )}
      </th>
      <td class="inv-num">{number(layer.quantity)}</td>
      <td class="inv-num">{number(layer.remaining)}</td>
      <td class="inv-num">
        {unitMinor !== null && (known || settled)
          ? price(unitMinor, layer.currency ?? currency ?? 'USD')
          : text.costs.unknown}
        {other && !settled && unitMinor !== null && (
          <Text tone="subdued" size="small">
            {t.before(price(unitMinor, layer.currency!))}
          </Text>
        )}
      </td>
    </tr>
  )
}

/** What a unit cost before or after a change */
function costOf(minor: number | null, currency: string | null, quantity: number | null) {
  const unitMinor = quantity === null ? null : unitCostOf({ quantity, totalMinor: minor })
  return unitMinor === null || !currency ? text.costs.unknown : price(unitMinor, currency)
}

export function VariantPage({
  item,
  value,
  rows,
  waiting,
  layers,
  layerPage,
  layerPages,
  changes,
  currency,
  lastCostMinor,
  paged,
  older,
  named,
  canAdjust,
  zone,
}: {
  item: StockRow
  /** What its units cost now. Undefined when there are none */
  value?: ItemValue
  rows: HistoryRow[]
  /** Changes that the store has not answered yet */
  waiting: { delta: number; name: string }[]
  /** A page of them, the newest first */
  layers: Layer[]
  layerPage: number
  layerPages: number
  changes: CostChange[]
  /** The shop's, null when it is not known yet */
  currency: string | null
  /** What a unit cost last */
  lastCostMinor: number | null
  /** Not the newest page */
  paged: boolean
  /** The `seq` to go on from, when there are more */
  older?: number
  named: boolean
  canAdjust: boolean
  zone?: string
}) {
  const here = `/stock/${encodeURIComponent(item.variantId)}`
  const costed = value ? value.quantity - value.unknownUnits : 0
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
        <div class="inv-stats">
          <Stat label={t.onHand} value={onHand} />
          {value && (
            <>
              <Stat
                label={t.averageCost}
                value={
                  <Figure known={costed > 0} unknownUnits={value.unknownUnits}>
                    {currency && price(unitCostOf({ quantity: costed, totalMinor: value.valueMinor }) ?? 0, currency)}
                  </Figure>
                }
              />
              <Stat
                label={t.value}
                value={
                  <Figure known={costed > 0} unknownUnits={value.unknownUnits}>
                    {currency && price(value.valueMinor, currency)}
                  </Figure>
                }
              />
            </>
          )}
        </div>
        {waiting.map((w) => (
          <Text tone="subdued">{t.waiting(`${signed(w.delta)} · ${w.name}`)}</Text>
        ))}
      </Card>
      <Disclosures>
        <Disclosure title={text.adjust.title}>
          <AdjustForm
            item={item}
            named={named}
            canAdjust={canAdjust}
            currency={currency}
            lastCostMinor={lastCostMinor}
          />
        </Disclosure>
      </Disclosures>
      <Card title={t.history}>
        {rows.length > 0 && (
          <Inline justify="end">
            <a
              href={`/export${here}.csv${zone ? `?${new URLSearchParams({ tz: zone })}` : ''}`}
              data-download
              class="sx-btn sx-btn-secondary"
            >
              {text.reports.export}
            </a>
          </Inline>
        )}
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
              { label: t.unitCost, number: true },
              { label: t.source },
            ]}
          >
            {rows.map((row) => (
              <tr>
                <td class="inv-date">{row.liveAt ? formatDate(row.liveAt, zone) : notInStore(row)}</td>
                <th scope="row">{text.types[row.type]}</th>
                <td class="inv-num">{signed(row.quantity)}</td>
                <td class="inv-num">{number(row.balance)}</td>
                <td class="inv-num">{row.cost && unitCost(row.cost)}</td>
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
      {layers.length > 0 && (
        <Card title={t.costs} description={t.costsHelp}>
          {!named && <NeedName />}
          <Table
            label={t.costs}
            columns={[
              { label: t.cameIn },
              { label: t.received, number: true },
              { label: t.left, number: true },
              { label: t.unitCost, number: true },
            ]}
          >
            {layers.map((layer) => (
              <LayerRow layer={layer} currency={currency} named={named} zone={zone} />
            ))}
          </Table>
          <Pager page={layerPage} pages={layerPages} at={(n) => `${here}?costs=${n}`} />
        </Card>
      )}
      {changes.length > 0 && (
        <Card title={t.changes}>
          <Table
            label={t.changes}
            columns={[
              { label: t.date },
              { label: t.units, number: true },
              { label: t.oldCost, number: true },
              { label: t.newCost, number: true },
              { label: t.changedBy },
              { label: t.reason },
            ]}
          >
            {changes.map((change) => (
              <tr>
                <td class="inv-date">{formatDate(change.at, zone)}</td>
                <td class="inv-num">{change.quantity === null ? '' : number(change.quantity)}</td>
                <td class="inv-num">{costOf(change.oldMinor, change.oldCurrency, change.quantity)}</td>
                <td class="inv-num">{costOf(change.newMinor, change.currency, change.quantity)}</td>
                <td>{change.by}</td>
                <td>{change.reason}</td>
              </tr>
            ))}
          </Table>
          {changes.length === SHOWN && <Text tone="subdued">{t.lastChanges(SHOWN)}</Text>}
        </Card>
      )}
    </Layout>
  )
}
