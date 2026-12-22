import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { and, eq, gt, isNull } from 'drizzle-orm'
import { adjust, resolveOverwrite } from '../src/adjustments'
import { WAIT_MS, costVariant, setLayerCost, splitCost } from '../src/costing'
import { type ShopKey, withShop } from '../src/db'
import { GIVE_UP_MS, SETTLE_MS, checkDrift } from '../src/drift'
import type { StoreEvent } from '../src/events'
import { processInbox, receive } from '../src/inbox'
import { InputError } from '../src/input'
import { balance } from '../src/ledger'
import { carryOver } from '../src/opening-costs'
import { pushDue } from '../src/outbox'
import { PurchasingError, createPurchaseOrder, saveLine, saveSupplier, setStatus } from '../src/purchasing'
import { receive as receiveGoods, retryLine, reverseLine } from '../src/receiving'
import {
  costLayers,
  layerAllocations,
  movements,
  outbox,
  purchaseOrderLines,
  receiptLines,
  shops,
  variants,
} from '../src/schema'
import { costingFailures, testDatabase } from './db'
import { liveStore } from './live-store'

let database: Awaited<ReturnType<typeof testDatabase>>
const failures = costingFailures()
before(async () => void (database = await testDatabase()))
after(() => database.close())

// mulberry32: the same numbers for the same seed
const generator = (seed: number) => (below: number) => {
  seed = (seed + 0x6d2b79f5) | 0
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
  return Math.floor((((x ^ (x >>> 14)) >>> 0) / 2 ** 32) * below)
}

const STEPS = 300
// AGREEMENT_SEEDS=1-200 runs others. In 17 a variant is known only from its sales, in 132 it is tracked on neither side
const range = process.env.AGREEMENT_SEEDS?.split('-').map(Number)
// Those two run without changes from the app, which would make them take another course
const seeds = range ? Array.from({ length: range[1]! - range[0]! + 1 }, (_, i) => range[0]! + i) : [1, 17, 132]
const withoutApp = range ? [] : [17, 132]

/**
 * 300 random steps of a store whose webhooks come late, in any order, twice or not at all, while staff change its stock
 * from the app, whose requests and their answers get lost
 */
