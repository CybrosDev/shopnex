// Inventory for ShopNex: a bundled app on @shopnex/app. The store owns live stock; this app keeps the ledger of every
// change, what the stock cost and where it went. Its data lives in a Postgres schema of its own (app_inventory) in the
// database named by APP_DATABASE_URL: it never uses the store's DATABASE_URL.
//
//   GET  /            Embedded pages: overview, stock, settings (session token)
//   GET  /nav.js      Moves between the pages with a fresh session token
//   POST /shopnex/webhook    What changed in the store. Applied in the background, in this process
import { readFileSync } from 'node:fs'
import { serve } from '@hono/node-server'
import { createShopnexApp } from '@shopnex/app'
import { openAppDatabase } from '@shopnex/app/store'
import { buildApp } from './app'
import { costAll } from './costing'
import { type ShopKey, refreshStatistics } from './db'
import { driftTimer } from './drift'
import { oneAtATime, processInbox, pruneInbox } from './inbox'
import { log } from './log'
import { migrationsFolder } from './migrations'
import { pushDue } from './outbox'
import { SCHEMA } from './schema'
import { setUp } from './sync'

if (!process.env.APP_DATABASE_URL) {
  log.error('APP_DATABASE_URL is not set: Inventory keeps its data in a database of its own')
  process.exit(1)
}

// Public origin ShopNex, the admin (iframe) and staff reach this app at
const APP_URL = (process.env.INVENTORY_APP_URL || 'http://localhost:5400').replace(/\/$/, '')
// Listens on the URL's port unless the platform sets PORT (behind a proxy the public URL has none)
const PORT = Number(process.env.PORT || new URL(APP_URL).port || 5400)

const database = await openAppDatabase({ databaseUrl: process.env.APP_DATABASE_URL, schema: SCHEMA })
await database.migrate(migrationsFolder())

// Its identity is INVENTORY_APP_KEY (env only). ShopNex reads the public key from /.well-known/shopnex-app.json
const shopnex = createShopnexApp({
  icon: readFileSync(new URL('./icon.svg', import.meta.url), 'utf8'),
  clientId: process.env.INVENTORY_CLIENT_ID,
  appUrl: APP_URL,
  appKey: process.env.INVENTORY_APP_KEY,
  // Not awaited: the store waits 10 seconds, and reading a large shop takes longer
  onInstalled: (shop) =>
    void setUp(database.db, shop, APP_URL).catch((error: unknown) =>
      log.error({ err: error, instance: shop.instance, shopId: shop.shopId }, 'Setup failed'),
    ),
})

const BATCH = 100
const runInbox = oneAtATime(async () => {
  // A full batch means that more may be due
  while ((await processInbox(database.db, BATCH)) === BATCH);
})
setInterval(() => void runInbox(), 2000)
const shopFor = (key: ShopKey) => shopnex.forShop(key.instance, key.shopId)
const sendChanges = oneAtATime(() => pushDue(database.db, shopFor))
setInterval(() => void sendChanges(), 5000)
const prune = oneAtATime(() => pruneInbox(database.db))
setInterval(() => void prune(), 3600_000)
// Each minute it finishes the setup and checks the stock of the shops that are due
const checkStock = oneAtATime(driftTimer(database.db, shopFor, APP_URL))
setInterval(() => void checkStock(), 60_000)
// Now for what was recorded before the app kept costs, then each minute for returns that waited in vain for their order
const costStock = oneAtATime(() => costAll(database.db))
void costStock()
setInterval(() => void costStock(), 60_000)
// Before the queries of the first page, then as the tables grow. Not awaited: a lock must not keep the app from starting
const statistics = oneAtATime(() => refreshStatistics(database.db))
void statistics()
setInterval(() => void statistics(), 600_000)

const app = buildApp({ shopnex, db: database.db, appUrl: APP_URL, onWebhook: () => void runInbox() })

serve({ fetch: app.fetch, port: PORT }, () => log.info('Inventory app on %s (port %d)', APP_URL, PORT))
