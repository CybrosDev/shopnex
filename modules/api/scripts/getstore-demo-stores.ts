// Creates GetStore's four demo stores (sports, fashion, tech, home), each at its own address with its own theme.
//   pnpm --filter @shopnex/api exec tsx --env-file-if-exists=../../.env scripts/getstore-demo-stores.ts --owner you@example.com
//
//   --owner <email>    the account that owns the stores; it must exist
//   --only <address>   just this store, e.g. demo-tech
//   --rebuild          DELETES the store with everything in it, orders included, and makes it again
//
// Stores that exist are left alone without --rebuild. Needs TENANCY_MODE=multi to be visited. On the live server each address
// also needs its DNS record: the Platform page shows which ones wait for it.
import { parseArgs } from 'node:util'
import { eq } from 'drizzle-orm'
import { user } from '@shopnex/core/schema'
import { db } from '@shopnex/db'
import { DEMO_STORES } from './lib/getstore-demo-data'
import { createDemoStore } from './lib/getstore-demo-stores'

const { owner, only, rebuild } = parseArgs({
  options: { owner: { type: 'string' }, only: { type: 'string' }, rebuild: { type: 'boolean', default: false } },
}).values

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

if (!owner) fail('Say who owns the stores: --owner you@example.com')
const stores = DEMO_STORES.filter((store) => !only || store.slug === only)
if (!stores.length) fail(`No demo store "${only}". There are: ${DEMO_STORES.map((s) => s.slug).join(', ')}`)
const [account] = await db.select({ id: user.id }).from(user).where(eq(user.email, owner.toLowerCase()))
if (!account) fail(`Nobody has the address ${owner}`)

for (const store of stores) {
  const result = await createDemoStore(store, account.id, rebuild)
  console.log(`${store.slug} (${store.name}): ${result === 'exists' ? 'already there, left alone' : result}`)
}
process.exit(0)
