import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { and, asc, eq } from 'drizzle-orm'
import { type ShopKey, withShop } from '../src/db'
import { type StoreEvent, applyEvent, applyRemovedVariant, stripEvent } from '../src/events'
import { balance, post, postEvent } from '../src/ledger'
import { linkOrders, saveOrder, unexplainedOrderGroups } from '../src/orders'
import { movements, orderLines, orders, variants } from '../src/schema'
import { testDatabase } from './db'
import { order, product } from './fake-shop'

// Ids of changes that this app asked for
const A1 = '00000000-0000-4000-8000-0000000000a1'
const A2 = '00000000-0000-4000-8000-0000000000a2'

let database: Awaited<ReturnType<typeof testDatabase>>
before(async () => void (database = await testDatabase()))
beforeEach(() => database.reset())
after(() => database.close())

const key: ShopKey = { instance: 'https://shop.example.com', shopId: 'default' }
const other: ShopKey = { ...key, shopId: 'other' }
const t = (seconds: number) => new Date(Date.UTC(2026, 0, 1) + seconds * 1000)
const DAY = 86_400

let next = 0
const event = (type: string, at: Date, data: unknown): StoreEvent => ({ id: `wh${++next}`, type, at, data })
const send = async (...events: StoreEvent[]) => {
  for (const e of events) await withShop(database.db, key, (tx) => applyEvent(tx, key, e))
}

// The store's events. Stock events carry their own time; the envelope's is a little later
const stock = (reason: string, at: Date, after: number | null, change: number | null, extra: object = {}) =>
  event('inventory.updated', new Date(+at + 3), {
    variantId: 'v1',
    productId: 'p1',
    sku: 'SKU',
    inventoryQuantity: after,
    change,
    reason,
    updatedAt: at.toISOString(),
    ...extra,
  })
const listing = (at: Date, stockOf: Record<string, number | null>, type = 'product.updated', title = 'Shirt') =>
  event(
    type,
    at,
    product({
      id: 'p1',
      title,
      variants: Object.entries(stockOf).map(([id, inventoryQuantity]) => ({ id, title: id, inventoryQuantity })),
    }),
  )
const open = (quantity: number | null, at = t(0)) => send(listing(at, { v1: quantity }, 'product.created'))
type Line = { id: string; quantity: number; variantId?: string | null }
const orderOf = (id: string, at: Date, lines: Line[], more: object = {}) =>
  order({
    id,
    createdAt: at.toISOString(),
    items: lines.map((l) => ({ variantId: 'v1', ...l })),
    ...more,
  })

const bal = (variantId = 'v1', shop = key) => withShop(database.db, shop, (tx) => balance(tx, shop, variantId))
const all = () =>
  database.db
    .select()
    .from(movements)
    .where(and(eq(movements.instance, key.instance), eq(movements.shopId, key.shopId)))
    .orderBy(asc(movements.liveAt), asc(movements.seq))
/** What the ledger shows: the entries that changed something */
const rows = async () => (await all()).filter((m) => m.quantity !== 0).map((m) => [m.type, m.quantity])
const review = async (type: string) => (await all()).filter((m) => m.type === type).map((m) => m.review)
const row = async (variantId = 'v1') =>
  (
    await database.db
      .select()
      .from(variants)
      .where(and(eq(variants.shopId, key.shopId), eq(variants.variantId, variantId)))
  )[0]
const theOrder = async (id: string) => (await database.db.select().from(orders).where(eq(orders.orderId, id)))[0]!

function permutations<T>(items: T[]): T[][] {
  if (items.length < 2) return [items]
  return items.flatMap((item, i) => permutations(items.filter((_, j) => j !== i)).map((rest) => [item, ...rest]))
}

test('a sale links to its order, whichever arrives first', async () => {
  const sale = stock('order', t(10), 8, -2)
  const created = event('order.created', t(10.02), orderOf('o1', t(9.9), [{ id: 'l1', quantity: 2 }]))
  for (const events of permutations([sale, created])) {
    await database.reset()
    await open(10)
    await send(...events)
    assert.deepEqual(await rows(), [
      ['opening', 10],
      ['sale', -2],
    ])
    assert.equal((await all())[1]!.orderId, 'o1')
    assert.equal((await row())!.liveQuantity, 8)
  }
})

test('sales of neighbouring orders end at their own order, in any order of arrival', async () => {
  const events = [
    stock('order', t(10), 9, -1),
    event('order.created', t(10.02), orderOf('o1', t(9.9), [{ id: 'l1', quantity: 1 }])),
    stock('order', t(17), 8, -1),
    event('order.created', t(17.02), orderOf('o2', t(16.9), [{ id: 'l2', quantity: 1 }])),
  ]
  for (const arrival of permutations(events)) {
    await database.reset()
    await open(10)
    await send(...arrival)
    const sales = (await all()).filter((m) => m.type === 'sale')
    const message = arrival.map((e) => events.indexOf(e)).join(' ')
    assert.deepEqual(
      sales.map((m) => m.orderId),
      ['o1', 'o2'],
      message,
    )
    assert.equal(await bal(), 8, message)
  }
})

