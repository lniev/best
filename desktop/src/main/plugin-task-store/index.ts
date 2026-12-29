import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { PLUGIN_SDK_LIMITS, pluginTaskResultPageSchema } from '@best/contracts'
import type { TaskHost, TaskIdentity, TaskScope, TaskStore } from '@best/workspace/plugin-tasks'
import { desktopConfig } from '../config'
import { check, uuid } from '../device/channel'
import type { Login } from '../local-host/exchange'
import { applyChange, validate, type Ledger } from './records'
import { openVault, type Protection } from './vault'

export type DesktopTaskOptions = {
  app: Pick<Electron.App, 'isReady' | 'hasSingleInstanceLock' | 'getPath'>
  protection: Protection
  api: string
  currentLogin(): Pick<Login, 'userId' | 'sessionId' | 'expiresAt'> | null
  signal: AbortSignal
}

export type DesktopTaskSession = {
  readonly store: TaskStore
  readonly identity: TaskIdentity
  current(): TaskScope | null
  close(host: Pick<TaskHost, 'settled'> | null): Promise<void>
  logout(): Promise<void>
}

// Electron owns the cross-process profile lock. This map excludes duplicate
// in-process hosts (including opens racing during safeStorage initialization).
type Writer = { session?: DesktopTaskSession }
const writers = new Map<string, Writer>()
const unavailable = () => new Error('本机任务存储不可用')

export async function openDesktopTaskStore(options: DesktopTaskOptions): Promise<DesktopTaskSession> {
  try {
    const { app, api, protection, signal, currentLogin } = options
    check(process.platform === 'darwin' || process.platform === 'linux')
    check(app.isReady() && app.hasSingleInstanceLock())
    check(api && desktopConfig(true, { BEST_DESKTOP_API_ORIGIN: api }).api === api)
    const login = currentLogin()
    check(login && Number.isSafeInteger(login.userId) && login.userId > 0 && uuid(login.sessionId))
    const { userId, sessionId } = login
    const profile = app.getPath('userData')
    check(isAbsolute(profile))
    const info = await lstat(profile)
    check(info.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o022))
    const root = await realpath(profile)
    const writer = JSON.stringify([info.dev, info.ino, api])
    const holder: Writer = {}

    function owner() {
      check(app.hasSingleInstanceLock() && app.getPath('userData') === profile && writers.get(writer) === holder)
    }

    function active() {
      owner()
      const now = Date.now()
      const next = currentLogin()
      check(!signal.aborted && next?.userId === userId && next.sessionId === sessionId &&
        Number.isSafeInteger(next.expiresAt) && next.expiresAt > now && next.expiresAt <= now + 960_000)
    }

    // Logout can also arrive just after a completed handoff. Reacquire the
    // profile exclusively and match the old login before erasing anything.
    async function clearReleased(loginScope: string) {
      const lease = writers.get(writer)
      if (lease) {
        if (!lease.session) throw unavailable()
        if (lease.session.identity.loginScope === loginScope) await lease.session.logout()
        return
      }
      writers.set(writer, holder)
      try {
        owner()
        const store = await openVault(root, api, protection, owner)
        try {
          await store.purge(loginScope)
        } finally {
          await store.discardUnused()
          store.destroy()
        }
      } catch {
        throw unavailable()
      } finally {
        writers.delete(writer)
      }
    }

    check(!writers.has(writer))
    writers.set(writer, holder)
    let vault: Awaited<ReturnType<typeof openVault>> | undefined
    try {
      active()
      vault = await openVault(root, api, protection, owner)
      const scope = Object.freeze({
        userId, deviceScope: vault.mac(['device']), loginScope: vault.mac(['login', userId, sessionId]),
      })
      const saved = vault.saved()
      if (saved) await vault.collect(saved)
      if (saved?.loginScope === scope.loginScope) {
        check(!saved.ended)
        validate(saved.entries, userId)
      } else {
        await vault.save({ loginScope: scope.loginScope, ended: false, entries: [] }, active)
      }
      active()
      check(vault.healthy())
      holder.session = session(vault, scope, signal, active, owner, () => {
        delete holder.session
        writers.delete(writer)
      }, () => clearReleased(scope.loginScope))
      return holder.session
    } catch (error) {
      try {
        if (vault && signal.aborted) await vault.purge(vault.mac(['login', userId, sessionId]))
        await vault?.discardUnused()
      } finally {
        vault?.destroy()
        writers.delete(writer)
      }
      throw error
    }
  } catch {
    throw unavailable()
  }
}

