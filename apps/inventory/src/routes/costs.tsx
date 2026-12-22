// What stock cost that came in without a cost, by hand and by CSV, and correcting the cost of units that have one.
import { and, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { currencyOf, setLayerCost } from '../costing'
import { parseCsv, toCsv } from '../csv'
import { withShop } from '../db'
import { InputError } from '../input'
import { countToCost, itemsToCost, setUnitCosts, setVariantCosts, sharedSkus } from '../opening-costs'
import { CostsPage } from '../pages/costs'
import { itemName, price } from '../pages/layout'
import { costLayers } from '../schema'
import { text } from '../text'
import {
  type Deps,
  UUID,
  keyOf,
  notFound,
  pageOf,
  readCost,
  readForm,
  readNote,
  readShop,
  requireName,
  staffNames,
} from './shared'

const MAX_BYTES = 1024 * 1024
/** The most problems that an answer lists */
const SHOWN = 100

/** The rows below the header, for `setUnitCosts` */
function readCosts(csv: string, currency: string | null) {
  const [header = [], ...rows] = parseCsv(csv)
  const names = header.map((name) => name.trim().toLowerCase())
  const ofCost = names.map((name) => /^(?:unit )?cost(?: \((\w+)\))?$/.exec(name))
  const [sku, cost] = [names.indexOf('sku'), ofCost.findIndex(Boolean)]
  if (sku < 0 || cost < 0) throw new InputError(text.costs.header)
  // The template says which currency it was made in
  const made = ofCost[cost]![1]
  if (made && made !== currency?.toLowerCase()) throw new InputError(text.costs.otherCurrency)
  return rows.map((row) => ({
    sku: row[sku] ?? '',
    cost: row[cost] ?? '',
    // Such as 1,250 without quotes, which would be read as 1
    ...(row.slice(header.length).some((cell) => cell.trim()) && { problem: text.costs.tooManyColumns }),
  }))
}

export function costRoutes({ shopnex, db }: Deps) {
  const app = new Hono()

  app.get('/costs', async (c) => {
    const { userId, ...session } = await shopnex.authenticate(c)
    const key = keyOf(session)
    const currency = await currencyOf(db, key)
    const { page, pages, ...part } = pageOf(c, await countToCost(db, key, currency))
    const rows = await itemsToCost(db, key, currency, part)
    const named = (await staffNames(db, key)).has(userId)
    return c.html(
      <CostsPage rows={rows} currency={currency} named={named} page={page} pages={pages} maxBytes={MAX_BYTES} />,
    )
  })

  app.get('/costs/template.csv', async (c) => {
    const key = keyOf(await shopnex.authenticate(c))
    const currency = await currencyOf(db, key)
    const [items, shared] = await Promise.all([itemsToCost(db, key, currency), sharedSkus(db, key)])
    const { sku, product, units, cost } = text.costs.columns
    const rows = items
      .filter((item) => item.sku?.trim() && !shared.has(item.sku.trim()))
      .map((item) => [item.sku, itemName(item), item.units, null])
    return c.body(toCsv([[sku, product, units, cost(currency)], ...rows]), 200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="unit-costs.csv"',
    })
  })

  app.post('/api/costs', async (c) => {
    const { userId, ...session } = await shopnex.authenticate(c)
    const key = keyOf(session)
    await requireName(db, key, userId)
    const form = await readForm(c)
    const currency = await currencyOf(db, key)
    const costs = new Map<string, number>()
    for (const item of await itemsToCost(db, key, currency)) {
      const name = `cost.${item.variantId}`
      if (!form(name)) continue
      costs.set(item.variantId, readCost(form, currency, name, itemName(item))!)
    }
    if (costs.size === 0) throw new InputError(text.costs.nothing)
    const saved = await withShop(db, key, (tx) => setVariantCosts(tx, key, costs, userId))
    return c.json({ message: text.costs.saved(saved) })
  })

  const limit = bodyLimit({ maxSize: MAX_BYTES, onError: (c) => c.json({ error: text.costs.tooLarge }, 413) })
  app.post('/api/costs/import', limit, async (c) => {
    const { userId, ...session } = await shopnex.authenticate(c)
    const key = keyOf(session)
    await requireName(db, key, userId)
    const rows = readCosts((await readForm(c))('csv'), (await readShop(db, key))?.currency ?? null)
    const { updated, problems } = await withShop(db, key, (tx) => setUnitCosts(tx, key, rows, userId))
    const message = text.costs.importResult(updated, problems.length)
    if (problems.length === 0) return c.json({ message, open: '/costs' })
    const lines = problems.slice(0, SHOWN).map((p) => text.costs.problem(p.row, p.message))
    if (problems.length > SHOWN) lines.push(text.costs.moreProblems(problems.length - SHOWN))
    return c.json({ message, problems: lines })
  })

  app.post('/api/layers/:id/cost', async (c) => {
    const { userId, ...session } = await shopnex.authenticate(c)
    const key = keyOf(session)
    const id = c.req.param('id')
    if (!UUID.test(id)) return notFound(c)
    const [layer] = await db
      .select({ totalMinor: costLayers.totalMinor })
      .from(costLayers)
      .where(and(eq(costLayers.instance, key.instance), eq(costLayers.shopId, key.shopId), eq(costLayers.id, id)))
    if (!layer) return notFound(c)
    await requireName(db, key, userId)
    const form = await readForm(c)
    const currency = await currencyOf(db, key)
    const unitMinor = readCost(form, currency)
    // Goods that were free cost 0. Empty is more likely forgotten
    if (unitMinor === null) throw new InputError(text.input.price)
    const reason = readNote(form('reason')) ?? (layer.totalMinor === null ? text.costs.entered : undefined)
    if (!reason) throw new InputError(text.costs.needReason)
    await withShop(db, key, (tx) => setLayerCost(tx, key, id, unitMinor, { userId, reason }))
    return c.json({ message: text.costs.savedAs(price(unitMinor, currency!)) })
  })

  return app
}
