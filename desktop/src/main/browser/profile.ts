import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { app, BrowserWindow, dialog, shell, type Session } from 'electron'
import { z } from 'zod'
import {
  externalBrowserIdSchema,
  sidebarBrowserStateSchema,
  type ExternalBrowserId,
  type SidebarBrowserCommand,
  type SidebarBrowserState,
} from '@best/contracts'
import { browserUrl } from './policy'
import { DEFAULT_BROWSER_PROFILE_ID } from './workspace-profiles'
import {
  copyRules,
  electronProxyConfig,
  MAX_PROXY_RULES,
  normalizeProxy,
  proxyKey,
  sameProxy,
  type StoredProxyConfig as ProxyConfig,
} from './routing'

type BrowserLibrary = NonNullable<SidebarBrowserState['library']>
type LibraryEntry = BrowserLibrary['history'][number]
type DownloadEntry = BrowserLibrary['downloads'][number]
type DownloadAction = 'cancel' | 'show' | 'remove'
type Attachment = { privateMode: boolean; owns: (id: number) => boolean }
type SessionAttachment = {
  session: Session
  attachments: Set<Attachment>
  listener: (event: Electron.Event, item: Electron.DownloadItem, webContents: Electron.WebContents) => void
}
type LiveDownload = { item: Electron.DownloadItem; cleanup: () => void }

const MAX_HISTORY = 200
const MAX_BOOKMARKS = 200
const MAX_DOWNLOADS = 100
const MAX_RESTORES = 100
const MAX_FILE = 8 * 1024 * 1024
const MAX_STORED_TITLE = 512
const noFollow = process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW

const proxyRuleSchema = z.strictObject({
  host: z.string().min(1).max(300),
  mode: z.enum(['direct', 'manual']),
  server: z.string().max(300),
})
const proxySchema = z.strictObject({
  mode: z.enum(['system', 'direct', 'manual']),
  server: z.string().max(300),
  rules: z.array(proxyRuleSchema).max(MAX_PROXY_RULES).optional(),
})
const libraryEntrySchema = z.strictObject({
  url: z.string().min(1).max(8192),
  title: z.string().max(1024),
  at: z.int().nonnegative().max(8640000000000000),
})
const downloadSchema = z.strictObject({
  id: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
  name: z.string().max(1024),
  received: z.int().nonnegative(),
  total: z.int().nonnegative(),
  status: z.enum(['progress', 'completed', 'cancelled', 'failed']),
})
const downloadPathsSchema = z
  .record(
    z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
    z.string().min(1).max(4096).refine((value) => isAbsolute(value)),
  )
  .refine((value) => Object.getOwnPropertyNames(value).length <= MAX_DOWNLOADS)
const restoreSchema = z.strictObject({
  pageId: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
  url: z.string().min(1).max(8192),
  profileId: sidebarBrowserStateSchema.shape.browserProfileId,
})
const fileSchema = z.strictObject({
  version: z.literal(1),
  browsers: z.array(z.tuple([z.string().max(1024), externalBrowserIdSchema])).max(100).optional(),
  proxy: proxySchema,
  history: z.array(libraryEntrySchema).max(MAX_HISTORY),
  bookmarks: z.array(libraryEntrySchema).max(MAX_BOOKMARKS),
  downloads: z.array(downloadSchema).max(MAX_DOWNLOADS),
  downloadPaths: downloadPathsSchema.optional(),
  restores: z.array(restoreSchema).max(MAX_RESTORES),
})

const sensitiveSubstring =
  /token|secret|password|passwd|credential|authorization|cookie|session|jwt|bearer|saml|assertion|oauth|api[-_]?key|apikey|private[-_]?key/i
const sensitiveParamName =
  /(^|[-_.])(?:code|key|sig|signature|sid|pass|pwd|pin|otp|cvv|card|iban|ssn|auth)([-_.]|$)/i
const tokenValue =
  /^(?:Bearer\s|Basic\s|-----BEGIN|gh[pousr]_|sk-|xox[baprs]-|[A-Za-z0-9_-]{24,}$|[a-f0-9]{32,}$|eyJ[A-Za-z0-9_-]*\.)/i

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function sensitiveParam(raw: string): boolean {
  const key = decodeSafe(raw).trim().toLowerCase()
  return !!key && (sensitiveSubstring.test(key) || sensitiveParamName.test(key))
}

