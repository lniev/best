/// <reference lib="dom" />
import type { AppControls, AppControlsPort } from '@best/workspace/plugin-app-controls'
import type { AppPanel, AppSources, AppTarget, AppTool } from '@best/workspace/plugin-app-host'
import {
  pluginAppFieldsSchema,
  pluginAppResultSchema,
  pluginReadAtSchema,
  pluginReadLinkSchema,
  pluginAppApprovalSchema,
  pluginParamsSchema,
  preparePluginAppReadSchema,
} from '@best/contracts'
import type { AppCommand, AppReply } from '../shared/plugin-app'
import type { gestureGate } from './app-gestures'
import { check } from './app-layout'

type Body<T> = T extends { n: number } ? Omit<T, 'n'> : never
export type Send = (body: Body<AppCommand>) => number
type Pending = {
  n: number
  action: 'input' | 'prepare' | 'allow' | 'deny'
  clear: boolean
  resolve(): void
  reject(): void
}
type Selection = {
  n: number
  controller: AbortController
  list?: AppSources
  resolve(s: AppSources): void
  reject(): void
  detach(): void
}

export function exact(x: unknown, ...keys: string[]) {
  check(
    x &&
      typeof x === 'object' &&
      Object.getPrototypeOf(x) === Object.prototype &&
      Object.keys(x).length === keys.length &&
      keys.every((k) => Object.hasOwn(x, k)),
  )
}
const fields = pluginAppApprovalSchema.shape
function validateTool(tool: AppTool) {
  exact(tool, 'connectionId', 'serviceId', 'name', 'origin', 'service', 'hasCredential', 'link')
  pluginReadLinkSchema.parse(tool.link)
  fields.connectionId.parse(tool.connectionId)
  fields.serviceId.parse(tool.serviceId)
  fields.name.parse(tool.name)
  fields.origin.parse(tool.origin)
  fields.service.parse(tool.service)
  fields.hasCredential.parse(tool.hasCredential)
  Object.freeze(tool.link)
  return Object.freeze(tool)
}
function validatePanel(panel: AppPanel | null, action: Pending['action']) {
  if (action === 'deny') return check(panel === null)
  check(panel && panel.kind === (action === 'input' ? 'input' : action === 'prepare' ? 'approval' : 'result'))
  if (panel.kind === 'result') {
    exact(panel, 'kind', 'output')
    pluginAppResultSchema.shape.output.parse(panel.output)
  } else {
    pluginParamsSchema.shape.installationId.parse(panel.key)
    fields.expiresAt.parse(panel.expiresAt)
    check(Date.parse(panel.expiresAt) > Date.now())
    if (panel.kind === 'input') {
      exact(panel, 'kind', 'key', 'fields', 'expiresAt')
      pluginAppFieldsSchema.parse(panel.fields)
    } else {
      exact(panel, 'kind', 'key', 'tool', 'args', 'expiresAt')
      validateTool(panel.tool)
      preparePluginAppReadSchema.shape.args.parse(panel.args)
    }
  }
}

