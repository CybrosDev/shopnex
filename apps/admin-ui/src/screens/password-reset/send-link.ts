// The emailed link that sets a new password. Better Auth keeps the token and changes the password (/reset-password);
// this makes the token and emails it. Always from the platform's email, never a shop's: whoever holds the link can take
// over the account, and whoever set up a shop's mail server (a former admin, too) can read what it sends.
import { randomBytes } from 'node:crypto'
import { auth, takeRate } from '@shopnex/auth'
import { EmailError, sendPlatformEmail } from '@shopnex/email'
import { createLogger } from '@shopnex/log'

const log = createLogger('password-reset')
const HOUR_MS = 60 * 60_000

/** Counts a request for a link: false over 10 an hour for one visitor, or 3 for one address (known or not) */
export async function takeRequest(email: string, ip: string | null) {
  // The visitor first: once over their own limit they must not use up other people's
  if (ip && (await takeRate(`password-reset:ip:${ip}`, 10, HOUR_MS))) return false
  return !(await takeRate(`password-reset:email:${email}`, 3, HOUR_MS))
}

/** What to log about a failure. A database error's message lists the query's values, and one of them is the token. */
export function reasonOf(error: unknown) {
  if (error instanceof EmailError) return error.message
  if (!(error instanceof Error)) return 'unknown'
  return `${error.name} ${(error.cause as { code?: string } | undefined)?.code ?? ''}`.trim()
}

/** Emails a link to whoever has this address; does nothing when nobody does */
export async function sendResetLink(address: string) {
  // Never from the request: its host is whatever the visitor sent
  const origin = process.env.APP_URL?.replace(/\/$/, '')
  if (!origin) {
    log.error('APP_URL is not set, so password reset links cannot be sent')
    return
  }
  const { adapter, internalAdapter } = await auth.$context
  const found = await internalAdapter.findUserByEmail(address.trim().toLowerCase())
  if (!found) return
  const { id, email } = found.user

  // A new link cancels the ones before it
  await adapter.deleteMany({
    model: 'verification',
    where: [
      { field: 'value', value: id },
      { field: 'identifier', operator: 'starts_with', value: 'reset-password:' },
    ],
  })
  const token = randomBytes(32).toString('base64url')
  await internalAdapter.createVerificationValue({
    identifier: `reset-password:${token}`,
    value: id,
    expiresAt: new Date(Date.now() + HOUR_MS),
  })

  await sendPlatformEmail({
    to: email,
    subject: 'Reset your GetStore password',
    // After # the token stays in the browser: it is in no server's or proxy's log
    text: `Someone asked to reset the password of your GetStore account.

Set a new password: ${origin}/admin/reset-password#token=${token}

The link works once, for one hour. If this wasn't you, ignore this email: your password stays the same.
`,
  })
}
