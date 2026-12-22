# Inventory App Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An independently deployed Inventory app that records every stock change, what stock cost, where it was sold, and the profit.

**Architecture:** A Hono service in `apps/inventory` on `@shopnex/app`, with its own Postgres database. The store keeps the live stock number; signed webhooks feed the app's append-only ledger, and one new store route lets the app change stock by +/- N. FIFO cost layers and reports are built from the ledger.

**Tech Stack:** TypeScript, Hono (`hono/jsx`), Drizzle, Postgres (PGlite in tests), `node:test` through `tsx`, `@shopnex/app`, `@shopnex/storefront-sdk/money`.

**Spec:** `docs/superpowers/specs/2026-12-22-inventory-app-design.md`. Read it before any task.

## Global Constraints

- Upstream files changed: only `modules/api/src/router.ts`, `packages/app/src/admin-api.gen.ts` (generated), `pnpm-lock.yaml` (generated). Anything else in upstream's tree: stop and ask.
- `apps/inventory` imports no core module. Allowed workspace packages: `@shopnex/app`, `@shopnex/storefront-sdk`, `@shopnex/marketplace-sdk` (dev).
- Every table has `instance` and `shop_id`; every query filters on both.
- Money is integer minor units (`currencyDigits`: PKR 0, USD 2, OMR 3). Quantities are integers.
- Movements are never updated in quantity or deleted. Only links (`order_id`, `order_line_id`, `event_id`), `live_at`, `costed` and review fields may be set later.
- No customer data is stored: no name, email, phone or address, also not in `inbox` payloads.
- Unknown cost is shown as "cost unknown", never as zero.
- The app refuses to start without `APP_DATABASE_URL`. It never falls back to `DATABASE_URL`.
- Scopes: `write_products`, `read_orders`, `read_publications`. Port 5400.
- UI text lives in `apps/inventory/src/text.ts`, English only.
- Node 24.22 (`.node-version`) and pnpm 10.7.1. If `pnpm` is missing: `nvm use 24 && corepack enable`.
- Log with `createLogger` from `@shopnex/app`, never `console`.
- One branch and one pull request per part, on `CybrosDev/shopnex`. Screenshots per `CLAUDE.md`, demo data only.

## Review Focus

1. **Typed quantities and prices** ("1,250", "2.5", "-3", "", "abc"): accepted or refused with a clear message, never silently changed to another number. Tests: Tasks 7 and 11.
2. **Double click or resubmit on Receive / Adjust:** one receipt, one stock change. Tests: Tasks 7 and 12.
3. **Shops with thousands of variants:** sync reads every page, and lists are paged. Tests: Tasks 5 and 8.
4. **Files to and from Excel:** a byte-order mark, quoted commas, unknown SKUs, and cells starting with `=`. Tests: Tasks 13 and 15.
5. **Days near midnight:** a sale at 01:00 in Karachi belongs to that day in Karachi, not the UTC day before. Test: Task 14.

## Decisions this plan adds to the spec

- The adjust-stock output also has `updatedAt`, the store's time of the change. The ledger orders events by store time.
- A difference is shown for review after it has lasted 5 minutes, so a webhook in transit is not reported as a problem.
- Receipts are reversed per line, as the store can refuse one line and accept another. This adds movement type `purchase_reversed`.
- Report days use the browser's time zone.

## File Structure

```
modules/api/src/getstore/adjust-stock.ts     store route
modules/api/tests/getstore-adjust-stock.test.ts
e2e/tests/getstore-inventory.test.ts         whole flow, skipped unless INVENTORY_APP_URL is set
apps/inventory/
  package.json tsconfig.json drizzle.config.ts drizzle/ README.md
  src/server.ts        env, database, workers, listen
  src/app.tsx          mounts routes; error handler
  src/schema.ts        all tables
  src/db.ts            Db/Tx types, ShopKey, withShop
  src/migrations.ts    as apps/reviews/src/migrations.ts
  src/log.ts src/text.ts src/icon.svg src/nav.js
  src/input.ts         parsing typed values
  src/ledger.ts        movements, balances, readings, late events
  src/matching.ts      pure: pair stock events with orders
  src/orders.ts        order copies and linking
  src/events.ts        one webhook event → ledger
  src/inbox.ts         store and process webhooks
  src/sync.ts          subscriptions, product read, opening balances
  src/drift.ts         live stock against ledger
  src/outbox.ts        stock changes to the store
  src/adjustments.ts   manual changes and review actions
  src/costing.ts       FIFO layers (Part 2)
  src/purchasing.ts    suppliers and purchase orders (Part 2)
  src/receiving.ts     receipts (Part 2)
  src/opening-costs.ts src/csv.ts            (Parts 2, 3)
  src/profit.ts        pure revenue rules (Part 3)
  src/reports.ts       queries (Part 3)
  src/pages/*.tsx      one file per screen, plus layout.tsx
  src/routes/*.tsx     one file per screen
  tests/*.test.ts tests/db.ts tests/fake-shop.ts
deploy/inventory/docker-compose.yml
.github/workflows/inventory-image.yaml
```

Test command used below: `pnpm --filter @shopnex/inventory test`. One file:
`pnpm --filter @shopnex/inventory exec tsx --test tests/<name>.test.ts`.

---

# Part 1: ledger (branch `feat/inventory-ledger`)

### Task 1: Adjust-stock route in the store

**Files:**

- Create: `modules/api/src/getstore/adjust-stock.ts`, `modules/api/tests/getstore-adjust-stock.test.ts`
- Modify: `modules/api/src/router.ts` (one import; in `admin`, `stock: tagged('Admin · Stock').router(stock)`, both marked `GetStore hook`), `AGENTS.md` (hook table row), `packages/app/src/admin-api.gen.ts` (generated)

**Interfaces:**

- Consumes: `createProcedures().scoped` (`@shopnex/rpc`), `db` (`@shopnex/db`), `productVariants`, `appData`, `appInstallations` tables, `emit` (`@shopnex/webhooks`).
- Produces: `export const stock = { adjust }`, `POST /admin/variants/{variantId}/adjust-stock`
  - body `{ adjustmentId: string /* uuid */; delta: number; startTracking?: boolean }`
  - 200 `{ inventoryQuantity: number; applied: boolean; updatedAt: string /* ISO */ }`
  - errors: 403 (no `context.token.appId`), 404, 409 with `data.code` `NOT_TRACKED` or `INSUFFICIENT_STOCK` (with `data.available`)

- [ ] **Step 1: Write the failing tests.** Set up as `uninstall-hooks.test.ts` does (PGlite, `configureRpc`); `token` returns an app token for an installation in shop `default`, linked through `appInstallations.apiTokenId`. Helper `adjust(variantId, delta, extra?)`. Subscribe an endpoint to `inventory.updated` and read `webhook_deliveries` bodies.

