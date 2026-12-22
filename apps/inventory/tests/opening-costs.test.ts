import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, afterEach, before, beforeEach, test } from 'node:test'
import type { ShopnexApp } from '@shopnex/app'
import { and, asc, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { adjust } from '../src/adjustments'
import { buildApp } from '../src/app'
import { setLayerCost } from '../src/costing'
import { parseCsv } from '../src/csv'
import { type ShopKey, type Tx, withShop } from '../src/db'
import { type NewMovement, post, postEvent, postReading } from '../src/ledger'
import { carryOver, setUnitCosts, writeOff } from '../src/opening-costs'
import { pushDue } from '../src/outbox'
import {
  costChanges,
  costLayers,
  layerAllocations,
  movements,
  outbox,
  receiptLines,
  shops,
  users,
  variants,
} from '../src/schema'
import { text } from '../src/text'
import { costingFailures, testDatabase } from './db'
import { fakeShop, product } from './fake-shop'

let database: Awaited<ReturnType<typeof testDatabase>>
const failures = costingFailures()
before(async () => void (database = await testDatabase()))
beforeEach(() => database.reset())
afterEach(() => assert.deepEqual(failures(), []))
after(() => database.close())

const userId = 'u1'
const t = (seconds: number) => new Date(Date.UTC(2026, 0, 1) + seconds * 1000)

/** A shop with these variants, by id, each with a SKU */
async function ready(skus: Record<string, string | null>, currency = 'PKR') {
  const { db } = database
  const ids = Object.keys(skus)
  const fake = fakeShop({
    currency,
    products: [product({ id: 'p', title: 'Shirt', variants: ids.map((id) => ({ id })) })],
  })
  const key: ShopKey = { instance: fake.shop.instance, shopId: fake.shop.shopId }
  const inShop = <T>(fn: (tx: Tx) => Promise<T>) => withShop(db, key, fn)
  await inShop((tx) => tx.update(shops).set({ currency, syncState: 'ready' }))
  await db.insert(users).values({ ...key, userId, name: 'Ayesha' })
  await db.insert(variants).values(
    ids.map((variantId) => ({
      ...key,
      variantId,
      productId: 'p',
      productTitle: 'Shirt',
      variantTitle: variantId,
      sku: skus[variantId],
      tracked: true,
      liveQuantity: 10,
    })),
  )
  let next = 0
  const add = (variantId: string, quantity: number, m: Partial<NewMovement> = {}) =>
    inShop((tx) =>
      post(tx, key, {
        variantId,
        quantity,
        type: quantity > 0 ? 'opening' : 'sale',
        source: `test:${++next}`,
        liveAt: t(next),
        ...m,
      }),
    )
  const layersOf = (variantId: string) =>
    db
      .select()
      .from(costLayers)
      .where(eq(costLayers.variantId, variantId))
      .orderBy(asc(costLayers.receivedAt), asc(costLayers.seq), asc(costLayers.part))
  const authenticate = async () => ({ ...fake.shop, userId })
  const appUrl = 'https://inventory.example.com'
  const app = buildApp({ shopnex: { routes: new Hono(), authenticate } as unknown as ShopnexApp, db, appUrl })
  return {
    ...fake,
    key,
    inShop,
    add,
    layersOf,
    /** Of each layer, oldest first: units, units left, cost, cost of those left, currency */
    layers: async (variantId: string) =>
      (await layersOf(variantId)).map((l) => [l.quantity, l.remaining, l.totalMinor, l.remainingMinor, l.currency]),
    /** What a movement took: units and cost */
    taken: async (movement: { id: string } | null) =>
      (
        await db
          .select()
          .from(layerAllocations)
          .where(eq(layerAllocations.movementId, movement!.id))
          .orderBy(asc(layerAllocations.seq))
      ).map((a) => [a.quantity, a.costMinor]),
    useCurrency: (to: string) => inShop((tx) => tx.update(shops).set({ currency: to })),
    import: (...rows: [string, string][]) =>
      inShop((tx) =>
        setUnitCosts(
          tx,
          key,
          rows.map(([sku, cost]) => ({ sku, cost })),
          userId,
        ),
      ),
    /** The variant is deleted in the store with all its units. Gives the id of the movement */
    remove: async (variantId: string) => {
      const [shirt] = fake.products
      shirt!.variants = shirt!.variants.filter((v: { id: string }) => v.id !== variantId)
      const reading = { variantId, liveQuantity: 0, readAt: t(1000), source: `removed:${variantId}` }
      const removed = await inShop((tx) =>
        postReading(tx, key, { ...reading, type: 'variant_removed', review: 'variant_removed' }),
      )
      await db
        .update(variants)
        .set({ removedAt: t(1000), tracked: false })
        .where(eq(variants.variantId, variantId))
      return removed!.id
    },
    resolution: async (id: string) => {
      const [row] = await db.select().from(movements).where(eq(movements.id, id))
      return [row!.resolution, row!.resolvedBy]
    },
    page: async (path: string) => (await app.request(path)).text(),
    async post(path: string, body: object = {}) {
      const response = await app.request(path, { method: 'POST', body: JSON.stringify(body) })
      const answer = (await response.json()) as { error?: string; message?: string; open?: string; problems?: string[] }
      return { status: response.status, ...answer }
    },
  }
}

test('the import saves the good rows and gives the row numbers of the others', async () => {
  const s = await ready({ a: 'A', b: 'B', c: 'C', d: 'SAME', e: 'SAME', f: '=F', g: 'TWICE' })
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) await s.add(id, 10)
  const sale = await s.add('a', -4)
  const result = await s.import(
    ['A', '1,250'],
    ['NOPE', '5'],
    ['B', ''],
    ['', ''],
    ['C', 'abc'],
    ['SAME', '5'],
    ["'=F", '7'],
    ['TWICE', '5'],
    ['TWICE', '5'],
    ['', '5'],
  )
  assert.equal(result.updated, 2)
  assert.deepEqual(result.problems, [
    { row: 3, message: text.costs.unknownSku('NOPE') },
    { row: 4, message: text.costs.noCost },
    { row: 6, message: text.input.price },
    { row: 7, message: text.costs.sharedSku('SAME') },
    { row: 9, message: text.costs.skuTwice('TWICE') },
    { row: 10, message: text.costs.skuTwice('TWICE') },
    { row: 11, message: text.costs.noSku },
  ])
  assert.deepEqual(await s.layers('a'), [[10, 6, 12_500, 7500, 'PKR']])
  assert.deepEqual(await s.taken(sale), [[4, 5000]])
  assert.deepEqual(await s.layers('f'), [[10, 10, 70, 70, 'PKR']])
  for (const id of ['b', 'c', 'd', 'e', 'g']) assert.deepEqual(await s.layers(id), [[10, 10, null, null, 'PKR']])
})

