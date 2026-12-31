import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { openReadonlySqlite, snapshotSqlite, tableColumns } from './snapshot'
import { isGoogleIntegrityCookie, siteCounts, siteOfHost } from './sites'
import type { ResolvedCookieSource } from './sources'
import type {
  CookieImportWarning,
  SameSite,
  SourceCookie,
  SourceRead,
} from './types'
import { CookieImportError } from './types'

type Row = Record<string, unknown>

function num(value: unknown): number {
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'number') return value
  if (typeof value === 'string') return Number(value)
  return 0
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function sameSite(value: unknown): SameSite {
  const code = num(value)
  return code === 1 ? 'no_restriction' : code === 2 ? 'lax' : code === 3 ? 'strict' : 'unspecified'
}

function contextKind(raw: unknown): 'default' | 'isolated' | 'partitioned' {
  if (typeof raw !== 'string' || raw.length === 0 || raw === '0') return 'default'
  const value = raw.startsWith('^') ? raw.slice(1) : raw
  try {
    const params = new URLSearchParams(value)
    if (params.get('partitionKey')) return 'partitioned'
    for (const [, item] of params) {
      if (item !== '' && item !== '0') return 'isolated'
    }
    return 'default'
  } catch {
    return 'isolated'
  }
}

function lz4Decompress(source: Buffer, size: number): Buffer {
  const output = Buffer.alloc(size)
  let inputAt = 0
  let outputAt = 0
  while (inputAt < source.length && outputAt < size) {
    const token = source[inputAt++]
    let literals = token >> 4
    if (literals === 15) {
      let next = 255
      while (next === 255) {
        if (inputAt >= source.length) throw new Error('bad lz4 literal length')
        next = source[inputAt++]
        literals += next
      }
    }
    if (inputAt + literals > source.length || outputAt + literals > size) throw new Error('bad lz4 literal')
    source.copy(output, outputAt, inputAt, inputAt + literals)
    inputAt += literals
    outputAt += literals
    if (inputAt >= source.length) break
    if (inputAt + 2 > source.length) throw new Error('bad lz4 offset')
    const offset = source.readUInt16LE(inputAt)
    inputAt += 2
    if (!offset || offset > outputAt) throw new Error('bad lz4 offset')
    let match = token & 0xf
    if (match === 15) {
      let next = 255
      while (next === 255) {
        if (inputAt >= source.length) throw new Error('bad lz4 match length')
        next = source[inputAt++]
        match += next
      }
    }
    match += 4
    if (outputAt + match > size) throw new Error('bad lz4 match')
    for (let i = 0; i < match; i++) output[outputAt + i] = output[outputAt - offset + i]
    outputAt += match
  }
  if (outputAt !== size) throw new Error('bad lz4 size')
  return output
}

export function decompressMozLz4(buffer: Buffer): Buffer {
  const magic = Buffer.from('mozLz40\0', 'latin1')
  if (buffer.length < 12 || !buffer.subarray(0, magic.length).equals(magic)) {
    throw new Error('not a mozLz4 file')
  }
  const size = buffer.readUInt32LE(8)
  if (size > 256 * 1024 * 1024) throw new Error('mozLz4 payload too large')
  return lz4Decompress(buffer.subarray(12), size)
}

function readSessionCookies(profileDir: string, nowSeconds: number) {
  const cookies: SourceCookie[] = []
  let partitioned = 0
  let google = 0
  try {
    const raw = readFileSync(join(profileDir, 'sessionstore-backups', 'recovery.jsonlz4'))
    const parsed = JSON.parse(decompressMozLz4(raw).toString('utf8')) as { cookies?: unknown }
    const list = Array.isArray(parsed.cookies) ? parsed.cookies : []
    for (const item of list) {
      if (typeof item !== 'object' || item === null) continue
      const row = item as Record<string, unknown>
      const name = text(row.name)
      const host = text(row.host)
      if (!name || !host) continue
      if (isGoogleIntegrityCookie(name, host)) { google += 1; continue }
      const kind = contextKind(row.originAttributes)
      if (kind === 'isolated') continue
      if (kind === 'partitioned' || row.isPartitioned === true) { partitioned += 1; continue }
      let expiry = num(row.expiry)
      if (expiry > 1e11) expiry /= 1000
      if (expiry > 0 && expiry <= nowSeconds) continue
      cookies.push({
        name,
        value: text(row.value),
        domain: host,
        hostOnly: !host.startsWith('.'),
        path: text(row.path) || '/',
        secure: row.secure === true,
        httpOnly: row.httponly === true || row.httpOnly === true,
        sameSite: sameSite(row.sameSite),
        ...(expiry > 0 ? { expirationDate: expiry } : {}),
      })
    }
  } catch {
    return { cookies, partitioned, google }
  }
  return { cookies, partitioned, google }
}

