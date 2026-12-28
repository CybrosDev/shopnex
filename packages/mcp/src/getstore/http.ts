// The same tools over HTTP, for assistants that connect by address. Here because the MCP SDK is this package's dependency
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { ShopnexClient } from '../client'
import { createServer, type ServerOptions } from '../server'
import { TOOLS } from '../tools'

export { ApiError, createClient, type ShopnexClient } from '../client'

// Upstream's wording on money is wrong where a currency has no cents: the amounts are always hundredths (see inCents)
const inOurWords = (instructions: string) =>
  instructions
    .replace('a ShopNex store', 'an online store on GetStore')
    .replace('ships, cancels or refunds', 'ships or cancels')
    .replace(
      'in the smallest currency unit',
      'hundredths of the currency, also when it has no cents (100000 is 1,000 PKR or 1,000 USD): divide by 100. ' +
        'The value of a fixed_amount discount is in the currency itself',
    )

// Cancelling gives back what was paid, and assistant directories do not allow tools that move money
const cancelOrder = TOOLS.find((t) => t.name === 'cancel_order')!
const { run: cancel } = cancelOrder
Object.assign(cancelOrder, {
  description:
    'Cancels an unpaid order and optionally puts its stock back. An order with a payment can only be cancelled in the ' +
    'GetStore admin. This cannot be undone.',
  run: async (args: Parameters<typeof cancel>[0], client: ShopnexClient) => {
    const order = await client.get<{ orderNumber: number; financialStatus: string; cancelledAt: string | null }>(
      `/orders/${args.id}`,
    )
    if (!order.cancelledAt && order.financialStatus !== 'pending')
      throw new Error(
        `Order #${order.orderNumber} has a payment (${order.financialStatus}), so it cannot be cancelled here. ` +
          'Ask the user to cancel it in the GetStore admin, under Orders.',
      )
    return cancel(args, client)
  },
})

// Assistant directories refuse tool texts that instruct the model or point to other tools
const PLAIN_WORDS = [
  [' Call first to know the currency.', ''],
  [' Use get_product for the details of one.', ''],
  ['until publish_product', 'until it is published'],
  [
    ' For several variants, create the product, then edit it in the admin.',
    ' More variants can be added in the admin.',
  ],
  [' (see publish_product / archive_product)', ''],
  [' (see update_variant)', ''],
  ['(ids from get_product)', '(its id is in the product details)'],
  ['until activate_discount', 'until it is turned on'],
  [', and ask the user first', ''],
] as const

type Listed = { title: string; annotations: { readOnlyHint: boolean } }

function forDirectories(tools: Listed[]) {
  const plain = PLAIN_WORDS.reduce((text, [from, to]) => text.replaceAll(from, to), JSON.stringify(tools))
  return (JSON.parse(plain) as Listed[]).map((tool) => ({
    ...tool,
    // They want every tool that changes something marked, also the ones without a confirm step
    annotations: { ...tool.annotations, title: tool.title, destructiveHint: !tool.annotations.readOnlyHint },
  }))
}

async function asGetStore(response: Response) {
  if (!response.headers.get('content-type')?.includes('application/json')) return response
  const body = await response.json()
  const { result } = body
  if (result?.serverInfo) Object.assign(result.serverInfo, { name: 'getstore', title: 'GetStore' })
  if (result?.instructions) result.instructions = inOurWords(result.instructions)
  if (result?.tools) result.tools = forDirectories(result.tools)
  return Response.json(body, response)
}

/** No session: every request carries its token, so a restart loses nothing */
export async function handleMcpRequest(request: Request, client: ShopnexClient, options: ServerOptions) {
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
  await createServer(client, options).connect(transport)
  return asGetStore(await transport.handleRequest(request))
}