test('importing twice changes nothing the second time', async () => {
  const s = await ready({ a: 'A' })
  await s.add('a', 10)
  assert.equal((await s.import(['A', '5'])).updated, 1)
  assert.deepEqual(await s.import(['A', '9']), { updated: 0, totalMinor: 0, problems: [] })
  assert.deepEqual(await s.layers('a'), [[10, 10, 50, 50, 'PKR']])
  assert.equal(await database.db.$count(costChanges), 1)
})

test('after a change of currency only the units left get a new cost', async () => {
  const s = await ready({ a: 'A', b: 'B' })
  const bought = await s.add('a', 10, { type: 'purchase', inCostMinor: 5000 })
  const sale = await s.add('a', -8)
  await s.add('b', 5, { type: 'purchase', inCostMinor: 500 })
  await s.add('b', -1)
  await s.useCurrency('USD')
  const [layer] = await s.layersOf('a')
  await s.inShop((tx) => setLayerCost(tx, s.key, layer!.id, 2000, { userId, reason: 'dollars' }))
  assert.deepEqual(await s.taken(sale), [[8, 4000]])
  assert.deepEqual(await s.layers('a'), [
    [8, 0, 4000, 0, 'PKR'],
    [2, 2, 4000, 4000, 'USD'],
  ])
  const [change] = await database.db.select().from(costChanges)
  assert.deepEqual(
    [change!.quantity, change!.oldMinor, change!.oldCurrency, change!.newMinor, change!.currency],
    [2, 1000, 'PKR', 4000, 'USD'],
  )
  // Nothing of it is left to cost in dollars
  await assert.rejects(
    s.inShop((tx) => setLayerCost(tx, s.key, layer!.id, 1, { userId, reason: 'x' })),
    { message: text.costs.noUnits },
  )
  // The import does the same
  assert.equal((await s.import(['A', '1'], ['B', '3'])).updated, 1)
  assert.deepEqual(await s.layers('b'), [
    [1, 0, 100, 0, 'PKR'],
    [4, 4, 1200, 1200, 'USD'],
  ])

  // The purchase is taken back: what was sold from both its layers takes other units
  const second = await s.add('a', -1)
  await s.add('a', 20, { type: 'purchase', inCostMinor: 20_000 })
  const reversal = await s.add('a', -10, { type: 'purchase_reversed', correctsId: bought!.id })
  assert.deepEqual(await s.taken(reversal), [
    [2, 4000],
    [8, 4000],
  ])
  assert.deepEqual([await s.taken(sale), await s.taken(second)], [[[8, 8000]], [[1, 1000]]])
  assert.deepEqual((await s.layers('a')).at(-1), [20, 11, 20_000, 11_000, 'USD'])
})

