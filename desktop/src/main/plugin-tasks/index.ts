import {
  hasPluginPackageView,
  PLUGIN_SQUARES_TARGET,
  pluginCatalogSnapshotSchema,
  pluginParamsSchema,
  pluginResourcesSchema,
  pluginTaskLeaseSchema,
  renewPluginTaskLeaseSchema,
  successResponseSchema,
  conversationSchema,
  readMessageListSchema,
  type PluginCatalogSnapshot,
  type PluginHostCall,
  type PluginHostResult,
} from '@best/contracts'
import { verifyChatAnchor } from '@best/workspace/chat-anchor'
import { createPluginTaskHost, type PluginTaskApproval, type PluginTaskHost } from '@best/workspace/plugin-task-host'
import { TaskError, type PackageTarget, type Squares } from '@best/workspace/plugin-tasks'
import { app, powerMonitor, safeStorage } from 'electron'
import type { TaskSnapshot } from '../../shared/plugin-tasks'
import { check } from '../device/channel'
import type { DesktopConfig } from '../config'
import type { Login } from '../local-host/exchange'
import type { Send } from '../local-host/messages'
import { openDesktopTaskStore, type DesktopTaskSession } from '../plugin-task-store'
import { leaseMs } from '../plugins/authority'
import { plugins } from '../plugins/routes'
import type { PluginWorkspaceRequest } from '../plugins/workspace'

export type TaskWindow = {
  changed(): void
  currentChat(id: string): boolean
  confirm(action: PluginTaskApproval, name: string, signal: AbortSignal): Promise<boolean>
  hostView?(instanceId: string): Pick<PluginWorkspaceRequest, 'check' | 'confirm' | 'browser'> | undefined
}

type Options = {
  squares?: Squares
  hostCall?(request: PluginWorkspaceRequest): Promise<PluginHostResult>
}

export function createDesktopTasks(config: DesktopConfig, send: Send, options: Options = {}) {
  const api = config.api
  if (!api) return
  let active: TaskLogin | undefined
  let window: TaskWindow | undefined
  let draining = Promise.resolve()
  let quitting = false

  // The writer may outlive every window on macOS.
  const suspend = () => active?.suspend()
  powerMonitor.on('suspend', suspend)
  powerMonitor.on('lock-screen', suspend)

  function logout() {
    const old = active
    active = undefined
    if (old) {
      const cleanup = old.logout()
      draining = Promise.all([draining, cleanup]).then(() => {})
      void draining.catch(() => console.error('本机任务存储不可用'))
    }
  }
  return {
    login(login: Login) {
      if (quitting) return
      if (active?.same(login)) return active.renew(login)
      logout()
      active = new TaskLogin(api, send, options, login, draining, () => window)
    },
    logout,
    current: () => (quitting ? undefined : active),
    attach(next: TaskWindow) {
      window = next
      return () => {
        if (window === next) window = undefined
      }
    },
    async stop() {
      quitting = true
      powerMonitor.off('suspend', suspend)
      powerMonitor.off('lock-screen', suspend)
      const old = active
      await old?.close()
      await draining
    },
  }
}

export type DesktopTasks = NonNullable<ReturnType<typeof createDesktopTasks>>

// Per successful main-process login, never per page or per access token.
export class TaskLogin {
  private readonly lifetime = new AbortController()
  private expiry?: NodeJS.Timeout
  private readonly activeLeases = new Set<AbortSignal>()
  private poll?: NodeJS.Timeout
  private reading?: AbortController
  private suspended = false
  private fence = 0
  private writer?: DesktopTaskSession
  private host?: PluginTaskHost
  private opening?: Promise<PluginTaskHost>
  private releasing = false
  private directory?: PluginCatalogSnapshot
  private floor = 0
  private readonly revoked = new Map<string, number>()
  private started = 0
  private readonly upgrades = new Map<
    string,
    { ready: boolean; writing: boolean; cancelled: boolean; release(): void }
  >()

