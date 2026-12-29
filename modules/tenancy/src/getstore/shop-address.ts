// Choosing a shop's address. The owner of a new shop replaces the random one once; after that, and for shops older than this
// feature, only a super admin changes it.
// Every address a shop had keeps opening it and is never given to another shop, so shared links do not break.
import { eq, sql } from 'drizzle-orm'
import { db, type Conn } from '@shopnex/db'
import { defineError } from '@shopnex/kit'
import { shops } from '@shopnex/core/schema'
import { getShopById } from '../shops'
import { addressFromName, shopAddress } from './shop-address.contract'

export { isAddressLive } from './address-dns'

export const ShopAddressError = defineError('ShopAddressError', {
  INVALID: 'BAD_REQUEST',
  TAKEN: 'CONFLICT',
  NOT_ALLOWED: 'FORBIDDEN',
  SHOP_NOT_FOUND: 'NOT_FOUND',
})

const oldAddressOwner = async (conn: Conn, slug: string) => {
  const { rows } = await conn.execute(sql`select shop_id from getstore_old_shop_address where slug = ${slug}`)
  return (rows[0] as { shop_id: string } | undefined)?.shop_id ?? null
}

export async function getShopByOldAddress(slug: string) {
  const shopId = await oldAddressOwner(db, slug)
  return shopId ? getShopById(shopId) : null
}

/** Whether the owner still has their one choice */
export async function mayChooseAddress(shopId: string, conn: Conn = db) {
  const { rows } = await conn.execute(sql`select getstore_may_choose_address as may from shops where id = ${shopId}`)
  return (rows[0] as { may: boolean } | undefined)?.may ?? false
}

async function isFree(conn: Conn, slug: string, shopId: string) {
  const [current] = await conn.select({ id: shops.id }).from(shops).where(eq(shops.slug, slug))
  const owner = current?.id ?? (await oldAddressOwner(conn, slug))
  return owner === null || owner === shopId
}

// Room for "-999" within the longest address
const NUMBERED_BASE = 36

/** Which of the address and its variants ("ali-traders-2") other shops have or had */
async function takenLike(base: string, shopId: string) {
  const { rows } = await db.execute(sql`
    select slug from (
      select slug, id as shop_id from shops union all select slug, shop_id from getstore_old_shop_address
    ) used
    where shop_id <> ${shopId} and (slug = ${base} or slug like ${`${base}-%`})`)
  return new Set((rows as { slug: string }[]).map((row) => row.slug))
}

const shorten = (slug: string) => slug.slice(0, NUMBERED_BASE).replace(/-$/, '')

function firstNumbered(base: string, taken: Set<string>) {
  let n = 2
  while (taken.has(`${base}-${n}`)) n++
  return `${base}-${n}`
}

/** A free address made from the shop's name, numbered when others have it. Null when the name makes none (Urdu letters). */
export async function addressForName(shopId: string, name: string) {
  const slug = addressFromName(name)
  if (!slug || (await isFree(db, slug, shopId))) return slug || null
  const base = shorten(slug)
  return firstNumbered(base, await takenLike(base, shopId))
}

/** Whether the shop can have this address, and when another shop has it, free ones like it */
export async function checkShopAddress(shopId: string, input: string) {
  const parsed = shopAddress.safeParse(input)
  if (!parsed.success) return { available: false, message: parsed.error.issues[0]!.message, suggestions: [] }
  if (await isFree(db, parsed.data, shopId)) return { available: true, message: null, suggestions: [] }
  const base = shorten(parsed.data)
  const taken = await takenLike(base, shopId)
  const suggestions = [firstNumbered(base, taken), `${base}-pk`, `${base}-shop`].filter(
    (slug) => !taken.has(slug) && shopAddress.safeParse(slug).success,
  )
  return { available: false, message: 'Another store has this address', suggestions }
}

type AddressChange = {
  shopId: string
  slug: string
  superAdmin: boolean
  /** From onboarding: saved together with the address, which is what ends it */
  details?: { name: string; currency: string }
}

export async function changeShopAddress(input: AddressChange) {
  const parsed = shopAddress.safeParse(input.slug)
  if (!parsed.success) throw new ShopAddressError('INVALID', parsed.error.issues[0]!.message)
  const slug = parsed.data
  await db.transaction(async (tx) => {
    // One change at a time: a slug is looked up in two tables, which no unique index covers
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('getstore_shop_address'))`)
    const [shop] = await tx.select({ slug: shops.slug }).from(shops).where(eq(shops.id, input.shopId))
    if (!shop) throw new ShopAddressError('SHOP_NOT_FOUND', 'Shop not found')
    if (shop.slug === slug) return
    if (!input.superAdmin && !(await mayChooseAddress(input.shopId, tx)))
      throw new ShopAddressError('NOT_ALLOWED', 'Contact support to change your store address.')
    if (!(await isFree(tx, slug, input.shopId))) throw new ShopAddressError('TAKEN', 'Another store has this address')
    await tx.execute(sql`delete from getstore_old_shop_address where slug = ${slug}`)
    await tx.execute(sql`insert into getstore_old_shop_address (slug, shop_id) values (${shop.slug}, ${input.shopId})`)
    await tx
      .update(shops)
      .set({ slug, ...input.details })
      .where(eq(shops.id, input.shopId))
    await tx.execute(sql`update shops set getstore_may_choose_address = false where id = ${input.shopId}`)
  })
  return (await getShopById(input.shopId))!
}