```ts
test('adds and removes', async () => {
  const v = await variant(10)
  assert.equal((await adjust(v, 5)).inventoryQuantity, 15)
  assert.equal((await adjust(v, -15)).inventoryQuantity, 0)
})
test('the same id is applied once and answers with its first result', async () => {
  const v = await variant(10)
  const adjustmentId = randomUUID()
  const first = await adjust(v, 5, { adjustmentId })
  await adjust(v, 1)
  const again = await adjust(v, 5, { adjustmentId })
  assert.deepEqual(again, { inventoryQuantity: 15, applied: false, updatedAt: first.updatedAt })
  assert.equal(await stockOf(v), 16)
})
test('refuses to go below zero and changes nothing', async () => {
  const v = await variant(2)
  await assert.rejects(adjust(v, -3), (e: any) => e.data.code === 'INSUFFICIENT_STOCK' && e.data.available === 2)
  assert.equal(await stockOf(v), 2)
})
test('an untracked variant needs startTracking, and counts from 0', async () => {
  const v = await variant(null)
  await assert.rejects(adjust(v, 5), (e: any) => e.data.code === 'NOT_TRACKED')
  assert.equal((await adjust(v, 5, { startTracking: true })).inventoryQuantity, 5)
})
test('a refused id can be used again', async () => {
  const v = await variant(0)
  const adjustmentId = randomUUID()
  await assert.rejects(adjust(v, -1, { adjustmentId }))
  await adjust(v, 1)
  assert.equal((await adjust(v, -1, { adjustmentId })).applied, true)
})
test('emits inventory.updated with its adjustmentId', async () => {
  const v = await variant(1)
  const adjustmentId = randomUUID()
  const { updatedAt } = await adjust(v, 4, { adjustmentId })
  const { data } = await lastDelivery('inventory.updated')
  assert.deepEqual(
    [data.variantId, data.inventoryQuantity, data.change, data.reason, data.adjustmentId, data.updatedAt],
    [v, 5, 4, 'edit', adjustmentId, updatedAt],
  )
})
test('refuses staff sessions, plain API tokens and another shop’s variant', async () => {
  // session → FORBIDDEN; token without appId → FORBIDDEN; other shop's variant → NOT_FOUND
})
test('remembers 500 ids', async () => {
  // seed the key with 500 entries, adjust once: 500 remain, the oldest is gone, the newest is there
})
```

- [ ] **Step 2: Run** `pnpm --filter @shopnex/api exec tsx --test tests/getstore-adjust-stock.test.ts`. Expected: FAIL, `stock` missing from the router.
- [ ] **Step 3: Implement.** In one `db.transaction`: resolve the installation from `context.token.id` (`uninstalledAt` null); `INSERT … ON CONFLICT DO NOTHING` the `app_data` row with key `getstore.stock-adjustments` and value `[]`, then select it `FOR UPDATE`; return the stored answer if the id is there; run one conditional `UPDATE` (`coalesce(q, 0) + delta >= 0`, and `q is not null` unless `startTracking`) scoped to the shop; append `{ id, q, at }` and keep the last 500; emit. `delta` is a non-zero integer within ±1,000,000.
- [ ] **Step 4: Run** the test again (PASS), then `pnpm --filter @shopnex/app generate`, `pnpm modules:check`, `pnpm --filter @shopnex/api typecheck`. Expected: all pass, and `admin-api.gen.ts` gains only this path.
- [ ] **Step 5: Add the `AGENTS.md` row:** `modules/api/src/router.ts` | "Mounts our adjust-stock route, used by the Inventory app (an import and a router entry)".
- [ ] **Step 6: Commit** `feat(api): adjust-stock route for the Inventory app`.

### Task 2: App skeleton, database and embedded page

**Files:**

- Create: `apps/inventory/{package.json,tsconfig.json,drizzle.config.ts,README.md}`, `src/{server.ts,app.tsx,schema.ts,db.ts,migrations.ts,log.ts,text.ts,nav.js,icon.svg}`, `src/pages/layout.tsx`, `tests/{db.ts,fake-shop.ts,app.test.ts}`, generated `drizzle/`
- Modify: `pnpm-lock.yaml` through `pnpm install`

**Interfaces:**

- Produces, `db.ts`:
  - `type ShopKey = { instance: string; shopId: string }`, `type Db = NodePgDatabase`, `type Tx` (a Drizzle transaction)
  - `withShop<T>(db: Db, key: ShopKey, fn: (tx: Tx, shop: ShopRow) => Promise<T>): Promise<T>`: a transaction holding the shop's row `FOR UPDATE`; creates the row and its "Main" location when missing. **All ledger writes go through it.**
- Produces, `app.tsx`: `buildApp(deps: { shopnex: ShopnexApp; db: Db; appUrl: string }): Hono`
- Produces, `layout.tsx`: `Layout({ tab, title, children })`, tabs `overview | stock | purchase-orders | suppliers | reports | settings`. Tabs of later parts are left out until they exist.
- Produces, tests: `testDatabase(): { db, reset(), close() }`; `fakeShop(opts?): { shop: ShopContext; products; orders; hooks; calls; stockOf(id) }`, an in-memory store with products (100 per page), orders, channels, webhooks and adjust-stock with Task 1's rules.

`schema.ts`, all in `pgSchema('app_inventory')`. Instants are `timestamptz` with 3 decimals. Each table also has `instance`, `shop_id`:

