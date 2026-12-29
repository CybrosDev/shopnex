// Choosing a shop's address: who may, what is allowed, and that an address a shop had keeps opening it.
import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, test } from 'node:test'
import { shops } from '@shopnex/core/schema'

// Set before the modules load: they read these when first imported
process.env.TENANCY_MODE = 'multi'
process.env.ROOT_DOMAIN = 'shops.example.test'
process.env.APP_URL = 'https://admin.example.test'
const { sql } = await import('drizzle-orm')
const fx = await import('./fixtures')
const { createShop, NEW_SHOP_NAME, resolveStorefrontShop } = await import('../src')
const { addressForName, changeShopAddress, checkShopAddress, isAddressLive } =
  await import('../src/getstore/shop-address')
const { nameServers } = await import('../src/getstore/address-dns')
const { addressFromName, shopAddress, UNNAMED_SHOP } = await import('../src/getstore/shop-address.contract')

before(fx.prepareDatabase)
beforeEach(fx.cleanup)
after(fx.cleanup)

const RANDOM = () => `shop-${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}`
const newShop = () => fx.shop({ slug: RANDOM() })
const change = (shopId: string, slug: string, superAdmin = false) => changeShopAddress({ shopId, slug, superAdmin })
const opens = async (slug: string) => {
  const found = await resolveStorefrontShop(new Headers({ host: `${slug}.shops.example.test` }))
  return found.ok ? found.shop.id : null
}
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected

test('a shop nobody has named yet is recognised', () => assert.equal(UNNAMED_SHOP, NEW_SHOP_NAME))

describe('an address from a shop name', () => {
  test('is lower case with hyphens, and empty when the name makes none', () => {
    assert.equal(addressFromName("  Ali's Traders & Co. "), 'alis-traders-co')
    assert.equal(addressFromName('Café Déjà'), 'cafe-deja')
    for (const name of ['علی ٹریڈرز', '!!', '']) assert.equal(addressFromName(name), '', name)
    assert.ok(addressFromName('x'.repeat(39) + ' yz').length <= 40)
  })

  test('a reserved or too short name gets "-store", and the result is allowed', () => {
    const names = { test: 'test-store', Admin: 'admin-store', AB: 'ab-store', 'shop 0a1b2c3d': 'shop-0a1b2c3d-store' }
    for (const [name, slug] of Object.entries(names)) {
      assert.equal(addressFromName(name), slug)
      assert.equal(shopAddress.parse(slug), slug)
    }
  })
})

describe('a free address for a shop name', () => {
  test('is the name, then the first free number; an address a shop had before counts as taken', async () => {
    const [a, b, c] = [await newShop(), await newShop(), await newShop()]
    assert.equal(await addressForName(c.id, 'Ali Traders'), 'ali-traders')
    await change(a.id, 'ali-traders')
    assert.equal(await addressForName(c.id, 'Ali Traders'), 'ali-traders-2')
    await change(b.id, 'ali-traders-2')
    await change(b.id, 'moved-away', true)
    assert.equal(await addressForName(c.id, 'Ali Traders'), 'ali-traders-3')
    assert.equal(await addressForName(a.id, 'Ali Traders'), 'ali-traders', 'its own is free to it')
    assert.equal(await addressForName(c.id, 'علی ٹریڈرز'), null)
  })

  test('a long name leaves room for the number', async () => {
    const [a, b] = [await newShop(), await newShop()]
    const name = 'y'.repeat(60)
    await change(a.id, (await addressForName(a.id, name))!)
    const next = (await addressForName(b.id, name))!
    assert.equal(next, `${'y'.repeat(36)}-2`)
    await change(b.id, next)
  })
})

