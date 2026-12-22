# Inventory (a bundled app)

A stock ledger for ShopNex, built on `@shopnex/app`. It runs as its own service with its own database.

What it does:

- The store owns the live stock. This app keeps every change as a line in a history (sales, returns, receipts, adjustments).
- It follows the store's orders and product changes, and checks now and then that its count matches the store's.
- On an item's page you see its history, and you can add or take away units with a reason. The change goes to the store first.
- Anything that does not add up (for example a stock edit made in the store) is listed for review.
- It stores no customer data: no names, emails, phones or addresses.

**Run exactly one copy.** Its queue and timers are in memory, so two copies would repeat each other's work. A deploy must
stop the old container before it starts the new one (a Compose redeploy does).

## Register it

In the store's admin: Apps → Register app.

- App URL: the public https address of this app (the same value as `INVENTORY_APP_URL`).
- Scopes: `write_products`, `read_orders`, `read_publications`.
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
3. Register the app (above), then set the variables in Dokploy: Compose Path `./deploy/inventory/docker-compose.yml`.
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

```sh
INVENTORY_APP_URL=http://localhost:5400 APP_DATABASE_URL=pglite:.data/inventory pnpm dev
```

`pglite:<folder>` keeps the database in a folder, with no Postgres. Set `INVENTORY_APP_URL` in the root `.env` and
`pnpm dev` starts the app with the store.

```sh
pnpm --filter @shopnex/inventory test
pnpm --filter @shopnex/inventory generate   # after changing src/schema.ts
```
