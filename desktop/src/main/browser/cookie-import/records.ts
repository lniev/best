import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { browserCookieFamilySchema, type BrowserCookieFamily } from '@best/contracts'
import { cookieIdentity, siteOfHost } from './sites'
import type { JarCookie, SourceCookie } from './types'

export type CookieFingerprint = {
  name: string
  domain: string
  path: string
  hostOnly: boolean
  partitionKey?: SourceCookie['partitionKey']
  valueHash: string
  expires?: number
  httpOnly?: boolean
  imported?: boolean
}

export type CookieImportRecord = {
  version: 1
  source: { family: BrowserCookieFamily; profile: string; name: string }
  fullImportAt: number | null
  lastRefreshedAt?: number
  sites: Record<string, { importedAt: number; cookies: CookieFingerprint[] }>
}

const fingerprintSchema = z.strictObject({
  name: z.string().max(1024),
  domain: z.string().max(1024),
  path: z.string().max(2048),
  hostOnly: z.boolean(),
  partitionKey: z.strictObject({ topLevelSite: z.string().max(2048), hasCrossSiteAncestor: z.boolean() }).optional(),
  valueHash: z.string().length(16),
  expires: z.number().optional(),
  httpOnly: z.boolean().optional(),
  imported: z.boolean().optional(),
})
const siteRecordSchema = z.strictObject({
  importedAt: z.number().int().nonnegative(),
  cookies: z.array(fingerprintSchema).max(5000),
})
const recordSchema = z.strictObject({
  version: z.literal(1),
  source: z.strictObject({
    family: browserCookieFamilySchema,
    profile: z.string().max(256),
    name: z.string().max(256),
  }),
  fullImportAt: z.number().int().nonnegative().nullable(),
  lastRefreshedAt: z.number().int().nonnegative().optional(),
  sites: z.record(z.string().max(255), siteRecordSchema),
})

export function fingerprintCookie(cookie: SourceCookie | JarCookie): CookieFingerprint {
  const valueHash = createHash('sha256').update(cookie.value).digest('base64url').slice(0, 16)
  return {
    name: cookie.name,
    domain: cookie.domain,
    path: cookie.path || '/',
    hostOnly: cookie.hostOnly,
    ...(cookie.partitionKey && { partitionKey: cookie.partitionKey }),
    valueHash,
    ...(cookie.expirationDate !== undefined ? { expires: cookie.expirationDate } : {}),
    ...(cookie.httpOnly ? { httpOnly: true } : {}),
  }
}

export function fingerprintCookies(cookies: Array<SourceCookie | JarCookie>) {
  const bySite = new Map<string, CookieFingerprint[]>()
  for (const cookie of cookies) {
    const site = siteOfHost(cookie.domain)
    if (!site) continue
    const list = bySite.get(site) ?? []
    list.push(fingerprintCookie(cookie))
    bySite.set(site, list)
  }
  return bySite
}

/**
 * Sites whose current Best jar diverges from the last import record. Only
 * sites present in the record are returned; new sites are untouched by a
 * refresh. Missing/changed saved cookies and newly added cookies
 * mark a site as changed so a user's newer login in Best is preserved.
 */
export function changedSites(record: CookieImportRecord, current: JarCookie[], _nowSeconds: number): string[] {
  const bySite = new Map<string, JarCookie[]>()
  for (const cookie of current) {
    const site = siteOfHost(cookie.domain)
    if (!site) continue
    const list = bySite.get(site) ?? []
    list.push(cookie)
    bySite.set(site, list)
  }
  const changed: string[] = []
  for (const [site, savedSite] of Object.entries(record.sites)) {
    const live = bySite.get(site) ?? []
    const saved = new Map(savedSite.cookies.map((cookie) => [cookieIdentity(cookie), cookie]))
    const liveByIdentity = new Map<string, JarCookie>()
    for (const cookie of live) {
      liveByIdentity.set(cookieIdentity(cookie), cookie)
    }
    let dirty = false
    for (const [identity, old] of saved) {
      const now = liveByIdentity.get(identity)
      if (!now || fingerprintCookie(now).valueHash !== old.valueHash) {
        dirty = true
        break
      }
    }
    if (!dirty) {
      for (const cookie of live) {
        if (!saved.has(cookieIdentity(cookie))) {
          dirty = true
          break
        }
      }
    }
    if (dirty) changed.push(site)
  }
  return changed.sort()
}

export function createCookieRecordStore(file: string) {
  let generation = 0
  const readSync = (): CookieImportRecord | null => {
    try {
      if (!existsSync(file)) return null
      const parsed = recordSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')))
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }
  return {
    generation: () => generation,
    async read() {
      return readSync()
    },
    async write(record: CookieImportRecord) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      const validated = recordSchema.parse(record)
      const temp = join(dirname(file), `.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`)
      try {
        writeFileSync(temp, JSON.stringify(validated), { encoding: 'utf8', mode: 0o600 })
        renameSync(temp, file)
        try { chmodSync(file, 0o600) } catch { /* best effort on unusual filesystems */ }
        generation += 1
      } catch (error) {
        try { unlinkSync(temp) } catch { /* ignore */ }
        throw error
      }
    },
    async forget() {
      try { unlinkSync(file) } catch (error) {
        const code = typeof error === 'object' && error && 'code' in error ? error.code : undefined
        if (code !== 'ENOENT') throw error
      }
      generation += 1
    },
  }
}
