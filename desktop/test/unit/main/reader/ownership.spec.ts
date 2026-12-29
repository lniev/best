import { EventEmitter } from 'node:events'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReaderInstance, Stop } from '../../../../src/main/reader'
import { bindReaderOwner, type ReaderAuthority, type ReaderLease } from '../../../../src/main/reader/ownership'
import { deferred } from '../../../../src/main/reader/transport'
import { input, limits, turn } from './reader.fixture'

const closed = { state: 'closed' } as const
const blocked = { state: 'blocked' } as const
const ids = { taskId: 'task', requestId: 'request' }

function setup(scope = {}, options: Partial<ReaderAuthority> = {}) {
  const login = new AbortController()
  const view = new AbortController()
  const auth = {
    signal: login.signal,
    current: () => true,
    accepts: () => true,
    cleanupMs: 300,
    ...options,
  }
  const owner = bindReaderOwner(scope, auth)
  const discard = vi.fn(async (): Promise<Stop> => closed)
  return { login, view, scope, auth, owner, discard }
}

// A newly delivered channel without a B2 owner. No actual process is created.
function channel() {
  const writes: string[] = []
  const child = Object.assign(new EventEmitter(), {
    stdin: new Writable({
      write(chunk, _, cb) {
        writes.push(chunk.toString())
        cb()
      },
    }),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null,
    pid: 7,
    kill: vi.fn(() => true),
  })
  const cleanup = vi.fn(async (): Promise<Stop> => closed)
  const runtime = new AbortController()
  const instance: ReaderInstance = {
    child: child as unknown as ChildProcessWithoutNullStreams,
    limits,
    version: '1',
    signal: runtime.signal,
    current: () => true,
    cleanup,
  }
  const id = () => writes[0].trim().split(' ')[2]
  const task = () => writes[1].trim().split(' ')[2]
  function answer(version = '1') {
    child.stdout.write('READY 1 ' + id() + ' reader.compare ' + version + '\n')
  }
  function finish(code = 0) {
    child.exitCode = code
    child.emit('exit', code, null)
    child.stdout.end()
    child.stderr.end()
    child.emit('close', code, null)
  }
  return { child, instance, writes, runtime, cleanup, answer, finish, id, task }
}

async function prepared() {
  const f = setup()
  const owner = f.owner!
  const attempt = owner.prepare(f.view.signal, f.discard)!
  const ch = channel()
  expect(attempt.adopt(ch.instance)).toBe(true)
  ch.answer()
  expect(await attempt.ready).toBe(true)
  const bytes = input('same', 'same')
  const lease: ReaderLease<number> = {
    input: vi.fn(() => bytes),
    project: vi.fn((value) => value.spans.length),
    release: vi.fn(async () => closed),
  }
  return { ...f, owner, attempt, ch, lease, bytes }
}

afterEach(() => vi.useRealTimers())

