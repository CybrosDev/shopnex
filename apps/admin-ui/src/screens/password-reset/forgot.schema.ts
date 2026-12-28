import { z } from 'zod'

export const forgotInput = z.object({ email: z.string().trim().toLowerCase().pipe(z.email('Enter an email address')) })
