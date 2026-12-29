// GetStore's own database objects, added after upstream's migrations. They are not in upstream's migrations folder because
// Drizzle only applies migrations newer than the last one applied: an upstream migration made before ours but merged after
// it would be skipped without an error. The names start with getstore_ so upstream can never add the same ones.
//
// It runs at every start, so every statement must be safe to repeat. The SQL is here and not in files because the packaged
// build ships only upstream's folder.
import { sql } from 'drizzle-orm'
import type { Db } from '../index'

const STATEMENTS = [
  // Two-factor login: modules/auth/src/getstore/two-factor.ts
  sql`alter table "user" add column if not exists getstore_two_factor_enabled boolean not null default false`,
  sql`create table if not exists getstore_two_factor (
    id text primary key,
    user_id text not null unique references "user"(id) on delete cascade,
    secret text not null,
    backup_codes text not null,
    verified boolean not null default false,
    failed_verification_count integer not null default 0,
    locked_until timestamp
  )`,
  // Addresses a shop had before: modules/tenancy/src/getstore/shop-address.ts
  sql`create table if not exists getstore_old_shop_address (
    slug text primary key,
    shop_id text not null references shops(id) on delete cascade,
    created_at timestamp not null default now()
  )`,
  // The owner may choose the address once. Shops that exist when this is added get false (only a super admin changes theirs);
  // the new default then gives every later shop true.
  sql`alter table shops add column if not exists getstore_may_choose_address boolean not null default false`,
  sql`alter table shops alter column getstore_may_choose_address set default true`,
]

let added: Promise<void> | undefined

export function addGetstoreTables(db: Pick<Db, 'transaction'>) {
  return (added ??= db
    .transaction(async (tx) => {
      // Two servers starting together: the second waits, then finds everything in place
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('getstore_tables'))`)
      for (const statement of STATEMENTS) await tx.execute(statement)
    })
    .catch((error: unknown) => {
      // The database may only be starting: the next request tries again
      added = undefined
      throw error
    }))
}
