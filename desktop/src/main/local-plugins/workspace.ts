import { randomUUID } from 'node:crypto'
import type { LocalCommand, LocalIssue, LocalReply } from '../../shared/local-plugins'
import { openDiffView, type DiffView, type DiffSave } from '../reader/diff-view'
import { createMacPair } from '../reader/mac-pair'
import { clearSnapshot } from './archive'
import type { LocalItem, ReaderContext } from './installations'
import type { LocalBinding, NativeAction, NativeComparison, NativeWorkspace } from './native'
import { openLocalInstallations, type LocalSession, type PersistentHost } from './persistent'
import { createWebHost } from './web-host'
import type { WebView } from './web-service'
import { confirm } from './task-result'
import { createLocalTasks, type LocalIntent } from './tasks'

type Target = { context: ReaderContext; taskId: string }
type Retained = {
  comparison: NativeComparison
  context: ReaderContext
  taskId?: string
  releasing?: Promise<boolean>
}
export type Panel = {
  handle(command: LocalCommand): Promise<LocalReply>
  close(): Promise<void>
}
export type Workspace = Awaited<ReturnType<typeof openWorkspace>>

export async function openWorkspace(
  native: NativeWorkspace,
  binding: LocalBinding,
  current: () => boolean,
  fence: () => void,
) {
  const login = Object.freeze({ ...binding, deviceScope: native.deviceScope })
  const resources = new Set<Retained>()
  const pending = new Set<Promise<unknown>>()
  const limits = Object.freeze({ ...native.limits })
  let tasks: ReturnType<typeof createLocalTasks>
  let blocked = false

  function availability(op: 'install' | 'compare' | 'save'): LocalIssue | null {
    try {
      const issue = native.availability(op)
      if (issue === null || issue === 'picker' || issue === 'launcher' || issue === 'issuer' || issue === 'save')
        return issue
    } catch {
      // Never return provider diagnostics to the frame.
    }
    return 'native'
  }

  function saveFor(source: Retained | undefined, action: NativeAction): DiffSave | null {
    if (!source || availability('save') !== null) return null
    try {
      const save = source.comparison.save(action)
      if (
        save &&
        save.signal instanceof AbortSignal &&
        !save.signal.aborted &&
        typeof save.claim === 'function' &&
        typeof save.current === 'function' &&
        typeof save.block === 'function' &&
        Array.isArray(save.originals) &&
        save.originals.length === 2 &&
        Object.isFrozen(save.originals) &&
        save.originals[0] &&
        save.originals[1]
      )
        return save
    } catch {
      // Viewing is independent of optional native save support.
    }
    return null
  }
  function fail() {
    if (!blocked) {
      blocked = true
      fence()
    }
  }
  function release(record: Retained) {
    return (record.releasing ??= confirm(() => record.comparison.release(), limits.cleanupMs).then((proof) => {
      if (proof.state !== 'closed') {
        fail()
        return false
      }
      resources.delete(record)
      return true
    }))
  }
  async function drain(scope: object) {
    if ((await tasks.drain(scope)).state !== 'closed') {
      fail()
      return false
    }
    const proofs = await Promise.all([...resources].filter((r) => r.context.scope === scope).map(release))
    return proofs.every(Boolean)
  }
  let registry: LocalSession
  const upgrades = new Set<LocalItem>()
  const web = native.web && createWebHost(native.web, () => registry, current, fail)
  const core: Pick<PersistentHost, 'login' | 'storage' | 'recover'> = {
    login: () => (current() ? login : null),
    storage: native.storage,
    recover: (item) => native.recover(item),
  }
  const reader: PersistentHost | undefined =
    native.readerAvailable === false
      ? undefined
      : {
          ...core,
          custody: native.custody,
          verify: (...args) => native.verify(...args),
          idle: (scope) => tasks.idle(scope) && ![...resources].some((r) => r.context.scope === scope && r.releasing),
          cleanup: async (scope) => ((await drain(scope)) ? 'closed' : 'blocked'),
        }
  registry = await openLocalInstallations(reader ?? core, web?.support)
  tasks = createLocalTasks(registry, limits)

  async function clear(target: Target) {
    const { context, taskId } = target
    const record = [...resources].find((r) => r.context === context && r.taskId === taskId)
    const proof = await tasks.clear(context, taskId)
    if (proof.state !== 'closed') {
      if (registry.current(context)) fail()
      return false
    }
    return !record || (await release(record))
  }
  async function compare(context: ReaderContext, action: NativeAction): Promise<LocalIssue | null> {
    if (!tasks.idle(context.scope)) return 'busy'
    const source = native.comparison(action, context)
    if (!source) return 'launcher'
    const record: Retained = { context, comparison: source }
    resources.add(record)
    const intent: LocalIntent = Object.freeze({
      context,
      view: action,
      closed: action.signal,
      pending: () => current() && !action.signal.aborted,
      grant: source.grant,
      approve: (signal) => source.approve(signal),
      launch: (image) => source.launch(image),
      accepts: (instance) => source.accepts(instance),
      discard: () => source.discard(),
      pair: () => createMacPair(source.source()),
    })
    const card = await tasks.submit(context, randomUUID(), intent)
    if (!card) {
      if (registry.current(context)) {
        if (!tasks.idle(context.scope)) fail()
        else await release(record)
      }
      return 'denied'
    }
    record.taskId = card.taskId
    if (card.state === 'not_accepted') {
      await release(record)
      return 'denied'
    }
    // Native original protection belongs to this exact task, not the page.
    void tasks
      .settled(context, card.taskId)
      .then(async (settled) => {
        if (!settled) return
        const result = tasks.result(context, card.taskId)
        if (result) {
          result.signal.addEventListener(
            'abort',
            () => {
              if (registry.current(context)) void clear({ context, taskId: card.taskId }).catch(fail)
            },
            { once: true },
          )
        } else if (settled.state === 'clearing' || settled.state === 'cleared')
          await clear({ context, taskId: card.taskId })
        else if (registry.current(context)) await release(record)
      })
      .catch(fail)
    return null
  }
  async function install(action: NativeAction, isWeb = false): Promise<LocalIssue | null> {
    const input = isWeb ? await native.web?.choose(action) : await native.choose(action)
    if (!input) return 'cancelled'
    const live = () => !action.signal.aborted && current()
    const preview = await (async () => {
      try {
        if (!live()) return
        return await (isWeb ? registry.prepareWeb(input) : registry.prepare(input))
      } finally {
        clearSnapshot(input)
      }
    })()
    if (!preview) return 'stale'
    let submitted = false
    try {
      if (!live() || (await native.confirm(action, preview)) !== true || !live()) return 'cancelled'
      const old = preview.previous
      if (old && upgrades.has(old)) return 'busy'
      if (old) upgrades.add(old)
      try {
        if (old?.kind === 'local-web' && web) {
          const view = web.view(old)
          if (view && (await web.stop(old, view)) !== null) return 'blocked'
          if (!live()) return 'stale'
        }
        submitted = true
        await registry.commit(preview)
        return null
      } finally {
        if (old) upgrades.delete(old)
      }
    } finally {
      if (!submitted && current()) await registry.cancel(preview)
    }
  }

  function panel(action: NativeAction, focus: (task: number) => void): Panel {
    let rows = new Map<number, LocalItem>()
    let windows = new Map<number, WebView | undefined>()
    let targets = new Map<number, Target>()
    let next = 0
    let viewing: DiffView | null = null
    let savePermission: AbortSignal | undefined
    const live = () => !action.signal.aborted && current() && !blocked
    function snapshot(n: number): LocalReply {
      const oldRows = rows,
        oldWindows = windows,
        oldTargets = targets
      rows = new Map()
      windows = new Map()
      targets = new Map()
      const cards: Extract<LocalReply, { items: unknown }>['tasks'] = []
      const items = registry.list().map((item) => {
        const view = item.kind === 'local-web' ? web?.view(item) : undefined
        const row = [...oldRows].find(([id, old]) => item === old && oldWindows.get(id) === view)?.[0] ?? ++next
        rows.set(row, item)
        const summary = {
          row,
          name: item.name,
          version: item.packageVersion,
          enabled: item.enabled,
          sidebar: item.sidebar,
          kind: item.kind,
        }
        if (item.kind === 'local-web') {
          windows.set(row, view)
          return { ...summary, webState: web?.state(item) ?? ('blocked' as const) }
        }
        const context = registry.resolve(item)
        if (context)
          for (const { taskId, state, seq, completed, total } of tasks.list(context)) {
            const task = [...oldTargets].find(([, t]) => t.taskId === taskId && t.context === context)?.[0] ?? ++next
            targets.set(task, { context, taskId })
            cards.push({ task, row, state, seq, completed, total })
          }
        return summary
      })
      const pins = registry.pins().map((item) => [...rows].find(([, value]) => value === item)![0])
      const webAvailable = native.web?.current() === true
      return {
        n,
        items,
        pins,
        webInstall: webAvailable ? null : 'issuer',
        webOpen: webAvailable ? null : 'launcher',
        tasks: cards,
        install: availability('install'),
        compare: availability('compare'),
        save: savePermission && !savePermission.aborted ? availability('save') : 'save',
      }
    }
    async function dispatch(command: LocalCommand): Promise<LocalIssue | null> {
      const op = command.action
      if (!live() || op === 'leave') return 'stale'
      if (op === 'read') return null
      if ('row' in command) {
        const item = rows.get(command.row)
        if (!item || !registry.list().includes(item)) return 'stale'
        if (!item.enabled && command.action !== 'enable' && command.action !== 'remove') return 'denied'
        if (command.action === 'openWeb' || command.action === 'stopWeb') {
          if (!web || item.kind !== 'local-web' || !item.enabled || item.state !== 'ready') return 'denied'
          if (upgrades.has(item)) return 'busy'
          if (native.claim(action, op, item) !== true || !live()) return 'denied'
          if (command.action === 'stopWeb') return web.stop(item, windows.get(command.row))
          if (windows.get(command.row) && windows.get(command.row) !== web.view(item)) return 'stale'
          return web.open(action, item)
        }
        if (command.action === 'compare') {
          if (item.kind !== 'local-reader') return 'denied'
          const issue = availability('compare')
          if (issue) return issue
          const context = registry.resolve(item)
          if (!context || native.claim(action, op, item) !== true || !live()) return 'denied'
          return compare(context, action)
        }
        if (native.claim(action, op, item) !== true || !live()) return 'denied'
        await registry.change(item, command.action)
      } else if ('task' in command) {
        const target = targets.get(command.task)
        if (!target || !registry.current(target.context)) return 'stale'
        const { context, taskId } = target
        if (!tasks.get(context, taskId) || native.claim(action, op, target) !== true || !live()) return 'denied'
        if (command.action === 'cancel') await tasks.cancel(context, taskId)
        else if (command.action === 'clear') {
          if (!tasks.result(context, taskId)) return 'stale'
          if (!(await clear(target))) return 'blocked'
        } else {
          if (viewing) return 'busy'
          const result = tasks.result(context, taskId)
          if (!result) return 'stale'
          const source = [...resources].find((r) => r.context === context && r.taskId === taskId && !r.releasing)
          const opening = new AbortController()
          const signal = AbortSignal.any([action.signal, result.signal, opening.signal])
          try {
            const save = saveFor(source, Object.freeze({ ...action, signal }))
            if (!live() || !result.current()) return 'stale'
            const view = openDiffView(action.owner, result, signal, save, () => {
              if (live()) focus(command.task)
            })
            if (!view) return 'denied'
            viewing = view
            savePermission = save?.signal
            void view.closed.then((proof) => {
              opening.abort()
              if (proof.state !== 'closed') fail()
              viewing = null
              savePermission = undefined
            })
          } finally {
            if (!viewing) opening.abort()
          }
        }
      } else if (op === 'installWeb') {
        if (!web || !native.web?.current()) return 'issuer'
        if (native.claim(action, op) !== true || !live()) return 'denied'
        return install(action, true)
      } else if (op === 'install') {
        const issue = availability('install')
        if (issue) return issue
        if (native.claim(action, op) !== true || !live()) return 'denied'
        return install(action)
      } else if (command.action === 'pins') {
        const order = command.rows.map((id) => rows.get(id))
        if (order.some((i) => !i || !registry.list().includes(i))) return 'stale'
        const items = order.filter((i) => i !== undefined)
        if (native.claim(action, op, Object.freeze(items)) !== true || !live()) return 'denied'
        registry.replacePins(items)
      }
      return null
    }
    async function handle(command: LocalCommand): Promise<LocalReply> {
      const { n } = command
      try {
        const issue = await dispatch(command)
        if (issue) return { n, issue }
        return live() ? snapshot(n) : { n, issue: 'stale' }
      } catch {
        return { n, issue: blocked ? 'blocked' : 'denied' }
      }
    }
    return {
      handle(command) {
        const work = handle(command)
        pending.add(work)
        void work.finally(() => pending.delete(work))
        return work
      },
      async close() {
        if (viewing && (await viewing.close()).state !== 'closed') fail()
      },
    }
  }

  return {
    panel,
    async close() {
      const [proof, webProof] = await Promise.all([tasks.close(), web?.close()])
      await Promise.allSettled([...pending])
      await registry.close()
      if (proof.state !== 'closed' || (webProof && webProof.state !== 'closed') || blocked || resources.size)
        throw new Error('Local cleanup unconfirmed')
    },
  }
}
