// The emailed link that sets a new password. Better Auth keeps the token and changes the password (/reset-password);
// this makes the token and decides which email sends it. Whoever holds the link can take over the account.
import { randomBytes } from 'node:crypto'
import { auth, isSuperAdmin, takeRate } from '@shopnex/auth'
import { db } from '@shopnex/db'
import { EmailError, emailService, sendPlatformEmail } from '@shopnex/email'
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

type Member = { organizationId: string; userId: string; role: string }
const members = async (field: keyof Member, value: string) =>
  (await auth.$context).adapter.findMany<Member>({ model: 'member', where: [{ field, value }] })

/**
 * The shop whose own email may send this person's link, or null for the platform's. Whoever runs the sending server can
 * read the link, and a shop's owners and admins choose that server. So it must not give any of them more than they have:
 * the person is in this shop only, and nobody else of equal or lower rank can change its email settings.
 */
export async function senderShop(user: { id: string; role?: string | null }) {
  if (isSuperAdmin(user)) return null
  const [mine, ...others] = await members('userId', user.id)
  if (!mine || others.length) return null
  if (mine.role === 'member') return mine.organizationId
  // ponytail: the adapter returns at most 100 rows; a shop with more staff than that uses the platform email
  const staff = await members('organizationId', mine.organizationId)
  if (staff.length >= 100) return null
  const rivals = staff.filter(
    (m) => m.userId !== user.id && (m.role === 'admin' || (m.role === 'owner' && mine.role === 'owner')),
  )
  return rivals.length ? null : mine.organizationId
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
  const { id, email, role } = found.user as typeof found.user & { role?: string | null }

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

  const message = {
    to: email,
    subject: 'Reset your GetStore password',
    // After # the token stays in the browser: it is in no server's or proxy's log
    text: `Someone asked to reset the password of your GetStore account.

Set a new password: ${origin}/admin/reset-password#token=${token}

The link works once, for one hour. If this wasn't you, ignore this email: your password stays the same.
`,
  }
  const shopId = await senderShop({ id, role })
  if (shopId) {
    try {
      if ((await emailService.send(shopId, message, db)).sent) return
    } catch (error) {
      log.warn({ reason: reasonOf(error), shopId }, "the shop's email failed, using the platform's")
    }
  }
  await sendPlatformEmail(message)
}
