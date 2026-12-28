// Forgotten password: who sends the link, and what it does. Real SMTP servers on localhost, one for the shops and one
// for the platform, so a test can tell who sent it.
import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, test } from 'node:test'
import { smtpSink } from '../../../e2e/smtp-sink'

process.env.DATABASE_URL = 'pglite:memory'
process.env.SHOPNEX_SECRET = 'test-secret-test-secret-test-secret-0123'
process.env.APP_URL = 'http://localhost:3000'
delete process.env.TENANCY_MODE

const { db, prepareDatabase, requireEmbeddedDatabase } = await import('@shopnex/db')
requireEmbeddedDatabase()
const { shops } = await import('@shopnex/core/schema')
const { shopMembers } = await import('@shopnex/tenancy/schema')
const { emailSettings } = await import('@shopnex/email/schema')
const { auth, withSignUpAllowed } = await import('@shopnex/auth')
const { adapter, internalAdapter } = await auth.$context
const { reasonOf, sendResetLink, takeRequest } = await import('../src/screens/password-reset/send-link')

const OLD = 'old-password-123'
const NEW = 'new-password-456'
const shopMail = smtpSink()
const platformMail = smtpSink()
let shopPort = 0
let count = 0

before(async () => {
  await prepareDatabase()
  shopPort = await shopMail.start()
  process.env.PLATFORM_SMTP_HOST = '127.0.0.1'
  process.env.PLATFORM_SMTP_PORT = String(await platformMail.start())
  process.env.PLATFORM_EMAIL_FROM = 'no-reply@platform.test'
})
beforeEach(() => {
  shopMail.messages.length = 0
  platformMail.messages.length = 0
})
after(() => Promise.all([shopMail.stop(), platformMail.stop()]))

async function shop() {
  const id = `shop-${++count}`
  await db.insert(shops).values({ id, name: id, slug: id })
  await db.insert(emailSettings).values({
    shopId: id,
    active: true,
    config: {
      preset: 'other',
      host: '127.0.0.1',
      port: shopPort,
      username: '',
      fromName: '',
      fromEmail: 'hi@shop.test',
    },
  })
  return id
}
async function person(...memberships: [shopId: string, role: string][]) {
  const email = `person-${++count}@example.test`
  const made = await withSignUpAllowed(() => auth.api.signUpEmail({ body: { email, password: OLD, name: 'Person' } }))
  for (const [organizationId, role] of memberships)
    await db.insert(shopMembers).values({ id: `m-${++count}`, organizationId, userId: made.user.id, role })
  return { id: made.user.id, email }
}

// Undoes quoted-printable, which wraps long lines and writes = as =3D
const plain = (raw: string) => raw.replaceAll('=\r\n', '').replaceAll('=3D', '=')
const tokenIn = (raw: string | undefined) => {
  const link = /http:\/\/localhost:3000\/admin\/reset-password#token=([\w-]+)/.exec(plain(raw ?? ''))
  assert.ok(link, `no reset link in: ${raw}`)
  return link[1]!
}
const reset = (token: string, newPassword = NEW) => auth.api.resetPassword({ body: { token, newPassword } })
const signIn = (email: string, password: string) => auth.api.signInEmail({ body: { email, password } })

describe('sending', () => {
  test("the platform's email sends it, never the shop's: whoever set that server up could read the link", async () => {
    const owner = await person([await shop(), 'owner'])
    await sendResetLink(owner.email)
    tokenIn(platformMail.messages[0])
    assert.match(platformMail.messages[0]!, /^From: no-reply@platform\.test/m)
    assert.equal(shopMail.messages.length, 0)
  })
  test('an unknown address sends nothing', async () => {
    await sendResetLink('nobody@example.test')
    assert.equal(shopMail.messages.length + platformMail.messages.length, 0)
  })
  test('capitals and spaces around the address do not matter', async () => {
    const owner = await person()
    await sendResetLink(`  ${owner.email.toUpperCase()} `)
    tokenIn(platformMail.messages[0])
  })
})

describe('limits', () => {
  test('3 requests an hour for one address, from anywhere', async () => {
    const ask = (ip: string) => takeRequest('busy@example.test', ip)
    assert.deepEqual([await ask('1.1.1.1'), await ask('1.1.1.2'), await ask('1.1.1.3')], [true, true, true])
    assert.equal(await ask('1.1.1.4'), false)
    assert.equal(await ask('1.1.1.5'), false)
  })
  test('10 an hour for one visitor, who then cannot use up what other people have', async () => {
    for (let i = 0; i < 10; i++) assert.equal(await takeRequest(`visitor-${i}@example.test`, '2.2.2.2'), true)
    for (let i = 0; i < 3; i++) assert.equal(await takeRequest('victim@example.test', '2.2.2.2'), false)
    assert.equal(await takeRequest('victim@example.test', '3.3.3.3'), true)
  })
})

test('a database error is logged without its values: one of them is the token', () => {
  const error = new Error('Failed query: insert … params: reset-password:TOKEN', { cause: { code: '23505' } })
  assert.equal(reasonOf(error), 'Error 23505')
})

describe('the link', () => {
  test('works once, replaces the password and signs out every device', async () => {
    const owner = await person()
    assert.equal((await internalAdapter.listSessions(owner.id)).length, 1)
    await sendResetLink(owner.email)
    const token = tokenIn(platformMail.messages[0])
    await reset(token)
    assert.equal((await internalAdapter.listSessions(owner.id)).length, 0)
    await assert.rejects(signIn(owner.email, OLD))
    await signIn(owner.email, NEW)
    await assert.rejects(reset(token, 'third-password-789'), /invalid token/i)
  })
  test('a newer link cancels the older one', async () => {
    const owner = await person()
    await sendResetLink(owner.email)
    await sendResetLink(owner.email)
    await assert.rejects(reset(tokenIn(platformMail.messages[0])), /invalid token/i)
    await reset(tokenIn(platformMail.messages[1]))
  })
  test('lasts one hour', async () => {
    const owner = await person()
    await sendResetLink(owner.email)
    const where = [{ field: 'value', value: owner.id }]
    const row = await adapter.findOne<{ expiresAt: Date }>({ model: 'verification', where })
    const minutes = (row!.expiresAt.getTime() - Date.now()) / 60_000
    assert.ok(minutes > 59 && minutes <= 60, `${minutes} minutes`)
    await adapter.update({ model: 'verification', where, update: { expiresAt: new Date(Date.now() - 1000) } })
    await assert.rejects(reset(tokenIn(platformMail.messages[0])), /invalid token/i)
  })
  test('a Google-only account gets a password and keeps Google', async () => {
    const owner = await person()
    const where = [{ field: 'userId', value: owner.id }]
    await adapter.update({ model: 'account', where, update: { providerId: 'google', password: null } })
    await sendResetLink(owner.email)
    await reset(tokenIn(platformMail.messages[0]))
    const accounts = await internalAdapter.findAccounts(owner.id)
    assert.deepEqual(accounts.map((a) => a.providerId).sort(), ['credential', 'google'])
    await signIn(owner.email, NEW)
  })
})
