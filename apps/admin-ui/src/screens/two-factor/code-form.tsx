import { Link, useNavigate, useRouter } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { twoFactorAuth } from '@shopnex/auth/two-factor-client'
import { CheckboxField, FormError, TextField, useZodForm } from '@/components/admin/form'
import { Button, buttonVariants } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldDescription, FieldGroup } from '@/components/ui/field'
import { clearAdminContext } from '@/lib/admin-context'
import { safeNext } from '../auth/login-form'
import { authResult } from '../profile/auth-result'
import { LOGIN_OVER, twoFactorError } from './errors'
import { loginBackupInput, loginTotpInput } from './two-factor.schema'

/** The second step of a login: the password was right, now a code */
export function CodeForm({ next }: { next?: string }) {
  const [backup, setBackup] = useState(false)
  const [over, setOver] = useState(false)

  if (over)
    return (
      <Card>
        <CardHeader>
          <CardTitle>Log in again</CardTitle>
          <CardDescription role="status">
            This login took too long or had too many wrong codes. Enter your password again to get a new try.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Field>
            <Link to="/admin/login" search={{ next }} data-slot="button" className={buttonVariants()}>
              Back to login
            </Link>
          </Field>
        </CardContent>
      </Card>
    )

  return (
    <Card>
      <CardHeader>
        <CardTitle>{backup ? 'Enter a backup code' : 'Enter your code'}</CardTitle>
        <CardDescription>
          {backup
            ? 'Use one of the codes you saved when you turned on two-factor login. Each one works once.'
            : 'Open your authenticator app and enter the 6-digit code for GetStore.'}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {/* A new form for each kind, so an error or a half-typed code does not carry over */}
        <Fields key={String(backup)} backup={backup} next={next} onOver={() => setOver(true)} />
        <FieldDescription className="mt-6! text-center">
          <button type="button" className="underline underline-offset-4" onClick={() => setBackup(!backup)}>
            {backup ? 'Use your authenticator app' : 'Use a backup code'}
          </button>
          {' · '}
          <Link to="/admin/login" search={{ next }}>
            Back to login
          </Link>
        </FieldDescription>
      </CardContent>
    </Card>
  )
}

function Fields({ backup, next, onOver }: { backup: boolean; next?: string; onOver: () => void }) {
  const navigate = useNavigate()
  const router = useRouter()
  // Until the page is interactive the field is locked: what is typed before that would be lost
  const [ready, setReady] = useState(false)
  useEffect(() => setReady(true), [])
  const form = useZodForm(backup ? loginBackupInput : loginTotpInput, {
    defaultValues: { code: '', trustDevice: false },
  })

  const onSubmit = form.handleSubmit(async (input) => {
    const { error } = await authResult(backup ? twoFactorAuth.verifyBackupCode(input) : twoFactorAuth.verifyTotp(input))
    if (error?.code && LOGIN_OVER.includes(error.code)) return onOver()
    if (error) {
      form.setError('code', { message: twoFactorError(error) }, { shouldFocus: true })
      return
    }
    clearAdminContext(router)
    await navigate({ href: safeNext(next), replace: true })
    await router.invalidate()
  })

  const { isSubmitting } = form.formState
  return (
    <form onSubmit={onSubmit} noValidate>
      <FieldGroup>
        <TextField
          control={form.control}
          name="code"
          label={backup ? 'Backup code' : 'Code'}
          autoComplete={backup ? 'off' : 'one-time-code'}
          inputMode={backup ? undefined : 'numeric'}
          disabled={!ready}
        />
        <CheckboxField control={form.control} name="trustDevice" label="Trust this device for 30 days" />
        <FormError form={form} />
        <Field>
          <Button type="submit" disabled={isSubmitting || !ready}>
            {isSubmitting ? 'Logging in…' : 'Log in'}
          </Button>
        </Field>
      </FieldGroup>
    </form>
  )
}
