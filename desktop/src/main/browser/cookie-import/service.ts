import { randomUUID } from 'node:crypto'
import type { Session } from 'electron'
import { readFileSync, statSync } from 'node:fs'
import type {
  BrowserCookieImportStatus,
  BrowserCookieImportSummary,
  BrowserCookieImportWarning,
  BrowserCookieSite,
  BrowserCookieSource,
  BrowserCookieSourceRef,
} from '@best/contracts'
import { browserLabel, detectCookieSources } from './sources'
import { readCookieSource } from './readers'
import { listCookieSourceSites } from './list'
import { detectCookieSourcesInWorker, listCookieSourceSitesInWorker } from './worker-client'
import { planCookieWrites } from './plan'
import { cookieIdentity, cookieMatchesSites, siteOfHost } from './sites'
import {
  changedSites,
  createCookieRecordStore,
  fingerprintCookies,
  type CookieImportRecord,
} from './records'
import { createCookieJar, type CookieJar, type WriteReceipt } from './writer'
import {
  CookieImportError,
  type CookieImportErrorCode,
  type JarCookie,
  type SameSite,
  type SourceCookie,
  type SourceRead,
} from './types'

export type CookieImportOutcome =
  | { ok: true; summary: BrowserCookieImportSummary; status: BrowserCookieImportStatus | null }
  | { ok: false; code: CookieImportErrorCode; message: string }

export type CookieOperation = {
  signal: AbortSignal
  beforeWrite(): void
}

type ListOptions = { includeUnavailable?: boolean }
export type CookieImportService = {
  sources(options?: ListOptions): Promise<BrowserCookieSource[]>
  sites(ref: BrowserCookieSourceRef): Promise<BrowserCookieSite[]>
  status(): Promise<BrowserCookieImportStatus | null>
  import(request: { source: BrowserCookieSourceRef; sites?: string[] }, operation?: CookieOperation): Promise<CookieImportOutcome>
  importFile(file: string, sites?: string[], operation?: CookieOperation): Promise<CookieImportOutcome>
  refresh(options?: { confirmationId?: string }, operation?: CookieOperation): Promise<CookieImportOutcome>
  dismissConfirmation(): void
  cancel(): void
  forget(): Promise<void>
  dispose(): void
}

export type CookieImportServiceOptions = {
  partition: string
  session: Session
  recordFile: string
  now?: () => number
  detect?: CookieImportService['sources']
  read?: (ref: BrowserCookieSourceRef) => Promise<SourceRead>
  listSites?: (ref: BrowserCookieSourceRef) => Promise<BrowserCookieSite[]>
  createJar?: (signal?: AbortSignal) => Promise<CookieJar>
}

function failure(error: unknown): CookieImportOutcome {
  if (error instanceof CookieImportError) {
    return { ok: false, code: error.code, message: error.message }
  }
  return {
    ok: false,
    code: 'import-failed',
    message: 'Cookie 操作失败，请检查站点数据后重试。',
  }
}

function jsonSameSite(raw: unknown): SameSite {
  if (typeof raw !== 'string') return 'unspecified'
  const value = raw.trim().toLowerCase()
  if (value === 'strict') return 'strict'
  if (value === 'lax') return 'lax'
  if (value === 'none' || value === 'no_restriction' || value === 'no-restriction') return 'no_restriction'
  return 'unspecified'
}

function cookieFromJson(raw: unknown): SourceCookie | null {
  if (typeof raw !== 'object' || raw === null) return null
  const row = raw as Record<string, unknown>
  if (typeof row.name !== 'string' || !row.name || typeof row.value !== 'string') return null
  let domain = typeof row.domain === 'string' ? row.domain.trim() : ''
  if (!domain && typeof row.url === 'string') {
    try { domain = new URL(row.url).hostname } catch { /* invalid URL */ }
  }
  if (!domain) return null
  const hostOnly = typeof row.hostOnly === 'boolean' ? row.hostOnly : !domain.startsWith('.')
  const expirationDate = typeof row.expirationDate === 'number'
    ? row.expirationDate
    : typeof row.expires === 'number' ? row.expires : undefined
  const partitionRaw = row.partitionKey
  const partitionKey = typeof partitionRaw === 'object' && partitionRaw !== null &&
    typeof (partitionRaw as { topLevelSite?: unknown }).topLevelSite === 'string' &&
    typeof (partitionRaw as { hasCrossSiteAncestor?: unknown }).hasCrossSiteAncestor === 'boolean'
    ? {
        topLevelSite: (partitionRaw as { topLevelSite: string }).topLevelSite,
        hasCrossSiteAncestor: (partitionRaw as { hasCrossSiteAncestor: boolean }).hasCrossSiteAncestor,
      }
    : undefined
  if (partitionRaw != null && !partitionKey) return null
  const priority = row.priority === 'Low' || row.priority === 'Medium' || row.priority === 'High'
    ? row.priority
    : undefined
  return {
    name: row.name,
    value: row.value,
    domain,
    hostOnly,
    path: typeof row.path === 'string' && row.path ? row.path : '/',
    secure: row.secure === true || row.secure === 1,
    httpOnly: row.httpOnly === true || row.httpOnly === 1,
    sameSite: jsonSameSite(row.sameSite),
    ...(expirationDate !== undefined && Number.isFinite(expirationDate) && expirationDate > 0
      ? { expirationDate }
      : {}),
    ...(partitionKey ? { partitionKey } : {}),
    ...(priority ? { priority } : {}),
  }
}

