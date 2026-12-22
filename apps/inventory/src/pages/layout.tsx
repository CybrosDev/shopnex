import { raw } from 'hono/html'
import type { PropsWithChildren } from 'hono/jsx'
import { Banner, Page } from '@shopnex/app/ui'
import { text } from '../text'

// Tabs of later parts (purchase-orders, suppliers, reports) are added here when their pages exist
const TABS = [
  { id: 'overview', href: '/' },
  { id: 'stock', href: '/stock' },
  { id: 'settings', href: '/settings' },
] as const
export type Tab = (typeof TABS)[number]['id']

// What the UI kit has no component for. Its variables, so that both themes work
const styles = `
.sx-page a:focus-visible, .inv-scroll:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
.sx-nav .sx-nav-tab { text-decoration: none; }
.inv-scroll { overflow-x: auto; }
.inv-table { width: 100%; border-collapse: collapse; }
.inv-table th, .inv-table td { padding: .625rem .75rem; text-align: left; vertical-align: top; border-bottom: 1px solid var(--border); }
.inv-table tbody tr:last-child > * { border-bottom: 0; }
.inv-table thead th { font-size: .75rem; font-weight: 500; color: var(--muted-fg); white-space: nowrap; }
.inv-table tbody th { font-weight: 500; }
.inv-table .inv-num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.inv-date { white-space: nowrap; }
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

export const NeedName = () => (
  <Banner tone="warning" title={text.needName}>
    <a href="/settings" data-nav>
      {text.openSettings}
    </a>
  </Banner>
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
