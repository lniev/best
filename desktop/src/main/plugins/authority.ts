import {
  legacyPluginCatalogSnapshot, type PluginCatalogSnapshotV2,
  pluginCatalogSnapshotSchema, pluginCatalogSnapshotV2Schema, pluginListSchema, pluginReceiptSchema,
  pluginResourcesSchema, pluginTargetSchema,
  readPluginResourcesSchema, resolvePluginSchema, successResponseSchema,
  type PluginCatalogSnapshot, type PluginResources, type PluginTarget,
} from '@best/contracts'
import type { PackageTarget } from '@best/workspace/plugin-runtime'
import { readLogin, type Login } from '../local-host/exchange'
import type { Send } from '../local-host/messages'
import type { DesktopTasks } from '../plugin-tasks'
import { createAppAccess, type DesktopAppAccess } from './app-access'
import { pluginRoute, plugins } from './routes'

export const leaseMs = 15_000
const packageTargetSchema = pluginResourcesSchema.omit({ files: true })
type Target = PluginTarget | PackageTarget
type Matches = (target: Target) => boolean
export type Grant = { started: number, sequence: number } & (
  { kind: 'url', target: PluginTarget } |
  { kind: 'package', target: PackageTarget, resources: PluginResources }
)

export function sameTarget(a: PluginTarget, b: PluginTarget) {
  return a.userId === b.userId && a.installationId === b.installationId &&
    a.version === b.version && a.binding.url === b.binding.url &&
    a.binding.origin === b.binding.origin && a.binding.path === b.binding.path
}

function samePackage(a: PackageTarget, b: PackageTarget) {
  return a.userId === b.userId && a.installationId === b.installationId && a.version === b.version &&
    a.revisionId === b.revisionId && a.packageDigest === b.packageDigest && a.viewId === b.viewId
}

function includes(data: PluginCatalogSnapshot, target: Target) {
  if (data.userId !== target.userId) return false
  const item = data.list.find(entry => entry.installationId === target.installationId)
  if (!item?.enabled || item.version !== target.version) return false
  if ('binding' in item) return 'binding' in target && sameTarget(target, { ...item, userId: data.userId })
  return !('binding' in target) && !item.removing && item.revisionId === target.revisionId &&
    item.packageDigest === target.packageDigest && item.openViews.includes(target.viewId) &&
    !item.sdk?.views.includes(target.viewId)
}

function fresh(started: number) {
  const age = Date.now() - started
  return age >= 0 && age < leaseMs
}

async function envelope(response: Response) {
  if (response.status !== 200 || response.redirected ||
    !/^application\/json(;|$)/i.test(response.headers.get('content-type') ?? '')) throw new Error()
  return response.clone().json()
}

// Only observe the original response, before it reaches the page. Identity comes
// from the fixed backend's login/refresh, never from a renderer-provided JWT.
export class PluginAuthority {
  private login?: Login
  private expiry?: NodeJS.Timeout
  private generation = 0
  private latest?: Grant
  private release?: () => void
  private sequence = 0
  private pending?: {
    sequence: number
    installationId: string
    target?: PackageTarget
    matches?: Matches
    controller: AbortController
  }
  private mixed?: { data: PluginCatalogSnapshot, started: number, sequence: number }
  private catalog = 0
  private management?: PluginCatalogSnapshotV2
  private lastManagement?: PluginCatalogSnapshotV2
  private credential?: AbortController
  private app?: {
    id: string
    stop: AbortController
    renew(started: number): void
    invalidate(): void
    observe(response: Response): Promise<void>
  }
  private readonly writing = new Map<number, string>()

  constructor(
    private readonly api: string,
    private readonly revoke: () => void,
    private readonly checkView: (matches: Matches, started?: number, urlOnly?: boolean) => void,
    private readonly tasks?: DesktopTasks,
  ) {}

  reset() {
    this.generation++
    clearTimeout(this.expiry)
    this.login = this.mixed = this.management = this.lastManagement = undefined
    this.credential?.abort()
    this.credential = undefined
    this.writing.clear()
    this.catalog = 0
    this.discard()
    this.revoke()
  }

  discard() {
    this.release?.()
    this.release = undefined
    const pending = this.pending
    this.latest = this.pending = undefined
    pending?.controller.abort()
  }

  get signedIn() {
    return !!this.login && Date.now() < this.login.expiresAt
  }

  get position() { return this.sequence }

