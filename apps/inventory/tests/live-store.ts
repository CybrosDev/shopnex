/* eslint-disable @typescript-eslint/no-explicit-any -- the store's answers are loosely typed JSON */
// A `fakeShop` that sells: its actions change stock by the rules of modules/orders and modules/catalog, and put the webhooks that
// the store would send in `sent`, for the test to deliver, lose or repeat. Its clock moves only by `clock.at`, and by a few
// milliseconds within an action, as in the store.
import type { StoreEvent } from '../src/events'
import { type FakeShopOptions, fakeShop, order, product, variant } from './fake-shop'

export function liveStore(options: FakeShopOptions = {}) {
  const clock = { at: new Date(Date.UTC(2026, 0, 1)) }
  const fake = fakeShop({
    ...options,
    now: () => clock.at,
    adjusted: ({ variantId, adjustmentId, delta, updatedAt }) => {
      const { sku, inventoryQuantity } = variantOf(variantId)
      const productId = productOf(variantId)!.id
      const change = { inventoryQuantity, change: delta, reason: 'edit', adjustmentId, updatedAt }
      emit('inventory.updated', { variantId, productId, sku, ...change })
    },
  })
  const { products, orders } = fake
  const sent: StoreEvent[] = []
  let events = 0
  let created = 0

  const tick = () => void (clock.at = new Date(+clock.at + 4))
  const emit = (type: string, data: unknown) => {
    tick()
    sent.push({ id: `wh-${options.shopId ?? 'default'}-${++events}`, type, at: clock.at, data: structuredClone(data) })
  }
  const productOf = (variantId: string) => products.find((p) => p.variants.some((v: any) => v.id === variantId))
  const variantOf = (variantId: string) => productOf(variantId)?.variants.find((v: any) => v.id === variantId)
  const stock = (variantId: string, reason: string, change: number | null) => {
    tick()
    const v = variantOf(variantId)
    emit('inventory.updated', {
      variantId,
      productId: productOf(variantId)!.id,
      sku: v.sku,
      inventoryQuantity: v.inventoryQuantity,
      change,
      reason,
      updatedAt: clock.at.toISOString(),
    })
  }
  const forget = (variantIds: string[]) => {
    for (const item of orders.flatMap((o) => o.items))
      if (variantIds.includes(item.variantId)) Object.assign(item, { variantId: null, productId: null })
  }

  return {
    ...fake,
    clock,
    sent,
    /** The store sends one stock event per tracked variant, whatever the number of lines, then the order */
    sell(...lines: [variantId: string, quantity: number][]) {
      const at = clock.at.toISOString()
      const sold = new Map<string, number>()
      for (const [id, quantity] of lines) sold.set(id, (sold.get(id) ?? 0) + quantity)
      for (const [id, quantity] of sold) {
        const v = variantOf(id)
        if (v.inventoryQuantity === null) continue
        if (v.inventoryQuantity < quantity) throw new Error('Out of stock')
        v.inventoryQuantity -= quantity
        stock(id, 'order', -quantity)
      }
      const items = lines.map(([variantId, quantity]) => ({ variantId, productId: productOf(variantId)!.id, quantity }))
      const placed = order({ orderNumber: 1001 + orders.length, createdAt: at, updatedAt: at, items })
      orders.push(placed)
      emit('order.created', placed)
      return placed
    },
    /** One stock event per line that gives units back */
    cancel(placed: any, restock = true) {
      for (const item of placed.items) {
        const v = restock && item.variantId && variantOf(item.variantId)
        if (!v || v.inventoryQuantity === null) continue
        v.inventoryQuantity += item.quantity
        stock(item.variantId, 'restock', item.quantity)
      }
      tick()
      Object.assign(placed, { cancelledAt: clock.at.toISOString(), updatedAt: clock.at.toISOString() })
      emit('order.cancelled', placed)
    },
    /** The variant form: null stops tracking */
    edit(variantId: string, quantity: number | null) {
      const v = variantOf(variantId)
      const before = v.inventoryQuantity
      v.inventoryQuantity = quantity
      emit('product.updated', productOf(variantId))
      if (quantity !== before) stock(variantId, 'edit', quantity === null || before === null ? null : quantity - before)
    },
    /** Changes stock without a stock event. Saving a product's options sends `product.updated`, other ways nothing */
    setStock(variantId: string, quantity: number | null, event?: 'product.updated') {
      variantOf(variantId).inventoryQuantity = quantity
      if (event) emit(event, productOf(variantId))
    },
    create(id: string, stockOf: Record<string, number | null>) {
      products.push(
        product({
          id,
          title: `Product ${id}`,
          createdAt: new Date(Date.UTC(2025, 0, 1) + ++created * 1000).toISOString(),
          variants: Object.entries(stockOf).map(([id, inventoryQuantity]) => ({ id, title: id, inventoryQuantity })),
        }),
      )
      emit('product.created', products.at(-1))
    },
    /** New options: the variant is gone, another takes its place */
    replace(variantId: string, id: string, inventoryQuantity: number | null) {
      const p = productOf(variantId)!
      p.variants = p.variants.map((v: any) => (v.id === variantId ? variant({ id, title: id, inventoryQuantity }) : v))
      forget([variantId])
      emit('product.updated', p)
    },
    remove(productId: string) {
      const [gone] = products.splice(
        products.findIndex((p) => p.id === productId),
        1,
      )
      forget(gone!.variants.map((v: any) => v.id))
      emit('product.deleted', gone)
    },
  }
}
