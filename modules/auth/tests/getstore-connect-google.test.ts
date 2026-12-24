// Connect Google on My profile: an account made with a password signs in with Google only after its owner connects it.
import assert from 'node:assert/strict'
import { after, before, mock, test } from 'node:test'

const ORIGIN = 'http://localhost:3000'
process.env.DATABASE_URL = 'pglite:memory'
process.env.SHOPNEX_SECRET ??= 'connect-google-test-secret-0123456789'
process.env.APP_URL = ORIGIN
process.env.GOOGLE_CLIENT_ID = 'test-client'
process.env.GOOGLE_CLIENT_SECRET = 'test-secret'

const { prepareDatabase, requireEmbeddedDatabase } = await import('@shopnex/db')
requireEmbeddedDatabase()
const { auth, withSignUpAllowed } = await import('../src/index')

const EMAIL = 'owner@example.com'
let googleEmail = EMAIL
let nonce: string | null = null

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
const idToken = () => {
  const now = Math.floor(Date.now() / 1000)
  const claims = {
    iss: 'https://accounts.google.com',
    aud: 'test-client',
    sub: `google-${googleEmail}`,
    email: googleEmail,
    email_verified: true,
    name: 'Owner',
    iat: now,
    exp: now + 3600,
    ...(nonce && { nonce }),
  }
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}.signature`
}

before(async () => {
  await prepareDatabase()
  mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input)
    assert.equal(url, 'https://oauth2.googleapis.com/token')
    return Promise.resolve(
      Response.json({ access_token: 'token', token_type: 'Bearer', expires_in: 3600, id_token: idToken() }),
    )
  })
})
after(() => mock.restoreAll())

const cookies = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ')

const post = (path: string, body: object, cookie = '') =>
  auth.handler(
    new Request(`${ORIGIN}/api/auth${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, cookie },
      body: JSON.stringify(body),
    }),
  )

/** Starts at `path`, comes back from Google, and returns where the browser is sent */
async function throughGoogle(path: string, cookie = '') {
  const start = await post(
    path,
    { provider: 'google', callbackURL: '/admin/profile', errorCallbackURL: '/admin/profile' },
    cookie,
  )
  assert.equal(start.status, 200)
  const google = new URL(((await start.json()) as { url: string }).url)
  nonce = google.searchParams.get('nonce')
  const callback = new URL(`${ORIGIN}/api/auth/callback/google`)
  callback.search = new URLSearchParams({ code: 'code', state: google.searchParams.get('state')! }).toString()
  const res = await auth.handler(
    new Request(callback, { headers: { cookie: [cookie, cookies(start)].filter(Boolean).join('; ') } }),
  )
  return { location: res.headers.get('location'), signedIn: cookies(res).includes('session_token=') }
}

test('Google sign-in works for a password account once its owner connects it, with the same email only', async () => {
  const signUp = await withSignUpAllowed(() =>
    post('/sign-up/email', { email: EMAIL, password: 'correct-horse-battery', name: 'Owner' }),
  )
  assert.equal(signUp.status, 200)
  const session = cookies(signUp)

  const refused = await throughGoogle('/sign-in/social')
  assert.match(refused.location ?? '', /error=account_not_linked/)
  assert.equal(refused.signedIn, false)

  googleEmail = 'someone-else@example.com'
  assert.match((await throughGoogle('/link-social', session)).location ?? '', /error=email_does_not_match/)

  googleEmail = EMAIL
  assert.equal((await throughGoogle('/link-social', session)).location, '/admin/profile')
  assert.deepEqual(await throughGoogle('/sign-in/social'), { location: '/admin/profile', signedIn: true })
})