function addWarning(warnings: BrowserCookieImportWarning[], code: BrowserCookieImportWarning['code'], count: number) {
  if (count <= 0) return
  const existing = warnings.find((item) => item.code === code)
  if (existing) existing.count += count
  else warnings.push({ code, count })
}

function statusOf(record: CookieImportRecord | null): BrowserCookieImportStatus | null {
  if (!record) return null
  const lastImportAt = record.fullImportAt ??
    Math.max(0, ...Object.values(record.sites).map((site) => site.importedAt))
  return {
    source: {
      family: record.source.family,
      label: browserLabel(record.source.family),
      profile: record.source.profile,
      profileName: record.source.name,
    },
    siteCount: Object.keys(record.sites).length,
    lastImportAt,
    ...(record.lastRefreshedAt !== undefined ? { lastRefreshedAt: record.lastRefreshedAt } : {}),
  }
}

// Only report writes confirmed by the destination. Do not infer success from
// the planned sites or classify a rejected write as an unchanged site.
function confirmedSites(planned: SourceCookie[], receipt: WriteReceipt, actual?: JarCookie[]) {
  const live = actual && new Map(actual.map(cookie => [cookieIdentity(cookie), cookie.value]))
  const matched = new Set<string>()
  const failed = new Set<string>()
  const confirmed = new Set<string>()
  for (const [index, cookie] of planned.entries()) {
    const site = siteOfHost(cookie.domain)
    if (!site) continue
    const key = cookieIdentity(cookie)
    if (!receipt.written || receipt.rejectedIndexes?.has(index) || (live && live.get(key) !== cookie.value)) {
      failed.add(site)
    } else {
      matched.add(site)
      confirmed.add(key)
    }
  }
  if (confirmed.size > receipt.written) {
    // A legacy writer reported a partial count without enough evidence.
    for (const site of matched) failed.add(site)
    matched.clear()
    confirmed.clear()
  }
  return { matched, failed, confirmed }
}

function groupSignatures(cookies: JarCookie[]) {
  const signatures = new Map<string, string>()
  for (const [site, list] of fingerprintCookies(cookies)) {
    signatures.set(site, JSON.stringify(list.map(item => JSON.stringify(item)).sort()))
  }
  return signatures
}

