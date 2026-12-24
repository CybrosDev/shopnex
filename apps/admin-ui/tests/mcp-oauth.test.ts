import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, test } from 'node:test'
import { assistantOf, assistantScopes, assistantTokenName } from '../src/lib/assistants'
import {
  backToAssistant,
  checkConnectRequest,
  createCodes,
  destinationOf,
  packRequest,
  registerClient,
  unpackRequest,
} from '../src/mcp/oauth'
import { inCents } from '../src/mcp/shop-client'

const MCP_URL = 'https://app.example.com/api/mcp'
const CALLBACK = 'https://assistant.example/api/mcp/auth_callback'
const VERIFIER = 'v'.repeat(50)

const register = (...redirect_uris: string[]) => registerClient({ client_name: 'Demo Assistant', redirect_uris })
const request = (over: Record<string, unknown> = {}) => ({
  client_id: register(CALLBACK)!.clientId,
  redirect_uri: CALLBACK,
  response_type: 'code',
  code_challenge: createHash('sha256').update(VERIFIER).digest('base64url'),
  code_challenge_method: 'S256',
  state: 'abc',
  resource: MCP_URL,
  ...over,
})
const check = (over?: Record<string, unknown>) => checkConnectRequest(request(over), MCP_URL)

describe('which assistants may ask', () => {
  test('any website over https, program on the own computer, or known desktop app', () => {
    for (const uri of [
      CALLBACK,
      'https://another.example/callback',
      'http://localhost:3118/callback',
      'cursor://app/callback',
    ])
      assert.ok(register(uri), uri)
  })

  test('never an address that runs code, opens a file, is not encrypted or pretends to be another', () => {
    for (const uri of [
      'javascript://x/%0aalert(1)',
      'JavaScript:alert(1)',
      'data:text/html,x',
      'file:///etc/passwd',
      'http://assistant.example/cb',
      'https://assistant.example@evil.example/cb',
      'https://:x@evil.example/cb',
      'http://localhost.evil.example/cb',
      'microsoft-edge:https://evil.example/cb',
      'intent://evil.example/#Intent;scheme=https;end',
    ])
      assert.equal(register(uri), null, uri)
    assert.equal(register(CALLBACK, 'javascript:alert(1)'), null)
  })

  test('a made-up client id gets no further than a registration would', () => {
    const redirect_uri = 'javascript:alert(1)'
    const client_id = Buffer.from(JSON.stringify({ client_name: 'x', redirect_uris: [redirect_uri] })).toString(
      'base64url',
    )
    assert.equal(check({ client_id, redirect_uri }), null)
    assert.equal(check({ client_id: 'junk' }), null)
  })

  test('the owner sees where the access goes, whatever the assistant calls itself', () => {
    assert.equal(destinationOf('https://evil.example/cb'), 'evil.example/cb')
    assert.equal(destinationOf('http://localhost:3118/callback'), 'a program on this computer')
    assert.equal(destinationOf('cursor://app/callback'), 'the cursor app on this computer')
  })
})

describe('the request', () => {
  test('needs PKCE, the registered address and this shop server', () => {
    assert.equal(check()!.client.client_name, 'Demo Assistant')
    assert.equal(check({ code_challenge_method: 'plain' }), null)
    assert.equal(check({ code_challenge: undefined }), null)
    assert.equal(check({ redirect_uri: 'https://assistant.example/other' }), null)
    assert.equal(check({ resource: 'https://other.example/mcp' }), null)
  })

  test('a program on the own computer may use another port, but not another path', () => {
    const client_id = register('http://localhost:3118/callback')!.clientId
    assert.ok(check({ client_id, redirect_uri: 'http://localhost:4000/callback' }))
    assert.equal(check({ client_id, redirect_uri: 'http://localhost:4000/other' }), null)
  })

  test('reaches the approval page unchanged, also a state that looks like a number', () => {
    const state = '12345678901234567890'
    const query = new URLSearchParams(request({ state }) as Record<string, string>)
    assert.equal(checkConnectRequest(unpackRequest(packRequest(query)), MCP_URL)!.params.state, state)
    assert.equal(checkConnectRequest(unpackRequest('junk'), MCP_URL), null)
  })

  test('another port is only for the own computer', () => {
    assert.equal(check({ redirect_uri: CALLBACK.replace('.example', '.example:8443') }), null)
  })

  test('hidden characters in the name are dropped', () => {
    const name = (client_name: string) => registerClient({ client_name, redirect_uris: [CALLBACK] })!.client.client_name
    assert.equal(name('\u202eDemo\u200b'), 'Demo')
    assert.equal(name('\u200b\u200b'), 'AI assistant')
  })

  test('goes back with the state it came with', () => {
    assert.equal(backToAssistant(check()!.params, { code: 'c1' }), `${CALLBACK}?code=c1&state=abc`)
  })
})

