// OAuth for assistants. The shop owner's sign-in is the admin's own; what an assistant gets is an ordinary API token
import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'

const CODE_TTL_MS = 5 * 60_000
const MAX_CLIENT_ID = 3000
// Programs on the owner's own computer
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]']
// Known desktop apps only: other schemes run code or open a website the approval page can't name (microsoft-edge:, intent:)
const APP_PROTOCOLS = ['cursor:', 'vscode:', 'vscode-insiders:', 'windsurf:']

/** Any assistant may ask: a website over https, a program on the own computer, or a desktop app we know */
function mayRedirectTo(uri: string) {
  if (!URL.canParse(uri)) return false
  const { protocol, hostname, username, password } = new URL(uri)
  // https://assistant.example@evil.example reads as another site
  if (username || password) return false
  if (protocol === 'http:') return LOOPBACK_HOSTS.includes(hostname)
  return protocol === 'https:' || APP_PROTOCOLS.includes(protocol)
}

/** Where the access goes, in words: an assistant chooses its own name, but not this. With the path: hosts can be shared */
export function destinationOf(uri: string) {
  const { protocol, hostname, host, pathname } = new URL(uri)
  if (LOOPBACK_HOSTS.includes(hostname)) return 'a program on this computer'
  return protocol === 'https:' ? host + pathname : `the ${protocol.slice(0, -1)} app on this computer`
}

// Hidden characters can blank the name or turn around the text next to it
const visible = (name: string) => name.replace(/[\p{Cc}\p{Cf}]/gu, '')

const registration = z.object({
  client_name: z.string().transform(visible).pipe(z.string().trim().min(1).max(60)).catch('AI assistant'),
  redirect_uris: z.array(z.string().max(500).refine(mayRedirectTo)).min(1).max(20),
})
export type AssistantClient = z.infer<typeof registration>

/** The client id holds the registration itself, so there is nothing to store. It is checked again whenever it is read */
export function registerClient(input: unknown) {
  const { data } = registration.safeParse(input)
  const clientId = data && Buffer.from(JSON.stringify(data)).toString('base64url')
  return data && clientId && clientId.length <= MAX_CLIENT_ID ? { clientId, client: data } : null
}

function readClient(clientId: string): AssistantClient | null {
  try {
    return registration.parse(JSON.parse(Buffer.from(clientId, 'base64url').toString()))
  } catch {
    return null
  }
}

// A program may listen on another port each time (RFC 8252)
const withoutLoopbackPort = (uri: string) => {
  const url = new URL(uri)
  if (LOOPBACK_HOSTS.includes(url.hostname)) url.port = ''
  return url.href
}

export const connectParams = z.object({
  client_id: z.string().max(MAX_CLIENT_ID),
  redirect_uri: z.string().max(500).refine(mayRedirectTo),
  response_type: z.literal('code'),
  code_challenge: z.string().regex(/^[\w-]{43}$/),
  code_challenge_method: z.literal('S256'),
  state: z.string().max(2000).optional(),
  resource: z.string().max(500).optional(),
})
export type ConnectParams = z.infer<typeof connectParams>

/** One opaque value for the approval page: the admin's router would turn state=123456 into a number and change long ones */
export const packRequest = (query: URLSearchParams) => Buffer.from(query.toString()).toString('base64url')
export const unpackRequest = (packed: string) =>
  Object.fromEntries(new URLSearchParams(Buffer.from(packed, 'base64url').toString()))

/** The assistant that asks, or null when the request is not a valid one */
export function checkConnectRequest(input: unknown, mcpUrl: string) {
  const { data: params } = connectParams.safeParse(input)
  const client = params && readClient(params.client_id)
  if (!params || !client) return null
  if (params.resource && params.resource.replace(/\/$/, '') !== mcpUrl) return null
  const redirect = withoutLoopbackPort(params.redirect_uri)
  return client.redirect_uris.some((uri) => withoutLoopbackPort(uri) === redirect) ? { client, params } : null
}

export function backToAssistant({ redirect_uri, state }: ConnectParams, result: { code: string } | { error: string }) {
  const url = new URL(redirect_uri)
  for (const [key, value] of Object.entries({ ...result, state })) if (value) url.searchParams.set(key, value)
  return url.href
}

type Pending<T> = { params: ConnectParams; grant: T; expiresAt: number }

/** Approved but not collected yet. In memory: a restart within those minutes only means connecting again */
export function createCodes<T>() {
  const pending = new Map<string, Pending<T>>()
  return {
    issue(params: ConnectParams, grant: T, now = Date.now()) {
      for (const [code, { expiresAt }] of pending) if (expiresAt <= now) pending.delete(code)
      const code = randomBytes(32).toString('base64url')
      pending.set(code, { params, grant, expiresAt: now + CODE_TTL_MS })
      return code
    },
    /** Works once, for the client that asked and holds the verifier */
    redeem(input: { code: string; clientId: string; redirectUri?: string; verifier: string }, now = Date.now()) {
      const found = pending.get(input.code)
      pending.delete(input.code)
      if (!found || found.expiresAt <= now) return null
      const { params, grant } = found
      const challenge = createHash('sha256').update(input.verifier).digest('base64url')
      const matches =
        params.client_id === input.clientId &&
        params.code_challenge === challenge &&
        (input.redirectUri === undefined || params.redirect_uri === input.redirectUri)
      return matches ? grant : null
    },
  }
}
