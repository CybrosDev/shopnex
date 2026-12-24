import { assistantScopes, type AssistantAccess } from '@/lib/assistants'
import { backToAssistant, checkConnectRequest, unpackRequest } from './oauth'
import { codes, mcpUrl } from './server'

export type Approval = { packed: string; shownShop: string; access: AssistantAccess }

/** The assistant that asks, or null when the request is not a valid one */
export const readRequest = async (packed: string) => checkConnectRequest(unpackRequest(packed), await mcpUrl())

/** What pressing Allow does. The shop and user are the session's; returns where the browser goes next */
export async function approve({ packed, shownShop, access }: Approval, manager: { shopId: string; userId: string }) {
  // Another tab may have switched shops since the page named one
  if (shownShop !== manager.shopId)
    throw new Error('You switched to another shop. Reload this page and check the shop name')
  const request = await readRequest(packed)
  if (!request) throw new Error('This request has expired. Connect again from your assistant')
  const code = codes.issue(request.params, {
    shopId: manager.shopId,
    userId: manager.userId,
    assistant: request.client.client_name,
    scopes: assistantScopes({ write: access.write === true, customers: access.customers === true }),
  })
  return backToAssistant(request.params, { code })
}
