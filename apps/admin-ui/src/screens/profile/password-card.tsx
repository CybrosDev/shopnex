import { useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { authClient } from '@shopnex/auth/client'
import { MIN_PASSWORD } from '@shopnex/auth/contract'
import { CheckboxField, FormError, TextField, useZodForm } from '@/components/admin/form'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldGroup } from '@/components/ui/field'
import { Skeleton } from '@/components/ui/skeleton'
import { accountsQuery } from './accounts-query'
import { authResult } from './auth-result'
import { passwordInput } from './profile.schema'
import { SetPasswordForm } from './set-password-form'

export function PasswordCard({ userId }: { userId: string }) {
  const password = useQuery({
    ...accountsQuery(userId),
    select: (accounts) => accounts.some((account) => account.providerId === 'credential'),
  })
  return (
    <Card>
      <CardHeader>
        <CardTitle>Password</CardTitle>
        <CardDescription>
          {password.data === false
            ? 'You have no password yet. Set one to also sign in with your email.'
            : 'Change the password you sign in with.'}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {/* Data first: a failed refetch must not take away a half-filled form */}
        {password.data ? (
          <PasswordForm />
        ) : password.data === false ? (
          <SetPasswordForm userId={userId} />
        ) : password.error ? (
          <p className="text-sm text-destructive">{password.error.message}</p>
        ) : (
          <Skeleton className="h-40 w-full" />
        )}
      </CardContent>
    </Card>
  )
}

function PasswordForm() {
  const form = useZodForm(passwordInput, {
    defaultValues: { currentPassword: '', newPassword: '', confirmPassword: '', revokeOtherSessions: true },
  })

  const onSubmit = form.handleSubmit(async ({ currentPassword, newPassword, revokeOtherSessions }) => {
    const { error } = await authResult(authClient.changePassword({ currentPassword, newPassword }))
    if (error?.code === 'INVALID_PASSWORD') {
      form.setError('currentPassword', { message: 'That is not your current password' }, { shouldFocus: true })
      return
    }
    if (error) {
      form.setError('root', { message: error.message ?? 'Could not change your password' })
      return
    }
    form.reset()
    // Not changePassword's own option: it replaces this session too, which loses the shop it has open
    if (revokeOtherSessions && (await authResult(authClient.revokeOtherSessions())).error) {
      toast.error('Password changed, but your other devices are still signed in')
      return
    }
    toast.success('Password changed')
  })

  const { isSubmitting } = form.formState
  return (
    <form onSubmit={onSubmit} noValidate>
      <FieldGroup>
        <TextField
          control={form.control}
          name="currentPassword"
          label="Current password"
          type="password"
          autoComplete="current-password"
        />
        <TextField
          control={form.control}
          name="newPassword"
          label="New password"
          type="password"
          autoComplete="new-password"
          description={`At least ${MIN_PASSWORD} characters.`}
        />
        <TextField
          control={form.control}
          name="confirmPassword"
          label="Confirm new password"
          type="password"
          autoComplete="new-password"
        />
        <CheckboxField control={form.control} name="revokeOtherSessions" label="Sign out my other devices" />
        <FormError form={form} />
        <Field orientation="horizontal" className="justify-end">
          <Button type="submit" disabled={isSubmitting}>
            {isSubmitting ? 'Changing…' : 'Change password'}
          </Button>
        </Field>
      </FieldGroup>
    </form>
  )
}
