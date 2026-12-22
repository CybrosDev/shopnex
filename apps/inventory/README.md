# Inventory (a bundled app)

A stock ledger for ShopNex, built on `@shopnex/app`. It runs as its own service with its own database.

What it does:

- The store owns the live stock. This app keeps every change as a line in a history (sales, returns, receipts, adjustments).
- It follows the store's orders and product changes, and checks now and then that its count matches the store's.
- On an item's page you see its history, and you can add or take away units with a reason. The change goes to the store first.
- Anything that does not add up (for example a stock edit made in the store) is listed for review.
- It keeps what the stock cost, first in, first out. Settings, Opening costs takes the cost of stock you already had, by hand or
  as CSV. A cost can be corrected on the item's page.
- Reports shows profit by order, product and channel, what the stock is worth and every change of stock, for any dates. Every
  report, and the history of an item, can be saved as CSV.
- It stores no customer data: no names, emails, phones or addresses.

**Run exactly one copy.** Its queue and timers are in memory, so two copies would repeat each other's work. A deploy must
stop the old container before it starts the new one (a Compose redeploy does).

## What the reports count

- Revenue is what the products brought in: without shipping, and without tax. Gross profit is revenue minus refunds and what the
  units cost, first in, first out. Stock losses (damaged, lost, used, unexplained, written off, cancelled without restock) are
  apart, below it. Losses and stock put back are left out when only paid or unpaid orders are shown.
- Units that customers returned, or that were found or counted again, are "Put back in stock". What they cost is added to the
  profit after losses, as a sale or a loss took it before. Restocked units of cancelled orders are not in it: they lower the
  cost of the sale itself.
- Orders count on the day they were placed, also for their refunds. Unpaid orders count, cancelled ones do not. Orders placed
  before the app was installed are never counted: their cost is not known.
- Product figures are before refunds, because the store does not say which product a refund was for.
- A figure that misses costs says for how many units. It never takes an unknown cost for zero: enter the cost, and the figure follows.
- One currency at a time. Stock with a cost in an earlier currency counts as cost unknown until its cost is entered again.
- Sales channels have names only with the permission `read_publications`. Without it they show as "Unknown channel".
- Removed items that are not settled yet are shown next to the stock value, not in its rows or its CSV.

A CSV has the same rows as the report on screen, but all pages of them. Amounts are plain numbers with their currency in a
column, dates are in the time zone of your browser, and an unknown cost is an empty cell.

## Register it

In the store's admin: Apps → Register app.

- App URL: the public https address of this app (the same value as `INVENTORY_APP_URL`).
- Permissions: Products "Read and write", Orders "Read" (`write_products`, `read_orders`).
  Optional: `read_publications` shows the sales channel next to an order. The form does not offer it, only the API does.
- Redirect URLs: none.

Registering gives a client id and a private key. They are `INVENTORY_CLIENT_ID` and `INVENTORY_APP_KEY`.

## Environment

| Variable               | Meaning                                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------ |
| `INVENTORY_APP_URL`    | Public address of the app, e.g. `https://inventory.example.com` (default `http://localhost:5400`)      |
| `INVENTORY_CLIENT_ID`  | From the registration                                                                                  |
| `INVENTORY_APP_KEY`    | The private key from the registration (`snxk_...`). Keep it secret                                     |
| `APP_DATABASE_URL`     | A Postgres database of its own, e.g. `postgres://inventory:<password>@<host>:5432/inventory`. Required |
| `PORT`                 | Default 5400                                                                                           |
| `SHOPNEX_INTERNAL_URL` | Optional: the store's address on a shared Docker network, e.g. `http://shopnex:3000`                   |

The app refuses to start without `APP_DATABASE_URL`. It never uses the store's `DATABASE_URL`.

## First deploy

1. Deploy the store first. The app needs its adjust-stock route; without it the app shows history but turns receiving and
   adjusting off.
2. Create the database and its user in Postgres, empty (the app creates its tables when it starts):
   `CREATE USER inventory PASSWORD '<password>'; CREATE DATABASE inventory OWNER inventory;`
   Postgres must accept connections from containers: listen on the Docker gateway and allow them in `pg_hba.conf`, as the
   header of `deploy/getstore/docker-compose.dokploy.yml` explains.
3. Register the app (above). In Dokploy, create a Compose service from this repo with Compose Path
   `./deploy/inventory/docker-compose.yml`, and set the variables. Then add a domain for the service `inventory`, port
   5400, with HTTPS. It must be the address in `INVENTORY_APP_URL`.
   The server must be able to pull the image, and a new GHCR package may be private: make the package public, or add
   registry credentials for `ghcr.io` in Dokploy.
4. Deploy. Open the app from Apps in the admin and install it for the shop. The first read of a large shop takes a while.

The image is `ghcr.io/cybrosdev/getstore-inventory`, built from `main` by `.github/workflows/inventory-image.yaml`. The
redeploy step runs only when the repo secret `DOKPLOY_INVENTORY_COMPOSE_ID` is set (with `DOKPLOY_URL` and
`DOKPLOY_API_KEY`).

## Backups

Its database holds the history and costs, and the store cannot rebuild them. Back it up on its own, like the store's: for
example `pg_dump -Fc inventory > inventory-$(date +%F).dump` every night, kept off the server.

## Roll back

Set `INVENTORY_VERSION=sha-<commit>` (the build to go back to; every build is tagged) and redeploy. Remove the variable to
follow `main` again. New migrations are not undone: restore the backup too if a migration must be reverted.

## Try it locally

Register the app in your local store first (above), with the App URL `http://localhost:5400`: the app also needs
`INVENTORY_CLIENT_ID` and `INVENTORY_APP_KEY`. Put them in the root `.env`, then:

```sh
INVENTORY_APP_URL=http://localhost:5400 APP_DATABASE_URL=pglite:.data/inventory pnpm dev
```

`pglite:<folder>` keeps the database in a folder, with no Postgres. Set `INVENTORY_APP_URL` in the root `.env` and
`pnpm dev` starts the app with the store.

```sh
pnpm --filter @shopnex/inventory test
pnpm --filter @shopnex/inventory generate   # after changing src/schema.ts
```
