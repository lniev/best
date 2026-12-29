import {
  createReaderSlot,
  type Evidence,
  type ReaderInstance,
  type ReaderRun,
  type ReaderFinish,
  type ReaderSession,
  type ReaderSlot,
  type Reason,
  type Stop,
} from './index'
import { deferred } from './transport'

export type ReaderAuthority = Readonly<{
  signal: AbortSignal
  current(): boolean
  accepts(instance: ReaderInstance): boolean
  cleanupMs: number
}>
export type ReaderIds = Readonly<{ taskId: string; requestId: string }>
export type ReaderLease<T> = {
  input(): Pick<ReaderRun, 'pair' | 'isBoundary'>
  project(evidence: Evidence): T
  release(): Promise<Stop>
}
export type Outcome<T> = Exclude<ReaderFinish, { state: 'ok' }> | { state: 'ok'; value: T }
export type OwnedJob<T> = {
  execute(run: Pick<ReaderRun, 'signal' | 'checkpoint'>): Promise<Outcome<T>>
  stop(reason: Reason): Promise<Stop>
}
export type ReaderReservation<T> = {
  current(): boolean
  commit(ids: ReaderIds): OwnedJob<T>
  rollback(): Promise<void>
}
export type ReaderAttempt = {
  signal: AbortSignal
  ready: Promise<boolean>
  closed: Promise<Stop>
  adopt(instance: ReaderInstance): boolean
  cancel(): Promise<Stop>
  reserve<T>(ids: ReaderIds, lease: ReaderLease<T>): ReaderReservation<T> | undefined
}
export type ReaderOwner = {
  prepare(pending: AbortSignal, discard: () => Promise<Stop>): ReaderAttempt | undefined
  drain(reason: Reason): Promise<Stop>
}

const closed: Stop = Object.freeze({ state: 'closed' })
const blocked: Stop = Object.freeze({ state: 'blocked' })
type Domain = {
  slot: ReaderSlot
  used: WeakSet<AbortSignal>
  binding?: { owner: ReaderOwner; authority: ReaderAuthority }
  blocked: boolean
}

// The trusted host interns one stable scope across logins and revisions.
// Never use a renderer-supplied key, a page or a per-attempt object here.
const domains = new WeakMap<object, Domain>()

function verified(check: () => boolean) {
  try {
    return check() === true
  } catch {
    return false
  }
}

async function cleanup(action: () => Promise<Stop>, ms: number): Promise<Stop> {
  const timeout = deferred<Stop>()
  const end = performance.now() + ms
  const timer = setTimeout(() => timeout.resolve(blocked), ms)
  try {
    const proof = await Promise.race([Promise.resolve().then(action), timeout.promise])
    return proof.state === 'closed' && performance.now() < end ? closed : blocked
  } catch {
    return blocked
  } finally {
    clearTimeout(timer)
  }
}

export function bindReaderOwner(scope: object, authority: ReaderAuthority | null): ReaderOwner | undefined {
  if (
    !scope ||
    typeof scope !== 'object' ||
    !authority ||
    typeof authority.current !== 'function' ||
    typeof authority.accepts !== 'function' ||
    !authority.signal ||
    authority.signal.aborted ||
    !Number.isSafeInteger(authority.cleanupMs) ||
    authority.cleanupMs <= 0 ||
    authority.cleanupMs > 2147483647
  )
    return
  const domain: Domain = domains.get(scope) ?? { slot: createReaderSlot(), used: new WeakSet(), blocked: false }
  if (domain.blocked) return
  if (domain.binding) return domain.binding.authority === authority ? domain.binding.owner : undefined
  if (domain.used.has(authority.signal)) return
  domains.set(scope, domain)
  domain.used.add(authority.signal)
  let active: OwnedAttempt | undefined
  let checking = false
  let draining: Promise<Stop> | undefined

  const authorized = () => verified(() => authority.current()) && !authority.signal.aborted && !draining
  const revoke = () => {
    void owner.drain('revoke')
  }
  const owner: ReaderOwner = {
    prepare(pending, discard) {
      if (
        checking ||
        active ||
        draining ||
        domain.blocked ||
        !domain.slot.available() ||
        pending.aborted ||
        typeof discard !== 'function'
      )
        return
      checking = true
      try {
        if (!authorized() || pending.aborted) return
        const next = claim(domain.slot, authority, authorized, pending, discard, (proof) => {
          if (proof.state !== 'closed') domain.blocked = true
          active = undefined
        })
        active = next
        return next.attempt
      } finally {
        checking = false
      }
    },
    drain(reason) {
      if (draining) return draining
      const done = deferred<Stop>()
      draining = done.promise
      authority.signal.removeEventListener('abort', revoke)
      const wait = active ? active.stop(reason) : Promise.resolve(closed)
      void wait.then((proof) => {
        if (proof.state !== 'closed') domain.blocked = true
        domain.binding = undefined
        done.resolve(domain.blocked ? blocked : closed)
      })
      return draining
    },
  }
  domain.binding = { authority, owner }
  authority.signal.addEventListener('abort', revoke, { once: true })
  return owner
}

type OwnedAttempt = { attempt: ReaderAttempt; stop(reason: Reason): Promise<Stop> }

