import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { MIN_PASSWORD } from '@shopnex/auth/contract'
import { FormError, TextField, useZodForm } from '@/components/admin/form'
import { Button } from '@/components/ui/button'
import { Field, FieldGroup } from '@/components/ui/field'
import { accountsQuery } from './accounts-query'
import { setPassword } from './functions'
import { setPasswordInput } from './profile.schema'

/** For someone who signed up with a provider and has no password yet */
export function SetPasswordForm({ userId }: { userId: string }) {
  const queryClient = useQueryClient()
  const form = useZodForm(setPasswordInput, { defaultValues: { newPassword: '', confirmPassword: '' } })

  const onSubmit = form.handleSubmit(async (data) => {
    try {
      await setPassword({ data })
    } catch (error) {
      form.setError('root', { message: error instanceof Error ? error.message : 'Could not set your password' })
      return
    }
    toast.success('Password set')
    // The card then shows the change password form
    await queryClient.invalidateQueries({ queryKey: accountsQuery(userId).queryKey })
  })

  const { isSubmitting } = form.formState
  return (
    <form onSubmit={onSubmit} noValidate>
      <FieldGroup>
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
        <FormError form={form} />
        <Field orientation="horizontal" className="justify-end">
          <Button type="submit" disabled={isSubmitting}>
            {isSubmitting ? 'Setting…' : 'Set password'}
          </Button>
        </Field>
      </FieldGroup>
    </form>
  )
}