  constructor(
  readonly api: string,
    private readonly send: Send,
    private readonly options: Options,
    private login: Login,
    private readonly draining: Promise<void>,
    private readonly window: () => TaskWindow | undefined,
  ) {
    this.renew(login)
  }

  same(next: Login) {
    return next.userId === this.login.userId && next.sessionId === this.login.sessionId
  }

  renew(login: Login) {
    this.login = login
    clearTimeout(this.expiry)
    this.expiry = setTimeout(() => this.suspend(), login.expiresAt - Date.now())
  }

  private live() {
    return !this.releasing && !this.lifetime.signal.aborted && Date.now() < this.login.expiresAt
  }

  get userId() {
    return this.login.userId
  }

  get catalogEpoch() {
    return this.fence
  }

  private catalog() {
    const age = Date.now() - this.started
    return this.live() &&
      !this.suspended &&
      this.directory &&
      this.directory.catalogVersion >= this.floor &&
      age >= 0 &&
      age < leaseMs
      ? this.directory
      : null
  }

  private item(t: PackageTarget) {
    if ((this.revoked.get(t.installationId) ?? 0) >= t.version) return
    const item = this.catalog()?.list.find((i) => i.installationId === t.installationId)
    if (
      item &&
      !('binding' in item) &&
      item.enabled &&
      !item.removing &&
      this.userId === t.userId &&
      item.version === t.version &&
      item.packageDigest === t.packageDigest &&
      item.revisionId === t.revisionId
    )
      return item
  }

  current(t: PackageTarget) {
    const item = this.item(t)
    return !!this.writer?.current() && !!item && hasPluginPackageView(item, t.viewId)
  }

  private async read(path: string, parent: AbortSignal, body?: object) {
    const login = this.login
    const signal = AbortSignal.any([this.lifetime.signal, parent, AbortSignal.timeout(10_000)])
    check(this.live() && !signal.aborted)
    const headers = new Headers({ Origin: this.api, Authorization: 'Bearer ' + login.accessToken })
    if (body) headers.set('Content-Type', 'application/json')
    const response = await this.send(this.api + path, {
      method: body ? 'POST' : 'GET',
      headers,
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal,
      body: body ? JSON.stringify(body) : undefined,
    })
    check(this.live() && !signal.aborted && login === this.login)
    if (response.status === 401) this.suspend()
    check(
      response.status === 200 &&
        !response.redirected &&
        (!response.url || response.url === this.api + path) &&
        /^application\/json(;|$)/i.test(response.headers.get('content-type') ?? ''),
    )
    const value: unknown = await response.json()
    check(this.live() && !signal.aborted && login === this.login)
    return value
  }

  async resources(t: PackageTarget, signal: AbortSignal) {
    check(this.current(t))
    const value = await this.read(plugins + '/' + t.installationId + '/resources', signal, {
      expectedVersion: t.version,
      revisionId: t.revisionId,
      viewId: t.viewId,
    })
    const { data } = successResponseSchema(pluginResourcesSchema).parse(value)
    check(
      !signal.aborted &&
        this.current(t) &&
        data.userId === t.userId &&
        data.installationId === t.installationId &&
        data.version === t.version &&
        data.viewId === t.viewId &&
        data.revisionId === t.revisionId &&
        data.packageDigest === t.packageDigest,
    )
    return data
  }

  // A verified catalog is observed before its response reaches the renderer.
  // Renew independently while jobs survive an absent renderer.
  async observe(data: PluginCatalogSnapshot, started: number) {
    if (!this.live() || data.catalogVersion < this.floor) return
    if (started < this.started) return this.floorAt(data.catalogVersion)
    check(data.userId === this.userId && Date.now() >= started && Date.now() - started < leaseMs)
    if (this.directory?.catalogVersion === data.catalogVersion)
      check(JSON.stringify(this.directory) === JSON.stringify(data))
    this.suspended = false
    this.directory = data
    this.started = started
    this.floor = data.catalogVersion
    await this.host?.refresh()
  }