async function run(seed: number): Promise<string[]> {
  await database.reset()
  const random = generator(seed)
  const pick = <T>(items: T[]): T => items[random(items.length)]!
  const store = liveStore()
  const { clock, products, orders, sent } = store
  const key: ShopKey = { instance: store.shop.instance, shopId: store.shop.shopId }
  await withShop(database.db, key, (tx) =>
    tx.update(shops).set({ syncState: 'ready', currency: 'USD' }).where(eq(shops.shopId, key.shopId)),
  )
  const everyone = new Set<string>()
  const log: string[] = []
  const name = () => {
    const id = `00000000-0000-4000-8000-${String(everyone.size + 1).padStart(12, '0')}`
    everyone.add(id)
    return id
  }
  const amount = () => (random(5) === 0 ? null : random(30))
  let productCount = 0
  const create = () => {
    const stock = Object.fromEntries(Array.from({ length: 1 + random(3) }, () => [name(), amount()]))
    store.create(`p${++productCount}`, stock)
    return `create p${productCount} ${JSON.stringify(stock)}`
  }
  const all = () => products.flatMap((p) => p.variants.map((v: { id: string }) => v.id)) as string[]

  const act = (): string => {
    const kind = random(20)
    if (products.length < 2 || kind === 0) return create()
    const id = pick(all())
    const stock = store.stockOf(id)
    if (kind === 1 && products.length > 3) {
      const gone = pick(products).id
      store.remove(gone)
      return `remove ${gone}`
    }
    if (kind === 2) {
      const [to, quantity] = [name(), amount()]
      store.replace(id, to, quantity)
      return `replace ${id} by ${to} ${quantity}`
    }
    if (kind === 3) {
      // Saving options: no stock event
      const quantity = amount()
      store.setStock(id, quantity, 'product.updated')
      return `options ${id} → ${quantity}`
    }
    if (kind === 4) {
      const quantity = stock === null ? random(30) : null
      store.edit(id, quantity)
      return `${quantity === null ? 'stop' : 'start'} ${id} ${quantity}`
    }
    if (kind <= 7) {
      const quantity = random(30)
      store.edit(id, quantity)
      return `edit ${id} → ${quantity}`
    }
    const open = orders.filter((o) => !o.cancelledAt)
    if (kind <= 9 && open.length > 0) {
      const o = pick(open)
      const restock = random(4) > 0
      store.cancel(o, restock)
      return `cancel ${o.orderNumber}${restock ? '' : ' without restock'}`
    }
    // Up to two variants, each on up to two lines
    const lines: [string, number][] = []
    for (const variantId of new Set([id, pick(all())])) {
      const left = store.stockOf(variantId) ?? 9
      for (let i = random(2), rest = left; i >= 0 && rest > 0; i--) {
        const quantity = 1 + random(Math.min(3, rest))
        rest -= quantity
        lines.push([variantId, quantity])
      }
    }
    if (lines.length === 0) return 'nothing to sell'
    const o = store.sell(...lines)
    return `sell ${o.orderNumber} ${JSON.stringify(lines)}`
  }

  const queue: StoreEvent[] = []
  const deliver = async (count: number) => {
    for (; count > 0 && queue.length > 0; count--) {
      const [event] = queue.splice(random(queue.length), 1)
      log.push(`  deliver ${event!.id} ${event!.type}`)
      await receive(database.db, key, event!)
    }
    await processInbox(database.db, 1000)
  }
  const check = async () => {
    log.push(`  check ${clock.at.toISOString()}`)
    await checkDrift(database.db, store.shop, clock.at)
  }

  // Its own numbers, so that it does not change what the store does
  const chance = generator(-seed)
  // An hour later each time, so that every retry is due
  let later = Date.now()
  const send = () => pushDue(database.db, async () => store.shop, new Date((later += 3_600_000)))
  let fails: 'before' | 'after' | undefined
  const { admin } = store.shop
  const request = admin.fetch
  admin.fetch = (path, init) => {
    if (fails && path.endsWith('/adjust-stock')) {
      store.hooks.failNext(fails)
      fails = undefined
    }
    return request(path, init)
  }
  const supplier = await withShop(database.db, key, (tx) => saveSupplier(tx, key, { name: 'Supplier' }))
  const receiveFor = async (variantId: string) => {
    const by = { requestId: randomUUID(), userId: 'u1' }
    const line = await withShop(database.db, key, async (tx) => {
      const { id } = await createPurchaseOrder(tx, key, { ...by, supplierId: supplier.id })
      await saveLine(tx, key, id, { variantId, quantity: 1 + chance(9), unitCostMinor: chance(1000) })
      await setStatus(tx, key, id, 'ordered')
      return (await tx.select().from(purchaseOrderLines).where(eq(purchaseOrderLines.purchaseOrderId, id)))[0]!
    })
    await receiveGoods(database.db, store.shop, {
      ...by,
      requestId: randomUUID(),
      purchaseOrderId: line.purchaseOrderId,
      lines: [{ lineId: line.id, quantity: line.quantity }],
      freightMinor: chance(500),
      dutyMinor: 0,
      otherMinor: 0,
      startTracking: [variantId],
      allowMore: false,
    })
    return line.quantity
  }
  const received = () =>
    database.db
      .select({ id: receiptLines.id, variantId: receiptLines.variantId, quantity: receiptLines.quantity })
      .from(receiptLines)
      .innerJoin(movements, eq(movements.id, receiptLines.movementId))
      .orderBy(movements.seq)
  const useApp = async () => {
    clock.at = new Date(+clock.at + 1)
    const kind = chance(12)
    if (kind > 7) return
    fails = (['before', 'after'] as const)[chance(5)]
    const lost = fails ? `fails ${fails}` : ''
    if (kind === 0) {
      log.push(`  send changes ${await send()} ${lost}`)
    } else if (kind === 1) {
      const reviews = await database.db
        .select()
        .from(movements)
        .where(and(eq(movements.review, 'possible_overwrite'), isNull(movements.resolution)))
        .orderBy(movements.seq)
      const open = reviews[chance(reviews.length || 1)]
      if (!open) return
      const result = await resolveOverwrite(database.db, store.shop, open.id, 'restore', 'u1')
      log.push(`  restore ${open.variantId} ${open.quantity} ${JSON.stringify(result)} ${lost}`)
    } else if (kind === 4 || kind === 5) {
      const lines = await received()
      const line = lines[chance(lines.length || 1)]
      if (!line) return
      const act = kind === 4 ? reverseLine : retryLine
      const result = await act(database.db, store.shop, { receiptLineId: line.id, userId: 'u1' }).catch((e) => {
        if (e instanceof PurchasingError) return e.message
        throw e
      })
      log.push(`  ${act.name} ${line.variantId} ${line.quantity} ${JSON.stringify(result)} ${lost}`)
    } else {
      const known = await database.db
        .select()
        .from(variants)
        .where(isNull(variants.removedAt))
        .orderBy(variants.variantId)
      if (known.length === 0) return
      const { variantId } = known[chance(known.length)]!
      if (kind > 5) {
        log.push(`  receive ${variantId} ${await receiveFor(variantId)} ${lost}`)
        return
      }
      const quantity = (1 + chance(5)) * (chance(2) ? 1 : -1)
      const change = { requestId: randomUUID(), variantId, quantity, reason: 'recount', userId: 'u1' } as const
      const result = await adjust(database.db, store.shop, change)
      log.push(`  adjust ${variantId} ${quantity} ${JSON.stringify(result)} ${lost}`)
    }
  }

  // Staff enter and correct costs now and then. Also with its own numbers
  const costs = generator(seed + 1_000_000)
  const enterCost = async () => {
    if (costs(5) > 0) return
    const layers = await database.db
      .select()
      .from(costLayers)
      .where(gt(costLayers.remaining, 0))
      .orderBy(costLayers.seq, costLayers.part)
    const layer = layers[costs(layers.length || 1)]
    const unit = costs(1000)
    const by = { userId: 'u1', reason: 'test' }
    if (layer) await withShop(database.db, key, (tx) => setLayerCost(tx, key, layer.id, unit, by))
    // Now and then in another currency, which splits layers
    const currency = ['USD', 'PKR'][costs(8)]
    if (currency) await withShop(database.db, key, (tx) => tx.update(shops).set({ currency }))
    // And what a removed variant cost goes to another one
    const removed = await database.db
      .select()
      .from(movements)
      .where(and(eq(movements.review, 'variant_removed'), isNull(movements.resolution)))
      .orderBy(movements.seq)
    const removal = removed[costs(removed.length || 1)]
    const to = [...everyone][costs(everyone.size || 1)]
    if (!removal || !to) return
    await withShop(database.db, key, (tx) => carryOver(tx, key, removal.id, to, 'u1')).catch((error: unknown) => {
      if (!(error instanceof InputError)) throw error
    })
  }

  for (let step = 0; step < STEPS; step++) {
    // Mostly a busy shop, now and then a quiet hour
    clock.at = new Date(+clock.at + 1 + (random(10) === 0 ? random(3 * 3_600_000) : random(20_000)))
    log.push(`${clock.at.toISOString()} ${act()}`)
    if (!withoutApp.includes(seed)) await useApp()
    for (const event of sent.splice(0)) {
      const fate = random(100)
      if (fate < 5) log.push(`  lose ${event.id} ${event.type}`)
      else queue.push(event, ...(fate < 15 ? [event] : []))
    }
    if (random(3) === 0) await deliver(random(8))
    await enterCost()
    if (random(12) === 0) await check()
  }
  fails = undefined
  while ((await database.db.$count(outbox, eq(outbox.status, 'pending'))) > 0) await send()
  // What the store refused is still in the ledger, until staff reverse it
  const refused = await database.db.select().from(outbox).where(eq(outbox.status, 'refused'))
  for (const { id, kind } of refused)
    if (kind === 'receipt') await reverseLine(database.db, store.shop, { receiptLineId: id, userId: 'u1' })
  queue.push(...sent.splice(0))
  await deliver(queue.length)
  for (const wait of [SETTLE_MS, SETTLE_MS, GIVE_UP_MS]) {
    clock.at = new Date(+clock.at + wait)
    await check()
  }

  const wrong: string[] = []
  for (const id of everyone) {
    const ledger = await withShop(database.db, key, (tx) => balance(tx, key, id))
    const live = store.stockOf(id) ?? 0
    if (ledger !== live) wrong.push(`${id}: ledger ${ledger}, store ${live}`)

    // Returns without an order no longer wait
    const later = new Date(Date.now() + WAIT_MS)
    await withShop(database.db, key, (tx) => costVariant(tx, key, id, later))
    const layers = await database.db.select().from(costLayers).where(eq(costLayers.variantId, id))
    const taken = await database.db
      .select({
        layerId: layerAllocations.layerId,
        quantity: layerAllocations.quantity,
        cost: layerAllocations.costMinor,
      })
      .from(layerAllocations)
      .innerJoin(movements, eq(movements.id, layerAllocations.movementId))
      .where(eq(movements.variantId, id))
      .orderBy(layerAllocations.seq)
    const waiting = taken.filter((a) => a.layerId === null).reduce((sum, a) => sum + a.quantity, 0)
    const left = layers.reduce((sum, l) => sum + l.remaining, 0)
    if (left - waiting !== ledger) wrong.push(`${id}: ledger ${ledger}, layers ${left}, waiting ${waiting}`)
    if (left > 0 && waiting > 0) wrong.push(`${id}: ${waiting} wait while ${left} are left`)
    for (const l of layers) {
      const parts = taken.filter((a) => a.layerId === l.id)
      const quantities = [...parts.map((a) => a.quantity), l.remaining]
      if (quantities.some((q) => q < 0) || quantities.reduce((a, b) => a + b) !== l.quantity)
        wrong.push(`${id}: layer ${l.id} of ${l.quantity} has ${quantities.join()}`)
      const expected = l.totalMinor === null ? quantities.map(() => null) : splitCost(l.totalMinor, quantities)
      const actual = [...parts.map((a) => a.cost), l.remainingMinor]
      if (expected.join() !== actual.join())
        wrong.push(`${id}: layer ${l.id} costs ${actual.join()}, not ${expected.join()}`)
    }
  }
  const uncosted = await database.db.$count(movements, eq(movements.costed, false))
  if (uncosted > 0) wrong.push(`${uncosted} movements are not costed`)
  const failed = failures()
  if (failed.length > 0) wrong.push(`costing failed: ${failed.slice(0, 4).join()}`)
  if (wrong.length > 0 && process.env.AGREEMENT_LOG) wrong.push(...log)
  return wrong
}

test('after a check past 26 hours, every balance is what the store has', async () => {
  const failed: string[] = []
  for (const seed of seeds) {
    const wrong = await run(seed)
    if (wrong.length > 0) failed.push(`seed ${seed}: ${wrong.join('\n')}`)
  }
  assert.deepEqual(failed, [], failed.join('\n'))
})
