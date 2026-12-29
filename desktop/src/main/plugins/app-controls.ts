import {
  createPluginAppHost,
  type AppAction,
  type AppHostOptions,
  type AppPanel,
  type AppSources,
} from '@best/workspace/plugin-app-host'
import { preparePluginAppReadSchema } from '@best/contracts'
import type { AppCommand, AppProof, AppReply } from '../../shared/plugin-app'
import { check } from '../device/channel'
import type { DesktopAppAccess } from './app-access'

type Surface = Pick<AppHostOptions, 'display' | 'displayed' | 'current'> & {
  send(reply: AppReply): void
  claim(proof: AppProof): void
  reset(): void
  endRead(): void
  close(): void
}
type Operation = { action: AppAction; gesture?: object; panel?: AppPanel; cleared?: boolean }
type Selection = { n: number; scope: AbortController; list?: AppSources }
type Command = Extract<AppCommand, { action: AppAction | 'sources' | 'cancel' }>

export function exact(value: unknown, ...keys: string[]) {
  check(
    value &&
      typeof value === 'object' &&
      Object.getPrototypeOf(value) === Object.prototype &&
      Object.keys(value).length === keys.length &&
      keys.every((key) => Object.hasOwn(value, key)),
  )
}

// Each port owns one host. A serial is only a reference into this host's
// current selection, never a transferable tool, authorization or gesture.
export function appControls(access: DesktopAppAccess, surface: Surface) {
  let source: Selection | undefined
  let pending: Operation | undefined
  let step: { kind: AppPanel['kind']; key?: string } | undefined
  let opened = false
  let expires = Infinity
  let deadline = Infinity

  // Only a known local deadline may turn an otherwise unclassified App12
  // abort into a read-only shutdown. EOF and loss of page authority fail shut.
  function trackExpiry(panel: AppPanel | null) {
    const now = Date.now()
    const until = panel && 'expiresAt' in panel ? Date.parse(panel.expiresAt) : Infinity
    expires = Math.min(until, now + (panel ? 30_000 : 60_000))
    deadline = performance.now() + expires - now
  }
  function stopped() {
    if (opened && (source?.list?.signal.aborted || Date.now() >= expires || performance.now() >= deadline))
      surface.endRead()
    else surface.close()
  }

  function displayed() {
    return opened && !host.signal.aborted && surface.current(access.target) && surface.displayed(access.target)
  }
  function release() {
    const previous = source
    source = undefined
    surface.reset()
    previous?.scope.abort()
  }
  const host = createPluginAppHost({
    target: access.target,
    signal: access.signal,
    login: access.login,
    post: access.post,
    current: surface.current,
    displayed: surface.displayed,
    display: surface.display,
    consume(action, gesture) {
      if (!pending || pending.action !== action || pending.gesture !== gesture) return false
      pending.gesture = undefined
      return displayed()
    },
    present(panel) {
      check(displayed() && pending && !pending.panel && !pending.gesture)
      pending.panel = panel
    },
    clear() {
      step = undefined
      if (!pending || pending.cleared) return
      pending.cleared = true
      pending.panel = undefined
      surface.send({ kind: 'clear' })
    },
  })
  host.signal.addEventListener('abort', stopped, { once: true })

  async function query(n: number) {
    const scope = new AbortController()
    const selection: Selection = { n, scope }
    source = selection
    // Cover the request itself, before E14 has yielded a snapshot signal.
    const timer = setTimeout(() => {
      if (source === selection) surface.endRead()
    }, 15_000)
    scope.signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
    let list: AppSources
    try {
      list = await access.sources(scope.signal)
    } catch {
      if (source !== selection) return
      release()
      check(displayed())
      surface.send({ kind: 'unavailable', n })
      return
    }
    if (source !== selection) return
    clearTimeout(timer)
    check(displayed())
    function expire() {
      if (source === selection) surface.endRead()
    }
    if (list.signal.aborted || !list.current()) return expire()
    list.signal.addEventListener('abort', expire, { once: true, signal: scope.signal })
    selection.list = list
    surface.reset()
    const { at, sidebarView, tools } = list
    surface.send({ kind: 'sources', n, data: { at, sidebarView, tools } })
  }

  async function command(message: Command) {
    const { n, action } = message
    check(displayed() && !pending)
    if (action === 'cancel') {
      exact(message, 'action', 'n', 'source')
      check(!step && Number.isSafeInteger(message.source) && message.source > 0 && message.source < n)
      if (source?.n === message.source) release()
      return
    }
    if (action === 'sources') {
      exact(message, 'action', 'n', 'proof')
      check(!source && !step)
      surface.claim(message.proof)
      return query(n)
    }

    const list = source?.list
    check(list)
    if (list.signal.aborted || !list.current()) return surface.endRead()
    const gesture = {}
    let invoke: () => Promise<void>
    if (action === 'input') {
      exact(message, 'action', 'n', 'source', 'index', 'proof')
      check(
        !step &&
          source?.n === message.source &&
          Number.isSafeInteger(message.index) &&
          message.index >= 0 &&
          message.index < list.tools.length,
      )
      const tool = list.tools[message.index]
      invoke = () => host.input(list, tool, gesture)
    } else if (action === 'prepare') {
      exact(message, 'action', 'n', 'key', 'args', 'proof')
      check(step?.kind === 'input' && message.key === step.key)
      const args = preparePluginAppReadSchema.shape.args.parse(message.args)
      invoke = () => host.prepare(message.key, args, gesture)
    } else {
      check(action === 'allow' || action === 'deny')
      exact(message, 'action', 'n', 'key', 'proof')
      check(step?.kind === 'approval' && message.key === step.key)
      invoke = () => host.decide(message.key, action, gesture)
    }
    surface.claim(message.proof)
    const operation: Operation = { action, gesture }
    pending = operation
    // Once input starts, App12 replaces its idle limit. An in-flight
    // failure cannot be attributed to the preceding ready phase.
    if (action === 'input') expires = deadline = Infinity
    step = undefined
    // App12 consumes on the same stack. Never carry a gesture across await.
    const work = invoke()
    if (operation.gesture) {
      operation.gesture = undefined
      void work.catch(() => {})
      return surface.close()
    }
    await work
    if (!opened) return
    check(displayed() && pending === operation)
    if (list.signal.aborted || !list.current()) return surface.endRead()
    const panel = operation.panel ?? null
    check(
      action === 'deny'
        ? !panel
        : panel?.kind === (action === 'input' ? 'input' : action === 'prepare' ? 'approval' : 'result'),
    )
    pending = undefined
    trackExpiry(panel)
    surface.reset()
    if (panel) step = { kind: panel.kind, key: 'key' in panel ? panel.key : undefined }
    else release()
    surface.send({ kind: 'done', n, panel })
  }

  return {
    async open() {
      await host.open()
      opened = true
      trackExpiry(null)
      check(displayed())
      surface.send({ kind: 'displayed' })
    },
    command,
    close() {
      opened = false
      host.signal.removeEventListener('abort', stopped)
      if (pending) pending.gesture = pending.panel = undefined
      pending = step = undefined
      host.close()
      release()
    },
  }
}
