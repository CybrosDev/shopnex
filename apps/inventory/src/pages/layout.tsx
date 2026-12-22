import { raw } from 'hono/html'
import type { PropsWithChildren } from 'hono/jsx'
import { Page } from '@shopnex/app/ui'
import { text } from '../text'

// Tabs of later parts (purchase-orders, suppliers, reports) are added here when their pages exist
const TABS = [
  { id: 'overview', href: '/' },
  { id: 'stock', href: '/stock' },
  { id: 'settings', href: '/settings' },
] as const
export type Tab = (typeof TABS)[number]['id']

export function Layout({ tab, title, children }: PropsWithChildren<{ tab: Tab; title: string }>) {
  return (
    <Page title={title} subtitle={text[tab].subtitle}>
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
