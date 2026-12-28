// What an assistant's token opens, and until when: the real /api/mcp and Admin API on the embedded database
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { before, test } from 'node:test'

process.env.DATABASE_URL = 'pglite:memory'
process.env.SHOPNEX_SECRET = 'test-secret-test-secret-test-secret-0123'
process.env.TENANCY_MODE = 'multi'
process.env.ROOT_DOMAIN = 'example.test'
process.env.APP_URL = 'http://localhost:3000'

const { db, prepareDatabase, requireEmbeddedDatabase } = await import('@shopnex/db')
requireEmbeddedDatabase()
const { shops, user } = await import('@shopnex/core/schema')
const { shopMembers } = await import('@shopnex/tenancy/schema')
const { channels } = await import('@shopnex/channels/schema')
const { customers } = await import('@shopnex/customers/schema')
const { FINANCIAL_STATUSES, orders, orderTransactions } = await import('@shopnex/orders/schema')
const { createApiToken, listApiTokens, revokeApiToken } = await import('@shopnex/tenancy')
const { app: api } = await import('@shopnex/api')
const { assistantScopes } = await import('../src/lib/assistants')
const { sealToken } = await import('../src/mcp/access')
const { mcp } = await import('../src/mcp/server')
const { cancelUnpaid } = await import('../src/mcp/cancel-unpaid')
const { inCents } = await import('../src/mcp/shop-client')
const { approve } = await import('../src/mcp/approval')

const SHOP = 'shop-1'
before(async () => {
  await prepareDatabase()
  await db.insert(shops).values({ id: SHOP, name: 'Demo', slug: 'demo', currency: 'PKR' })
})