test('carrying 5 of cost 100 to a variant with 8 unknown units gives 5 at 100 and leaves 3 unknown', async () => {
  const s = await ready({ old: 'A', new: 'A' })
  await s.add('old', 5, { type: 'purchase', inCostMinor: 500 })
  await s.add('new', 8, { source: 'opening', isReading: true, liveAt: t(50) })
  const sale = await s.add('new', -6)
  const id = await s.remove('old')
  assert.deepEqual(await s.inShop((tx) => carryOver(tx, s.key, id, 'new', userId)), { units: 5 })
  assert.deepEqual(await s.layers('new'), [
    [5, 0, 500, 0, 'PKR'],
    [3, 2, null, null, 'PKR'],
  ])
  assert.deepEqual(await s.taken(sale), [
    [5, 500],
    [1, null],
  ])
  assert.deepEqual(await s.resolution(id), ['carried', userId])
  await assert.rejects(
    s.inShop((tx) => carryOver(tx, s.key, id, 'new', userId)),
    { message: text.review.settled },
  )

  // Late news of the opening, now of two layers: it had fewer units, and then more again
  const late = (quantity: number, at: number) => ({ variantId: 'new', quantity, source: `late:${at}`, liveAt: t(at) })
  await s.inShop((tx) => postEvent(tx, s.key, { ...late(2, 41), type: 'found', inCostMinor: 20 }))
  await s.inShop((tx) => postEvent(tx, s.key, { ...late(-2, 42), type: 'sale' }))
  const left = (await s.layersOf('new')).reduce((sum, l) => sum + l.remaining, 0)
  assert.equal(left, 2)
  assert.equal((await s.layers('new')).filter((l) => l[2] === 500).length, 1)
})

test('units that are carried nowhere stay under review, and writing them off closes it', async () => {
  const s = await ready({ old: 'A', new: 'B', other: 'C' })
  await s.add('old', 10, { type: 'purchase', inCostMinor: 1000 })
  await s.add('new', 4)
  const id = await s.remove('old')
  const carry = (to: string) => s.post(`/api/movements/${id}/carry/${to}`)
  assert.equal((await carry('new')).message, text.review.carried(4))
  assert.deepEqual(await s.layers('new'), [[4, 4, 400, 400, 'PKR']])
  assert.deepEqual(await s.resolution(id), [null, null])
  // Nothing without a cost there, itself, and one that does not exist
  assert.equal((await carry('other')).error, text.review.noTarget)
  assert.equal((await carry('old')).status, 404)
  assert.equal((await carry('nope')).status, 404)
  const overview = await s.page(`/?carry=${id}&q=shirt`)
  assert.ok(overview.includes(text.overview.removedUnits(6)))
  assert.match(overview, /PKR\s600/)
  assert.ok(overview.includes(`/api/movements/${id}/carry/new`))
  assert.ok(!overview.includes(`/api/movements/${id}/carry/old`))

  assert.equal((await s.post(`/api/movements/${id}/write-off`)).status, 200)
  assert.deepEqual(await s.resolution(id), ['written_off', userId])
  assert.equal(await s.inShop((tx) => writeOff(tx, s.key, id, userId)), true)
  assert.equal(await s.inShop((tx) => writeOff(tx, { ...s.key, shopId: 'x' }, id, userId)), false)
  assert.equal((await carry('new')).status, 400)
  assert.ok((await s.page('/')).includes(text.overview.empty))
})

