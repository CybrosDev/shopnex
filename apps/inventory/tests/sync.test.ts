import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { and, asc, eq } from 'drizzle-orm'
import type { ShopKey } from '../src/db'
import { withShop } from '../src/db'
import { processInbox, receive } from '../src/inbox'
import { balance, history } from '../src/ledger'
import { movements, shops, variants } from '../src/schema'
import { TOPICS, ensureWebhook, readProducts, setUp } from '../src/sync'
import { testDatabase } from './db'
import { fakeShop, product } from './fake-shop'

let database: Awaited<ReturnType<typeof testDatabase>>
before(async () => void (database = await testDatabase()))
beforeEach(() => database.reset())
after(() => database.close())

const APP = 'https://inventory.example.com'
const key: ShopKey = { instance: 'https://shop.example.com', shopId: 'default' }
const other: ShopKey = { ...key, shopId: 'other' }
const t = (seconds: number) => new Date(Date.UTC(2026, 0, 1) + seconds * 1000)

type Fake = ReturnType<typeof fakeShop>
type Stock = Record<string, number | null>
/** A product with one variant per entry. Products are listed in the order given */
let created = 0
beforeEach(() => void (created = 0))
const goods = (id: string, stock: Stock) =>
  product({
    id,
    title: `Product ${id}`,
    createdAt: new Date(Date.UTC(2025, 0, 1) - ++created * 1000).toISOString(),
    variants: Object.entries(stock).map(([id, inventoryQuantity]) => ({ id, title: id, inventoryQuantity })),
  })
const many = (count: number) => Array.from({ length: count }, (_, i) => goods(`p${i}`, { [`v${i}`]: 10 }))
/** A store whose clock the test moves. It is far from the app's, so its `Date` header counts */
function storeAt(seconds: number, options: Parameters<typeof fakeShop>[0] = {}) {
  const clock = { at: t(seconds) }
  return { ...fakeShop({ ...options, now: () => clock.at }), clock }
}
const setStock = (fake: Fake, variantId: string, quantity: number | null) => {
  for (const v of fake.products.flatMap((p) => p.variants)) if (v.id === variantId) v.inventoryQuantity = quantity
}
const uninstall = (fake: Fake) => void fake.webhooks.splice(0)
/** Runs `fn` at each page of products that is read; what it returns, if anything, is the answer */
function onPage(fake: Fake, fn: (page: number) => unknown) {
  const { admin } = fake.shop
  const real = admin.fetch
  let page = 0
  admin.fetch = async (path, init) => {
    const answer = path.startsWith('/products?') ? await fn(++page) : undefined
    return answer instanceof Response ? answer : real(path, init)
  }
  return () => void (admin.fetch = real)
}
const fails = () => Response.json({ message: 'Internal server error' }, { status: 500 })

let events = 0
const stockEvent = (variantId: string, at: Date, after: number, change: number, reason = 'order') => ({
  id: `wh${++events}`,
  type: 'inventory.updated',
  at,
  data: {
    variantId,
    productId: 'p',
    sku: null,
    inventoryQuantity: after,
    change,
    reason,
    updatedAt: at.toISOString(),
  },
})

const theShop = async (of = key) =>
  (
    await database.db
      .select()
      .from(shops)
      .where(and(eq(shops.instance, of.instance), eq(shops.shopId, of.shopId)))
  )[0]
const bal = (variantId: string, of = key) => withShop(database.db, of, (tx) => balance(tx, of, variantId))
const entries = async (variantId?: string, of = key) =>
  (
    await database.db
      .select()
      .from(movements)
      .where(
        and(
          eq(movements.instance, of.instance),
          eq(movements.shopId, of.shopId),
          variantId ? eq(movements.variantId, variantId) : undefined,
        ),
      )
      .orderBy(asc(movements.liveAt), asc(movements.seq))
  ).filter((m) => m.quantity !== 0)
const shown = async (variantId: string, of = key) =>
  (await entries(variantId, of)).map((m) => [m.type, m.quantity, m.note])
const theVariant = async (variantId: string, of = key) =>
  (
    await database.db
      .select()
      .from(variants)
      .where(and(eq(variants.shopId, of.shopId), eq(variants.variantId, variantId)))
  )[0]

