import { randomUUID } from 'node:crypto'
import { comparePluginVersions, type PluginPackageInputFile } from '@best/contracts'
import type { TaskIdentity } from '@best/workspace/plugin-tasks'
import { inspectLocalReader, type LocalDefinition } from './manifest'
import type { WebContext } from './web-service'
import { inspectLocalWeb, type WebDefinition, type WebImage, type WebRelease, type WebSupport } from './web-install'

export type LocalLogin = Readonly<TaskIdentity & { realm: string }>
export type LocalImage = Readonly<{ entry: 'services/reader'; handle: object; sha256: string; byteLength: number }>
export type LocalRelease = Readonly<{
  bundleDigest: string
  image: LocalImage
  sourceId: string
  programId: string
  programVersion: string
  policyRevision: string
  current(): boolean
}>
export type Reason = 'disable' | 'revoke' | 'remove' | 'upgrade' | 'logout'
export type LocalHost = {
  login(): LocalLogin | null
  verify(definition: LocalDefinition, image: LocalImage, signal: AbortSignal): Promise<LocalRelease | null>
  idle(scope: object): boolean
  cleanup(scope: object, item: LocalItem, reason: Reason): Promise<'closed' | 'blocked'>
}
export type ReaderItem = Readonly<
  LocalDefinition & {
    kind: 'local-reader'
    localId: string
    localRevisionId: string
    version: number
    grantEpoch: number
    sourceId: string
    programId: string
    programVersion: string
    policyRevision: string
    programDigest: string
    enabled: boolean
    state: 'ready' | 'draining' | 'removing' | 'blocked'
  }
>
export type WebItem = Readonly<Omit<ReaderItem, 'kind' | 'progress' | 'requestsResult'> & { kind: 'local-web' }>
export type LocalItem = ReaderItem | WebItem
export type LocalWebContext = WebContext
type Context = Readonly<{ owner: LocalLogin; item: LocalItem; scope: object; signal: AbortSignal }>
type Image = LocalImage | WebImage
export type LocalPreview = Readonly<{ next: LocalItem; previous: LocalItem | null }>
export type ReaderContext = Readonly<{ owner: LocalLogin; item: ReaderItem; scope: object; signal: AbortSignal }>
export type LocalInstallations = {
  list(): readonly LocalItem[]
  prepare(files: readonly PluginPackageInputFile[], image: LocalImage): Promise<LocalPreview>
  cancel(preview: LocalPreview): void
  commit(preview: LocalPreview): Promise<LocalItem>
  change(item: LocalItem, action: 'enable' | 'disable' | 'revoke' | 'remove'): Promise<LocalItem | null>
  resolve(item: LocalItem): ReaderContext | undefined
  current(context: ReaderContext): boolean
  image(context: ReaderContext): LocalImage | undefined
  prepareWeb(manifest: Uint8Array, image: WebImage): Promise<LocalPreview>
  resolveWeb(item: LocalItem): LocalWebContext | undefined
  currentWeb(context: LocalWebContext): boolean
  webAccess(context: LocalWebContext): Readonly<{ image: WebImage; pageSha256: string }> | undefined
}

type Candidate = { owner: LocalLogin; image: Image; release: LocalRelease | WebRelease }
// Synchronous commit boundary for the trusted main-process store. Restores
// must have fresh pins and release proofs before entering the registry.
export type LocalJournal = {
  restored: readonly (Candidate & { item: LocalItem })[]
  scopes: Map<string, object>
  web?: Pick<WebSupport, 'verify' | 'idle' | 'cleanup'>
  write(before: LocalItem | null, after: LocalItem | null, image?: Image): void
  track(cleanup: Promise<boolean>): void
}
type Entry = Candidate & {
  item: LocalItem
  scope: object
  active?: { context: Context; stop: AbortController; logout(): void }
  upgrade?: { previous: LocalItem; interrupted: boolean; closed: Promise<boolean> }
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('本机插件不可用')
}

function tag(text: string) {
  return typeof text === 'string' && /^[a-f0-9]{64}$/.test(text)
}

function identifier(text: string) {
  return typeof text === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(text)
}

function key(owner: LocalLogin, pluginId: string) {
  return JSON.stringify([owner.realm, owner.userId, owner.deviceScope, pluginId])
}

