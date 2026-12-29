// The demo stores script: every store is made complete, a second run leaves it alone, and only its owner's is ever rebuilt.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { before, describe, test } from 'node:test'

// Set before the modules load: @shopnex/db picks its database when it is first imported
process.env.DATABASE_URL = 'pglite:memory'
process.env.SHOPNEX_SECRET = 'test-secret-test-secret-test-secret-0123'
process.env.TENANCY_MODE = 'multi'
process.env.ROOT_DOMAIN = 'shops.example.test'
process.env.APP_URL = 'https://admin.example.test'

const { db, prepareDatabase, requireEmbeddedDatabase } = await import('@shopnex/db')
requireEmbeddedDatabase()
const { eq } = await import('drizzle-orm')
const { shops, user } = await import('@shopnex/core/schema')
const { products } = await import('@shopnex/catalog/schema')
const { themeService } = await import('@shopnex/theme')
const { ThemeDefinition, ThemeDocument } = await import('@shopnex/storefront-sdk/theme')
const { DEMO_STORES } = await import('../scripts/lib/getstore-demo-data')
const { createDemoStore, themeDocument } = await import('../scripts/lib/getstore-demo-stores')

const OWNER = 'demo-owner'
const STRANGER = 'stranger'
const shopAt = async (slug: string) => (await db.select().from(shops).where(eq(shops.slug, slug)))[0]
const productsOf = (shopId: string) => db.select().from(products).where(eq(products.shopId, shopId))

before(async () => {
  await prepareDatabase()
  for (const id of [OWNER, STRANGER]) await db.insert(user).values({ id, name: id, email: `${id}@example.test` })
})

describe('demo stores', () => {
  // The storefront ignores what it does not know, so a typing mistake would only show as a missing section
  for (const store of DEMO_STORES) {
    test(`${store.slug} uses only what its theme and catalog have`, async () => {
      const file = new URL(`../../../templates/storefront/themes/${store.themeId}/theme.json`, import.meta.url)
      const theme = ThemeDefinition.parse(JSON.parse(await readFile(file, 'utf8')))
      const document = ThemeDocument.parse(themeDocument(store))
      const collections = store.collections.map((c) => c.slug)
      const check = (settings: object, fields: { id: string; type: string }[], where: string) => {
        for (const [id, value] of Object.entries(settings)) {
          const field = fields.find((f) => f.id === id)
          assert.ok(field, `${where} has no setting "${id}"`)
          if (field.type === 'collection') assert.ok(collections.includes(value), `no collection "${value}"`)
          if (field.type === 'url' && String(value).startsWith('/collections/'))
            assert.ok(collections.includes(value.split('/')[2]), `no collection at ${value}`)
        }
      }
      check(document.settings, theme.settings, store.themeId)
      for (const section of Object.values(document.pages).flatMap((page) => page.sections)) {
        const definition = theme.sections[section.type]
        assert.ok(definition, `no section "${section.type}"`)
        check(section.settings, definition.settings, section.type)
        for (const block of section.blocks ?? []) {
          assert.ok(definition.blocks[block.type], `${section.type} has no block "${block.type}"`)
          check(block.settings, definition.blocks[block.type]!.settings, block.type)
        }
      }
    })
  }

  test('are created once, with their products and theme', async () => {
    for (const store of DEMO_STORES) {
      assert.equal(await createDemoStore(store, OWNER), 'created')
      const shop = (await shopAt(store.slug))!
      assert.equal(shop.currency, 'PKR')
      assert.equal((await productsOf(shop.id)).length, store.collections.flatMap((c) => c.products).length)
      const live = await themeService.getLive(shop.id, db)
      assert.equal(live?.themeId, store.themeId)
      assert.deepEqual(live?.published, themeDocument(store))
      assert.equal(await createDemoStore(store, OWNER), 'exists')
      assert.equal((await shopAt(store.slug))!.id, shop.id)
    }
  })

  test('a rebuild replaces the store, but never the shop of another account', async () => {
    const store = DEMO_STORES[0]!
    const old = (await shopAt(store.slug))!
    await assert.rejects(createDemoStore(store, STRANGER, true), /Another account owns/)
    assert.equal((await shopAt(store.slug))!.id, old.id)
    assert.equal(await createDemoStore(store, OWNER, true), 'rebuilt')
    assert.notEqual((await shopAt(store.slug))!.id, old.id)
    assert.equal((await productsOf(old.id)).length, 0)
  })
})
