import { afterEach, describe, expect, it, vi } from 'vitest'
import { createReaderSlot, type Stop } from '../../../../src/main/reader'
import { deferred } from '../../../../src/main/reader/transport'
import { fixture, input, limits, turn } from './reader.fixture'

const closed = { state: 'closed' } as const
const blocked = { state: 'blocked' } as const
const interrupted = { state: 'interrupted', cleanup: closed }
const success = { state: 'ok', value: { changed: false, spans: [] } }
const same = () => input('文', '文')
const fakeTime = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
afterEach(() => {
  vi.useRealTimers()
})

describe('reader handoff', () => {
  it('binds fresh aliases, transfers two binary inputs once and waits for exact exit and cleanup', async () => {
    const proof = deferred<Stop>()
    const release = vi.fn(() => proof.promise)
    const f = fixture({ cleanup: release })
    expect(f.slot.available()).toBe(false)
    expect(f.slot.adopt(f.instance)).toBeUndefined()
    expect(createReaderSlot().adopt(f.instance)).toBeUndefined()
    for (const byte of Buffer.from(f.readyLine())) f.child.stdout.write(Buffer.from([byte]))
    expect(await f.session.ready).toBe(true)
    const first = input('a\n\0', 'b文')
    const result = f.session.run(first)
    const duplicate = f.session.run(input('not sent', 'other'))
    await turn()
    expect(f.task()).toMatch(/^[0-9a-f]{32}$/)
    expect(f.id()).not.toBe(f.task())
    expect(f.writes[1].toString()).toBe('RUN ' + f.id() + ' ' + f.task() + ' 3 4\n')
    expect(f.writes.slice(2)).toEqual(first.pair)
    const frames = ['PROGRESS @ # 1 1 2', 'SPAN @ # 2 0 3 0 4', 'PROGRESS @ # 3 2 2', 'RESULT @ # 4 1']
    const output = Buffer.from(frames.map(f.report).join(''))
    f.child.stdout.write(output.subarray(0, 2))
    f.child.stdout.write(output.subarray(2))
    await turn()
    const delivered = vi.fn()
    void result.then(delivered)
    expect(first.checkpoint).toHaveBeenCalledTimes(2)
    f.exit()
    await turn()
    expect(release).not.toHaveBeenCalled()
    f.close()
    await turn()
    expect(release).toHaveBeenCalledTimes(1)
    expect(delivered).not.toHaveBeenCalled()
    expect(f.slot.available()).toBe(false)
    proof.resolve(closed)
    await expect(result).resolves.toEqual({
      state: 'ok',
      value: { changed: true, spans: [{ leftStart: 0, leftEnd: 3, rightStart: 0, rightEnd: 4 }] },
    })
    await expect(duplicate).resolves.toEqual(interrupted)
    expect(f.slot.available()).toBe(true)
    expect(f.slot.adopt(f.instance)).toBeUndefined()
    expect(f.writes).toHaveLength(4)
  })

  it.each(['wrong version', 'wrong instance', 'extra field', 'duplicate', 'suffix'])(
    'rejects %s at READY',
    async (mode) => {
      const f = fixture()
      const ready = f.readyLine()
      const line =
        mode === 'wrong version'
          ? ready.replace('1.0', 'other')
          : mode === 'wrong instance'
            ? ready.replace(f.id(), 'old')
            : mode === 'extra field'
              ? ready.trim() + ' hello\n'
              : mode === 'duplicate'
                ? ready + ready
                : ready + 'x'
      f.child.stdout.write(line)
      await turn()
      expect(await f.session.ready).toBe(false)
      expect(f.child.kill).toHaveBeenCalledWith('SIGTERM')
      f.finish(null, 'SIGTERM')
      await expect(f.session.run(same())).resolves.toEqual(interrupted)
      expect(f.writes).toHaveLength(1)
    },
  )

  it('consumes invalid or expired handoffs without sending even HELLO', async () => {
    for (const options of [
      { version: 'bad\n' },
      { current: () => false },
      { limits: { ...limits, outputBytes: NaN } },
    ]) {
      const f = fixture(options)
      expect(await f.session.ready).toBe(false)
      expect(f.writes).toHaveLength(0)
      f.finish(null, 'SIGTERM')
      expect(await f.session.closed).toEqual(closed)
    }
  })

  it('waits for HELLO to flush before publishing READY', async () => {
    const f = fixture({}, 1, true)
    const called = vi.fn()
    void f.session.ready.then(called)
    f.child.stdout.write(f.readyLine())
    await turn()
    expect(called).not.toHaveBeenCalled()
    f.pending.shift()!()
    expect(await f.session.ready).toBe(true)
    void f.session.stop('idle')
    f.finish(null, 'SIGTERM')
    expect(await f.session.closed).toEqual(closed)
  })

  it('rejects overflow and a pre-aborted execution before RUN', async () => {
    for (const args of [input('x'.repeat(limits.inputBytes), '1'), { ...same(), signal: AbortSignal.abort() }]) {
      const f = fixture()
      await f.ready()
      const result = f.session.run(args)
      await turn()
      expect(f.writes).toHaveLength(1)
      f.finish(null, 'SIGTERM')
      await expect(result).resolves.toEqual(interrupted)
    }
  })

  it('writes bounded fragments under real Writable backpressure and snapshots source bytes', async () => {
    const f = fixture({}, 1)
    await f.ready()
    f.slow()
    const args = input('a'.repeat(20000), 'b')
    const result = f.session.run(args)
    args.pair[0].fill(0)
    await turn()
    expect(f.writes).toHaveLength(2)
    for (const size of [16384, 3616, 1]) {
      f.pending.shift()!()
      await turn()
      expect(f.writes.at(-1)).toHaveLength(size)
      expect(f.pending).toHaveLength(1)
    }
    expect(f.writes[2][0]).toBe(97)
    f.pending.shift()!()
    await turn()
    f.send('SPAN @ # 1 0 20000 0 1')
    f.send('RESULT @ # 2 1')
    f.finish()
    expect((await result).state).toBe('ok')
    expect(f.child.stdin.listenerCount('drain')).toBe(0)
  })

  it('fences reentrant run during the authority check and stops before the next write on revocation', async () => {
    let onCheck: (() => void) | undefined
    let granted = true
    const f = fixture(
      {
        current: () => {
          onCheck?.()
          return granted
        },
      },
      1,
    )
    await f.ready()
    f.slow()
    onCheck = () => {
      onCheck = undefined
      void f.session.run(input('again', 'again'))
    }
    const result = f.session.run(same())
    expect(f.writes).toHaveLength(2)
    granted = false
    f.pending.shift()!()
    await turn()
    f.finish(null, 'SIGTERM')
    expect(await result).toEqual(interrupted)
    expect(f.writes).toHaveLength(2)
  })

  it('fails closed on an early response during a pending write', async () => {
    const f = fixture({}, 1)
    await f.ready()
    f.slow()
    const result = f.session.run(same())
    f.send('RESULT @ # 1 0')
    await turn()
    f.finish(null, 'SIGTERM')
    expect(await result).toEqual(interrupted)
    expect(f.writes).toHaveLength(2)
  })
})