export function createCookieImportService(options: CookieImportServiceOptions): CookieImportService {
  const store = createCookieRecordStore(options.recordFile)
  const now = options.now ?? (() => Date.now())
  const detect = options.detect ?? ((list?: ListOptions) =>
    detectCookieSourcesInWorker(list).catch(() => detectCookieSources(list)))
  const read = options.read ?? ((ref: BrowserCookieSourceRef) => readCookieSource(ref, { now }))
  const listSites = options.listSites ?? ((ref: BrowserCookieSourceRef) =>
    listCookieSourceSitesInWorker(ref, { now }).catch(() => listCookieSourceSites(ref, { now })))
  const createJar = options.createJar ?? ((signal?: AbortSignal) => createCookieJar(options.session, signal))
  const abort = new AbortController()
  let disposed = false
  let confirmation: { id: string; expires: number; sites: Map<string, string | undefined> } | undefined
  let writing = false
  let activeAbort: AbortController | null = null
  let cached: CookieImportRecord | null | undefined
  let queue: Promise<unknown> = Promise.resolve()

  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = queue.then(fn, fn)
    queue = result.then(() => undefined, () => undefined)
    return result
  }

  const runCancellable = (operation: CookieOperation | undefined, fn: (signal: AbortSignal) => Promise<CookieImportOutcome>) =>
    exclusive(async () => {
      const controller = new AbortController()
      activeAbort = controller
      const cancel = () => { if (!writing) controller.abort() }
      const signal = AbortSignal.any([controller.signal, abort.signal])
      operation?.signal.addEventListener('abort', cancel, { once: true })
      try {
        if (operation?.signal.aborted) cancel()
        checkAbort(signal)
        return await fn(signal)
      } catch (error) {
        if (writing) return failure(new CookieImportError('import-failed', '写入未完整结束，部分站点可能已更改，请检查后再试。'))
        return signal.aborted ? failure(new CookieImportError('canceled', '已取消导入，未写入任何数据。')) : failure(error)
      } finally {
        operation?.signal.removeEventListener('abort', cancel)
        writing = false
        activeAbort = null
      }
    })

  const checkAbort = (signal: AbortSignal) => {
    if (signal.aborted) throw new CookieImportError('canceled', '已取消导入。')
  }

  function startWrite(signal: AbortSignal, operation?: CookieOperation) {
    checkAbort(signal)
    operation?.beforeWrite()
    writing = true
  }

  const getRecord = async () => {
    if (cached === undefined) cached = await store.read()
    return cached
  }

  const sourceMeta = (ref: BrowserCookieSourceRef, readResult: SourceRead) => ({
    label: readResult.meta?.label ?? browserLabel(ref.family),
    profileName: readResult.meta?.profileName ?? ref.profile,
  })

  const prepareSource = async (ref: BrowserCookieSourceRef) => {
    const readResult = await read(ref)
    const meta = sourceMeta(ref, readResult)
    return { readResult, meta }
  }

  const importRun = async (request: { source: BrowserCookieSourceRef; sites?: string[] }, signal: AbortSignal, operation?: CookieOperation): Promise<CookieImportOutcome> => {
    if (disposed) return failure(new CookieImportError('import-failed', '浏览器已关闭。'))
    confirmation = undefined
    const { readResult, meta } = await prepareSource(request.source)
    checkAbort(signal)
    let scoped = readResult.cookies
    if (request.sites !== undefined) {
      const selected = new Set(request.sites)
      scoped = scoped.filter((cookie) => cookieMatchesSites(cookie, selected))
    }
    if (scoped.length === 0) {
      const appBound = readResult.warnings.find((warning) => warning.code === 'app-bound-encryption')
      if (appBound) {
        throw new CookieImportError(
          'import-failed',
          `${appBound.count} 个 Cookie 使用了应用绑定加密，无法导入。请先在 Everon 中重新登录对应网站。`,
        )
      }
      throw new CookieImportError('no-cookies', '没有找到所选网站可导入的 Cookie。')
    }
    const nowMs = now()
    const nowSeconds = nowMs / 1000
    const plan = planCookieWrites(scoped, nowSeconds)
    const warnings = readResult.warnings.map((warning) => ({ ...warning }))
    addWarning(warnings, 'google-cookies-skipped', plan.skipped.googleIntegrity)
    if (plan.writes.length === 0) {
      const appBound = warnings.find((warning) => warning.code === 'app-bound-encryption')
      if (appBound) {
        throw new CookieImportError(
          'import-failed',
          `${appBound.count} 个 Cookie 使用了应用绑定加密，无法导入。请先在 Everon 中重新登录对应网站。`,
        )
      }
      throw new CookieImportError('no-cookies', '没有可导入的有效 Cookie。')
    }
    checkAbort(signal)
    const jar = await createJar(signal)
    let receipt: WriteReceipt
    let jarCookies: JarCookie[] = []
    try {
      startWrite(signal, operation)
      receipt = await jar.write(plan.writes)
      if (receipt.written > 0) jarCookies = await jar.readAll()
      await jar.flush()
    } finally {
      await jar.dispose().catch(() => undefined)
    }
    const { written, rejected } = receipt
    if (written === 0) throw new CookieImportError('import-failed', '没有 Cookie 被成功写入浏览器会话。')
    addWarning(warnings, 'write-rejected', rejected)
    const { matched, confirmed } = confirmedSites(plan.writes, receipt, jarCookies)
    const importedSites = [...matched]
    if (!importedSites.length) throw new CookieImportError('import-failed', '无法确认写入结果。')
    const previous = await getRecord()
    const sameSource = previous?.source.family === request.source.family &&
      previous.source.profile === request.source.profile
    const base: CookieImportRecord = sameSource
      ? previous!
      : {
          version: 1,
          source: { family: request.source.family, profile: request.source.profile, name: meta.profileName },
          fullImportAt: null,
          sites: {},
        }
    const full = request.sites === undefined
    const sites = full ? {} : { ...base.sites }
    const fingerprints = fingerprintCookies(jarCookies)
    for (const site of importedSites) {
      sites[site] = {
        importedAt: nowMs,
        cookies: (fingerprints.get(site) ?? []).map(item => ({ ...item, imported: confirmed.has(cookieIdentity(item)) })),
      }
    }
    const record: CookieImportRecord = {
      version: 1,
      source: { family: request.source.family, profile: request.source.profile, name: meta.profileName },
      fullImportAt: full ? nowMs : base.fullImportAt,
      ...(sameSource && base.lastRefreshedAt !== undefined ? { lastRefreshedAt: base.lastRefreshedAt } : {}),
      sites,
    }
    await store.write(record)
    cached = record
    const status = statusOf(record)
    if (!status) throw new CookieImportError('import-failed', '无法保存 Cookie 导入记录。')
    return {
      ok: true,
      status,
      summary: {
        importedCookies: written,
        skippedCookies: Math.max(0, scoped.length - written),
        domains: importedSites.sort(),
        warnings,
      },
    }
  }

  const refreshRun = async (confirmationId: string | undefined, signal: AbortSignal, operation?: CookieOperation): Promise<CookieImportOutcome> => {
    const approved = confirmation
    confirmation = undefined
    const expired = () => new CookieImportError('blocked', '待覆盖的网站或配置已变化，请重新刷新并确认。')
    if (confirmationId && (approved?.id !== confirmationId || now() >= approved.expires)) throw expired()
    const record = await getRecord()
    if (!record) throw new CookieImportError('no-refresh-source', '此浏览器还没有可刷新的 Cookie 导入记录。')
    const nowMs = now()
    const jar = await createJar(signal)
    try {
      const current = await jar.readAll()
      const before = groupSignatures(current)
      const changed = new Set(changedSites(record, current, nowMs / 1000))
      const targets = confirmationId && approved ? [...approved.sites.keys()]
        : Object.keys(record.sites).filter(site => !changed.has(site))
      if (confirmationId && approved && targets.some(site =>
        !changed.has(site) || approved.sites.get(site) !== before.get(site))) throw expired()
      const kept = confirmationId ? [] : [...changed]
      const refresh: NonNullable<BrowserCookieImportSummary['refresh']> = {
        refreshedSites: [], upToDateSites: [], keptChangedSites: kept, missingSites: [], failedSites: [],
      }
      const summary: BrowserCookieImportSummary = {
        importedCookies: 0, skippedCookies: 0, domains: [], warnings: [], refresh,
      }
      if (targets.length) {
        let source: SourceRead
        try {
          source = await read({ family: record.source.family, profile: record.source.profile })
        } catch (error) {
          if (error instanceof CookieImportError && (error.code === 'browser-not-found' ||
            error.code === 'profile-not-found' || error.code === 'database-not-found')) {
            throw new CookieImportError('no-refresh-source', '未找到上次导入的来源浏览器，请重新选择来源。')
          }
          throw error
        }
        checkAbort(signal)
        const selected = new Set(targets)
        const scoped = source.cookies.filter(cookie => cookieMatchesSites(cookie, selected))
        const plan = planCookieWrites(scoped, nowMs / 1000)
        const planned = new Set(plan.writes.map(cookie => siteOfHost(cookie.domain)))
        const identities = new Set(plan.writes.map(cookieIdentity))
        summary.warnings = source.warnings.map(warning => ({ ...warning }))
        addWarning(summary.warnings, 'google-cookies-skipped', plan.skipped.googleIntegrity)
        // An absent source is not an instruction to log out. Never silently
        // claim agreement if an imported item disappeared on the source side.
        const missing = new Set(targets.filter(site => !planned.has(site) ||
          record.sites[site].cookies.some(item => item.imported !== false && !identities.has(cookieIdentity(item)))))
        const eligible = plan.writes.filter(cookie => !missing.has(siteOfHost(cookie.domain)!))
        let receipt: WriteReceipt = { written: 0, rejected: 0 }
        let after = current
        if (eligible.length) {
          const live = groupSignatures(await jar.readAll())
          if (targets.some(site => live.get(site) !== before.get(site)) ||
            (confirmationId && approved && now() >= approved.expires)) throw expired()
          startWrite(signal, operation)
          receipt = await jar.write(eligible)
          summary.importedCookies = receipt.written
          addWarning(summary.warnings, 'write-rejected', receipt.rejected)
          after = await jar.readAll()
          await jar.flush()
        }
        summary.skippedCookies = Math.max(0, scoped.length - summary.importedCookies)
        const { matched, failed } = confirmedSites(eligible, receipt, after)
        const signatures = groupSignatures(after)
        const fingerprints = fingerprintCookies(after)
        const sites = { ...record.sites }
        for (const site of targets) {
          if (failed.has(site)) refresh.failedSites.push(site)
          else if (missing.has(site)) refresh.missingSites.push(site)
          else if (matched.has(site)) {
            const updated = signatures.get(site) !== before.get(site)
            if (updated) refresh.refreshedSites.push(site)
            else refresh.upToDateSites.push(site)
            sites[site] = {
              importedAt: updated ? nowMs : record.sites[site].importedAt,
              cookies: (fingerprints.get(site) ?? []).map(item => ({ ...item, imported: identities.has(cookieIdentity(item)) })),
            }
          }
        }
        summary.domains = refresh.refreshedSites.sort()
        if (refresh.refreshedSites.length || refresh.upToDateSites.length) {
          const nextRecord = { ...record, lastRefreshedAt: nowMs, sites }
          await store.write(nextRecord)
          cached = nextRecord
        }
      }
      if (kept.length) {
        const id = randomUUID()
        confirmation = { id, expires: now() + 120000, sites: new Map(kept.map(site => [site, before.get(site)])) }
        refresh.confirmationId = id
      }
      return { ok: true, status: statusOf(cached ?? record), summary }
    } finally {
      await jar.dispose().catch(() => undefined)
    }
  }

  const importFileRun = async (file: string, signal: AbortSignal, sites?: string[], operation?: CookieOperation): Promise<CookieImportOutcome> => {
    if (disposed) return failure(new CookieImportError('import-failed', '浏览器已关闭。'))
    checkAbort(signal)
    confirmation = undefined
    let parsed: unknown
    try {
      if (statSync(file).size > 8 * 1024 * 1024) {
        throw new CookieImportError('import-failed', 'Cookie 文件过大（最大 8 MB）。')
      }
      parsed = JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      if (error instanceof CookieImportError) throw error
      throw new CookieImportError('import-failed', '无法读取 Cookie 文件，请确认它是有效的 JSON。')
    }
    const rows = Array.isArray(parsed)
      ? parsed
      : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { cookies?: unknown }).cookies)
        ? (parsed as { cookies: unknown[] }).cookies
        : null
    if (!rows) throw new CookieImportError('import-failed', 'Cookie 文件需要是数组或包含 cookies 数组。')
    const allowed = sites && new Set(sites)
    const cookies = rows.flatMap((row) => {
      const cookie = cookieFromJson(row)
      return cookie && (!allowed || cookieMatchesSites(cookie, allowed)) ? [cookie] : []
    })
    if (cookies.length === 0) throw new CookieImportError('no-cookies', 'Cookie 文件中没有有效的 Cookie。')
    const nowMs = now()
    const plan = planCookieWrites(cookies, nowMs / 1000)
    const warnings: BrowserCookieImportWarning[] = []
    addWarning(warnings, 'google-cookies-skipped', plan.skipped.googleIntegrity)
    if (plan.writes.length === 0) {
      throw new CookieImportError('no-cookies', 'Cookie 文件中没有可导入的有效 Cookie。')
    }
    checkAbort(signal)
    const jar = await createJar(signal)
    let written = 0
    let rejected = 0
    let domains: string[] = []
    try {
      startWrite(signal, operation)
      const result = await jar.write(plan.writes)
      written = result.written
      rejected = result.rejected
      if (written > 0) domains = [...confirmedSites(plan.writes, result).matched].sort()
      await jar.flush()
    } finally {
      await jar.dispose().catch(() => undefined)
    }
    if (!written || !domains.length) throw new CookieImportError('import-failed', '未确认任何站点写入成功。')
    addWarning(warnings, 'write-rejected', rejected)
    return {
      ok: true,
      status: statusOf(await getRecord()),
      summary: {
        importedCookies: written,
        skippedCookies: Math.max(0, cookies.length - written),
        domains,
        warnings,
      },
    }
  }

  return {
    sources: detect,
    sites: (ref) => listSites(ref),
    async status() {
      return statusOf(await getRecord())
    },
    import(request, operation) {
      return runCancellable(operation, signal => importRun(request, signal, operation))
    },
    refresh(options = {}, operation) {
      return runCancellable(operation, signal => refreshRun(options.confirmationId, signal, operation))
    },
    importFile(file, sites, operation) {
      return runCancellable(operation, signal => importFileRun(file, signal, sites, operation))
    },
    dismissConfirmation() { confirmation = undefined },
    cancel() {
      if (!writing) activeAbort?.abort()
    },
    async forget() {
      return exclusive(async () => {
        confirmation = undefined
        await store.forget()
        cached = null
      })
    },
    dispose() {
      if (disposed) return
      disposed = true
      abort.abort()
      activeAbort?.abort()
    },
  }
}