export async function readFirefoxCookies(
  source: ResolvedCookieSource,
  options: { now?: () => number } = {},
): Promise<SourceRead> {
  if (!existsSync(source.cookiesPath)) {
    throw new CookieImportError('database-not-found', '未找到 Firefox 的 Cookie 数据库。')
  }
  const snapshot = snapshotSqlite(source.cookiesPath)
  let db: ReturnType<typeof openReadonlySqlite> | undefined
  try {
    db = openReadonlySqlite(snapshot.databasePath)
    const columns = tableColumns(db, 'moz_cookies')
    if (!columns.has('host') || !columns.has('name') || !columns.has('value')) {
      throw new CookieImportError('import-failed', 'Firefox 的 Cookie 数据库格式不受支持。')
    }
    let version = 0
    try {
      const row = db.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined
      version = num(row?.user_version)
    } catch { /* fall through with 0 */ }
    const select = [
      'name', 'value', 'host', 'path', 'expiry', 'isSecure', 'isHttpOnly', 'sameSite',
      ...(columns.has('originAttributes') ? ['originAttributes'] : []),
    ].join(', ')
    const rows = db.prepare(`SELECT ${select} FROM moz_cookies`).all() as Row[]
    const now = (options.now?.() ?? Date.now()) / 1000
    let isolated = 0
    let partitioned = 0
    let google = 0
    const cookies: SourceCookie[] = []
    for (const row of rows) {
      const name = text(row.name)
      const host = text(row.host)
      if (!name || !host) continue
      if (isGoogleIntegrityCookie(name, host)) {
        google += 1
        continue
      }
      const kind = contextKind(row.originAttributes)
      if (kind === 'isolated') { isolated += 1; continue }
      if (kind === 'partitioned') { partitioned += 1; continue }
      let expiry = num(row.expiry)
      if (version >= 16) expiry = expiry / 1000
      const expirationDate = expiry > 0 ? (expiry > 1e11 ? expiry / 1000 : expiry) : undefined
      if (expirationDate !== undefined && expirationDate <= now) continue
      cookies.push({
        name,
        value: text(row.value),
        domain: host,
        hostOnly: !host.startsWith('.'),
        path: text(row.path) || '/',
        secure: num(row.isSecure) === 1,
        httpOnly: num(row.isHttpOnly) === 1,
        sameSite: sameSite(row.sameSite),
        ...(expirationDate !== undefined ? { expirationDate } : {}),
      })
    }
    const session = readSessionCookies(dirname(source.cookiesPath), now)
    cookies.push(...session.cookies)
    partitioned += session.partitioned
    google += session.google
    const warnings: CookieImportWarning[] = []
    if (partitioned > 0) warnings.push({ code: 'partition-skipped', count: partitioned })
    if (google > 0) warnings.push({ code: 'google-cookies-skipped', count: google })
    if (cookies.length === 0) {
      if (isolated + partitioned + google > 0) {
        return { cookies, warnings, meta: { label: source.label, profileName: source.profileName } }
      }
      throw new CookieImportError('no-cookies', '在 Firefox 中没有可导入的 Cookie。')
    }
    return { cookies, warnings, meta: { label: source.label, profileName: source.profileName } }
  } finally {
    try { db?.close() } catch { /* ignore */ }
    snapshot.cleanup()
  }
}

export async function listFirefoxSites(
  source: ResolvedCookieSource,
  options: { now?: () => number } = {},
): Promise<import('./types').BrowserCookieSite[]> {
  if (!existsSync(source.cookiesPath)) {
    throw new CookieImportError('database-not-found', '未找到 Firefox 的 Cookie 数据库。')
  }
  const snapshot = snapshotSqlite(source.cookiesPath)
  let db: ReturnType<typeof openReadonlySqlite> | undefined
  try {
    db = openReadonlySqlite(snapshot.databasePath)
    const columns = tableColumns(db, 'moz_cookies')
    let version = 0
    try {
      const row = db.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined
      version = num(row?.user_version)
    } catch { /* ignore */ }
    const select = ['name', 'host', 'expiry', ...(columns.has('originAttributes') ? ['originAttributes'] : [])].join(', ')
    const rows = db.prepare(`SELECT ${select} FROM moz_cookies`).all() as Row[]
    const nowSeconds = (options.now?.() ?? Date.now()) / 1000
    const scoped: Array<{ domain: string; expirationDate?: number }> = []
    for (const row of rows) {
      const name = text(row.name)
      const host = text(row.host)
      if (!name || !host || isGoogleIntegrityCookie(name, host)) continue
      if (contextKind(row.originAttributes) !== 'default') continue
      let expiry = num(row.expiry)
      if (version >= 16) expiry /= 1000
      const expirationDate = expiry > 0 ? (expiry > 1e11 ? expiry / 1000 : expiry) : undefined
      if (expirationDate !== undefined && expirationDate <= nowSeconds) continue
      if (!siteOfHost(host)) continue
      scoped.push({ domain: host, ...(expirationDate !== undefined ? { expirationDate } : {}) })
    }
    for (const cookie of readSessionCookies(dirname(source.cookiesPath), nowSeconds).cookies) {
      if (!siteOfHost(cookie.domain)) continue
      scoped.push({
        domain: cookie.domain,
        ...(cookie.expirationDate !== undefined ? { expirationDate: cookie.expirationDate } : {}),
      })
    }
    return siteCounts(scoped, nowSeconds)
  } finally {
    try { db?.close() } catch { /* ignore */ }
    snapshot.cleanup()
  }
}