test('reads all 250 products and opens every tracked variant once', async () => {
  const fake = fakeShop({ products: many(250) })
  setStock(fake, 'v7', null)
  await setUp(database.db, fake.shop, APP)
  await setUp(database.db, fake.shop, APP)
  const opened = await entries()
  assert.equal(opened.length, 249)
  assert.ok(opened.every((m) => m.type === 'opening' && m.quantity === 10 && m.source === `opening:${m.variantId}`))
  const row = await theVariant('v249')
  assert.deepEqual(
    [row?.productId, row?.productTitle, row?.variantTitle, row?.tracked, row?.liveQuantity],
    ['p249', 'Product p249', 'v249', true, 10],
  )
  assert.equal(row?.stateAt?.getTime(), opened.find((m) => m.variantId === 'v249')?.liveAt?.getTime())
  const untracked = await theVariant('v7')
  assert.deepEqual([untracked?.tracked, untracked?.liveQuantity], [false, null])
  assert.ok(untracked?.stateAt)
  assert.equal((await theShop())?.syncState, 'ready')
})

test('subscribes before the first page is read, and saves the shop', async () => {
  const fake = fakeShop({
    currency: 'PKR',
    products: many(1),
    channels: [
      { id: 'c1', name: 'Online Store' },
      { id: 'c2', name: 'Till' },
    ],
  })
  onPage(fake, () => assert.equal(fake.webhooks.length, 1))
  await setUp(database.db, fake.shop, APP)
  assert.deepEqual(
    [fake.webhooks[0]!.url, fake.webhooks[0]!.active, [...fake.webhooks[0]!.topics].sort()],
    [`${APP}/shopnex/webhook`, true, [...TOPICS].sort()],
  )
  assert.equal(TOPICS.length, 8)
  const shop = await theShop()
  assert.deepEqual([shop?.name, shop?.currency], ['Fake shop', 'PKR'])
  assert.ok(shop?.syncedAt)

  // A deleted channel keeps its name, for its orders
  fake.channels.splice(0, 2, { id: 'c1', name: 'Web' }, { id: 'c3', name: 'Market' })
  await setUp(database.db, fake.shop, APP)
  assert.deepEqual((await theShop())?.channels, { c1: 'Web', c2: 'Till', c3: 'Market' })
})

test('an app that may not read the channels is set up without their names', async () => {
  const fake = fakeShop({ products: [goods('p1', { v1: 10 })], channelsRefused: true })
  await setUp(database.db, fake.shop, APP)
  const shop = await theShop()
  assert.deepEqual([shop?.syncState, shop?.channels], ['ready', {}])
})

test('install and first page load together set up once', async () => {
  const fake = fakeShop({ products: many(3) })
  await Promise.all([setUp(database.db, fake.shop, APP), setUp(database.db, fake.shop, APP)])
  assert.equal(fake.webhooks.length, 1)
  assert.equal(fake.calls.filter((c) => c.path.startsWith('/products')).length, 1)
  assert.equal((await entries()).length, 3)
})

test('a sale during the first read is not counted twice', async () => {
  const fake = storeAt(0, { products: [goods('p1', { v1: 10 })] })
  onPage(fake, () => {
    setStock(fake, 'v1', 9)
    fake.clock.at = t(5)
  })
  await setUp(database.db, fake.shop, APP)
  await receive(database.db, key, stockEvent('v1', t(3), 9, -1))
  assert.equal(await processInbox(database.db), 1)
  assert.equal(await bal('v1'), 9)
  assert.deepEqual((await shown('v1')).map(([type]) => type).sort(), ['correction', 'opening', 'sale'])
})

test('the app clock dates a reading, unless the store is more than 2 seconds away', async () => {
  const readAt = async (storeTime: () => Date) => {
    const pages = readProducts(fakeShop({ products: many(1), now: storeTime }).shop)
    for await (const page of pages) return page.readAt.getTime()
  }
  const start = Date.now()
  // The header has whole seconds only: up to a second behind
  const near = (await readAt(() => new Date(Date.now() - 900)))!
  assert.ok(near >= start && near <= Date.now(), String(near))
  assert.equal(await readAt(() => t(5)), t(5).getTime())
  const ahead = new Date(Math.ceil(Date.now() / 1000) * 1000 + 60_000)
  assert.equal(await readAt(() => ahead), ahead.getTime())
})

test('a product created or deleted while reading hides no other product', async () => {
  for (const change of [
    (fake: Fake) => void fake.products.splice(10, 1),
    (fake: Fake) => void fake.products.splice(0, 100),
    (fake: Fake) => void fake.products.unshift(product({ id: 'new', createdAt: '2026-01-01T00:00:00.000Z' })),
  ]) {
    created = 0
    const fake = fakeShop({ products: many(250) })
    onPage(fake, (page) => (page === 2 ? change(fake) : undefined))
    const read: string[] = []
    for await (const { products } of readProducts(fake.shop)) read.push(...products.map((p) => p.id))
    assert.equal(new Set(read).size, read.length)
    assert.deepEqual(
      many(250)
        .map((p) => p.id)
        .filter((id) => !read.includes(id)),
      [],
    )
  }
})

