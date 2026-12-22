// The app's tables, in its own Postgres schema. Every table has `instance` and `shop_id` (this app serves many shops of
// many ShopNex instances) and every query filters on both. Money is integer minor units, quantities are integers.
// `movements` is the ledger: rows are added, never changed in quantity or deleted. Change this file, then
// `pnpm generate` writes the migration into ./drizzle; the app applies it on start.
import { sql } from 'drizzle-orm'
import {
  bigint,
  bigserial,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'

export const SCHEMA = 'app_inventory'
const inventory = pgSchema(SCHEMA)

export const MOVEMENT_TYPES = [
  'opening',
  'purchase',
  'purchase_reversed',
  'sale',
  'sale_returned',
  'damaged',
  'lost',
  'internal_use',
  'found',
  'recount',
  'customer_return',
  'store_edit',
  'variant_removed',
  'correction',
  'unexplained',
] as const
export type MovementType = (typeof MOVEMENT_TYPES)[number]

export const PO_STATUSES = ['draft', 'ordered', 'partly_received', 'received', 'cancelled'] as const
export type PoStatus = (typeof PO_STATUSES)[number]

const at = (name: string) => timestamp(name, { withTimezone: true, precision: 3, mode: 'date' })
const money = (name: string) => bigint(name, { mode: 'number' })
const key = { instance: text().notNull(), shopId: text('shop_id').notNull() }
const list = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(','))

export const shops = inventory.table(
  'shops',
  {
    ...key,
    name: text(),
    currency: text(),
    // Channel names by id. A deleted channel keeps its name, for the orders it brought
    channels: jsonb().$type<Record<string, string>>().notNull().default({}),
    syncState: text('sync_state').$type<'new' | 'syncing' | 'ready'>().notNull().default('new'),
    syncedAt: at('synced_at'),
    // The read of the products that is going on or was last: a new id each time events were missed, kept by a retry
    syncRunId: uuid('sync_run_id'),
    // When the last complete comparison with the store's stock was done
    checkedAt: at('checked_at'),
    canAdjust: boolean('can_adjust').notNull().default(true),
    nextPoNumber: integer('next_po_number').notNull().default(1),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.instance, t.shopId] })],
)

export const users = inventory.table(
  'users',
  { ...key, userId: text('user_id').notNull(), name: text().notNull() },
  (t) => [primaryKey({ columns: [t.instance, t.shopId, t.userId] })],
)

export const locations = inventory.table(
  'locations',
  {
    id: uuid().primaryKey().defaultRandom(),
    ...key,
    name: text().notNull(),
    isDefault: boolean('is_default').notNull().default(false),
  },
  (t) => [
    uniqueIndex('locations_default_key')
      .on(t.instance, t.shopId)
      .where(sql`${t.isDefault}`),
  ],
)

export const variants = inventory.table(
  'variants',
  {
    ...key,
    variantId: text('variant_id').notNull(),
    productId: text('product_id').notNull(),
    productTitle: text('product_title').notNull(),
    variantTitle: text('variant_title').notNull(),
    sku: text(),
    tracked: boolean().notNull().default(false),
    liveQuantity: integer('live_quantity'),
    removedAt: at('removed_at'),
    // The store's time of the newest state applied: an older event, arriving late, must not undo it
    stateAt: at('state_at'),
    // The last read of the products that recorded it (`shops.sync_run_id`)
    syncRunId: uuid('sync_run_id'),
  },
  (t) => [primaryKey({ columns: [t.instance, t.shopId, t.variantId] })],
)

