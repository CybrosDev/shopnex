import { createFileRoute } from '@tanstack/react-router'
import { PageHeader } from '@/components/admin/page-header'
import { getSocialProviders } from '@/lib/session.functions'
import { ConnectedAccountsCard } from '@/screens/profile/connected-accounts-card'
import { PasswordCard } from '@/screens/profile/password-card'
import { ProfileCard } from '@/screens/profile/profile-card'
import { TwoFactorCard } from '@/screens/two-factor/two-factor-card'

export const Route = createFileRoute('/admin/profile')({
  validateSearch: (search: Record<string, unknown>): { error?: string } => ({
    error: typeof search.error === 'string' ? search.error : undefined,
  }),
  loader: () => getSocialProviders(),
  component: ProfilePage,
})

function ProfilePage() {
  const { session } = Route.useRouteContext().access
  const providers = Route.useLoaderData()
  const { error } = Route.useSearch()
  if (!session) return null
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <PageHeader title="My profile" />
      <ProfileCard user={session.user} />
      <PasswordCard userId={session.user.id} />
      <TwoFactorCard user={session.user} />
      <ConnectedAccountsCard providers={providers} user={session.user} error={error} />
    </div>
  )
}
