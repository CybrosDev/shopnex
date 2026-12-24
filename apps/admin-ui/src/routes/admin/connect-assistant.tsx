import { createFileRoute } from '@tanstack/react-router'
import { isShopManager } from '@/lib/admin-access'
import { ConnectPage } from '@/screens/assistants/connect-page'
import { loadConnectRequest } from '@/screens/assistants/functions'

export const Route = createFileRoute('/admin/connect-assistant')({
  // No other site may show this page in a frame and trick the owner into pressing Allow
  headers: () => ({ 'Content-Security-Policy': "frame-ancestors 'none'", 'X-Frame-Options': 'DENY' }),
  validateSearch: ({ request }: Record<string, unknown>) => ({ request: typeof request === 'string' ? request : '' }),
  loaderDeps: ({ search }) => search,
  loader: async ({ context, deps }) => {
    const canConnect = isShopManager(context.access.tenant)
    return { canConnect, request: canConnect ? await loadConnectRequest({ data: deps.request }) : null }
  },
  component: ConnectAssistantPage,
})

function ConnectAssistantPage() {
  return <ConnectPage {...Route.useLoaderData()} packed={Route.useSearch().request} />
}