| Table         | Columns beyond the obvious                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shops`       | pk (`instance`, `shop_id`); `name`, `currency`, `sync_state` (`new`,`syncing`,`ready`), `synced_at`, `can_adjust` bool, `next_po_number` int default 1                                                                                                                                                                                                                                                                                       |
| `users`       | pk (…, `user_id`); `name`                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `locations`   | `id`, `name`, `is_default`                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `variants`    | pk (…, `variant_id`); `product_id`, `product_title`, `variant_title`, `sku`, `tracked` bool, `live_quantity` int null, `removed_at`                                                                                                                                                                                                                                                                                                          |
| `movements`   | `id` uuid, `seq` bigserial, `variant_id`, `location_id`, `quantity`, `type`, `note`, `source` text (unique per shop), `live_at` null, `recorded_at`, `is_reading` bool, `user_id`, `order_id`, `order_line_id`, `event_id`, `corrects_id`, `in_cost_minor` bigint null, `currency`, `costed` bool default false, `review` (null, `possible_overwrite`, `variant_removed`), `resolution` (null, `restored`, `kept`, `carried`, `written_off`) |
| `orders`      | pk (…, `order_id`); `number`, `channel_id`, `channel_name`, `currency`, `placed_at`, `created_event_at`, `financial_status`, `cancelled_at`, `cancel_event_at`, `total_minor`, `taxes_included`, `tax_lines` jsonb, `refunded_minor`                                                                                                                                                                                                         |
| `order_lines` | pk (…, `line_id`); `order_id`, `variant_id` null, `product_id` null, `title`, `variant_title`, `sku`, `unit_price_minor`, `quantity`, `discount_minor`                                                                                                                                                                                                                                                                                       |
| `inbox`       | pk (…, `webhook_id`); `type`, `payload` jsonb, `event_at`, `received_at`, `processed_at`, `attempts`, `error`                                                                                                                                                                                                                                                                                                                                |
| `outbox`      | `id` uuid (is the `adjustmentId`), `variant_id`, `delta`, `start_tracking`, `kind` (`adjustment`,`receipt`,`reversal`,`restore`), `detail` jsonb, `movement_id` null, `status` (`pending`,`done`,`refused`), `refusal`, `attempts`, `next_attempt_at`, `created_at`, `user_id`                                                                                                                                                               |
| `drifts`      | pk (…, `variant_id`); `difference`, `first_seen_at`, `last_seen_at`, `read_at`                                                                                                                                                                                                                                                                                                                                                               |

Movement types: `opening purchase purchase_reversed sale sale_returned damaged lost internal_use found recount customer_return store_edit variant_removed correction unexplained`. Index movements on (shop, `variant_id`, `seq`) and (shop, `order_id`).

- [ ] **Step 1: Write the failing tests** in `tests/app.test.ts`: `GET /` with a fake `authenticate` returns 200 and contains "Inventory" and "Overview"; `GET /nav.js` is JavaScript; `withShop` called twice leaves one shop and one "Main" location; two shops with one `shopId` on different instances get separate rows.
- [ ] **Step 2: Run** the app's tests. Expected: FAIL.
- [ ] **Step 3: Implement**, copying `apps/reviews` for package scripts, `migrations.ts` and `drizzle.config.ts`. Env: `INVENTORY_APP_URL` (default `http://localhost:5400`), `INVENTORY_CLIENT_ID`, `INVENTORY_APP_KEY`, `APP_DATABASE_URL`, `PORT`. `server.ts` exits with "APP_DATABASE_URL is not set: Inventory keeps its data in a database of its own" when it is missing.
- [ ] **Step 4: Write `nav.js`.** Embedded pages need a fresh session token per load (they expire in 60 s) and `window.shopnex` from `/shopnex/app.js` provides it. On click of `a[data-nav]` and submit of `form[data-nav]`: go to the URL with `session_token` and `tz` (`Intl.DateTimeFormat().resolvedOptions().timeZone`). On click of `a[data-download]`: `shopnex.authenticatedFetch`, then save the blob under its `content-disposition` name. Read it with the exact `readFileSync(new URL('./nav.js', import.meta.url), 'utf8')` form, which `bundle-app.mjs` inlines.
- [ ] **Step 5: Run** `pnpm --filter @shopnex/inventory generate`, the tests, `typecheck`, `pnpm lint`, and `node scripts/bundle-app.mjs apps/inventory`. Expected: all pass; `dist/server.mjs` and `dist/drizzle` exist.
- [ ] **Step 6: Commit** `feat(inventory): app skeleton with its own database`.

### Task 3: Ledger core

**Files:** Create `src/ledger.ts`, `tests/ledger.test.ts`

**Interfaces:**

- Consumes: `Tx`, `ShopKey`.
- Produces:

```ts
type MovementType = /* the 15 types above */ string
type NewMovement = {
  variantId: string; quantity: number; type: MovementType; source: string
  liveAt: Date | null // when the store's number changed; null = not in the store yet
  note?: string; userId?: string; orderId?: string; orderLineId?: string; eventId?: string
  isReading?: boolean; correctsId?: string; inCostMinor?: number | null; review?: 'possible_overwrite' | 'variant_removed'
}
post(tx, key, m: NewMovement): Promise<Movement | null> // null when the source was already recorded
balance(tx, key, variantId): Promise<number>
balanceAt(tx, key, variantId, at: Date): Promise<number> // movements with live_at <= at
postEvent(tx, key, m: NewMovement & { liveAt: Date }): Promise<Movement | null> // applies the late-event rule
postReading(tx, key, r: { variantId; liveQuantity: number; readAt: Date; type: MovementType; source: string; note?; userId?; review? }): Promise<Movement | null>
history(db, key, variantId, page: { limit: number; before?: number }): Promise<(Movement & { balance: number })[]> // newest first, by live_at then seq
```

Rules:

- `postReading` posts `liveQuantity − balanceAt(readAt)` with `isReading: true`. Zero posts nothing, except type `opening`.
- `postEvent`: if a reading of the variant has `live_at >= m.liveAt`, its number already included this event. Take the earliest such reading and first post a `correction` of `−m.quantity` (`corrects_id` = the reading, `live_at` = the reading's, source `correction:<m.source>`), then the movement itself.

- [ ] **Step 1: Write the failing tests** (`t(n)` is a fixed base time plus n seconds):

```ts
test('a source is recorded once', …)            // second post → null, balance unchanged
test('a reading posts only the difference', …)   // +10 at t1; reading 7 at t2 → −3; the same reading later → null
test('an opening of zero is recorded', …)
test('a reading ignores later movements', async () => {
  await reading(10, t(0), 'opening'); await event(-2, t(20))
  await reading(15, t(10), 'store_edit')         // 15 at t10, before the sale
  assert.equal(await bal(), 13)
})
test('an event older than the opening does not change the balance', async () => {
  await reading(8, t(10), 'opening')
  await event(-2, t(5), 'sale')
  assert.equal(await bal(), 8)
  assert.deepEqual(await rows(), [['opening', 8], ['correction', 2], ['sale', -2]])
})
test('an event older than two readings corrects only the earliest', …)
test('a receipt not yet in the store is left out of a reading', …) // liveAt null; reading equals the store → nothing posted
test('history shows running balances, newest first, across pages', …)
test('another shop’s movements never count', …)
```

- [ ] **Step 2: Run** `tests/ledger.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `src/ledger.ts`.
- [ ] **Step 4: Run** it again. Expected: PASS.
- [ ] **Step 5: Commit** `feat(inventory): append-only stock ledger`.

### Task 4: Stock events and orders

**Files:** Create `src/matching.ts`, `src/orders.ts`, `src/events.ts`, `tests/matching.test.ts`, `tests/events.test.ts`

**Interfaces:**

- Consumes: Task 3.
- Produces:

```ts
// matching.ts, pure
type Timed = { id: string; variantId: string; quantity: number; at: Date }
matchNearest(events: Timed[], candidates: Timed[], windowMs = 10_000): { eventId: string; candidateId: string }[]
// closest pairs first; each side used once; ties broken by candidate time, then id

// orders.ts
saveOrder(tx, key, order: StoreOrder, at: { createdEventAt?: Date; cancelEventAt?: Date }): Promise<void> // upsert, keeps earlier event times
linkOrders(tx, key, variantIds: string[]): Promise<void>
unexplainedOrderGroups(tx, key, variantId): Promise<{ orderId: string; quantity: number; at: Date }[]> // order totals per variant with no sale movement

// events.ts
type StoreEvent = { id: string /* webhook-id */; type: string; at: Date; data: unknown }
applyEvent(tx, key, event: StoreEvent): Promise<void>
applyRemovedVariant(tx, key, variantId: string, at: Date, source: string): Promise<void>
stripEvent(type: string, data: unknown): unknown // the fields we use; never customer data
```

Rules for `applyEvent`:

| Event                                               | Effect                                                                                                                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inventory.updated`, `adjustmentId` set             | Sets `live_at` of the movement whose source is `outbox:<id>`, if there is one. Posts nothing                                                            |
| … reason `order`                                    | If a recovered sale (source `recovered:…`, `event_id` null) has this variant and quantity within 10 s: set its `event_id`. Else `postEvent` type `sale` |
| … reason `restock`                                  | `postEvent` type `sale_returned`                                                                                                                        |
| … reason `edit`, quantity set                       | `postReading` type `store_edit`; type `opening` if the variant was untracked or is new                                                                  |
| … quantity `null`                                   | `postReading` 0, type `store_edit`, note "Stopped tracking"; `tracked = false`                                                                          |
| `order.created`, `.paid`, `.cancelled`, `.refunded` | `saveOrder`, then `linkOrders`. `refunded` adds `refund.amountCents`, once per `refund.id`                                                              |
| `product.created`, `.updated`                       | Upsert variants; a new tracked one gets an `opening` reading; one no longer listed goes through `applyRemovedVariant`                                   |
| `product.deleted`                                   | `applyRemovedVariant` for each of its variants                                                                                                          |

- Stock events use `data.updatedAt` as their time; others the envelope `timestamp`. Source is `event:<webhook-id>`, plus `:<variantId>` for product events.
- Sales match order totals **per variant**; restocks match **per line** of cancelled orders.
- **Possible overwrite:** a `store_edit` whose result equals the balance just before the last k ≥ 1 non-reading movements, all within the previous 24 hours, gets `review = 'possible_overwrite'`.
- `applyRemovedVariant` posts a reading of 0, type `variant_removed`, `review = 'variant_removed'` when units were left, and sets `removed_at`.
- To count a refund once, keep `refund_ids` (text array) on `orders`; add the column to `schema.ts` and regenerate the unreleased migration.

- [ ] **Step 1: Write the failing tests:**

```ts
// matching
test('pairs each sale with the closest order', …)      // two orders, same variant and quantity, 1 s apart
test('nothing outside 10 seconds or with another quantity', …)
// events
test('a sale links to its order, whichever arrives first', …)      // run both orders of arrival
test('one variant on two lines: one sale of 3, two returns of 1 and 2', …) // each return has its own order_line_id
test('cancelled without restock: no stock comes back', …)
test('the same webhook twice changes nothing', …)
test('an untracked variant’s order makes no movement', …)
test('an edit is worked out from the stock after it, not from change', …)  // ledger 10, edit to 7 with change: 99 → −3
test('a stale form save after a receipt is flagged', …)   // 10, +30 (live), edit to 10 → −30, possible_overwrite
test('a normal edit is not flagged', …)
test('stop and start tracking', …)       // null → balance 0; edit to 5 → opening 5
test('a removed variant closes at zero and asks for review; with no units it does not ask', …)
test('a late event only links to a recovered sale', …)
test('a refund is counted once; two partial refunds add up', …)
test('stripEvent keeps no email, name, phone, address or note', …) // JSON of the result has none of the sample values
```

- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement** the three files.
- [ ] **Step 4: Run** them. Expected: PASS.
- [ ] **Step 5: Commit** `feat(inventory): turn store events into ledger entries`.

### Task 5: Install, sync and inbox

**Files:** Create `src/sync.ts`, `src/inbox.ts`, `tests/sync.test.ts`, `tests/inbox.test.ts`. Modify `src/app.tsx`, `src/server.ts`

**Interfaces:**

- Produces:

```ts
TOPICS = ['order.created','order.paid','order.cancelled','order.refunded','inventory.updated','product.created','product.updated','product.deleted'] as const
ensureWebhook(shop: ShopContext, appUrl: string): Promise<void>
readProducts(shop: ShopContext): AsyncGenerator<{ readAt: Date; products: StoreProduct[] }> // pages of 100
setUp(db: Db, shop: ShopContext, appUrl: string): Promise<void>
receive(db: Db, key: ShopKey, event: StoreEvent): Promise<void>
processInbox(db: Db, limit = 100): Promise<number>
```

- `ensureWebhook` follows `apps/reviews/src/webhook.ts`; an endpoint with missing topics is replaced.
- `setUp`: subscribe **first**, save shop name, currency and channel names, then read products and post `opening` readings with source `opening:<variantId>`, then `sync_state = 'ready'`. Concurrent calls for a shop share one run. When the shop was `ready` before and its webhook was missing (a reinstall), known variants get `unexplained` readings with note "While uninstalled".
- `readAt` is the response's `Date` header (use `admin.fetch`), else the app's clock.
- `readProducts` pages by `offset`. A product created meanwhile can shift pages: skip ids already seen and continue until a page has fewer than 100.
- The webhook route calls `verifyWebhook`, reads the `webhook-id` header, stores `stripEvent` output and answers 204. `processInbox` handles rows of `ready` shops by `received_at`, each in its own `withShop`; a failure records `error` and is retried with growing delay, without holding up others. Processed rows are deleted after 30 days.
- `server.ts` runs `processInbox` every 2 seconds, one run at a time, and once right after a webhook.

- [ ] **Step 1: Write the failing tests:**

```ts
test('reads all 250 products and opens every tracked variant once', …)  // setUp twice: no second opening
test('install and first page load together set up once', …)
test('a sale during the first read is not counted twice', …)   // stock 10 → sale to 9 before the read; its event is processed later → balance 9
test('events wait until the shop is ready', …)
test('a duplicate webhook-id is stored once', …)
test('one failing event does not stop the next, and is retried', …)
test('an invalid signature answers 401 and stores nothing', …)
test('reinstall records the difference as unexplained with "While uninstalled"', …)
```

- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement**; `onInstalled` and `GET /` both call `setUp`. `GET /` shows "Reading your products…" while syncing, and the setup error if it failed.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(inventory): install, opening balances and webhook inbox`.

### Task 6: Drift check

**Files:** Create `src/drift.ts`, `tests/drift.test.ts`. Modify `src/server.ts`

**Interfaces:**

- Consumes: `readProducts`, `postReading`, `unexplainedOrderGroups`, `applyRemovedVariant`.
- Produces: `checkDrift(db, shop: ShopContext, now?: Date): Promise<void>`; `acceptDrift(tx, key, variantId, input: { reason: AdjustReason; note?: string; userId: string }): Promise<boolean>`; constants `SETTLE_MS = 5 * 60_000`, `GIVE_UP_MS = 26 * 3_600_000`.

Per variant, `difference = live − balanceAt(readAt)`, skipping variants with a pending outbox row or unprocessed inbox rows:

1. New tracked variant → `opening`. Known variant missing from a complete read → `applyRemovedVariant`.
2. Difference 0 → delete its `drifts` row. Changed difference → restart `first_seen_at`.
3. Lasting ≥ 5 min and negative: fetch orders of the last 48 hours the app lacks (`GET /orders`, newest first, stop at the first older one; then `GET /orders/{id}`). If one unexplained order group, or all of them together, equals the difference, post `sale` with source `recovered:<orderId>:<variantId>`, `live_at` = the order's time.
4. Lasting ≥ 26 h → `postReading` type `unexplained`.

Before posting, re-read the variant's balance inside `withShop`. Run hourly per ready shop; shops with open drifts every 5 minutes. A shop answering 401/403 (uninstalled) is skipped until it is set up again.

- [ ] **Step 1: Write the failing tests** with an injected `now`: no drift leaves no row; a difference is hidden at 4 minutes and listed at 5; a lost webhook with a known order becomes that order's sale; with an unknown order it is fetched first; the late event then only links (balance unchanged); a difference that changes restarts the clock; at 26 h it is `unexplained`, and the event arriving afterwards leaves the balance equal to the store; a pending outbox row is skipped; a failed page read removes no variants; accepting posts the chosen reason and clears the row.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Add a randomised test** `tests/agreement.test.ts`: 300 seeded steps of sales, cancels, edits, option changes and adjustments against `fakeShop`, delivering webhooks shuffled, doubled and 5% lost. After a drift check past 26 h, every variant's `balance` equals `stockOf`. Print the seed on failure. Run it. Expected: PASS.
- [ ] **Step 6: Commit** `feat(inventory): find and explain differences with the store`.

### Task 7: Outbox and manual adjustments

**Files:** Create `src/outbox.ts`, `src/adjustments.ts`, `src/input.ts`, `tests/outbox.test.ts`, `tests/input.test.ts`. Modify `src/server.ts`

**Interfaces:**

- Produces:

```ts
// input.ts: { value } or { error }
parseQuantity(text: unknown, opts?: { allowNegative?: boolean }): { value: number } | { error: string } // whole, non-zero, ≤ 1,000,000
parsePrice(text: unknown, currency: string): { value: number | null } | { error: string }               // parseMoney; null when empty; no negatives

// outbox.ts
enqueue(tx, key, row: { id: string; variantId; delta; startTracking?; kind; detail; movementId?; userId }): Promise<void> // the same id twice: no-op
push(db, shop: ShopContext, id: string): Promise<{ status: 'done' | 'refused' | 'pending'; refusal?: 'NOT_FOUND' | 'NOT_TRACKED' | 'INSUFFICIENT_STOCK' }>
pushDue(db, shopFor: (key: ShopKey) => Promise<ShopContext>, now?: Date): Promise<number>
onDone: Record<Kind, (tx, key, row, result: { inventoryQuantity: number; updatedAt: Date }) => Promise<void>> // Part 2 adds kinds

// adjustments.ts
type AdjustReason = 'damaged' | 'lost' | 'internal_use' | 'found' | 'recount' | 'customer_return'
adjust(db, shop, input: { requestId: string; variantId; quantity: number; reason: AdjustReason; note?; userId }): Promise<PushResult>
resolveOverwrite(db, shop, movementId: string, action: 'restore' | 'keep', userId): Promise<PushResult | null>
```

- `adjustment` and `restore` rows post their movement in `onDone`, source `outbox:<id>`, `live_at` = the store's `updatedAt`. So a refusal leaves no ledger entry.
- 404/409 → `refused`. Any other failure → `pending`, retried after 5 s, 30 s, 2 min, then every 10 min. One request at a time per shop.
- `damaged`, `lost`, `internal_use` only reduce; `found`, `customer_return` only add; `recount` does both.
- `can_adjust` is false when the route is missing: a 404 **without** the store's `NOT_FOUND` for a variant known to be live. Probe once in `setUp` with `delta: 1` on the nil UUID; a store with the route answers with JSON message "Variant not found". Task 1's 404 must use exactly that message.

- [ ] **Step 1: Write the failing tests:**

```ts
test('quantities', () => {
  assert.deepEqual(parseQuantity('1,250'), { value: 1250 })
  for (const bad of ['2.5', '', 'abc', '0', '1e3', '12abc', '1,2']) assert.ok('error' in parseQuantity(bad), bad)
  assert.ok('error' in parseQuantity('-3'))
  assert.deepEqual(parseQuantity('-3', { allowNegative: true }), { value: -3 })
})
test('prices follow the currency', () => {
  assert.deepEqual(parsePrice('1,250.50', 'USD'), { value: 125050 })
  assert.deepEqual(parsePrice('550', 'PKR'), { value: 550 })
  assert.deepEqual(parsePrice('1.250', 'OMR'), { value: 1250 })
  assert.ok('error' in parsePrice('12.5', 'PKR'))
  assert.ok('error' in parsePrice('-1', 'USD'))
})
test('damage of 2: the store and the ledger both drop by 2', …)
test('the same requestId twice changes stock once', …)
test('refused below zero: nothing in the ledger, refusal INSUFFICIENT_STOCK', …)
test('an answer lost after the store applied it: the retry records it once', …) // fake applies, then throws
test('its own webhook posts nothing, before or after the answer', …)
test('restore gives back the overwritten units; keep only closes the review', …)
test('a store without the route turns adjusting off', …)
```

- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement**; `server.ts` runs `pushDue` every 5 seconds.
- [ ] **Step 4: Run.** Expected: PASS. Re-run `tests/agreement.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(inventory): change store stock safely`.

### Task 8: Overview, Stock and Settings screens

**Files:** Create `src/pages/{overview,stock,variant,settings}.tsx`, `src/routes/{overview,stock,settings}.tsx`, `tests/screens.test.ts`. Modify `src/app.tsx`, `src/text.ts`

**Interfaces:**

- Consumes: everything above.
- Produces routes, all behind `shopnex.authenticate`:
  - `GET /`: needs review (differences ≥ 5 min, overwrites, removed variants), stock changes waiting or refused
  - `GET /stock?q=&page=`: 50 per page, search on product title, variant title and SKU
  - `GET /stock/:variantId?before=`: history as in the spec's sketch, 50 per page, adjust form
  - `GET /settings`: display name, last check, "Check now"
  - `POST /api/adjust`, `/api/drifts/:variantId/accept`, `/api/movements/:id/restore`, `/api/movements/:id/keep`, `/api/check-now`, `/api/name`
- Every form that changes stock has a hidden `requestId` (a UUID made when the page is rendered).
- Actions that record a person need a display name first: without one, answer 400 "Enter your name in Settings first".

- [ ] **Step 1: Write the failing tests:** 120 variants give 3 pages; search finds a SKU; the variant page shows "Order #1042", the channel and the running balance; a bad quantity answers 400 with the parser's message; an adjustment without a name answers 400; product titles are escaped (`<script>` as a title); a variant, movement or drift of another shop answers 404; refused changes show what to do (`INSUFFICIENT_STOCK`: "The store has only N left").
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** with the UI kit from `@shopnex/app/ui`. Read the design system's `project/README.md` (linked in `AGENTS.md`) first. Tables are plain `<table>` with a small style in `layout.tsx`, scrolling sideways on narrow screens.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Look at it.** Register the app in the local store, add `INVENTORY_*` and `APP_DATABASE_URL` to `.env`, run `pnpm dev`, install it, place a test order and adjust stock. Check light, dark and a narrow window. Ask before editing `.env`.
- [ ] **Step 6: Commit** `feat(inventory): stock history and review screens`.

### Task 9: Deployment, end-to-end test, pull request

**Files:** Create `deploy/inventory/docker-compose.yml`, `.github/workflows/inventory-image.yaml`, `e2e/tests/getstore-inventory.test.ts`. Modify `.github/workflows/getstore-images.yaml` (`paths-ignore`), `apps/inventory/README.md`, `AGENTS.md` (one paragraph on the app)

- Compose: one service, image `ghcr.io/cybrosdev/getstore-inventory:${INVENTORY_VERSION:-main}`, `pull_policy: always`, networks `default` and external `dokploy-network`, `extra_hosts` as in `deploy/getstore`, env from the spec with `INVENTORY_APP_URL`, `INVENTORY_CLIENT_ID`, `INVENTORY_APP_KEY`, `APP_DATABASE_URL` required (`:?`), `PORT: 5400`.
- Workflow: push to `main` on `apps/inventory/**`, `deploy/inventory/**`, `packages/{app,app-bridge,storefront-sdk,marketplace-sdk}/**`, `modules/log/**`, `deploy/Dockerfile.app`, `scripts/bundle-app.mjs`, `pnpm-lock.yaml`, itself; plus `workflow_dispatch`. First job runs the app's typecheck and tests; then image (tags `main`, `sha-<commit>`); then Dokploy with secret `DOKPLOY_INVENTORY_COMPOSE_ID`, skipped when unset.
- `paths-ignore` gains `apps/inventory/**`, `deploy/inventory/**`, `.github/workflows/inventory-image.yaml`.

- [ ] **Step 1: Write the e2e test**, skipped unless `INVENTORY_APP_URL` is set. It drives the app over HTTP with tokens from `appService.createSessionToken`: install, sell 2 (history shows the order), cancel with restock, adjust −1, and compare with the store's stock. A second `describe`, needing only the store, runs 10 adjust-stock calls of +1 while 5 orders are placed: final stock is start + 10 − 5.
- [ ] **Step 2: Run** `pnpm dev`, then `pnpm --filter @shopnex/e2e exec tsx --env-file-if-exists=../.env --test tests/getstore-inventory.test.ts`. Expected: PASS.
- [ ] **Step 3: Build and start the image:** `docker build -f deploy/Dockerfile.app --build-arg APP=inventory -t getstore-inventory .`. Run without `APP_DATABASE_URL`: exits with the message. With it: `/shopnex/app.js` answers 200. Run `docker compose -f deploy/inventory/docker-compose.yml config`. Expected: valid.
- [ ] **Step 4: Write the README:** registering the app (App URL, scopes, no redirect URLs), environment, first deploy order (store first), database creation, backups, rollback with `INVENTORY_VERSION`.
- [ ] **Step 5: Run the full checks:** `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm modules:check`, and the upstream diff from `AGENTS.md`. Expected: only the hooks and the two generated files.
- [ ] **Step 6: Commit, open the pull request, add screenshots** (variant history, needs review, adjust form).

---

# Part 2: purchasing and cost (branch `feat/inventory-purchasing`)

### Task 10: FIFO costing

**Files:** Create `src/costing.ts`, `tests/costing.test.ts`. Modify `src/schema.ts`, `src/ledger.ts`, `drizzle/`

**Interfaces:**

- New tables: `cost_layers` (`id`, `variant_id`, `location_id`, `movement_id` unique, `quantity`, `remaining`, `total_minor` null, `remaining_minor` null, `currency`, `received_at`, `seq`), `layer_allocations` (`id`, `seq`, `movement_id`, `layer_id` null = no stock had arrived yet, `quantity`, `cost_minor` null), `cost_changes` (`layer_id`, `old_minor`, `new_minor`, `reason`, `user_id`, `at`).
- Produces:

```ts
splitCost(total: number, parts: number[]): number[] // pure; cumulative rounding; always sums to total
costVariant(tx, key, variantId, now?: Date): Promise<void>   // costs movements with costed = false, in seq order
setLayerCost(tx, key, layerId, totalMinor: number | null, by: { userId: string; reason: string }): Promise<void>
latestUnitCost(tx, key, variantId): Promise<number | null>   // newest layer with a cost, in the shop's currency
costAll(db): Promise<void>                                   // on start: every variant with uncosted movements
```

Rules:

- **Stock in** makes a layer, `total_minor` = `in_cost_minor` (null = unknown). Then waiting allocations (`layer_id` null), oldest first, take units from it.
- **Stock out** takes from layers with units left, by `received_at`, then `seq`; what is missing becomes an allocation with `layer_id` null.
- **`sale_returned`**, once linked to an order, shrinks that order's allocations for the variant, waiting ones first, then newest first, and gives the units back to their layers. Unlinked and under 10 minutes old: stop here and try again later. Older: an unknown-cost layer.
- **`correction`** of a reading that added stock changes that reading's layer: quantity by the correction, total at the same unit cost; if too few units are left, the rest is taken as normal stock out. A correction of a reading that removed stock gives units back to, or takes more through, that reading's allocations.
- **`purchase_reversed`** takes from the layer of the movement in `corrects_id`.
- After any change to a layer: `splitCost(total, [...allocation quantities by seq, remaining])` sets `cost_minor` and `remaining_minor`.
- `withShop` callers that post movements call `costVariant` for the variants they touched, before commit.

- [ ] **Step 1: Write the failing tests:**

```ts
test('parts always add up', () => {
  assert.deepEqual(splitCost(100, [1, 1, 1]), [33, 34, 33])
  assert.deepEqual(splitCost(5, [0, 2]), [0, 5])
  // 200 random cases: sum(splitCost(t, p)) === t, and every part is ≥ 0
})
test('12 sold from 10 at 500 and 10 at 600 cost 6,200', …)
test('a sale before any stock takes the cost of the next receipt', …)
test('a cancelled sale goes back to the layers it came from', …)   // 12 as above, returned: layers 10/5000 and 10/6000 again
test('one of two lines returned gives back only its quantity', …)
test('unknown cost stays unknown until it is entered, then sales get it', …)
test('a corrected cost changes past sales and is logged', …)
test('a late event before the opening keeps the opening’s unit cost', …)  // opening 8 costing 800; sale −2 late → sale costs 200, remaining 8 worth 800
test('a removed variant’s units keep their cost on that movement', …)
test('movements recorded by part 1 are costed on start, in order', …)
```

`splitCost` is `round(total × running ÷ quantity)` differences with `Math.round`, which gives `[33, 34, 33]`.

- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** and generate the migration. Extend `tests/agreement.test.ts`: per variant, layers' `remaining` minus waiting units equals the balance, and per costed layer allocation costs plus `remaining_minor` equals `total_minor`.
- [ ] **Step 4: Run** the whole suite. Expected: PASS.
- [ ] **Step 5: Commit** `feat(inventory): FIFO cost layers`.

### Task 11: Suppliers and purchase orders

**Files:** Create `src/purchasing.ts`, `src/pages/{suppliers,purchase-orders,purchase-order}.tsx`, `src/routes/{suppliers,purchase-orders}.tsx`, `tests/purchasing.test.ts`. Modify `src/schema.ts`, `src/app.tsx`, `drizzle/`

**Interfaces:**

- Tables: `suppliers` (`id`, `name`, `contact`, `notes`, `archived_at`); `purchase_orders` (`id`, `number`, `supplier_id`, `supplier_name`, `status`, `currency`, `note`, `ordered_at`, `expected_on`, `created_by`); `purchase_order_lines` (`id`, `purchase_order_id`, `position`, `variant_id`, `title`, `sku`, `quantity`, `unit_cost_minor`, `received` default 0).
- Produces:

```ts
type PoStatus = 'draft' | 'ordered' | 'partly_received' | 'received' | 'cancelled'
saveSupplier(tx, key, input: { id?; name; contact?; notes? }): Promise<Supplier>
archiveSupplier(tx, key, id): Promise<boolean>
createPurchaseOrder(tx, key, input: { requestId: string; supplierId; userId }): Promise<PurchaseOrder> // number PO-0001, PO-0002…
saveLine(tx, key, poId, input: { variantId; quantity: number; unitCostMinor: number }): Promise<void> // draft or ordered; upsert by variant; not below received
removeLine(tx, key, poId, lineId): Promise<void>     // only with nothing received
setStatus(tx, key, poId, to: 'ordered' | 'cancelled'): Promise<void>
statusOf(lines: { quantity: number; received: number }[]): PoStatus // pure, for an ordered purchase order
class PurchasingError extends Error { status: 400 | 404 | 409 }
```

- [ ] **Step 1: Write the failing tests:** numbers count up per shop and one `requestId` makes one order; ordering without lines is refused; a line of 0, 2.5 or a negative cost is refused with the parser's message; a cost of 0 is allowed (free samples); cancelling after a receipt is refused; a renamed supplier keeps its old name on past orders; an archived supplier is not offered but its orders remain; another shop's supplier or variant → 404; `statusOf` for none, some, all and over-received.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** The purchase order page adds lines one at a time: search (`GET /purchase-orders/:id?q=`) lists matching variants, each with quantity and cost fields, the cost filled in from `latestUnitCost`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(inventory): suppliers and purchase orders`.

### Task 12: Receiving and reversing

**Files:** Create `src/receiving.ts`, `src/pages/receive.tsx`, `tests/receiving.test.ts`. Modify `src/routes/purchase-orders.tsx`, `src/outbox.ts`, `src/schema.ts`, `drizzle/`

**Interfaces:**

- Tables: `receipts` (`id` = `requestId`, `purchase_order_id`, `location_id`, `received_at`, `freight_minor`, `duty_minor`, `other_minor`, `note`, `user_id`); `receipt_lines` (`id`, `receipt_id`, `purchase_order_line_id`, `variant_id`, `quantity`, `goods_minor`, `extra_minor`, `movement_id`, `reversed_at`).
- Produces:

```ts
spreadExtra(extra: number, lines: { quantity: number; goodsMinor: number }[]): number[] // pure; by value, by quantity if all are 0; sums to extra
receive(db, shop, input: { requestId: string; purchaseOrderId; lines: { lineId: string; quantity: number }[]; freightMinor; dutyMinor; otherMinor; startTracking: string[]; allowMore: boolean; note?; userId }): Promise<{ receiptId: string }>
reverseLine(db, shop, input: { requestId: string; receiptLineId: string; userId }): Promise<PushResult>
```

- `receive`, in one `withShop`: lock the purchase order; insert receipt, lines, `purchase` movements (`live_at` null, source `outbox:<outbox id>`, `in_cost_minor` = goods + extra), outbox rows and the order's `received` and status; run `costVariant`. Push after commit.
- `onDone.receipt` sets the movement's `live_at`. A refused receipt row keeps the movement, and the receipt page shows the cause with "Try again" and "Reverse". Reversing a line that never reached the store sends nothing and posts the reversal directly.
- `reverseLine` first checks that its layer is untouched, else 409 "Some of these units were already sold". It pushes `−quantity`; `onDone.reversal` posts `purchase_reversed` (`corrects_id` = the purchase) and lowers `received`.

- [ ] **Step 1: Write the failing tests:**

```ts
test('freight is split by value and adds up', () => {
  assert.deepEqual(spreadExtra(100, [{ quantity: 1, goodsMinor: 200 }, { quantity: 1, goodsMinor: 100 }]), [67, 33])
  assert.deepEqual(spreadExtra(10, [{ quantity: 1, goodsMinor: 0 }, { quantity: 3, goodsMinor: 0 }]), [3, 7])
})
test('receive 30 of 50: store +30, partly received, layer cost = goods + freight', …)
test('the same requestId twice receives once', …)
test('two people receiving the last 20 at once: the second is refused without allowMore', …)
test('more than ordered needs allowMore', …)
test('an untracked variant needs to be in startTracking', …)       // 409 naming the variant
test('the store is down: the receipt is saved, and pushed later exactly once', …)
test('a drift check while a receipt waits reports nothing', …)
test('a variant deleted meanwhile: shown as refused, and can be reversed', …)
test('reverse returns stock, cost and the order’s received count; refused once a unit is sold', …)
test('a receipt of only zero quantities is refused', …)
```

- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** The form posts flat fields `qty.<lineId>`, `track.<variantId>`, `freight`, `duty`, `other`, `allowMore`, `requestId`; empty quantity means none.
- [ ] **Step 4: Run** the whole suite. Expected: PASS.
- [ ] **Step 5: Commit** `feat(inventory): receive purchase orders with landed cost`.

### Task 13: Opening costs, cost corrections and removed variants

**Files:** Create `src/csv.ts`, `src/opening-costs.ts`, `src/pages/costs.tsx`, `src/routes/costs.tsx`, `tests/{csv,opening-costs}.test.ts`. Modify variant and settings pages, `src/adjustments.ts`

**Interfaces:**

```ts
parseCsv(text: string): string[][]       // BOM, CRLF, quotes, embedded commas and newlines; `,` or `;` found from the header
toCsv(rows: (string | number | null)[][]): string // BOM; text starting with = + - @ tab or CR gets a leading '; numbers are left alone
setUnitCosts(tx, key, rows: { sku: string; cost: string }[], userId): Promise<{ updated: number; problems: { row: number; message: string }[] }> // unknown-cost layers of that SKU
carryOver(tx, key, movementId, toVariantId, userId): Promise<{ units: number }>
writeOff(tx, key, movementId, userId): Promise<boolean>
```

- Unit cost × layer quantity becomes the layer's total. Layers that already have a cost are not changed by the import.
- `carryOver` gives the removed units' unit cost to the target's unknown-cost layers, oldest first, up to the number of units removed. A layer larger than what is left is split in two. Units carried nowhere stay under review.
- Stock coming in through an adjustment takes `latestUnitCost` unless staff type one.

- [ ] **Step 1: Write the failing tests:** CSV with a BOM, `"1,250"`, CRLF, a semicolon header and a blank last line; `toCsv` writes `'=1+1` for the text and `-5` for the number −5; the import reports row numbers for an unknown SKU, a missing cost and `abc` while saving the good rows; importing twice changes nothing the second time; carrying 5 of cost 100 to a new variant with 8 unknown units gives 5 at 100 and leaves 3 unknown; writing off closes the review; a cost correction from the variant page is listed with old, new and name.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** The CSV is pasted or read into a textarea by a small file input in `nav.js`, as `<Form>` sends JSON only. The page offers a template with SKU, product and quantity already filled in. Limit 1 MB.
- [ ] **Step 4: Run** the whole suite and `pnpm typecheck && pnpm lint`. Expected: PASS.
- [ ] **Step 5: Extend the e2e test:** order 10 at 500, receive with freight 100, sell 2, and check the variant page shows stock 8 and a unit cost of 510.
- [ ] **Step 6: Commit, open the pull request with screenshots** (purchase order, receiving, cost layers).

---

# Part 3: profit (branch `feat/inventory-reports`)

### Task 14: Profit rules and reports

**Files:** Create `src/profit.ts`, `src/reports.ts`, `tests/{profit,reports}.test.ts`

**Interfaces:**

```ts
// profit.ts, pure
lineRevenue(line: { unitPriceMinor; quantity; discountMinor }, order: { taxesIncluded: boolean; taxLines: { ratePercent: number }[] }): number // without tax
refundShare(refundedMinor: number, revenueMinor: number, totalMinor: number): number // rounded; never above revenue; 0 when the total is 0
dayRange(from: string, to: string, tz: string): { start: Date; end: Date } // whole days in tz; an unknown tz means UTC

// reports.ts
type Filter = { from: string; to: string; tz: string; currency: string; payment?: 'paid' | 'unpaid' }
type Figures = { revenueMinor; refundsMinor; costMinor; unknownUnits: number; grossProfitMinor; marginPercent: number | null }
summary(db, key, f): Promise<Figures & { lossesMinor; lossUnknownUnits; profitAfterLossesMinor; currencies: string[] }>
byOrder(db, key, f, page): Promise<(Figures & { orderId; number; channelName; placedAt })[]>
byChannel(db, key, f): Promise<(Figures & { channelId; channelName })[]>
byProduct(db, key, f, page): Promise<(Omit<Figures, 'refundsMinor'> & { productId; title; units: number })[]> // before refunds
stockValue(db, key): Promise<{ currency; valueMinor; unknownUnits; removed: { valueMinor; units }; rows: { variantId; title; sku; quantity; valueMinor; unknownUnits }[] }>
allMovements(db, key, f, page): Promise<MovementRow[]>
```

- `paid` is `financial_status` in `paid`, `partially_refunded`, `refunded`; the rest is `unpaid`.
- An order's cost is its sale movements' allocations. Its lines with no sale movement count as `unknownUnits`.
- `byProduct` splits a variant's cost over that order's lines by quantity with `splitCost`.
- Losses, by `recorded_at`: allocations of `damaged`, `lost`, `internal_use`, stock removed by `recount` and `unexplained`, written-off removals (by the date written off, so add `resolved_at` to `movements`), and sales of cancelled orders not restocked (by `cancelled_at`).
- A `store_edit` that removes stock is neither profit nor loss; the summary shows its cost as "Removed by store edits" so it is not hidden: add `editsMinor` to `summary`.

- [ ] **Step 1: Write the failing tests:**

```ts
test('revenue leaves out included tax', () => {
  const line = { unitPriceMinor: 1180, quantity: 2, discountMinor: 0 }
  assert.equal(lineRevenue(line, { taxesIncluded: true, taxLines: [{ ratePercent: 18 }] }), 2000)
  assert.equal(lineRevenue(line, { taxesIncluded: false, taxLines: [{ ratePercent: 18 }] }), 2360)
})
test('a full refund brings revenue to zero, half to half', () => {
  assert.equal(refundShare(2560, 2000, 2560), 2000)
  assert.equal(refundShare(1280, 2000, 2560), 1000)
})
test('01:00 in Karachi is that day in Karachi', () => {
  const { start, end } = dayRange('2026-12-22', '2026-12-22', 'Asia/Karachi')
  assert.equal(start.toISOString(), '2026-12-21T19:00:00.000Z')
  assert.equal(end.toISOString(), '2026-12-22T19:00:00.000Z')
})
test('days when the clock changes are 23 or 25 hours', …)          // Europe/London, 2026-03-29
test('cancelled orders leave profit; not restocked, their cost is a loss', …)
test('unpaid orders count, and the filter separates them', …)
test('unknown cost is counted in units, and margin says so', …)
test('orders, channels and the summary add up to the same totals', …) // seeded random data
test('product costs add up to order costs', …)
test('two currencies are never added together', …)
test('stock value equals remaining layers; removed variants are apart', …)
```

- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** After a currency change, layers in the old currency count as unknown in `stockValue` until `setUnitCosts` gives a cost in the new one: that keeps the used part in the old currency and moves the remaining units to a new layer.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(inventory): profit and stock value`.

### Task 15: Reports screen, exports, release

**Files:** Create `src/pages/reports.tsx`, `src/routes/reports.tsx`, `tests/exports.test.ts`. Modify `src/pages/{overview,variant}.tsx`, `apps/inventory/README.md`

- Routes: `GET /reports?view=orders|products|channels|value|movements&from=&to=&payment=&currency=&page=`; `GET /export/:view.csv` with the same query, streaming all pages. Default range: the last 30 days. Overview gains stock value, and profit and losses of the last 30 days.
- CSV amounts are plain major units (`moneyAmount`) with a currency column, and dates `YYYY-MM-DD HH:mm` in `tz`.

- [ ] **Step 1: Write the failing tests:** the export has every row of a 3-page report; a product named `=HYPERLINK("x")` is written as text; `from` after `to` answers 400; figures with unknown cost show "cost unknown for N units"; product figures carry the label "before refunds"; an export without a session answers 401.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** For charts, if any are added, follow the dataviz skill; tables are enough for version 1.
- [ ] **Step 4: Run** the whole suite. Expected: PASS.
- [ ] **Step 5: Extend the e2e test:** after Task 13's flow, the order's report row shows revenue − 1,020 of cost.
- [ ] **Step 6: Run the full checks** from Task 9 Step 5, then load 5,000 variants and 20,000 orders with a throwaway script and open every screen. Expected: each loads in under 2 seconds; add an index where one does not.
- [ ] **Step 7: Commit, open the pull request with screenshots** (profit by order, by product, stock value).