test('a removed variant whose cost is unknown has nothing to carry until it is entered', async () => {
  const s = await ready({ old: 'A', new: 'B' })
  await s.add('old', 3)
  await s.add('new', 3)
  const id = await s.remove('old')
  const carry = () => s.post(`/api/movements/${id}/carry/new`)
  assert.equal((await carry()).error, text.review.enterFirst)
  const [layer] = await s.layersOf('old')
  assert.ok((await s.page('/stock/old')).includes(`/api/layers/${layer!.id}/cost`))
  assert.equal((await s.post(`/api/layers/${layer!.id}/cost`, { unitCost: '7', currency: 'PKR' })).status, 200)
  assert.equal((await carry()).status, 200)
  assert.deepEqual(await s.layers('new'), [[3, 3, 21, 21, 'PKR']])
})

test('a cost corrected on the variant page is listed with old, new and name', async () => {
  const s = await ready({ a: 'A' }, 'USD')
  await s.add('a', 10, { type: 'purchase', inCostMinor: 5001 })
  const [layer] = await s.layersOf('a')
  const correct = (body: object) => s.post(`/api/layers/${layer!.id}/cost`, { currency: 'USD', ...body })
  assert.equal((await correct({ unitCost: '1,2', reason: 'x' })).error, text.input.price)
  assert.equal((await correct({ unitCost: '', reason: 'x' })).error, text.input.price)
  assert.equal((await correct({ unitCost: '6', reason: '' })).error, text.costs.needReason)
  assert.equal((await correct({ unitCost: '6', reason: 'x', currency: 'PKR' })).error, text.costs.otherCurrency)
  // As it was shown: its exact cost stays
  await correct({ unitCost: '5.00', reason: 'x' })
  assert.equal(await database.db.$count(costChanges), 0)
  assert.match((await correct({ unitCost: '1,250.5', reason: 'Late freight' })).message!, /\$1,250\.50/)
  const html = await s.page('/stock/a')
  assert.match(html, /\$5\.00<\/td><td class="inv-num">\$1,250\.50<\/td><td>Ayesha<\/td><td>Late freight/)
  assert.equal((await s.post(`/api/layers/${randomUUID()}/cost`, { unitCost: '1', currency: 'USD' })).status, 404)
  assert.equal((await s.post('/api/layers/nope/cost')).status, 404)
})

