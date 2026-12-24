// An assistant holds its API token sealed: the bare one also opens the Admin API, past the tools and their confirm step
import { auth, isSuperAdmin } from '@shopnex/auth'
import { decryptSecret, encryptSecret } from '@shopnex/db/secrets'
import { resolveAdminShop, resolveApiToken } from '@shopnex/tenancy'
import { isShopManager } from '@/lib/admin-access'

export const sealToken = encryptSecret

const TAG_BYTES = 16

function unseal(sealed: string) {
  // Node also takes a shortened tag, which is easier to guess
  if (Buffer.from(sealed.split('.')[2] ?? '', 'base64url').length !== TAG_BYTES) return null
  try {
    return decryptSecret(sealed)
  } catch {
    return null
  }
}

async function managesShop(shopId: string, userId: string) {
  const { internalAdapter } = await auth.$context
  // The admin plugin's columns, which the adapter's own type leaves out
  const person: ({ id: string } & { role?: string | null; banned?: boolean | null }) | null =
    await internalAdapter.findUserById(userId)
  if (!person || person.banned) return false
  return isShopManager(await resolveAdminShop({ userId, activeShopId: shopId, superAdmin: isSuperAdmin(person) }))
}

/** Null once it is disconnected, or when whoever allowed it no longer manages the shop */
export async function resolveAccessToken(sealed: string) {
  const apiToken = unseal(sealed)
  const resolved = apiToken && (await resolveApiToken(apiToken))
  if (!resolved) return null
  const { createdById } = resolved.token
  return createdById && (await managesShop(resolved.shop.id, createdById)) ? { ...resolved, apiToken } : null
}
