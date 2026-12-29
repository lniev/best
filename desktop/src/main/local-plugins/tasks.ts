import { randomUUID } from 'node:crypto'
import type { Stop } from '../reader'
import type { DiffLimits } from '../reader/projection'
import { deferred } from '../reader/transport'
import { compare, type LocalIntent } from './comparison'
import type { LocalInstallations, ReaderContext } from './installations'
import { blocked, closed, holdResult, verified, type LocalResult } from './task-result'

export type { LocalIntent, LocalResult }

type State =
  | 'pending'
  | 'not_accepted'
  | 'running'
  | 'cancelling'
  | 'cancelled'
  | 'failed'
  | 'interrupted'
  | 'succeeded'
  | 'clearing'
  | 'cleared'
export type LocalCard = Readonly<{
  taskId: string
  state: State
  seq: number
  completed: number
  total: number
}>
type Entry = {
  card: LocalCard
  accepted: Promise<void>
  settled: Promise<void>
  idle(): boolean
  cancel(): void
  result?: LocalResult
  destroy(): Promise<Stop>
}
type Domain = {
  context: ReaderContext
  requests: Map<string, Entry>
  active?: Entry
  draining?: Promise<Stop>
  blocked: boolean
}

const used = new WeakSet<LocalIntent>()
const claimed = new WeakSet<ReaderContext>()