async function connect(id: string, role: string | null, person: { role?: string; banned?: boolean } = {}) {
  await db.insert(user).values({ id, name: id, email: `${id}@example.test`, ...person })
  if (role) await db.insert(shopMembers).values({ id: `m-${id}`, organizationId: SHOP, userId: id, role })
  const made = await createApiToken(SHOP, {
    name: 'Connected assistant: Demo',
    scopes: assistantScopes({ write: true, customers: false }),
    createdById: id,
  })
  return { id: made.id, bare: made.token, sealed: sealToken(made.token) }
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
const MCP_URL = 'http://localhost:3000/api/mcp'
const call = (token: string, method: string, params: Record<string, unknown> = {}) =>
  mcp.fetch(
    new Request(MCP_URL, {
      method: 'POST',
      headers: {
        ...bearer(token),
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  )
const ask = async (token: string) => (await call(token, 'tools/call', { name: 'get_shop', arguments: {} })).status
const askApi = async (token: string) =>
  (await api.fetch(new Request('http://localhost:3000/api/v1/admin/products', { headers: bearer(token) }))).status

test('opens the tools and not the Admin API; the bare token is the other way round', async () => {
  const { sealed, bare } = await connect('owner', 'owner')
  assert.equal(await ask(sealed), 200)
  assert.equal(await askApi(sealed), 401)
  assert.equal(await ask(bare), 401)
  assert.equal(await askApi(bare), 200)
})

test('stops when disconnected', async () => {
  const { id, sealed } = await connect('disconnects', 'admin')
  assert.equal(await ask(sealed), 200)
  await revokeApiToken(SHOP, id)
  assert.equal(await ask(sealed), 401)
})

test('stops when whoever allowed it is removed, made plain staff or banned', async () => {
  assert.equal(await ask((await connect('removed', null)).sealed), 401)
  assert.equal(await ask((await connect('staff', 'member')).sealed), 401)
  assert.equal(await ask((await connect('banned', 'owner', { banned: true })).sealed), 401)
})

test('stops for someone removed from this shop who has another', async () => {
  const { sealed } = await connect('elsewhere', null)
  await db.insert(shops).values({ id: 'shop-2', name: 'Other', slug: 'other' })
  await db.insert(shopMembers).values({ id: 'm-2', organizationId: 'shop-2', userId: 'elsewhere', role: 'owner' })
  assert.equal(await ask(sealed), 401)
})

test('a token with a shortened tag is refused', async () => {
  const [version, iv, tag, data] = (await connect('shortened', 'owner')).sealed.split('.')
  assert.equal(await ask([version, iv, tag!.slice(0, 6), data].join('.')), 401)
})

test('a PKR price is stored as it was said, and one with decimals is not stored', async () => {
  const { sealed, bare } = await connect('prices', 'owner')
  const create = async (title: string, price: number) => {
    const response = await call(sealed, 'tools/call', { name: 'create_product_draft', arguments: { title, price } })
    const { result } = await response.json()
    return { failed: Boolean(result.isError), text: result.content[0].text as string }
  }
  const made = await create('Belt', 1000)
  assert.equal(made.failed, false, made.text)
  const stored = await api.fetch(
    new Request(`http://localhost:3000/api/v1/admin/products/${JSON.parse(made.text).id}`, { headers: bearer(bare) }),
  )
  assert.equal((await stored.json()).variants[0].priceCents, 1000)
  const refused = await create('Free by accident', 0.4)
  assert.ok(refused.failed)
  assert.match(refused.text, /PKR has no decimals/)
})

test('a super admin needs no membership', async () => {
  assert.equal(await ask((await connect('platform', null, { role: 'superadmin' })).sealed), 200)
})

test('connects from the refused first request to the tools', async () => {
  await connect('connects', 'owner')
  const json = async (response: Response | Promise<Response>) => (await response).json()
  const refused = await mcp.fetch(new Request(MCP_URL, { method: 'POST' }))
  assert.equal(refused.status, 401)
  assert.equal((await mcp.fetch(new Request(`${MCP_URL}/`, { method: 'POST' }))).status, 401)
  const metadata = refused.headers.get('www-authenticate')!.match(/resource_metadata="([^"]+)"/)![1]!
  const [issuer] = (await json(mcp.request(metadata))).authorization_servers
  const server = await json(mcp.request(`${issuer}/.well-known/openid-configuration`))

  const redirect_uri = 'https://assistant.example/callback'
  const register = (uri: string) =>
    mcp.request(server.registration_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Demo Assistant', redirect_uris: [uri] }),
    })
  assert.equal((await register('javascript:alert(1)')).status, 400)
  const { client_id } = await json(register(redirect_uri))

  const verifier = 'v'.repeat(50)
  const query = new URLSearchParams({
    response_type: 'code',
    client_id,
    redirect_uri,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state: '12345678901234567890',
  })
  const page = (await mcp.request(`${server.authorization_endpoint}?${query}`)).headers.get('location')!
  assert.match(page, /^\/admin\/connect-assistant\?request=/)
  const packed = page.split('request=')[1]!
  const manager = { shopId: SHOP, userId: 'connects' }
  const allow = async (write: boolean) => {
    const access = { write, customers: false }
    const back = new URL(await approve({ packed, shownShop: SHOP, access }, manager))
    assert.equal(back.searchParams.get('state'), '12345678901234567890')
    return back.searchParams.get('code')!
  }
  await assert.rejects(
    approve({ packed, shownShop: 'shop-other', access: { write: false, customers: false } }, manager),
    /switched to another shop/,
  )

  const redeem = (code: string, code_verifier = verifier) =>
    mcp.request(server.token_endpoint, {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id, redirect_uri, code_verifier }),
    })
  const guessed = await allow(false)
  assert.equal((await redeem(guessed, 'w'.repeat(50))).status, 400)
  assert.equal((await redeem(guessed)).status, 400, 'a wrong verifier uses the code up')

  type Listed = { annotations: { readOnlyHint: boolean } }
  const changes = async (token: string) =>
    ((await json(call(token, 'tools/list'))).result.tools as Listed[]).filter((t) => !t.annotations.readOnlyHint).length
  const newestScopes = async () => (await listApiTokens(SHOP))[0]!.scopes.toSorted()

  const writer = await json(redeem(await allow(true)))
  assert.deepEqual(await newestScopes(), ['write_discounts', 'write_orders', 'write_products'])
  assert.ok((await changes(writer.access_token)) > 0)

  const code = await allow(false)
  const { access_token } = await json(redeem(code))
  assert.equal((await redeem(code)).status, 400)

  assert.deepEqual(await newestScopes(), ['read_discounts', 'read_orders', 'read_products'])
  assert.equal(await changes(access_token), 0)
  const hello = await json(
    call(access_token, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    }),
  )
  assert.equal(hello.result.serverInfo.title, 'GetStore')
  assert.doesNotMatch(JSON.stringify(hello.result), /shopnex/i)
  assert.doesNotMatch(hello.result.instructions, /refund/)
  assert.match(hello.result.instructions, /hundredths of the currency/)
  assert.doesNotMatch(hello.result.instructions, /smallest currency unit/)
})