  floorAt(version: number) {
    this.floor = Math.max(this.floor, version)
    if (!this.catalog()) this.suspend()
  }

  suspend() {
    this.fence++
    this.suspended = true
    for (const [id, entry] of this.upgrades) {
      if (entry.writing) continue
      entry.release()
      this.upgrades.delete(id)
    }
    this.host?.suspend()
    this.window()?.changed()
  }

  revoke(id: string) {
    const item = this.directory?.list.find((i) => i.installationId === id)
    if (item) this.revoked.set(id, item.version)
    this.upgrades.get(id)?.release()
    this.upgrades.delete(id)
    this.host?.revoke(id)
    this.window()?.changed()
  }

  // The task host holds one signal per installation until the last task exits.
  // Visible rows and open windows are not evidence that work is still active.
  private watchDirectory(signal: AbortSignal) {
    if (this.activeLeases.has(signal)) return
    this.activeLeases.add(signal)
    signal.addEventListener(
      'abort',
      () => {
        this.activeLeases.delete(signal)
        if (!this.activeLeases.size) {
          clearTimeout(this.poll)
          this.reading?.abort()
        }
      },
      { once: true },
    )
    if (this.activeLeases.size === 1) this.scheduleDirectoryCheck()
  }

  private scheduleDirectoryCheck() {
    if (!this.activeLeases.size || !this.catalog() || !this.writer?.current()) return
    this.poll = setTimeout(() => void this.refreshDirectory(), Math.max(0, this.started + 5000 - Date.now()))
  }

  private async refreshDirectory() {
    if (!this.activeLeases.size || !this.catalog() || !this.writer?.current()) return
    const started = Date.now()
    if (started - this.started < 5000) return this.scheduleDirectoryCheck()
    const fence = this.fence
    const controller = (this.reading = new AbortController())
    const { signal } = controller
    try {
      const response = await this.read(plugins + '/catalog', signal)
      if (signal.aborted || fence !== this.fence) return
      const { data } = successResponseSchema(pluginCatalogSnapshotSchema).strict().parse(response)
      check(this.catalog() && this.writer?.current() && data.catalogVersion >= this.floor)
      await this.observe(data, started)
    } catch {
      if (!signal.aborted && fence === this.fence && started >= this.started) this.suspend()
    } finally {
      if (this.reading === controller) this.reading = undefined
      if (!signal.aborted && fence === this.fence) this.scheduleDirectoryCheck()
    }
  }

  private canCall(t: PackageTarget) {
    const item = this.item(t)
    return (
      !!this.options.squares &&
      this.current(t) &&
      !!item?.sdk?.views.includes(t.viewId) &&
      item.requestedPermissions.some(
        (p) => p.view === t.viewId && p.action === 'services.call' && p.target === PLUGIN_SQUARES_TARGET,
      )
    )
  }

  private canHostCall(t: PackageTarget, input: PluginHostCall, instanceId: string) {
    const item = this.item(t)
    return (
      !!this.options.hostCall &&
      this.current(t) &&
      !!item?.sdk &&
      item.sdk.views.includes(t.viewId) &&
      !this.upgrades.has(t.installationId) &&
      item.requestedPermissions.some(
        (p) => p.view === t.viewId && p.action === 'host.call' && p.target === input.action,
      ) &&
      !!this.window()?.hostView?.(instanceId)
    )
  }

