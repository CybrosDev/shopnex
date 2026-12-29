// Creates our demo stores from getstore-demo-data.ts.
import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { checkoutSettings } from '@shopnex/cart'
import { collectionService, productService } from '@shopnex/catalog'
import { menuService, pageService, type StoredMenuItem } from '@shopnex/content'
import { shops } from '@shopnex/core/schema'
import { db } from '@shopnex/db'
import { paymentMethodService } from '@shopnex/payments'
import { createShop, updateShop } from '@shopnex/tenancy'
import { shopMembers } from '@shopnex/tenancy/schema'
import { changeShopAddress } from '@shopnex/tenancy/shop-address'
import { themeService } from '@shopnex/theme'
import { DEMO_NOTICE, type DemoStore } from './getstore-demo-data'

export type DemoStoreResult = 'created' | 'rebuilt' | 'exists'

/**
 * Creates the store at its address, owned by `ownerId`. One that is there already is left alone, or with `rebuild` deleted
 * and made again. A shop of someone else at that address is never touched.
 */
export async function createDemoStore(store: DemoStore, ownerId: string, rebuild = false): Promise<DemoStoreResult> {
  const [existing] = await db.select({ id: shops.id }).from(shops).where(eq(shops.slug, store.slug))
  if (existing) {
    const [owned] = await db
      .select({ id: shopMembers.id })
      .from(shopMembers)
      .where(
        and(
          eq(shopMembers.organizationId, existing.id),
          eq(shopMembers.userId, ownerId),
          eq(shopMembers.role, 'owner'),
        ),
      )
    if (!owned) throw new Error(`Another account owns the shop at "${store.slug}". Nothing was changed there.`)
    if (!rebuild) return 'exists'
    await db.delete(shops).where(eq(shops.id, existing.id))
  }

  const shop = await createShop({ ownerId, name: store.name, currency: 'PKR' })
  try {
    await changeShopAddress({ shopId: shop.id, slug: store.slug, superAdmin: true })
    await fill(shop.id, store)
  } catch (error) {
    // Not half a store: the next run starts clean
    await db.delete(shops).where(eq(shops.id, shop.id))
    throw error
  }
  return existing ? 'rebuilt' : 'created'
}

async function fill(shopId: string, store: DemoStore) {
  await updateShop(shopId, {
    seoTitle: store.name,
    seoDescription: `${store.tagline} ${DEMO_NOTICE}`,
    shipToCountries: ['PK'],
  })

  const collections = []
  for (const { products, ...input } of store.collections) {
    const collection = await collectionService.create(shopId, { ...input, imageUrl: products[0]?.images?.[0]?.url }, db)
    collections.push(collection)
    for (const product of products) {
      const { id } = await productService.create(shopId, { ...product, vendor: store.name }, db)
      await collectionService.addProduct(shopId, collection.id, id, db)
    }
  }

  const pages = [
    await pageService.create(shopId, { title: 'About', bodyHtml: `<p>${store.about}</p><p>${DEMO_NOTICE}</p>` }, db),
    await pageService.create(
      shopId,
      {
        title: 'Contact',
        bodyHtml: `<p>${DEMO_NOTICE} To open a store like this one, visit <a href="https://getstore.pk">getstore.pk</a>.</p>`,
      },
      db,
    ),
  ]

  const link = (title: string, type: StoredMenuItem['type'], resourceId?: string): StoredMenuItem => ({
    id: randomUUID(),
    title,
    type,
    resourceId,
    items: [],
  })
  await setMenu(shopId, 'main-menu', [
    link('Shop all', 'catalog'),
    ...collections.map((c) => link(c.title, 'collection', c.id)),
  ])
  await setMenu(
    shopId,
    'footer',
    pages.map((p) => link(p.title, 'page', p.id)),
  )

  // Enough to go through the checkout; the names say it is a demo
  await checkoutSettings.createShippingRate(
    shopId,
    { name: 'Standard delivery (demo)', priceCents: 250, freeAboveCents: 5000, active: true },
    db,
  )
  await paymentMethodService.create(
    shopId,
    { name: 'Cash on delivery (demo)', additionalDetails: DEMO_NOTICE, instructions: DEMO_NOTICE, active: true },
    db,
  )

  // The shop's first theme is live at once; publishing makes the document what visitors see
  const theme = await themeService.create(
    shopId,
    { themeId: store.themeId, name: store.themeName, draft: themeDocument(store) },
    db,
  )
  await themeService.publish(shopId, theme.id, db)
}

export function themeDocument(store: DemoStore) {
  const announcement = {
    id: 'announcement-bar',
    type: 'announcement-bar',
    settings: {},
    blocks: [{ id: 'demo', type: 'announcement', settings: { text: DEMO_NOTICE } }],
  }
  const footer = { id: 'footer', type: 'footer', settings: {}, blocks: [] }
  // Maison has no announcement bar: its footer text carries the notice
  const top = store.themeId === 'maison' ? [] : [announcement]
  return { settings: store.settings, pages: { home: { sections: store.home }, static: { sections: [...top, footer] } } }
}

async function setMenu(shopId: string, handle: string, items: StoredMenuItem[]) {
  const menu = await menuService.getByHandle(shopId, handle, db)
  if (!menu) throw new Error(`A new shop has no "${handle}" menu`)
  await menuService.update(shopId, menu.id, { items }, db)
}
