// The routes. The embedded pages need a session token, which nav.js refreshes on every move between them.
//
//   GET  /                              Overview: what needs review. Also sets the shop up, when installing did not
//   GET  /stock                         Products and variants, with search
//   GET  /stock/:variantId              The history of one, and the form that changes its stock
//   GET  /purchase-orders               What was ordered, by status, and the form that makes an order
//   GET  /purchase-orders/:id           One, with the search that adds items to it
//   GET  /purchase-orders/:id/receive   The form for what arrived
//   GET  /suppliers                     Who the shop buys from
//   GET  /settings                      The person's name, the last stock check
//   GET  /costs                         Stock without a cost: by hand and by CSV
//   GET  /costs/template.csv            The same as a file to fill in
//   GET  /reports                       Profit by order, product and channel, stock value, all movements
//   GET  /export/:view.csv              A report as a file, with the same query
//   GET  /export/stock/:variantId.csv   The history of one item as a file
//   POST /api/adjust                    Change the stock of a variant
//   POST /api/drifts/:variantId/accept  Say what a difference with the store was
//   POST /api/movements/:id/restore     Undo an edit that may have undone other changes
//   POST /api/movements/:id/keep        Leave such an edit
//   POST /api/movements/:id/carry/:variantId  Give the cost of a removed variant to another one
//   POST /api/movements/:id/write-off   Leave it as a loss
//   POST /api/costs                     Enter unit costs by variant
//   POST /api/costs/import              Enter unit costs by SKU, from a CSV
//   POST /api/layers/:id/cost           Enter or correct what units that came in together cost
//   POST /api/suppliers                 Add or change a supplier
//   POST /api/suppliers/:id/archive     No longer offer it
//   POST /api/purchase-orders           Make a purchase order. Answers the page to open
//   POST /api/purchase-orders/:id/lines Add an item, or change its quantity and cost
//   POST /api/purchase-orders/:id/lines/:lineId/remove
//   POST /api/purchase-orders/:id/ordered, /cancelled
//   POST /api/purchase-orders/:id/receive  Save what arrived, and add it to the store's stock
//   POST /api/receipt-lines/:id/retry   Send a line that the store refused again
//   POST /api/receipt-lines/:id/reverse Take a line back out of the stock
//   POST /api/check-now                 Compare with the store now
//   POST /api/name                      The person's name
//   GET  /nav.js                        The script that moves between pages with a fresh session token
//   POST /shopnex/webhook               ShopNex: what changed in the store, stored in the inbox
import { readFileSync } from 'node:fs'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { receive } from './inbox'
import { InputError } from './input'
import { log } from './log'
import { PurchasingError } from './purchasing'
import { costRoutes } from './routes/costs'
import { overviewRoutes } from './routes/overview'
import { purchaseOrderRoutes } from './routes/purchase-orders'
import { reportRoutes } from './routes/reports'
import { settingsRoutes } from './routes/settings'
import type { Deps } from './routes/shared'
import { stockRoutes } from './routes/stock'
import { supplierRoutes } from './routes/suppliers'
import { text } from './text'

const navJs = readFileSync(new URL('./nav.js', import.meta.url), 'utf8')

export function buildApp(
  deps: Deps & {
    /** Called once a webhook is stored */
    onWebhook?: () => void
  },
) {
  const { shopnex, db } = deps
  const app = new Hono()
  app.route('/', shopnex.routes)

  app.get('/nav.js', (c) => c.body(navJs, 200, { 'content-type': 'text/javascript', 'cache-control': 'max-age=300' }))

  app.route('/', overviewRoutes(deps))
  app.route('/', stockRoutes(deps))
  app.route('/', purchaseOrderRoutes(deps))
  app.route('/', supplierRoutes(deps))
  app.route('/', settingsRoutes(deps))
  app.route('/', costRoutes(deps))
  app.route('/', reportRoutes(deps))

  app.post('/shopnex/webhook', async (c) => {
    const { event, shop } = await shopnex.verifyWebhook(c)
    await receive(
      db,
      { instance: shop.instance, shopId: shop.shopId },
      // Part of what was signed, so it is there
      { id: c.req.header('webhook-id')!, type: event.type, at: new Date(event.timestamp), data: event.data },
    )
    deps.onWebhook?.()
    return c.body(null, 204)
  })

  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse()
    if (error instanceof InputError) return c.json({ error: error.message }, 400)
    if (error instanceof PurchasingError) return c.json({ error: error.message }, error.status)
    log.error('%s %s failed: %s', c.req.method, c.req.path, error)
    return c.text(text.error, 500)
  })

  return app
}
