import { createFileRoute } from '@tanstack/react-router'
import { PageHeader } from '@/components/admin/page-header'
import { PasswordCard } from '@/screens/profile/password-card'
import { ProfileCard } from '@/screens/profile/profile-card'

export const Route = createFileRoute('/admin/profile')({ component: ProfilePage })
function ProfilePage() {
  const { session } = Route.useRouteContext().access
  if (!session) return null
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <PageHeader title="My profile" />
      <ProfileCard user={session.user} />
      <PasswordCard />
    </div>
  )
}
