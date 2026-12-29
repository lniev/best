import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Stop } from '../reader'
import { deferred } from '../reader/transport'
import type { LocalItem, LocalLogin } from './installations'
import { blocked, closed, confirm, verified } from './task-result'
import { createWebLoopback } from './web-service-loopback'

export type WebContext = Readonly<{
  owner: LocalLogin
  item: Readonly<Omit<LocalItem, 'kind' | 'progress' | 'requestsResult'> & { kind: 'local-web' }>
  scope: object
  signal: AbortSignal
}>
export type WebView = Readonly<{ signal: AbortSignal }>
export type WebLaunch = Readonly<{
  signal: AbortSignal
  pageSha256: string
  current(): boolean
  approve(signal: AbortSignal): Promise<boolean>
  launch(): ChildProcessWithoutNullStreams
  accepts(child: ChildProcessWithoutNullStreams): boolean
  release(): Promise<Stop>
}>
export type WebPlatform = {
  current(context: WebContext): boolean
  claim(context: WebContext, view: WebView): WebLaunch | null
}
export type WebPage = Readonly<{
  signal: AbortSignal
  current(): boolean
  take(view: WebView): { bytes: Uint8Array<ArrayBuffer>; policy: string } | null
  close(): Promise<Stop>
}>
export type WebServices = {
  open(context: WebContext, view: WebView): Promise<WebPage | null>
  idle(scope: object): boolean
  stop(context: WebContext): Promise<Stop>
  close(): Promise<Stop>
}

type Session = {
  context: WebContext
  view: WebView
  ready: Promise<WebPage | null>
  stop(): Promise<Stop>
  current(): boolean
}
const policy = "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
const digest = (value: string) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const scopes = new WeakMap<object, Session>()
const views = new WeakSet<WebView>()
const claims = new WeakSet<WebLaunch>()
const children = new WeakSet<ChildProcessWithoutNullStreams>()

