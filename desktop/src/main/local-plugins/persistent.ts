import { bundleOf, check, clearSnapshot, decodeSnapshot, digest, encodeSnapshot, type Snapshot } from './archive'
import { openDatabase, type LocalStorage } from './database'
import { inspectLocalReader } from './manifest'
import { bindWebRelease, inspectLocalWeb, type WebImage, type WebSupport } from './web-install'
import {
  createLocalInstallations,
  isReaderDefinition,
  type LocalHost,
  type LocalImage,
  type LocalInstallations,
  type LocalItem,
  type LocalJournal,
  type LocalLogin,
  type LocalPreview,
  type LocalWebContext,
  type Reason,
} from './installations'

export type { Snapshot, LocalStorage }
export type NativeCustody = {
  pin(snapshot: Snapshot, signal: AbortSignal): Promise<Readonly<{ image: LocalImage; digest: string }> | null>
  release(handle: object): Promise<'closed' | 'blocked'>
}
export type PersistentHost = LocalHost & {
  storage: LocalStorage
  custody: NativeCustody
  recover(item: LocalItem | null): Promise<'closed' | 'blocked'>
}
type CoreHost = Pick<PersistentHost, 'login' | 'storage' | 'recover'>
type Host = PersistentHost | CoreHost
export type LocalSession = Omit<LocalInstallations, 'prepare' | 'prepareWeb' | 'cancel'> & {
  prepareWeb(snapshot: Snapshot): Promise<LocalPreview>
  prepare(snapshot: Snapshot): Promise<LocalPreview>
  cancel(preview: LocalPreview): Promise<void>
  pins(): readonly LocalItem[]
  replacePins(items: readonly LocalItem[]): void
  close(): Promise<void>
}

// B3 requires one exclusion object even across sign-out, removal and re-install.
// No login, path, authority or installation is retained here.
const scopes = new Map<string, object>()
const unavailable = () => new Error('本机插件不可用')
type Staged = { body: Buffer; handle: object; consumed: boolean }

function identity(host: Host, web: WebSupport | null) {
  const owner = host.login()
  check(
    process.platform === 'darwin' &&
      process.arch === 'arm64' &&
      owner &&
      Object.isFrozen(owner) &&
      Number.isSafeInteger(owner.userId) &&
      owner.userId > 0 &&
      owner.signal instanceof AbortSignal &&
      !owner.signal.aborted &&
      [owner.realm, owner.deviceScope, owner.loginScope].every(
        (s) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s),
      ),
  )
  check(typeof host.recover === 'function')
  if ('custody' in host)
    check(
      host.custody &&
        typeof host.custody.pin === 'function' &&
        typeof host.custody.release === 'function' &&
        typeof host.verify === 'function' &&
        typeof host.cleanup === 'function' &&
        typeof host.idle === 'function',
    )
  else check(web)
  if (web)
    check(
      !('custody' in host && (Object.is(host.custody, web.custody) || Object.is(host.verify, web.verify))) &&
        web.custody &&
        typeof web.custody.pin === 'function' &&
        typeof web.custody.release === 'function' &&
        typeof web.verify === 'function' &&
        typeof web.recover === 'function' &&
        typeof web.cleanup === 'function' &&
        typeof web.idle === 'function',
    )
  return owner
}

export async function openLocalInstallations(input: Host | null, web: WebSupport | null = null): Promise<LocalSession> {
  try {
    check(input)
    return await openSession(input, identity(input, web), web)
  } catch {
    throw unavailable()
  }
}