  private hostCall(t: PackageTarget, input: PluginHostCall, instanceId: string, signal: AbortSignal) {
    const run = this.options.hostCall
    const view = this.window()?.hostView?.(instanceId)
    const item = this.item(t)
    if (!run || !view || !item?.sdk) return Promise.reject(new TaskError('DENIED'))
    const login = this.login
    const window = this.window()
    const check = () => {
      view.check()
      if (signal.aborted) throw new Error()
      if (this.window() !== window || this.login !== login) throw new Error()
      if (!this.canHostCall(t, input, instanceId)) throw new Error()
      view.check()
    }
    try {
      check()
    } catch {
      return Promise.reject(new TaskError('DENIED'))
    }
    return run({
      target: t,
      instanceId,
      sessionId: login.sessionId,
      name: item.name,
      input,
      signal,
      check,
      confirm: (title, detail, confirmSignal) => view.confirm(title, detail, confirmSignal),
      browser: (url) => view.browser(url),
    }).then(
      (result) => {
        try {
          check()
        } catch {
          throw new TaskError('ACCESS_REVOKED')
        }
        return result
      },
      (error) => {
        try {
          check()
        } catch {
          throw new TaskError('ACCESS_REVOKED')
        }
        throw error
      },
    )
  }

  private async renewTask(t: PackageTarget, signal: AbortSignal) {
    const fence = this.fence
    const { installationId } = pluginParamsSchema.parse({ installationId: t.installationId })
    const body = renewPluginTaskLeaseSchema.parse({ expectedVersion: t.version, revisionId: t.revisionId })
    check(!signal.aborted && this.canCall(t))
    const value = await this.read(plugins + '/' + installationId + '/task-lease', signal, body)
    const { data } = successResponseSchema(pluginTaskLeaseSchema).strict().parse(value)
    check(
      !signal.aborted &&
        fence === this.fence &&
        this.canCall(t) &&
        data.userId === t.userId &&
        data.installationId === installationId &&
        data.version === t.version &&
        data.revisionId === t.revisionId,
    )
    this.watchDirectory(signal)
    return data
  }

  private async start() {
    await this.draining
    check(this.catalog())
    // A second process may keep its regular window. It cannot write the task partition.
    check(app.hasSingleInstanceLock() || app.requestSingleInstanceLock())
    const writer = (this.writer = await openDesktopTaskStore({
      app,
      api: this.api,
      protection: safeStorage,
      signal: this.lifetime.signal,
      currentLogin: () => {
        const { userId, sessionId, expiresAt } = this.login
        return this.live() ? { userId, sessionId, expiresAt } : null
      },
    }))
    const host = (this.host = await createPluginTaskHost(
      {
        identity: writer.identity,
        current: writer.current,
        squares: this.options.squares,
        catalog: () => this.catalog(),
        verifiedAt: () => this.started,
        authorize: (t, cap) => {
          const item = this.item(t)
          if (cap.action === 'host.call')
            return (
              !!this.options.hostCall &&
              !!this.window() &&
              this.current(t) &&
              !!item?.sdk &&
              item.sdk.views.includes(t.viewId) &&
              item.requestedPermissions.some(
                (p) => p.view === t.viewId && p.action === 'host.call' && p.target === cap.target,
              )
            )
          return (
            !!item?.sdk &&
            item.requestedPermissions.some(
              (p) => p.view === t.viewId && p.action === cap.action && p.target === cap.target,
            ) &&
            (cap.action === 'views.open'
              ? hasPluginPackageView(item, cap.target)
              : !!this.options.squares && cap.target === PLUGIN_SQUARES_TARGET)
          )
        },
        hostCall: this.options.hostCall
          ? (t, input, signal, instanceId) => this.hostCall(t, input, instanceId, signal)
          : undefined,
        hold: async (t, signal) => {
          check(!signal.aborted && this.canCall(t))
          return this.login.expiresAt
        },
        renew: (t, signal) => this.renewTask(t, signal),
        approve: async (action, signal) => {
          const ui = this.window()
          const id =
            'target' in action
              ? action.target.installationId
              : this.host?.list().find((r) => r.taskId === action.taskId)?.installationId
          const item = this.catalog()?.list.find((i) => i.installationId === id)
          if (id && this.upgrades.has(id) && ['launch', 'open', 'call'].includes(action.kind)) return false
          if (
            !ui ||
            !item ||
            'binding' in item ||
            !item.enabled ||
            item.removing ||
            !item.sdk ||
            (this.revoked.get(item.installationId) ?? 0) >= item.version
          )
            return false
          return (
            (await ui.confirm(action, item.name, signal)) &&
            this.window() === ui &&
            !signal.aborted &&
            !!this.catalog()?.list.some((i) => i.installationId === id && i.version === item.version && i.enabled)
          )
        },
        verifyAnchor: (anchor, signal) => {
          const ui = this.window()
          const path = '/api/agent/conversations/'
          return verifyChatAnchor(anchor, signal, {
            current: (id) =>
              !!ui && ui === this.window() && ui.currentChat(id) && !!writer.current() && !!this.catalog(),
            getConversation: async (id, s) =>
              successResponseSchema(conversationSchema).parse(await this.read(path + id, s)).data,
            listMessages: async (id, { limit, cursor }, s) => {
              const q = new URLSearchParams({ limit: String(limit) })
              if (cursor) q.set('cursor', cursor)
              return successResponseSchema(readMessageListSchema).parse(
                await this.read(path + id + '/messages?' + q, s),
              ).data
            },
          })
        },
      },
      writer.store,
    ))
    host.watch(() => this.window()?.changed())
    await host.refresh()
    return host
  }

