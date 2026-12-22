// The routes. The embedded pages need a session token, which nav.js refreshes on every move between them.
//
//   GET  /                   Overview. Also sets the shop up, when installing did not
//   GET  /stock              Stock
//   GET  /settings           Settings
//   GET  /nav.js             The script that moves between pages with a fresh session token
//   POST /shopnex/webhook    ShopNex: what changed in the store, stored in the inbox
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { and, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { Banner, Card, Text } from '@shopnex/app/ui'
import type { ShopContext, ShopnexApp } from '@shopnex/app'
import type { Db } from './db'
import { receive } from './inbox'
import { log } from './log'
import { Layout, type Tab } from './pages/layout'
import { shops } from './schema'
import { setUp } from './sync'
import { text } from './text'

const navJs = readFileSync(new URL('./nav.js', import.meta.url), 'utf8')

// How long the overview waits for the setup before it says that the products are being read
const SETUP_WAIT_MS = 1000

export function buildApp(deps: {
  shopnex: ShopnexApp
  db: Db
  appUrl: string
  /** Called once a webhook is stored */
  onWebhook?: () => void
}) {
  const { shopnex, db, appUrl } = deps
  const app = new Hono()
  app.route('/', shopnex.routes)

  app.get('/nav.js', (c) => c.body(navJs, 200, { 'content-type': 'text/javascript', 'cache-control': 'max-age=300' }))

  // ponytail: placeholder bodies, the screens of the following tasks replace them
  const page = (path: string, tab: Tab) =>
    app.get(path, async (c) => {
      await shopnex.authenticate(c)
      return c.html(
        <Layout tab={tab} title={text.title}>
          <Card>
            <Text tone="subdued">{text[tab].empty}</Text>
          </Card>
        </Layout>,
      )
    })
  page('/stock', 'stock')
  page('/settings', 'settings')

  // Shops whose last setup failed: a later one may outlast the wait, and the page should still say so
  const failed = new Set<string>()
  async function setUpShop(shop: ShopContext) {
    const id = `${shop.instance}|${shop.shopId}`
    const run = setUp(db, shop, appUrl).then(
      () => void failed.delete(id),
      (error: unknown) => {
        failed.add(id)
        log.error({ err: error, instance: shop.instance, shopId: shop.shopId }, 'Setup failed')
      },
    )
    await Promise.race([run, sleep(SETUP_WAIT_MS)])
    const [row] = await db
      .select({ state: shops.syncState })
      .from(shops)
      .where(and(eq(shops.instance, shop.instance), eq(shops.shopId, shop.shopId)))
    return { ready: row?.state === 'ready', failed: failed.has(id) }
  }

  app.get('/', async (c) => {
    const shop = await shopnex.authenticate(c)
    const { ready, failed } = await setUpShop(shop)
    return c.html(
      <Layout tab="overview" title={text.title}>
        {failed && <Banner tone="critical">{text.overview.setupFailed}</Banner>}
        {ready ? (
          <Card>
            <Text tone="subdued">{text.overview.empty}</Text>
          </Card>
        ) : (
          !failed && (
            <Card>
              <Text tone="subdued">{text.overview.reading}</Text>
              <a href="/" data-nav>
                {text.overview.checkAgain}
              </a>
            </Card>
          )
        )}
      </Layout>,
    )
  })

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
    log.error('%s %s failed: %s', c.req.method, c.req.path, error)
    return c.text(text.error, 500)
  })

  return app
}
