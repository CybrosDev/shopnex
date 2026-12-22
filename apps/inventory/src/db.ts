import { and, eq } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import { locations, shops } from './schema'

export type ShopKey = { instance: string; shopId: string }
export type Db = NodePgDatabase
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]
export type ShopRow = typeof shops.$inferSelect

/**
 * Runs `fn` in a transaction that holds the shop's row `FOR UPDATE`, so one shop's ledger changes run one after another.
 * Creates the shop and its "Main" location when they are missing. All ledger writes go through here.
 */
export async function withShop<T>(db: Db, key: ShopKey, fn: (tx: Tx, shop: ShopRow) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.insert(shops).values(key).onConflictDoNothing()
    const [shop] = await tx
      .select()
      .from(shops)
      .where(and(eq(shops.instance, key.instance), eq(shops.shopId, key.shopId)))
      .for('update')
    // The unique index on the default location makes a repeat do nothing
    await tx
      .insert(locations)
      .values({ ...key, name: 'Main', isDefault: true })
      .onConflictDoNothing()
    return fn(tx, shop!)
  })
}