test('a page failing halfway removes nothing, and the next call starts again', async () => {
  const fake = storeAt(0, { products: many(150) })
  let restore = onPage(fake, (page) => (page === 2 ? fails() : undefined))
  await assert.rejects(setUp(database.db, fake.shop, APP), /500/)
  assert.equal((await theShop())?.syncState, 'syncing')
  assert.equal((await entries()).length, 100)

  // A sale before the retry comes as an event: the first opening stands
  restore()
  setStock(fake, 'v0', 9)
  await receive(database.db, key, stockEvent('v0', t(5), 9, -1))
  assert.equal(await processInbox(database.db), 0)
  fake.clock.at = t(10)
  await setUp(database.db, fake.shop, APP)
  await processInbox(database.db)
  assert.deepEqual(await shown('v0'), [
    ['opening', 10, null],
    ['sale', -1, null],
  ])
  assert.equal((await entries()).filter((m) => m.type === 'opening').length, 150)

  // The same after a reinstall, where every variant is known
  uninstall(fake)
  setStock(fake, 'v0', 4)
  setStock(fake, 'v149', 3)
  fake.clock.at = t(20)
  restore = onPage(fake, (page) => (page === 2 ? fails() : undefined))
  await assert.rejects(setUp(database.db, fake.shop, APP), /500/)
  restore()
  assert.equal((await theShop())?.syncState, 'syncing')
  assert.equal((await entries()).filter((m) => m.type === 'variant_removed').length, 0)
  assert.equal((await theVariant('v149'))?.removedAt, null)
  // Its webhook is there now, but the second page is still to be compared
  fake.clock.at = t(30)
  await setUp(database.db, fake.shop, APP)
  assert.deepEqual([await bal('v0'), await bal('v149')], [4, 3])
  assert.equal((await entries()).filter((m) => m.type === 'unexplained').length, 2)
  assert.equal((await theShop())?.syncState, 'ready')
})

test('a shop left in syncing by a crash starts again', async () => {
  const fake = fakeShop({ products: many(2) })
  await withShop(database.db, key, (tx) => tx.update(shops).set({ syncState: 'syncing' }))
  await setUp(database.db, fake.shop, APP)
  assert.equal((await theShop())?.syncState, 'ready')
  assert.equal((await entries()).length, 2)
})

test('reinstall records the difference as unexplained with "While uninstalled"', async () => {
  const fake = storeAt(0, {
    products: [goods('p1', { v1: 10, v2: 10, started: null, stopped: 5 })],
  })
  await setUp(database.db, fake.shop, APP)
  uninstall(fake)
  setStock(fake, 'v1', 7)
  setStock(fake, 'started', 4)
  setStock(fake, 'stopped', null)
  fake.products.push(goods('p2', { added: 6 }))
  fake.products[0]!.title = 'Renamed'
  fake.clock.at = t(100)
  // Events wait while the products are read again
  onPage(fake, async () => assert.equal((await theShop())?.syncState, 'syncing'))
  await setUp(database.db, fake.shop, APP)

  assert.deepEqual(await shown('v1'), [
    ['opening', 10, null],
    ['unexplained', -3, 'While uninstalled'],
  ])
  assert.deepEqual(await shown('v2'), [['opening', 10, null]])
  assert.deepEqual(await shown('started'), [['opening', 4, null]])
  assert.deepEqual(await shown('stopped'), [
    ['opening', 5, null],
    ['store_edit', -5, 'Stopped tracking'],
  ])
  assert.deepEqual(await shown('added'), [['opening', 6, null]])
  assert.equal((await theVariant('v2'))?.productTitle, 'Renamed')
  assert.equal(fake.webhooks.length, 1)

  // Once more: its readings are not taken for a repeat of the last ones
  uninstall(fake)
  setStock(fake, 'v1', 2)
  setStock(fake, 'started', 1)
  fake.clock.at = t(200)
  await setUp(database.db, fake.shop, APP)
  assert.deepEqual([await bal('v1'), await bal('started'), await bal('v2')], [2, 1, 10])
})