test('the costs page: by hand, by file, and a template of what is left', async () => {
  const s = await ready({ a: 'A', b: 'B', c: null, d: 'D', e: 'E' })
  for (const id of ['a', 'b', 'c', 'e']) await s.add(id, 10)
  // The store refused these units, and the shop has another currency since
  const refused = await s.add('d', 10, { type: 'purchase', liveAt: null, inCostMinor: 100, currency: 'EUR' })
  const id = randomUUID()
  const of = { ...s.key, id, variantId: 'd' }
  await database.db.insert(outbox).values({ ...of, delta: 10, kind: 'receipt', status: 'refused' })
  await database.db.insert(receiptLines).values({
    ...of,
    receiptId: randomUUID(),
    purchaseOrderLineId: randomUUID(),
    quantity: 10,
    goodsMinor: 100,
    extraMinor: 0,
    movementId: refused!.id,
  })
  const page = await s.page('/costs')
  for (const v of ['a', 'b', 'c', 'e']) assert.ok(page.includes(`name="cost.${v}"`), v)
  assert.ok(!page.includes('name="cost.d"'))
  assert.equal((await s.import(['D', '5'])).updated, 0)

  assert.equal((await s.post('/api/costs', { currency: 'PKR' })).error, text.costs.nothing)
  const bad = await s.post('/api/costs', { currency: 'PKR', 'cost.a': '5', 'cost.c': 'abc' })
  assert.deepEqual([bad.status, bad.error], [400, `Shirt / c: ${text.input.price}`])
  assert.equal(
    (await s.post('/api/costs', { currency: 'PKR', 'cost.a': '5' })).message,
    'Saved the cost of 1 item, PKR\u00a050 in all. Shirt / a: PKR\u00a05',
  )
  assert.deepEqual(await s.layers('a'), [[10, 10, 50, 50, 'PKR']])

  const template = parseCsv(await s.page('/costs/template.csv'))
  assert.deepEqual(template, [
    ['SKU', 'Product', 'Units', 'Unit cost (PKR)'],
    ['B', 'Shirt / b', '10', ''],
    ['E', 'Shirt / e', '10', ''],
  ])
  const send = (csv: string) => s.post('/api/costs/import', { csv })
  // Without quotes the comma of 1,250 starts a new column: it must not be read as 1
  const answer = await send('SKU,Product,Units,Unit cost (PKR)\nB,Shirt,10,1,250\nE,Shirt,10,"1,250"')
  assert.deepEqual(answer.problems, [text.costs.problem(2, text.costs.tooManyColumns)])
  assert.deepEqual([(await s.layers('b'))[0]![2], (await s.layers('e'))[0]![2]], [null, 12_500])
  assert.equal((await send('SKU,Unit cost (USD)\nB,5')).error, text.costs.otherCurrency)
  assert.equal((await send('Code,Price\nB,5')).error, text.costs.header)
  assert.equal((await send('x'.repeat(1024 * 1024))).status, 413)
  assert.equal((await send('SKU;Cost\nB;5')).open, '/costs')
})

test('stock added by an adjustment takes the latest cost, or the one that staff typed', async () => {
  const V = '00000000-0000-4000-8000-000000000001'
  const s = await ready({ [V]: 'A' }, 'USD')
  await s.add(V, 10, { type: 'purchase', inCostMinor: 5000 })
  const change = (unitCost?: string) => ({
    requestId: randomUUID(),
    variantId: V,
    quantity: '2',
    reason: 'found',
    ...(unitCost !== undefined && { unitCost, currency: 'USD' }),
  })
  assert.match(await s.page(`/stock/${V}`), /name="unitCost"[^>]* value="5\.00"/)
  // Its answer is lost: the cost waits with the change
  s.hooks.failNext('after')
  assert.equal((await s.post('/api/adjust', change('6'))).status, 200)
  await s.useCurrency('EUR')
  await pushDue(database.db, async () => s.shop, new Date(Date.now() + 60_000))
  await s.useCurrency('USD')
  assert.deepEqual((await s.layers(V)).at(-1), [2, 2, 1200, 1200, 'USD'])
  assert.match((await s.post('/api/adjust', change('1,000'))).message!, /\$1,000\.00/)
  // Cleared: nobody knows
  assert.equal((await s.post('/api/adjust', change(''))).status, 200)
  assert.deepEqual((await s.layers(V)).at(-1), [2, 2, null, null, 'USD'])
  assert.equal((await s.post('/api/adjust', change('abc'))).error, text.input.price)
  const found = { requestId: randomUUID(), variantId: V, quantity: 1, reason: 'found', userId } as const
  await adjust(database.db, s.shop, found)
  assert.deepEqual((await s.layers(V)).at(-1), [1, 1, 100_000, 100_000, 'USD'])
  // The same form with another cost
  await assert.rejects(adjust(database.db, s.shop, { ...found, unitCost: { minor: 5, currency: 'USD' } }), {
    message: text.adjust.alreadySent,
  })
  const taken = and(eq(movements.type, 'found'), eq(movements.variantId, V))
  assert.equal(await database.db.$count(movements, taken), 4)
})

