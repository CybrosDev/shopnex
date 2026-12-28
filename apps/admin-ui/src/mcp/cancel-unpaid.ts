// Cancels under the order's lock: the Admin API would refund a payment that arrives after the tool's own check
import { hasScope } from '@shopnex/core/scopes'
import type { ApiScope } from '@shopnex/core/schema'
import { db } from '@shopnex/db'
import { createLogger } from '@shopnex/log'
import { type CancelInput, OrderError, orderService } from '@shopnex/orders'
import type { ShopnexClient } from '../../../../packages/mcp/src/getstore/http'

const log = createLogger('mcp')
const CANCEL_PATH = /^\/orders\/([^/]+)\/cancel$/

export async function cancelUnpaid(shopId: string, orderId: string, input: CancelInput) {
  try {
    return await db.transaction(async (tx) => {
      const order = await orderService.cancel(shopId, orderId, { ...input, onlyIfUnpaid: true }, tx)
      // onlyIfUnpaid lets an order partly paid with a gift card through: throwing undoes the cancellation and its refund
      if (order?.financialStatus !== 'voided')
        throw new OrderError('INVALID_STATUS_TRANSITION', 'The order has a payment. Cancel it in the GetStore admin')
      return order
    })
  } catch (error) {
    if (error instanceof OrderError) throw error
    // The tools pass on an error's message, and a database error's holds the query and its values
    log.error({ err: error, orderId }, 'cancelling an order for an assistant failed')
    throw new Error('Could not cancel the order. Try again later', { cause: error })
  }
}

/** Sends every cancellation through cancelUnpaid, in place of the Admin API */
export const withoutRefunds = (api: ShopnexClient, shopId: string, scopes: ApiScope[]): ShopnexClient => ({
  ...api,
  send: async <T>(method: Parameters<ShopnexClient['send']>[0], path: string, body?: unknown) => {
    const orderId = method === 'POST' && path.match(CANCEL_PATH)?.[1]
    if (!orderId) return api.send<T>(method, path, body)
    if (!hasScope(scopes, 'write_orders')) throw new Error('This assistant may not change orders')
    return (await cancelUnpaid(shopId, orderId, body as CancelInput)) as T
  },
})