describe('trusted reader ownership', () => {
  it('rejects absent and invalid trust, including a throwing or reentrant authority', async () => {
    expect(bindReaderOwner({}, null)).toBeUndefined()
    expect(setup({}, { cleanupMs: 0 }).owner).toBeUndefined()
    const f = setup(
      {},
      {
        current: () => {
          expect(f.owner!.prepare(f.view.signal, f.discard)).toBeUndefined()
          throw Error('unavailable')
        },
      },
    )
    expect(f.owner!.prepare(f.view.signal, f.discard)).toBeUndefined()
    expect(f.discard).not.toHaveBeenCalled()
    expect(await f.owner!.drain('logout')).toEqual(closed)
  })

  it('locks before approval, shares a single scope and only rebinds after a proven drain', async () => {
    const f = setup()
    const owner = f.owner!
    const proof = deferred<Stop>()
    f.discard.mockReturnValue(proof.promise)
    const attempt = owner.prepare(f.view.signal, f.discard)!
    expect(bindReaderOwner(f.scope, f.auth)).toBe(owner)
    expect(setup(f.scope).owner).toBeUndefined()
    expect(owner.prepare(f.view.signal, f.discard)).toBeUndefined()
    const other = setup()
    expect(other.owner!.prepare(other.view.signal, other.discard)).toBeDefined()
    const draining = owner.drain('disable')
    expect(owner.drain('quit')).toBe(draining)
    const done = vi.fn()
    void draining.then(done)
    expect(attempt.signal.aborted).toBe(true)
    expect(await attempt.ready).toBe(false)
    expect(attempt.adopt(channel().instance)).toBe(false)
    await turn()
    expect(done).not.toHaveBeenCalled()
    expect(f.discard).toHaveBeenCalledOnce()
    expect(setup(f.scope).owner).toBeUndefined()
    expect(other.discard).not.toHaveBeenCalled()
    proof.resolve(closed)
    expect(await draining).toEqual(closed)
    expect(owner.prepare(f.view.signal, f.discard)).toBeUndefined()
    expect(bindReaderOwner(f.scope, f.auth)).toBeUndefined()
    expect(setup(f.scope).owner).toBeDefined()
    expect(await other.owner!.drain('quit')).toEqual(closed)
  })

  it.each(['reject', 'invalid', 'revoke'])('assigns refused handoff to the preparer once on %s', async (mode) => {
    const f = setup(
      {},
      {
        accepts: () => {
          if (mode === 'revoke') f.login.abort()
          return mode !== 'reject'
        },
      },
    )
    const ch = channel()
    if (mode === 'invalid') ch.child.pid = 0
    const attempt = f.owner!.prepare(f.view.signal, f.discard)!
    expect(attempt.adopt(ch.instance)).toBe(false)
    expect(attempt.adopt(ch.instance)).toBe(false)
    expect(await attempt.cancel()).toEqual(closed)
    expect(f.discard).toHaveBeenCalledOnce()
    expect(ch.cleanup).not.toHaveBeenCalled()
    expect(ch.writes).toEqual([])
  })

  it('retains the transferred child if revocation occurs inside B2 adoption', async () => {
    const f = setup()
    const attempt = f.owner!.prepare(f.view.signal, f.discard)!
    const ch = channel()
    expect(
      attempt.adopt({
        ...ch.instance,
        current: () => {
          f.login.abort()
          return true
        },
      }),
    ).toBe(true)
    expect(ch.writes).toEqual([])
    ch.finish(1)
    expect(await f.owner!.drain('revoke')).toEqual(closed)
    expect(ch.cleanup).toHaveBeenCalledOnce()
    expect(f.discard).not.toHaveBeenCalled()
  })

  it('waits for B2 on readiness failure and refuses duplicate adoption', async () => {
    const f = setup()
    const attempt = f.owner!.prepare(f.view.signal, f.discard)!
    const ch = channel()
    expect(attempt.adopt(ch.instance)).toBe(true)
    expect(attempt.adopt(ch.instance)).toBe(false)
    ch.answer('wrong')
    expect(await attempt.ready).toBe(false)
    expect(f.owner!.prepare(f.view.signal, f.discard)).toBeUndefined()
    ch.finish()
    expect(await attempt.closed).toEqual(closed)
    expect(ch.cleanup).toHaveBeenCalledOnce()
    expect(f.discard).not.toHaveBeenCalled()
    expect(ch.writes).toHaveLength(1)
    const next = f.owner!.prepare(f.view.signal, f.discard)!
    expect(next.adopt(ch.instance)).toBe(false)
    expect(await next.closed).toEqual(closed)
    expect(f.discard).toHaveBeenCalledOnce()
  })

  it.each(['timeout', 'reject', 'blocked'])(
    'keeps a permanent fence on unproven preparation cleanup %s',
    async (mode) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const f = setup()
      const proof = deferred<Stop>()
      f.discard.mockImplementation(async () => {
        if (mode === 'reject') throw Error('unconfirmed')
        if (mode === 'blocked') return blocked
        return proof.promise
      })
      const attempt = f.owner!.prepare(f.view.signal, f.discard)!
      f.view.abort()
      await vi.advanceTimersByTimeAsync(f.auth.cleanupMs)
      expect(await attempt.closed).toEqual(blocked)
      expect(await f.owner!.drain('quit')).toEqual(blocked)
      proof.resolve(closed)
      await turn()
      expect(attempt.adopt(channel().instance)).toBe(false)
      expect(setup(f.scope).owner).toBeUndefined()
    },
  )
})

