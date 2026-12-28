// The platform's own email, for messages that must not go through a shop's server. Set by the operator in the environment
// (PLATFORM_SMTP_*, PLATFORM_EMAIL_FROM), so nobody can redirect it from the admin.
import nodemailer from 'nodemailer'
import type { EmailMessage } from '../email'
import { EmailError } from '../email.errors'
import { log } from '../log'

/** Sends from PLATFORM_EMAIL_FROM. When it is not set up nothing is sent, and `sent` is false. */
export async function sendPlatformEmail(email: EmailMessage) {
  const env = process.env
  const host = env.PLATFORM_SMTP_HOST
  const from = env.PLATFORM_EMAIL_FROM
  if (!host || !from) {
    log.warn(
      { subject: email.subject },
      'platform email is not set up (PLATFORM_SMTP_HOST, PLATFORM_EMAIL_FROM), not sent',
    )
    return { sent: false }
  }
  const port = Number(env.PLATFORM_SMTP_PORT || 587)
  const user = env.PLATFORM_SMTP_USERNAME
  // The rules of a shop's email (transportFor in ../email.ts): a login is never sent unencrypted
  const transport = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    requireTLS: port !== 465 && Boolean(user),
    auth: user ? { user, pass: env.PLATFORM_SMTP_PASSWORD ?? '' } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  })
  try {
    await transport.sendMail({ from, ...email })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new EmailError('EMAIL_FAILED', `Could not send "${email.subject}": ${reason}`)
  } finally {
    transport.close()
  }
  return { sent: true }
}
