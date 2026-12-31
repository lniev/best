import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { safeStorage, type Session } from 'electron'
import { z } from 'zod'
import { cookieIdentity } from './cookie-import/sites'
import { createCookieJar, type CookieJar } from './cookie-import/writer'
import type { JarCookie } from './cookie-import/types'

const MAX_COOKIES = 5000

/** Also used when deleting a profile that was never opened in this process. */
export function removeSessionCookieFiles(file: string): void {
  const failures: unknown[] = []
  for (const path of [`${file}.bak`, file]) {
    try {
      unlinkSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failures.push(error)
    }
  }
  if (failures.length) throw new AggregateError(failures, '未能清除已保存的浏览器会话，请重试。')
}

const partitionKeySchema = z.strictObject({
  topLevelSite: z.string().max(2048),
  hasCrossSiteAncestor: z.boolean(),
})
const savedCookieSchema = z.strictObject({
  name: z.string().max(1024),
  value: z.string().max(8192),
  domain: z.string().max(1024),
  path: z.string().max(2048).optional(),
  hostOnly: z.boolean(),
  secure: z.boolean(),
  httpOnly: z.boolean(),
  sameSite: z.enum(['unspecified', 'no_restriction', 'lax', 'strict']),
  partitionKey: partitionKeySchema.optional(),
  priority: z.enum(['Low', 'Medium', 'High']).optional(),
})
type SavedCookie = z.infer<typeof savedCookieSchema>

function isSessionCookie(cookie: JarCookie) {
  return cookie.session === true || cookie.expirationDate === undefined
}

function toSaved(cookie: JarCookie): SavedCookie | null {
  if (!cookie.name || !cookie.domain) return null
  return {
    name: cookie.name,
    value: cookie.value ?? '',
    domain: cookie.domain,
    ...(cookie.path ? { path: cookie.path } : {}),
    hostOnly: cookie.hostOnly,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
    ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}),
    ...(cookie.priority ? { priority: cookie.priority } : {}),
  }
}

function fromSaved(cookie: SavedCookie): JarCookie {
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    hostOnly: cookie.hostOnly,
    path: cookie.path || '/',
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
    ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}),
    ...(cookie.priority ? { priority: cookie.priority } : {}),
    session: true,
  }
}