async function openSession(host: Host, source: LocalLogin, web: WebSupport | null): Promise<LocalSession> {
  const reader = 'custody' in host ? host : undefined
  const stop = new AbortController()
  const owner = Object.freeze({ ...source, signal: AbortSignal.any([source.signal, stop.signal]) })
  const db = openDatabase(host.storage, owner)
  const staged = new Map<LocalPreview, Staged>()
  // A clean installation of an unavailable role stays dormant. Reserve its
  // identifier and hidden pin so another role cannot absorb or reorder it.
  const dormant = new Map<string, string>()
  const images = new Map<string, LocalImage | WebImage>()
  const handles = new Map<
    object,
    { custody: NativeCustody | WebSupport['custody']; hash: string; pageSha256?: string }
  >()
  // Live or possibly live instances retain native custody until the trusted
  // recovery layer proves they have exited. Do not recycle a previous token.
  const issued = new WeakSet<object>()
  const quarantined = new Set<object>()
  const pending = new Set<Promise<unknown>>()
  let closing: Promise<void> | undefined
  let fault = false
  function active() {
    if (fault || owner.signal.aborted) return false
    try {
      if (host.login() === source && db.current()) return true
    } catch {
      // A failed identity or disk check must revoke all live contexts.
    }
    fault = true
    stop.abort()
    return false
  }
  function requireActive() {
    check(active())
  }
  function write(action: () => void) {
    try {
      action()
    } catch {
      fault = true
      stop.abort()
      throw unavailable()
    }
  }
  function track<T>(work: Promise<T>) {
    pending.add(work)
    const done = () => pending.delete(work)
    void work.then(done, done)
    return work
  }
  function run<T>(action: () => Promise<T>) {
    if (!active()) return Promise.reject(unavailable())
    return track(
      action().catch(() => {
        throw unavailable()
      }),
    )
  }

  async function release(handle: object) {
    const pin = handles.get(handle)
    if (!pin) return
    handles.delete(handle)
    try {
      check((await pin.custody.release(handle)) === 'closed')
    } catch {
      fault = true
      stop.abort()
      throw unavailable()
    }
  }
  async function pin(body: Buffer, kind: LocalItem['kind']) {
    const snapshot = decodeSnapshot(body)
    try {
      const custody = kind === 'local-web' ? web?.custody : reader?.custody
      check(custody)
      if (kind === 'local-web') check(!snapshot.assets.length)
      const definition =
        kind === 'local-web' ? await inspectLocalWeb(snapshot.manifest) : await inspectLocalReader(bundleOf(snapshot))
      check(!dormant.has(definition.pluginId))
      requireActive()
      const programDigest = digest(snapshot.program)
      const size = snapshot.program.byteLength
      const pinned = await custody.pin(snapshot, owner.signal)
      check(
        pinned && pinned.image?.handle && typeof pinned.image.handle === 'object' && !issued.has(pinned.image.handle),
      )
      const { entry, sha256, byteLength, handle } = pinned.image
      const image: LocalImage | WebImage = Object.freeze({ entry, sha256, byteLength, handle })
      issued.add(image.handle)
      const hash = digest(body)
      handles.set(image.handle, { custody, hash })
      try {
        requireActive()
        const copy = encodeSnapshot(snapshot)
        const unchanged = copy.equals(body)
        copy.fill(0)
        check(
          pinned.digest === hash &&
            image.entry === (kind === 'local-web' ? 'services/app' : 'services/reader') &&
            image.sha256 === programDigest &&
            image.byteLength === size &&
            unchanged,
        )
        return { definition, image }
      } catch {
        await release(image.handle)
        throw unavailable()
      }
    } finally {
      clearSnapshot(snapshot)
    }
  }

  async function restore() {
    const restored: LocalJournal['restored'][number][] = []
    const ledger = db.index()
    db.dirty(true)
    // The previous login may have ended while a preview was still pinned,
    // before any installation record existed.
    check((await host.recover(null)) === 'closed')
    if (web) check((await web.recover(null)) === 'closed')
    requireActive()
    for (const ref of ledger.records) {
      const { item } = ref
      requireActive()
      check((await host.recover(item)) === 'closed')
      if (item.kind === 'local-web' ? !web : !reader) {
        check(!ledger.dirty && item.state === 'ready')
        dormant.set(item.pluginId, item.localId)
        continue
      }
      if (item.kind === 'local-web') check(web && (await web.recover(item)) === 'closed')
      requireActive()
      if (item.state === 'removing') {
        db.replace(item, null)
        continue
      }
      const bytes = db.object(ref)
      try {
        const { definition, image } = await pin(bytes, item.kind)
        check(Object.entries(definition).every(([k, v]) => item[k as keyof LocalItem] === v))
        const release =
          image.entry === 'services/app'
            ? await webAdapter?.verify(definition, image, owner.signal)
            : isReaderDefinition(definition)
              ? await adapter.verify(definition, image, owner.signal)
              : null
        requireActive()
        check(
          release &&
            (item.kind === 'local-reader' || ('pageSha256' in release && release.pageSha256 === ref.pageSha256)) &&
            release.image === image &&
            release.bundleDigest === definition.bundleDigest &&
            release.sourceId === item.sourceId &&
            release.programId === item.programId &&
            release.programVersion === item.programVersion &&
            release.policyRevision === item.policyRevision &&
            image.sha256 === item.programDigest &&
            release.current() === true,
        )
        const next: LocalItem = Object.freeze({
          ...item,
          state: 'ready',
          version: item.version + 1,
          grantEpoch: item.grantEpoch + 1,
          enabled: !ledger.dirty && item.state === 'ready' && item.enabled,
        })
        db.replace(item, next)
        images.set(next.localRevisionId, image)
        restored.push({ owner, item: next, image, release })
      } finally {
        bytes.fill(0)
      }
    }
    requireActive()
    return restored
  }

  async function cleanup(
    scope: object,
    item: LocalItem,
    reason: Reason,
    context?: LocalWebContext,
  ): Promise<'closed' | 'blocked'> {
    const image = images.get(item.localRevisionId)
    try {
      const proof =
        item.kind === 'local-web' ? web?.cleanup(scope, item, reason, context) : reader?.cleanup(scope, item, reason)
      check((await proof) === 'closed')
    } catch {
      if (image) quarantined.add(image.handle)
      fault = true
      stop.abort()
      return 'blocked'
    }
    if (reason === 'upgrade' || reason === 'remove') {
      if (image) await release(image.handle)
      images.delete(item.localRevisionId)
    }
    return 'closed'
  }

  const webAdapter: LocalJournal['web'] = web
    ? {
        idle: (scope) => web.idle(scope),
        cleanup,
        async verify(definition, image, signal) {
          const pin = handles.get(image.handle)
          if (!pin || pin.custody !== web.custody || image.entry !== 'services/app') return null
          const proof = await web.verify(definition, image, signal)
          const bound = bindWebRelease(
            proof,
            image,
            pin.hash,
            () => handles.get(image.handle) === pin && !quarantined.has(image.handle),
          )
          if (bound) pin.pageSha256 = bound.pageSha256
          return bound
        },
      }
    : undefined
  const adapter: LocalHost = {
    login: () => (active() ? owner : null),
    async verify(definition, image, signal) {
      if (!reader || handles.get(image.handle)?.custody !== reader.custody || image.entry !== 'services/reader')
        return null
      const proof = await reader.verify(definition, image, signal)
      if (!proof || 'kind' in proof || proof.image !== image) return null
      const { sourceId, programId, programVersion, policyRevision, bundleDigest } = proof
      return Object.freeze({
        sourceId,
        programId,
        programVersion,
        policyRevision,
        bundleDigest,
        image,
        current: () =>
          handles.has(image.handle) &&
          !quarantined.has(image.handle) &&
          proof.current() === true &&
          proof.sourceId === sourceId &&
          proof.programId === programId &&
          proof.programVersion === programVersion &&
          proof.policyRevision === policyRevision &&
          proof.bundleDigest === bundleDigest &&
          proof.image === image,
      })
    },
    idle: (scope) => reader?.idle(scope) === true,
    cleanup,
  }
  async function finish(clean: boolean) {
    stop.abort()
    while (pending.size) await Promise.allSettled([...pending])
    for (const { body } of staged.values()) body.fill(0)
    staged.clear()
    for (const handle of handles.keys()) {
      if (quarantined.has(handle)) continue
      await release(handle).catch(() => {
        fault = true
      })
    }
    handles.clear()
    quarantined.clear()
    images.clear()
    try {
      if (clean && !fault && db.current() && db.index().records.every((r) => r.item.state === 'ready')) db.dirty(false)
      else fault = true
    } finally {
      db.close()
    }
    if (fault) throw unavailable()
  }
  function close() {
    if (!closing) {
      source.signal.removeEventListener('abort', logout)
      closing = Promise.resolve()
        .then(() => finish(true))
        .catch(() => {
          throw unavailable()
        })
      stop.abort()
    }
    return closing
  }
  function logout() {
    void close().catch(() => {})
  }

  let registry: LocalInstallations
  try {
    const restored = await restore()
    registry = createLocalInstallations(adapter, {
      restored,
      web: webAdapter,
      scopes,
      track(cleanup) {
        track(
          cleanup.then(
            (closed) => {
              if (!closed) fault = true
            },
            () => {
              fault = true
            },
          ),
        )
      },
      write(before, after, image) {
        if (image) {
          requireActive()
          check(after)
          const part = [...staged].find(([preview]) => preview.next === after)?.[1]
          check(part && part.handle === image.handle && handles.has(image.handle))
          write(() => db.replace(before, after, part.body, handles.get(image.handle)?.pageSha256))
          images.set(after.localRevisionId, image)
        } else write(() => db.replace(before, after))
      },
    })
    requireActive()
    source.signal.addEventListener('abort', logout, { once: true })
  } catch {
    await finish(false).catch(() => {})
    throw unavailable()
  }

  async function prepare(input: Snapshot, kind: LocalItem['kind']) {
    check(kind === 'local-web' ? web && input.assets.length === 0 : reader)
    const body = encodeSnapshot(input)
    let handle: object | undefined
    try {
      const { image } = await pin(body, kind)
      handle = image.handle
      const snap = decodeSnapshot(body)
      try {
        const preview =
          image.entry === 'services/app'
            ? await registry.prepareWeb(snap.manifest, image)
            : await registry.prepare(bundleOf(snap), image)
        requireActive()
        staged.set(preview, { body, handle, consumed: false })
        return preview
      } finally {
        clearSnapshot(snap)
      }
    } catch {
      body.fill(0)
      if (handle) await release(handle)
      throw unavailable()
    }
  }

  async function complete(preview: LocalPreview, commit: boolean) {
    const part = staged.get(preview)
    check(part && !part.consumed)
    part.consumed = true
    try {
      if (!commit) {
        registry.cancel(preview)
        return
      }
      const result = await registry.commit(preview)
      requireActive()
      return result
    } finally {
      staged.delete(preview)
      part.body.fill(0)
      if (!images.has(preview.next.localRevisionId)) await release(part.handle)
    }
  }

  return {
    list: registry.list,
    current: registry.current,
    resolve: registry.resolve,
    image: registry.image,
    prepare: (input) => run(() => prepare(input, 'local-reader')),
    prepareWeb: (input) => run(() => prepare(input, 'local-web')),
    resolveWeb: registry.resolveWeb,
    currentWeb: registry.currentWeb,
    webAccess: registry.webAccess,
    cancel: (preview) =>
      run(async () => {
        await complete(preview, false)
      }),
    commit: (preview) =>
      run(async () => {
        const item = await complete(preview, true)
        check(item)
        return item
      }),
    change: (item, action) => run(() => registry.change(item, action)),
    pins() {
      requireActive()
      const items = registry.list()
      return db
        .index()
        .pins.flatMap((id) => items.filter((item) => item.localId === id && item.enabled && item.state === 'ready'))
    },
    replacePins(items) {
      requireActive()
      const current = registry.list()
      check(items.every((item) => current.includes(item) && item.enabled && item.sidebar && item.state === 'ready'))
      const ids = items.map((item) => item.localId)
      check(new Set(ids).size === ids.length)
      // Reorder only visible entries. Disabled pins keep their old slots.
      const hidden = current.filter((item) => !item.enabled).map((item) => item.localId)
      hidden.push(...dormant.values())
      db.index().pins.forEach((id, index) => {
        if (hidden.includes(id)) ids.splice(index, 0, id)
      })
      write(() => db.pins(ids))
    },
    close,
  }
}
