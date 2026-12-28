// The platform's own email, set in the environment: used for password reset links a shop's email may not send.
import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import * as fx from './fixtures'

const { behavior, received } = fx
const { EmailError, sendPlatformEmail } = await import('../src')

const message = { to: 'someone@example.test', subject: 'Hello', text: 'Hi' }

before(fx.startSmtp)
beforeEach(() => {
  fx.resetSmtp()
  process.env.PLATFORM_SMTP_HOST = '127.0.0.1'
  process.env.PLATFORM_SMTP_PORT = String(fx.smtpPort)
  process.env.PLATFORM_EMAIL_FROM = 'no-reply@example.test'
})
after(fx.stopSmtp)

test('not set up: nothing is sent', async () => {
  // A docker compose variable that is not set is an empty string
  process.env.PLATFORM_SMTP_HOST = ''
  assert.deepEqual(await sendPlatformEmail(message), { sent: false })
  assert.equal(received.length, 0)
})

test('sends from PLATFORM_EMAIL_FROM', async () => {
  assert.deepEqual(await sendPlatformEmail(message), { sent: true })
  assert.equal(received[0]?.from, 'no-reply@example.test')
  assert.deepEqual(received[0]?.to, ['someone@example.test'])
})

test('a server that refuses throws EMAIL_FAILED', async () => {
  behavior.rejectRecipients = true
  await assert.rejects(sendPlatformEmail(message), (e) => e instanceof EmailError && e.code === 'EMAIL_FAILED')
})

test('a login is never sent to a server without encryption', async () => {
  process.env.PLATFORM_SMTP_USERNAME = 'login'
  process.env.PLATFORM_SMTP_PASSWORD = 'secret'
  try {
    await assert.rejects(sendPlatformEmail(message), (e) => e instanceof EmailError && e.code === 'EMAIL_FAILED')
    assert.equal(received.length, 0)
  } finally {
    delete process.env.PLATFORM_SMTP_USERNAME
    delete process.env.PLATFORM_SMTP_PASSWORD
  }
})
