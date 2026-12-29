// What a shop may choose as its address, <slug>.ROOT_DOMAIN. Used by the browser too, so no env or database here.
import { z } from 'zod'
import { isSubdomainSlug } from '../subdomains'

/** Upstream's NEW_SHOP_NAME, which the browser cannot import: a shop has it until it is named */
export const UNNAMED_SHOP = 'My Shop'

const MIN = 3
const MAX = 40

// On top of upstream's RESERVED_SLUGS: our own services, and names a scam could use to look like us
const RESERVED = new Set([
  'account',
  'accounts',
  'demo',
  'dev',
  'getstore',
  'inventory',
  'mcp',
  'my-shop',
  'pay',
  'payment',
  'payments',
  'secure',
  'security',
  'social',
  'staging',
  'store',
  'shop',
  'tcs',
  'test',
  'webmail',
])

// What createShop gives a new shop
const RANDOM = /^shop-([0-9a-f]{8}|[0-9a-f]{16})$/
const isRandomAddress = (slug: string) => RANDOM.test(slug)

export const shopAddress = z
  .string()
  .trim()
  .toLowerCase()
  .min(MIN, `Use at least ${MIN} characters`)
  .max(MAX, `Use at most ${MAX} characters`)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Use English letters, numbers and single hyphens between them')
  .refine((slug) => isSubdomainSlug(slug) && !RESERVED.has(slug) && !isRandomAddress(slug), 'This address is reserved')

/** "Ali Traders!" → "ali-traders"; a reserved or too short one gets "-store". Empty when the name makes none (Urdu letters). */
export function addressFromName(name: string) {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f'’]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, MAX)
    .replace(/^-+|-+$/g, '')
  if (!slug || shopAddress.safeParse(slug).success) return slug
  return `${slug}-store`
}