function session(vault: Awaited<ReturnType<typeof openVault>>, scope: TaskScope, signal: AbortSignal,
  active: () => void, owner: () => void, release: () => void, clearReleased: () => Promise<void>): DesktopTaskSession {
  const lifetime = new AbortController()
  const identity = Object.freeze({ ...scope, signal: lifetime.signal })
  let ending: Promise<void> | undefined
  let tail = Promise.resolve()
  let broken = false
  let released = false
  let clearing: Promise<void> | undefined

  function current() {
    try {
      active()
      return !broken && !lifetime.signal.aborted && vault.healthy() ? scope : null
    } catch {
      return null
    }
  }

  function guard(abort?: AbortSignal, revoke = false) {
    const cleanup = revoke && !released
    if (cleanup) owner()
    const allowed = cleanup || current()
    if (abort?.aborted) throw new DOMException('Cancelled', 'AbortError')
    check(allowed)
  }

  function queue<T>(action: (ledger: Ledger) => Promise<T>, abort?: AbortSignal, revoke = false) {
    const result = tail.then(async () => {
      guard(abort, revoke)
      const ledger = vault.saved()
      check(ledger && !ledger.ended && ledger.loginScope === scope.loginScope)
      return action(ledger)
    }).catch(error => {
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      throw unavailable()
    })
    tail = result.then(() => {}, () => {})
    return result
  }

  function erase() {
    if (clearing) return clearing
    clearing = tail.then(async () => {
      owner()
      await vault.purge(scope.loginScope)
    }).catch(() => { throw unavailable() })
    tail = clearing.catch(() => {})
    return clearing
  }

  function finish(purge: boolean, host?: Pick<TaskHost, 'settled'> | null) {
    if (purge && released) {
      clearing ??= clearReleased()
      return clearing
    }
    if (purge) void erase()
    if (ending) return ending
    ending = Promise.resolve().then(async () => {
      try {
        let failed = false
        if (host) {
          try {
            await host.settled()
          } catch {
            failed = true
          }
        }
        await tail
        if (clearing) await clearing
        check(!failed && vault.healthy())
      } catch {
        throw unavailable()
      } finally {
        released = true
        signal.removeEventListener('abort', endLogin)
        vault.destroy()
        release()
      }
    })
    // Only the trusted main process can choose release. Logout remains
    // independent of this signal and can still win while the host drains.
    lifetime.abort(purge ? undefined : 'best:plugin-tasks:release')
    return ending
  }

  function endLogin() {
    void finish(true).catch(() => { /* logout() returns the same failure */ })
  }
  signal.addEventListener('abort', endLogin, { once: true })

  const store: TaskStore = {
    scope,
    async tag(value) {
      if (!current() || typeof value !== 'string' || value.length > PLUGIN_SDK_LIMITS.frameLength) throw unavailable()
      return vault.mac(['task', scope.loginScope, value])
    },
    load: () => queue(async ledger => structuredClone(ledger.entries.map(entry => entry.value))),
    async commit(input, abort) {
      if (abort.aborted) throw new DOMException('Cancelled', 'AbortError')
      if (clearing && (input.kind === 'revoke' || input.kind === 'purge')) return clearing
      if (released) throw unavailable()
      if (input.kind === 'purge') {
        // A host awaiting its own purge must not wait on host.settled().
        endLogin()
        return erase()
      }
      let change: typeof input
      try {
        change = structuredClone(input)
      } catch {
        throw unavailable()
      }
      const revoke = change.kind === 'revoke'
      return queue(async ledger => {
        const { entries, result } = applyChange(ledger.entries, change, scope.userId)
        try {
          await vault.save({ ...ledger, entries }, () => guard(abort, revoke), result)
        } catch (error) {
          if (!abort.aborted) broken = true
          throw error
        }
      }, abort, revoke)
    },
    read: (taskId, offset, limit) => queue(async ledger => {
      check(Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(limit) &&
        limit > 0 && limit <= PLUGIN_SDK_LIMITS.pageSize)
      const entry = ledger.entries.find(({ value }) => 'snapshot' in value && value.snapshot.taskId === taskId)
      check(entry?.result && 'snapshot' in entry.value)
      const { snapshot } = entry.value
      check(snapshot.state === 'succeeded' && snapshot.result === 'available' && snapshot.progress)
      const items = await vault.result(entry.result)
      check(Array.isArray(items) && items.length === snapshot.progress.total)
      const page = pluginTaskResultPageSchema.parse({ items: items.slice(offset, offset + limit) })
      check(!page.items.length || page.items[0].index === offset + 1)
      guard()
      return page.items
    }),
  }
  return Object.freeze({
    identity, current, store: Object.freeze(store),
    close: (host: Pick<TaskHost, 'settled'> | null) => finish(false, host), logout: () => finish(true),
  })
}
