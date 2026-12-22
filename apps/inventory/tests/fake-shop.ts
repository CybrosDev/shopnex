/* eslint-disable @typescript-eslint/no-explicit-any -- the store's answers are loosely typed JSON */
// An in-memory store for the app's tests: products (20 a page by default, 100 at most), orders, channels, webhooks and adjust-stock with the rules
// of the real route (modules/api/src/getstore/adjust-stock.ts). Typed calls (`shop.admin.api`) throw a ShopnexError
// on an error answer, as the real client does; `shop.admin.fetch` gives the Response. Shapes follow
// modules/orders/src/orders.contract.ts and modules/catalog/src/catalog.contract.ts.
import { randomUUID } from 'node:crypto'
import { ShopnexError, type ShopContext } from '@shopnex/app'

type Row = Record<string, any>
type Answer = { status: number; body: unknown }
type Method = 'get' | 'post' | 'put' | 'patch' | 'delete'

const REMEMBERED = 500
const PAGE = 20
const MAX_PAGE = 100
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_DELTA = 1_000_000

export const variant = (v: Row = {}): Row => ({
  id: randomUUID(),
  title: 'Default',
  sku: null,
  priceCents: 1000,
  compareAtPriceCents: null,
  inventoryQuantity: 10,
  imageUrl: null,
  options: {},
  selectedOptions: [],
  ...v,
})

export const product = (p: Row = {}): Row => ({
  id: randomUUID(),
  title: 'Product',
  slug: 'product',
  status: 'active',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...p,
  variants: (p.variants ?? [{}]).map(variant),
})

export const order = (o: Row = {}): Row => ({
  id: randomUUID(),
  orderNumber: 1001,
  channelId: null,
  // The real order carries customer data; the app must not keep it
  customerId: null,
  email: 'buyer@example.com',
  phone: null,
  financialStatus: 'paid',
  fulfillmentStatus: 'unfulfilled',
  cancelledAt: null,
  cancelReason: null,
  currency: 'USD',
  subtotalCents: 0,
  shippingCents: 0,
  taxCents: 0,
  discountCents: 0,
  totalCents: 0,
  taxesIncluded: false,
  taxLines: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...o,
  items: (o.items ?? []).map((i: Row) => ({
    id: randomUUID(),
    productId: null,
    variantId: null,
    title: 'Item',
    variantTitle: null,
    sku: null,
    unitPriceCents: 1000,
    quantity: 1,
    discountCents: 0,
    ...i,
  })),
  shippingLines: [],
  transactions: [],
  fulfillments: [],
  customer: null,
})

export type FakeShopOptions = {
  instance?: string
  shopId?: string
  currency?: string
  products?: Row[]
  orders?: Row[]
  channels?: Row[]
  /** The app was registered without `read_publications`: the store refuses it the channels */
  channelsRefused?: boolean
  /** The store's clock: the `date` header of product pages, the time of adjustments and of subscriptions */
  now?: () => Date
  /** Called after adjust-stock changed a variant, for the webhook that the store sends then */
  adjusted?: (change: { variantId: string; adjustmentId: string; delta: number; updatedAt: string }) => void
}

