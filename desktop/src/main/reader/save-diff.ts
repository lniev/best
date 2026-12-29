import { createHash } from 'node:crypto'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { types } from 'node:util'
import type { Stop } from './index'
import type { DiffCursor, DiffSession, TrustedDiff } from './projection'

export type SaveIdentity = Readonly<{ device: bigint; inode: bigint }>
export type SaveRequest = Readonly<{
  result: TrustedDiff
  session: DiffSession
  originals: readonly [SaveIdentity, SaveIdentity]
}>
export type SaveTarget = Readonly<{ existing: SaveIdentity | null }>
export type Publication = 'committed' | 'unchanged' | 'unknown'

// Private capability for one system selection, one user gesture and one
// original pair. All resources, including partially opened ones, belong
// to the native owner until release. No path or file descriptor crosses it.
export type NativeSave = {
  select(): Promise<SaveTarget | null>
  confirm(target: SaveTarget): Promise<object | null>
  current(target: SaveTarget, approval: object | null): boolean
  stage(target: SaveTarget, approval: object | null): Promise<void>
  write(bytes: Uint8Array, position: number): Promise<number>
  seal(byteLength: number, sha256: string): Promise<void>
  publish(target: SaveTarget, approval: object | null, authorize: () => boolean): Publication
  release(publication: Publication): Promise<Stop>
}

export type SaveAuthority = {
  current(request: SaveRequest): boolean
  claim(request: SaveRequest): NativeSave | null
  block(request: SaveRequest): void
}

export type SaveOutcome = Readonly<{
  state: 'saved' | 'cancelled' | 'refused' | 'failed' | 'unknown'
  cleanup: Stop
}>

const closed = Object.freeze({ state: 'closed' } as const)
const blocked = Object.freeze({ state: 'blocked' } as const)
const refused = Object.freeze({ state: 'refused', cleanup: closed } as const)
const cancelled = Symbol()
const denied = Symbol()
const sessions = new WeakSet<DiffSession>()
const transactions = new WeakSet<NativeSave>()
const targets = new WeakSet<SaveTarget>()
const approvals = new WeakSet<object>()
const active = new WeakSet<TrustedDiff>()
const fenced = new WeakSet<TrustedDiff>()

// Structural checks only reject invalid input. The trusted registry and
// native owner must independently authenticate each object by identity.
function record(value: object, keys: string[]) {
  if (!value || typeof value !== 'object' || types.isProxy(value) || !Object.isFrozen(value)) return false
  if (Reflect.ownKeys(value).length !== keys.length) return false
  return keys.every((key) => {
    const field = Object.getOwnPropertyDescriptor(value, key)
    return field && 'value' in field
  })
}

function valid(file: SaveIdentity) {
  return (
    record(file, ['device', 'inode']) &&
    typeof file.device === 'bigint' &&
    file.device >= 0n &&
    typeof file.inode === 'bigint' &&
    file.inode > 0n
  )
}

function same(a: SaveIdentity, b: SaveIdentity) {
  return a.device === b.device && a.inode === b.inode
}

function eligible(request: SaveRequest) {
  if (!record(request, ['result', 'session', 'originals'])) return false
  const { result, session, originals } = request
  return (
    record(result, ['page', 'save']) &&
    typeof result.save === 'function' &&
    typeof result.page === 'function' &&
    record(session, ['signal']) &&
    session.signal instanceof AbortSignal &&
    !session.signal.aborted &&
    Array.isArray(originals) &&
    record(originals, ['0', '1', 'length']) &&
    valid(originals[0]) &&
    valid(originals[1]) &&
    !same(originals[0], originals[1])
  )
}

function protect(request: SaveRequest, target: SaveTarget) {
  if (!record(target, ['existing']) || targets.has(target)) throw denied
  targets.add(target)
  const existing = target.existing
  if (existing !== null && (!valid(existing) || request.originals.some((file) => same(file, existing)))) throw denied
}