describe('reader decisions', () => {
  it.each([
    'tail',
    'partial',
    'bad exit',
    'stderr',
    'stdout',
    'lost diagnostics',
    'channel error',
    'late revoke',
    'callback',
  ])('discards candidate output on %s', async (mode) => {
    const f = fixture()
    await f.ready()
    const args = same()
    if (mode === 'callback')
      args.checkpoint = async () => {
        throw Error('private sample')
      }
    const result = f.session.run(args)
    await turn()
    if (mode === 'partial') f.child.stdout.write(f.report('RESULT @ # 1 0').trim())
    else {
      f.send('PROGRESS @ # 1 1 1')
      f.send('RESULT @ # 2 0')
    }
    if (mode === 'tail') f.child.stdout.write('x')
    if (mode === 'stderr') f.child.stderr.write('x'.repeat(101))
    if (mode === 'stdout') f.child.stdout.write('x'.repeat(4097))
    if (mode === 'lost diagnostics') f.child.stderr.destroy()
    if (mode === 'channel error') f.child.emit('error', Error('private sample'))
    if (mode === 'late revoke') f.authority.abort()
    f.finish(mode === 'bad exit' ? 7 : 0)
    await expect(result).resolves.toEqual(interrupted)
    expect(f.cleanup).toHaveBeenCalledOnce()
  })

  it('returns only a protocol cause on a clean ERROR', async () => {
    const f = fixture()
    await f.ready()
    const result = f.session.run(same())
    await turn()
    f.send('ERROR @ # 1 invalid')
    f.finish()
    expect(await result).toEqual({ state: 'failed', cause: 'invalid' })
  })

  it('serializes stalled checkpoints and reports equal files only after the last callback', async () => {
    const f = fixture()
    await f.ready()
    const wait = deferred<void>()
    const args = same()
    args.checkpoint = vi.fn(() => wait.promise)
    const result = f.session.run(args)
    await turn()
    f.send('PROGRESS @ # 1 1 2')
    f.send('PROGRESS @ # 2 2 2')
    f.send('RESULT @ # 3 0')
    f.finish()
    await turn()
    expect(args.checkpoint).toHaveBeenCalledTimes(1)
    expect(f.cleanup).not.toHaveBeenCalled()
    wait.resolve()
    await expect(result).resolves.toEqual(success)
    expect(args.checkpoint).toHaveBeenCalledTimes(2)
  })
})

