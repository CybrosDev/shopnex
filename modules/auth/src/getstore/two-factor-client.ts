import { createAuthClient } from 'better-auth/react'
import { twoFactorClient } from 'better-auth/client/plugins'

/** The auth client's two-factor calls. A client of its own, so upstream's client.ts stays as it is. */
export const twoFactorAuth = createAuthClient({ plugins: [twoFactorClient()] }).twoFactor
