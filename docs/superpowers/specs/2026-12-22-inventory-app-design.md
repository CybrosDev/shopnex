# Inventory app: design

Status: draft, waiting for approval. Nothing is built.

## Why

GetStore holds one stock number per variant. It cannot say how much stock was added, at what price, from whom, or where
it was sold. Merchants need that history, the cost of what they sold, and the resulting profit.

## Goals

1. Every stock change is recorded: quantity, reason, time, person or order behind it.
2. Every purchase is recorded: supplier, quantity, unit cost, extra costs such as freight and duty.
3. Every sale of tracked stock traces to its order, its sales channel and the purchases it consumed (FIFO).
4. Reports show cost of goods, margin and stock value.
5. The app lives in this repo, and builds, deploys and fails independently of the store.

## Non-goals for version 1

- Low-stock alerts, reorder points, count sessions, customer and supplier return documents (the next version).
- Several locations in the UI, transfers, batch or expiry dates, serial numbers, barcode scanning.
- Purchase orders in a foreign currency. Costs are typed in the shop's currency.
- Accounting: journals, period closing, supplier payments.
- Profit on orders placed before the app was installed.

## Must never happen

- The app slows down or blocks checkout, or causes overselling.
- A retry counts a sale or a receipt twice.
- An unexplained difference is hidden. It is always shown as such.
- One shop sees another shop's data.

## Approaches considered

| Approach                                        | Trade-off                                                                                            |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Module inside the store, with database triggers | Exact and immediate, but needs more upstream hooks and ships with the store                          |
| Editing upstream's stock code                   | Simplest to follow, but causes merge conflicts and breaks "override, never modify"                   |
| **Separate app in this repo (chosen)**          | Independent and optional per shop. History arrives by webhook, so it can lag and needs a drift check |

The app is one service. Receiving goods updates the purchase order, ledger and cost layers in one database transaction;
splitting them across services would lose that.

## Overview

```
GetStore store                                  Inventory app (own container, domain, database)
  live stock number  ── webhooks (signed) ──▶     inbox ─▶ ledger ─▶ FIFO cost layers ─▶ reports
  products, orders   ◀── Admin API ─────────      suppliers, purchase orders, adjustments
  adjust-stock route ◀── +/- N, idempotent ─      outbox
```

- The store owns the **live stock number** and prevents overselling. The app never decides whether something can be sold.
- The app owns **history, cost and purchasing**.

### Layout

```
apps/inventory/                         package @shopnex/inventory: src, drizzle, tests
deploy/inventory/docker-compose.yml     its own Dokploy service
.github/workflows/inventory-image.yaml  its own build and deploy
modules/api/src/getstore/adjust-stock.ts  the one new store route
```

It follows `apps/reviews`: Hono, `@shopnex/app` (sign-in, Admin API client, webhook checks, UI kit), Drizzle and
`openAppDatabase`. It imports only the public `@shopnex/*` packages, which lint enforces.

## Store change: the adjust-stock route

`POST /api/v1/admin/variants/{variantId}/adjust-stock`

