import type { LocalIssue, LocalWebState } from '../../shared/local-plugins'
import type { Stop } from '../reader'
import { deferred } from '../reader/transport'
import type { WebItem } from './installations'
import type { NativeAction, NativeWeb } from './native'
import type { LocalSession } from './persistent'
import { blocked, closed, verified } from './task-result'
import type { WebImage, WebRelease, WebSupport } from './web-install'
import { createWebServices, type WebContext, type WebLaunch, type WebServices, type WebView } from './web-service'
import { openWebWindow, type ServiceWindow } from './web-window'

type Instance = {
  context: WebContext
  action: NativeAction
  view: WebView
  life: AbortController
  state: LocalWebState
  ready: Promise<LocalIssue | null>
  stopping?: Promise<Stop>
  child?: ServiceWindow
  launch?: WebLaunch
  detach(): void
  approved: boolean
  claimed: boolean
}

export function createWebHost(
  native: NativeWeb,
  registry: () => LocalSession,
  current: () => boolean,
  fence: () => void,
) {
  const instances = new Map<WebItem, Instance>()
  const policies = new WeakMap<WebImage, WebRelease>()
  let services: WebServices | undefined
  let closing = false
  const { programs } = native

  function permitted(instance: Instance, permission: 'services.start' | 'pages.open') {
    return verified(() => {
      const { context, action, view } = instance
      if (
        closing ||
        !current() ||
        !native.current() ||
        instance.stopping ||
        view.signal.aborted ||
        instances.get(context.item) !== instance ||
        action.owner.isDestroyed() ||
        (instance.state === 'opening' && action.signal.aborted)
      )
        return false
      const wc = action.owner.webContents
      if (wc.isDestroyed() || wc.mainFrame !== action.frame || action.frame.detached) return false
      const access = registry().webAccess(context)
      if (!access) return false
      const policy = policies.get(access.image)
      return (
        !!policy &&
        policy.pageSha256 === access.pageSha256 &&
        (!instance.launch || instance.launch.pageSha256 === access.pageSha256) &&
        policy.permits('local', permission, 'app') === true &&
        !view.signal.aborted &&
        !context.signal.aborted &&
        !instance.stopping
      )
    })
  }
  function valid(instance: Instance) {
    return permitted(instance, 'services.start') && permitted(instance, 'pages.open')
  }
  function claim(context: WebContext, view: WebView) {
    const entry = instances.get(context.item)
    if (!entry || entry.context !== context || entry.view !== view || entry.claimed || !valid(entry)) return null
    entry.claimed = true
    const access = registry().webAccess(context)
    if (!access) return null
    let prompt: Promise<boolean> | undefined
    const stop = new AbortController()
    const signal = AbortSignal.any([view.signal, stop.signal])
    const approval = Object.freeze({
      signal,
      current: () => !signal.aborted && valid(entry),
      approve(cancel: AbortSignal) {
        if (prompt || signal.aborted || cancel.aborted || !valid(entry)) return Promise.resolve(false)
        const pending = AbortSignal.any([signal, cancel])
        return (prompt = Promise.resolve().then(async () => {
          if (pending.aborted || !valid(entry)) return false
          const decision = await native.approve(entry.action, context.item, pending)
          entry.approved = decision === true && !pending.aborted && valid(entry)
          return entry.approved
        }))
      },
      async release() {
        stop.abort()
        await prompt?.catch(() => false)
        return closed
      },
    })
    try {
      const launch = programs.claim(context, access, approval)
      if (launch) {
        entry.launch = launch
        return launch
      }
    } catch {
      // A rejected handoff never transfers any process to this host.
    }
    stop.abort()
    return null
  }

  function stop(entry: Instance): Promise<Stop> {
    if (entry.stopping) return entry.stopping
    const done = deferred<Stop>()
    entry.stopping = done.promise
    entry.state = 'stopping'
    entry.detach()
    entry.life.abort()
    const { context } = entry
    void Promise.allSettled([entry.child?.close() ?? closed, services?.stop(context) ?? closed]).then((results) => {
      if (results.every((r) => r.status === 'fulfilled' && r.value.state === 'closed')) {
        if (instances.get(context.item) === entry) instances.delete(context.item)
        done.resolve(closed)
      } else {
        entry.state = 'blocked'
        done.resolve(blocked)
        fence()
      }
    })
    return done.promise
  }

  async function start(entry: Instance): Promise<LocalIssue | null> {
    try {
      const { context, view, action } = entry
      services ??= createWebServices(context.owner, {
        current(ctx) {
          const record = instances.get(ctx.item)
          return !!record && record.context === ctx && valid(record)
        },
        claim,
      })
      const page = await services.open(context, view)
      if (page && entry.approved && valid(entry) && page.current()) {
        const child = (entry.child = openWebWindow(
          action.owner,
          page,
          view,
          () => entry.approved && permitted(entry, 'pages.open'),
          () => void stop(entry),
        ))
        if ((await child.ready) && valid(entry) && page.current()) {
          entry.state = 'open'
          return null
        }
      }
    } catch {
      // Only a verified, fully loaded document becomes visible.
    }
    return (await stop(entry)).state === 'closed' ? 'denied' : 'blocked'
  }

  function open(action: NativeAction, item: WebItem): Promise<LocalIssue | null> {
    const existing = instances.get(item)
    if (existing) {
      if (existing.action.owner !== action.owner || !valid(existing)) return Promise.resolve('busy')
      return existing.ready
    }
    const context = registry().resolveWeb(item)
    if (!context || closing || action.signal.aborted || !current()) return Promise.resolve('stale')
    const life = new AbortController()
    const view = Object.freeze({ signal: life.signal })
    const { owner } = action
    const wc = owner.webContents
    const end = () => void stop(entry)
    const leave = () => {
      if (entry.state === 'opening') end()
    }
    const navigate = (event: { isMainFrame: boolean; isSameDocument: boolean; url: string }) => {
      if (event.isMainFrame && (!event.isSameDocument || event.url.startsWith(action.frame.origin + '/#/login'))) end()
    }
    const ready = deferred<LocalIssue | null>()
    const entry: Instance = {
      context,
      action,
      life,
      view,
      state: 'opening',
      claimed: false,
      approved: false,
      ready: ready.promise,
      detach() {
        action.signal.removeEventListener('abort', leave)
        context.signal.removeEventListener('abort', end)
        owner.off('closed', end)
        owner.off('hide', leave)
        owner.off('minimize', leave)
        wc.off('render-process-gone', end)
        wc.off('did-start-navigation', navigate)
      },
    }
    instances.set(item, entry)
    action.signal.addEventListener('abort', leave, { once: true })
    context.signal.addEventListener('abort', end, { once: true })
    owner.once('closed', end)
    owner.on('hide', leave)
    owner.on('minimize', leave)
    wc.on('render-process-gone', end)
    wc.on('did-start-navigation', navigate)
    void start(entry).then(ready.resolve, () => {
      fence()
      ready.resolve('blocked')
    })
    return ready.promise
  }

  const support: WebSupport = {
    custody: programs.custody,
    async verify(definition, image, signal) {
      const proof = await programs.verify(definition, image, signal)
      if (proof && proof.image === image) policies.set(image, proof)
      return proof
    },
    recover: (item) => programs.recover(item),
    idle: (scope) =>
      ![...instances.values()].some((i) => i.context.scope === scope) && (!services || services.idle(scope)),
    async cleanup(scope, item, _reason, context) {
      const entry = instances.get(item)
      if (entry) {
        if (context !== entry.context || entry.context.scope !== scope) return 'blocked'
        return (await stop(entry)).state
      }
      return support.idle(scope) ? 'closed' : 'blocked'
    },
  }

  return {
    support,
    open,
    view: (item: WebItem) => instances.get(item)?.view,
    state: (item: WebItem): LocalWebState => instances.get(item)?.state ?? 'idle',
    async stop(item: WebItem, view: WebView | undefined): Promise<LocalIssue | null> {
      const entry = instances.get(item)
      if (!entry || view !== entry.view) return 'stale'
      return (await stop(entry)).state === 'closed' ? null : 'blocked'
    },
    async close() {
      closing = true
      const proofs = await Promise.all([...instances.values()].map(stop))
      const all = await services?.close()
      return proofs.every((p) => p.state === 'closed') && (!all || all.state === 'closed') ? closed : blocked
    },
  }
}