describe('bounded reader retirement', () => {
  it('coalesces stops, ignores pending progress and requires exit after STOPPED', async () => {
    const f = fixture()
    await f.ready()
    const waiting = deferred<void>()
    const args = { ...same(), checkpoint: vi.fn(() => waiting.promise) }
    const result = f.session.run(args)
    await turn()
    f.send('PROGRESS @ # 1 1 2')
    await turn()
    const stop = f.session.stop('cancel')
    expect(stop).toBe(f.session.stop('cancel'))
    expect(f.writes.at(-1)?.toString()).toBe('CANCEL ' + f.id() + ' ' + f.task() + '\n')
    f.send('STOPPED @ # 2')
    await turn()
    expect(f.slot.available()).toBe(false)
    expect(f.cleanup).not.toHaveBeenCalled()
    f.finish()
    expect(await stop).toEqual(closed)
    expect(await result).toEqual({ state: 'stopped' })
    waiting.resolve()
    expect(f.cleanup).toHaveBeenCalledOnce()
  })

  it('stops a partial input without adding a CANCEL payload', async () => {
    const f = fixture({}, 1)
    await f.ready()
    f.slow()
    const result = f.session.run(same())
    f.pending.shift()!()
    await turn()
    const stop = f.session.stop('cancel')
    expect(f.writes).toHaveLength(3)
    expect(f.child.kill).toHaveBeenCalledWith('SIGTERM')
    f.finish(null, 'SIGTERM')
    expect(await stop).toEqual(closed)
    expect(await result).toEqual({ state: 'stopped' })
    f.pending.shift()!()
    await turn()
    expect(f.writes).toHaveLength(3)
  })

  it('discards a result revoked during a reentrant cleanup', async () => {
    let reenter!: () => void
    const f = fixture({
      cleanup: async () => {
        reenter()
        return closed
      },
    })
    reenter = () => {
      void f.session.stop('revoke')
    }
    await f.ready()
    const result = f.session.run(same())
    await turn()
    f.send('RESULT @ # 1 0')
    f.finish()
    expect(await result).toEqual(interrupted)
    expect(f.slot.available()).toBe(true)
  })

  it('does not infer a cooperative stop from a crash', async () => {
    const f = fixture()
    await f.ready()
    const result = f.session.run(same())
    await turn()
    void f.session.stop('cancel')
    f.send('STOPPED @ # 1')
    f.finish(2)
    expect(await result).toEqual(interrupted)
  })

  it.each(['ready', 'idle', 'run'])('times out in %s without replay', async (stage) => {
    fakeTime()
    const f = fixture()
    if (stage !== 'ready') await f.ready()
    const running = stage === 'run' ? f.session.run(same()) : undefined
    await vi.advanceTimersByTimeAsync(stage === 'run' ? limits.runMs : limits.readyMs)
    expect(f.child.kill).toHaveBeenCalledWith('SIGTERM')
    f.finish(null, 'SIGTERM')
    expect(await f.session.closed).toEqual(closed)
    if (running) expect(await running).toEqual(interrupted)
    expect(f.writes.length).toBeLessThanOrEqual(4)
  })

  it('escalates a stalled cancel and never reopens on late exit', async () => {
    fakeTime()
    const f = fixture()
    await f.ready()
    const result = f.session.run(same())
    await turn()
    const stop = f.session.stop('cancel')
    await vi.advanceTimersByTimeAsync(limits.stopMs * 3)
    expect(f.child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']])
    expect(await stop).toEqual(blocked)
    expect(await result).toEqual({ state: 'interrupted', cleanup: blocked })
    expect(f.cleanup).not.toHaveBeenCalled()
    f.finish(null, 'SIGKILL')
    await turn()
    expect(f.cleanup).toHaveBeenCalledOnce()
    expect(f.slot.available()).toBe(false)
  })

  it.each(['stuck', 'reject', 'blocked', 'mismatch', 'no exit'])(
    'keeps a permanent fence for %s cleanup',
    async (mode) => {
      fakeTime()
      const proof = deferred<Stop>()
      const f = fixture({
        cleanup: async () => {
          if (mode === 'reject') throw Error('private sample')
          return proof.promise
        },
      })
      await f.ready()
      const result = f.session.run(same())
      await turn()
      f.send('RESULT @ # 1 0')
      if (mode !== 'no exit') f.exit()
      if (mode === 'mismatch') f.child.exitCode = 4
      f.close()
      await turn()
      if (mode === 'blocked') proof.resolve(blocked)
      await vi.advanceTimersByTimeAsync(limits.runMs + limits.stopMs * 3)
      expect(await result).toEqual({ state: 'interrupted', cleanup: blocked })
      expect(f.slot.available()).toBe(false)
      proof.resolve(closed)
      await turn()
      expect(f.slot.available()).toBe(false)
    },
  )
})
