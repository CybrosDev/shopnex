// The same tools over HTTP, for assistants that connect by address. Here because the MCP SDK is this package's dependency
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { ShopnexClient } from '../client'
import { createServer, type ServerOptions } from '../server'

export { ApiError, createClient, type ShopnexClient } from '../client'

// Upstream's wording is wrong where a currency has no cents: the amounts are always hundredths (see inCents)
const withOurUnits = (instructions: string) =>
  instructions.replace(
    'in the smallest currency unit',
    'hundredths of the currency, also when it has no cents (100000 is 1,000 PKR or 1,000 USD): divide by 100. ' +
      'The value of a fixed_amount discount is in the currency itself',
  )

async function fixInstructions(response: Response) {
  if (!response.headers.get('content-type')?.includes('application/json')) return response
  const body = await response.json()
  if (body.result?.instructions) body.result.instructions = withOurUnits(body.result.instructions)
  return Response.json(body, response)
}

/** No session: every request carries its token, so a restart loses nothing */
export async function handleMcpRequest(request: Request, client: ShopnexClient, options: ServerOptions) {
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
  await createServer(client, options).connect(transport)
  return fixInstructions(await transport.handleRequest(request))
}
