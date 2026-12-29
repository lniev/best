import type { Stop } from '../reader'
import { createDiffSession, type DiffLimits, type DiffSession, type TrustedDiff } from '../reader/projection'

export type LocalResult = Readonly<{
  taskId: string
  signal: AbortSignal
  current(): boolean
  diff: TrustedDiff
  register(
    session: DiffSession,
    action: 'view' | 'save',
    current: () => boolean,
    closed: Promise<Stop>,
  ): (() => void) | undefined
}>

export const closed = Object.freeze({ state: 'closed' } as const)
export const blocked = Object.freeze({ state: 'blocked' } as const)
export function verified(check: () => boolean) {
  try {
    return check() === true
  } catch {
    return false
  }
}

export async function confirm(work: () => Promise<Stop>, ms: number): Promise<Stop> {
  const deadline = performance.now() + ms
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<Stop>((resolve) => {
    timer = setTimeout(() => resolve(blocked), ms)
  })
  try {
    const proof = await Promise.race([work(), timeout])
    return proof.state === 'closed' && performance.now() < deadline ? closed : blocked
  } catch {
    return blocked
  } finally {
    clearTimeout(timer)
  }
}

const used = new WeakSet<DiffSession>()

// Unregistering a permission is synchronous. It does not prove a window or a
// native save has released the data that was already delivered.
export function holdResult(
  taskId: string,
  limits: DiffLimits,
  signal: AbortSignal,
  current: () => boolean,
  block: () => void,
) {
  const grants = new Map<DiffSession, { action: 'view' | 'save'; check: () => boolean }>()
  const waiting = new Set<Promise<void>>()
  let failed = false
  const session = createDiffSession(limits, {
    signal,
    current,
    permits(view, action) {
      const grant = grants.get(view)
      return grant?.action === action && verified(grant.check) && current() && grants.get(view) === grant
    },
  })
  const register: LocalResult['register'] = (view, action, check, proof) => {
    if (
      !Object.isFrozen(view) ||
      !(view?.signal instanceof AbortSignal) ||
      !(proof instanceof Promise) ||
      (action !== 'view' && action !== 'save') ||
      !current() ||
      !verified(check) ||
      !current() ||
      view.signal.aborted ||
      signal.aborted ||
      used.has(view)
    )
      return
    used.add(view)
    grants.set(view, { action, check })
    function unregister() {
      grants.delete(view)
      view.signal.removeEventListener('abort', unregister)
    }
    view.signal.addEventListener('abort', unregister, { once: true })
    const done = proof
      .then(
        (p) => p?.state === 'closed',
        () => false,
      )
      .then((ok) => {
        unregister()
        waiting.delete(done)
        if (!ok) {
          failed = true
          block()
        }
      })
    waiting.add(done)
    return unregister
  }
  return {
    session,
    idle: () => !waiting.size && !failed,
    publish(diff: TrustedDiff): LocalResult {
      return Object.freeze({ taskId, signal, current, diff, register })
    },
    close: () =>
      confirm(async () => {
        await Promise.all([session.close(), ...waiting])
        return failed ? blocked : closed
      }, limits.cleanupMs),
  }
}