test('a sold-out cost can be corrected, and what is left to carry has the corrected cost', async () => {
  const s = await ready({ old: 'A', new: 'B' })
  await s.add('old', 10, { type: 'purchase', inCostMinor: 1000 })
  await s.add('new', 5)
  const id = await s.remove('old')
  const carry = () => s.post(`/api/movements/${id}/carry/new`)
  assert.equal((await carry()).message, text.review.carried(5))
  // Nothing of it is in stock, but its page still has it
  const [layer] = await s.layersOf('old')
  assert.ok((await s.page('/stock/old')).includes(`/api/layers/${layer!.id}/cost`))
  const freight = { unitCost: '40', currency: 'PKR', reason: 'typo' }
  assert.equal((await s.post(`/api/layers/${layer!.id}/cost`, freight)).status, 200)
  await s.add('new', 5)
  assert.equal((await carry()).message, text.review.carried(5))
  assert.deepEqual(await s.layers('new'), [
    [5, 5, 500, 500, 'PKR'],
    [5, 5, 200, 200, 'PKR'],
  ])
  assert.deepEqual(await s.resolution(id), ['carried', userId])

  // More than a page of sold-out layers: the newest is on the first page
  for (let i = 0; i < 51; i++) await s.add('new', 1, { type: 'purchase', inCostMinor: 1000 + i })
  // The history shows unit costs too
  const layersOn = async (path: string) => (await s.page(path)).split(`<h2>${text.variant.costs}</h2>`)[1]!
  const [first, second] = [await layersOn('/stock/new'), await layersOn('/stock/new?costs=2')]
  assert.ok(/PKR\s1,050/.test(first) && !/PKR\s1,000/.test(first))
  assert.ok(/PKR\s1,000/.test(second) && !/PKR\s1,050/.test(second))
})

test('units whose cost can still be entered keep the others from being carried', async () => {
  const s = await ready({ old: 'A', new: 'B' })
  await s.add('old', 3, { type: 'purchase', inCostMinor: 300 })
  await s.add('old', 7)
  await s.add('new', 10)
  const id = await s.remove('old')
  const carry = () => s.post(`/api/movements/${id}/carry/new`)
  assert.equal((await carry()).error, text.review.enterFirst)
  const unknown = (await s.layersOf('old'))[1]!
  await s.post(`/api/layers/${unknown.id}/cost`, { unitCost: '10', currency: 'PKR' })
  assert.equal((await carry()).status, 200)
  assert.deepEqual(await s.layers('new'), [[10, 10, 370, 370, 'PKR']])
})

test('layers that are split twice keep an order of their own', async () => {
  const s = await ready({ old: 'A', new: 'B' })
  await s.add('new', 10, { type: 'purchase', inCostMinor: 1000 })
  await s.add('new', -2)
  await s.useCurrency('USD')
  await s.add('old', 5, { type: 'purchase', inCostMinor: 500 })
  const id = await s.remove('old')
  assert.deepEqual(await s.inShop((tx) => carryOver(tx, s.key, id, 'new', userId)), { units: 5 })
  assert.deepEqual(
    (await s.layersOf('new')).map((l) => [l.part, l.quantity, l.currency]),
    [
      [0, 2, 'PKR'],
      [1, 5, 'USD'],
      [2, 3, 'PKR'],
    ],
  )
})

test('a price that can mean two amounts is not guessed, and what was understood is shown', async () => {
  const s = await ready({ a: 'A', b: 'B', c: 'C' }, 'OMR')
  for (const id of ['a', 'b', 'c']) await s.add(id, 10)
  const send = (csv: string) => s.post('/api/costs/import', { csv })
  const unclear = await send('SKU;Cost\nA;1,250\nB;1.250\nC;1250.000')
  assert.deepEqual(unclear.problems, [
    text.costs.problem(2, text.costs.unclear('1,250')),
    text.costs.problem(3, text.costs.unclear('1.250')),
  ])
  assert.match(unclear.message!, /1 item, OMR\s12,500\.000 in all/)
  // With commas between the columns, a point can only be a decimal one
  assert.match((await send('SKU,Cost\nA,"1,250"\nB,1.250')).message!, /2 items, OMR\s12,512\.500 in all/)
  await s.add('a', 1)
  assert.match((await s.post('/api/costs', { currency: 'OMR', 'cost.a': '1.5' })).message!, /Shirt \/ a: OMR\s1\.500/)
})
