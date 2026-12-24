import { z } from 'zod'
import { setupInput } from '@shopnex/auth/contract'

export const profileInput = z.object({ name: z.string().trim().min(1, 'Enter your name').max(100) })

export const passwordInput = z
  .object({
    currentPassword: z.string().min(1, 'Enter your current password'),
    newPassword: setupInput.shape.password,
    confirmPassword: z.string(),
    revokeOtherSessions: z.boolean(),
  })
  .refine((v) => v.newPassword === v.confirmPassword, {
    path: ['confirmPassword'],
    message: 'The passwords do not match',
  })