export function createSessionCookieStore(options: {
  session: Session
  file: string
  createJar?: () => Promise<CookieJar>
  onError?: (message: string) => void
}) {
  const { session, file } = options
  const cookies = session.cookies
  const supported = typeof cookies?.on === 'function'
  const createJar = options.createJar ?? (() => createCookieJar(session))
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let dirty = false
  let generation = 0
  let resetting = false
  const saved = new Map<string, SavedCookie>()

  const encryptionAvailable = () => {
    try {
      return typeof safeStorage?.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()
    } catch {
      return false
    }
  }

  const saveNow = (strict: boolean) => {
    if (!encryptionAvailable()) {
      if (strict && saved.size > 0) throw new Error('无法保存清理后剩余的网站会话。')
      return
    }
    try {
      const list = [...saved.values()]
      const sealed = safeStorage.encryptString(JSON.stringify(list)).toString('base64')
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      if (existsSync(file)) {
        try {
          copyFileSync(file, `${file}.bak`)
          try { chmodSync(`${file}.bak`, 0o600) } catch { /* ignore */ }
        } catch { /* a backup is best-effort */ }
      }
      const temp = join(dirname(file), `.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`)
      try {
        writeFileSync(temp, JSON.stringify({ version: 2, sealed }), { encoding: 'utf8', mode: 0o600 })
        renameSync(temp, file)
        try { chmodSync(file, 0o600) } catch { /* ignore */ }
        if (!existsSync(`${file}.bak`)) {
          try {
            copyFileSync(file, `${file}.bak`)
            try { chmodSync(`${file}.bak`, 0o600) } catch { /* ignore */ }
          } catch { /* a backup is best-effort */ }
        }
      } catch (error) {
        try { unlinkSync(temp) } catch { /* ignore */ }
        throw error
      }
    } catch (error) {
      if (strict) throw error
      options.onError?.(error instanceof Error ? error.message : String(error))
    }
  }

  const readSealed = (path: string): SavedCookie[] | null => {
    if (!encryptionAvailable()) return null
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown; sealed?: unknown }
      if ((parsed.version !== 1 && parsed.version !== 2) || typeof parsed.sealed !== 'string') return null
      const raw = safeStorage.decryptString(Buffer.from(parsed.sealed, 'base64'))
      const list = savedCookieSchema.array().safeParse(JSON.parse(raw))
      return list.success ? list.data : null
    } catch {
      return null
    }
  }

  const loadSaved = (): SavedCookie[] => {
    const primary = readSealed(file)
    if (primary !== null) return primary
    return readSealed(`${file}.bak`) ?? []
  }

  const doCapture = async (revision: number, strict = false): Promise<void> => {
    if (revision !== generation) return
    let jar: CookieJar | undefined
    try {
      jar = await createJar()
      const all = await jar.readAll()
      if (revision !== generation) return
      saved.clear()
      for (const cookie of all) {
        if (!isSessionCookie(cookie)) continue
        const value = toSaved(cookie)
        if (!value) continue
        if (saved.size >= MAX_COOKIES && !saved.has(cookieIdentity(value))) continue
        saved.set(cookieIdentity(cookie), value)
      }
      dirty = false
      saveNow(strict)
    } catch (error) {
      if (strict) throw error
      options.onError?.(error instanceof Error ? error.message : String(error))
    } finally {
      if (jar) await jar.dispose().catch(() => undefined)
    }
  }

  const scheduleCapture = () => {
    dirty = true
    if (timer) return
    timer = setTimeout(() => {
      timer = undefined
      void capture()
    }, 1000)
    timer.unref?.()
  }

  const restore = async () => {
    const revision = generation
    for (const cookie of loadSaved()) {
      saved.set(cookieIdentity(cookie), cookie)
    }
    if (saved.size === 0) return
    let jar: CookieJar | undefined
    try {
      jar = await createJar()
      if (revision !== generation) return
      await jar.write([...saved.values()].map(fromSaved))
      await jar.flush()
    } catch (error) {
      options.onError?.(error instanceof Error ? error.message : String(error))
    } finally {
      if (jar) await jar.dispose().catch(() => undefined)
    }
  }

  const readyPromise = restore()
  // A clear must wait for any write already dispatched by restore. Subsequent
  // captures run after the clear, even if a previous cleanup failed.
  let pending = readyPromise
  const enqueue = (action: () => Promise<void>) => {
    const result = pending.then(action, action)
    pending = result
    return result
  }
  const capture = () => {
    const revision = generation
    return enqueue(() => doCapture(revision))
  }

  const onChange = () => {
    if (!disposed && !resetting) scheduleCapture()
  }
  if (supported) {
    void readyPromise.finally(() => {
      if (!disposed) cookies.on('changed', onChange)
    })
  }

  const cancelTimer = () => {
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const resetSnapshots = (keepRemaining: boolean) => {
    const revision = ++generation
    resetting = true
    cancelTimer()
    dirty = false
    return enqueue(async () => {
      try {
        saved.clear()
        // Never rotate the pre-clear primary into the fallback, even if the
        // replacement read or save fails.
        removeSessionCookieFiles(file)
        if (keepRemaining) await doCapture(revision, true)
      } finally {
        if (revision === generation) resetting = false
      }
    })
  }

  return {
    ready: () => readyPromise.catch(() => undefined),
    capture,
    flush() {
      cancelTimer()
      return capture()
    },
    clear: () => resetSnapshots(false),
    flushAfterSiteClear: () => resetSnapshots(true),
    dispose() {
      if (disposed) return
      disposed = true
      cancelTimer()
      if (supported && typeof cookies.removeListener === 'function') cookies.removeListener('changed', onChange)
      if (dirty) void capture()
    },
  }
}
