import { constants } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import type { Evidence, ReaderRun, Reason, Stop } from './index'
import type { ReaderAttempt, ReaderIds, ReaderLease, ReaderOwner, ReaderReservation } from './ownership'
import { createSnapshot, type NativePair } from './snapshot'
import { deferred } from './transport'

export type { Files, NativePair } from './snapshot'
export type PairBinding = Readonly<{
  context: object
  view: object
  closed: AbortSignal
  authority: AbortSignal
  owner: ReaderOwner
  attempt: ReaderAttempt
}>
export type PairPolicy<T> = Readonly<{
  fileBytes: number
  inputBytes: number
  ttlMs: number
  cleanupMs: number
  accepts(pair: ReaderRun['pair']): boolean
  isBoundary(pair: ReaderRun['pair'], side: 0 | 1, offset: number): boolean
  project(evidence: Evidence, pair: ReaderRun['pair']): T
}>
export type PairAuthority = {
  current(binding: PairBinding, action: 'select' | 'reserve', ids?: ReaderIds): boolean
  block(): void
}
export type PairSelection<T> = {
  selectRead(view: object): Promise<{ ref: string; count: 2 } | null>
  reserve(view: object, ref: string, ids: ReaderIds, pending: AbortSignal): Promise<ReaderReservation<T> | undefined>
  detach(): void
  drain(reason: Reason): Promise<Stop>
  closed: Promise<Stop>
}

// B3 may finish an idle reader while the native picker is still unwinding.
const occupied = new WeakSet<ReaderOwner>()
const bound = new WeakSet<ReaderAttempt>()
const blocked = Object.freeze({ state: 'blocked' } as const)
const closed = Object.freeze({ state: 'closed' } as const)
const unavailable = () => new Error('Reader selection unavailable')

function valid(n: number, max: number) {
  return Number.isSafeInteger(n) && n > 0 && n <= max
}

export function bindPairSelection<T>(
  binding: PairBinding,
  authority: PairAuthority,
  native: NativePair | null,
  policy: PairPolicy<T> | null,
): PairSelection<T> | undefined {
  const { context, view, owner, attempt } = binding
  if (
    !context ||
    typeof context !== 'object' ||
    !view ||
    typeof view !== 'object' ||
    !owner ||
    occupied.has(owner) ||
    !attempt ||
    bound.has(attempt) ||
    !binding.closed ||
    !binding.authority ||
    binding.closed.aborted ||
    binding.authority.aborted ||
    attempt.signal.aborted ||
    typeof authority?.current !== 'function' ||
    typeof authority.block !== 'function' ||
    typeof native?.select !== 'function' ||
    typeof native.current !== 'function' ||
    typeof native.release !== 'function' ||
    !policy ||
    !valid(policy.fileBytes, constants.MAX_LENGTH) ||
    !valid(policy.inputBytes, constants.MAX_LENGTH) ||
    !valid(policy.ttlMs, 2147483647) ||
    !valid(policy.cleanupMs, 2147483647) ||
    typeof policy.accepts !== 'function' ||
    typeof policy.isBoundary !== 'function' ||
    typeof policy.project !== 'function'
  )
    return
  occupied.add(owner)
  bound.add(attempt)
  return selection(Object.freeze({ ...binding }), authority, native, policy)
}

