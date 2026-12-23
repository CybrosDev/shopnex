// Adds or removes stock of one variant for the Inventory app. Safe to retry: the app sends an `adjustmentId`, and the
// answer to the last 500 ids is kept in the app's own storage (app data), so a repeat changes nothing and answers the same.
import { ORPCError } from '@orpc/server'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { appData, appInstallations } from '@shopnex/apps/schema'
import { productVariants } from '@shopnex/catalog/schema'
import { db } from '@shopnex/db'
import { emit } from '@shopnex/webhooks'
import { scoped } from '../orpc'

const KEY = 'getstore.stock-adjustments'
const REMEMBERED = 500

interface Done {
  id: string
  q: number
  at: string
}

const result = z.object({ inventoryQuantity: z.number().int(), applied: z.boolean(), updatedAt: z.string() })

const conflict = (code: 'NOT_TRACKED' | 'INSUFFICIENT_STOCK', message: string, data?: { available: number }) =>
  new ORPCError('CONFLICT', { message, data: { code, ...data } })

const adjust = scoped('write_products')
  .use(({ context, next }) => {
    if (!context.token?.appId) throw new ORPCError('FORBIDDEN', { message: "Only an app's own token can adjust stock" })
    return next({ context: { token: context.token } })
  })
  .route({ method: 'POST', path: '/admin/variants/{variantId}/adjust-stock' })
  .input(
    z.object({
      variantId: z.uuid(),
      adjustmentId: z.uuid(),
      delta: z
        .number()
        .int()
        .min(-1_000_000)
        .max(1_000_000)
        .refine((n) => n !== 0, 'delta cannot be 0'),
      startTracking: z.boolean().optional(),
    }),
  )
  .output(result)
  .handler(({ input, context }) =>
    db.transaction(async (tx) => {
      const shopId = context.shop.id
      const [installation] = await tx
        .select({ id: appInstallations.id })
        .from(appInstallations)
        .where(and(eq(appInstallations.apiTokenId, context.token.id), isNull(appInstallations.uninstalledAt)))
      if (!installation) throw new ORPCError('FORBIDDEN', { message: 'App is not installed' })

      // Locks the app's list of ids: adjustments of one app run one after another, so a repeat sees the first
      await tx.insert(appData).values({ installationId: installation.id, key: KEY, value: [] }).onConflictDoNothing()
      const [row] = await tx
        .select({ value: appData.value })
        .from(appData)
        .where(and(eq(appData.installationId, installation.id), eq(appData.key, KEY)))
        .for('update')
      const done = (row?.value ?? []) as Done[]

      const before = done.find((d) => d.id === input.adjustmentId)
      if (before) return { inventoryQuantity: before.q, applied: false, updatedAt: before.at }

      const mine = and(eq(productVariants.shopId, shopId), eq(productVariants.id, input.variantId))
      const q = productVariants.inventoryQuantity
      const [changed] = await tx
        .update(productVariants)
        .set({ inventoryQuantity: sql`coalesce(${q}, 0) + ${input.delta}` })
        .where(
          and(
            mine,
            sql`coalesce(${q}, 0) + ${input.delta} >= 0`,
            input.startTracking ? undefined : sql`${q} is not null`,
          ),
        )
        .returning({
          id: productVariants.id,
          productId: productVariants.productId,
          sku: productVariants.sku,
          inventoryQuantity: productVariants.inventoryQuantity,
        })

      if (!changed) {
        const [variant] = await tx.select({ q }).from(productVariants).where(mine)
        if (!variant) throw new ORPCError('NOT_FOUND', { message: 'Variant not found' })
        if (variant.q === null && !input.startTracking)
          throw conflict('NOT_TRACKED', 'Stock is not tracked for this variant')
        throw conflict('INSUFFICIENT_STOCK', 'Not enough stock', { available: variant.q ?? 0 })
      }

      const at = new Date().toISOString()
      const quantity = changed.inventoryQuantity ?? input.delta // never null after the update; an untracked variant started at 0
      await tx
        .update(appData)
        .set({
          value: [...done, { id: input.adjustmentId, q: quantity, at }].slice(-REMEMBERED),
          updatedAt: new Date(),
        })
        .where(and(eq(appData.installationId, installation.id), eq(appData.key, KEY)))
      await emit(tx, shopId, 'inventory.updated', () => ({
        variantId: changed.id,
        productId: changed.productId,
        sku: changed.sku,
        inventoryQuantity: quantity,
        change: input.delta,
        reason: 'edit',
        adjustmentId: input.adjustmentId,
        updatedAt: at,
      }))
      return { inventoryQuantity: quantity, applied: true, updatedAt: at }
    }),
  )

export const stock = { adjust }