type Bindings = {
  signal: AbortSignal
  target: AppTarget
  send: Send
  current(): boolean
  take: ReturnType<typeof gestureGate>['take']
  close(): void
  expired(): void
}
export function appPort({ signal, target, send, current, take, close, expired }: Bindings) {
  let source: Selection | undefined
  let pending: Pending | undefined
  let step: AppPanel['kind'] | undefined
  let key: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const cancelled = new Set<number>()
  function drop() {
    const old = source
    source = undefined
    old?.detach()
    old?.controller.abort()
    old?.reject()
  }
  signal.addEventListener(
    'abort',
    () => {
      clearTimeout(timer)
      step = key = undefined
      const old = pending
      pending = undefined
      old?.reject()
      drop()
    },
    { once: true },
  )
  function submit(body: Extract<Body<AppCommand>, { action: Pending['action'] }>) {
    check(!pending && source?.list?.current() && current())
    const n = send(body)
    step = key = undefined
    return new Promise<void>((resolve, reject) => {
      pending = { n, action: body.action, clear: false, resolve, reject: () => reject(new Error()) }
      timer = setTimeout(expired, 17000)
    })
  }
  const port: AppControlsPort = {
    signal,
    current,
    close,
    sources(owner) {
      check(!owner.aborted && !source && !pending && !step && current())
      const n = send({ action: 'sources', proof: take('sources') })
      return new Promise<AppSources>((resolve, reject) => {
        const controller = new AbortController()
        function cancel() {
          if (source?.n !== n || signal.aborted) return
          if (step || pending) return close()
          clearTimeout(timer)
          cancelled.add(n)
          drop()
          send({ action: 'cancel', source: n })
        }
        source = {
          n,
          controller,
          resolve,
          reject: () => reject(new Error()),
          detach: () => owner.removeEventListener('abort', cancel),
        }
        owner.addEventListener('abort', cancel, { once: true })
        timer = setTimeout(expired, 15500)
      })
    },
    input(sources, tool, event) {
      check(source && source.list === sources && !step)
      const index = sources.tools.indexOf(tool)
      check(index >= 0)
      return submit({ action: 'input', source: source.n, index, proof: take('input', event, index) })
    },
    prepare(k, args, event) {
      check(step === 'input' && key === k)
      return submit({
        action: 'prepare',
        key: k,
        args: preparePluginAppReadSchema.shape.args.parse(args),
        proof: take('prepare', event),
      })
    },
    decide(k, decision, event) {
      check(step === 'approval' && key === k && (decision === 'allow' || decision === 'deny'))
      return submit({ action: decision, key: k, proof: take(decision, event) })
    },
  }
  function reply(message: AppReply, ui: AppControls) {
    check(!signal.aborted)
    if (message.kind === 'clear') {
      exact(message, 'kind')
      check(pending && !pending.clear)
      pending.clear = true
      ui.clear()
      return
    }
    if (message.kind === 'done') {
      exact(message, 'kind', 'n', 'panel')
      const op = pending
      check(op && message.n === op.n && op.clear && source?.list?.current() && current())
      clearTimeout(timer)
      const { panel } = message
      validatePanel(panel, op.action)
      if (panel) {
        step = panel.kind
        key = 'key' in panel ? panel.key : undefined
        ui.present(panel)
      } else {
        // Main has released the selection after deny. App13 still checks its
        // current() until the decision promise completes, then aborts its owner.
        source?.detach()
      }
      pending = undefined
      op.resolve()
      if (!panel) {
        const previous = source
        source = undefined
        queueMicrotask(() => previous?.controller.abort())
      }
      return
    }
    check(message.kind === 'sources' || message.kind === 'expired' || message.kind === 'unavailable')
    if (cancelled.has(message.n)) return
    const selection = source
    check(selection && message.n === selection.n && !pending && !step)
    clearTimeout(timer)
    if (message.kind !== 'sources') {
      exact(message, 'kind', 'n')
      check(message.kind === 'expired' || !selection.list)
      drop()
      return
    }
    check(!selection.list && current())
    exact(message, 'kind', 'n', 'data')
    const { data } = message
    exact(data, 'at', 'sidebarView', 'tools')
    const at = pluginReadAtSchema.parse(data.at)
    check(
      at.installationId === target.installationId &&
        at.expectedRevisionId === target.revisionId &&
        at.expectedVersion === target.version &&
        data.sidebarView === target.viewId &&
        Array.isArray(data.tools) &&
        data.tools.length <= 64,
    )
    const tools = Object.freeze(data.tools.map(validateTool))
    check(
      new Set(tools.map((t) => t.link.ref)).size === tools.length &&
        new Set(tools.map((t) => t.link.linkId)).size === tools.length,
    )
    const life = selection.controller.signal
    const list = Object.freeze({
      at: Object.freeze(at),
      sidebarView: data.sidebarView,
      tools,
      signal: life,
      current: () => !signal.aborted && !life.aborted && current(),
    })
    selection.list = list
    selection.resolve(list)
  }
  return { port, reply }
}
