# Inventory (a bundled app)

A stock ledger for ShopNex, built on `@shopnex/app`. The store owns live stock; this app keeps every change, what the
stock cost and where it went. It runs as its own service with its own database.

Env: `INVENTORY_APP_URL` (default `http://localhost:5400`), `INVENTORY_CLIENT_ID`, `INVENTORY_APP_KEY`, `APP_DATABASE_URL`
(required: it never uses the store's `DATABASE_URL`), `PORT`. Scopes: `write_products`, `read_orders`, `read_publications`.

```sh
pnpm --filter @shopnex/inventory test
pnpm --filter @shopnex/inventory generate   # after changing src/schema.ts
```