export const movements = inventory.table(
  'movements',
  {
    id: uuid().primaryKey().defaultRandom(),
    seq: bigserial({ mode: 'number' }).notNull(),
    ...key,
    variantId: text('variant_id').notNull(),
    locationId: uuid('location_id').notNull(),
    quantity: integer().notNull(),
    type: text().$type<MovementType>().notNull(),
    note: text(),
    // Where the movement came from (a webhook, an order line, a receipt…): a repeat of the same event adds nothing
    source: text().notNull(),
    // The store's time at which its number changed, null when the change is not in the store yet
    liveAt: at('live_at'),
    recordedAt: at('recorded_at').notNull().defaultNow(),
    // A reading of the live count (opening balance, recount) rather than a change
    isReading: boolean('is_reading').notNull().default(false),
    userId: text('user_id'),
    orderId: text('order_id'),
    orderLineId: text('order_line_id'),
    eventId: text('event_id'),
    correctsId: uuid('corrects_id'),
    // What the units that came in cost, null when unknown
    inCostMinor: money('in_cost_minor'),
    currency: text(),
    costed: boolean().notNull().default(false),
    review: text().$type<'possible_overwrite' | 'variant_removed'>(),
    resolution: text().$type<'restored' | 'kept' | 'carried' | 'written_off'>(),
    resolvedBy: text('resolved_by'),
    // Null when it was settled before this was kept
    resolvedAt: at('resolved_at'),
  },
  (t) => [
    unique('movements_source_key').on(t.instance, t.shopId, t.source),
    index('movements_variant_idx').on(t.instance, t.shopId, t.variantId, t.seq),
    index('movements_order_idx').on(t.instance, t.shopId, t.orderId),
    index('movements_uncosted_idx')
      .on(t.instance, t.shopId, t.variantId, t.seq)
      .where(sql`not ${t.costed}`),
    check('movements_type_check', sql`${t.type} in (${list(MOVEMENT_TYPES)})`),
    check('movements_review_check', sql`${t.review} in ('possible_overwrite','variant_removed')`),
    check('movements_resolution_check', sql`${t.resolution} in ('restored','kept','carried','written_off')`),
  ],
)

// Units that came in together. Its allocations and what is left always add up to `quantity`, and their costs to
// `total_minor`, which is null while the cost is unknown
export const costLayers = inventory.table(
  'cost_layers',
  {
    id: uuid().primaryKey().defaultRandom(),
    ...key,
    variantId: text('variant_id').notNull(),
    locationId: uuid('location_id').notNull(),
    movementId: uuid('movement_id').notNull(),
    // A movement whose units differ in cost has several layers. The first part goes first
    part: integer().notNull().default(0),
    quantity: integer().notNull(),
    remaining: integer().notNull(),
    totalMinor: money('total_minor'),
    // The share of the units left
    remainingMinor: money('remaining_minor'),
    // The shop's when the units came in or their cost was entered. Null when the shop's was not known yet
    currency: text(),
    receivedAt: at('received_at').notNull(),
    // The movement's: between layers of the same time, the first recorded goes first
    seq: bigint({ mode: 'number' }).notNull(),
  },
  (t) => [
    index('cost_layers_variant_idx').on(t.instance, t.shopId, t.variantId, t.receivedAt, t.seq),
    index('cost_layers_movement_idx').on(t.instance, t.shopId, t.movementId),
  ],
)

// Which layers a movement took its units from. Without a layer: units that went before any stock had arrived for them
export const layerAllocations = inventory.table(
  'layer_allocations',
  {
    id: uuid().primaryKey().defaultRandom(),
    seq: bigserial({ mode: 'number' }).notNull(),
    ...key,
    movementId: uuid('movement_id').notNull(),
    layerId: uuid('layer_id'),
    quantity: integer().notNull(),
    costMinor: money('cost_minor'),
  },
  (t) => [
    index('layer_allocations_layer_idx').on(t.instance, t.shopId, t.layerId, t.seq),
    index('layer_allocations_movement_idx').on(t.instance, t.shopId, t.movementId),
  ],
)

// Every change that staff made to what a layer cost. The amounts are of `quantity` units, each in its own currency
export const costChanges = inventory.table(
  'cost_changes',
  {
    id: uuid().primaryKey().defaultRandom(),
    ...key,
    layerId: uuid('layer_id').notNull(),
    quantity: integer(),
    oldMinor: money('old_minor'),
    oldCurrency: text('old_currency'),
    newMinor: money('new_minor'),
    currency: text(),
    // The removal of the variant that the cost was carried over from
    fromMovementId: uuid('from_movement_id'),
    reason: text().notNull(),
    userId: text('user_id').notNull(),
    at: at('at').notNull().defaultNow(),
  },
  (t) => [
    index('cost_changes_layer_idx').on(t.instance, t.shopId, t.layerId),
    index('cost_changes_from_idx').on(t.instance, t.shopId, t.fromMovementId),
  ],
)

