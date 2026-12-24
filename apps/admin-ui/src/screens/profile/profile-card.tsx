import { useRouter } from '@tanstack/react-router'
import { useId } from 'react'
import { toast } from 'sonner'
import { authClient } from '@shopnex/auth/client'
import { FormError, TextField, useZodForm } from '@/components/admin/form'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { clearAdminContext } from '@/lib/admin-context'
import { authResult } from './auth-result'
import { profileInput } from './profile.schema'

export function ProfileCard({ user }: { user: { name: string; email: string } }) {
  const router = useRouter()
  const emailId = useId()
  const form = useZodForm(profileInput, { defaultValues: { name: user.name } })

  const onSubmit = form.handleSubmit(async ({ name }) => {
    const { error } = await authResult(authClient.updateUser({ name }))
    if (error) {
      form.setError('root', { message: error.message ?? 'Could not save your profile' })
      return
    }
    form.reset({ name })
    toast.success('Profile saved')
    // The sidebar shows the name from the admin context
    clearAdminContext(router)
    await router.invalidate()
  })

  const { isSubmitting, isDirty } = form.formState
  return (
    <Card>
      <CardHeader>
        <CardTitle>Your details</CardTitle>
        <CardDescription>Your name as the rest of the staff sees it.</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={onSubmit} noValidate>
          <FieldGroup>
            <TextField control={form.control} name="name" label="Name" autoComplete="name" required />
            <Field>
              <FieldLabel htmlFor={emailId}>Email</FieldLabel>
              <Input id={emailId} type="email" value={user.email} disabled />
              <FieldDescription>You sign in with this address. It can't be changed here.</FieldDescription>
            </Field>
            <FormError form={form} />
            <Field orientation="horizontal" className="justify-end">
              <Button type="submit" disabled={isSubmitting || !isDirty}>
                {isSubmitting ? 'Saving…' : 'Save'}
              </Button>
            </Field>
          </FieldGroup>
        </form>
      </CardContent>
    </Card>
  )
}
