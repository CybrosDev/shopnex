import type { QueryClient } from '@tanstack/react-query'
import type { AdminTenant } from '@shopnex/tenancy'
import { shopAddressQuery } from './address-field'

// Import comes before naming: it fills in the name
const OPEN_PAGES = new Set(['/admin/welcome', '/admin/import'])

/** The welcome page, when the owner still has to name the shop and choose its address. It leads back to `location` after. */
export async function welcomeFirst(
  queryClient: QueryClient,
  tenant: AdminTenant | null,
  location: { pathname: string; searchStr: string },
) {
  const path = location.pathname.replace(/\/$/, '')
  if (tenant?.role !== 'owner' || tenant.superAdmin || OPEN_PAGES.has(path)) return null
  const address = await queryClient.query({
    ...shopAddressQuery,
    // By shop: another user may sign in without a page load
    queryKey: [...shopAddressQuery.queryKey, 'onboarding', tenant.shop.id],
    // Once done it stays done
    staleTime: ({ state }) => (state.data?.mustChoose ? 0 : Infinity),
  })
  if (!address?.mustChoose) return null
  if (path === '/admin') return '/admin/welcome'
  return `/admin/welcome?${new URLSearchParams({ next: `${location.pathname}${location.searchStr}` })}`
}
