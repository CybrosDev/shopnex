import { useQuery } from '@tanstack/react-query'
import { useRouter } from '@tanstack/react-router'
import { useState } from 'react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { clearAdminContext } from '@/lib/admin-context'
import { accountsQuery } from '../profile/accounts-query'
import { TwoFactorDialog, type TwoFactorAction } from './two-factor-dialog'

const DONE: Record<TwoFactorAction, string> = {
  on: 'Two-factor login turned on',
  off: 'Two-factor login turned off',
  codes: 'New backup codes made. The old ones no longer work.',
}

export function TwoFactorCard({ user }: { user: { id: string; twoFactorEnabled?: boolean | null } }) {
  const router = useRouter()
  const [action, setAction] = useState<TwoFactorAction | null>(null)
  const password = useQuery({
    ...accountsQuery(user.id),
    select: (accounts) => accounts.some((account) => account.providerId === 'credential'),
  })
  const on = !!user.twoFactorEnabled

  async function finish(done: boolean) {
    setAction(null)
    if (!done || !action) return
    toast.success(DONE[action])
    clearAdminContext(router)
    await router.invalidate()
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          Two-factor login
          {on && <Badge variant="secondary">On</Badge>}
        </CardTitle>
        <CardDescription>
          {on
            ? 'After your password, we ask for a code from your authenticator app.'
            : 'Ask for a code from your phone after your password, so a stolen password is not enough to get in.'}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {on ? (
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" onClick={() => setAction('codes')}>
              Get new backup codes
            </Button>
            <Button variant="outline" onClick={() => setAction('off')}>
              Turn off
            </Button>
          </div>
        ) : password.data ? (
          <div className="flex justify-end">
            <Button onClick={() => setAction('on')}>Turn on</Button>
          </div>
        ) : password.data === false ? (
          <p className="text-sm text-muted-foreground">
            You sign in without a password, so turn on two-step verification in the account you sign in with instead.
          </p>
        ) : password.error ? (
          <p className="text-sm text-destructive">{password.error.message}</p>
        ) : (
          <Skeleton className="h-9 w-full" />
        )}
        {action && <TwoFactorDialog action={action} onClose={(done) => void finish(done)} />}
      </CardContent>
    </Card>
  )
}