export function isReaderDefinition(definition: WebDefinition | LocalDefinition): definition is LocalDefinition {
  return 'progress' in definition && 'requestsResult' in definition
}
function scopeKey(item: LocalItem) {
  return item.kind === 'local-web' ? 'web:' + item.pluginId : item.pluginId
}
function webContext(context: Context): context is LocalWebContext {
  return context.item.kind === 'local-web'
}
function readerContext(context: Context): context is ReaderContext {
  return context.item.kind === 'local-reader'
}
function trusted(candidate: Candidate, item: LocalItem) {
  const { release, image } = candidate
  try {
    return (
      (item.kind === 'local-web'
        ? image.entry === 'services/app' && 'kind' in release && release.kind === 'local-web'
        : image.entry === 'services/reader' && !('kind' in release)) &&
      release.current() === true &&
      release.bundleDigest === item.bundleDigest &&
      release.image === image &&
      release.sourceId === item.sourceId &&
      release.programId === item.programId &&
      release.programVersion === item.programVersion &&
      release.policyRevision === item.policyRevision &&
      image.sha256 === item.programDigest
    )
  } catch {
    return false
  }
}

// One main-process registry. The host owns the pinned images and all native
// cleanup. No serialized catalog, renderer token or package target is accepted.
export function createLocalInstallations(host: LocalHost | null, journal?: LocalJournal): LocalInstallations {
  const installed = new Map<string, Entry>()
  const previews = new WeakMap<LocalPreview, Candidate & { generation: number }>()
  const generations = new Map<string, number>()
  // Keep the process supervisor's exclusion slot even after an uninstall.
  const scopes = journal?.scopes ?? new Map<string, object>()

  for (const candidate of journal?.restored ?? []) {
    const { item, owner } = candidate
    const id = key(owner, item.pluginId)
    check(item.state === 'ready' && trusted(candidate, item) && login() === owner && !installed.has(id))
    const scope = scopes.get(scopeKey(item)) ?? Object.freeze({})
    scopes.set(scopeKey(item), scope)
    installed.set(id, { ...candidate, scope })
  }

  function login() {
    try {
      if (process.platform !== 'darwin' || process.arch !== 'arm64') return
      const owner = host?.login()
      if (
        owner &&
        Object.isFrozen(owner) &&
        Number.isSafeInteger(owner.userId) &&
        owner.userId > 0 &&
        tag(owner.realm) &&
        tag(owner.deviceScope) &&
        tag(owner.loginScope) &&
        owner.signal instanceof AbortSignal &&
        !owner.signal.aborted
      )
        return owner
    } catch {
      return
    }
  }

  function find(owner: LocalLogin, item: LocalItem) {
    const entry = installed.get(key(owner, item.pluginId))
    if (entry?.owner === owner && entry.item === item) return entry
  }

  function list() {
    const owner = login()
    if (!owner) return []
    const items: LocalItem[] = []
    for (const [id, entry] of installed) {
      if (id !== key(owner, entry.item.pluginId)) continue
      // Reissue private item references after a login change. Never let an
      // outstanding command from the previous login operate on the new one.
      if (owner !== entry.owner) {
        if (
          !entry.owner.signal.aborted ||
          entry.active ||
          entry.item.state === 'draining' ||
          entry.item.state === 'removing'
        )
          continue
        entry.owner = owner
        entry.item = Object.freeze({ ...entry.item })
      }
      items.push(entry.item)
    }
    return items
  }

  async function prepare(
    input:
      | { entry: 'services/reader'; image: LocalImage; files: readonly PluginPackageInputFile[] }
      | { entry: 'services/app'; image: WebImage; manifest: Uint8Array },
  ) {
    const owner = login()
    check(owner && host)
    const { entry, sha256, byteLength, handle } = input.image
    check(
      entry === input.entry &&
        handle &&
        typeof handle === 'object' &&
        tag(sha256) &&
        Number.isSafeInteger(byteLength) &&
        byteLength > 0,
    )
    const web = journal?.web
    const image: Image = Object.freeze({ entry, sha256, byteLength, handle })
    const definition: LocalDefinition | WebDefinition =
      input.entry === 'services/app' ? await inspectLocalWeb(input.manifest) : await inspectLocalReader(input.files)
    check(login() === owner)
    const previous = list().find((item) => item.pluginId === definition.pluginId) ?? null
    const id = key(owner, definition.pluginId)
    const generation = generations.get(id) ?? 0
    check((installed.get(id)?.item ?? null) === previous)
    if (previous)
      check(
        previous.kind === (entry === 'services/app' ? 'local-web' : 'local-reader') &&
          previous.state === 'ready' &&
          comparePluginVersions(definition.packageVersion, previous.packageVersion) > 0,
      )
    let release: LocalRelease | WebRelease | null
    try {
      if (image.entry === 'services/app') {
        check(web)
        release = await web.verify(definition, image, owner.signal)
      } else {
        check(isReaderDefinition(definition))
        release = await host.verify(definition, image, owner.signal)
      }
    } catch {
      throw new Error('本机插件验证失败')
    }
    check(release && login() === owner && (installed.get(id)?.item ?? null) === previous)
    const { sourceId, programId, programVersion, policyRevision } = release
    check(
      identifier(sourceId) &&
        identifier(programId) &&
        identifier(programVersion) &&
        programVersion.length <= 64 &&
        identifier(policyRevision),
    )
    check(!previous || (previous.sourceId === sourceId && previous.programId === programId))
    const fields = {
      localId: previous?.localId ?? 'local:' + randomUUID(),
      localRevisionId: 'revision:' + randomUUID(),
      version: (previous?.version ?? 0) + 1,
      grantEpoch: (previous?.grantEpoch ?? 0) + 1,
      enabled: previous?.enabled ?? false,
      state: 'ready' as const,
      sourceId,
      programId,
      programVersion,
      policyRevision,
      programDigest: sha256,
    }
    const next: LocalItem = isReaderDefinition(definition)
      ? Object.freeze({ ...definition, ...fields, kind: 'local-reader' as const })
      : Object.freeze({ ...definition, ...fields, kind: 'local-web' as const })
    const candidate = { owner, image, release, generation }
    check(trusted(candidate, next) && login() === owner)
    const preview = Object.freeze({ next, previous })
    previews.set(preview, candidate)
    return preview
  }

  // Fence synchronously before any signal listener or cleanup callback runs.
  // Unknown cleanup never frees a supervision slot or publishes a replacement.
  async function drain(entry: Entry, reason: Reason) {
    const { item, active } = entry
    const pending: LocalItem = Object.freeze({
      ...item,
      enabled: false,
      version: item.version + 1,
      grantEpoch: item.grantEpoch + 1,
      state: reason === 'remove' ? 'removing' : 'draining',
    })
    entry.item = pending
    entry.active = undefined
    let recorded = true
    try {
      journal?.write(item, pending)
    } catch {
      // Even an unconfirmed disk write must stop the old authority.
      recorded = false
    }
    active?.context.owner.signal.removeEventListener('abort', active.logout)
    active?.stop.abort()
    let closed = false
    try {
      const proof =
        item.kind === 'local-web'
          ? journal?.web?.cleanup(
              entry.scope,
              item,
              reason,
              active && webContext(active.context) ? active.context : undefined,
            )
          : host?.cleanup(entry.scope, item, reason)
      closed = (await proof) === 'closed'
    } catch {
      // Native diagnostics must stay out of UI responses and logs.
    }
    check(entry.item === pending)
    const next: LocalItem | null =
      reason === 'remove'
        ? null
        : Object.freeze({ ...pending, state: 'ready', enabled: reason === 'logout' && item.enabled })
    if (closed && recorded) {
      try {
        journal?.write(pending, next)
      } catch {
        recorded = false
      }
    }
    if (!closed || !recorded) {
      entry.item = Object.freeze({ ...pending, state: 'blocked' })
      return false
    }
    if (!next) installed.delete(key(entry.owner, item.pluginId))
    else entry.item = next
    return true
  }

  function invalidate(entry: Entry, reason: 'revoke' | 'logout') {
    const cleanup = drain(entry, reason)
    journal?.track(cleanup)
  }

  async function commit(preview: LocalPreview) {
    const candidate = previews.get(preview)
    previews.delete(preview)
    check(candidate && host)
    const { owner } = candidate
    const { next, previous } = preview
    const id = key(owner, next.pluginId)
    const old = installed.get(id)
    check(
      login() === owner &&
        (old?.item ?? null) === previous &&
        trusted(candidate, next) &&
        (generations.get(id) ?? 0) === candidate.generation,
    )
    if (old) {
      check(previous && old.owner === owner && !old.upgrade)
      let idle = false
      try {
        idle = old.item.kind === 'local-web' ? journal?.web?.idle(old.scope) === true : host.idle(old.scope) === true
      } catch {
        // Loss of supervision cannot authorize a revision switch.
      }
      check(idle && old.item === previous && login() === owner)
      // An abort listener can revoke synchronously inside drain. Install the
      // guard first so that even this request wins over the pending switch.
      let finish!: (closed: boolean) => void
      const upgrade = {
        previous,
        interrupted: false,
        closed: new Promise<boolean>((resolve) => {
          finish = resolve
        }),
      }
      old.upgrade = upgrade
      const closed = await drain(old, 'upgrade')
      finish(closed)
      old.upgrade = undefined
      check(
        closed &&
          !upgrade.interrupted &&
          installed.get(id) === old &&
          login() === owner &&
          old.item.state === 'ready' &&
          old.item.version === next.version &&
          trusted(candidate, next),
      )
    }
    check(login() === owner && installed.get(id) === old)
    journal?.write(old?.item ?? null, next, candidate.image)
    const scope = scopes.get(scopeKey(next)) ?? Object.freeze({})
    scopes.set(scopeKey(next), scope)
    generations.set(id, candidate.generation + 1)
    installed.set(id, { ...candidate, item: next, scope })
    return next
  }

  async function change(item: LocalItem, action: 'enable' | 'disable' | 'revoke' | 'remove') {
    const owner = login()
    check(owner)
    const switching = installed.get(key(owner, item.pluginId))
    const upgrade = switching?.upgrade
    if (switching?.owner === owner && upgrade && (item === upgrade.previous || item === switching.item)) {
      check(action === 'disable' || action === 'revoke' || action === 'remove')
      upgrade.interrupted = true
      check(await upgrade.closed)
      check(login() === owner && switching.item.state === 'ready')
      if (action !== 'remove') return switching.item
      item = switching.item
    }
    const entry = find(owner, item)
    check(entry && item.state === 'ready')
    if (action === 'enable') {
      check(!item.enabled && trusted(entry, item) && login() === owner && entry.item === item)
      const enabled = Object.freeze({
        ...item,
        version: item.version + 1,
        grantEpoch: item.grantEpoch + 1,
        enabled: true,
      })
      journal?.write(item, enabled)
      entry.item = enabled
    } else {
      check(action === 'disable' || action === 'revoke' || action === 'remove')
      check(await drain(entry, action))
      check(login() === owner)
    }
    return action === 'remove' ? null : entry.item
  }

  function current(context: Context) {
    const owner = login()
    if (!owner || owner !== context.owner) return false
    const entry = find(owner, context.item)
    if (!entry || entry.active?.context !== context || context.signal.aborted) return false
    if (trusted(entry, context.item))
      return entry.active?.context === context && !context.signal.aborted && login() === owner
    if (entry.active?.context === context) invalidate(entry, 'revoke')
    return false
  }

  function resolve(item: LocalItem) {
    const owner = login()
    if (!owner || !item.enabled || item.state !== 'ready') return
    const entry = find(owner, item)
    if (!entry) return
    if (entry.active) return current(entry.active.context) ? entry.active?.context : undefined
    if (!trusted(entry, item)) {
      invalidate(entry, 'revoke')
      return
    }
    if (login() !== owner || entry.item !== item) return
    const stop = new AbortController()
    const context = Object.freeze({ owner, scope: entry.scope, signal: stop.signal, item })
    function logout() {
      if (entry?.active?.context === context) invalidate(entry, 'logout')
    }
    entry.active = { context, stop, logout }
    owner.signal.addEventListener('abort', logout, { once: true })
    return context
  }

  return {
    list,
    prepare: (files, image) => prepare({ entry: 'services/reader', image, files }),
    prepareWeb: (manifest, image) => prepare({ entry: 'services/app', image, manifest }),
    commit,
    change,
    current: (context) => context.item.kind === 'local-reader' && current(context),
    resolve(item) {
      const value = item.kind === 'local-reader' && resolve(item)
      return value && readerContext(value) ? value : undefined
    },
    cancel(preview) {
      previews.delete(preview)
    },
    image(context) {
      if (context.item.kind === 'local-reader' && current(context)) {
        const image = find(context.owner, context.item)?.image
        if (image?.entry === 'services/reader') return image
      }
    },
    resolveWeb(item) {
      const value = item.kind === 'local-web' && resolve(item)
      return value && webContext(value) ? value : undefined
    },
    currentWeb: (context) => context.item.kind === 'local-web' && current(context),
    webAccess(context) {
      if (context.item.kind !== 'local-web' || !current(context)) return
      const entry = find(context.owner, context.item)
      if (
        entry &&
        entry.image.entry === 'services/app' &&
        'kind' in entry.release &&
        entry.release.kind === 'local-web'
      )
        return Object.freeze({ image: entry.image, pageSha256: entry.release.pageSha256 })
    },
  }
}
