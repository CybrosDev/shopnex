import { getRequest } from '@tanstack/react-start/server'
import { auth } from '@shopnex/auth'
import { publicFn } from '@/lib/server-fn'
import { setPasswordInput } from './profile.schema'

const RECENT_SIGN_IN_MS = 10 * 60_000

// Public because any staff role may do this for themselves: the handler checks the session, and Better Auth refuses
// when the account already has a password. There is no current password to ask for, so a recent sign-in stands in for it:
// otherwise an unlocked computer or a stolen session could be turned into a lasting login.
export const setPassword = publicFn({ method: 'POST' })
  .validator(setPasswordInput)
  .handler(async ({ data: { newPassword } }) => {
    const { headers } = getRequest()
    const current = await auth.api.getSession({ headers })
    if (!current) throw new Error('Sign in first')
    if (Date.now() - current.session.createdAt.getTime() > RECENT_SIGN_IN_MS)
      throw new Error('To set a password, sign out, sign in again and do this within 10 minutes.')
    await auth.api.setPassword({ body: { newPassword }, headers })
  })
