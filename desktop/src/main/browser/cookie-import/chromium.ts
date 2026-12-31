import { existsSync } from 'node:fs'
import { openReadonlySqlite, snapshotSqlite, tableColumns } from './snapshot'
import { decryptChromiumValue, encryptedCookieVersion, getChromiumKey } from './decrypt'
import { isGoogleIntegrityCookie, siteCounts, siteOfHost } from './sites'
import type { ResolvedCookieSource } from './sources'
import type {
  ChromiumKey,
  CookieImportWarning,
  SameSite,
  SourceCookie,
  SourceRead,
} from './types'
import { CookieImportError } from './types'

export type ChromiumReadOptions = {
  platform?: NodeJS.Platform
  now?: () => number
  getKey?: (service: string, account: string) => Promise<ChromiumKey | null>
}

type Row = Record<string, unknown>

function asNumber(value: unknown): number {
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'number') return value
  if (typeof value === 'string' && value.trim()) return Number(value)
  return 0
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8')
  return ''
}

function asBytes(value: unknown): Buffer | null {
  if (value instanceof Uint8Array) return Buffer.from(value)
  if (typeof value === 'string') return Buffer.from(value, 'binary')
  return null
}

function chromiumExpiry(raw: unknown): number | undefined {
  if (raw === 0 || raw === 0n || raw === '' || raw === null || raw === undefined) return undefined
  try {
    const micros = typeof raw === 'bigint' ? raw : BigInt(typeof raw === 'number' ? Math.round(raw) : String(raw))
    if (micros <= 0n) return undefined
    const seconds = Number(micros / 1000000n - 11644473600n)
    return seconds > 0 ? seconds : undefined
  } catch {
    return undefined
  }
}

function sameSiteFromChromium(raw: unknown): SameSite {
  const value = asNumber(raw)
  if (value === 0) return 'no_restriction'
  if (value === 1) return 'lax'
  if (value === 2) return 'strict'
  return 'unspecified'
}

function priorityFromChromium(raw: unknown): 'Low' | 'Medium' | 'High' {
  const value = asNumber(raw)
  return value === 0 ? 'Low' : value === 2 ? 'High' : 'Medium'
}

function flag(raw: unknown): boolean | null {
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'bigint') return raw === 0n ? false : raw === 1n ? true : null
  if (typeof raw === 'number') return raw === 0 ? false : raw === 1 ? true : null
  return null
}

function partitionFromRow(row: Row, columns: Set<string>): {
  status: 'unpartitioned'
} | {
  status: 'partitioned'
  key: { topLevelSite: string; hasCrossSiteAncestor: boolean }
} | {
  status: 'unreadable'
} {
  if (!columns.has('top_frame_site_key')) return { status: 'unpartitioned' }
  const raw = row.top_frame_site_key
  if (raw === '' || raw === null || raw === undefined) return { status: 'unpartitioned' }
  if (typeof raw !== 'string' || !columns.has('has_cross_site_ancestor')) return { status: 'unreadable' }
  let site: URL
  try {
    site = new URL(raw)
  } catch {
    return { status: 'unreadable' }
  }
  if (
    (site.protocol !== 'http:' && site.protocol !== 'https:') || !site.hostname ||
    site.username || site.password || site.port || site.pathname !== '/' || site.search || site.hash
  ) return { status: 'unreadable' }
  const crossSite = flag(row.has_cross_site_ancestor)
  if (crossSite === null) return { status: 'unreadable' }
  return {
    status: 'partitioned',
    key: { topLevelSite: site.origin, hasCrossSiteAncestor: crossSite },
  }
}

