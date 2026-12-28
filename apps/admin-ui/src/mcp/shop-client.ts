// The tools take every currency to have cents, but the API keeps PKR 500 as 500: converts both ways
import { minorPerUnit } from '@/lib/money'
import type { ShopnexClient } from '../../../../packages/mcp/src/getstore/http'

type Convert = { cents: (n: number) => number; fixedDiscount: (n: number) => number }

const toApi = (currency: string): Convert => {
  const cents = (n: number) => {
    const minor = (n * minorPerUnit(currency)) / 100
    // Rounding would put a product priced 0.4 on sale for nothing
    if (!Number.isInteger(minor)) throw new Error(`${currency} has no decimals: use a whole amount`)
    return minor
  }
  return { cents, fixedDiscount: cents }
}

const fromApi = (currency: string): Convert => ({
  cents: (n) => (n * 100) / minorPerUnit(currency),
  // In the shop currency, as create_discount_draft takes it: nothing in the name says "Cents"
  fixedDiscount: (n) => n / minorPerUnit(currency),
})

function convertMoney(value: unknown, currency: string, direction: (currency: string) => Convert): unknown {
  if (Array.isArray(value)) return value.map((v) => convertMoney(v, currency, direction))
  if (value === null || typeof value !== 'object') return value
  // An order keeps the currency it was paid in when the shop moves to another
  const own = 'currency' in value && typeof value.currency === 'string' ? value.currency : currency
  const { cents, fixedDiscount } = direction(own)
  const isFixedDiscount = 'type' in value && value.type === 'fixed_amount'
  const converted = Object.entries(value).map(([key, v]) => {
    if (typeof v !== 'number') return [key, convertMoney(v, own, direction)]
    if (key.endsWith('Cents')) return [key, cents(v)]
    return [key, isFixedDiscount && key === 'value' ? fixedDiscount(v) : v]
  })
  return Object.fromEntries(converted)
}

type Row = Record<string, unknown>
const isRow = (value: unknown): value is Row => value !== null && typeof value === 'object' && !Array.isArray(value)

/** The tools read some fields under another name than the API gives them: an item's price, the buyer, the description */
function withToolNames(value: unknown) {
  if (!isRow(value)) return value
  const row = { ...value }
  if (Array.isArray(row.items))
    row.items = row.items.map((item) =>
      item?.unitPriceCents === undefined ? item : { ...item, priceCents: item.unitPriceCents },
    )
  if (isRow(row.customer)) row.customerName ??= row.customer.name
  if (row.descriptionHtml) row.description = row.descriptionHtml
  return row
}

// Some tools pass on whole rows. Assistant directories allow only what answers the question
const INTERNAL = ['shopId', 'userId', 'externalId', 'notifyCustomer', 'metadata', 'taxId']

function withoutInternals(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutInternals)
  if (value === null || typeof value !== 'object') return value
  const kept = Object.entries(value).filter(([key]) => !INTERNAL.includes(key))
  // The merchant names custom fields, so one may share a name with ours
  return Object.fromEntries(kept.map(([key, v]) => [key, key === 'customFields' ? v : withoutInternals(v)]))
}

export const inCents = (api: ShopnexClient, currency: string): ShopnexClient => ({
  get: async <T>(path: string, query?: Parameters<ShopnexClient['get']>[1]) =>
    withToolNames(convertMoney(withoutInternals(await api.get(path, query)), currency, fromApi)) as T,
  send: async <T>(method: Parameters<ShopnexClient['send']>[0], path: string, body?: unknown) =>
    convertMoney(await api.send(method, path, convertMoney(body, currency, toApi)), currency, fromApi) as T,
})