test('a change made while uninstalled counts, also when a sale after it hides the difference', async () => {
  const fake = storeAt(0, { products: [goods('p1', { v1: 10, v2: 10 })] })
  await setUp(database.db, fake.shop, APP)
  uninstall(fake)
  setStock(fake, 'v1', 11)
  setStock(fake, 'v2', 7)
  fake.clock.at = t(100)
  // Subscribed at 100, sold at 103, read at 105: the number is what the ledger has
  onPage(fake, () => {
    setStock(fake, 'v1', 10)
    fake.clock.at = t(105)
  })
  await setUp(database.db, fake.shop, APP)
  const seen = async (variantId: string) =>
    (await history(database.db, key, variantId, { limit: 10 })).map((m) => [m.type, m.quantity, m.note])
  assert.deepEqual(await seen('v1'), [['opening', 10, null]])
  assert.deepEqual(await seen('v2'), [
    ['unexplained', -3, 'While uninstalled'],
    ['opening', 10, null],
  ])

  await receive(database.db, key, stockEvent('v1', t(103), 10, -1))
  assert.equal(await processInbox(database.db), 1)
  assert.equal(await bal('v1'), 10)
  assert.equal(await bal('v1'), fake.stockOf('v1'))
})

test('a read after a gap opens a variant known only from a sale', async () => {
  const fake = storeAt(0)
  await setUp(database.db, fake.shop, APP)
  fake.products.push(goods('p', { v1: 4 }))
  await receive(database.db, key, stockEvent('v1', t(5), 4, -1))
  await processInbox(database.db)
  uninstall(fake)
  fake.clock.at = t(10)
  await setUp(database.db, fake.shop, APP)
  assert.deepEqual(await shown('v1'), [
    ['sale', -1, null],
    ['opening', 5, null],
  ])
  assert.deepEqual([(await theVariant('v1'))?.tracked, (await theVariant('v1'))?.liveQuantity], [true, 4])
})

test('a variant deleted while uninstalled is closed, for this shop only', async () => {
  const stock = { v1: 10, v2: 5 }
  const fake = storeAt(0, { products: [goods('p1', stock), goods('p2', { v3: 3 })] })
  const neighbour = storeAt(0, { shopId: 'other', products: [goods('p1', stock), goods('p2', { v3: 3 })] })
  await setUp(database.db, fake.shop, APP)
  await setUp(database.db, neighbour.shop, APP)
  uninstall(fake)
  fake.products[0]!.variants.splice(1, 1)
  fake.products.splice(1, 1)
  fake.clock.at = t(100)
  await setUp(database.db, fake.shop, APP)
  assert.deepEqual([await bal('v1'), await bal('v2'), await bal('v3')], [10, 0, 0])
  assert.deepEqual((await shown('v3'))[1], ['variant_removed', -3, null])
  assert.equal((await entries('v3'))[1]!.review, 'variant_removed')
  assert.equal((await theVariant('v2'))?.removedAt?.getTime(), t(100).getTime())
  assert.deepEqual([await bal('v2', other), await bal('v3', other)], [5, 3])
  assert.equal((await theVariant('v2', other))?.removedAt, null)
})

test('newer news of a variant is not overwritten by the read', async () => {
  const fake = storeAt(0, { products: [goods('p1', { v1: 10 })] })
  await setUp(database.db, fake.shop, APP)
  await receive(database.db, key, stockEvent('v1', t(50), 8, -2))
  await processInbox(database.db)
  uninstall(fake)
  fake.clock.at = t(40)
  await setUp(database.db, fake.shop, APP)
  const row = await theVariant('v1')
  assert.deepEqual([row?.liveQuantity, row?.stateAt?.getTime()], [8, t(50).getTime()])
  assert.equal(await bal('v1'), 8)
})

test('a subscription that lacks a topic, is off or has a double is repaired in place, and the products read again', async () => {
  for (const spoil of [
    (fake: Fake) => void (fake.webhooks[0]!.topics = fake.webhooks[0]!.topics.slice(1)),
    (fake: Fake) => void (fake.webhooks[0]!.active = false),
    // Each would deliver every event, with an id of its own: all sales would count twice
    (fake: Fake) => void fake.webhooks.unshift({ ...fake.webhooks[0], id: 'older' }),
  ]) {
    await database.reset()
    const fake = storeAt(0, { products: [goods('p1', { v1: 10 })] })
    await setUp(database.db, fake.shop, APP)
    const { id } = fake.webhooks[0]!
    spoil(fake)
    setStock(fake, 'v1', 6)
    fake.clock.at = t(100)
    await setUp(database.db, fake.shop, APP)
    // The same one: replacing it would delete the events that the store has yet to deliver
    assert.deepEqual(
      fake.webhooks.map((w) => [w.id, w.active, w.topics.length]),
      [[id, true, 8]],
    )
    assert.equal(await bal('v1'), 6)
    assert.equal((await theShop())?.syncState, 'ready')
  }
})

