import { WebContentsView, type Session } from 'electron'
import { restrictedPreferences } from '../link-actions'
import type { JarCookie, SameSite, SourceCookie } from './types'
import { cookieIdentity } from './sites'

type CookieTarget = {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>
}

export type WriteReceipt = {
  written: number
  rejected: number
  rejectedIndexes?: ReadonlySet<number>
}

export interface CookieJar {
  readAll(): Promise<JarCookie[]>
  write(cookies: SourceCookie[]): Promise<WriteReceipt>
  remove(cookies: Array<Pick<SourceCookie, 'name' | 'domain' | 'path' | 'partitionKey'>>): Promise<void>
  flush(): Promise<void>
  dispose(): Promise<void>
}

function cdpSameSite(value: SameSite): 'Strict' | 'Lax' | 'None' | undefined {
  if (value === 'strict') return 'Strict'
  if (value === 'lax') return 'Lax'
  if (value === 'no_restriction') return 'None'
  return undefined
}

function ownSameSite(value: unknown): SameSite {
  if (value === 'Strict') return 'strict'
  if (value === 'Lax') return 'lax'
  if (value === 'None') return 'no_restriction'
  return 'unspecified'
}

function normalizedDomain(domain: string) {
  return domain.toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '')
}

function partitionOf(cookie: { partitionKey?: { topLevelSite: string; hasCrossSiteAncestor: boolean } }) {
  return cookie.partitionKey
    ? JSON.stringify([cookie.partitionKey.topLevelSite, cookie.partitionKey.hasCrossSiteAncestor])
    : ''
}

type StaleIndex = {
  exactDomain: Map<string, string[]>
  domainCookies: Map<string, string[]>
  parentSuffix: Map<string, string[]>
  values: Set<string>
}

function addTarget(index: StaleIndex, cookie: SourceCookie) {
  const domain = normalizedDomain(cookie.domain)
  const path = cookie.path || '/'
  const add = (map: Map<string, string[]>, key: string) => {
    const paths = map.get(key) ?? []
    paths.push(path)
    map.set(key, paths)
  }
  add(index.exactDomain, domain)
  if (!cookie.hostOnly) add(index.domainCookies, domain)
  for (let at = domain.indexOf('.'); at !== -1; at = domain.indexOf('.', at + 1)) {
    add(index.parentSuffix, domain.slice(at + 1))
  }
}

function coversPath(livePath: string, targets: string[] | undefined) {
  return !!targets?.some((target) =>
    livePath === target || (livePath.startsWith(target) && (target.endsWith('/') || livePath[target.length] === '/')))
}

function isCovered(live: { domain: string; path?: string; hostOnly: boolean }, index: StaleIndex) {
  const domain = normalizedDomain(live.domain)
  const path = live.path || '/'
  if (coversPath(path, index.exactDomain.get(domain))) return true
  for (let at = domain.indexOf('.'); at !== -1; at = domain.indexOf('.', at + 1)) {
    if (coversPath(path, index.domainCookies.get(domain.slice(at + 1)))) return true
  }
  return !live.hostOnly && coversPath(path, index.parentSuffix.get(domain))
}

async function removeShadowedCookies(
  target: CookieTarget,
  live: JarCookie[],
  intended: SourceCookie[],
  verified: Set<string>,
) {
  const indexes = new Map<string, StaleIndex>()
  for (const cookie of intended) {
    const key = `${cookie.name}\u0000${partitionOf(cookie)}`
    let index = indexes.get(key)
    if (!index) {
      index = { exactDomain: new Map(), domainCookies: new Map(), parentSuffix: new Map(), values: new Set() }
      indexes.set(key, index)
    }
    index.values.add(cookie.value)
    if (verified.has(cookieIdentity(cookie))) addTarget(index, cookie)
  }
  for (const cookie of live) {
    const index = indexes.get(`${cookie.name}\u0000${partitionOf(cookie)}`)
    if (!index || index.values.has(cookie.value) || !isCovered(cookie, index)) continue
    try {
      await target.send('Network.deleteCookies', {
        name: cookie.name,
        domain: cookie.domain,
        path: cookie.path || '/',
        ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}),
      })
    } catch {
      /* stale shadow removal is best-effort */
    }
  }
}

export function toCdpCookie(cookie: SourceCookie): Record<string, unknown> {
  const host = cookie.domain.replace(/^\.+/, '')
  const url = new URL(`${cookie.secure ? 'https' : 'http'}://${host}/`).toString()
  const sameSite = cdpSameSite(cookie.sameSite)
  return {
    url,
    name: cookie.name,
    value: cookie.value,
    ...(cookie.hostOnly ? {} : { domain: cookie.domain }),
    path: cookie.path || '/',
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    ...(sameSite ? { sameSite } : {}),
    ...(cookie.expirationDate !== undefined ? { expires: cookie.expirationDate } : {}),
    ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}),
    ...(cookie.priority ? { priority: cookie.priority } : {}),
  }
}

