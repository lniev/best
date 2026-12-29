import { Resolver } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { parsePluginBinding } from '@best/contracts'
import type { DesktopConfig } from '../config'

// Mirror the server's public-unicast exclusions. The desktop resolves again on
// its own network and pins the address before it opens an embedded document.
const blocked = new BlockList()
for (const range of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.31.196.0/24', '192.52.193.0/24',
  '192.88.99.0/24', '192.168.0.0/16', '192.175.48.0/24', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3', '168.63.129.16/32',
  '2001::/23', '2001:db8::/32', '2002::/16', '2620:4f:8000::/48', '3fff::/20',
]) {
  const [network, prefix] = range.split('/')
  blocked.addSubnet(network, Number(prefix), isIP(network) === 4 ? 'ipv4' : 'ipv6')
}

function publicAddress(ip: string) {
  if (isIP(ip) === 4) return !blocked.check(ip, 'ipv4')
  return !ip.includes('%') && isIP(ip) === 6 && /^[23][a-f0-9]{3}:/i.test(ip) && !blocked.check(ip, 'ipv6')
}

function records(promise: Promise<string[]>) {
  return promise.catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENODATA') return []
    throw error
  })
}

function entries(value?: string) {
  return value?.trim() ? value.split(',').map(s => s.trim()) : []
}

export function pluginPolicy(config: DesktopConfig, env: NodeJS.ProcessEnv) {
  const domains = entries(env.PLUGIN_PROTECTED_DOMAINS).map(name => name.toLowerCase())
  const valid = domains.every(name => name.length <= 253 &&
    name.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))
  domains.push(new URL(config.origin).hostname)
  if (config.api) domains.push(new URL(config.api).hostname)
  const allowed = (name: string) => valid && parsePluginBinding('https://' + name)?.origin === 'https://' + name &&
    !domains.some(domain => domain === name || name.endsWith('.' + domain) || domain.endsWith('.' + name))
  const embeds = new Map<string, string>()
  try {
    const map: unknown = JSON.parse(env.BEST_DESKTOP_PLUGIN_EMBEDS ?? '{}')
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      for (const [url, digest] of Object.entries(map)) {
        if (parsePluginBinding(url)?.url === url && typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest))
          embeds.set(url, digest)
      }
    }
  } catch { /* No approved documents. Independent opening still works. */ }

  async function resolve(url: string, signal: AbortSignal) {
    signal.throwIfAborted()
    if (parsePluginBinding(url)?.url !== url) throw new Error()
    let name = new URL(url).hostname
    const resolver = new Resolver({ timeout: 1500, tries: 1 })
    const cancel = () => resolver.cancel()
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const visited = new Set<string>()
      while (allowed(name) && !visited.has(name) && visited.size < 8) {
        visited.add(name)
        const absolute = name + '.'
        const aliases = await records(resolver.resolveCname(absolute))
        signal.throwIfAborted()
        if (aliases.length > 1) break
        if (aliases.length) {
          name = aliases[0].toLowerCase().replace(/\.$/, '')
          continue
        }
        const [v4, v6] = await Promise.all([
          records(resolver.resolve4(absolute)), records(resolver.resolve6(absolute)),
        ])
        signal.throwIfAborted()
        const addresses = [...v4, ...v6]
        if (!addresses.length || addresses.length > 64 || !v4.every(ip => isIP(ip) === 4) ||
          !v6.every(ip => isIP(ip) === 6) || !addresses.every(publicAddress)) break
        return addresses[0]
      }
      throw new Error()
    } finally {
      signal.removeEventListener('abort', cancel)
      resolver.cancel()
    }
  }
  return { embeds, resolve }
}
