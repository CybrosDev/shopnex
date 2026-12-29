// Whether a shop's address is in DNS yet. Asks the domain's own name servers: a public resolver keeps a "not found" for up to
// 30 minutes, so asking one too early would itself delay the store for its first visitors.
import { Resolver, resolve4, resolveNs } from 'node:dns/promises'

const MISSING = new Set(['ENOTFOUND', 'ENODATA'])
const isMissing = (error: unknown) => MISSING.has((error as { code?: string }).code ?? '')

/** Their addresses. One that cannot be looked up is left out: its "not found" says nothing about the shop's address. */
export async function nameServers(host: string, dns = { resolveNs, resolve4 }): Promise<string[]> {
  for (let zone = host; zone.includes('.'); zone = zone.slice(zone.indexOf('.') + 1)) {
    const names = await dns.resolveNs(zone).catch(() => [])
    if (names.length > 0)
      return (await Promise.all(names.slice(0, 2).map((name) => dns.resolve4(name).catch(() => [])))).flat()
  }
  return []
}

async function lookup(host: string) {
  // The zone is above the address itself: asking for the address would store the "not found" this avoids
  const servers = await nameServers(host.slice(host.indexOf('.') + 1))
  if (servers.length === 0) throw new Error('No name servers')
  const resolver = new Resolver({ timeout: 2000, tries: 1 })
  resolver.setServers(servers)
  return resolver.resolve4(host)
}

const live = new Set<string>()

/** False only when the name servers say the address does not exist: a failed lookup must not hide a working store */
export async function isAddressLive(host: string, find: (host: string) => Promise<string[]> = lookup) {
  if (live.has(host) || !host.includes('.') || host.endsWith('.localhost')) return true
  try {
    await find(host)
    live.add(host)
    return true
  } catch (error) {
    return !isMissing(error)
  }
}
