// /api/mcp: where assistants connect. The approval page is /admin/connect-assistant
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { cors } from 'hono/cors'
import { app as api } from '@shopnex/api'
import { marketplaceService } from '@shopnex/apps'
import { hasScope } from '@shopnex/core/scopes'
import type { ApiScope } from '@shopnex/core/schema'
import { createApiToken } from '@shopnex/tenancy'
import { createClient, handleMcpRequest } from '../../../../packages/mcp/src/getstore/http'
import { assistantTokenName } from '@/lib/assistants'
import { resolveAccessToken, sealToken } from './access'
import { withoutRefunds } from './cancel-unpaid'
import { createCodes, packRequest, registerClient } from './oauth'
import { inCents } from './shop-client'

const BASE = '/api/mcp'
export const mcpUrl = async () => (await marketplaceService.instanceUrl()) + BASE

type Grant = { shopId: string; userId: string; assistant: string; scopes: ApiScope[] }
export const codes = createCodes<Grant>()

export const mcp = new Hono({ strict: false }).basePath(BASE)
mcp.use(cors({ origin: '*', exposeHeaders: ['WWW-Authenticate'] }))
mcp.use(bodyLimit({ maxSize: 1024 * 1024 }))

mcp.get('/.well-known/oauth-protected-resource', async (c) => {
  const url = await mcpUrl()
  return c.json({ resource: url, authorization_servers: [url], resource_name: 'GetStore' })
})

// Under /api, which is all the proxy sends here. Clients look for this name last; OpenID Connect requires the last three
mcp.get('/.well-known/openid-configuration', async (c) => {
  const url = await mcpUrl()
  const { origin } = new URL(url)
  return c.json({
    issuer: url,
    authorization_endpoint: `${url}/authorize`,
    token_endpoint: `${url}/token`,
    registration_endpoint: `${url}/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    jwks_uri: `${origin}/api/v1/oauth/jwks`,
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['EdDSA'],
  })
})

mcp.post('/register', async (c) => {
  const registered = registerClient(await c.req.json().catch(() => null))
  if (!registered)
    return c.json({ error: 'invalid_redirect_uri', error_description: 'This assistant is not supported' }, 400)
  return c.json(
    {
      ...registered.client,
      client_id: registered.clientId,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
    },
    201,
  )
})

mcp.get('/authorize', (c) =>
  c.redirect(`/admin/connect-assistant?request=${packRequest(new URL(c.req.url).searchParams)}`),
)

mcp.post('/token', async (c) => {
  c.header('Cache-Control', 'no-store')
  const form = await c.req.parseBody()
  const field = (name: string) => (typeof form[name] === 'string' ? form[name] : undefined)
  if (field('grant_type') !== 'authorization_code') return c.json({ error: 'unsupported_grant_type' }, 400)
  const grant = codes.redeem({
    code: field('code') ?? '',
    clientId: field('client_id') ?? '',
    redirectUri: field('redirect_uri'),
    verifier: field('code_verifier') ?? '',
  })
  if (!grant) return c.json({ error: 'invalid_grant', error_description: 'Expired or already used' }, 400)
  const { token } = await createApiToken(grant.shopId, {
    name: assistantTokenName(grant.assistant),
    scopes: grant.scopes,
    createdById: grant.userId,
  })
  // No expiry: it works until the shop disconnects it
  return c.json({ access_token: sealToken(token), token_type: 'Bearer', scope: grant.scopes.join(' ') })
})

mcp.all('/', async (c) => {
  const bearer = c.req.header('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1]
  const access = bearer ? await resolveAccessToken(bearer) : null
  if (!access) {
    const metadata = `${await mcpUrl()}/.well-known/oauth-protected-resource`
    c.header('WWW-Authenticate', `Bearer ${bearer ? 'error="invalid_token", ' : ''}resource_metadata="${metadata}"`)
    return c.json({ error: 'invalid_token' }, 401)
  }
  if (c.req.method !== 'POST') return c.json({ error: 'method_not_allowed' }, 405, { Allow: 'POST' })
  const client = createClient({
    url: new URL(c.req.url).origin,
    token: access.apiToken,
    // Straight into the API in this process, which checks the token's permissions on every call
    fetch: async (input, init) => api.fetch(new Request(input, init)),
  })
  const safe = withoutRefunds(client, access.shop.id, access.token.scopes)
  return handleMcpRequest(c.req.raw, inCents(safe, access.shop.currency), {
    readOnly: !hasScope(access.token.scopes, 'write_products'),
  })
})
