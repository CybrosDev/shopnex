import { raw } from 'hono/html'
import type { PropsWithChildren } from 'hono/jsx'
import { Banner, Inline, Page, Text } from '@shopnex/app/ui'
import { formatMoney } from '@shopnex/storefront-sdk/money'
import { text } from '../text'

const TABS = [
  { id: 'overview', href: '/' },
  { id: 'stock', href: '/stock' },
  { id: 'purchaseOrders', href: '/purchase-orders' },
  { id: 'suppliers', href: '/suppliers' },
  { id: 'reports', href: '/reports' },
  { id: 'settings', href: '/settings' },
] as const
export type Tab = (typeof TABS)[number]['id']

// What the UI kit has no component for. Its variables, so that both themes work
const styles = `
.sx-page a:focus-visible, .inv-scroll:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
.sx-nav { flex-wrap: wrap; }
.sx-nav .sx-nav-tab { text-decoration: none; }
.inv-scroll { overflow-x: auto; }
.inv-table { width: 100%; border-collapse: collapse; }
.inv-table th, .inv-table td { padding: .625rem .75rem; text-align: left; vertical-align: top; border-bottom: 1px solid var(--border); }
.inv-table tbody tr:last-child > * { border-bottom: 0; }
.inv-table thead th { font-size: .75rem; font-weight: 500; color: var(--muted-fg); white-space: nowrap; }
.inv-table tbody th { font-weight: 500; }
.inv-table .inv-num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.inv-date { white-space: nowrap; }
.inv-note { display: block; font-size: .8rem; font-weight: 400; letter-spacing: 0; color: var(--muted-fg); }
.inv-stats { display: flex; flex-wrap: wrap; gap: 1rem 2rem; }
.inv-search { display: flex; flex-wrap: wrap; gap: .5rem; align-items: flex-end; }
.inv-search .sx-field { flex: 1 1 14rem; }
`

export function Layout({
  tab,
  title,
  subtitle = text[tab].subtitle,
  children,
}: PropsWithChildren<{ tab: Tab; title: string; subtitle?: string }>) {
  return (
    <Page title={title} subtitle={subtitle}>
      <style>{raw(styles)}</style>
      <nav class="sx-nav" aria-label={text.title}>
        {TABS.map((t) => (
          <a
            href={t.href}
            data-nav
            class="sx-nav-tab"
            aria-current={t.id === tab ? 'page' : undefined}
            aria-selected={String(t.id === tab)}
          >
            {text.tabs[t.id]}
          </a>
        ))}
      </nav>
      {children}
      <span
        hidden
        data-nav-texts
        data-download-failed={text.nav.downloadFailed}
        data-move-failed={text.nav.moveFailed}
        data-file-too-large={text.costs.tooLarge}
      />
      {raw('<script type="module" src="/nav.js"></script>')}
    </Page>
  )
}

/** Scrolls sideways on a narrow screen. `columns`: the header cells, numbers on the right */
export function Table({
  label,
  columns,
  children,
}: PropsWithChildren<{ label: string; columns: { label: string; number?: boolean }[] }>) {
  return (
    <div class="inv-scroll" role="region" aria-label={label} tabindex={0}>
      <table class="inv-table">
        <thead>
          <tr>
            {columns.map((c) => (
              <th scope="col" class={c.number ? 'inv-num' : undefined}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  )
}

/** A link to another page of the app that looks like a button */
export const LinkButton = ({ href, children }: PropsWithChildren<{ href: string }>) => (
  <a href={href} data-nav class="sx-btn sx-btn-secondary">
    {children}
  </a>
)

/** Where the reader is in a list of more than one page. `at`: the address of a page */
export const Pager = ({ page, pages, at }: { page: number; pages: number; at: (page: number) => string }) =>
  pages > 1 ? (
    <nav aria-label={text.stock.pages}>
      <Inline justify="between">
        <Text tone="subdued">{text.stock.page(page, pages)}</Text>
        <Inline>
          {page > 1 && <LinkButton href={at(page - 1)}>{text.stock.previous}</LinkButton>}
          {page < pages && <LinkButton href={at(page + 1)}>{text.stock.next}</LinkButton>}
        </Inline>
      </Inline>
    </nav>
  ) : null

export const NeedName = () => (
  <Banner tone="warning" title={text.needName}>
    <a href="/settings" data-nav>
      {text.openSettings}
    </a>
  </Banner>
)

/** A figure that costs are part of, with how many units have no known cost. `known` false: none of them has, so there is no figure */
export const Figure = ({
  known,
  unknownUnits,
  children,
}: PropsWithChildren<{ known: boolean; unknownUnits: number }>) => (
  <>
    {known && children}
    {unknownUnits > 0 && <span class="inv-note">{text.costs.unknownFor(unknownUnits)}</span>}
  </>
)

/** With costs that are typed: they are refused when the shop has another currency by the time they are sent */
export const CurrencyField = ({ currency }: { currency: string }) => (
  <input type="hidden" name="currency" value={currency} />
)

export type Item = { variantId: string; product: string | null; variant: string | null; sku: string | null }

/** "Blue T-shirt / M". The store calls the only variant of a product "Default Title" */
export const itemName = ({ product, variant }: Pick<Item, 'product' | 'variant'>): string =>
  [product ?? text.item.unknown, variant !== 'Default Title' && variant].filter(Boolean).join(' / ')

export const ItemLink = ({ item }: { item: Item }) => (
  <a href={`/stock/${encodeURIComponent(item.variantId)}`} data-nav>
    {itemName(item)}
  </a>
)

export const price = (amountMinor: number, currencyCode: string): string => formatMoney({ amountMinor, currencyCode })
export const number = (n: number): string => n.toLocaleString('en-US')
export const signed = (n: number): string => `${n > 0 ? '+' : ''}${number(n)}`

/** In the viewer's time zone. When we do not know it, in UTC, and it says so */
export const formatDate = (date: Date, zone?: string): string =>
  new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: zone ?? 'UTC',
    ...(!zone && { timeZoneName: 'short' }),
  }).format(date)