describe('codes', () => {
  const { params } = check()!
  const redeemable = { clientId: params.client_id, redirectUri: CALLBACK, verifier: VERIFIER }

  test('work once', () => {
    const codes = createCodes<string>()
    const code = codes.issue(params, 'grant')
    assert.equal(codes.redeem({ code, ...redeemable }), 'grant')
    assert.equal(codes.redeem({ code, ...redeemable }), null)
  })

  test('not with another verifier, client or address, and not after 5 minutes', () => {
    const codes = createCodes<string>()
    for (const wrong of [
      { verifier: 'w'.repeat(50) },
      { clientId: 'other' },
      { redirectUri: 'https://assistant.example/other' },
    ])
      assert.equal(codes.redeem({ code: codes.issue(params, 'grant'), ...redeemable, ...wrong }), null)
    const code = codes.issue(params, 'grant', 0)
    assert.equal(codes.redeem({ code, ...redeemable }, 5 * 60_000), null)
  })
})

describe('what a connection may do', () => {
  test('only looks unless asked for more; customers are separate', () => {
    assert.deepEqual(assistantScopes({ write: false, customers: false }), [
      'read_products',
      'read_orders',
      'read_discounts',
    ])
    assert.deepEqual(assistantScopes({ write: true, customers: true }), [
      'write_products',
      'write_orders',
      'write_discounts',
      'read_customers',
    ])
  })

  test('its token is told apart from hand-made ones by name', () => {
    assert.equal(assistantOf(assistantTokenName('Demo Assistant')), 'Demo Assistant')
    assert.equal(assistantOf('AI assistant'), null)
  })
})

describe('money', () => {
  const shop = (currency: string) => {
    const sent: unknown[] = []
    const api = {
      get: async () => ({ items: [{ priceCents: 2500, stock: 3 }] }),
      send: async (_method: string, _path: string, body: unknown) => (sent.push(body), body),
    }
    return { sent, client: inCents(api as never, currency) }
  }

  test('PKR has no cents: the tools send Rs 1,000 as 100000, the API gets 1000', async () => {
    const { sent, client } = shop('PKR')
    assert.deepEqual(await client.send('POST', '/products', { priceCents: 100_000 }), { priceCents: 100_000 })
    await client.send('POST', '/discounts', { type: 'fixed_amount', value: 20_000 })
    await client.send('POST', '/discounts', { type: 'percentage', value: 10 })
    assert.deepEqual(sent, [
      { priceCents: 1000 },
      { type: 'fixed_amount', value: 200 },
      { type: 'percentage', value: 10 },
    ])
    assert.deepEqual(await client.get('/products'), { items: [{ priceCents: 250_000, stock: 3 }] })
  })

  const reads = (answer: unknown, currency: string) => inCents({ get: async () => answer } as never, currency).get('/')

  test('a fixed discount reads as it was typed: Rs 200 is 200, $5 is 5', async () => {
    const type = 'fixed_amount'
    assert.deepEqual(await reads([{ type, value: 200 }], 'PKR'), [{ type, value: 200 }])
    assert.deepEqual(await reads([{ type, value: 500 }], 'USD'), [{ type, value: 5 }])
    assert.deepEqual(await reads({ type: 'percentage', value: 10 }, 'PKR'), { type: 'percentage', value: 10 })
  })

  test('an order from before the shop moved to PKR keeps its own currency, its items too', async () => {
    const order = { currency: 'USD', totalCents: 1999, items: [{ unitPriceCents: 1999 }] }
    assert.deepEqual(await reads(order, 'PKR'), { ...order, items: [{ unitPriceCents: 1999, priceCents: 1999 }] })
    assert.deepEqual(await reads({ items: [order], totalCents: 5 }, 'PKR'), { items: [order], totalCents: 500 })
  })

  test('a price the currency cannot hold is refused, not rounded to something else', async () => {
    const { sent, client } = shop('PKR')
    for (const priceCents of [40, 50, 1999])
      await assert.rejects(client.send('PATCH', '/variants/1', { priceCents }), /PKR has no decimals/)
    assert.deepEqual(sent, [])
  })

  test('USD is left alone', async () => {
    assert.deepEqual(await shop('USD').client.get('/products'), { items: [{ priceCents: 2500, stock: 3 }] })
  })
})
