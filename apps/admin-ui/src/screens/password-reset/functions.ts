import { getRequest } from '@tanstack/react-start/server'
import { z } from 'zod'
import { clientIp, takeRate } from '@shopnex/auth'
import { createLogger } from '@shopnex/log'
import { publicFn } from '@/lib/server-fn'
import { sendResetLink } from './send-link'

const log = createLogger('password-reset')
const HOUR_MS = 60 * 60_000

export const forgotInput = z.object({ email: z.string().trim().toLowerCase().pipe(z.email('Enter an email address')) })

// Public: whoever forgot their password is not signed in. It answers the same, and as fast, whether or not the address
// has an account: the limits count every address, and the rest happens after the answer.
export const requestReset = publicFn({ method: 'POST' })
  .validator(forgotInput)
  .handler(async ({ data: { email } }) => {
    const ip = clientIp(getRequest().headers)
    const waits = [
      ip && (await takeRate(`password-reset:ip:${ip}`, 10, HOUR_MS)),
      await takeRate(`password-reset:email:${email}`, 3, HOUR_MS),
    ]
    if (waits.some(Boolean)) throw new Error('Too many requests. Try again later.')
    void sendResetLink(email).catch((error: unknown) => log.error({ err: error }, 'could not send a reset link'))
  })