// A copy of the order, for margins. No customer data: no name, email, phone or address
export const orders = inventory.table(
  'orders',
  {
    ...key,
    orderId: text('order_id').notNull(),
    number: text().notNull(),
    channelId: text('channel_id'),
    currency: text().notNull(),
    placedAt: at('placed_at').notNull(),
    createdEventAt: at('created_event_at'),
    financialStatus: text('financial_status').notNull(),
    cancelledAt: at('cancelled_at'),
    cancelEventAt: at('cancel_event_at'),
    totalMinor: money('total_minor').notNull(),
    taxesIncluded: boolean('taxes_included').notNull().default(false),
    taxLines: jsonb('tax_lines')
      .$type<{ title: string; ratePercent: number; amountMinor: number }[]>()
      .notNull()
      .default([]),
    refundedMinor: money('refunded_minor').notNull().default(0),
    refundIds: text('refund_ids')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    // As on `variants`
    stateAt: at('state_at'),
  },
  (t) => [primaryKey({ columns: [t.instance, t.shopId, t.orderId] })],
)

export const orderLines = inventory.table(
  'order_lines',
  {
    ...key,
    lineId: text('line_id').notNull(),
    orderId: text('order_id').notNull(),
    variantId: text('variant_id'),
    productId: text('product_id'),
    title: text().notNull(),
    variantTitle: text('variant_title'),
    sku: text(),
    unitPriceMinor: money('unit_price_minor').notNull(),
    quantity: integer().notNull(),
    discountMinor: money('discount_minor').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.instance, t.shopId, t.lineId] }),
    index('order_lines_order_idx').on(t.instance, t.shopId, t.orderId),
    index('order_lines_variant_idx').on(t.instance, t.shopId, t.variantId),
  ],
)

// Webhooks as they arrive, unique by `webhook-id`, so a redelivery is ignored. The payload holds no customer data
export const inbox = inventory.table(
  'inbox',
  {
    ...key,
    webhookId: text('webhook_id').notNull(),
    type: text().notNull(),
    payload: jsonb().notNull(),
    eventAt: at('event_at').notNull(),
    receivedAt: at('received_at').notNull().defaultNow(),
    processedAt: at('processed_at'),
    attempts: integer().notNull().default(0),
    nextAttemptAt: at('next_attempt_at').notNull().defaultNow(),
    error: text(),
  },
  (t) => [
    primaryKey({ columns: [t.instance, t.shopId, t.webhookId] }),
    index('inbox_unprocessed_idx')
      .on(t.receivedAt)
      .where(sql`${t.processedAt} is null`),
  ],
)

// Stock changes waiting to reach the store; `id` is the `adjustmentId` the store uses to ignore a repeat
export const outbox = inventory.table(
  'outbox',
  {
    id: uuid().primaryKey().defaultRandom(),
    ...key,
    variantId: text('variant_id').notNull(),
    delta: integer().notNull(),
    startTracking: boolean('start_tracking').notNull().default(false),
    kind: text().$type<'adjustment' | 'receipt' | 'reversal' | 'restore'>().notNull(),
    detail: jsonb().notNull().default({}),
    movementId: uuid('movement_id'),
    status: text().$type<'pending' | 'done' | 'refused'>().notNull().default('pending'),
    refusal: text(),
    attempts: integer().notNull().default(0),
    nextAttemptAt: at('next_attempt_at').notNull().defaultNow(),
    createdAt: at('created_at').notNull().defaultNow(),
    userId: text('user_id'),
  },
  (t) => [index('outbox_due_idx').on(t.status, t.nextAttemptAt)],
)

