import { isIP } from 'node:net'
import type { BrowserCookieSite } from './types'
import type { SourceCookie } from './types'
import { getDomain } from './vendor/tldts.esm.min.js'

function normalizeHost(raw: string): string | null {
  let host = raw.trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '')
  if (!host || host.length > 253 || host.includes('..') || /[\s/\\@?#%]/.test(host)) return null
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (isIP(host)) return host
  if (host === 'localhost') return host
  if (!host.includes('.')) return null
  const labels = host.split('.')
  if (labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return null
  return host
}

/** Return the site/registrable-domain bucket used by the site picker. */
export function siteOfHost(raw: string): string | null {
  const host = normalizeHost(raw)
  if (!host) return null
  if (isIP(host) || host === 'localhost') return host
  const domain = getDomain(host, { allowPrivateDomains: true })
  if (domain) return domain
  return host
}

export function cookieMatchesSites(cookie: SourceCookie, sites: ReadonlySet<string>): boolean {
  const site = siteOfHost(cookie.domain)
  return !!site && sites.has(site)
}

export function siteCounts(
  cookies: Array<{ domain: string; expirationDate?: number }>,
  nowSeconds: number,
): BrowserCookieSite[] {
  const counts = new Map<string, number>()
  for (const cookie of cookies) {
    if (cookie.expirationDate !== undefined && cookie.expirationDate <= nowSeconds) continue
    const site = siteOfHost(cookie.domain)
    if (!site) continue
    counts.set(site, (counts.get(site) ?? 0) + 1)
  }
  return [...counts.entries()]
    .map(([site, count]) => ({ site, cookies: count }))
    .sort((a, b) => b.cookies - a.cookies || a.site.localeCompare(b.site))
}

export function cookieIdentity(cookie: {
  name: string
  domain: string
  path?: string
  hostOnly: boolean
  partitionKey?: SourceCookie['partitionKey']
}) {
  const domain = cookie.domain.toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '')
  const partition = cookie.partitionKey
    ? `${cookie.partitionKey.topLevelSite}|${cookie.partitionKey.hasCrossSiteAncestor ? '1' : '0'}`
    : ''
  return JSON.stringify([
    cookie.name,
    domain,
    cookie.path || '/',
    cookie.hostOnly ? '1' : '0',
    partition,
  ])
}

export function isGoogleIntegrityCookie(name: string, host: string): boolean {
  const names = new Set(['SIDCC', '__Secure-1PSIDCC', '__Secure-3PSIDCC', '__Secure-STRP', 'AEC'])
  if (!names.has(name)) return false
  const site = siteOfHost(host)
  return site === 'google.com'
}
