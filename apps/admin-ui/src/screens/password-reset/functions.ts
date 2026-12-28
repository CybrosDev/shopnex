import { getRequest } from '@tanstack/react-start/server'
import { clientIp } from '@shopnex/auth'
import { createLogger } from '@shopnex/log'
import { publicFn } from '@/lib/server-fn'
import { forgotInput } from './forgot.schema'
import { reasonOf, sendResetLink, takeRequest } from './send-link'

const log = createLogger('password-reset')

// Public: whoever forgot their password is not signed in. It answers the same, and as fast, whether or not the address
// has an account: the limits count every address, and the rest happens after the answer.
export const requestReset = publicFn({ method: 'POST' })
  .validator(forgotInput)
  .handler(async ({ data: { email } }) => {
    if (!(await takeRequest(email, clientIp(getRequest().headers))))
      throw new Error('Too many requests. Try again later.')
    void sendResetLink(email).catch((error: unknown) =>
      log.error({ reason: reasonOf(error) }, 'could not send a reset link'),
    )
  })
