import { z } from 'zod'
import { MIN_PASSWORD, setupInput } from '@shopnex/auth/contract'

export const profileInput = z.object({ name: z.string().trim().min(1, 'Enter your name').max(100) })

const newPassword = z.object({
  // The sign-up rule, with a message for people instead of Zod's own
  newPassword: z.string().refine((value) => setupInput.shape.password.safeParse(value).success, {
    error: ({ input }) =>
      String(input).length < MIN_PASSWORD ? `Use at least ${MIN_PASSWORD} characters` : 'That password is too long',
  }),
  confirmPassword: z.string(),
})
const matches = (v: z.infer<typeof newPassword>) => v.newPassword === v.confirmPassword
const mismatch = { path: ['confirmPassword'], message: 'The passwords do not match' }

export const setPasswordInput = newPassword.refine(matches, mismatch)

export const passwordInput = newPassword
  .extend({
    currentPassword: z.string().min(1, 'Enter your current password'),
    revokeOtherSessions: z.boolean(),
  })
  .refine(matches, mismatch)