function claim(
  slot: ReaderSlot,
  authority: ReaderAuthority,
  authorized: () => boolean,
  pending: AbortSignal,
  discard: () => Promise<Stop>,
  retire: (proof: Stop) => void,
): OwnedAttempt {
  const { cleanupMs } = authority
  const cancelled = new AbortController()
  const ready = deferred<boolean>()
  const done = deferred<Stop>()
  let phase: 'preparing' | 'transferring' | 'waiting' | 'ready' | 'reserved' | 'committed' | 'running' = 'preparing'
  let reason: Reason | undefined
  let retiring = false
  let session: ReaderSession | undefined
  let processClosed = false
  let checking = false
  let instanceCurrent: (() => boolean) | undefined
  let release: (() => Promise<Stop>) | undefined

  function live() {
    return authorized() && !reason && !retiring
  }
  function current() {
    if (checking) return false
    checking = true
    try {
      return (!instanceCurrent || verified(instanceCurrent)) && live() && !processClosed
    } finally {
      checking = false
    }
  }
  function detach() {
    pending.removeEventListener('abort', detach)
    void stop('idle')
  }
  pending.addEventListener('abort', detach, { once: true })

  async function finish(proof: Stop) {
    if (retiring) return
    retiring = true
    ready.resolve(false)
    cancelled.abort()
    pending.removeEventListener('abort', detach)
    if (release && (await cleanup(release, cleanupMs)) !== closed) proof = blocked
    release = undefined
    const outcome = proof.state === 'closed' ? closed : blocked
    retire(outcome)
    done.resolve(outcome)
  }

  function stop(why: Reason) {
    if (!reason) {
      reason = why
      ready.resolve(false)
      cancelled.abort()
      // During synchronous adoption even current() may revoke authority.
      // The transfer's finally block chooses the one cleanup owner.
      if (phase !== 'transferring') reclaim()
    } else if (why !== 'cancel' && why !== 'idle') {
      reason = why
    }
    return done.promise
  }

  function reclaim() {
    if (retiring) return
    if (session) {
      void session.stop(reason ?? 'fault')
      if (phase !== 'running') void session.closed.then(finish)
    } else {
      void cleanup(discard, cleanupMs).then(finish)
    }
  }

  function adopt(instance: ReaderInstance) {
    if (phase !== 'preparing' || reason || retiring) return false
    phase = 'transferring'
    try {
      if (!verified(() => authority.accepts(instance)) || !current() || pending.aborted) return false
      instanceCurrent = () => instance.current() === true && !instance.signal.aborted
      session = slot.adopt({
        child: instance.child,
        version: instance.version,
        limits: instance.limits,
        signal: instance.signal,
        cleanup: () => instance.cleanup(),
        current: () => instance.current() === true && authorized() && (phase !== 'transferring' || !reason),
      })
      if (!session) return false
      void session.ready.then((ok) => {
        if (!ok || !current() || pending.aborted) return void stop('fault')
        phase = 'ready'
        ready.resolve(true)
      })
      void session.closed.then((proof) => {
        processClosed = true
        // The store alone decides whether a reserved pair was committed.
        if (phase !== 'reserved' && phase !== 'running') void finish(proof)
      })
      return true
    } finally {
      phase = 'waiting'
      if (reason) reclaim()
      else if (!session) void stop('fault')
    }
  }

  function reserve<T>(ids: ReaderIds, lease: ReaderLease<T>): ReaderReservation<T> | undefined {
    if (phase !== 'ready' || !session || !current() || pending.aborted) return
    const { taskId, requestId } = ids
    const reader = session
    phase = 'reserved'
    pending.removeEventListener('abort', detach)
    release = () => lease.release()
    let rolledBack: Promise<void> | undefined
    let consumed = false

    async function execute(run: Pick<ReaderRun, 'signal' | 'checkpoint'>): Promise<Outcome<T>> {
      if (phase !== 'committed' || retiring || reason) return { state: 'interrupted', cleanup: await done.promise }
      phase = 'running'
      let outcome: Outcome<T> | undefined
      try {
        if (!current() || run.signal.aborted) throw new Error()
        const input = lease.input()
        if (!current() || run.signal.aborted) throw new Error()
        const value = await reader.run({
          signal: run.signal,
          checkpoint: (n, total) => run.checkpoint(n, total),
          pair: input.pair,
          isBoundary: (side, offset) => input.isBoundary(side, offset),
        })
        if (value.state !== 'ok') outcome = value
        else if (live() && !run.signal.aborted) outcome = { state: 'ok', value: lease.project(value.value) }
      } catch {
        void stop('fault')
      }
      await finish(await reader.closed)
      const proof = await done.promise
      if (authorized() && proof.state === 'closed' && outcome) {
        if (reason === 'cancel' && outcome.state === 'stopped') return outcome
        if (!reason && !run.signal.aborted) return outcome
      }
      return { state: 'interrupted', cleanup: proof }
    }

    return {
      current,
      commit(accepted) {
        if (consumed || accepted.taskId !== taskId || accepted.requestId !== requestId || !current())
          throw new Error('Reader reservation unavailable')
        consumed = true
        phase = 'committed'
        return { execute, stop }
      },
      rollback() {
        if (rolledBack) return rolledBack
        if (consumed) return Promise.reject(new Error('Reader already committed'))
        consumed = true
        rolledBack = stop('idle').then((proof) => {
          if (proof.state !== 'closed') throw new Error('Reader cleanup unconfirmed')
        })
        return rolledBack
      },
    }
  }

  return {
    stop,
    attempt: {
      signal: cancelled.signal,
      ready: ready.promise,
      closed: done.promise,
      adopt,
      reserve,
      cancel() {
        if (phase !== 'reserved' && phase !== 'committed' && phase !== 'running') void stop('idle')
        return done.promise
      },
    },
  }
}
