import { adminFn, adminPostFn } from '@/lib/server-fn'
import { approve, readRequest, type Approval } from '@/mcp/approval'
import { backToAssistant, destinationOf } from '@/mcp/oauth'
import { mcpUrl } from '@/mcp/server'

export const getAssistantAddress = adminFn.handler(() => mcpUrl())

/** Null when the request is not a valid one: never send the browser to an address that was not checked */
export const loadConnectRequest = adminFn
  .validator((packed: string) => packed)
  .handler(async ({ data, context }) => {
    const request = await readRequest(data)
    if (!request) return null
    return {
      assistant: request.client.client_name,
      shopId: context.shopId,
      shopName: context.shop.name,
      destination: destinationOf(request.params.redirect_uri),
      cancelHref: backToAssistant(request.params, { error: 'access_denied' }),
    }
  })

export const approveConnectRequest = adminPostFn
  .validator((input: Approval) => input)
  .handler(({ data, context }) => approve(data, context))
