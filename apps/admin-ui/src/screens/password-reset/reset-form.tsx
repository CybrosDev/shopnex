import { Link, useNavigate, useRouter } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { authClient } from '@shopnex/auth/client'
import { MIN_PASSWORD } from '@shopnex/auth/contract'
import { FormError, TextField, useZodForm } from '@/components/admin/form'
import { Button, buttonVariants } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldDescription, FieldGroup } from '@/components/ui/field'
import { clearAdminContext } from '@/lib/admin-context'
import { authResult } from '../profile/auth-result'
import { setPasswordInput } from '../profile/profile.schema'

export function ResetForm() {
  const navigate = useNavigate()
  const router = useRouter()
  // The token comes after # in the link, which only the browser sees: null until read, empty when there is none
  const [token, setToken] = useState<string | null>(null)
  const form = useZodForm(setPasswordInput, { defaultValues: { newPassword: '', confirmPassword: '' } })

  useEffect(() => {
    const read = () => {
      const found = new URLSearchParams(window.location.hash.slice(1)).get('token')
      // React runs this twice in development, and the second time the hash is gone
      setToken((current) => found ?? current ?? '')
      // Out of the address bar and the history
      if (found) window.history.replaceState(window.history.state, '', window.location.pathname)
    }
    read()
    // Another link opened in this tab changes only the hash, which does not load the page again
    window.addEventListener('hashchange', read)
    return () => window.removeEventListener('hashchange', read)
  }, [])

  const onSubmit = form.handleSubmit(async ({ newPassword }) => {
    const { error } = await authResult(authClient.resetPassword({ newPassword, token: token ?? '' }))
    if (error?.code === 'INVALID_TOKEN') {
      setToken('')
      return
    }
    if (error) {
      form.setError('root', { message: error.message ?? 'Could not set your password. Try again.' })
      return
    }
    // Every session has ended, this browser's too: forget who was signed in
    clearAdminContext(router)
    toast.success('Password changed. Sign in with your new password.')
    await navigate({ to: '/admin/login', replace: true })
  })

  if (token === '')
    return (
      <Card>
        <CardHeader>
          <CardTitle>This link does not work any more</CardTitle>
          <CardDescription>
            A link works once, for one hour, and a newer one replaces it. If you only reloaded this page, open the link
            in your email again.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Field>
            <Link to="/admin/forgot-password" data-slot="button" className={buttonVariants()}>
              Get a new link
            </Link>
          </Field>
        </CardContent>
      </Card>
    )

  const { isSubmitting } = form.formState
  return (
    <Card>
      <CardHeader>
        <CardTitle>Set a new password</CardTitle>
        <CardDescription>You will be signed out on every device, then sign in with the new password.</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={onSubmit} noValidate>
          <FieldGroup>
            <TextField
              control={form.control}
              name="newPassword"
              label="New password"
              type="password"
              autoComplete="new-password"
              disabled={token === null}
              description={`At least ${MIN_PASSWORD} characters.`}
            />
            <TextField
              control={form.control}
              name="confirmPassword"
              label="Confirm new password"
              type="password"
              autoComplete="new-password"
              disabled={token === null}
            />
            <FormError form={form} />
            <Field>
              <Button type="submit" disabled={isSubmitting || token === null}>
                {isSubmitting ? 'Setting…' : 'Set password'}
              </Button>
            </Field>
            <FieldDescription className="text-center">
              <Link to="/admin/login">Back to login</Link>
            </FieldDescription>
          </FieldGroup>
        </form>
      </CardContent>
    </Card>
  )
}