  async ready() {
    const data = this.catalog()
    check(data)
    if (!this.options.squares && !this.opening && !data.list.some((i) => 'revisionId' in i && i.sdk)) return
    const host = await (this.opening ??= this.start())
    check(this.catalog() && this.writer?.current())
    return host
  }

  snapshot(): TaskSnapshot {
    check(this.catalog())
    if (!this.host) return { rows: [], targets: [] }
    check(this.writer?.current())
    return { rows: this.host.list(), targets: this.options.squares ? [PLUGIN_SQUARES_TARGET] : [] }
  }

  async upgrade(id: string, signal: AbortSignal) {
    check(this.host && !signal.aborted && !this.upgrades.has(id))
    const wait = new AbortController()
    const cancel = () => wait.abort()
    signal.addEventListener('abort', cancel, { once: true })
    const release = await this.host
      .beginUpgrade(id, wait.signal)
      .finally(() => signal.removeEventListener('abort', cancel))
    const entry = { ready: true, writing: false, cancelled: false, release }
    const finish = () => {
      entry.cancelled = true
      if (!entry.writing && this.upgrades.get(id) === entry) {
        this.upgrades.delete(id)
        release()
      }
    }
    this.upgrades.set(id, entry)
    signal.addEventListener('abort', finish, { once: true })
    if (signal.aborted) {
      finish()
      throw new Error('操作不可用')
    }
  }

  async write(id: string, action: 'upgrade' | 'disable' | 'other', send: () => Promise<Response>) {
    const item = this.directory?.list.find((i) => i.installationId === id)
    if (!item || 'binding' in item || !item.sdk || !item.enabled) return send()
    if (action !== 'upgrade') {
      if (action === 'disable') this.revoke(id)
      return send()
    }
    const entry = this.upgrades.get(id)
    if (!entry?.ready || !this.catalog()) return new Response(null, { status: 409 })
    entry.ready = false
    entry.writing = true
    try {
      return await send()
    } finally {
      entry.writing = false
      // The UI may still be reconciling an unknown receipt. Keep the
      // exclusive gate until it releases the original drain request.
      if (entry.cancelled && this.upgrades.get(id) === entry) {
        this.suspend()
      }
    }
  }

  private stop() {
    this.releasing = true
    clearTimeout(this.expiry)
    this.window()?.changed()
  }

  async close() {
    this.stop()
    await this.opening?.catch(() => {})
    await this.writer?.close(this.host ?? null)
  }

  async logout() {
    this.stop()
    this.lifetime.abort()
    await this.opening?.catch(() => {})
    await Promise.all([this.writer?.logout(), this.host?.settled()])
  }
}
