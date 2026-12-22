// The app's schema on the embedded database (PostgreSQL in WebAssembly), created by the committed migration, as in production.
import { sql } from 'drizzle-orm'
import { openAppDatabase } from '@shopnex/app/store'
import { migrationsFolder } from '../src/migrations'
import { SCHEMA } from '../src/schema'

// Some tests make things fail. LOG_LEVEL=error shows what was logged
process.env.LOG_LEVEL ??= 'silent'

export async function testDatabase() {
  const database = await openAppDatabase({ databaseUrl: 'pglite:memory', schema: SCHEMA })
  await database.migrate(migrationsFolder())
  return {
    db: database.db,
    /** Empty every table, for a test that wants a clean start */
    reset: async () =>
      void (await database.db.execute(sql`
        do $$ declare t text; begin
          for t in select tablename from pg_tables where schemaname = '${sql.raw(SCHEMA)}' and left(tablename, 2) <> '__' loop
            execute format('truncate table %I.%I restart identity cascade', '${sql.raw(SCHEMA)}', t);
          end loop;
        end $$`)),
    close: () => database.close(),
  }
}