describe('reader admission and file lease', () => {
  it('defers page cancellation to the store and waits for both cleanup proofs on rollback', async () => {
    const f = await prepared()
    const proof = deferred<Stop>()
    vi.mocked(f.lease.release).mockReturnValue(proof.promise)
    const reservation = f.attempt.reserve(ids, f.lease)!
    expect(f.attempt.reserve(ids, f.lease)).toBeUndefined()
    f.view.abort()
    await turn()
    expect(f.lease.release).not.toHaveBeenCalled()
    expect(f.ch.child.kill).not.toHaveBeenCalled()
    const rollback = reservation.rollback()
    expect(reservation.rollback()).toBe(rollback)
    expect(() => reservation.commit(ids)).toThrow()
    expect(f.lease.release).not.toHaveBeenCalled()
    f.ch.finish()
    await turn()
    expect(f.lease.release).toHaveBeenCalledOnce()
    const drained = vi.fn()
    void rollback.then(drained)
    expect(drained).not.toHaveBeenCalled()
    expect(f.owner.prepare(new AbortController().signal, f.discard)).toBeUndefined()
    proof.resolve(closed)
    await rollback
    expect(drained).toHaveBeenCalledOnce()
    expect(f.lease.input).not.toHaveBeenCalled()
  })

  it('does not release a reserved input on process loss while persistence is uncertain', async () => {
    const f = await prepared()
    const reservation = f.attempt.reserve(ids, f.lease)!
    f.ch.finish(3)
    await turn()
    expect(reservation.current()).toBe(false)
    expect(f.lease.release).not.toHaveBeenCalled()
    expect(await f.owner.drain('fault')).toEqual(closed)
    expect(f.lease.release).toHaveBeenCalledOnce()
    expect(() => reservation.commit(ids)).toThrow()
  })

  it('rejects mismatched IDs and keeps the registered reservation out of the view lifetime', async () => {
    const f = await prepared()
    const reservation = f.attempt.reserve(ids, f.lease)!
    expect(() => reservation.commit({ ...ids, taskId: 'other' })).toThrow()
    const job = reservation.commit(ids)
    expect(() => reservation.commit(ids)).toThrow()
    await expect(reservation.rollback()).rejects.toThrow()
    f.view.abort()
    void f.attempt.cancel()
    expect(f.ch.child.kill).not.toHaveBeenCalled()
    const result = job.execute(f.bytes)
    const again = job.execute(f.bytes)
    await turn()
    f.ch.child.stdout.write('RESULT ' + f.ch.id() + ' ' + f.ch.task() + ' 1 0\n')
    f.ch.finish()
    expect(await result).toEqual({ state: 'ok', value: 0 })
    expect(await again).toEqual({ state: 'interrupted', cleanup: closed })
    expect(f.lease.project).toHaveBeenCalledOnce()
    expect(f.lease.release).toHaveBeenCalledOnce()
    expect(f.lease.input).toHaveBeenCalledOnce()
    expect(f.ch.writes).toHaveLength(4)
  })

  it('stops a committed job before dispatch and waits for its process and input', async () => {
    const f = await prepared()
    const job = f.attempt.reserve(ids, f.lease)!.commit(ids)
    const drain = f.owner.drain('uninstall')
    expect(f.owner.prepare(f.view.signal, f.discard)).toBeUndefined()
    expect(f.lease.release).not.toHaveBeenCalled()
    f.ch.finish()
    expect(await drain).toEqual(closed)
    expect(await job.execute(f.bytes)).toEqual({ state: 'interrupted', cleanup: closed })
    expect(f.ch.writes).toHaveLength(1)
    expect(f.lease.release).toHaveBeenCalledOnce()
  })

  it('never turns a shutdown or an unacknowledged cancellation into stopped', async () => {
    for (const reason of ['quit', 'cancel'] as const) {
      const f = await prepared()
      const job = f.attempt.reserve(ids, f.lease)!.commit(ids)
      const result = job.execute(f.bytes)
      await turn()
      const proof = job.stop(reason)
      f.ch.finish(9)
      expect(await proof).toEqual(closed)
      expect(await result).toEqual({ state: 'interrupted', cleanup: closed })
      expect(f.lease.release).toHaveBeenCalledOnce()
    }
  })

  it('drops a late result on a fence triggered by the cleanup receipt', async () => {
    const f = await prepared()
    const job = f.attempt.reserve(ids, f.lease)!.commit(ids)
    const result = job.execute(f.bytes)
    const drain = f.attempt.closed.then(() => f.owner.drain('quit'))
    await turn()
    f.ch.child.stdout.write('RESULT ' + f.ch.id() + ' ' + f.ch.task() + ' 1 0\n')
    f.ch.finish()
    expect(await drain).toEqual(closed)
    expect(await result).toEqual({ state: 'interrupted', cleanup: closed })
    expect(f.lease.release).toHaveBeenCalledOnce()
  })

  it('preserves an acknowledged cancellation only after file cleanup', async () => {
    const f = await prepared()
    const job = f.attempt.reserve(ids, f.lease)!.commit(ids)
    const result = job.execute(f.bytes)
    await turn()
    const stop = job.stop('cancel')
    expect(job.stop('cancel')).toBe(stop)
    f.ch.child.stdout.write('STOPPED ' + f.ch.id() + ' ' + f.ch.task() + ' 1\n')
    f.ch.finish()
    expect(await stop).toEqual(closed)
    expect(await result).toEqual({ state: 'stopped' })
    expect(f.lease.release).toHaveBeenCalledOnce()
    expect(f.lease.project).not.toHaveBeenCalled()
  })

  it('fences the same owner when B2 loses cleanup proof', async () => {
    const f = await prepared()
    f.ch.cleanup.mockResolvedValue(blocked)
    const job = f.attempt.reserve(ids, f.lease)!.commit(ids)
    const waiting = f.owner.drain('quit')
    f.ch.finish()
    expect(await waiting).toEqual(blocked)
    expect(await job.stop('fault')).toEqual(blocked)
    expect(setup(f.scope).owner).toBeUndefined()
    expect(f.lease.release).toHaveBeenCalledOnce()
  })

  it('retains a permanent fence when the process closed but the input did not', async () => {
    const f = await prepared()
    vi.mocked(f.lease.release).mockResolvedValue(blocked)
    const reservation = f.attempt.reserve(ids, f.lease)!
    const failed = reservation.rollback()
    f.ch.finish()
    await expect(failed).rejects.toThrow()
    expect(await f.owner.drain('logout')).toEqual(blocked)
    expect(setup(f.scope).owner).toBeUndefined()
    expect(f.ch.cleanup).toHaveBeenCalledOnce()
    expect(f.lease.release).toHaveBeenCalledOnce()
  })
})