export function fakeShop(opts: FakeShopOptions = {}) {
  const instance = opts.instance ?? 'https://shop.example.com'
  const shopId = opts.shopId ?? 'default'
  const now = opts.now ?? (() => new Date())
  const products: Row[] = opts.products ?? []
  const orders: Row[] = opts.orders ?? []
  const channels: Row[] = opts.channels ?? []
  // Rows with `staff: true` were made in the admin: the app neither sees nor changes them
  const webhooks: Row[] = []
  const remembered: { id: string; q: number; at: string }[] = []
  const calls: { method: string; path: string; body?: any }[] = []
  const data = new Map<string, unknown>()

  // What the next call does: runs a function first, or fails before or after the store applied it (a lost answer)
  let beforeNext: (() => void | Promise<void>) | undefined
  let failure: 'before' | 'after' | undefined
  const hooks = {
    /** Runs `fn` before the next call is handled: a race, a change made behind the app's back */
    before: (fn: () => void | Promise<void>) => void (beforeNext = fn),
    /** The next call fails like a network error: not applied (`before`), or applied with the answer lost (`after`) */
    failNext: (when: 'before' | 'after') => void (failure = when),
  }

  const found = (what: string): Answer => ({
    status: 404,
    body: { code: 'NOT_FOUND', status: 404, message: `${what} not found` },
  })
  const stockOf = (id: string): number | null =>
    products.flatMap((p) => p.variants).find((v: Row) => v.id === id)?.inventoryQuantity ?? null

  function adjust(variantId: string, body: Row): Answer {
    const bad = (message: string): Answer => ({ status: 400, body: { code: 'BAD_REQUEST', status: 400, message } })
    if (!UUID.test(variantId) || !UUID.test(body.adjustmentId)) return bad('Invalid id')
    if (!Number.isInteger(body.delta) || body.delta === 0 || Math.abs(body.delta) > MAX_DELTA)
      return bad('Invalid delta')
    const done = remembered.find((d) => d.id === body.adjustmentId)
    if (done) return { status: 200, body: { inventoryQuantity: done.q, applied: false, updatedAt: done.at } }
    const v = products.flatMap((p) => p.variants).find((v: Row) => v.id === variantId)
    if (!v) return found('Variant')
    const conflict = (code: string, message: string, extra?: object): Answer => ({
      status: 409,
      body: { code: 'CONFLICT', status: 409, message, data: { code, ...extra } },
    })
    const q: number | null = v.inventoryQuantity
    if (q === null && !body.startTracking) return conflict('NOT_TRACKED', 'Stock is not tracked for this variant')
    if ((q ?? 0) + body.delta < 0) return conflict('INSUFFICIENT_STOCK', 'Not enough stock', { available: q ?? 0 })
    v.inventoryQuantity = (q ?? 0) + body.delta
    const at = now().toISOString()
    remembered.push({ id: body.adjustmentId, q: v.inventoryQuantity, at })
    remembered.splice(0, Math.max(0, remembered.length - REMEMBERED))
    opts.adjusted?.({ variantId, adjustmentId: body.adjustmentId, delta: body.delta, updatedAt: at })
    return { status: 200, body: { inventoryQuantity: v.inventoryQuantity, applied: true, updatedAt: at } }
  }

  // Lists are newest first, like the store's
  const page = (rows: Row[], query: URLSearchParams, map: (row: Row) => Row = (row) => row): Answer => {
    const limit = query.has('limit') ? Number(query.get('limit')) : PAGE
    const offset = query.has('offset') ? Number(query.get('offset')) : 0
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE || !Number.isInteger(offset) || offset < 0)
      return { status: 400, body: { code: 'BAD_REQUEST', status: 400, message: 'Invalid limit or offset' } }
    const sorted = [...rows].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
    return { status: 200, body: { items: sorted.slice(offset, offset + limit).map(map), total: rows.length } }
  }
  // What the order list leaves out of the detail
  const listed = ({ items: _i, shippingLines: _s, transactions: _t, fulfillments: _f, customer: _c, ...row }: Row) => ({
    ...row,
    customerName: null,
  })

  function route(method: string, url: URL, body: Row): Answer {
    const path = url.pathname
    const at = /^\/(\w+)(?:\/([^/]+))?(?:\/([\w-]+))?$/.exec(path)
    const [, resource, id, action] = at ?? []
    if (method === 'GET' && path === '/shop')
      return { status: 200, body: { id: shopId, name: 'Fake shop', currency: opts.currency ?? 'USD', language: 'en' } }
    if (method === 'GET' && path === '/products') return page(products, url.searchParams)
    if (method === 'GET' && path === '/orders') return page(orders, url.searchParams, listed)
    if (method === 'GET' && resource === 'orders' && id && !action)
      return orders.find((o) => o.id === id) ? { status: 200, body: orders.find((o) => o.id === id) } : found('Order')
    if (path === '/channels' && opts.channelsRefused)
      return { status: 403, body: { code: 'FORBIDDEN', status: 403, message: 'Missing scope' } }
    if (method === 'GET' && path === '/channels') return { status: 200, body: channels }
    // Newest first, like the store's
    const own = webhooks.filter((w) => !w.staff).reverse()
    if (method === 'GET' && path === '/webhooks') return { status: 200, body: own }
    if (method === 'POST' && path === '/webhooks') {
      const hook = {
        id: randomUUID(),
        secret: 'whsec_fake',
        active: true,
        description: '',
        createdAt: now().toISOString(),
        ...body,
      }
      webhooks.push(hook)
      return { status: 200, body: hook }
    }
    if (method === 'PATCH' && resource === 'webhooks' && id) {
      const hook = own.find((w) => w.id === id)
      if (!hook) return found('Webhook')
      if (body.topics?.length === 0 || (body.url !== undefined && !/^https?:/.test(body.url)))
        return { status: 400, body: { code: 'BAD_REQUEST', status: 400, message: 'Input validation failed' } }
      const { url = hook.url, description = hook.description, topics = hook.topics, active = hook.active } = body
      return { status: 200, body: Object.assign(hook, { url, description, topics, active }) }
    }
    if (method === 'DELETE' && resource === 'webhooks' && id) {
      const hook = own.find((w) => w.id === id)
      if (!hook) return found('Webhook')
      webhooks.splice(webhooks.indexOf(hook), 1)
      return { status: 200, body: { ok: true } }
    }
    if (method === 'POST' && resource === 'variants' && action === 'adjust-stock') return adjust(id!, body)
    return found(`${method} ${path}`)
  }

  const lost = () => new TypeError('fetch failed')
  async function dispatch(method: string, target: string, body: Row = {}) {
    calls.push({ method, path: target, body })
    const first = beforeNext
    beforeNext = undefined
    await first?.()
    const fail = failure
    failure = undefined
    if (fail === 'before') throw lost()
    const answer = route(method, new URL(target, 'http://store'), body)
    if (fail === 'after') throw lost()
    return answer
  }

  const typed = async (method: string, target: string, init?: Row) => {
    const path = target.replace(/\{(\w+)\}/g, (_, name) => init?.params?.path?.[name])
    const query = new URLSearchParams(
      Object.entries(init?.params?.query ?? {}).map(([k, v]) => [k, String(v)]) as [string, string][],
    )
    const { status, body } = await dispatch(method.toUpperCase(), query.size ? `${path}?${query}` : path, init?.body)
    if (status >= 400) {
      const e = body as Row
      throw new ShopnexError(status, `${method.toUpperCase()} ${path}: ${status} ${e.message}`, e.data?.code)
    }
    return structuredClone(body)
  }

  const api = Object.fromEntries(
    (['get', 'post', 'put', 'patch', 'delete'] as Method[]).map((m) => [
      m,
      (path: string, init?: Row) => typed(m, path, init),
    ]),
  )
  const untyped = Object.fromEntries(
    (['get', 'post', 'put', 'patch', 'delete'] as Method[]).map((m) => [
      m,
      (path: string, body?: unknown) => typed(m, path, { body }),
    ]),
  )

  const shop = {
    instance,
    shopId,
    installationId: 'installation',
    admin: {
      api,
      ...untyped,
      async fetch(path: string, init: RequestInit = {}) {
        const { status, body } = await dispatch(
          (init.method ?? 'GET').toUpperCase(),
          path,
          init.body ? JSON.parse(String(init.body)) : {},
        )
        return new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json', date: now().toUTCString() },
        })
      },
    },
    data: {
      get: async (k: string) => data.get(k) ?? null,
      set: async (k: string, v: unknown) => void data.set(k, v),
      delete: async (k: string) => void data.delete(k),
      getSecret: async (k: string) => (data.get(k) as string) ?? null,
      setSecret: async (k: string, v: string) => void data.set(k, v),
    },
  } as unknown as ShopContext

  return { shop, products, orders, channels, webhooks, hooks, calls, stockOf }
}