function secretValue(raw: string): boolean {
  if (!raw) return false
  const value = decodeSafe(raw)
  return (
    tokenValue.test(value) ||
    /(?:token|secret|password|passwd|api[-_]?key)\s*[:=]/i.test(value) ||
    /-----BEGIN/.test(value)
  )
}

function redactFragment(hash: string): string {
  if (!hash || hash === '#') return ''
  const raw = hash.slice(1)
  if (!raw) return ''
  if (raw.includes('=')) {
    const kept: string[] = []
    let dropped = false
    for (const part of raw.split('&')) {
      const eq = part.indexOf('=')
      const key = eq >= 0 ? part.slice(0, eq) : part
      const value = eq >= 0 ? part.slice(eq + 1) : ''
      if (sensitiveParam(key) || secretValue(value)) {
        dropped = true
        continue
      }
      kept.push(part)
    }
    if (!kept.length) return ''
    return dropped ? '#' + kept.join('&') : '#' + raw
  }
  const decoded = decodeSafe(raw)
  if (
    sensitiveParam(raw) ||
    sensitiveParam(decoded) ||
    secretValue(raw) ||
    secretValue(decoded)
  )
    return ''
  return '#' + raw
}

// Adapted from Orca 1.4.214 src/shared/browser/navigation/browser-history-redaction.ts
// (MIT, desktop/third-party/orca-LICENSE.txt). Also filters credentials and fragments.
function safeEntryUrl(raw: string, appOrigin: string): string | undefined {
  if (typeof raw !== 'string') return
  const href = browserUrl(raw, appOrigin)
  if (!href) return
  try {
    const url = new URL(href)
    if (url.username || url.password) return
    let changed = false
    const params = new URLSearchParams()
    for (const [key, value] of url.searchParams) {
      if (sensitiveParam(key) || secretValue(value)) {
        changed = true
        continue
      }
      params.append(key, value)
    }
    if (changed) {
      const query = params.toString()
      url.search = query ? '?' + query : ''
    }
    url.hash = redactFragment(url.hash)
    const result = url.href
    return result.length <= 8192 ? result : undefined
  } catch {
    return
  }
}

function sanitizeTitle(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const text = raw
    .replace(/[\p{Cc}\p{Bidi_Control}\p{Cf}\p{Cs}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, '[已过滤]')
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
      '[已过滤]',
    )
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[已过滤]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[已过滤]')
    .replace(
      /((?:access|refresh|id)?[_-]?token|api[_-]?key|secret|password|passwd|authorization)\s*[:=]\s*\S+/gi,
      '$1=[已过滤]',
    )
  return text.slice(0, MAX_STORED_TITLE)
}

// Adapted from Orca 1.4.214 src/shared/browser/downloads/browser-download-filename.ts
// (MIT, desktop/third-party/orca-LICENSE.txt).
function normalizeDownloadName(raw: unknown): string {
  const input = typeof raw === 'string' ? raw : ''
  const base = input.replace(/\\/g, '/').split('/').at(-1) ?? ''
  let name = base
    .trim()
    .replace(/^[.\s]+/u, '')
    .replace(/[<>:"|?*\p{Cc}\p{Cf}\p{Cs}]/gu, '_')
    .replace(/[.\s]+$/u, '')
  if (!name || name === '.' || name === '..') name = 'download'
  if (/^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9\u00B9\u00B2\u00B3]|lpt[1-9\u00B9\u00B2\u00B3])(?:\.|$)/iu.test(name))
    name = '_' + name
  if (Buffer.byteLength(name, 'utf8') > 255) {
    const dot = name.lastIndexOf('.')
    const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : ''
    const stem = ext ? name.slice(0, dot) : name
    const limit = 255 - Buffer.byteLength(ext, 'utf8')
    let fitted = ''
    for (const char of stem) {
      if (Buffer.byteLength(fitted + char, 'utf8') > limit) break
      fitted += char
    }
    name = ((fitted || 'download') + ext).replace(/[.\s]+$/u, '') || 'download'
  }
  return name.slice(0, 1024)
}

function clampBytes(value: unknown): number {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 0
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, number))
}

function clampTime(value: unknown): number {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 0
  return Math.min(8640000000000000, Math.max(0, number))
}

function safeCall<T>(call: () => T, fallback: T): T {
  try {
    const value = call()
    return value === undefined || value === null ? fallback : value
  } catch {
    return fallback
  }
}