// Live stock that differs from the ledger, for a variant. All of it is of the last check that found this difference
export const drifts = inventory.table(
  'drifts',
  {
    ...key,
    variantId: text('variant_id').notNull(),
    difference: integer().notNull(),
    // The store's number at `read_at`
    liveQuantity: integer('live_quantity').notNull(),
    readAt: at('read_at').notNull(),
    // Of this same difference, by the app's clock
    firstSeenAt: at('first_seen_at').notNull(),
    lastSeenAt: at('last_seen_at').notNull(),
    // What the last check found when that was another difference. It takes over when the next check finds it too
    otherDifference: integer('other_difference'),
  },
  (t) => [primaryKey({ columns: [t.instance, t.shopId, t.variantId] })],
)

// Who the shop buys from. `contact` is a business contact that staff typed, never a customer's
export const suppliers = inventory.table(
  'suppliers',
  {
    id: uuid().primaryKey().defaultRandom(),
    ...key,
    name: text().notNull(),
    contact: text(),
    notes: text(),
    archivedAt: at('archived_at'),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [index('suppliers_shop_idx').on(t.instance, t.shopId, t.createdAt)],
)

export const purchaseOrders = inventory.table(
  'purchase_orders',
  {
    // The `requestId` of the form that made it, so a form sent twice makes one
    id: uuid().primaryKey(),
    ...key,
    number: text().notNull(),
    supplierId: uuid('supplier_id').notNull(),
    // As it was then
    supplierName: text('supplier_name').notNull(),
    status: text().$type<PoStatus>().notNull().default('draft'),
    // The shop's when the order was made. The costs of its lines are in it
    currency: text().notNull(),
    note: text(),
    orderedAt: at('ordered_at'),
    expectedOn: date('expected_on'),
    createdBy: text('created_by').notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('purchase_orders_number_key').on(t.instance, t.shopId, t.number),
    index('purchase_orders_shop_idx').on(t.instance, t.shopId, t.createdAt),
    check('purchase_orders_status_check', sql`${t.status} in (${list(PO_STATUSES)})`),
  ],
)

export const purchaseOrderLines = inventory.table(
  'purchase_order_lines',
  {
    id: uuid().primaryKey().defaultRandom(),
    ...key,
    purchaseOrderId: uuid('purchase_order_id').notNull(),
    position: integer().notNull(),
    variantId: text('variant_id').notNull(),
    title: text().notNull(),
    sku: text(),
    quantity: integer().notNull(),
    unitCostMinor: money('unit_cost_minor').notNull(),
    received: integer().notNull().default(0),
  },
  (t) => [unique('purchase_order_lines_variant_key').on(t.instance, t.shopId, t.purchaseOrderId, t.variantId)],
)

// Goods that arrived for a purchase order, in one go
export const receipts = inventory.table(
  'receipts',
  {
    // The `requestId` of the form that made it, so a form sent twice receives once
    id: uuid().primaryKey(),
    ...key,
    purchaseOrderId: uuid('purchase_order_id').notNull(),
    locationId: uuid('location_id').notNull(),
    receivedAt: at('received_at').notNull().defaultNow(),
    // Extra costs, in the order's currency. The lines hold their shares
    freightMinor: money('freight_minor').notNull(),
    dutyMinor: money('duty_minor').notNull(),
    otherMinor: money('other_minor').notNull(),
    note: text(),
    userId: text('user_id').notNull(),
  },
  (t) => [index('receipts_order_idx').on(t.instance, t.shopId, t.purchaseOrderId)],
)

// `id` is also the outbox row that gives the units to the store. The row that takes them back has the id of the movement
export const receiptLines = inventory.table(
  'receipt_lines',
  {
    id: uuid().primaryKey(),
    ...key,
    receiptId: uuid('receipt_id').notNull(),
    purchaseOrderLineId: uuid('purchase_order_line_id').notNull(),
    variantId: text('variant_id').notNull(),
    quantity: integer().notNull(),
    // What the units cost, and their share of the receipt's extra costs
    goodsMinor: money('goods_minor').notNull(),
    extraMinor: money('extra_minor').notNull(),
    movementId: uuid('movement_id').notNull().unique(),
    reversedAt: at('reversed_at'),
  },
  (t) => [index('receipt_lines_receipt_idx').on(t.instance, t.shopId, t.receiptId)],
)
