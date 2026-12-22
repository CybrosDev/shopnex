import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { type ShopKey, withShop } from '../src/db'
import { GIVE_UP_MS, SETTLE_MS, checkDrift } from '../src/drift'
import type { StoreEvent } from '../src/events'
import { processInbox, receive } from '../src/inbox'
import { balance } from '../src/ledger'
import { shops } from '../src/schema'
import { testDatabase } from './db'
import { liveStore } from './live-store'

let database: Awaited<ReturnType<typeof testDatabase>>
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
// AGREEMENT_SEEDS=1-200 runs others. Not every seed passes yet: a sale of a variant that is gone from the store, or not
// tracked in it, stays in the ledger when we never heard that the variant was there or tracked (seeds 17 and 132)
const [first, last] = (process.env.AGREEMENT_SEEDS ?? '1-2').split('-').map(Number) as [number, number]

/** 300 random steps of a store whose webhooks come late, in any order, twice or not at all */
async function run(seed: number): Promise<string[]> {
  await database.reset()
  const random = generator(seed)
  const pick = <T>(items: T[]): T => items[random(items.length)]!
  const store = liveStore()
  const { clock, products, orders, sent } = store
  const key: ShopKey = { instance: store.shop.instance, shopId: store.shop.shopId }
  await withShop(database.db, key, (tx) =>
    tx.update(shops).set({ syncState: 'ready' }).where(eq(shops.shopId, key.shopId)),
  )
  const everyone = new Set<string>()
  const log: string[] = []
  const name = () => {
    const id = `v${everyone.size + 1}`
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

  for (let step = 0; step < STEPS; step++) {
    // Mostly a busy shop, now and then a quiet hour
    clock.at = new Date(+clock.at + 1 + (random(10) === 0 ? random(3 * 3_600_000) : random(20_000)))
    log.push(`${clock.at.toISOString()} ${act()}`)
    for (const event of sent.splice(0)) {
      const fate = random(100)
      if (fate < 5) log.push(`  lose ${event.id} ${event.type}`)
      else queue.push(event, ...(fate < 15 ? [event] : []))
    }
    if (random(3) === 0) await deliver(random(8))
    if (random(12) === 0) await check()
  }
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
  }
  if (wrong.length > 0 && process.env.AGREEMENT_LOG) wrong.push(...log)
  return wrong
}

test('after a check past 26 hours, every balance is what the store has', async () => {
  const failed: string[] = []
  for (let seed = first; seed <= last; seed++) {
    const wrong = await run(seed)
    if (wrong.length > 0) failed.push(`seed ${seed}: ${wrong.join('\n')}`)
  }
  assert.deepEqual(failed, [], failed.join('\n'))
})
