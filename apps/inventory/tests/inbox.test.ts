import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { type TestContext, after, before, beforeEach, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import { createShopnexApp } from '@shopnex/app'
import { generateKeyPair, importPrivateKey, keyId, sign, toJwk } from '@shopnex/marketplace-sdk/keys'
import { buildApp } from '../src/app'
import { type ShopKey, withShop } from '../src/db'
import type { StoreEvent } from '../src/events'
import { oneAtATime, processInbox, pruneInbox, receive } from '../src/inbox'
import { balance } from '../src/ledger'
import { inbox, movements, orderLines, orders, shops } from '../src/schema'
import { testDatabase } from './db'
import { order, product } from './fake-shop'

let database: Awaited<ReturnType<typeof testDatabase>>
before(async () => void (database = await testDatabase()))
beforeEach(() => database.reset())
after(() => database.close())

const key: ShopKey = { instance: 'https://shop.example.com', shopId: 'default' }
const other: ShopKey = { ...key, shopId: 'other' }
const t = (seconds: number) => new Date(Date.UTC(2026, 0, 1) + seconds * 1000)

const state = (syncState: 'syncing' | 'ready', of = key) =>
  withShop(database.db, of, (tx) =>
    tx
      .update(shops)
      .set({ syncState })
      .where(and(eq(shops.instance, of.instance), eq(shops.shopId, of.shopId))),
  )
const opening = (id: string, quantity = 10, variantId = 'v1'): StoreEvent => ({
  id,
  type: 'product.created',
  at: t(0),
  data: product({ id: `p-${variantId}`, variants: [{ id: variantId, inventoryQuantity: quantity }] }),
})
const sale = (id: string, after: number, at = t(10)): StoreEvent => ({
  id,
  type: 'inventory.updated',
  at,
  data: {
    variantId: 'v1',
    productId: 'p-v1',
    sku: null,
    inventoryQuantity: after,
    change: -1,
    reason: 'order',
    updatedAt: at.toISOString(),
  },
})
/** Has no currency, which the database refuses after other changes were made */
const broken = (id: string): StoreEvent => ({
  id,
  type: 'order.created',
  at: t(5),
  data: { ...order({ id: `o-${id}`, channelId: 'payload-data' }), currency: undefined },
})
const deliver = async (...events: StoreEvent[]) => {
  for (const e of events) await receive(database.db, key, e)
}
const rows = () => database.db.select().from(inbox).orderBy(inbox.webhookId)
const row = async (id: string) => (await rows()).find((r) => r.webhookId === id)!
const makeDue = () => database.db.update(inbox).set({ nextAttemptAt: sql`now() - interval '1 second'` })
const bal = (of = key) => withShop(database.db, of, (tx) => balance(tx, of, 'v1'))

test('events wait until the shop is ready', async () => {
  await deliver(opening('a'), sale('b', 9))
  assert.equal(await processInbox(database.db), 0)
  await state('syncing')
  assert.equal(await processInbox(database.db), 0)
  assert.equal((await rows()).filter((r) => r.processedAt).length, 0)
  await state('ready')
  assert.equal(await processInbox(database.db), 2)
  assert.equal(await bal(), 9)
  assert.equal(await processInbox(database.db), 0)
})

test('a duplicate webhook-id is stored once', async () => {
  await state('ready')
  await deliver(opening('a'), sale('b', 9), sale('b', 9))
  assert.equal((await rows()).length, 2)
  await processInbox(database.db)
  await deliver(sale('b', 9))
  assert.equal(await processInbox(database.db), 0)
  assert.equal(await bal(), 9)
})

test('the same webhook-id and variant in two shops stay apart', async () => {
  await state('ready')
  await state('ready', other)
  await deliver(opening('a'), sale('b', 9))
  await receive(database.db, other, opening('a', 20))
  assert.equal((await rows()).length, 3)
  await processInbox(database.db)
  assert.deepEqual([await bal(), await bal(other)], [9, 20])
})

test('the event is stored without customer data, at the time of its envelope', async () => {
  await deliver({ id: 'a', type: 'order.created', at: t(7), data: order({ email: 'buyer@example.com' }) })
  const stored = await row('a')
  assert.equal(stored.eventAt.getTime(), t(7).getTime())
  assert.doesNotMatch(JSON.stringify(stored.payload), /buyer|email|customer/i)
  await deliver({ id: 'b', type: 'customer.created', at: t(8), data: { email: 'buyer@example.com' } })
  assert.equal((await rows()).length, 1)
})

test('one failing event does not stop the next, and is retried', async () => {
  await state('ready')
  await deliver(opening('a'), broken('b'), sale('c', 9))
  assert.equal(await processInbox(database.db), 2)
  assert.equal(await bal(), 9)
  const failed = await row('b')
  assert.deepEqual([failed.processedAt, failed.attempts], [null, 1])
  assert.ok(failed.error)
  assert.doesNotMatch(failed.error, /payload-data|o-b/)
  // Its own changes are undone
  assert.equal(await database.db.$count(orders), 0)

  // Not at once, and later each time
  assert.equal(await processInbox(database.db), 0)
  assert.equal((await row('b')).attempts, 1)
  const wait = async () => {
    const [r] = await database.db
      .select({ s: sql`extract(epoch from ${inbox.nextAttemptAt} - now())`.mapWith(Number) })
      .from(inbox)
      .where(eq(inbox.webhookId, 'b'))
    return r!.s
  }
  const first = await wait()
  await makeDue()
  await processInbox(database.db)
  assert.equal((await row('b')).attempts, 2)
  assert.ok((await wait()) > first + 1)

  // Fixed: it goes through
  await database.db
    .update(inbox)
    .set({ payload: order({ id: 'o-b', items: [{ variantId: 'v1' }] }) })
    .where(eq(inbox.webhookId, 'b'))
  await makeDue()
  assert.equal(await processInbox(database.db), 1)
  assert.deepEqual([(await row('b')).error, !!(await row('b')).processedAt], [null, true])
  assert.equal(await database.db.$count(orderLines), 1)
})

test('events that keep failing do not hold up new ones', async () => {
  await state('ready')
  await deliver(broken('b1'), broken('b2'), broken('b3'))
  await processInbox(database.db)
  await makeDue()
  await deliver(opening('x'), sale('y', 9))
  assert.equal(await processInbox(database.db, 2), 2)
  assert.equal(await bal(), 9)
})

test('two runs at once apply an event once', async () => {
  await state('ready')
  await deliver(opening('a'), sale('b', 9))
  await Promise.all([processInbox(database.db), processInbox(database.db)])
  assert.equal(await bal(), 9)
  assert.equal(await database.db.$count(movements), 2)
})

test('processed events are deleted after 30 days', async () => {
  await state('ready')
  await deliver(opening('old'), sale('new', 9), broken('waiting'))
  await processInbox(database.db)
  const age = (id: string, days: number) =>
    database.db
      .update(inbox)
      .set({ receivedAt: sql`now() - interval '40 days'`, processedAt: sql`now() - ${days} * interval '1 day'` })
      .where(eq(inbox.webhookId, id))
  await age('old', 31)
  await age('new', 29)
  await database.db
    .update(inbox)
    .set({ receivedAt: sql`now() - interval '40 days'` })
    .where(eq(inbox.webhookId, 'waiting'))
  await pruneInbox(database.db)
  assert.deepEqual(
    (await rows()).map((r) => r.webhookId),
    ['new', 'waiting'],
  )
})

test('a job runs one at a time, once more when asked during a run, and survives an error', async () => {
  let running = 0
  let runs = 0
  const run = oneAtATime(async () => {
    assert.equal(++running, 1)
    await new Promise((resolve) => setTimeout(resolve, 5))
    running--
    if (++runs === 1) throw new Error('database gone')
  })
  await Promise.all([run(), run(), run()])
  assert.equal(runs, 2)
  await run()
  assert.equal(runs, 3)
})

test('events of a shop that is read again meanwhile wait, also those of a run that has started', async () => {
  await state('ready')
  await deliver(opening('a'), sale('b', 9))
  // The shop is no longer ready when the run gets to the second event
  let transactions = 0
  const db: typeof database.db = Object.create(database.db)
  db.transaction = async (...args) => {
    if (++transactions === 2) await state('syncing')
    return database.db.transaction(...args)
  }
  assert.equal(await processInbox(db), 1)
  const waiting = await row('b')
  assert.deepEqual([waiting.processedAt, waiting.attempts, waiting.error], [null, 0, null])
  await state('ready')
  assert.equal(await processInbox(database.db), 1)
  assert.equal(await bal(), 9)
})

/** The app with the real SDK, and a store that gives it keys and tokens and signs webhooks */
async function signedWebhooks(context: TestContext) {
  const [store, app] = [await generateKeyPair(), await generateKeyPair()]
  const jwk = await toJwk(store.publicKey)
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    const token = { access_token: 'token', expires_in: 3600, installation_id: 'i1' }
    response.end(JSON.stringify(request.url?.endsWith('/oauth/jwks') ? { keys: [jwk] } : token))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  context.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const instance = `http://localhost:${(server.address() as AddressInfo).port}`
  const seen = { runs: 0 }
  const { request } = buildApp({
    shopnex: createShopnexApp({ clientId: 'app_test', appKey: app.privateKey }),
    db: database.db,
    appUrl: 'https://inventory.example.com',
    onWebhook: () => void seen.runs++,
  })
  const post = async (id: string, type: string, tamper = false) => {
    const body = JSON.stringify({ type, timestamp: t(7).toISOString(), shopId: 'default', data: order() })
    const timestamp = String(Math.floor(Date.now() / 1000))
    const signature = await sign(await importPrivateKey(store.privateKey), `${id}.${timestamp}.${body}`)
    return request('/shopnex/webhook', {
      method: 'POST',
      headers: {
        'webhook-id': id,
        'webhook-timestamp': timestamp,
        'webhook-signature': `v1,hmac v1a,${signature}`,
        'shopnex-instance': instance,
        'shopnex-key-id': await keyId(store.publicKey),
      },
      body: tamper ? body.replace('default', 'another') : body,
    })
  }
  return { instance, seen, post }
}

test('an invalid signature answers 401 and stores nothing', async (context) => {
  const { instance, seen, post } = await signedWebhooks(context)
  assert.equal((await post('w1', 'order.created', true)).status, 401)
  assert.equal((await rows()).length, 0)
  assert.equal(seen.runs, 0)

  assert.equal((await post('w1', 'order.created')).status, 204)
  assert.equal((await post('w1', 'order.created')).status, 204)
  assert.equal((await post('w2', 'webhook.test')).status, 204)
  const stored = await rows()
  assert.deepEqual(
    stored.map((r) => [r.instance, r.shopId, r.webhookId, r.type, r.eventAt.getTime()]),
    [[instance, 'default', 'w1', 'order.created', t(7).getTime()]],
  )
  assert.ok(seen.runs > 0)
})

test('a webhook is answered only once it is stored', async (context) => {
  const { seen, post } = await signedWebhooks(context)
  await post('w0', 'order.created')
  // The embedded database has one connection: this keeps the webhook from being stored
  let release = () => {}
  let held = () => {}
  const started = new Promise<void>((resolve) => void (held = resolve))
  const holding = database.db.transaction(async () => {
    held()
    await new Promise<void>((resolve) => void (release = resolve))
  })
  await started
  const answer = post('w1', 'order.created')
  const first = await Promise.race([answer, new Promise((resolve) => setTimeout(resolve, 250, 'waiting'))])
  const { runs } = seen
  release()
  await holding
  assert.equal(first, 'waiting')
  assert.equal(runs, 1)
  assert.equal((await answer).status, 204)
  assert.ok(await row('w1'))
})