- **Who:** an app's own token with `write_products`. Other tokens and staff sessions are refused.
- **Input:** `adjustmentId` (UUID), `delta` (non-zero integer), `startTracking` (boolean, default false).
- **Output:** `inventoryQuantity` after the change, `applied` (false when this id was already applied),
  and `updatedAt` (the store's time of the change).

Rules, all in one transaction:

1. Changes stock with a single conditional `UPDATE` by `delta`, so it cannot overwrite a sale happening at the same time.
2. Refuses a change that would take stock below zero, returning the current quantity.
3. For a variant without tracking: refuses, unless `startTracking` is true, which counts from 0.
4. Applies each `adjustmentId` once. The last 500 ids per installation are kept under one reserved key in the existing
   `app_data` table, locked while in use. This avoids a new table, and so a clash with upstream's migration history.
   The app retries one adjustment at a time per shop, so 500 is ample.
5. Emits `inventory.updated` with reason `edit`, plus an extra `adjustmentId` field so the app recognises its own change.
   Upstream's event schema and reasons stay unchanged.

### Upstream files touched

| File                                | Change                                                                 |
| ----------------------------------- | ---------------------------------------------------------------------- |
| `modules/api/src/router.ts`         | Hook: an import and one entry. Add it to the hook table in `AGENTS.md` |
| `packages/app/src/admin-api.gen.ts` | Generated from the router. CI fails if it is not regenerated           |
| `pnpm-lock.yaml`                    | Generated: a new workspace package                                     |

After an upstream merge, regenerate the last two rather than resolving them by hand.

## Data model

Postgres schema `app_inventory` in the app's own database. Every table has `instance` and `shop_id`, and every query
filters on both. Money is integer minor units. Quantities are integers.

| Table                                     | Holds                                                                                              |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `shops`                                   | Currency, install time, sync state, whether opening costs are done                                 |
| `users`                                   | Store user id and the display name typed in the app                                                |
| `locations`                               | One row, "Main", per shop. Ledger entries, layers and receipts point at it                         |
| `variants`                                | Copy of product title, variant title, SKU, last seen live quantity, tracked or not, deleted or not |
| `suppliers`                               | Name, contact, notes, archived                                                                     |
| `purchase_orders`, `purchase_order_lines` | Number, supplier, status, dates; variant, quantity ordered, unit cost                              |
| `receipts`, `receipt_lines`               | What arrived and when, extra costs, quantity per line                                              |
| `movements`                               | The ledger. Only ever added to                                                                     |
| `cost_layers`                             | Units that came in together: quantity, remaining, total cost (null when unknown), source movement  |
| `layer_allocations`                       | Which layer each outgoing movement consumed, and how many units                                    |
| `cost_changes`                            | Every correction to a layer's cost: old, new, who, when                                            |
| `orders`, `order_lines`                   | Order id, number, channel, date, status and amounts needed for margin. **No customer data**        |
| `inbox`                                   | Webhooks received, unique by `webhook-id`                                                          |
| `outbox`                                  | Stock adjustments waiting to reach the store                                                       |

A movement has: variant, location, quantity (+/-), type, note, occurred at, recorded at, user or order, and its source.
A unique key on the source makes a repeated event harmless. Variants, orders and suppliers are copied as text where
shown, so history survives deletion in the store.

**Movement types:** opening, purchase, sale, cancelled sale returned, damaged, lost, internal use, found, recount,
customer return, purchase reversed, store edit, variant removed, correction, unexplained.

A mistake is fixed with a reversing movement, never by editing or deleting one.

## How it works

### Install

1. Subscribe to `order.created`, `order.paid`, `order.cancelled`, `order.refunded`, `inventory.updated`, `product.created`,
   `product.updated` and `product.deleted`.
2. Read all products through the Admin API and record each tracked variant's quantity as its opening balance.
3. Ask the merchant for a unit cost for the opening stock, typed in or uploaded as CSV (SKU, cost). Until then the cost
   is unknown, and reports say so instead of assuming zero.

Both the install call and the first page load run the setup, as either can be missed. It is safe to run twice.
After a reinstall, subscriptions are made again and any difference is recorded as unexplained, noted "while uninstalled".

### Sales

The store sends two events in one transaction: `inventory.updated` (exact quantity, no order) and `order.created`
(the order, but not whether stock was tracked). The app needs both:

1. `inventory.updated` with reason `order` creates the sale movement and consumes cost layers.
2. It is matched to an order line total with the same variant and quantity, using the closest event timestamp within
   10 seconds. An order event never matches a stock event after it, as the store sends the stock event first. The
   timestamps are set when the event happens and do not change on retries.
3. Either event may arrive first. An unmatched one waits and is matched when the other arrives.

Two orders for the same variant and quantity in the same moment could be swapped. Quantities, total cost and channel
totals stay right except when the two orders are from different channels.

An order for an untracked variant has no stock event, so it makes no movement. It appears in reports as "cost unknown".

### Cancellations and refunds

- **Cancelled and restocked:** the store restocks once per order **line**, while it sells once per variant. So each
  `inventory.updated` with reason `restock` is matched to one line of an `order.cancelled`, by variant, quantity and
  closest time. The units return to the layers they came from, at their original cost.
- **Cancelled without restock:** revenue is removed and the cost is reported under stock losses.
- **Refunded:** the store does not change stock. The refund reduces the order's revenue. If goods come back, staff
  record a "customer return" adjustment.

### Purchasing and receiving

Purchase order status: draft → ordered → partly received → received, or cancelled (only if nothing was received).

1. Staff enter the quantity received per line. More or fewer than ordered is allowed; more asks for confirmation.
2. Extra costs (freight, duty, other) are split across the lines by value, or by quantity when all lines cost nothing.
   Rounding remainders go to the last line, so the parts always add up to the total.
3. In one transaction the app saves the receipt, movements, cost layers and an outbox row per variant.
4. A worker sends each outbox row to the store and retries until it is applied. The receipt shows "Updating store stock"
   until then. A refusal (such as a deleted variant) is shown with what to do.

Receiving an untracked variant asks first whether to start tracking it, as that makes it able to sell out.

To undo a receipt, staff reverse it line by line. This is refused if its units have been sold or the store has too few left.

### Adjustments

Staff pick a variant, a quantity change, and a required reason. Stock coming in takes the variant's latest known cost,
which staff can change. Adjustments that reduce stock are applied in the store first and recorded only if accepted, so
the ledger never shows a removal that the store refused. A crash between the two is recovered by repeating the same
`adjustmentId`.

### Store edits

`inventory.updated` with reason `edit` and no `adjustmentId` was made in the product page, the API or another app. It
becomes a "store edit" movement. Turning tracking off closes the balance to zero with a note; turning it on starts a new
opening balance.

**Edits that undo other changes.** The store's variant form sends the stock number it loaded on every save, even when
only the price changed. A receipt or sale that lands while the form is open is then undone. When an edit puts stock back
to what it was before movements of the last 24 hours, the app flags it under "Needs review" as a possible overwrite, with
"Restore" (sends the difference to the store) and "Keep". The quantity in an edit is worked out from the stock after it,
not from the event's `change`, which can be wrong when two changes happen at once.

### Deleted and replaced variants

Changing a product's options can delete variants and create new ones, without stock and with new ids. When a variant
with units left disappears, its ledger closes with a "variant removed" movement and its units and cost appear under
"Needs review". Staff choose:

- **Carry the cost over** to another variant: its units without a cost take this one. Live stock is not changed.
- **Write off:** the cost goes to stock losses.

Until then it is left out of stock value and shown separately.

### Drift check

Some store changes send no stock event: saving product options, creating or importing products, and a webhook that
failed all its retries (about 25 hours). Every hour, and on demand, the app compares live stock with the ledger, leaving
out outbox rows still in progress and events waiting in the inbox.

1. A new product or variant with stock is recorded as an opening balance.
2. If an order without a stock event explains the difference, it is recorded as that order's sale. Recent orders the app
   never heard of are fetched from the Admin API first.
3. Any other difference that lasts 5 minutes (so not a webhook in transit) is shown on the Overview as "Needs review". Staff can accept it with a reason.
4. If nobody does, and it has not changed for 26 hours (longer than webhook retries), it is recorded as "unexplained".

**Late events never count twice.** Every entry made from a reading of live stock (an opening balance or any repair
above) stores the time of that reading. An event that happened before it, but arrives after it, is already included in
the number. The app then records the real movement together with an equal and opposite correction to that entry, so the
history improves and the balance stays the same. If the entry was already a recovered sale of the same order, the event is
only linked to it. The same rule covers a sale made while the products are being read at install. Times are the store's,
not the app's; a small misjudgement at the edge shows up as a difference at the next check.

## Costing

- FIFO by the date received, then by the order recorded. This is a costing rule, not proof of which physical item left.
- A layer stores its **total** cost. Units take their share so that the parts add up exactly to the total.
- A sale that arrives when no layer has units left is kept as uncosted, and takes its cost from the next stock that
  comes in.
- A late sale takes the oldest units left when it is processed. Earlier sales are not recalculated.
- Correcting a layer's cost (a late freight bill) changes the profit of sales already made from it. The change is
  logged with old value, new value and person.

### Profit

- Revenue per line = unit price × quantity − its discount, without tax. When prices include tax, the tax is taken out
  using the order's tax rates. Shipping is left out.
- Gross profit = revenue − cost of the units consumed. Margin = gross profit ÷ revenue.
- Report days follow the time zone of the person's browser.
- Dates use the order date, for refunds too, so an order's profit stays in one place.
- Every order that is not cancelled counts, paid or not, so cash-on-delivery sales are included. A filter shows paid or
  unpaid orders only.
- Refunds may include tax and shipping. Only the product share is subtracted: refund × (product revenue ÷ order total),
  so a full refund brings revenue to exactly zero.
- Stock losses (damaged, lost, internal use, unexplained, written off, cancelled without restock) are a separate line
  below gross profit, by the date they were recorded. Gross profit − stock losses = profit after losses.
- Refunds are shown per order and in totals. The store does not say which product a refund was for, so product figures
  are before refunds, and labelled that way.
- Any figure that includes unknown costs is marked, with the number of units affected.
- Layers and orders keep the currency they were made in. If the shop changes currency, reports show one currency at a
  time and never mix them, and remaining stock counts as "cost unknown" until its cost is entered in the new currency.

## Screens

One embedded app with tabs, using the store's UI kit:

```
Inventory
[Overview] [Stock] [Purchase orders] [Suppliers] [Reports] [Settings]

Stock > Blue T-shirt / M                                   [Adjust] [Export CSV]
On hand 48   Average unit cost Rs 540   Stock value Rs 25,920

Date     Type        Qty   Balance   Unit cost   Source
22 Dec   Sale         -2        48      Rs 500   Order #1042 · Online Store
21 Dec   Purchase    +30        50      Rs 550   PO-0007 · Karachi Textiles
20 Dec   Damaged      -1        20      Rs 500   Ayesha: "torn in storage"
```

- **Overview:** stock value, last 30 days' profit and losses, needs review, failed store updates, items without a cost.
- **Stock:** search by product or SKU; per variant the ledger and its remaining cost layers.
- **Purchase orders:** list by status, edit, receive.
- **Reports:** profit by order, product and channel; stock value now; all movements. Date range and CSV export.
- **Settings:** opening costs, display name.

The text is English first, kept in one file so Urdu and right-to-left can follow.

## Access

- Only shop owners, shop admins and super admins can open apps in the store, so only they see costs and receive stock.
  Warehouse staff with a lower role cannot use version 1.
- The store does not tell apps staff names. Each person types a display name once; the ledger also keeps the user id.
- Scopes: `write_products`, `read_orders`, `read_publications` (channel names).

## Deployment

- **Registered** in Admin → Apps → Register app, which gives the client id and key. No upstream change.
- **Environment:** `INVENTORY_APP_URL`, `INVENTORY_CLIENT_ID`, `INVENTORY_APP_KEY`, `APP_DATABASE_URL`, `PORT`. It does
  not fall back to the store's `DATABASE_URL`: it refuses to start without `APP_DATABASE_URL`. `SHOPNEX_INTERNAL_URL` is
  optional, for when both run on one Docker network.
- **Image:** `ghcr.io/cybrosdev/getstore-inventory`, from the existing `deploy/Dockerfile.app`.
- **Workflow:** runs on `main` for changes in `apps/inventory`, `deploy/inventory`, the shared packages it uses, the
  Dockerfile, bundler or lockfile. It has its own Dokploy id secret. `getstore-images.yaml` ignores changes that are only
  in `apps/inventory` or `deploy/inventory`.
- **Order of release:** the store with the adjust-stock route first, then the app. Without the route, the app shows
  history but turns receiving and adjusting off with an explanation.
- **Backups:** its database needs its own backup.
- **Local:** `pnpm dev` starts it when `INVENTORY_APP_URL` is set in `.env`.

## Failure behaviour

| Failure                                       | Result                                                                                                      |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| App down                                      | The store keeps selling. Webhooks retry for about 25 hours, then the drift check recovers                   |
| Store down                                    | Receipts are saved and wait in the outbox. Adjustments that reduce stock show an error and are not recorded |
| Same webhook twice                            | Ignored through the inbox                                                                                   |
| Webhook handler crashes                       | The event is already in the inbox and is processed again                                                    |
| Two people receive one purchase order at once | The purchase order row is locked; the second sees updated quantities                                        |

## Testing

- **Ledger and FIFO** (embedded database): split layers, returns to original layers, late and uncosted sales, rounding
  that adds up exactly, cost corrections, and a randomised run checking that movements, layers and balances always agree.
- **Events:** duplicates, either order of arrival, one variant on two lines (one sale event, two restock events), cancel
  with and without restock, and late events after an opening balance, a recovered sale and an accepted difference.
- **Store edits:** a stale form save after a receipt is flagged and can be restored; a replaced variant keeps its cost.
- **Store route:** repeat of an id, below zero, untracked, wrong shop, staff session refused, and a receipt racing a sale.
- **End to end:** receive a purchase order, sell, cancel, and check store stock, ledger and profit.
- **Isolation:** every query with a second shop's data present.

## Delivery

Three pull requests to `CybrosDev/shopnex`, each usable on its own:

1. Adjust-stock route, app skeleton, deployment, sync, ledger, drift check, Stock screen and adjustments.
2. Suppliers, purchase orders, receiving, cost layers, opening costs, carrying cost over from removed variants.
3. Profit, stock value, exports.

Those with screens include screenshots, as `CLAUDE.md` requires. In pull request 1, movements are recorded without cost;
pull request 2 builds layers for them from the ledger.

## Calls made here, open to correction

- Costs are typed in the shop's currency, with no exchange rates.
- Cost corrections change past profit figures, with a log.
- An unexplained difference is recorded automatically after 26 hours.
- Owners and admins only in version 1.
- Unpaid orders count towards profit until cancelled.
- Stock losses are shown separately from gross profit.

## Related, not part of this

The store's variant form and options dialog both write back the stock number they loaded, so a sale or receipt made in
between can be lost. The app flags this but cannot prevent it. The fix is in upstream's product code: send stock only when
it was changed, and take the difference rather than the total. Best offered to upstream as a bug fix.

## Left to the builder

Column names and indexes, file split inside the app, worker intervals, table paging, wording of messages.