// One trusted registry per Main host. A C6 context is an interned capability
// for one login, installation, revision and grant epoch. Never reconstruct it.
export function createLocalTasks(installations: Pick<LocalInstallations, 'current' | 'image'>, options: DiffLimits) {
  const limits = Object.freeze({ ...options })
  const domains = new Map<object, Domain>()
  const retired = new WeakSet<ReaderContext>()
  let quitting = false

  function live(context: ReaderContext) {
    return (
      !quitting &&
      verified(() => installations.current(context)) &&
      !context.signal.aborted &&
      !context.owner.signal.aborted &&
      !retired.has(context) &&
      !quitting
    )
  }
  function domainFor(context: ReaderContext) {
    if (!live(context)) return
    const domain = domains.get(context.scope)
    if (domain?.context === context && !domain.blocked && !domain.draining) return domain
  }
  function find(context: ReaderContext, taskId: string) {
    const domain = domainFor(context)
    if (domain) for (const entry of domain.requests.values()) if (entry.card.taskId === taskId) return entry
  }
  function read(context: ReaderContext, entry?: Entry) {
    if (!entry || !domainFor(context)) return
    entry.result?.current()
    if (domainFor(context)) return entry.card
  }
  function drain(scope: object): Promise<Stop> {
    const domain = domains.get(scope)
    if (!domain) return Promise.resolve(closed)
    if (domain.draining) return domain.draining
    retired.add(domain.context)
    const done = deferred<Stop>()
    domain.draining = done.promise
    const work = Array.from(domain.requests.values(), (entry) => entry.destroy())
    void Promise.all(work).then(
      (proofs) => {
        if (!domain.blocked && proofs.every((p) => p.state === 'closed')) {
          domains.delete(scope)
          done.resolve(closed)
        } else done.resolve(blocked)
      },
      () => done.resolve(blocked),
    )
    return done.promise
  }

  function start(domain: Domain, requestId: string, intent: LocalIntent) {
    const { context } = domain
    let grant: LocalIntent['grant'] | undefined = intent.grant
    const ids = Object.freeze({ requestId, taskId: 'local-' + randomUUID() })
    const lifetime = new AbortController()
    const execution = new AbortController()
    const admission = deferred<void>()
    const done = deferred<void>()
    const signal = AbortSignal.any([context.signal, context.owner.signal, grant.signal, lifetime.signal])
    let stop: (() => Promise<Stop>) | undefined
    let stopping: Promise<Stop> | undefined
    let held: ReturnType<typeof holdResult> | undefined
    let clearing: Promise<Stop> | undefined
    let failed = false

    function update(state: State, completed = entry.card.completed, total = entry.card.total) {
      entry.card = Object.freeze({ taskId: ids.taskId, state, seq: entry.card.seq + 1, completed, total })
    }
    function block() {
      domain.blocked = failed = true
      void drain(context.scope)
    }
    function current(): boolean {
      if (signal.aborted) return false
      if (
        verified(() => grant?.current() === true) &&
        domainFor(context) === domain &&
        domain.requests.get(requestId) === entry &&
        !signal.aborted
      )
        return true
      void destroy()
      return false
    }
    function expire() {
      if (entry.result) {
        delete entry.result
        update('clearing')
      }
      grant = undefined
      lifetime.abort()
    }
    function destroy(): Promise<Stop> {
      if (!clearing) {
        clearing = done.promise.then(async () => {
          if (held && (await held.close()).state !== 'closed') block()
          held = undefined
          if (!failed && entry.card.state === 'clearing') update('cleared')
          return failed ? blocked : closed
        })
        expire()
      }
      return clearing
    }

    const entry: Entry = {
      card: Object.freeze({ taskId: ids.taskId, state: 'pending', seq: 0, completed: 0, total: 0 }),
      accepted: admission.promise,
      settled: done.promise,
      destroy,
      idle: () => !held || (!clearing && held.idle()),
      cancel() {
        if (entry.card.state === 'pending') {
          execution.abort()
          return
        }
        if (!stop || entry.card.state !== 'running' || !current()) return
        update('cancelling')
        stopping = stop()
        execution.abort()
      },
    }
    domain.requests.set(requestId, entry)
    domain.active = entry
    signal.addEventListener('abort', () => void destroy(), { once: true })
    async function run(action: LocalIntent) {
      let terminal: State = 'interrupted'
      try {
        if (!current()) return
        held = holdResult(ids.taskId, limits, signal, current, block)
        const outcome = await compare(
          {
            context,
            ids,
            limits,
            current,
            signal,
            execution: execution.signal,
            session: held.session,
            block,
            image: () => installations.image(context),
            accepted(job) {
              stop = () => job.stop('cancel')
              update('running')
              admission.resolve()
            },
            async checkpoint(completed, total) {
              if (!current() || entry.card.state !== 'running') throw new Error('Local comparison stopped')
              update('running', completed, total)
            },
          },
          action,
        )
        if (!current()) return
        if (outcome === 'stopped' && stopping) terminal = 'cancelled'
        else if (!stopping && outcome === 'failed') terminal = 'failed'
        else if (!stopping && typeof outcome === 'object') {
          // The card and its usable result become visible together.
          entry.result = held.publish(outcome)
          update('succeeded')
        }
      } catch {
        // No diagnostics, paths or content are projected to a status card.
      } finally {
        if (!entry.result) {
          if (stopping && (await stopping).state !== 'closed') block()
          if (signal.aborted || failed) terminal = 'interrupted'
          expire()
          if (held && (await held.close()).state !== 'closed') block()
          held = undefined
          update(!stop ? 'not_accepted' : failed ? 'interrupted' : terminal)
        }
        stop = undefined
        delete domain.active
        admission.resolve()
        done.resolve()
      }
    }
    // Do not retain the original window and launch callbacks on the receipt.
    queueMicrotask(run.bind(undefined, intent))
    return entry
  }

  return {
    async submit(context: ReaderContext, requestId: string, intent: LocalIntent) {
      if (
        typeof requestId !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(requestId) ||
        intent.context !== context ||
        !live(context)
      )
        return
      if (!domains.has(context.scope)) {
        if (claimed.has(context)) return
        claimed.add(context)
        domains.set(context.scope, { context, requests: new Map(), blocked: false })
        context.signal.addEventListener(
          'abort',
          () => {
            if (domains.get(context.scope)?.context === context) void drain(context.scope)
          },
          { once: true },
        )
      }
      const domain = domainFor(context)
      if (!domain) return
      let entry = domain.requests.get(requestId)
      if (!entry) {
        if (domain.active || used.has(intent) || !Object.isFrozen(intent) || !Object.isFrozen(intent.grant)) return
        used.add(intent)
        entry = start(domain, requestId, intent)
      }
      await entry.accepted
      return read(context, entry)
    },
    lookup: (context: ReaderContext, requestId: string) => read(context, domainFor(context)?.requests.get(requestId)),
    get: (context: ReaderContext, taskId: string) => read(context, find(context, taskId)),
    list(context: ReaderContext): readonly LocalCard[] {
      const domain = domainFor(context)
      if (!domain) return []
      const cards = Array.from(domain.requests.values(), (entry) => read(context, entry)).filter(
        (card) => card !== undefined,
      )
      return domainFor(context) === domain ? Object.freeze(cards) : []
    },
    async settled(context: ReaderContext, taskId: string) {
      const entry = find(context, taskId)
      await entry?.settled
      return read(context, entry)
    },
    async cancel(context: ReaderContext, taskId: string) {
      const entry = find(context, taskId)
      entry?.cancel()
      await entry?.settled
      return read(context, entry)
    },
    result(context: ReaderContext, taskId: string) {
      const result = find(context, taskId)?.result
      if (result?.current()) return result
    },
    async clear(context: ReaderContext, taskId: string): Promise<Stop> {
      const entry = find(context, taskId)
      return entry && (entry.result || entry.card.state === 'clearing' || entry.card.state === 'cleared')
        ? entry.destroy()
        : blocked
    },
    idle(scope: object) {
      const domain = domains.get(scope)
      return (
        !quitting &&
        (!domain ||
          (!domain.active &&
            !domain.blocked &&
            !domain.draining &&
            [...domain.requests.values()].every((entry) => entry.idle())))
      )
    },
    drain,
    async close(): Promise<Stop> {
      quitting = true
      const proofs = await Promise.all(Array.from(domains.keys(), drain))
      return proofs.every((p) => p.state === 'closed') ? closed : blocked
    },
  }
}
