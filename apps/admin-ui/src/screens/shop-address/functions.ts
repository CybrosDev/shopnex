import { z } from 'zod'
import { getRequest } from '@tanstack/react-start/server'
import { auth, isSuperAdmin } from '@shopnex/auth'
import { getShopById, listSwitchableShops, ROOT_DOMAIN } from '@shopnex/tenancy'
import {
  addressForName,
  changeShopAddress,
  checkShopAddress,
  isAddressLive,
  mayChooseAddress,
} from '@shopnex/tenancy/shop-address'
import { shopInput } from '@shopnex/tenancy/contract'
import { publicFn } from '@/lib/server-fn'
import { getAdminContext } from '@/lib/session.functions'

// These are publicFn because their rules are not the usual one (any manager): the owner alone chooses the address, a super admin
// may name any shop, and all staff see whether the store is up. Each handler checks the session itself.

const signedIn = async () => {
  const { tenant } = await getAdminContext()
  if (!tenant) throw new Error('Sign in first')
  return tenant
}

const target = z.object({ slug: z.string().max(100), shopId: z.string().max(100).optional() })

/** The shop the caller may change: any for a super admin, else only the one they own */
async function shopToChange(shopId: string | undefined) {
  if (shopId) {
    const session = await auth.api.getSession({ headers: getRequest().headers })
    if (!session || !isSuperAdmin(session.user)) throw new Error('Only a super admin can do this')
    return { shopId, superAdmin: true }
  }
  const tenant = await signedIn()
  if (tenant.role !== 'owner') throw new Error('Only the shop owner can choose the address')
  return { shopId: tenant.shop.id, superAdmin: tenant.superAdmin }
}

/** Null when shops have no address of their own (one shop, or no ROOT_DOMAIN) */
export const getShopAddress = publicFn({ method: 'GET' }).handler(async () => {
  const { session, tenant } = await getAdminContext()
  if (!tenant) throw new Error('Sign in first')
  if (!ROOT_DOMAIN) return null
  const { shop, role, superAdmin } = tenant
  const chosen = !(await mayChooseAddress(shop.id))
  const ownShops = chosen ? [] : await listSwitchableShops(session.user.id, false)
  // A super admin is owner in every shop: the one choice stays with the shop's own people
  const canChoose = role === 'owner' && ownShops.some((own) => own.id === shop.id)
  // Someone who also works in another shop must stay able to reach the shop switcher
  const mustChoose = canChoose && !superAdmin && ownShops.length < 2
  return { slug: shop.slug, root: ROOT_DOMAIN.host, chosen, canChoose, mustChoose }
})

export const checkAddress = publicFn({ method: 'GET' })
  .validator(target)
  .handler(async ({ data }) => {
    const { shopId, superAdmin } = await shopToChange(data.shopId)
    const check = await checkShopAddress(shopId, data.slug)
    // Only a super admin can add the DNS record, so only they hear that it is missing
    const missingInDns =
      superAdmin && check.available && ROOT_DOMAIN && !(await isAddressLive(`${data.slug}.${ROOT_DOMAIN.host}`))
    return { ...check, missingInDns: Boolean(missingInDns) }
  })

/** A free address for the caller's shop, from the name being typed */
export const suggestAddress = publicFn({ method: 'GET' })
  .validator(z.object({ name: z.string().max(200) }))
  .handler(async ({ data }) => {
    const { shop } = await signedIn()
    return addressForName(shop.id, data.name)
  })

export const changeAddress = publicFn({ method: 'POST' })
  .validator(target.extend({ details: shopInput.pick({ name: true, currency: true }).required().optional() }))
  .handler(async ({ data: { shopId, slug, details } }) => {
    const shop = await changeShopAddress({ ...(await shopToChange(shopId)), slug, details })
    return { slug: shop.slug, storefrontUrl: shop.storefrontUrl }
  })

/** Whether the shop's own address is in DNS. A custom domain was already checked when it was verified. */
async function isStoreLive(storefrontUrl: string | null) {
  if (!ROOT_DOMAIN || !storefrontUrl) return true
  const { hostname } = new URL(storefrontUrl)
  return hostname.endsWith(`.${ROOT_DOMAIN.host}`) ? isAddressLive(hostname) : true
}

export const getStoreReady = publicFn({ method: 'GET' }).handler(async () =>
  isStoreLive((await signedIn()).shop.storefrontUrl),
)

/** Platform: whether a shop waits for its DNS record. Not while its owner has yet to choose the address. */
export const needsDnsRecord = publicFn({ method: 'GET' })
  .validator(z.object({ shopId: z.string().max(100) }))
  .handler(async ({ data }) => {
    const { shopId } = await shopToChange(data.shopId)
    const shop = await getShopById(shopId)
    return shop !== null && !(await mayChooseAddress(shopId)) && !(await isStoreLive(shop.storefrontUrl))
  })