function selection<T>(
  binding: PairBinding,
  authority: PairAuthority,
  native: NativePair,
  policy: PairPolicy<T>,
): PairSelection<T> {
  const { view, owner, attempt } = binding
  const { cleanupMs, ttlMs, fileBytes, inputBytes } = policy
  const snapshot = createSnapshot(native, { fileBytes, inputBytes })
  const controller = new AbortController()
  const revoked = AbortSignal.any([binding.closed, binding.authority, attempt.signal])
  const released = deferred<Stop>()
  let phase: 'new' | 'selecting' | 'selected' | 'reserving' | 'owned' = 'new'
  let ref: string | undefined
  let pair: ReaderRun['pair'] | undefined
  let pending: AbortSignal | undefined
  let ids: ReaderIds | undefined
  let active: Promise<unknown> | undefined
  let timer: NodeJS.Timeout | undefined
  let deadline = 0
  let wallDeadline = 0
  let releasing = false

  const done = Promise.all([released.promise, attempt.closed]).then(([input, reader]) => {
    if (input.state === 'closed' && reader.state === 'closed') {
      occupied.delete(owner)
      return closed
    }
    void owner.drain('fault')
    try {
      authority.block()
    } catch {
      // Retain the local fence even if the host cannot record its own.
    }
    return blocked
  })

  function unlink() {
    clearTimeout(timer)
    ref = undefined
    revoked.removeEventListener('abort', detach)
    pending?.removeEventListener('abort', detach)
  }

  // Start the clock immediately, including late picker replies and in-flight
  // reads. A timeout fences the scope but never abandons the eventual cleanup.
  function release(): Promise<Stop> {
    if (releasing) return released.promise
    releasing = true
    const end = performance.now() + cleanupMs
    const timeout = setTimeout(() => released.resolve(blocked), cleanupMs)
    const clean = async () => {
      await active
      pair = undefined
      return snapshot.release()
    }
    void clean()
      .then(
        (proof) => released.resolve(proof.state === 'closed' && performance.now() < end ? closed : blocked),
        () => released.resolve(blocked),
      )
      .finally(() => clearTimeout(timeout))
    return released.promise
  }

  function detach() {
    if (phase === 'owned' || controller.signal.aborted) return
    unlink()
    controller.abort()
    void attempt.cancel()
    // B3 can run synchronous guards inside reserve. Decide ownership only
    // after that stack returns, including reentrant detach and revoke.
    queueMicrotask(() => {
      if (phase !== 'owned') void release()
    })
  }
  revoked.addEventListener('abort', detach, { once: true })

  function live() {
    return (
      !controller.signal.aborted &&
      !revoked.aborted &&
      !pending?.aborted &&
      performance.now() < deadline &&
      Date.now() < wallDeadline
    )
  }

  function guard() {
    if (!live() || authority.current(binding, ids ? 'reserve' : 'select', ids) !== true || !live()) throw unavailable()
  }

  function bytes() {
    if (!pair || releasing || binding.authority.aborted) throw unavailable()
    return pair
  }

  const lease: ReaderLease<T> = {
    input: () => ({
      pair: bytes(),
      isBoundary: (side, offset) => policy.isBoundary(bytes(), side, offset) === true,
    }),
    project(evidence) {
      const value = policy.project(evidence, bytes())
      if (value instanceof Promise) throw unavailable()
      return value
    },
    release,
  }

  async function select() {
    if (!(await attempt.ready)) throw unavailable()
    guard()
    const selected = await snapshot.capture(controller.signal, guard)
    if (!selected) return null
    guard()
    if (policy.accepts(selected) !== true) throw unavailable()
    const token = randomBytes(32).toString('hex')
    snapshot.verify(guard)
    pair = selected
    ref = token
    phase = 'selected'
    return { ref: token, count: 2 } as const
  }

  async function reserve() {
    guard()
    await snapshot.recheck(guard)
    snapshot.verify(guard)
    if (!ids || !live()) throw unavailable()
    const reservation = attempt.reserve(ids, lease)
    if (!reservation) throw unavailable()
    phase = 'owned'
    unlink()
    return reservation
  }

  // Track I/O before invoking any external callback. Neither detach nor a
  // failed operation can release a buffer while a positional read is pending.
  function track<R>(operation: () => Promise<R>) {
    const work = Promise.resolve().then(operation)
    active = work.then(
      () => undefined,
      () => undefined,
    )
    return Promise.race([
      work,
      done.then(() => {
        throw unavailable()
      }),
    ])
  }

  return {
    async selectRead(caller) {
      if (caller !== view || phase !== 'new' || controller.signal.aborted) throw unavailable()
      phase = 'selecting'
      deadline = performance.now() + ttlMs
      wallDeadline = Date.now() + ttlMs
      timer = setTimeout(detach, ttlMs)
      try {
        const result = await track(select)
        if (result) {
          guard()
          return result
        }
        detach()
        if ((await done).state === 'closed') return null
      } catch {
        detach()
        await done
      }
      throw unavailable()
    },
    async reserve(caller, token, request, signal) {
      if (caller !== view || phase !== 'selected' || !ref || token !== ref) return
      phase = 'reserving'
      ref = undefined
      try {
        pending = signal
        pending.addEventListener('abort', detach, { once: true })
        ids = Object.freeze({ taskId: request.taskId, requestId: request.requestId })
        return await track(reserve)
      } catch {
        detach()
        await done
        return undefined
      }
    },
    detach,
    async drain(reason) {
      const draining = owner.drain(reason)
      detach()
      const [session, domain] = await Promise.all([done, draining])
      return session.state === 'closed' && domain.state === 'closed' ? closed : blocked
    },
    closed: done,
  }
}