test('a new address only moves the subscription: nothing was missed, so nothing is read again', async () => {
  const fake = storeAt(0, { products: [goods('p1', { v1: 10 })] })
  await setUp(database.db, fake.shop, APP)
  const staff = { ...fake.webhooks[0], id: 'staff', staff: true }
  fake.webhooks.push(staff)
  const { id } = fake.webhooks[0]!
  // A sale whose events the store is still trying to deliver
  setStock(fake, 'v1', 9)
  fake.clock.at = t(100)
  onPage(fake, () => assert.fail('read the products'))
  await setUp(database.db, fake.shop, 'https://new.example.com')
  assert.deepEqual(
    fake.webhooks.map((w) => [w.id, w.url]),
    [
      [id, 'https://new.example.com/shopnex/webhook'],
      ['staff', `${APP}/shopnex/webhook`],
    ],
  )
  assert.equal((await theShop())?.syncState, 'ready')
  assert.deepEqual(await shown('v1'), [['opening', 10, null]])
})

test('a crash right after subscribing does not leave the shop ready with changes missed', async () => {
  const fake = storeAt(0, { products: [goods('p1', { v1: 10 })] })
  await setUp(database.db, fake.shop, APP)
  uninstall(fake)
  setStock(fake, 'v1', 7)
  fake.clock.at = t(100)
  const { api } = fake.shop.admin
  const post = api.post
  api.post = (async (...args: Parameters<typeof post>) => {
    await post(...args)
    throw new TypeError('fetch failed')
  }) as typeof post
  await assert.rejects(setUp(database.db, fake.shop, APP), /fetch failed/)
  api.post = post
  assert.equal(fake.webhooks.length, 1)
  assert.equal((await theShop())?.syncState, 'syncing')
  await setUp(database.db, fake.shop, APP)
  assert.equal(await bal('v1'), 7)
})

test('a first install that is tried again shows only what happened', async () => {
  // Between two seconds: the header, without the fraction, is earlier than the subscription
  const fake = storeAt(0.5, { products: many(150) })
  const restore = onPage(fake, (page) => (page === 2 ? fails() : undefined))
  await assert.rejects(setUp(database.db, fake.shop, APP), /500/)
  restore()
  setStock(fake, 'v0', 9)
  await receive(database.db, key, stockEvent('v0', t(3), 9, -1))
  fake.clock.at = t(10)
  await setUp(database.db, fake.shop, APP)
  await processInbox(database.db)
  assert.deepEqual(await shown('v0'), [
    ['opening', 10, null],
    ['sale', -1, null],
  ])
})

test('a variant compared by a failed run and deleted before the next is closed', async () => {
  const fake = storeAt(0, { products: many(150) })
  await setUp(database.db, fake.shop, APP)
  uninstall(fake)
  setStock(fake, 'v0', 4)
  fake.clock.at = t(100)
  const restore = onPage(fake, (page) => (page === 2 ? fails() : undefined))
  await assert.rejects(setUp(database.db, fake.shop, APP), /500/)
  restore()
  assert.equal(await bal('v0'), 4)
  fake.products.splice(0, 1)
  fake.clock.at = t(200)
  await setUp(database.db, fake.shop, APP)
  assert.equal(await bal('v0'), 0)
  assert.ok((await theVariant('v0'))?.removedAt)
})

test('a short page that is not the last one stops the read, and removes nothing', async () => {
  const fake = storeAt(0, { products: many(120) })
  await setUp(database.db, fake.shop, APP)
  uninstall(fake)
  fake.clock.at = t(100)
  // A store that gives 50 products a page, whatever is asked
  const restore = onPage(fake, () => Response.json({ items: fake.products.slice(0, 50), total: 120 }))
  await assert.rejects(setUp(database.db, fake.shop, APP), /50 of 120/)
  restore()
  assert.equal((await theShop())?.syncState, 'syncing')
  assert.equal((await entries()).filter((m) => m.type === 'variant_removed').length, 0)
  await setUp(database.db, fake.shop, APP)
  assert.equal((await theShop())?.syncState, 'ready')
})

test('ensureWebhook leaves a complete subscription alone', async () => {
  const fake = fakeShop()
  await ensureWebhook(fake.shop, APP)
  const [{ id }] = fake.webhooks as [{ id: string }]
  await ensureWebhook(fake.shop, APP)
  assert.deepEqual(
    fake.webhooks.map((w) => w.id),
    [id],
  )
})