test('every tool has a title and is marked as looking or changing, never both', async () => {
  const { sealed } = await connect('lists', 'owner')
  const { result } = await (await call(sealed, 'tools/list')).json()
  type Listed = {
    name: string
    title?: string
    annotations: { title?: string; readOnlyHint: boolean; destructiveHint: boolean }
  }
  const tools: Listed[] = result.tools
  for (const { name, title, annotations } of tools) {
    assert.ok(title, name)
    assert.equal(annotations.title, title, name)
    assert.notEqual(annotations.readOnlyHint, annotations.destructiveHint, name)
  }
  assert.equal(tools.find((t) => t.name === 'update_variant')!.annotations.destructiveHint, true)
})

test('no tool text instructs the assistant or names another tool', async () => {
  const { sealed } = await connect('reads', 'owner')
  const { result } = await (await call(sealed, 'tools/list')).json()
  const tools: { name: string; description: string; inputSchema: unknown }[] = result.tools
  const names = tools.map((t) => t.name)
  for (const { name, description, inputSchema } of tools) {
    const text = description + JSON.stringify(inputSchema)
    assert.doesNotMatch(text, /\b(always|never|call first|ask the user|tell the user|show the user)\b/i, name)
    const named = names.filter((other) => other !== name && text.includes(other))
    assert.deepEqual(named, [], name)
  }
  assert.match(tools.find((t) => t.name === 'create_product_draft')!.description, /until it is published/)
})

test('answers leave out internal fields', async () => {
  const { sealed } = await connect('looks', 'owner')
  await db.update(shops).set({ taxId: 'NTN-123' })
  const { result } = await (await call(sealed, 'tools/call', { name: 'get_shop', arguments: {} })).json()
  const shop = JSON.parse(result.content[0].text)
  assert.equal(shop.currency, 'PKR')
  assert.ok(!('taxId' in shop) && !('metadata' in shop))
})

type Status = (typeof FINANCIAL_STATUSES)[number]
let orderNumber = 2000
async function makeOrder(financialStatus: Status, customerId?: string) {
  const channel = { shopId: SHOP, handle: `channel-${++orderNumber}`, name: 'Shop' }
  const [{ id: channelId }] = (await db.insert(channels).values(channel).returning()) as [{ id: string }]
  const amounts = { subtotalCents: 500, totalCents: 500, currency: 'PKR' }
  const values = {
    shopId: SHOP,
    channelId,
    customerId,
    orderNumber,
    email: 'buyer@example.test',
    financialStatus,
    ...amounts,
  }
  const [order] = await db.insert(orders).values(values).returning()
  if (financialStatus !== 'pending')
    await db.insert(orderTransactions).values({
      orderId: order!.id,
      kind: 'sale',
      status: 'success',
      gateway: 'manual',
      amountCents: financialStatus === 'partially_paid' ? 200 : 500,
      currency: 'PKR',
      externalId: 'pay_123',
    })
  return order!.id
}
const readOrder = async (token: string, id: string) => {
  const url = `http://localhost:3000/api/v1/admin/orders/${id}`
  const order = await (await api.fetch(new Request(url, { headers: bearer(token) }))).json()
  assert.equal(order.id, id)
  return order
}