// X8 yields for every pull. Only retain one encoded chunk, and wait for
// every actual write before releasing it or fetching another cursor.
async function stageText(request: SaveRequest, native: NativeSave, guard: () => void) {
  const digest = createHash('sha256')
  const seen = new WeakSet<DiffCursor>()
  let cursor: DiffCursor | undefined
  let position = 0
  let shortWrites = 0
  do {
    guard()
    const chunk = await request.result.save(request.session, cursor)
    guard()
    if (typeof chunk.text !== 'string' || !chunk.text.length || /[\ud800-\udfff]/u.test(chunk.text)) throw denied
    if (chunk.next !== null) {
      if (!chunk.next || typeof chunk.next !== 'object' || seen.has(chunk.next)) throw denied
      seen.add(chunk.next)
    }
    const bytes = Buffer.alloc(Buffer.byteLength(chunk.text, 'utf8'))
    try {
      if (bytes.write(chunk.text, 'utf8') !== bytes.length) throw denied
      digest.update(bytes)
      for (let offset = 0; offset < bytes.length;) {
        guard()
        const n = await native.write(bytes.subarray(offset), position)
        guard()
        if (!Number.isSafeInteger(n) || n < 1 || n > bytes.length - offset || !Number.isSafeInteger(position + n))
          throw new Error()
        offset += n
        position += n
        if (offset < bytes.length && ++shortWrites % 32 === 0) await nextTurn()
      }
    } finally {
      bytes.fill(0)
    }
    cursor = chunk.next ?? undefined
  } while (cursor)
  guard()
  await native.seal(position, digest.digest('hex'))
  guard()
}

async function run(request: SaveRequest, authority: SaveAuthority, native: NativeSave): Promise<SaveOutcome> {
  const { signal } = request.session
  let state: SaveOutcome['state'] = 'failed'
  let publication: Publication = 'unchanged'
  let cleanup: Stop = blocked
  const authorize = () => {
    if (signal.aborted) throw cancelled
    if (authority.current(request) !== true) throw denied
    if (signal.aborted) throw cancelled
  }
  try {
    authorize()
    const target = await native.select()
    authorize()
    if (target === null) throw cancelled
    protect(request, target)
    let approval: object | null = null
    const guard = () => {
      authorize()
      if (native.current(target, approval) !== true) throw denied
      authorize()
    }
    guard()
    if (target.existing !== null) {
      approval = await native.confirm(target)
      authorize()
      if (approval === null) throw cancelled
      if (!approval || typeof approval !== 'object' || approvals.has(approval)) throw denied
      approvals.add(approval)
      guard()
    }
    await native.stage(target, approval)
    guard()
    await stageText(request, native, guard)

    // The bridge must protect the directory, exact source and destination
    // generations and call this once inside its synchronous commit section.
    // Do not infer rollback from an exception, or undo a known publication.
    let open = true,
      attempts = 0,
      allowed = false
    let receipt: Publication
    guard()
    publication = 'unknown'
    try {
      receipt = native.publish(target, approval, () => {
        if (!open || ++attempts !== 1) return false
        try {
          authorize()
          allowed = true
          return true
        } catch {
          return false
        }
      })
    } finally {
      open = false
    }
    if (receipt === 'committed' && allowed && attempts === 1) {
      publication = 'committed'
      state = 'saved'
    } else if (receipt === 'unchanged') {
      publication = 'unchanged'
      state = signal.aborted ? 'cancelled' : 'refused'
    }
  } catch (error) {
    state = error === cancelled || signal.aborted ? 'cancelled' : error === denied ? 'refused' : 'failed'
  }
  function fence() {
    fenced.add(request.result)
    try {
      authority.block(request)
    } catch {
      // Keep the local fence even when the host cannot record its own.
    }
  }
  if (publication === 'unknown') {
    state = 'unknown'
    // Fence before any asynchronous cleanup so no other result in this
    // scope can start a write while the native owner is reconciling it.
    fence()
  }
  try {
    if ((await native.release(publication)).state === 'closed' && publication !== 'unknown') cleanup = closed
  } catch {
    // A failed release never changes whether the user's file was published.
  }
  if (cleanup === blocked && publication !== 'unknown') fence()
  return Object.freeze({ state, cleanup })
}

export async function saveDiff(request: SaveRequest, authority: SaveAuthority | null): Promise<SaveOutcome> {
  if (
    !authority ||
    typeof authority.current !== 'function' ||
    typeof authority.claim !== 'function' ||
    typeof authority.block !== 'function' ||
    !eligible(request) ||
    sessions.has(request.session)
  )
    return refused
  sessions.add(request.session)
  const { result } = request
  if (active.has(result) || fenced.has(result)) return refused
  active.add(result)
  try {
    if (authority.current(request) !== true || request.session.signal.aborted) return refused
    const native = authority.claim(request)
    if (!native || typeof native !== 'object' || transactions.has(native)) return refused
    transactions.add(native)
    return await run(request, authority, native)
  } catch {
    return refused
  } finally {
    active.delete(result)
  }
}