// One registry per Main login. A failed cleanup fences the stable installation
// scope even if another registry is created for a subsequent login.
export function createWebServices(owner: LocalLogin, platform: WebPlatform | null): WebServices {
  const sessions = new Set<Session>()
  let closing: Promise<Stop> | undefined

  function valid(context: WebContext, view: WebView) {
    return verified(() => {
      const { item } = context
      return (
        process.platform === 'darwin' &&
        process.arch === 'arm64' &&
        !!platform &&
        !closing &&
        context.owner === owner &&
        Object.isFrozen(owner) &&
        Number.isSafeInteger(owner.userId) &&
        owner.userId > 0 &&
        digest(owner.realm) &&
        digest(owner.loginScope) &&
        digest(owner.deviceScope) &&
        Object.isFrozen(context) &&
        Object.isFrozen(item) &&
        Object.isFrozen(view) &&
        !!context.scope &&
        typeof context.scope === 'object' &&
        Reflect.ownKeys(view).length === 1 &&
        Object.hasOwn(view, 'signal') &&
        Reflect.ownKeys(context).length === 4 &&
        item.kind === 'local-web' &&
        item.state === 'ready' &&
        item.enabled === true &&
        Number.isSafeInteger(item.version) &&
        item.version > 0 &&
        Number.isSafeInteger(item.grantEpoch) &&
        item.grantEpoch > 0 &&
        digest(item.programDigest) &&
        digest(item.bundleDigest) &&
        [owner.signal, context.signal, view.signal].every((s) => s instanceof AbortSignal && !s.aborted) &&
        platform.current(context) === true
      )
    })
  }

  function open(context: WebContext, view: WebView): Promise<WebPage | null> {
    if (!platform || !valid(context, view)) return Promise.resolve(null)
    const active = scopes.get(context.scope)
    if (active) {
      if (sessions.has(active) && active.context === context && active.view === view && active.current())
        return active.ready
      return Promise.resolve(null)
    }
    if (views.has(view)) return Promise.resolve(null)
    views.add(view)

    const ready = deferred<WebPage | null>()
    const done = deferred<Stop>()
    const revoke = new AbortController()
    const { signal } = revoke
    let grant: WebLaunch | undefined
    let child: ChildProcessWithoutNullStreams | undefined
    let exitProof: Promise<Stop> | undefined
    let gateway: ReturnType<typeof createWebLoopback> | undefined
    let bytes: Buffer | undefined
    let deadline = Infinity
    let timer: NodeJS.Timeout | undefined
    const live = () =>
      verified(() => {
        if (
          signal.aborted ||
          performance.now() >= deadline ||
          !valid(context, view) ||
          !grant ||
          grant.signal.aborted ||
          grant.current() !== true
        )
          return false
        return (
          (!child ||
            (child.exitCode === null &&
              child.signalCode === null &&
              !child.stdin.destroyed &&
              !child.stdout.destroyed &&
              !child.stderr.destroyed)) &&
          !signal.aborted &&
          performance.now() < deadline
        )
      })
    const fault = () => {
      void stop()
    }
    const current = () => {
      if (live()) return true
      fault()
      return false
    }
    const session = { context, view, ready: ready.promise, stop, current }
    sessions.add(session)
    scopes.set(context.scope, session)
    const watch = setInterval(current, 250)
    function stop() {
      if (signal.aborted) return done.promise
      revoke.abort()
      clearTimeout(timer)
      clearInterval(watch)
      context.signal.removeEventListener('abort', fault)
      view.signal.removeEventListener('abort', fault)
      if (grant?.signal instanceof AbortSignal) grant.signal.removeEventListener('abort', fault)
      bytes?.fill(0)
      bytes = undefined
      // Let a synchronous claim/launch finish transferring its ownership
      // before collecting evidence. release() owns even a refused handoff.
      void confirm(async () => {
        await Promise.resolve()
        const proofs = await Promise.allSettled([
          gateway?.cleanup ?? closed,
          exitProof ?? closed,
          grant ? grant.release() : closed,
        ])
        return proofs.every((r) => r.status === 'fulfilled' && r.value.state === 'closed') ? closed : blocked
      }, 3000).then((proof) => {
        if (proof.state === 'closed') {
          scopes.delete(context.scope)
          sessions.delete(session)
        }
        ready.resolve(null)
        done.resolve(proof)
      })
      return done.promise
    }

    async function start(trusted: WebPlatform) {
      context.signal.addEventListener('abort', fault, { once: true })
      view.signal.addEventListener('abort', fault, { once: true })
      const claim = trusted.claim(context, view)
      if (!claim || claims.has(claim)) return fault()
      claims.add(claim)
      grant = claim
      if (!Object.isFrozen(claim) || !digest(claim.pageSha256) || !(claim.signal instanceof AbortSignal) || !current())
        return fault()
      claim.signal.addEventListener('abort', fault, { once: true })
      if ((await claim.approve(signal)) !== true || !current()) return fault()

      deadline = performance.now() + 2000
      timer = setTimeout(fault, 2000)
      gateway = createWebLoopback(signal, current, fault)
      if (!(await gateway.bound) || !current()) return fault()
      const launched = claim.launch()
      if (!launched || children.has(launched) || !current() || claim.accepts(launched) !== true) return fault()
      children.add(launched)
      child = launched
      exitProof = observe(launched, signal, fault)
      if (!current()) return fault()
      const body = await gateway.get(launched, claim.pageSha256)
      if (!body || !current()) return fault()
      clearTimeout(timer)
      deadline = Infinity
      bytes = body
      ready.resolve(
        Object.freeze({
          signal,
          current,
          close: stop,
          take(candidate: WebView) {
            if (candidate !== view || !bytes || !current()) return null
            const copy = new Uint8Array(bytes)
            bytes.fill(0)
            bytes = undefined
            return { bytes: copy, policy }
          },
        }),
      )
    }
    void start(platform).catch(fault)
    return ready.promise
  }

  function close() {
    if (!closing) {
      const finished = deferred<Stop>()
      closing = finished.promise
      owner.signal.removeEventListener('abort', logout)
      void Promise.all([...sessions].map((s) => s.stop())).then((proofs) =>
        finished.resolve(proofs.every((p) => p.state === 'closed') ? closed : blocked),
      )
    }
    return closing
  }
  function logout() {
    void close()
  }
  owner.signal.addEventListener('abort', logout, { once: true })
  return {
    open,
    idle: (scope) => !scopes.has(scope),
    stop(context) {
      const active = scopes.get(context.scope)
      if (!active) return Promise.resolve(closed)
      return active.context === context && sessions.has(active) ? active.stop() : Promise.resolve(blocked)
    },
    close,
  }
}

// After a one-shot native handoff only this owner stops the exact child.
// EOF is the graceful request. Neither a signal sent nor a PID proves exit.
function observe(child: ChildProcessWithoutNullStreams, lifetime: AbortSignal, fault: () => void) {
  const exit = deferred<Stop>()
  let ended: [number | null, NodeJS.Signals | null] | undefined
  child.on('error', fault)
  const ports = [child.stdin, child.stdout, child.stderr].map((pipe) => {
    pipe.on('error', fault)
    return new Promise<void>((done) =>
      pipe.once('close', () => {
        done()
        fault()
      }),
    )
  })
  let timer: NodeJS.Timeout | undefined
  function terminate(force: boolean) {
    if (ended || child.exitCode !== null || child.signalCode !== null) return
    try {
      child.kill(force ? 'SIGKILL' : 'SIGTERM')
    } catch {
      // Still require the original exit, close and platform proofs.
    }
    if (!force) timer = setTimeout(() => terminate(true), 300)
  }
  function stop() {
    if (ended) return
    timer = setTimeout(() => terminate(false), 300)
    try {
      child.stdin.end()
    } catch {
      // The escalation timer also covers a failed EOF.
    }
  }
  child.once('exit', (code, signal) => {
    ended = [code, signal]
    clearTimeout(timer)
    fault()
  })
  child.once('close', (code, signal) => {
    exit.resolve(
      ended && ended[0] === code && ended[1] === signal && (code !== null || signal !== null) ? closed : blocked,
    )
    fault()
  })
  if (lifetime.aborted) stop()
  else lifetime.addEventListener('abort', stop, { once: true })
  return Promise.all([exit.promise, ...ports]).then(([proof]) => proof)
}