test('a product is told with the description it was made with', async () => {
  const { sealed } = await connect('describes', 'owner')
  const use = async (name: string, args: Record<string, unknown>) =>
    JSON.parse((await (await call(sealed, 'tools/call', { name, arguments: args })).json()).result.content[0].text)
  const { id } = await use('create_product_draft', { title: 'Mug', price: 1500, description: 'Holds tea' })
  assert.match((await use('get_product', { id })).description, /Holds tea/)
})

test('an order is told with the name of its buyer', async () => {
  const { sealed } = await connect('reads-buyer', 'owner')
  const buyer = { shopId: SHOP, email: 'buyer@example.test', name: 'Demo Buyer' }
  const [customer] = await db.insert(customers).values(buyer).returning()
  const args = { name: 'get_order', arguments: { id: await makeOrder('pending', customer!.id) } }
  const { result } = await (await call(sealed, 'tools/call', args)).json()
  assert.equal(JSON.parse(result.content[0].text).customer, 'Demo Buyer')
})

test('an order is told without its payment references', async () => {
  const { sealed } = await connect('reads-order', 'owner')
  const args = { name: 'get_order', arguments: { id: await makeOrder('paid') } }
  const { result } = await (await call(sealed, 'tools/call', args)).json()
  const [payment] = JSON.parse(result.content[0].text).transactions
  assert.equal(payment.amountCents, 50000)
  assert.ok(!('externalId' in payment) && !('notifyCustomer' in payment))
})

test("a custom field named like one of ours is kept, the customer's internal ids are not", async () => {
  const row = { id: 'c', shopId: SHOP, userId: null, customFields: { metadata: 'VIP' } }
  const client = { get: async () => ({ items: [row], total: 1 }), send: async () => null }
  assert.deepEqual(await inCents(client as never, 'PKR').get('/customers'), {
    items: [{ id: 'c', customFields: { metadata: 'VIP' } }],
    total: 1,
  })
})

test('cancels unpaid orders only', async () => {
  const { sealed, bare } = await connect('cancels', 'owner')
  const cancel = async (status: Status, confirm: boolean) => {
    const id = await makeOrder(status)
    const args = { id, reason: 'customer', restock: false, confirm }
    const { result } = await (await call(sealed, 'tools/call', { name: 'cancel_order', arguments: args })).json()
    const { cancelledAt } = await readOrder(bare, id)
    return { text: result.content[0].text as string, cancelled: Boolean(cancelledAt) }
  }
  for (const status of FINANCIAL_STATUSES.filter((s) => s !== 'pending'))
    for (const confirm of [false, true]) {
      const { text, cancelled } = await cancel(status, confirm)
      assert.match(text, /cannot be cancelled here/, status)
      assert.equal(cancelled, false, status)
    }
  assert.match((await cancel('pending', false)).text, /Not done yet/)
  const done = await cancel('pending', true)
  assert.equal(done.cancelled, true, done.text)
})

test('a payment that arrives after the check stops the cancellation, and nothing is refunded', async () => {
  const { bare } = await connect('races', 'owner')
  for (const status of FINANCIAL_STATUSES.filter((s) => s !== 'pending')) {
    const id = await makeOrder(status)
    await assert.rejects(cancelUnpaid(SHOP, id, { reason: 'customer', restock: false }), undefined, status)
    const order = await readOrder(bare, id)
    assert.equal(order.cancelledAt, null, status)
    assert.equal(order.financialStatus, status)
    assert.deepEqual(
      order.transactions.map((t: { kind: string }) => t.kind),
      ['sale'],
      status,
    )
  }
})

test('an unexpected error while cancelling tells the assistant nothing about the database', async () => {
  await assert.rejects(cancelUnpaid(SHOP, 'not-a-uuid', { reason: 'customer', restock: false }), {
    message: 'Could not cancel the order. Try again later',
  })
})

test('allowing is a POST for managers only', () => {
  const source = readFileSync(new URL('../src/screens/assistants/functions.ts', import.meta.url), 'utf8')
  assert.match(source, /approveConnectRequest = adminPostFn\b/)
})
