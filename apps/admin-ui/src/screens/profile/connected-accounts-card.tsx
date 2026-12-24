import { useMutation, useQuery } from '@tanstack/react-query'
import { authClient } from '@shopnex/auth/client'
import type { SocialProvider } from '@shopnex/auth/providers'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { accountsQuery } from './accounts-query'
import { authResult } from './auth-result'
import { connectErrorMessage } from './connect-errors'

const LABELS: Record<SocialProvider, string> = { google: 'Google', github: 'GitHub' }
const PROFILE_URL = '/admin/profile'

export function ConnectedAccountsCard({
  providers,
  user,
  error,
}: {
  providers: SocialProvider[]
  user: { id: string; email: string }
  /** The code the provider's redirect came back with */
  error?: string
}) {
  const accounts = useQuery(accountsQuery(user.id))
  const connect = useMutation({
    mutationFn: async (provider: SocialProvider) => {
      // Success redirects to the provider
      const { error } = await authResult(
        authClient.linkSocial({
          provider,
          callbackURL: PROFILE_URL,
          errorCallbackURL: PROFILE_URL,
          loginHint: user.email,
        }),
      )
      if (error) throw new Error(error.message ?? 'Could not start connecting')
    },
  })

  if (providers.length === 0) return null

  const message =
    connect.error?.message ?? (accounts.data ? error && connectErrorMessage(error) : accounts.error?.message)
  return (
    <Card>
      <CardHeader>
        <CardTitle>Connected accounts</CardTitle>
        <CardDescription>Connect an account that uses {user.email} to sign in with it.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {accounts.data ? (
          providers.map((provider) => (
            <div key={provider} className="flex items-center justify-between gap-4">
              <span className="text-sm font-medium">{LABELS[provider]}</span>
              {accounts.data.some((account) => account.providerId === provider) ? (
                <Badge variant="secondary">Connected</Badge>
              ) : (
                <Button variant="outline" disabled={connect.isPending} onClick={() => connect.mutate(provider)}>
                  Connect {LABELS[provider]}
                </Button>
              )}
            </div>
          ))
        ) : accounts.isPending ? (
          <Skeleton className="h-9 w-full" />
        ) : null}
        {message && (
          <p role="alert" className="text-sm text-destructive">
            {message}
          </p>
        )}
      </CardContent>
    </Card>
  )
}
