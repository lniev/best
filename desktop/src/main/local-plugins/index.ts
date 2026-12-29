import { createHash } from 'node:crypto'
import { app, powerMonitor } from 'electron'
import type { LocalIssue } from '../../shared/local-plugins'
import { localOrigin, type DesktopConfig } from '../config'
import type { Login } from '../local-host/exchange'
import type { Send } from '../local-host/messages'
import type { DesktopTasks } from '../plugin-tasks'
import { attachLocalWindow } from './channel'
import type { LocalBinding, LocalProvider, NativeWorkspace } from './native'
import { createDesktopProvider } from './assembly'
import { openWorkspace, type Workspace } from './workspace'

type LoginState = {
  binding: LocalBinding
  life: AbortController
  deadline: number
  timer?: NodeJS.Timeout
  opening: Promise<Workspace | LocalIssue>
  native?: NativeWorkspace
}
const tag = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

// E8 alone observes and validates the fixed-backend login. Do not fetch a
// catalog, start the cloud task host, retain credentials or renew a session.
export function createLocalDesktop(config: DesktopConfig, provider: LocalProvider | null = createDesktopProvider()) {
  const api = config.api
  let active: LoginState | undefined
  let attached: Electron.BrowserWindow | undefined
  let detach: (() => Promise<void> | undefined) | undefined
  let ending = Promise.resolve()
  let blocked = false
  let stopped = false
  let epoch = 0
  let locked = false
  let suspended = false

  function logout() {
    const old = active
    active = undefined
    const closing = detach?.()
    if (!old) return
    clearTimeout(old.timer)
    old.life.abort()
    const previous = ending
    ending = (async () => {
      const session = await old.opening
      if (typeof session !== 'string') await session.close()
      await closing
      await previous
      if (old.native && (await old.native.close()).state !== 'closed') throw new Error()
    })().catch(() => {
      blocked = true
    })
  }
  function fence() {
    blocked = true
    logout()
  }
  function current(state: LoginState) {
    return (
      state === active &&
      !stopped &&
      !blocked &&
      !state.life.signal.aborted &&
      Date.now() < state.deadline &&
      app.hasSingleInstanceLock()
    )
  }
  async function open(state: LoginState, previous: Promise<void>): Promise<Workspace | LocalIssue> {
    await previous
    if (blocked) return 'blocked'
    if (!provider) return 'native'
    if (process.platform !== 'darwin' || process.arch !== 'arm64') return 'platform'
    if (active !== state || state.life.signal.aborted || stopped) return 'stale'
    try {
      if (!app.hasSingleInstanceLock() && !app.requestSingleInstanceLock()) return 'storage'
      if (!current(state)) return 'stale'
      const native = await provider.open(state.binding)
      if (!native) return 'native'
      state.native = native
      if (!current(state)) return 'stale'
      return await openWorkspace(native, state.binding, () => current(state), fence)
    } catch {
      return 'storage'
    }
  }
  function login({ userId, sessionId, expiresAt }: Login) {
    if (!api || stopped || blocked || config.development || config.origin !== localOrigin) return
    const realm = tag('local-realm', api)
    const loginScope = tag('local-login', realm, userId, sessionId)
    if (active && (active.binding.loginScope !== loginScope || active.deadline <= Date.now())) logout()
    if (expiresAt <= Date.now()) {
      logout()
      return
    }
    if (!active) {
      void detach?.()
      const life = new AbortController()
      const binding = Object.freeze({ userId, realm, loginScope, signal: life.signal })
      const state: LoginState = { life, binding, deadline: expiresAt, opening: Promise.resolve('offline') }
      active = state
      state.opening = open(state, ending)
    }
    const state = active
    state.deadline = expiresAt
    clearTimeout(state.timer)
    state.timer = setTimeout(() => {
      if (state === active) logout()
    }, expiresAt - Date.now())
    return state
  }

  // An old in-flight refresh cannot grant a new session after a lock.
  function invalidate() {
    epoch++
    logout()
  }
  const lock = () => {
    locked = true
    invalidate()
  }
  const unlock = () => {
    locked = false
  }
  const suspend = () => {
    suspended = true
    invalidate()
  }
  const resume = () => {
    suspended = false
  }
  powerMonitor.on('suspend', suspend)
  powerMonitor.on('resume', resume)
  powerMonitor.on('lock-screen', lock)
  powerMonitor.on('unlock-screen', unlock)
  return {
    attach(owner: Electron.BrowserWindow, tasks?: DesktopTasks) {
      attached = owner
      let authorized: LoginState | undefined
      let generation = 0
      let authenticated = 0
      let exchangeEpoch = epoch
      const close = attachLocalWindow(
        owner,
        async () => {
          if (blocked) return 'blocked'
          if (!authorized || authorized !== active || attached !== owner || stopped) return 'offline'
          const state = authorized
          const session = await state.opening
          if (active !== state || attached !== owner) return 'stale'
          if (typeof session === 'string') return session
          if (!current(state)) {
            logout()
            return 'offline'
          }
          return session
        },
        invalidate,
      )
      detach = close
      owner.once('closed', () => {
        if (attached === owner) {
          attached = undefined
          detach = undefined
        }
      })
      const bridge: DesktopTasks | undefined = tasks && {
        ...tasks,
        login(identity) {
          tasks.login(identity)
          if (attached !== owner || owner.isDestroyed() || exchangeEpoch !== epoch || locked || suspended) return
          authenticated++
          authorized = login(identity)
        },
        logout() {
          if (attached === owner) logout()
          tasks.logout()
        },
      }
      function observe(send: Send): Send {
        return async (url, init) => {
          const auth = !!api && url.startsWith(api + '/api/auth/')
          if (auth) exchangeEpoch = locked || suspended ? -1 : epoch
          const seq = auth ? ++generation : generation
          const before = authenticated
          try {
            const response = await send(url, init)
            if (
              !auth &&
              response.status === 401 &&
              attached === owner &&
              authorized === active &&
              authenticated === before
            )
              logout()
            return response
          } finally {
            // A failed refresh need not call E8.logout. Never leave local
            // access alive after an inconclusive credential exchange.
            if (auth && seq === generation && attached === owner && authenticated === before) logout()
          }
        }
      }
      return { bridge, observe }
    },
    async stop() {
      stopped = true
      powerMonitor.off('suspend', suspend)
      powerMonitor.off('resume', resume)
      powerMonitor.off('lock-screen', lock)
      powerMonitor.off('unlock-screen', unlock)
      logout()
      await ending
      if (blocked) throw new Error('Local cleanup unconfirmed')
    },
  }
}