export async function readChromiumCookies(
  source: ResolvedCookieSource,
  options: ChromiumReadOptions = {},
): Promise<SourceRead> {
  if (!existsSync(source.cookiesPath)) {
    throw new CookieImportError('database-not-found', `未找到 ${source.label} 的 Cookie 数据库。`)
  }
  const snapshot = snapshotSqlite(source.cookiesPath)
  let db: ReturnType<typeof openReadonlySqlite> | undefined
  try {
    db = openReadonlySqlite(snapshot.databasePath)
    const columns = tableColumns(db, 'cookies')
    const rows = db.prepare('SELECT * FROM cookies ORDER BY rowid').all() as Row[]
    if (rows.length === 0) throw new CookieImportError('no-cookies', `在 ${source.label} 中没有找到 Cookie。`)
    let schemaVersion: number | null = null
    try {
      const meta = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as { value?: unknown } | undefined
      const parsed = Number(meta?.value)
      if (Number.isInteger(parsed) && parsed > 0) schemaVersion = parsed
    } catch { /* old DBs have no meta table */ }
    const now = options.now?.() ?? Date.now()
    const nowSeconds = now / 1000
    const getKey = options.getKey ?? (() => getChromiumKey(source))
    let key: ChromiumKey | null | undefined
    const keyFor = async (): Promise<ChromiumKey | null> => {
      if (key === undefined) {
        key = await getKey(source.keychain?.service ?? '', source.keychain?.account ?? '')
      }
      return key
    }
    const warnings: CookieImportWarning[] = []
    let appBound = 0
    let undecryptable = 0
    let partitionSkipped = 0
    let googleSkipped = 0
    const cookies: SourceCookie[] = []
    for (const row of rows) {
      const name = asText(row.name)
      const domain = asText(row.host_key)
      if (!name || !domain) continue
      if (isGoogleIntegrityCookie(name, domain)) {
        googleSkipped += 1
        continue
      }
      const expiry = chromiumExpiry(row.expires_utc)
      if (expiry !== undefined && expiry <= nowSeconds) continue
      const partition = partitionFromRow(row, columns)
      if (partition.status === 'unreadable') {
        partitionSkipped += 1
        continue
      }
      const encrypted = asBytes(row.encrypted_value)
      let value = asText(row.value)
      if (encrypted && encrypted.length > 0) {
        const version = encryptedCookieVersion(encrypted)
        if (version === 'v20') {
          appBound += 1
          continue
        }
        const loaded = await keyFor()
        if (!loaded) {
          throw new CookieImportError(
            'keychain-denied',
            `无法访问 ${source.label} 的 Cookie 加密密钥。请确认系统安全存储可用，并允许 Everon 读取后重试。`,
          )
        }
        const decrypted = decryptChromiumValue(encrypted, loaded, domain, schemaVersion)
        if (decrypted === null) {
          undecryptable += 1
          continue
        }
        value = decrypted
      }
      const secure = asNumber(row.is_secure) === 1
      cookies.push({
        name,
        value,
        domain,
        hostOnly: !domain.startsWith('.'),
        path: typeof row.path === 'string' && row.path ? row.path : '/',
        secure,
        httpOnly: asNumber(row.is_httponly) === 1,
        sameSite: sameSiteFromChromium(row.samesite),
        ...(expiry !== undefined ? { expirationDate: expiry } : {}),
        ...(partition.status === 'partitioned' ? { partitionKey: partition.key } : {}),
        priority: priorityFromChromium(row.priority),
      })
    }
    if (appBound > 0) warnings.push({ code: 'app-bound-encryption', count: appBound })
    if (undecryptable > 0) warnings.push({ code: 'undecryptable', count: undecryptable })
    if (partitionSkipped > 0) warnings.push({ code: 'partition-skipped', count: partitionSkipped })
    if (googleSkipped > 0) warnings.push({ code: 'google-cookies-skipped', count: googleSkipped })
    if (cookies.length === 0) {
      if (appBound > 0 || undecryptable > 0) {
        // Return the warnings so the UI can explain why nothing was written.
        return { cookies, warnings, meta: { label: source.label, profileName: source.profileName } }
      }
      throw new CookieImportError('no-cookies', `在 ${source.label} 中没有可导入的 Cookie。`)
    }
    return { cookies, warnings, meta: { label: source.label, profileName: source.profileName } }
  } finally {
    try { db?.close() } catch { /* ignore */ }
    snapshot.cleanup()
  }
}

export async function listChromiumSites(
  source: ResolvedCookieSource,
  options: { now?: () => number } = {},
): Promise<import('./types').BrowserCookieSite[]> {
  if (!existsSync(source.cookiesPath)) {
    throw new CookieImportError('database-not-found', `未找到 ${source.label} 的 Cookie 数据库。`)
  }
  const snapshot = snapshotSqlite(source.cookiesPath)
  let db: ReturnType<typeof openReadonlySqlite> | undefined
  try {
    db = openReadonlySqlite(snapshot.databasePath)
    const columns = tableColumns(db, 'cookies')
    const rows = db.prepare('SELECT * FROM cookies').all() as Row[]
    const nowSeconds = (options.now?.() ?? Date.now()) / 1000
    const scoped: Array<{ domain: string; expirationDate?: number }> = []
    for (const row of rows) {
      const name = asText(row.name)
      const domain = asText(row.host_key)
      if (!name || !domain || isGoogleIntegrityCookie(name, domain)) continue
      const expiry = chromiumExpiry(row.expires_utc)
      if (expiry !== undefined && expiry <= nowSeconds) continue
      if (partitionFromRow(row, columns).status === 'unreadable') continue
      if (!siteOfHost(domain)) continue
      scoped.push({ domain, ...(expiry !== undefined ? { expirationDate: expiry } : {}) })
    }
    return siteCounts(scoped, nowSeconds)
  } finally {
    try { db?.close() } catch { /* ignore */ }
    snapshot.cleanup()
  }
}
