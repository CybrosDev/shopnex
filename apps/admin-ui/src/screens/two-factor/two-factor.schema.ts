import { z } from 'zod'

export const passwordInput = z.object({ password: z.string().min(1, 'Enter your password') })

// Apps show the code as "123 456"
const totp = z
  .string()
  .transform((value) => value.replace(/\s/g, ''))
  .pipe(z.string().regex(/^\d{6}$/, 'Enter the 6 digits your app shows'))

export const totpInput = z.object({ code: totp })
export const loginTotpInput = z.object({ code: totp, trustDevice: z.boolean() })
export const loginBackupInput = z.object({
  code: z.string().trim().min(1, 'Enter one of your backup codes'),
  trustDevice: z.boolean(),
})