  private issue(grant: Grant, signal?: AbortSignal | null) {
    this.pending = undefined
    this.latest = grant
    const { sequence, started } = grant
    const cancel = () => {
      if (this.latest?.sequence === sequence) this.discard()
    }
    const timer = setTimeout(cancel, started + leaseMs - Date.now())
    signal?.addEventListener('abort', cancel, { once: true })
    this.release = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
    }
  }

  take(installationId: string, version: number, userId: number) {
    const grant = this.latest
    this.discard()
    if (grant?.kind === 'url' && this.signedIn && grant.target.userId === userId &&
      grant.target.installationId === installationId && grant.target.version === version &&
      fresh(grant.started)) return grant
  }

  takePackage(input: unknown) {
    const grant = this.latest
    this.discard()
    const parsed = packageTargetSchema.safeParse(input)
    if (grant?.kind === 'package' && parsed.success && samePackage(grant.target, parsed.data) &&
      this.signedIn && fresh(grant.started) && this.mixed && this.authorized(grant.target))
      return { ...grant, started: Math.min(grant.started, this.mixed.started) }
  }

  private authorized(target: PackageTarget) {
    return !!this.mixed && this.mixed.data.catalogVersion >= this.catalog &&
      fresh(this.mixed.started) && includes(this.mixed.data, target)
  }

  private forgetManagement() {
    this.management = undefined
    this.app?.stop.abort()
  }

  appAccess(input: unknown, backend: Pick<Electron.Session, 'fetch'>, owner: AbortSignal): DesktopAppAccess | null {
    const target = packageTargetSchema.safeParse(input).data
    const { login, management, credential, mixed } = this
    if (!login || !credential || credential.signal.aborted || !this.signedIn || !target ||
      owner.aborted || this.app || !mixed || !management || !this.authorized(target) ||
      target.userId !== login.userId || management.catalogVersion !== mixed.data.catalogVersion) return null
    const id = target.installationId
    const item = management.list.find(entry => entry.installationId === id)
    const readable = () => !Array.from(this.writing.values()).includes(id)
    if (!item || !('source' in item) || !item.readDeclaration || item.sidebarView !== target.viewId ||
      !readable()) return null

    const stop = new AbortController()
    const signal = AbortSignal.any([stop.signal, credential.signal, owner])
    const current = () => !signal.aborted && this.management === management && this.login === login &&
      this.signedIn && this.authorized(target)
    let timer: NodeJS.Timeout
    const renew = (started: number) => {
      clearTimeout(timer)
      timer = setTimeout(() => stop.abort(), started + leaseMs - Date.now())
    }
    const { access, invalidate, observe } = createAppAccess(this.api, backend, login, credential,
      Object.freeze(target), item.readDeclaration, signal, current, readable)
    this.discard()
    this.app = { id, stop, renew, invalidate, observe }
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      if (this.app?.stop === stop) this.app = undefined
    }, { once: true })
    renew(mixed.started)
    return access
  }

  private packageTarget(installationId: string, init: RequestInit) {
    if (!this.mixed) return
    const { expectedVersion, revisionId, viewId } = readPluginResourcesSchema.parse(
      JSON.parse(Buffer.from(init.body as ArrayBuffer).toString()),
    )
    const { data } = this.mixed
    const item = data.list.find(entry => entry.installationId === installationId)
    if (!item || 'binding' in item) return
    const target = {
      installationId, version: expectedVersion, revisionId, viewId,
      packageDigest: item.packageDigest, userId: data.userId,
    }
    if (this.authorized(target)) return target
  }

  private observeCatalog(data: PluginCatalogSnapshot, started: number, sequence: number, urlOnly: boolean) {
    if (data.catalogVersion < this.catalog) return
    if (!urlOnly && this.mixed?.data.catalogVersion === data.catalogVersion) {
      if (this.mixed.sequence > sequence) return
      if (JSON.stringify(this.mixed.data) !== JSON.stringify(data)) throw new Error()
    }
    if (this.management && (this.management.catalogVersion !== data.catalogVersion ||
      !this.mixed || !fresh(this.mixed.started))) this.forgetManagement()
    this.catalog = data.catalogVersion
    if (!urlOnly) {
      this.mixed = { data, started, sequence }
      this.app?.renew(started)
    }
    // The legacy list deliberately omits every package. Its absence is neither
    // a revocation nor proof that a package is still enabled.
    const matches: Matches = target => includes(data, target)
    if (this.pending?.target) {
      if (!urlOnly && !matches(this.pending.target)) this.discard()
    } else if (this.pending && this.pending.sequence < sequence) this.pending.matches = matches
    if (this.latest && (this.latest.kind === 'package' ? !urlOnly : this.latest.sequence < sequence) &&
      !matches(this.latest.target)) this.discard()
    this.checkView(matches, started, urlOnly)
  }

  async forward(send: Send, url: string, init: RequestInit) {
    const path = new URL(url).pathname
    if (url !== this.api + path || init.redirect !== 'error') return Response.error()
    const headers = new Headers(init.headers)
    if (headers.has('x-best-app-step') || headers.has('x-best-app-request')) return Response.error()
    if (path.startsWith('/api/auth/')) {
      if (!['/api/auth/login', '/api/auth/logout', '/api/auth/refresh'].includes(path)) return Response.error()
      // A rotation can preserve the task writer and still end the original app stream.
      this.credential?.abort()
      if (path !== '/api/auth/refresh') {
        this.reset()
        this.tasks?.logout()
      }
      const attempt = ++this.generation
      try {
        const response = await send(url, init)
        if (path === '/api/auth/logout') return response
        try {
          const login = readLogin(await envelope(response))
          if (attempt !== this.generation) return response
          if (init.method !== 'POST' || init.signal?.aborted) throw new Error()
          if (this.login?.userId !== login.userId || this.login.sessionId !== login.sessionId) this.reset()
          this.tasks?.login(login)
          this.login = login
          this.credential = new AbortController()
          clearTimeout(this.expiry)
          this.expiry = setTimeout(() => this.reset(), login.expiresAt - Date.now())
        } catch {
          if (attempt === this.generation) {
            this.reset()
            if (response.status === 401 || response.status === 403) this.tasks?.logout()
            else this.tasks?.current()?.suspend()
          }
        }
        return response
      } catch (error) {
        if (attempt === this.generation) {
          this.reset()
          this.tasks?.current()?.suspend()
        }
        throw error
      }
    }

    const login = this.login
    const route = pluginRoute(init.method ?? '', path)
    if (!path.startsWith(plugins) || !route || !login || !this.signedIn || init.credentials !== 'omit' ||
      headers.get('authorization') !== 'Bearer ' + login.accessToken)
      return new Response(null, { status: 401 })

    const started = Date.now()
    const sequence = ++this.sequence
    if (init.signal?.aborted) return Response.error()
    const opening = route.kind === 'resolve' || route.kind === 'resources'
    const mutation = route.kind === 'binding' || route.kind === 'write' ? route.installationId : undefined
    if (mutation) {
      this.writing.set(sequence, mutation)
      if (this.app?.id === mutation) this.app.invalidate()
    }
    if (opening) {
      this.app?.stop.abort()
      this.discard()
      const target = route.kind === 'resources' ? this.packageTarget(route.installationId, init) : undefined
      if (route.kind === 'resources' && !target) return new Response(null, { status: 403 })
      const controller = new AbortController()
      this.pending = { sequence, installationId: route.installationId, target, controller }
      const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal
      init = { ...init, signal }
    }
    if (route.kind === 'write' && route.installationId) {
      const id = route.installationId
      if (this.app?.id === id) this.forgetManagement()
      if (this.latest?.target.installationId === id || this.pending?.installationId === id) this.discard()
      this.checkView(target => target.installationId !== id)
    }
    let response: Response | undefined
    try {
      const tasks = this.tasks?.current()
      const catalogEpoch = tasks?.catalogEpoch
      const disabling = tasks && (path.endsWith('/remove') || path.endsWith('/enabled') &&
        JSON.parse(Buffer.from(init.body as ArrayBuffer).toString()).enabled === false)
      response = tasks && route.kind === 'write' && route.installationId
        ? await tasks.write(route.installationId, path.endsWith('/upgrade') ? 'upgrade' : disabling ? 'disable' : 'other',
          () => send(url, init))
        : await send(url, init)
      if (this.login !== login || init.signal?.aborted || !this.signedIn) return Response.error()
      if (response.status === 401) {
        // Preserve the error body for the authentication client on this request.
        if (this.pending?.sequence === sequence) this.pending = undefined
        this.reset()
        tasks?.suspend()
        return response
      }
      if (route.kind === 'options' && this.app?.id === route.installationId) {
        await this.app.observe(response)
        if (this.login !== login || init.signal?.aborted || !this.signedIn) return Response.error()
      }
      if (route.kind === 'binding' || route.kind === 'options') return response
      if (route.kind === 'write' || route.kind === 'receipt') {
        // A receipt raises the freshness floor, never grants authority or renews a lease.
        if (response.ok) {
          const receipt = successResponseSchema(pluginReceiptSchema).parse(await envelope(response)).data
          if (this.login !== login || init.signal?.aborted || !this.signedIn ||
            receipt.userId !== login.userId) return Response.error()
          if (receipt.catalogVersion > this.catalog) this.forgetManagement()
          this.catalog = Math.max(this.catalog, receipt.catalogVersion)
          tasks?.floorAt(this.catalog)
        }
        return response
      }
      const value = await envelope(response)
      if (this.login !== login || init.signal?.aborted || !this.signedIn || !fresh(started)) return Response.error()
      // A catalog already in flight at suspension cannot reopen the task host.
      if (route.kind === 'catalog' && tasks?.catalogEpoch !== catalogEpoch) return Response.error()
      if (route.kind === 'catalogV2') {
        // Management can invalidate older authority, never issue or extend a V1 grant.
        const { data } = successResponseSchema(pluginCatalogSnapshotV2Schema).strict().parse(value)
        if (data.userId !== login.userId || data.catalogVersion < this.catalog) throw new Error()
        if (data.catalogVersion === this.mixed?.data.catalogVersion && fresh(this.mixed.started)) {
          if (JSON.stringify(legacyPluginCatalogSnapshot(data)) !== JSON.stringify(this.mixed.data) ||
            this.lastManagement?.catalogVersion === data.catalogVersion &&
            JSON.stringify(this.lastManagement) !== JSON.stringify(data)) throw new Error()
          this.management ??= data
          this.lastManagement = this.management
        } else this.forgetManagement()
        if (data.catalogVersion > this.catalog) {
          this.catalog = data.catalogVersion
          this.discard()
          this.revoke()
          tasks?.floorAt(this.catalog)
        }
        return response
      }
      if (opening) {
        if (this.pending?.sequence !== sequence) return Response.error()
        if (route.kind === 'resources') {
          const target = this.pending.target
          const resources = successResponseSchema(pluginResourcesSchema).parse(value).data
          if (!target || !samePackage(target, resources) || !this.authorized(target)) throw new Error()
          this.issue({ kind: 'package', target, resources, started, sequence }, init.signal)
        } else {
          const target = successResponseSchema(pluginTargetSchema).parse(value).data
          const body = resolvePluginSchema.parse(JSON.parse(Buffer.from(init.body as ArrayBuffer).toString()))
          if (target.userId !== login.userId || target.installationId !== route.installationId ||
            target.version !== body.expectedVersion || this.pending.matches && !this.pending.matches(target))
            throw new Error()
          this.issue({ kind: 'url', target, started, sequence }, init.signal)
        }
      } else {
        const data = route.kind === 'list'
          ? successResponseSchema(pluginListSchema).parse(value).data
          : successResponseSchema(pluginCatalogSnapshotSchema).parse(value).data
        if (data.userId !== login.userId) throw new Error()
        this.observeCatalog(data, started, sequence, route.kind === 'list')
        if (route.kind === 'catalog' && this.mixed?.sequence === sequence) {
          // Task storage failure cannot break the original catalog response.
          await tasks?.observe(this.mixed.data, started).catch(() => tasks.suspend())
          if (this.login !== login || !this.signedIn || init.signal?.aborted) return Response.error()
        } else tasks?.floorAt(this.catalog)
      }
      return response
    } catch (error) {
      if (login === this.login && !init.signal?.aborted &&
        (route.kind === 'catalogV2' || route.kind === 'catalog')) this.forgetManagement()
      if (login === this.login && !init.signal?.aborted &&
        (route.kind === 'catalog' || route.kind === 'list' || this.pending?.sequence === sequence)) {
        if (route.kind === 'catalog') {
          this.mixed = undefined
          this.tasks?.current()?.suspend()
        }
        if (route.kind === 'list') {
          if (this.latest?.kind === 'url' || this.pending && !this.pending.target) this.discard()
          this.checkView(() => false, undefined, true)
        } else {
          if (this.pending?.sequence === sequence) this.pending = undefined
          this.discard()
          this.revoke()
        }
      }
      if (!response) throw error
      return response.ok ? Response.error() : response
    } finally {
      if (mutation) this.writing.delete(sequence)
      if (this.pending?.sequence === sequence) this.pending = undefined
    }
  }
}