export function fromCdpCookie(raw: unknown): JarCookie | null {
  if (typeof raw !== 'object' || raw === null) return null
  const cookie = raw as Record<string, unknown>
  if (typeof cookie.name !== 'string' || typeof cookie.value !== 'string' || typeof cookie.domain !== 'string') return null
  const domain = cookie.domain
  const expires = typeof cookie.expires === 'number' ? cookie.expires : undefined
  const session = cookie.session === true || expires === undefined || expires <= 0
  const partition = cookie.partitionKey
  const partitionKey = typeof partition === 'object' && partition !== null
    ? {
        topLevelSite: String((partition as { topLevelSite?: unknown }).topLevelSite ?? ''),
        hasCrossSiteAncestor: (partition as { hasCrossSiteAncestor?: unknown }).hasCrossSiteAncestor === true,
      }
    : undefined
  return {
    name: cookie.name,
    value: cookie.value,
    domain,
    hostOnly: !domain.startsWith('.'),
    path: typeof cookie.path === 'string' && cookie.path ? cookie.path : '/',
    secure: cookie.secure === true,
    httpOnly: cookie.httpOnly === true,
    sameSite: ownSameSite(cookie.sameSite),
    ...(session ? {} : expires !== undefined ? { expirationDate: expires } : {}),
    ...(partitionKey && partitionKey.topLevelSite ? { partitionKey } : {}),
    ...(typeof cookie.priority === 'string' && ['Low', 'Medium', 'High'].includes(cookie.priority)
      ? { priority: cookie.priority as 'Low' | 'Medium' | 'High' }
      : {}),
    session,
  }
}

function ensureActive(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error('Cookie 操作已取消')
}

async function readAllFrom(target: CookieTarget, signal?: AbortSignal): Promise<JarCookie[]> {
  ensureActive(signal)
  const result = await target.send('Network.getAllCookies') as { cookies?: unknown[] }
  return (result.cookies ?? []).flatMap((item) => {
    const cookie = fromCdpCookie(item)
    return cookie ? [cookie] : []
  })
}

async function writeWithTarget(target: CookieTarget, cookies: SourceCookie[], signal?: AbortSignal) {
  const cdpCookies = cookies.map(toCdpCookie)
  for (let offset = 0; offset < cdpCookies.length; offset += 200) {
    ensureActive(signal)
    const chunk = cdpCookies.slice(offset, offset + 200)
    try {
      await target.send('Network.setCookies', { cookies: chunk })
    } catch {
      for (const cookie of chunk) {
        ensureActive(signal)
        try { await target.send('Network.setCookie', cookie) } catch { /* verified below */ }
      }
    }
  }
  // Read back and retry only the cookies that did not land. This catches
  // partial batch failures and values overwritten by a stale cookie.
  ensureActive(signal)
  let verified = await verifiedIdentities(target, cookies, signal)
  let missing = cookies.filter((cookie) => !verified.has(cookieIdentity(cookie)))
  for (const cookie of missing) {
    ensureActive(signal)
    try { await target.send('Network.setCookie', toCdpCookie(cookie)) } catch { /* counted below */ }
  }
  if (missing.length > 0) verified = await verifiedIdentities(target, cookies, signal)
  missing = cookies.filter((cookie) => !verified.has(cookieIdentity(cookie)))
  try {
    const live = await readAllFrom(target, signal)
    await removeShadowedCookies(target, live, cookies, verified)
  } catch {
    /* verification already succeeded; stale cleanup is best-effort */
  }
  const written = cookies.length - missing.length
  // Indexes let the caller attribute partial failures without exposing values.
  const rejectedIndexes = new Set<number>()
  if (missing.length) {
    cookies.forEach((cookie, index) => {
      if (!verified.has(cookieIdentity(cookie))) rejectedIndexes.add(index)
    })
  }
  return { written, rejected: missing.length, rejectedIndexes }
}

async function verifiedIdentities(target: CookieTarget, cookies: SourceCookie[], signal?: AbortSignal) {
  const live = await readAllFrom(target, signal)
  const values = new Map<string, Set<string>>()
  for (const cookie of live) {
    const key = cookieIdentity(cookie)
    const set = values.get(key) ?? new Set()
    set.add(cookie.value)
    values.set(key, set)
  }
  const verified = new Set<string>()
  for (const cookie of cookies) {
    const key = cookieIdentity(cookie)
    if (values.get(key)?.has(cookie.value)) verified.add(key)
  }
  return verified
}

export async function writePlannedCookies(jar: CookieJar, cookies: SourceCookie[]) {
  return jar.write(cookies)
}

export async function createCookieJar(session: Session, signal?: AbortSignal): Promise<CookieJar> {
  if (signal?.aborted) throw new Error('Cookie 操作已取消')
  const view = new WebContentsView({ webPreferences: restrictedPreferences(session) })
  const wc = view.webContents
  let attached = false
  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    try {
      if (attached) wc.debugger.detach()
    } catch { /* ignore */ }
    attached = false
    try { view.webContents.close({ waitForBeforeUnload: false }) } catch { /* ignore */ }
  }
  try {
    try { await wc.loadURL('about:blank') } catch { /* a blank target is enough for CDP */ }
    if (signal?.aborted) throw new Error('Cookie 操作已取消')
    wc.debugger.attach('1.3')
    attached = true
    try { await wc.debugger.sendCommand('Network.enable') } catch { /* optional */ }
    const debug = wc.debugger
    const target: CookieTarget = {
      send: (method, params) => debug.sendCommand(method, params),
    }
    return {
      async readAll() {
        return readAllFrom(target)
      },
      async write(cookies) {
        return writeWithTarget(target, cookies, signal)
      },
      async remove(cookies) {
        for (const cookie of cookies) {
          ensureActive(signal)
          try {
            await target.send('Network.deleteCookies', {
              name: cookie.name,
              domain: cookie.domain,
              path: cookie.path || '/',
              ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}),
            })
          } catch {
            /* a stale cookie may disappear between read and delete */
          }
        }
      },
      async flush() {
        await session.cookies.flushStore()
      },
      async dispose() {
        await dispose()
      },
    }
  } catch (error) {
    await dispose()
    throw error
  }
}