test('sales in a burst end at their own order, in any order of arrival', async () => {
  const saleA = stock('order', t(10), 9, -1)
  const orderA = event('order.created', t(10.02), orderOf('oA', t(9.99), [{ id: 'l1', quantity: 1 }]))
  const saleB = stock('order', t(10.022), 8, -1)
  const orderB = event('order.created', t(10.04), orderOf('oB', t(9.991), [{ id: 'l2', quantity: 1 }]))
  for (const arrival of permutations([saleA, orderA, saleB, orderB])) {
    await database.reset()
    await open(10)
    await send(...arrival)
    const sales = (await all()).filter((m) => m.type === 'sale')
    assert.deepEqual(
      sales.map((m) => [m.eventId, m.orderId]),
      [
        [saleA.id, 'oA'],
        [saleB.id, 'oB'],
      ],
      arrival.map((e) => [saleA, orderA, saleB, orderB].indexOf(e)).join(' '),
    )
  }
})

test('sales in a burst keep their own order when the created event is lost, or later than the paid one', async () => {
  const about = (topic: string, id: string, at: number, placed: number) =>
    event(topic, t(at), orderOf(id, t(placed), [{ id: `line ${id}`, quantity: 1 }]))
  const saleA = stock('order', t(10), 9, -1)
  const saleB = stock('order', t(10.022), 8, -1)
  const lost = [
    saleA,
    about('order.created', 'oA', 10.02, 9.99),
    about('order.paid', 'oA', 10.021, 9.99),
    saleB,
    about('order.paid', 'oB', 10.041, 9.991),
  ]
  const wrong: string[] = []
  const [, createdA, paidA, , paidB] = lost
  const createdB = about('order.created', 'oB', 10.04, 9.991)
  // Of the 720 with all six events, those in which both sales can first be linked by the time their order was placed
  const late = permutations([...lost, createdB]).filter(
    (a) => Math.max(a.indexOf(paidA!), a.indexOf(paidB!)) < Math.min(a.indexOf(createdA!), a.indexOf(createdB)),
  )
  for (const [events, arrivals] of [
    [lost, permutations(lost)],
    [[...lost, createdB], late],
  ] as const)
    for (const arrival of arrivals) {
      await database.reset()
      await open(10)
      await send(...arrival)
      const sales = (await all()).filter((m) => m.type === 'sale').map((m) => m.orderId)
      if (sales.join() !== 'oA,oB') wrong.push(`${arrival.map((e) => events.indexOf(e)).join(' ')}: ${sales.join()}`)
    }
  assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} arrival orders`)
})

test('an order of two variants links the sale of each', async () => {
  await send(listing(t(0), { v1: 10, v2: 10 }, 'product.created'))
  const lines = [
    { id: 'l1', quantity: 1 },
    { id: 'l2', quantity: 1, variantId: 'v2' },
  ]
  await send(
    stock('order', t(10), 9, -1),
    stock('order', t(10.001), 9, -1, { variantId: 'v2' }),
    event('order.created', t(10.02), orderOf('o1', t(9.9), lines)),
  )
  const sales = (await all()).filter((m) => m.type === 'sale')
  assert.deepEqual(
    sales.map((m) => [m.variantId, m.orderId]),
    [
      ['v1', 'o1'],
      ['v2', 'o1'],
    ],
  )
})

test('a sale keeps an order that is out of reach of the unlinked sale near it', async () => {
  await open(10)
  await send(
    stock('order', t(159), 8, -1),
    event('order.created', t(161), orderOf('o1', t(158.9), [{ id: 'l1', quantity: 1 }])),
    stock('order', t(100), 9, -1), // 59 s before the sale, 61 s before its order
  )
  const sales = (await all()).filter((m) => m.type === 'sale')
  assert.deepEqual(
    sales.map((m) => m.orderId),
    [null, 'o1'],
  )
})

test('cancellations with restock in a burst get their own lines, in any order of arrival', async () => {
  const cancelled = (id: string, line: string, at: number) =>
    event(
      'order.cancelled',
      t(at),
      orderOf(id, t(1), [{ id: line, quantity: 1 }], { cancelledAt: t(at - 0.001).toISOString() }),
    )
  const events = [
    stock('restock', t(50), 9, 1),
    cancelled('oA', 'l1', 50.02),
    stock('restock', t(50.022), 10, 1),
    cancelled('oB', 'l2', 50.04),
  ]
  for (const arrival of permutations(events)) {
    await database.reset()
    await open(8)
    await send(...arrival)
    const returns = (await all()).filter((m) => m.type === 'sale_returned')
    assert.deepEqual(
      returns.map((m) => [m.orderId, m.orderLineId]),
      [
        ['oA', 'l1'],
        ['oB', 'l2'],
      ],
      arrival.map((e) => events.indexOf(e)).join(' '),
    )
  }
})

test('an order whose created event was lost still explains its sale', async () => {
  await open(10)
  // Placed just before the sale: its time is not that of an event that follows the sale
  await send(
    stock('order', t(10), 9, -1),
    event('order.paid', t(60), orderOf('o1', t(9.9), [{ id: 'l1', quantity: 1 }])),
  )
  assert.equal((await all()).at(-1)!.orderId, 'o1')
})

test('one variant on two lines: one sale of 3, two returns of 1 and 2', async () => {
  const lines = [
    { id: 'l1', quantity: 1 },
    { id: 'l2', quantity: 2 },
  ]
  await open(10)
  await send(
    stock('order', t(10), 7, -3),
    event('order.created', t(10.02), orderOf('o1', t(9.9), lines)),
    stock('restock', t(50), 8, 1),
    stock('restock', t(50.001), 10, 2),
    event('order.cancelled', t(50.02), orderOf('o1', t(9.9), lines, { cancelledAt: t(50.01).toISOString() })),
  )
  const linked = (await all()).slice(1).map((m) => [m.type, m.quantity, m.orderId, m.orderLineId])
  assert.deepEqual(linked, [
    ['sale', -3, 'o1', null],
    ['sale_returned', 1, 'o1', 'l1'],
    ['sale_returned', 2, 'o1', 'l2'],
  ])
  assert.equal(await bal(), 10)
})

test('two equal lines get one return each', async () => {
  const lines = [
    { id: 'l1', quantity: 2 },
    { id: 'l2', quantity: 2 },
  ]
  await open(6)
  await send(
    event('order.cancelled', t(50.02), orderOf('o1', t(9.9), lines, { cancelledAt: t(50.01).toISOString() })),
    stock('restock', t(50), 8, 2),
    stock('restock', t(50.001), 10, 2),
  )
  assert.deepEqual((await all()).flatMap((m) => m.orderLineId ?? []).sort(), ['l1', 'l2'])
})

test('cancelled without restock: no stock comes back', async () => {
  const lines = [{ id: 'l1', quantity: 2 }]
  await open(10)
  await send(
    stock('order', t(10), 8, -2),
    event('order.created', t(10.02), orderOf('o1', t(9.9), lines)),
    event('order.cancelled', t(50), orderOf('o1', t(9.9), lines, { cancelledAt: t(49.9).toISOString() })),
  )
  assert.equal(await bal(), 8)
  assert.deepEqual((await theOrder('o1')).cancelledAt, t(49.9))
  assert.deepEqual((await theOrder('o1')).cancelEventAt, t(50))
})

test('the same webhook twice changes nothing', async () => {
  const lines = [{ id: 'l1', quantity: 2 }]
  const events = [
    listing(t(0), { v1: 10, v2: 4 }, 'product.created'),
    stock('order', t(10), 8, -2),
    event('order.created', t(10.02), orderOf('o1', t(9.9), lines)),
    stock('edit', t(20), 12, 4),
    listing(t(30), { v1: 12 }),
    stock('restock', t(50), 14, 2),
    event('order.cancelled', t(50.02), orderOf('o1', t(9.9), lines, { cancelledAt: t(50.01).toISOString() })),
    stock('edit', t(60), null, null),
    event('product.deleted', t(70), { id: 'p1', slug: 'p', title: 'Shirt' }),
  ]
  const everything = async () => [
    await all(),
    await database.db.select().from(variants).orderBy(variants.variantId),
    await database.db.select().from(orders),
    await database.db.select().from(orderLines),
  ]
  for (const e of events) {
    await send(e)
    const once = await everything()
    await send(e)
    assert.deepEqual(await everything(), once, e.type)
  }
  const once = await everything()
  await send(...events)
  assert.deepEqual(await everything(), once)
})

test('an untracked variant’s order makes no movement', async () => {
  await open(null)
  await send(event('order.created', t(10), orderOf('o1', t(9.9), [{ id: 'l1', quantity: 2 }])))
  assert.deepEqual(await all(), [])
  const groups = await withShop(database.db, key, (tx) => unexplainedOrderGroups(tx, key, 'v1'))
  assert.deepEqual(groups, [{ orderId: 'o1', quantity: 2, at: t(10), cancelledAt: null }])
})

test('unexplained orders are totals per variant, without those that have a sale', async () => {
  await open(10)
  await send(
    stock('order', t(10), 7, -3),
    event(
      'order.created',
      t(10.02),
      orderOf('o1', t(9.9), [
        { id: 'l1', quantity: 1 },
        { id: 'l2', quantity: 2 },
        { id: 'l3', quantity: 5, variantId: 'v2' },
      ]),
    ),
    event(
      'order.created',
      t(100),
      orderOf('o2', t(99.9), [
        { id: 'l4', quantity: 1 },
        { id: 'l5', quantity: 1 },
      ]),
    ),
  )
  const groups = (variantId: string, shop = key) =>
    withShop(database.db, shop, (tx) => unexplainedOrderGroups(tx, shop, variantId))
  assert.deepEqual(await groups('v1'), [{ orderId: 'o2', quantity: 2, at: t(100), cancelledAt: null }])
  assert.deepEqual(await groups('v2'), [{ orderId: 'o1', quantity: 5, at: t(10.02), cancelledAt: null }])
  assert.deepEqual(await groups('v1', other), [])
})

test('an edit is worked out from the stock after it, not from change', async () => {
  await open(10)
  await send(stock('edit', t(10), 7, 99))
  assert.deepEqual(await rows(), [
    ['opening', 10],
    ['store_edit', -3],
  ])
  assert.equal((await row())!.liveQuantity, 7)
})

test('an edit of an unknown variant opens it; an older product event only fills in the titles', async () => {
  await send(stock('edit', t(10), 7, 2))
  assert.deepEqual(await rows(), [['opening', 7]])
  const { productTitle, productId, sku, tracked } = (await row())!
  assert.deepEqual([productTitle, productId, sku, tracked], ['', 'p1', 'SKU', true])
  await open(5)
  assert.equal(await bal(), 7)
  const filled = (await row())!
  assert.deepEqual([filled.productTitle, filled.variantTitle, filled.liveQuantity], ['Shirt', 'v1', 7])
})

const receipt = (quantity: number, liveAt: Date | null, source: string) =>
  withShop(database.db, key, (tx) => post(tx, key, { variantId: 'v1', quantity, type: 'purchase', source, liveAt }))

test('a stale form save after a receipt is flagged', async () => {
  await open(10)
  await receipt(30, t(10), 'r1')
  await send(stock('edit', t(20), 10, -30))
  const edit = (await all()).at(-1)!
  assert.deepEqual([edit.type, edit.quantity, edit.review], ['store_edit', -30, 'possible_overwrite'])
})

test('a stale form save is flagged also when the change it undid is heard of later', async () => {
  await open(10)
  await receipt(30, null, `outbox:${A1}`)
  await send(stock('edit', t(20), 10, -30))
  assert.deepEqual(await review('store_edit'), [null])
  await send(stock('edit', t(10), 40, 30, { adjustmentId: A1 }))
  assert.deepEqual(await review('store_edit'), ['possible_overwrite'])
  assert.equal(await bal(), 10)

  await database.reset()
  await open(10)
  await send(stock('edit', t(20), 10, 2), stock('order', t(10), 8, -2))
  assert.deepEqual(await review('store_edit'), ['possible_overwrite'])
  assert.equal(await bal(), 10)
})

test('an edit that undoes several changes is flagged, corrections and empty readings aside', async () => {
  await open(10)
  await send(
    stock('order', t(10), 9, -1),
    stock('edit', t(12), 9, 0), // no difference
    stock('order', t(15), 7, -2),
    stock('order', t(-5), 10, -1), // from before the opening: a correction next to it
    stock('edit', t(20), 10, 3),
  )
  assert.deepEqual(await review('store_edit'), [null, 'possible_overwrite'])
})

test('a normal edit is not flagged', async () => {
  await open(10)
  await send(stock('order', t(10), 8, -2), stock('edit', t(20), 15, 7))
  // Back to a number from before another edit, which is not a change this app could restore
  await send(stock('edit', t(30), 8, -7))
  assert.deepEqual(await review('store_edit'), [null, null])
})

test('a correction is not a change that an edit can undo', async () => {
  await open(10)
  // The late sale puts a correction next to the first edit, where stock went from 9 to 15
  await send(stock('edit', t(10), 15, 6), stock('order', t(5), 9, -1), stock('edit', t(20), 9, -6))
  assert.equal((await all()).filter((m) => m.type === 'correction').length, 1)
  assert.deepEqual(await review('store_edit'), [null, null])
})

test('an edit is not compared with stock from before an opening', async () => {
  await open(10)
  await send(stock('order', t(-5), 10, -1), stock('edit', t(20), 0, -10))
  assert.deepEqual(await review('store_edit'), [null])

  await database.reset()
  await open(10)
  await send(
    stock('order', t(10), 8, -2),
    stock('edit', t(20), null, null),
    stock('edit', t(30), 5, null),
    stock('edit', t(40), 10, 5),
  )
  assert.deepEqual(await review('store_edit'), [null, null])
  // A change since the opening still counts
  await send(stock('order', t(50), 7, -3), stock('edit', t(60), 10, 3))
  assert.deepEqual(await review('store_edit'), [null, null, 'possible_overwrite'])
})

test('an edit back to what stock was before a change of over 24 hours ago is not flagged', async () => {
  for (const [age, expected] of [
    [DAY, 'possible_overwrite'],
    [DAY + 1, null],
  ] as const) {
    await database.reset()
    await open(10)
    await send(stock('order', t(10), 8, -2), stock('edit', t(10 + age), 10, 2))
    assert.deepEqual(await review('store_edit'), [expected])
  }
})

test('what staff settled is not reviewed again', async () => {
  await open(10)
  await send(stock('order', t(10), 8, -2), stock('edit', t(20), 10, 2))
  await database.db.update(movements).set({ review: null, resolution: 'kept' }).where(eq(movements.type, 'store_edit'))
  await send(stock('order', t(15), 7, -1))
  assert.deepEqual(await review('store_edit'), [null])
})

test('stop and start tracking', async () => {
  await open(10)
  await send(stock('edit', t(10), null, null))
  assert.equal(await bal(), 0)
  assert.deepEqual([(await row())!.tracked, (await row())!.liveQuantity], [false, null])
  assert.equal((await all()).at(-1)!.note, 'Stopped tracking')
  await send(stock('edit', t(20), 5, null))
  assert.deepEqual(await rows(), [
    ['opening', 10],
    ['store_edit', -10],
    ['opening', 5],
  ])
  assert.equal((await row())!.tracked, true)
})

test('stopping, starting and selling end the same in any order of arrival', async () => {
  const events = [stock('edit', t(10), null, null), stock('edit', t(20), 5, null), stock('order', t(30), 3, -2)]
  for (const arrival of permutations(events)) {
    await database.reset()
    await open(10)
    await send(...arrival)
    const message = arrival.map((e) => events.indexOf(e)).join(' ')
    assert.equal(await bal(), 3, message)
    assert.equal((await row())!.tracked, true, message)
  }
})

test('saved product options that start or stop tracking open or close the variant', async () => {
  await open(null)
  // The sale after it is heard of first
  const started = listing(t(10), { v1: 5 })
  await send(stock('order', t(20), 3, -2), started)
  assert.deepEqual(await rows(), [
    ['opening', 5],
    ['sale', -2],
  ])
  await send(listing(t(30), { v1: null }))
  assert.equal(await bal(), 0)
  assert.equal((await row())!.tracked, false)
})

test('one variant save: the product event and the edit together open it once', async () => {
  const events = [listing(t(10), { v1: 5 }), stock('edit', t(10.002), 5, null)]
  for (const arrival of permutations(events)) {
    await database.reset()
    await open(null)
    await send(...arrival)
    assert.deepEqual(await rows(), [['opening', 5]])
    assert.equal((await all()).filter((m) => m.type === 'opening').length, 1)
  }
})

test('a sale or return of an unseen variant adds it, and product.deleted closes it', async () => {
  for (const [reason, change] of [
    ['order', -1],
    ['restock', 1],
  ] as const) {
    await database.reset()
    await send(stock(reason, t(10), 4, change))
    const { productId, productTitle, variantTitle, sku, tracked, liveQuantity, stateAt } = (await row())!
    assert.deepEqual(
      [productId, productTitle, variantTitle, sku, tracked, liveQuantity, stateAt],
      ['p1', '', '', 'SKU', false, null, null],
    )
    await send(event('product.deleted', t(20), { id: 'p1' }))
    assert.deepEqual([await bal(), (await row())!.removedAt], [0, t(20)])
  }
})

test('a variant known only from a sale opens as an unseen one does', async () => {
  for (const [opened, at] of [
    [stock('edit', t(5), 5, null), t(5)],
    [stock('edit', t(20), 4, 1), t(20)],
    [listing(t(5), { v1: 5 }, 'product.created'), t(5)],
    [listing(t(20), { v1: 4 }), t(20)],
  ] as const) {
    await database.reset()
    await send(stock('order', t(10), 4, -1), opened)
    const opening = (await all()).find((m) => m.type === 'opening')
    assert.deepEqual([await bal(), opening?.liveAt, (await row())!.tracked], [4, at, true])
  }
})

test('our adjustment does not open a variant known only from a sale', async () => {
  // 1 in stock, sold, then 5 added: that looks as if tracking started with the 5
  await send(
    stock('order', t(10), 0, -1),
    stock('edit', t(20), 5, 5, { adjustmentId: A1 }),
    listing(t(0), { v1: 1 }, 'product.created'),
  )
  assert.deepEqual(await rows(), [
    ['opening', 1],
    ['sale', -1],
  ])
  assert.equal((await row())!.tracked, true)
})

test('our adjustment does not track a variant whose start and sales we have yet to hear of', async () => {
  await open(null)
  await withShop(database.db, key, (tx) =>
    post(tx, key, { variantId: 'v1', quantity: 5, type: 'found', source: `outbox:${A1}`, liveAt: null }),
  )
  // Tracked from 1 since t(5), which we do not know
  await send(stock('order', t(10), 0, -1), stock('edit', t(20), 5, 5, { adjustmentId: A1 }))
  assert.deepEqual([await bal(), (await row())!.tracked], [4, false])
  await send(stock('edit', t(5), 1, null))
  assert.deepEqual([await bal(), (await row())!.tracked], [5, true])
})

test('another quantity in a product event is left to the drift check', async () => {
  await open(10)
  await send(listing(t(10), { v1: 25 }, 'product.updated', 'Renamed'))
  assert.equal(await bal(), 10)
  assert.equal((await row())!.productTitle, 'Renamed')
})

test('an older product event changes nothing newer', async () => {
  await open(10)
  await send(listing(t(20), { v1: 10, v3: 4 }, 'product.updated', 'New name')) // v3 is new
  await send(listing(t(30), { v1: 10 }, 'product.updated', 'New name')) // v3 is gone
  const recorded = await rows()
  await send(listing(t(10), { v1: null, v3: 9 }), listing(t(25), { v1: 8, v3: 4 }))
  assert.deepEqual(await rows(), recorded)
  assert.deepEqual([(await row())!.tracked, (await row())!.productTitle], [true, 'New name'])
  assert.deepEqual((await row('v3'))!.removedAt, t(30))
  // Without v4, which was first seen after it
  await send(listing(t(50), { v1: 10, v4: 6 }), listing(t(40), { v1: 10 }))
  assert.equal((await row('v4'))!.removedAt, null)
  assert.equal(await bal('v4'), 6)
})

test('a removed variant closes at zero and asks for review; with no units it does not ask', async () => {
  await send(listing(t(0), { v1: 10, v2: 0, v3: 3 }, 'product.created'))
  await send(listing(t(10), { v3: 3 }))
  const closed = (await all()).filter((m) => m.type === 'variant_removed')
  assert.deepEqual(closed.map((m) => [m.variantId, m.quantity, m.review]).sort(), [
    ['v1', -10, 'variant_removed'],
    ['v2', 0, null],
  ])
  assert.deepEqual((await row('v1'))!.removedAt, t(10))
  await send(event('product.deleted', t(20), { id: 'p1', slug: 'p', title: 'Shirt' }))
  assert.equal(await bal('v3'), 0)
  assert.deepEqual((await row('v3'))!.removedAt, t(20))
})

test('a removed variant whose last units turn out to be sold asks for no review', async () => {
  await open(2)
  await send(event('product.deleted', t(20), { id: 'p1', slug: 'p', title: 'Shirt' }))
  assert.deepEqual(await review('variant_removed'), ['variant_removed'])
  await send(stock('order', t(10), 0, -2))
  assert.deepEqual(await review('variant_removed'), [null])
  assert.equal(await bal(), 0)
})

test('a variant with newer news than the read that misses it is not removed', async () => {
  await open(10)
  await send(stock('order', t(10), 8, -2))
  await withShop(database.db, key, (tx) => applyRemovedVariant(tx, key, 'v1', t(5), 'read'))
  assert.equal(await bal(), 8)
  assert.equal((await row())!.removedAt, null)
})

test('a late event only links to a recovered sale', async () => {
  await open(10)
  await withShop(database.db, key, async (tx) => {
    await saveOrder(tx, key, orderOf('o1', t(10), [{ id: 'l1', quantity: 2 }]) as never, {})
    await postEvent(tx, key, {
      variantId: 'v1',
      quantity: -2,
      type: 'sale',
      source: 'recovered:o1:v1',
      liveAt: t(10),
      orderId: 'o1',
    })
  })
  const late = stock('order', t(10.02), 8, -2)
  await send(late, late)
  assert.equal(await bal(), 8)
  const [, sale, ...rest] = await all()
  assert.deepEqual([sale!.eventId, sale!.orderId, rest.length], [late.id, 'o1', 0])
  // Another sale of the same is its own, and does not take the recovered order
  await send(stock('order', t(12), 6, -2))
  assert.equal(await bal(), 6)
  assert.equal((await all()).at(-1)!.orderId, null)
})

test('a recovered sale keeps its order when another sale is closer to it', async () => {
  const created = orderOf('o1', t(9.99), [{ id: 'l1', quantity: 2 }])
  await open(10)
  await withShop(database.db, key, async (tx) => {
    await saveOrder(tx, key, created as never, {})
    await postEvent(tx, key, {
      variantId: 'v1',
      quantity: -2,
      type: 'sale',
      source: 'recovered:o1:v1',
      liveAt: t(9.99),
      orderId: 'o1',
    })
  })
  await send(
    stock('order', t(10), 8, -2), // its event
    stock('order', t(10.01), 6, -2),
    event('order.created', t(10.02), created),
  )
  const sales = (await all()).filter((m) => m.type === 'sale')
  assert.deepEqual(
    sales.map((m) => [m.source.split(':')[0], m.orderId]),
    [
      ['recovered', 'o1'],
      ['event', null],
    ],
  )
})

test('our own adjustment is dated, not posted again', async () => {
  await open(10)
  await receipt(5, null, `outbox:${A1}`)
  await send(stock('edit', t(10), 15, 5, { adjustmentId: A1 }), stock('edit', t(11), 16, 1, { adjustmentId: A2 }))
  assert.deepEqual(await rows(), [
    ['opening', 10],
    ['purchase', 5],
  ])
  assert.deepEqual((await all()).at(-1)!.liveAt, t(10))
  assert.equal((await row())!.liveQuantity, 16)
})

test('an adjustment that starts tracking', async () => {
  await open(null)
  await receipt(5, null, `outbox:${A1}`)
  await send(stock('edit', t(10), 5, 5, { adjustmentId: A1 }), stock('edit', t(20), 9, 4))
  assert.deepEqual(await rows(), [
    ['purchase', 5],
    ['store_edit', 4],
  ])
  assert.equal((await row())!.tracked, true)
})

test('an adjustment heard of before the event that started tracking', async () => {
  await open(null)
  await receipt(3, null, `outbox:${A1}`)
  await send(stock('edit', t(20), 8, 3, { adjustmentId: A1 }), listing(t(10), { v1: 5 }))
  assert.equal(await bal(), 8)
})

test('a refund is counted once; two partial refunds add up', async () => {
  const refunded = (at: Date, id: string, amountCents: number, financialStatus: string) =>
    event('order.refunded', at, {
      ...orderOf('o1', t(0), [{ id: 'l1', quantity: 1 }], { financialStatus }),
      refund: { id, amountCents, fullyRefunded: false, createdAt: at.toISOString() },
    })
  const first = refunded(t(10), 'r1', 300, 'partially_refunded')
  // Another webhook of the same refund, and the second refund before the first
  await send(refunded(t(20), 'r2', 700, 'refunded'), first, first, { ...first, id: 'again' })
  const { refundedMinor, refundIds, financialStatus } = await theOrder('o1')
  assert.deepEqual([refundedMinor, refundIds.sort(), financialStatus], [1000, ['r1', 'r2'], 'refunded'])
})

test('an older order event does not undo a newer one', async () => {
  const lines = [{ id: 'l1', quantity: 1 }]
  const state = (financialStatus: string, more = {}) => orderOf('o1', t(0), lines, { financialStatus, ...more })
  const events = [
    event('order.created', t(1), state('pending')),
    event('order.paid', t(2), state('paid')),
    event('order.cancelled', t(3), state('refunded', { cancelledAt: t(2.9).toISOString() })),
  ]
  for (const arrival of permutations(events)) {
    await database.reset()
    await send(...arrival)
    const saved = await theOrder('o1')
    assert.deepEqual(
      [saved.financialStatus, saved.cancelledAt, saved.createdEventAt, saved.cancelEventAt, saved.stateAt],
      ['refunded', t(2.9), t(1), t(3), t(3)],
    )
  }
})

test('an order keeps what its lines were when the variant is deleted', async () => {
  await send(
    event('order.created', t(1), orderOf('o1', t(0), [{ id: 'l1', quantity: 1 }], { orderNumber: 1042 })),
    event('order.paid', t(2), orderOf('o1', t(0), [{ id: 'l1', quantity: 1, variantId: null }], { orderNumber: 1042 })),
  )
  const lines = await database.db.select().from(orderLines)
  assert.deepEqual(
    lines.map((l) => l.variantId),
    ['v1'],
  )
  assert.equal((await theOrder('o1')).number, '1042')
})

test('another shop’s orders, movements and variants are never touched', async () => {
  const theirs = async () => [
    await database.db.select().from(movements).where(eq(movements.shopId, 'other')).orderBy(movements.seq),
    await database.db.select().from(variants).where(eq(variants.shopId, 'other')),
    await database.db.select().from(orders).where(eq(orders.shopId, 'other')),
  ]
  const events = [
    listing(t(0), { v1: 10 }, 'product.created'),
    stock('order', t(10), 8, -2),
    stock('edit', t(20), 10, 2),
    event('order.created', t(300), orderOf('theirs', t(299), [{ id: 'l9', quantity: 4 }])),
  ]
  for (const e of events) await withShop(database.db, other, (tx) => applyEvent(tx, other, e))
  const before = await theirs()
  // An order of theirs does not explain our sale, nor the other way round
  await open(10)
  await send(
    event('order.created', t(10.02), orderOf('ours', t(9.9), [{ id: 'l1', quantity: 2 }])),
    stock('order', t(299.9), 6, -4),
    stock('order', t(10), 8, -2),
    event('product.deleted', t(400), { id: 'p1', slug: 'p', title: 'Shirt' }),
  )
  assert.deepEqual(await theirs(), before)
  const sales = (await all()).filter((m) => m.type === 'sale')
  assert.deepEqual(
    sales.map((m) => m.orderId),
    ['ours', null],
  )
  await withShop(database.db, other, (tx) => linkOrders(tx, other, ['v1']))
  assert.deepEqual(await theirs(), before)
})

const customer = {
  email: 'ayesha@example.com',
  phone: '+923001234567',
  note: 'Leave at the gate',
  customer: { firstName: 'Ayesha', lastName: 'Khan', email: 'ayesha@example.com' },
  shippingAddress: { name: 'Ayesha Khan', address1: '12 Mall Road', city: 'Lahore' },
  billingAddress: { name: 'Ayesha Khan', address1: '12 Mall Road' },
  customFields: { gift: 'For Bilal' },
  transactions: [{ id: 'tx', reference: 'IBAN-PK36' }],
}

test('stripEvent keeps no email, name, phone, address or note', () => {
  const data = {
    ...orderOf('o1', t(0), []),
    ...customer,
    items: [{ id: 'l1', quantity: 1, engraving: 'Ayesha' }],
    taxLines: [{ title: 'GST', ratePercent: 17, amountCents: 170, payer: 'Ayesha' }],
    refund: { id: 'r1', amountCents: 5, reason: 'Ayesha changed her mind' },
  }
  const topics = [
    'order.created',
    'order.paid',
    'order.cancelled',
    'order.refunded',
    'customer.created',
    'order.updated',
  ]
  for (const type of [...topics, 'inventory.updated', 'product.created', 'product.updated', 'product.deleted']) {
    const kept = JSON.stringify(stripEvent(type, data))
    for (const secret of ['yesha', 'Khan', '+92', 'gate', 'Mall', 'Lahore', 'Bilal', 'IBAN'])
      assert.ok(!kept.includes(secret), `${type} keeps ${secret}: ${kept}`)
  }
})

test('a stripped event does the same as the whole one', async () => {
  const lines = [{ id: 'l1', quantity: 2 }]
  const more = { ...customer, taxLines: [{ title: 'GST', ratePercent: 17, amountCents: 170 }], totalCents: 1170 }
  const cancelled = orderOf('o1', t(9.9), lines, { ...more, cancelledAt: t(50.01).toISOString() })
  const events = [
    listing(t(0), { v1: 10, v2: 4 }, 'product.created'),
    stock('order', t(10), 8, -2),
    event('order.created', t(10.02), orderOf('o1', t(9.9), lines, more)),
    event('order.paid', t(11), orderOf('o1', t(9.9), lines, more)),
    stock('edit', t(20), 10, 2),
    stock('edit', t(21), 13, 3, { adjustmentId: A1 }),
    listing(t(30), { v1: 13 }),
    stock('restock', t(50), 15, 2),
    event('order.cancelled', t(50.02), cancelled),
    event('order.refunded', t(55), { ...cancelled, refund: { id: 'r1', amountCents: 500 } }),
    event('product.deleted', t(70), { id: 'p1', slug: 'p', title: 'Shirt' }),
  ]
  const result = async (list: StoreEvent[]) => {
    await database.reset()
    await receipt(3, null, `outbox:${A1}`)
    await send(...list)
    return [
      (await all()).map(({ id: _i, locationId: _l, recordedAt: _r, correctsId: _c, ...m }) => m),
      await database.db.select().from(variants).orderBy(variants.variantId),
      await database.db.select().from(orders),
      await database.db.select().from(orderLines),
    ]
  }
  const whole = await result(events)
  // Through JSON, as the inbox keeps it
  const stripped = events.map((e) => ({
    ...e,
    data: JSON.parse(JSON.stringify(stripEvent(e.type, e.data))) as unknown,
  }))
  assert.deepEqual(await result(stripped), whole)
})
