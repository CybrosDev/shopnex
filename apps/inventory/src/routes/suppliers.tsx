// Who the shop buys from.
import { and, asc, desc, eq, isNull } from 'drizzle-orm'
import { Hono } from 'hono'
import { withShop } from '../db'
import { InputError } from '../input'
import { SuppliersPage } from '../pages/suppliers'
import { archiveSupplier, saveSupplier } from '../purchasing'
import { suppliers } from '../schema'
import { text } from '../text'
import { type Deps, UUID, keyOf, notFound, pageOf, readForm, readNote } from './shared'

const MAX_NAME = 120
const MAX_CONTACT = 200

export function supplierRoutes({ shopnex, db }: Deps) {
  const app = new Hono()

  app.get('/suppliers', async (c) => {
    const key = keyOf(await shopnex.authenticate(c))
    const where = and(
      eq(suppliers.instance, key.instance),
      eq(suppliers.shopId, key.shopId),
      isNull(suppliers.archivedAt),
    )
    const { page, pages, limit, offset } = pageOf(c, await db.$count(suppliers, where))
    const rows = await db
      .select()
      .from(suppliers)
      .where(where)
      .orderBy(desc(suppliers.createdAt), asc(suppliers.id))
      .limit(limit)
      .offset(offset)
    return c.html(<SuppliersPage rows={rows} page={page} pages={pages} />)
  })

  app.post('/api/suppliers', async (c) => {
    const key = keyOf(await shopnex.authenticate(c))
    const form = await readForm(c)
    const id = form('id') || undefined
    if (id && !UUID.test(id)) return notFound(c)
    const name = form('name')
    if (!name || [...name].length > MAX_NAME) throw new InputError(text.input.supplierName)
    const contact = form('contact') || undefined
    if (contact && contact.length > MAX_CONTACT) throw new InputError(text.input.contact)
    const notes = readNote(form('notes'))
    await withShop(db, key, (tx) => saveSupplier(tx, key, { id, name, contact, notes }))
    return c.json({ message: text.suppliers.saved })
  })

  app.post('/api/suppliers/:id/archive', async (c) => {
    const key = keyOf(await shopnex.authenticate(c))
    const id = c.req.param('id')
    if (!UUID.test(id) || !(await withShop(db, key, (tx) => archiveSupplier(tx, key, id)))) return notFound(c)
    return c.json({ message: text.suppliers.archived })
  })

  return app
}
