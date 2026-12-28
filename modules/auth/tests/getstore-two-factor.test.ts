// Two-factor login, over HTTP with a cookie jar, as a browser does it.
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { before, describe, test } from 'node:test'

const ORIGIN = 'http://localhost:3000'
process.env.DATABASE_URL = 'pglite:memory'
process.env.SHOPNEX_SECRET = 'two-factor-test-secret-0123456789abcdef'
process.env.APP_URL = ORIGIN

const { db, prepareDatabase, requireEmbeddedDatabase } = await import('@shopnex/db')
requireEmbeddedDatabase()
const { eq, getTableColumns, sql } = await import('drizzle-orm')
const { user } = await import('@shopnex/core/schema')
const { session, verification } = await import('../src/auth.schema')
const { auth, withSignUpAllowed } = await import('../src/index')
const { turnOffTwoFactor, twoFactorTable, userTable } = await import('../src/getstore/two-factor')

const PASSWORD = 'password-123'
let count = 0

before(() => prepareDatabase())

/** A browser: keeps the cookies it is given */
function browser() {
  const jar = new Map<string, string>()
  return {
    jar,
    async post(path: string, body: object = {}) {
      const response = await auth.handler(
        new Request(`${ORIGIN}/api/auth${path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: ORIGIN,
            cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
          },
          body: JSON.stringify(body),
        }),
      )
      for (const cookie of response.headers.getSetCookie()) {
        const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!
        if (value && !/max-age=0/i.test(cookie)) jar.set(name!, value)
        else jar.delete(name!)
      }
      return { status: response.status, body: (await response.json()) as Record<string, any> }
    },
    async signedIn() {
      const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
      return !!(await auth.api.getSession({ headers: new Headers({ cookie }) }))
    },
  }
}
type Browser = ReturnType<typeof browser>

/** What an authenticator app shows (RFC 6238) */
function codeFrom(uri: string) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const bits = [...new URL(uri).searchParams.get('secret')!.replaceAll('=', '')]
    .map((c) => alphabet.indexOf(c).toString(2).padStart(5, '0'))
    .join('')
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
  const hash = createHmac('sha1', key).update(counter).digest()
  const at = hash.at(-1)! & 15
  return String((hash.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}
const wrong = (uri: string) => (codeFrom(uri) === '000000' ? '111111' : '000000')

async function person() {
  const email = `person-${++count}@example.test`
  const made = await withSignUpAllowed(() =>
    auth.api.signUpEmail({ body: { email, password: PASSWORD, name: 'Person' } }),
  )
  const logIn = (at: Browser, password = PASSWORD) => at.post('/sign-in/email', { email, password })
  return { id: made.user.id, email, logIn }
}

async function turnOn(at: Browser) {
  const { body } = await at.post('/two-factor/enable', { password: PASSWORD })
  const uri = body.totpURI as string
  assert.equal((await at.post('/two-factor/verify-totp', { code: codeFrom(uri) })).status, 200)
  return { uri, backupCodes: body.backupCodes as string[] }
}

async function protectedPerson() {
  const someone = await person()
  const home = browser()
  await someone.logIn(home)
  return { ...someone, home, ...(await turnOn(home)) }
}

const asksForCode = (answer: { body: Record<string, any> }) => answer.body.twoFactorRedirect === true

describe('turning it on', () => {
  test('needs the password, and is off until a right code is typed', async () => {
    const someone = await person()
    const home = browser()
    await someone.logIn(home)
    assert.equal((await home.post('/two-factor/enable', { password: 'not the password' })).status, 400)

    const { body } = await home.post('/two-factor/enable', { password: PASSWORD })
    assert.equal(body.backupCodes.length, 10)
    assert.match(body.totpURI, /^otpauth:\/\/totp\/GetStore/)
    assert.equal((await home.post('/two-factor/verify-totp', { code: wrong(body.totpURI) })).status, 401)
    assert.equal(asksForCode(await someone.logIn(browser())), false)

    assert.equal((await home.post('/two-factor/verify-totp', { code: codeFrom(body.totpURI) })).status, 200)
    assert.equal(asksForCode(await someone.logIn(browser())), true)
  })

  test('keeps the person signed in, in the shop they have open; so does turning it off', async () => {
    const someone = await person()
    const home = browser()
    await someone.logIn(home)
    await db.update(session).set({ activeOrganizationId: 'their-shop' }).where(eq(session.userId, someone.id))
    const shopNow = async () => {
      const cookie = [...home.jar].map(([name, value]) => `${name}=${value}`).join('; ')
      return (await auth.api.getSession({ headers: new Headers({ cookie }) }))?.session.activeOrganizationId
    }
    await turnOn(home)
    assert.equal(await shopNow(), 'their-shop')
    assert.equal((await home.post('/two-factor/disable', { password: PASSWORD })).status, 200)
    assert.equal(await shopNow(), 'their-shop')
  })

  test('the secret and the backup codes are not stored as they are', async () => {
    const { id, uri, backupCodes } = await protectedPerson()
    const [row] = await db.select().from(twoFactorTable).where(eq(twoFactorTable.userId, id))
    assert.ok(!row!.secret.includes(new URL(uri).searchParams.get('secret')!))
    assert.ok(!row!.backupCodes.includes(backupCodes[0]!))
  })
})

describe('logging in', () => {
  test('the password alone signs nobody in; the code does', async () => {
    const someone = await protectedPerson()
    const other = browser()
    assert.equal(asksForCode(await someone.logIn(other)), true)
    assert.equal(await other.signedIn(), false)
    assert.equal((await other.post('/two-factor/verify-totp', { code: wrong(someone.uri) })).status, 401)
    assert.equal(await other.signedIn(), false)
    assert.equal((await other.post('/two-factor/verify-totp', { code: codeFrom(someone.uri) })).status, 200)
    assert.equal(await other.signedIn(), true)
  })

  test('a code without the password first is refused', async () => {
    const someone = await protectedPerson()
    const answer = await browser().post('/two-factor/verify-totp', { code: codeFrom(someone.uri) })
    assert.deepEqual([answer.status, answer.body.code], [401, 'INVALID_TWO_FACTOR_COOKIE'])
  })

  test('a backup code works once', async () => {
    const someone = await protectedPerson()
    const code = someone.backupCodes[0]!
    const first = browser()
    await someone.logIn(first)
    assert.equal((await first.post('/two-factor/verify-backup-code', { code })).status, 200)
    assert.equal(await first.signedIn(), true)
    const second = browser()
    await someone.logIn(second)
    assert.equal((await second.post('/two-factor/verify-backup-code', { code })).status, 401)
    assert.equal(await second.signedIn(), false)
  })

  test('10 wrong codes in a row lock it, also for a right code in a new login', async () => {
    const someone = await protectedPerson()
    for (let tries = 0; tries < 10;) {
      const at = browser()
      await someone.logIn(at)
      // One login allows only a few tries
      for (let i = 0; i < 4 && tries < 10; i++, tries++)
        await at.post('/two-factor/verify-totp', { code: wrong(someone.uri) })
    }
    const at = browser()
    await someone.logIn(at)
    const answer = await at.post('/two-factor/verify-totp', { code: codeFrom(someone.uri) })
    assert.deepEqual([answer.status, answer.body.code], [429, 'ACCOUNT_TEMPORARILY_LOCKED'])
    const [row] = await db.select().from(twoFactorTable).where(eq(twoFactorTable.userId, someone.id))
    const minutes = (row!.lockedUntil!.getTime() - Date.now()) / 60_000
    assert.ok(minutes > 14 && minutes <= 15, `${minutes} minutes`)
  })
})

describe('a trusted device', () => {
  async function trusting() {
    const someone = await protectedPerson()
    const laptop = browser()
    await someone.logIn(laptop)
    await laptop.post('/two-factor/verify-totp', { code: codeFrom(someone.uri), trustDevice: true })
    return { ...someone, laptop }
  }

  test('is not asked again for 30 days; others are', async () => {
    const someone = await trusting()
    assert.equal(asksForCode(await someone.logIn(someone.laptop)), false)
    assert.equal(asksForCode(await someone.logIn(browser())), true)
    const rows = await db.select().from(verification).where(eq(verification.value, someone.id))
    const trust = rows.find((row) => row.identifier.startsWith('trust-device-'))
    const days = (trust!.expiresAt.getTime() - Date.now()) / 86_400_000
    assert.ok(days > 29.9 && days <= 30, `${days} days`)
  })

  test('is asked again after a password reset, which does not turn two-factor off', async () => {
    const someone = await trusting()
    const { internalAdapter } = await auth.$context
    await internalAdapter.createVerificationValue({
      identifier: 'reset-password:a-token',
      value: someone.id,
      expiresAt: new Date(Date.now() + 60_000),
    })
    await auth.api.resetPassword({ body: { token: 'a-token', newPassword: 'new-password-456' } })
    assert.equal(asksForCode(await someone.logIn(someone.laptop, 'new-password-456')), true)
  })

  test('is asked again when two-factor was turned off and on', async () => {
    const someone = await trusting()
    assert.equal((await someone.home.post('/two-factor/disable', { password: 'not the password' })).status, 400)
    assert.equal((await someone.home.post('/two-factor/disable', { password: PASSWORD })).status, 200)
    assert.equal(asksForCode(await someone.logIn(browser())), false)
    await turnOn(someone.home)
    assert.equal(asksForCode(await someone.logIn(someone.laptop)), true)
  })
})

test('the operator turns it off for someone who lost their phone', async () => {
  const someone = await protectedPerson()
  assert.equal(await turnOffTwoFactor(` ${someone.email.toUpperCase()}`), true)
  const at = browser()
  assert.equal(asksForCode(await someone.logIn(at)), false)
  assert.equal(await at.signedIn(), true)
  await turnOn(at) // and they can set it up again
  assert.equal(await turnOffTwoFactor('nobody@example.test'), false)
})

test("our copy of upstream's user table has all its columns", () => {
  const shape = (columns: Record<string, { name: string; notNull: boolean; hasDefault: boolean; dataType: string }>) =>
    Object.fromEntries(
      Object.entries(columns).map(([key, c]) => [key, [c.name, c.dataType, c.notNull, c.hasDefault].join(' ')]),
    )
  const { twoFactorEnabled: _, ...ours } = getTableColumns(userTable)
  assert.deepEqual(shape(ours), shape(getTableColumns(user)))
})

test('an account made before two-factor existed can log in', async () => {
  const someone = await person()
  await db.execute(sql`update "user" set getstore_two_factor_enabled = default where id = ${someone.id}`)
  assert.equal((await someone.logIn(browser())).status, 200)
})
