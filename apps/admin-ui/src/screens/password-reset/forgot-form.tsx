import { Link } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { FormError, TextField, useZodForm } from '@/components/admin/form'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldDescription, FieldGroup } from '@/components/ui/field'
import { forgotInput } from './forgot.schema'
import { requestReset } from './functions'

export function ForgotForm() {
  const [sent, setSent] = useState(false)
  // Until the page is interactive the field is locked: what is typed before that would be lost
  const [ready, setReady] = useState(false)
  useEffect(() => setReady(true), [])
  const form = useZodForm(forgotInput, { defaultValues: { email: '' } })

  const onSubmit = form.handleSubmit(async (data) => {
    try {
      await requestReset({ data })
      setSent(true)
    } catch (error) {
      form.setError('root', { message: error instanceof Error ? error.message : 'Could not send the link. Try again.' })
    }
  })

  const { isSubmitting } = form.formState
  const back = (
    <FieldDescription className="text-center">
      <Link to="/admin/login">Back to login</Link>
    </FieldDescription>
  )
  return (
    <Card>
      <CardHeader>
        <CardTitle>{sent ? 'Check your email' : 'Forgot your password?'}</CardTitle>
        <CardDescription role={sent ? 'status' : undefined}>
          {sent
            ? 'If an account uses this address, we sent a link to set a new password. It works for one hour. If it does not arrive, check your spam folder.'
            : 'Enter the email you sign in with. We will send you a link to set a new password.'}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {sent ? (
          back
        ) : (
          <form onSubmit={onSubmit} noValidate>
            <FieldGroup>
              <TextField
                control={form.control}
                name="email"
                label="Email"
                type="email"
                autoComplete="email"
                disabled={!ready}
              />
              <FormError form={form} />
              <Field>
                <Button type="submit" disabled={isSubmitting || !ready}>
                  {isSubmitting ? 'Sending…' : 'Send link'}
                </Button>
              </Field>
              {back}
            </FieldGroup>
          </form>
        )}
      </CardContent>
    </Card>
  )
}
