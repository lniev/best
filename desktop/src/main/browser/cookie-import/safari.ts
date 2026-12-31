import { readFileSync } from 'node:fs'
import { isGoogleIntegrityCookie } from './sites'
import type { ResolvedCookieSource } from './sources'
import type {
  CookieImportWarning,
  SameSite,
  SourceCookie,
  SourceRead,
} from './types'
import { CookieImportError } from './types'

const MAC_EPOCH_OFFSET = 978307200

function cString(buffer: Buffer, offset: number, limit: number): string | null {
  if (offset < 0 || offset >= limit) return null
  let end = offset
  while (end < limit && buffer[end] !== 0) end++
  if (end >= limit) return null
  return buffer.toString('utf8', offset, end)
}

function sameSite(flags: number): SameSite {
  const code = (flags >> 3) & 3
  return code === 0 ? 'no_restriction' : code === 1 ? 'lax' : code === 3 ? 'strict' : 'unspecified'
}

function parseRecord(record: Buffer): SourceCookie | null {
  if (record.length < 48) return null
  const size = record.readUInt32LE(0)
  if (size < 48 || size > record.length) return null
  const flags = record.readUInt32LE(8)
  const secure = !!(flags & 1)
  const httpOnly = !!(flags & 4)
  const domain = cString(record, record.readUInt32LE(16), size)
  const name = cString(record, record.readUInt32LE(20), size)
  const path = cString(record, record.readUInt32LE(24), size)
  const value = cString(record, record.readUInt32LE(28), size)
  if (!domain || !name || value === null) return null
  const expiry = record.length >= 48 ? record.readDoubleLE(40) : 0
  return {
    name,
    value,
    domain,
    hostOnly: !domain.startsWith('.'),
    path: path || '/',
    secure,
    httpOnly,
    sameSite: sameSite(flags),
    ...(expiry > 0 ? { expirationDate: Math.round(expiry + MAC_EPOCH_OFFSET) } : {}),
  }
}

function parsePage(page: Buffer): SourceCookie[] {
  if (page.length < 8 || page.readUInt32BE(0) !== 256) return []
  const count = page.readUInt32LE(4)
  if (count > 100000 || 8 + count * 4 > page.length) return []
  const cookies: SourceCookie[] = []
  for (let i = 0; i < count; i++) {
    const offset = page.readUInt32LE(8 + i * 4)
    if (offset >= page.length) continue
    const cookie = parseRecord(page.subarray(offset))
    if (cookie) cookies.push(cookie)
  }
  return cookies
}

/** Parse Safari's Cookies.binarycookies container. Malformed data yields []. */
export function parseBinaryCookies(buffer: Buffer): SourceCookie[] {
  if (buffer.length < 8 || buffer.subarray(0, 4).toString('latin1') !== 'cook') return []
  const pageCount = buffer.readUInt32BE(4)
  if (pageCount > 100000) return []
  let offset = 8
  const cookies: SourceCookie[] = []
  for (let i = 0; i < pageCount; i++) {
    if (offset + 4 > buffer.length) break
    const size = buffer.readUInt32BE(offset)
    offset += 4
    if (size <= 0 || offset + size > buffer.length) break
    for (const cookie of parsePage(buffer.subarray(offset, offset + size))) cookies.push(cookie)
    offset += size
  }
  return cookies
}

export async function readSafariCookies(
  source: ResolvedCookieSource,
  options: { now?: () => number } = {},
): Promise<SourceRead> {
  let buffer: Buffer
  try {
    buffer = readFileSync(source.cookiesPath)
  } catch (error) {
    const code = typeof error === 'object' && error && 'code' in error ? error.code : undefined
    if (code === 'EACCES' || code === 'EPERM') {
      throw new CookieImportError(
        'safari-full-disk-access',
        'macOS 拒绝访问 Safari 的 Cookie。请在“系统设置 → 隐私与安全性 → 完全磁盘访问权限”中允许 Everon，然后重启 Everon。',
      )
    }
    if (code === 'ENOENT') throw new CookieImportError('browser-not-found', '未在此设备上找到 Safari。')
    throw new CookieImportError('import-failed', '无法读取 Safari 的 Cookie。')
  }
  const all = parseBinaryCookies(buffer)
  if (all.length === 0) throw new CookieImportError('no-cookies', '在 Safari 中没有找到 Cookie。')
  const now = (options.now?.() ?? Date.now()) / 1000
  let google = 0
  const cookies = all.filter((cookie) => {
    if (cookie.expirationDate !== undefined && cookie.expirationDate <= now) return false
    if (isGoogleIntegrityCookie(cookie.name, cookie.domain)) {
      google += 1
      return false
    }
    return true
  })
  const warnings: CookieImportWarning[] = google > 0
    ? [{ code: 'google-cookies-skipped', count: google }]
    : []
  if (cookies.length === 0) {
    if (google > 0) return { cookies, warnings, meta: { label: source.label, profileName: source.profileName } }
    throw new CookieImportError('all-cookies-expired', 'Safari 中的 Cookie 都已过期。')
  }
  return { cookies, warnings, meta: { label: source.label, profileName: source.profileName } }
}