describe('changing the address', () => {
  test('a shop as createShop makes it can still choose', async () => {
    const owner = await fx.user()
    const shop = await createShop({ ownerId: owner.id, name: 'New' })
    await change(shop.id, 'fresh-start')
    assert.equal(await opens('fresh-start'), shop.id)
    await fx.db.delete(shops).where(fx.eq(shops.id, shop.id))
  })

  test('the owner once, then only a super admin; every address keeps opening the shop', async () => {
    const shop = await newShop()
    const changed = await change(shop.id, ' Ali-Traders ')
    assert.equal(changed.storefrontUrl, 'https://ali-traders.shops.example.test')
    await assert.rejects(change(shop.id, 'ali-two'), code('NOT_ALLOWED'))
    await change(shop.id, 'ali-two', true)
    for (const slug of [shop.slug, 'ali-traders', 'ali-two']) assert.equal(await opens(slug), shop.id, slug)
  })

  test('a shop older than the feature: only a super admin, and the owner gets no choice after that either', async () => {
    const shop = await newShop()
    // As the column's first default leaves the shops that already exist
    await fx.db.execute(sql`update shops set getstore_may_choose_address = false where id = ${shop.id}`)
    await assert.rejects(change(shop.id, 'old-shop'), code('NOT_ALLOWED'))
    await change(shop.id, 'old-shop', true)
    await assert.rejects(change(shop.id, 'old-shop-two'), code('NOT_ALLOWED'))
  })

  test('an address another shop has or had is taken; the shop itself can go back to its own', async () => {
    const [a, b] = [await newShop(), await newShop()]
    await change(a.id, 'first')
    await change(a.id, 'second', true)
    for (const slug of ['first', 'second']) {
      await assert.rejects(change(b.id, slug), code('TAKEN'), slug)
      assert.deepEqual((await checkShopAddress(b.id, slug)).suggestions, [`${slug}-2`, `${slug}-pk`, `${slug}-shop`])
    }
    await change(a.id, 'first', true)
    assert.equal(await opens('first'), a.id)
    assert.equal(await opens('second'), a.id)
  })

  test('the suggestions for a long address are ones the shop can have', async () => {
    const [a, b] = [await newShop(), await newShop()]
    const slug = 'z'.repeat(36)
    await change(a.id, slug)
    const { suggestions } = await checkShopAddress(b.id, slug)
    assert.deepEqual(suggestions, [`${slug}-2`, `${slug}-pk`])
  })

  test('the name and currency are saved with the address, or not at all', async () => {
    const [a, b] = [await newShop(), await newShop()]
    const details = { name: 'Ali Traders', currency: 'PKR' }
    const saved = await changeShopAddress({ shopId: a.id, slug: 'ali-traders', superAdmin: false, details })
    assert.deepEqual([saved.name, saved.currency], ['Ali Traders', 'PKR'])
    await assert.rejects(
      changeShopAddress({ shopId: b.id, slug: 'ali-traders', superAdmin: false, details }),
      code('TAKEN'),
    )
    const [unsaved] = await fx.db.select().from(shops).where(fx.eq(shops.id, b.id))
    assert.deepEqual([unsaved!.name, unsaved!.slug], [b.name, b.slug])
  })

  test('two shops asking for one address at once: one gets it', async () => {
    const [a, b] = [await newShop(), await newShop()]
    const results = await Promise.allSettled([change(a.id, 'wanted'), change(b.id, 'wanted')])
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected'])
  })

  test('refuses platform names, random-looking ones and what a host cannot have', async () => {
    const shop = await newShop()
    for (const slug of ['admin', 'inventory', 'shop-0a1b2c3d', 'ab', 'a--b', '-ab', 'a.b', 'علی', 'x'.repeat(41)]) {
      await assert.rejects(change(shop.id, slug, true), code('INVALID'), slug)
      assert.equal((await checkShopAddress(shop.id, slug)).available, false, slug)
    }
  })
})

describe('whether the address is in DNS', () => {
  const fails = (dnsCode: string) => () => Promise.reject(Object.assign(new Error(dnsCode), { code: dnsCode }))
  test('a name server that cannot be looked up is left out', async () => {
    const resolveNs = async () => ['ns1.example.test', 'ns2.example.test']
    const resolve4 = async (name: string) => (name.startsWith('ns1') ? fails('ENOTFOUND')() : ['192.0.2.1'])
    assert.deepEqual(await nameServers('example.test', { resolveNs, resolve4 }), ['192.0.2.1'])
    assert.deepEqual(await nameServers('example.test', { resolveNs, resolve4: fails('ENOTFOUND') }), [])
  })

  test('only a "not found" says no; it is asked again until it works', async () => {
    assert.equal(await isAddressLive('new.example.test', fails('ENOTFOUND')), false)
    assert.equal(await isAddressLive('new.example.test', fails('ETIMEOUT')), true)
    assert.equal(await isAddressLive('new.example.test', async () => ['192.0.2.1']), true)
    assert.equal(await isAddressLive('new.example.test', fails('ENOTFOUND')), true, 'remembered')
  })
})
