import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  decryptChromiumValue, encryptedCookieVersion, getChromiumKey,
} from './decrypt'
import { openReadonlySqlite, snapshotSqlite, tableColumns } from './snapshot'
import type { ResolvedCookieSource } from './sources'

export type ImportedHistoryEntry = { url: string; title: string; at: number }
export type ImportedPassword = { origin: string; username: string; password: string }
export type ImportedExtension = { id: string; version: string; directory: string }

type Row = Record<string, unknown>

function num(value: unknown): number {
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'number') return value
  if (typeof value === 'string' && value.trim()) return Number(value)
  return 0
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function bytes(value: unknown): Buffer | null {
  if (value instanceof Uint8Array) return Buffer.from(value)
  if (typeof value === 'string') return Buffer.from(value, 'binary')
  return null
}

function safeHttpUrl(raw: string): URL | null {
  try {
    const url = new URL(raw)
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null
    return url
  } catch {
    return null
  }
}

function chromiumTime(raw: number): number | undefined {
  if (!Number.isFinite(raw) || raw <= 0) return undefined
  const ms = (raw / 1_000_000 - 11_644_473_600) * 1000
  return Number.isFinite(ms) && ms > 0 ? ms : undefined
}

function firefoxTime(raw: number): number | undefined {
  if (!Number.isFinite(raw) || raw <= 0) return undefined
  const ms = raw / 1000
  return Number.isFinite(ms) && ms > 0 ? ms : undefined
}

function historyEntries(rows: Row[], time: (raw: number) => number | undefined): ImportedHistoryEntry[] {
  const result: ImportedHistoryEntry[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const url = safeHttpUrl(text(row.url))
    const at = time(num(row.last_visit_time ?? row.last_visit_date))
    if (!url || !at || seen.has(url.href)) continue
    seen.add(url.href)
    result.push({ url: url.href, title: text(row.title).slice(0, 1024), at: Math.round(at) })
    if (result.length >= 200) break
  }
  return result
}

export function readChromiumHistory(profileDir: string): ImportedHistoryEntry[] {
  const file = join(profileDir, 'History')
  if (!existsSync(file)) throw new Error('该浏览器配置中没有可导入的历史记录。')
  const snapshot = snapshotSqlite(file)
  let db: ReturnType<typeof openReadonlySqlite> | undefined
  try {
    db = openReadonlySqlite(snapshot.databasePath)
    const columns = tableColumns(db, 'urls')
    const hidden = columns.has('hidden') ? ' WHERE hidden = 0' : ''
    const rows = db.prepare(
      `SELECT url, title, last_visit_time FROM urls${hidden} ORDER BY last_visit_time DESC LIMIT 300`,
    ).all() as Row[]
    return historyEntries(rows, chromiumTime)
  } finally {
    try { db?.close() } catch { /* ignore */ }
    snapshot.cleanup()
  }
}

export function readFirefoxHistory(profileDir: string): ImportedHistoryEntry[] {
  const file = join(profileDir, 'places.sqlite')
  if (!existsSync(file)) throw new Error('该 Firefox 配置中没有可导入的历史记录。')
  const snapshot = snapshotSqlite(file)
  let db: ReturnType<typeof openReadonlySqlite> | undefined
  try {
    db = openReadonlySqlite(snapshot.databasePath)
    const rows = db.prepare(
      'SELECT url, title, last_visit_date FROM moz_places WHERE last_visit_date IS NOT NULL ORDER BY last_visit_date DESC LIMIT 300',
    ).all() as Row[]
    return historyEntries(rows, firefoxTime)
  } finally {
    try { db?.close() } catch { /* ignore */ }
    snapshot.cleanup()
  }
}

function newerVersion(a: string, b: string) {
  const left = a.split('.').map((part) => Number(part) || 0)
  const right = b.split('.').map((part) => Number(part) || 0)
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) return diff
  }
  return a.localeCompare(b)
}

export function findChromiumExtensions(profileDir: string): ImportedExtension[] {
  const root = join(profileDir, 'Extensions')
  if (!existsSync(root)) return []
  const result: ImportedExtension[] = []
  let folders: string[]
  try {
    folders = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^[a-p]{32}$/.test(entry.name))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
  for (const id of folders) {
    let versions: string[]
    try {
      versions = readdirSync(join(root, id), { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^[0-9][0-9A-Za-z._-]{0,63}$/.test(entry.name))
        .map((entry) => entry.name)
    } catch {
      continue
    }
    versions.sort(newerVersion)
    for (const version of versions.reverse()) {
      const directory = join(root, id, version)
      if (existsSync(join(directory, 'manifest.json'))) {
        result.push({ id, version, directory })
        break
      }
    }
  }
  return result
}

export async function readChromiumPasswords(
  source: ResolvedCookieSource,
): Promise<{ passwords: ImportedPassword[]; skipped: number; warnings: string[] }> {
  if (!source.profileDir) throw new Error('未找到该浏览器配置目录。')
  const file = join(source.profileDir, 'Login Data')
  if (!existsSync(file)) throw new Error('该浏览器配置中没有可导入的密码。')
  const snapshot = snapshotSqlite(file)
  let db: ReturnType<typeof openReadonlySqlite> | undefined
  try {
    db = openReadonlySqlite(snapshot.databasePath)
    const columns = tableColumns(db, 'logins')
    const usable = columns.has('blacklisted_by_user') ? ' WHERE blacklisted_by_user = 0' : ''
    const order = columns.has('date_last_used') ? 'date_last_used DESC'
      : columns.has('date_created') ? 'date_created DESC' : 'rowid DESC'
    const rows = db.prepare(
      `SELECT origin_url, username_value, password_value FROM logins${usable} ORDER BY ${order} LIMIT 2000`,
    ).all() as Row[]
    let key: Awaited<ReturnType<typeof getChromiumKey>> | undefined
    const keyFor = async () => {
      if (key === undefined) key = await getChromiumKey(source)
      return key
    }
    const passwords: ImportedPassword[] = []
    const seen = new Set<string>()
    let skipped = 0
    let appBound = 0
    for (const row of rows) {
      const url = safeHttpUrl(text(row.origin_url))
      if (!url) continue
      const username = text(row.username_value).slice(0, 1024)
      let password = text(row.password_value)
      const encrypted = bytes(row.password_value)
      if (encrypted && encrypted.length > 0) {
        const version = encryptedCookieVersion(encrypted)
        if (version === 'v20') {
          appBound += 1
          skipped += 1
          continue
        }
        const loaded = await keyFor()
        if (!loaded) {
          skipped += 1
          continue
        }
        const decrypted = decryptChromiumValue(encrypted, loaded, url.hostname, null)
        if (decrypted === null) {
          skipped += 1
          continue
        }
        password = decrypted
      }
      if (!password || password.length > 2048) {
        skipped += 1
        continue
      }
      const identity = url.origin + '\0' + username
      if (seen.has(identity)) continue
      seen.add(identity)
      passwords.push({ origin: url.origin, username, password })
      if (passwords.length >= 2000) break
    }
    const warnings: string[] = []
    if (appBound > 0) warnings.push(`${appBound} 条密码使用应用绑定加密，无法读取。`)
    if (skipped > appBound) warnings.push(`${skipped - appBound} 条密码无法解密或为空，已跳过。`)
    return { passwords, skipped, warnings }
  } finally {
    try { db?.close() } catch { /* ignore */ }
    snapshot.cleanup()
  }
}