function downloadProgressing(item: Electron.DownloadItem): boolean {
  if (typeof item.getState !== 'function') return true
  return safeCall(() => item.getState() === 'progressing', true)
}

function validPageId(value: unknown): value is string {
  return restoreSchema.shape.pageId.safeParse(value).success
}

export function createBrowserProfile(
  account: { api: string; userId: number },
  appOrigin: string,
) {
  if (
    !account ||
    typeof account.api !== 'string' ||
    !account.api ||
    account.api.length > 4096 ||
    /[\p{Cc}\p{Cf}\p{Cs}]/u.test(account.api) ||
    !Number.isSafeInteger(account.userId) ||
    account.userId <= 0
  )
    throw new Error('浏览器配置账号无效')
  let source: URL
  try {
    source = new URL(appOrigin)
  } catch {
    throw new Error('浏览器配置来源无效')
  }
  if (
    (source.protocol !== 'http:' && source.protocol !== 'https:') ||
    source.username ||
    source.password
  )
    throw new Error('浏览器配置来源无效')
  const origin = source.origin
  const root = app.getPath('userData')
  const scope = createHash('sha256')
    .update(JSON.stringify([account.api, account.userId]))
    .digest('hex')
  const file = join(root, 'browser-' + scope + '.json')

  let disposed = false
  let proxy: ProxyConfig = { mode: 'system', server: '', rules: [] }
  let history: LibraryEntry[] = []
  let bookmarks: LibraryEntry[] = []
  let downloads: DownloadEntry[] = []
  const restores = new Map<string, { url: string; profileId: string }>()
  const browsers = new Map<string, ExternalBrowserId>()
  const attached = new Map<Session, SessionAttachment>()
  const appliedKeys = new WeakMap<Session, string>()
  const liveDownloads = new Map<string, LiveDownload>()
  const downloadPaths = new Map<string, string>()
  let nativeTail: Promise<unknown> = Promise.resolve()
  let persistTimer: ReturnType<typeof setTimeout> | undefined

  function enqueue<T>(task: () => Promise<T> | T): Promise<T> {
    const next = nativeTail.then(task, task)
    nativeTail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  function sanitizeEntries(list: LibraryEntry[], limit: number): LibraryEntry[] {
    const result: LibraryEntry[] = []
    const seen = new Set<string>()
    for (const entry of list) {
      if (result.length >= limit) break
      const url = safeEntryUrl(entry.url, origin)
      if (!url || seen.has(url)) continue
      seen.add(url)
      result.push({
        url,
        title: sanitizeTitle(entry.title),
        at: clampTime(entry.at),
      })
    }
    return result
  }

  function load() {
    try {
      const info = lstatSync(file, { throwIfNoEntry: false })
      if (!info || !info.isFile() || info.isSymbolicLink() || info.size > MAX_FILE) return
      const fd = openSync(file, constants.O_RDONLY | noFollow)
      let text = ''
      try {
        const buffer = Buffer.alloc(info.size)
        let offset = 0
        while (offset < buffer.length) {
          const count = readSync(fd, buffer, offset, buffer.length - offset, offset)
          if (count <= 0) break
          offset += count
        }
        text = buffer.subarray(0, offset).toString('utf8')
      } finally {
        closeSync(fd)
      }
      const parsed = fileSchema.safeParse(JSON.parse(text) as unknown)
      if (!parsed.success) return
      for (const [site, browser] of parsed.data.browsers ?? []) {
        const url = URL.parse(site)
        if (url && url.origin === site && ['http:', 'https:'].includes(url.protocol)) browsers.set(site, browser)
      }
      proxy = normalizeProxy(parsed.data.proxy, [])
      history = sanitizeEntries(parsed.data.history, MAX_HISTORY)
      bookmarks = sanitizeEntries(parsed.data.bookmarks, MAX_BOOKMARKS)
      const seenDownloads = new Set<string>()
      for (const entry of parsed.data.downloads) {
        if (downloads.length >= MAX_DOWNLOADS || seenDownloads.has(entry.id)) continue
        seenDownloads.add(entry.id)
        downloads.push({
          id: entry.id,
          name: normalizeDownloadName(entry.name),
          received: clampBytes(entry.received),
          total: clampBytes(entry.total),
          status: entry.status === 'progress' ? 'failed' : entry.status,
        })
      }
      const storedPaths = parsed.data.downloadPaths
      if (storedPaths) {
        for (const entry of downloads) {
          if (entry.status !== 'completed') continue
          if (!Object.hasOwn(storedPaths, entry.id)) continue
          const storedPath = storedPaths[entry.id]
          if (downloadPathValid(entry.name, storedPath)) downloadPaths.set(entry.id, storedPath)
        }
      }
      for (const entry of parsed.data.restores) {
        const url = safeEntryUrl(entry.url, origin)
        if (!url) continue
        restores.delete(entry.pageId)
        // Entries written before profile selection belong to the original partition.
        restores.set(entry.pageId, { url, profileId: entry.profileId ?? DEFAULT_BROWSER_PROFILE_ID })
      }
      while (restores.size > MAX_RESTORES) {
        const oldest = restores.keys().next().value
        if (oldest === undefined) break
        restores.delete(oldest)
      }
    } catch {
      // A missing, changed-permission or corrupt profile starts clean.
    }
  }

  function proxySnapshot(config: ProxyConfig): BrowserLibrary['proxy'] {
    return {
      mode: config.mode,
      server: config.server,
      ...(config.rules.length ? { rules: copyRules(config.rules) } : {}),
    }
  }

  function copyProxy(config: ProxyConfig): ProxyConfig {
    return { mode: config.mode, server: config.server, rules: copyRules(config.rules) }
  }

  function snapshot(): BrowserLibrary {
    return {
      proxy: proxySnapshot(proxy),
      history: history.map((entry) => ({ ...entry })),
      bookmarks: bookmarks.map((entry) => ({ ...entry })),
      downloads: downloads.map((entry) => ({ ...entry })),
    }
  }

  function downloadPathValid(name: string, path: unknown): path is string {
    return (
      typeof path === 'string' &&
      path.length > 0 &&
      path.length <= 4096 &&
      isAbsolute(path) &&
      basename(path) === name
    )
  }

  function persistedDownloadPaths(): Record<string, string> {
    const result: Record<string, string> = {}
    for (const entry of downloads) {
      if (entry.status !== 'completed') continue
      const path = downloadPaths.get(entry.id)
      if (!downloadPathValid(entry.name, path)) continue
      result[entry.id] = path
    }
    return result
  }

  function setDownloadPath(id: string, path: string) {
    if (path && isAbsolute(path) && path.length <= 4096) downloadPaths.set(id, path)
  }

  function save() {
    const storedPaths = persistedDownloadPaths()
    const hasPaths = Object.keys(storedPaths).length > 0
    const document = fileSchema.parse({
      version: 1,
      ...(browsers.size && { browsers: [...browsers] }),
      proxy: proxySnapshot(proxy),
      history,
      bookmarks,
      downloads,
      ...(hasPaths ? { downloadPaths: storedPaths } : {}),
      restores: [...restores].map(([pageId, { url, profileId }]) => ({
        pageId,
        url,
        ...(profileId !== DEFAULT_BROWSER_PROFILE_ID && { profileId }),
      })),
    })
    const text = JSON.stringify(document)
    if (Buffer.byteLength(text, 'utf8') > MAX_FILE) throw new Error('浏览器数据过大')
    const temporary = join(root, '.browser-' + scope + '-' + randomUUID() + '.tmp')
    let fd: number | undefined
    try {
      fd = openSync(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
        0o600,
      )
      writeFileSync(fd, text, 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      renameSync(temporary, file)
    } catch (error) {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          /* already closed */
        }
      }
      try {
        unlinkSync(temporary)
      } catch {
        /* temporary file never existed */
      }
      throw error
    }
  }

  function saveQuiet() {
    try {
      save()
    } catch {
      // Keep the live library usable even if the profile disk is unavailable.
    }
  }

  function scheduleSave() {
    if (disposed || persistTimer) return
    persistTimer = setTimeout(() => {
      persistTimer = undefined
      saveQuiet()
    }, 500)
    persistTimer.unref?.()
  }

  function flushSave() {
    if (persistTimer) {
      clearTimeout(persistTimer)
      persistTimer = undefined
    }
    save()
  }

  function flushSaveQuiet() {
    try {
      flushSave()
    } catch {
      // Keep the live library usable even if the profile disk is unavailable.
    }
  }

  function trimRestores() {
    while (restores.size > MAX_RESTORES) {
      const oldest = restores.keys().next().value
      if (oldest === undefined) break
      restores.delete(oldest)
    }
  }

  async function applyProxy(session: Session, config: ProxyConfig) {
    await session.setProxy(electronProxyConfig(config))
    await session.closeAllConnections()
    appliedKeys.set(session, proxyKey(config))
  }

  async function configure(next: ProxyConfig): Promise<BrowserLibrary> {
    return enqueue(async () => {
      if (disposed) throw new Error('浏览器配置已关闭')
      const previous = copyProxy(proxy)
      const sessions = [...attached.keys()]
      const touched: Session[] = []
      const key = proxyKey(next)
      try {
        for (const session of sessions) {
          if (appliedKeys.get(session) === key) continue
          touched.push(session)
          await applyProxy(session, next)
        }
        if (!sameProxy(previous, next)) {
          proxy = copyProxy(next)
          try {
            flushSave()
          } catch (error) {
            proxy = previous
            throw error
          }
        }
        return snapshot()
      } catch (error) {
        for (const session of touched) {
          try {
            await applyProxy(session, previous)
          } catch {
            appliedKeys.delete(session)
          }
        }
        throw error
      }
    })
  }

  function ready(session: Session): Promise<void> {
    return enqueue(async () => {
      if (disposed) return
      if (appliedKeys.get(session) === proxyKey(proxy)) return
      await applyProxy(session, proxy)
    })
  }

  function clearSiteData(): Promise<BrowserLibrary> {
    return enqueue(async () => {
      if (disposed) return snapshot()
      let firstError: unknown
      for (const session of attached.keys()) {
        try {
          await session.closeAllConnections()
          await session.clearData()
        } catch (error) {
          if (!firstError) firstError = error
        }
      }
      if (firstError) throw firstError
      return snapshot()
    })
  }

  function record(pageId: string | undefined, url: string, title: string, profileId = DEFAULT_BROWSER_PROFILE_ID) {
    if (disposed) return
    const safeUrl = safeEntryUrl(url, origin)
    if (!safeUrl) return
    const safeTitle = sanitizeTitle(title)
    const now = Date.now()
    if (validPageId(pageId)) {
      restores.delete(pageId)
      restores.set(pageId, { url: safeUrl, profileId })
      trimRestores()
    }
    const index = history.findIndex((entry) => entry.url === safeUrl)
    if (index >= 0) {
      const existing = history[index]
      history.splice(index, 1)
      history.unshift({ url: safeUrl, title: safeTitle || existing.title, at: now })
    } else {
      history.unshift({ url: safeUrl, title: safeTitle, at: now })
      if (history.length > MAX_HISTORY) history.length = MAX_HISTORY
    }
    scheduleSave()
  }

  function importHistory(entries: Array<{ url: string; title: string; at: number }>): { library: BrowserLibrary; count: number } {
    if (disposed) return { library: snapshot(), count: 0 }
    const merged = new Map<string, LibraryEntry>()
    for (const entry of history) merged.set(entry.url, entry)
    const nowMs = Date.now()
    const changed = new Set<string>()
    for (const entry of entries.slice(0, 500)) {
      const url = safeEntryUrl(entry.url, origin)
      if (!url) continue
      const at = Number.isFinite(entry.at) ? Math.max(0, Math.min(nowMs, Math.round(entry.at))) : nowMs
      const title = sanitizeTitle(entry.title)
      const existing = merged.get(url)
      if (!existing || at > existing.at) {
        merged.set(url, { url, title: title || existing?.title || '', at })
        changed.add(url)
      } else if (!existing.title && title) {
        merged.set(url, { ...existing, title })
        changed.add(url)
      }
    }
    history = [...merged.values()].sort((a, b) => b.at - a.at).slice(0, MAX_HISTORY)
    flushSave()
    return { library: snapshot(), count: changed.size }
  }

  function forget(pageId: string) {
    if (disposed || !validPageId(pageId)) return
    if (restores.delete(pageId)) scheduleSave()
  }

  function forgetProfile(profileId: string) {
    if (disposed) return
    const removed = [...restores].filter(([, entry]) => entry.profileId === profileId)
    if (!removed.length) return
    for (const [pageId] of removed) restores.delete(pageId)
    try {
      flushSave()
    } catch (error) {
      for (const [pageId, entry] of removed) restores.set(pageId, entry)
      scheduleSave()
      throw error
    }
  }

  function restoredProfileId(pageId: string): string | undefined {
    if (disposed || !validPageId(pageId)) return
    return restores.get(pageId)?.profileId
  }

  function restored(pageId: string, profileId = DEFAULT_BROWSER_PROFILE_ID): string | undefined {
    if (disposed || !validPageId(pageId)) return
    const entry = restores.get(pageId)
    return entry?.profileId === profileId ? entry.url : undefined
  }

  function toggleBookmark(active?: { url: string; title: string }): BrowserLibrary {
    if (!active || typeof active.url !== 'string') return snapshot()
    const url = safeEntryUrl(active.url, origin)
    if (!url) return snapshot()
    const title = sanitizeTitle(active.title)
    const index = bookmarks.findIndex((entry) => entry.url === url)
    if (index >= 0) {
      bookmarks.splice(index, 1)
    } else {
      const fallback = title || history.find((entry) => entry.url === url)?.title || ''
      bookmarks.unshift({ url, title: fallback, at: Date.now() })
      if (bookmarks.length > MAX_BOOKMARKS) bookmarks.length = MAX_BOOKMARKS
    }
    flushSave()
    return snapshot()
  }

  function removeBookmark(rawUrl: string): BrowserLibrary {
    const url = safeEntryUrl(rawUrl, origin)
    if (url) {
      const index = bookmarks.findIndex((entry) => entry.url === url)
      if (index >= 0) {
        bookmarks.splice(index, 1)
        flushSave()
      }
    }
    return snapshot()
  }

  function dropDownloadRuntime(id: string, cancel: boolean) {
    const live = liveDownloads.get(id)
    if (live) {
      live.cleanup()
      liveDownloads.delete(id)
      if (cancel) {
        safeCall(() => {
          if (downloadProgressing(live.item)) live.item.cancel()
          return true
        }, false)
      }
    }
    downloadPaths.delete(id)
  }

  function enforceDownloadLimit() {
    while (downloads.length > MAX_DOWNLOADS) {
      const dropped = downloads.pop()
      if (!dropped) break
      dropDownloadRuntime(dropped.id, true)
    }
  }

  function attachDownloadEvents(id: string, item: Electron.DownloadItem) {
    const live: LiveDownload = { item, cleanup: () => {} }
    const onUpdated = (_event: Electron.Event, state: 'progressing' | 'interrupted') => {
      const current = downloads.find((entry) => entry.id === id)
      if (!current) return
      current.received = clampBytes(safeCall(() => item.getReceivedBytes(), current.received))
      const total = safeCall(() => item.getTotalBytes(), 0)
      if (total > 0) current.total = clampBytes(total)
      const savePath = safeCall(() => item.getSavePath(), '')
      setDownloadPath(id, savePath)
      if (state === 'interrupted' && current.status === 'progress') {
        current.status = 'failed'
        safeCall(() => {
          if (downloadProgressing(item)) item.cancel()
          return true
        }, false)
        downloadPaths.delete(id)
        flushSaveQuiet()
        return
      }
      scheduleSave()
    }
    const onDone = (
      _event: Electron.Event,
      state: 'completed' | 'cancelled' | 'interrupted',
    ) => {
      const current = downloads.find((entry) => entry.id === id)
      live.cleanup()
      if (liveDownloads.get(id) === live) liveDownloads.delete(id)
      if (!current) {
        downloadPaths.delete(id)
        return
      }
      const savePath = safeCall(() => item.getSavePath(), '')
      setDownloadPath(id, savePath)
      current.received = clampBytes(safeCall(() => item.getReceivedBytes(), current.received))
      const total = safeCall(() => item.getTotalBytes(), 0)
      if (total > 0) current.total = clampBytes(total)
      if (state === 'completed') {
        current.status = 'completed'
      } else if (state === 'cancelled') {
        if (current.status !== 'failed') current.status = 'cancelled'
        downloadPaths.delete(id)
      } else {
        if (current.status !== 'cancelled') current.status = 'failed'
        downloadPaths.delete(id)
      }
      flushSaveQuiet()
    }
    if (typeof item.on === 'function' && typeof item.once === 'function') {
      item.on('updated', onUpdated)
      item.once('done', onDone)
      live.cleanup = () => {
        if (typeof item.off !== 'function') return
        try {
          item.off('updated', onUpdated)
        } catch {
          /* item already finalized */
        }
        try {
          item.off('done', onDone)
        } catch {
          /* item already finalized */
        }
      }
    }
    liveDownloads.set(id, live)
  }

  function downloadAction(id: string, action: DownloadAction): BrowserLibrary {
    const index = downloads.findIndex((entry) => entry.id === id)
    if (index < 0) throw new Error('下载记录不存在')
    const entry = downloads[index]
    if (action === 'cancel') {
      if (entry.status === 'progress') {
        const live = liveDownloads.get(id)
        if (live) {
          safeCall(() => {
            if (downloadProgressing(live.item)) live.item.cancel()
            return true
          }, false)
        }
        entry.status = 'cancelled'
        downloadPaths.delete(id)
        flushSave()
      }
      return snapshot()
    }
    if (action === 'show') {
      if (entry.status !== 'completed') throw new Error('下载尚未完成')
      const savePath = downloadPaths.get(id)
      if (!savePath || !isAbsolute(savePath) || basename(savePath) !== entry.name)
        throw new Error('无法定位下载文件')
      const exists = safeCall(() => {
        const info = statSync(savePath, { throwIfNoEntry: false })
        return !!info && info.isFile()
      }, false)
      if (!exists) throw new Error('下载文件不存在或已被移动')
      if (typeof shell?.showItemInFolder !== 'function') throw new Error('无法定位下载文件')
      shell.showItemInFolder(savePath)
      return snapshot()
    }
    const live = liveDownloads.get(id)
    if (live && entry.status === 'progress') {
      safeCall(() => {
        if (downloadProgressing(live.item)) live.item.cancel()
        return true
      }, false)
    }
    dropDownloadRuntime(id, false)
    downloads.splice(index, 1)
    downloadPaths.delete(id)
    flushSave()
    return snapshot()
  }

  // Adapted from Orca 1.4.214 src/main/browser/downloads/browser-session-download-policy.ts
  // (MIT, desktop/third-party/orca-LICENSE.txt). Ordinary, live guests only; private partitions
  // are refused. The native save dialog is shown synchronously so nothing downloads silently.
  function routeDownload(
    state: SessionAttachment,
    event: Electron.Event,
    item: Electron.DownloadItem,
    webContents: Electron.WebContents,
  ) {
    if (event && event.defaultPrevented) return
    const deny = () => {
      try {
        event.preventDefault()
      } catch {
        /* event already gone */
      }
    }
    if (disposed || !webContents) {
      deny()
      return
    }
    const destroyed = safeCall(
      () => typeof webContents.isDestroyed === 'function' && webContents.isDestroyed(),
      true,
    )
    if (destroyed) {
      deny()
      return
    }
    try {
      if (webContents.session && webContents.session !== state.session) {
        deny()
        return
      }
    } catch {
      deny()
      return
    }
    if (typeof webContents.id !== 'number' || !Number.isSafeInteger(webContents.id)) {
      deny()
      return
    }
    let privateOwned = false
    let normalOwned = false
    for (const attachment of state.attachments) {
      try {
        if (attachment.owns(webContents.id)) {
          if (attachment.privateMode) privateOwned = true
          else normalOwned = true
        }
      } catch {
        /* an exited page is not a download source */
      }
    }
    if (privateOwned || !normalOwned) {
      deny()
      return
    }
    let id: string | undefined
    try {
      const requestedName = normalizeDownloadName(
        safeCall(() => item.getFilename(), 'download'),
      )
      let defaultPath = requestedName
      try {
        const directory = app.getPath('downloads')
        if (directory) defaultPath = join(directory, requestedName)
      } catch {
        /* keep the bare filename when Downloads is unavailable */
      }
      const options: Electron.SaveDialogSyncOptions = {
        title: '保存下载文件',
        buttonLabel: '保存',
        defaultPath,
        properties: ['showOverwriteConfirmation'],
      }
      let chosenPath: string | undefined
      if (safeCall(() => typeof dialog?.showSaveDialogSync === 'function', false)) {
        let parent: Electron.BrowserWindow | null = null
        try {
          parent = BrowserWindow.fromWebContents(webContents.hostWebContents ?? webContents)
        } catch {
          parent = null
        }
        chosenPath = safeCall(
          () =>
            parent
              ? dialog.showSaveDialogSync(parent, options)
              : dialog.showSaveDialogSync(options),
          '',
        )
        if (!chosenPath) {
          deny()
          return
        }
      } else if (typeof item.setSaveDialogOptions === 'function') {
        item.setSaveDialogOptions(options)
      } else {
        deny()
        return
      }
      let name = requestedName
      if (chosenPath) {
        name = normalizeDownloadName(
          chosenPath.replace(/\\/g, '/').split('/').at(-1) ?? requestedName,
        )
        item.setSavePath(chosenPath)
      }
      id = randomUUID()
      downloads.unshift({
        id,
        name,
        received: clampBytes(safeCall(() => item.getReceivedBytes(), 0)),
        total: clampBytes(safeCall(() => item.getTotalBytes(), 0)),
        status: 'progress',
      })
      enforceDownloadLimit()
      if (chosenPath) setDownloadPath(id, chosenPath)
      attachDownloadEvents(id, item)
      scheduleSave()
    } catch {
      if (id) {
        const index = downloads.findIndex((entry) => entry.id === id)
        if (index >= 0) downloads.splice(index, 1)
        dropDownloadRuntime(id, true)
      }
      safeCall(() => {
        item.cancel()
        return true
      }, false)
      deny()
    }
  }

  function attach(
    session: Session,
    privateMode: boolean,
    owns: (id: number) => boolean,
  ): () => void {
    if (disposed || !session) return () => {}
    let state = attached.get(session)
    if (!state) {
      const created: SessionAttachment = {
        session,
        attachments: new Set(),
        listener: () => {},
      }
      created.listener = (event, item, webContents) =>
        routeDownload(created, event, item, webContents)
      session.on('will-download', created.listener)
      attached.set(session, created)
      state = created
    }
    const attachment: Attachment = {
      privateMode: privateMode === true,
      owns: typeof owns === 'function' ? owns : () => false,
    }
    state.attachments.add(attachment)
    let active = true
    return () => {
      if (!active) return
      active = false
      const current = attached.get(session)
      if (!current) return
      current.attachments.delete(attachment)
      if (current.attachments.size === 0) {
        session.off('will-download', current.listener)
        attached.delete(session)
      }
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    if (persistTimer) {
      clearTimeout(persistTimer)
      persistTimer = undefined
    }
    for (const state of attached.values()) {
      try {
        state.session.off('will-download', state.listener)
      } catch {
        /* session already retired */
      }
    }
    attached.clear()
    for (const entry of downloads) {
      if (entry.status !== 'progress') continue
      const live = liveDownloads.get(entry.id)
      if (!live) {
        entry.status = 'failed'
        continue
      }
      entry.status = 'cancelled'
      live.cleanup()
      safeCall(() => {
        if (downloadProgressing(live.item)) live.item.cancel()
        return true
      }, false)
    }
    for (const live of liveDownloads.values()) live.cleanup()
    liveDownloads.clear()
    for (const entry of downloads) {
      if (entry.status !== 'completed') downloadPaths.delete(entry.id)
    }
    saveQuiet()
  }

  async function command(
    input: SidebarBrowserCommand,
    active?: { url: string; title: string },
  ): Promise<BrowserLibrary> {
    if (disposed) return snapshot()
    switch (input.op) {
      case 'library':
        return snapshot()
      case 'configure':
        return configure(normalizeProxy(input.proxy, proxy.rules))
      case 'clearHistory':
        history = []
        restores.clear()
        flushSave()
        return snapshot()
      case 'clearSiteData':
        return clearSiteData()
      case 'download':
        return downloadAction(input.id, input.action)
      case 'bookmark':
        return toggleBookmark(active)
      case 'removeBookmark':
        return removeBookmark(input.url)
      default:
        return snapshot()
    }
  }

  load()
  return {
    preferredBrowser: (site: string) => browsers.get(site),
    rememberBrowser(site: string, id?: ExternalBrowserId) {
      if (disposed) return
      browsers.delete(site)
      if (id) browsers.set(site, id)
      if (browsers.size > 100) browsers.delete(browsers.keys().next().value!)
      flushSaveQuiet()
    },
    attach,
    ready,
    restored,
    restoredProfileId,
    record,
    importHistory,
    forget,
    forgetProfile,
    command,
    dispose,
  }
}
