import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { constants, lstatSync } from 'node:fs'
import { chmod, mkdtemp, open, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { pluginSdkIdSchema } from '@best/contracts'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { ReaderInstance, ReaderRun, Stop } from '../../../../src/main/reader'
import { bindReaderOwner } from '../../../../src/main/reader/ownership'
import {
  bindPairSelection,
  type Files,
  type NativePair,
  type PairAuthority,
  type PairPolicy,
} from '../../../../src/main/reader/selection'
import { deferred } from '../../../../src/main/reader/transport'
import { limits, turn } from './reader.fixture'

const closed = { state: 'closed' } as const
const blocked = { state: 'blocked' } as const
const ids = { taskId: 'task', requestId: 'request' }

// Exercise the real B3 reservation and B2 transport with an in-memory peer.
function peer() {
  const writes: Buffer[] = []
  const child = Object.assign(new EventEmitter(), {
    pid: 1,
    exitCode: null as number | null,
    signalCode: null,
    stdin: new Writable({
      write(bytes, _, done) {
        writes.push(Buffer.from(bytes))
        done()
      },
    }),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: () => {
      queueMicrotask(() => finish(1))
      return true
    },
  })
  function finish(code: number) {
    if (child.exitCode !== null) return
    child.exitCode = code
    child.emit('exit', code, null)
    child.stdout.end()
    child.stderr.end()
    child.emit('close', code, null)
  }
  const instance: ReaderInstance = {
    child: child as unknown as ChildProcessWithoutNullStreams,
    limits,
    version: '1',
    signal: new AbortController().signal,
    current: () => true,
    cleanup: async () => closed,
  }
  const id = () => writes[0].toString().split(' ')[2].trim()
  function ready() {
    child.stdout.write('READY 1 ' + id() + ' reader.compare 1\n')
  }
  function respond() {
    const key = id() + ' ' + writes[1].toString().split(' ')[2]
    child.stdout.write('SPAN ' + key + ' 1 0 4 0 5\nRESULT ' + key + ' 2 1\n')
    finish(0)
  }
  return { writes, instance, ready, respond }
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'best-pair-'))
  const left = join(dir, 'a')
  const right = join(dir, 'b')
  const moved = join(dir, 'moved')
  let files: Files | undefined
  onTestFinished(async () => {
    await Promise.all(files?.map((file) => file.close()) ?? [])
    await rm(dir, { recursive: true })
    vi.restoreAllMocks()
  })
  await writeFile(left, 'left')
  await writeFile(right, 'right')
  const names = [left, right]
  const chosen = names.map((name) => lstatSync(name, { bigint: true }))
  const opened = deferred<void>()
  // Only a controlled fixture. lstat + O_NOFOLLOW in this private directory
  // does not establish platform authorization or safe production traversal.
  const select = vi.fn<NativePair['select']>(async () => {
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW
    const first = await open(left, flags)
    try {
      files = [first, await open(right, flags)]
      opened.resolve()
      return files
    } catch (error) {
      await first.close()
      throw error
    }
  })
  const current = vi.fn<NativePair['current']>((pair) =>
    names.every((name, i) => {
      const now = lstatSync(name, { bigint: true })
      return pair[i] === files?.[i] && now.isFile() && now.ino === chosen[i].ino && now.dev === chosen[i].dev
    }),
  )
  const release = vi.fn<NativePair['release']>(async () => closed)
  const native = { select, current, release }
  const login = new AbortController()
  const page = new AbortController()
  const pending = new AbortController()
  const view = {}
  const context = { user: 1, login: 2, device: 3, install: 4, revision: 5, epoch: 6 }
  const live = { ...context }
  const reader = peer()
  const owner = bindReaderOwner(
    {},
    {
      signal: login.signal,
      current: () => true,
      accepts: (instance) => instance === reader.instance,
      cleanupMs: 500,
    },
  )!
  const attempt = owner.prepare(page.signal, async () => closed)!
  expect(attempt.adopt(reader.instance)).toBe(true)
  reader.ready()
  expect(await attempt.ready).toBe(true)
  const binding = { context, view, closed: page.signal, authority: login.signal, owner, attempt }
  const block = vi.fn()
  const currentBinding = vi.fn<PairAuthority['current']>(
    (b, action, request) =>
      b.context === context &&
      b.view === view &&
      b.owner === owner &&
      b.attempt === attempt &&
      (Object.keys(context) as (keyof typeof context)[]).every((k) => context[k] === live[k]) &&
      (action === 'select' || (request?.taskId === ids.taskId && request.requestId === ids.requestId)),
  )
  const authority = { current: currentBinding, block }
  let snapshot: ReaderRun['pair'] | undefined
  const policy: PairPolicy<number> = {
    ttlMs: 1000,
    cleanupMs: 300,
    fileBytes: 8,
    inputBytes: 9,
    accepts(pair) {
      snapshot = pair
      return true
    },
    isBoundary: vi.fn(() => true),
    project: vi.fn((evidence, pair) => {
      expect(pair).toBe(snapshot)
      return evidence.spans.length
    }),
  }
  const bind = (options?: Partial<PairPolicy<number>>) =>
    bindPairSelection(binding, authority, native, { ...policy, ...options })!
  function erased() {
    expect(release).toHaveBeenCalledOnce()
    if (files) expect(files.map((file) => file.fd)).toEqual([-1, -1])
    if (snapshot) expect(snapshot.every((bytes) => bytes.every((b) => b === 0))).toBe(true)
  }
  return {
    left,
    right,
    moved,
    bind,
    authority,
    binding,
    policy,
    native,
    view,
    page,
    login,
    live,
    pending,
    attempt,
    reader,
    opened,
    erased,
    handles: () => files!,
  }
}

it('requires a private native session and explicit budgets, format, boundaries and projection', async () => {
  const f = await setup()
  expect(bindPairSelection(f.binding, f.authority, null, f.policy)).toBeUndefined()
  expect(bindPairSelection(f.binding, f.authority, f.native, null)).toBeUndefined()
  for (const key of Object.keys(f.policy)) expect(f.bind({ [key]: undefined })).toBeUndefined()
  expect(f.bind({ inputBytes: Infinity })).toBeUndefined()
  expect(f.bind({ ttlMs: 0 })).toBeUndefined()
  expect(f.native.select).not.toHaveBeenCalled()
  await f.attempt.cancel()
})

it('returns only an opaque pair once and transfers exactly one competing request to B3', async () => {
  const f = await setup()
  const session = f.bind()
  expect(f.bind()).toBeUndefined()
  await expect(session.selectRead({})).rejects.toThrow()
  const selecting = session.selectRead(f.view)
  await expect(session.selectRead(f.view)).rejects.toThrow()
  const reply = (await selecting)!
  expect(reply).toStrictEqual({ ref: expect.any(String), count: 2 })
  expect(pluginSdkIdSchema.safeParse(reply.ref).success).toBe(true)
  expect(await session.reserve({}, reply.ref, ids, f.pending.signal)).toBeUndefined()
  expect(await session.reserve(f.view, 'other', ids, f.pending.signal)).toBeUndefined()
  const first = session.reserve(f.view, reply.ref, ids, f.pending.signal)
  expect(await session.reserve(f.view, reply.ref, { ...ids, requestId: 'other' }, f.pending.signal)).toBeUndefined()
  const reservation = (await first)!
  expect(await session.reserve(f.view, reply.ref, ids, f.pending.signal)).toBeUndefined()
  const job = reservation.commit(ids)
  f.page.abort()
  session.detach()
  await turn()
  expect(f.native.release).not.toHaveBeenCalled()
  expect(f.reader.writes).toHaveLength(1)
  const result = job.execute({ signal: f.login.signal, checkpoint: async () => {} })
  await turn()
  expect(f.reader.writes.slice(2).map((bytes) => bytes.toString())).toEqual(['left', 'right'])
  f.reader.respond()
  expect(await result).toEqual({ state: 'ok', value: 1 })
  expect(await session.closed).toEqual(closed)
  expect(f.policy.isBoundary).toHaveBeenCalledTimes(4)
  expect(f.policy.project).toHaveBeenCalledOnce()
  f.erased()
  expect(await readFile(f.left, 'utf8')).toBe('left')
  expect(await readFile(f.right, 'utf8')).toBe('right')
})

it.each(['user', 'login', 'device', 'install', 'revision', 'epoch'] as const)(
  'revalidates %s even without an abort',
  async (key) => {
    const f = await setup()
    const s = f.bind()
    const reply = (await s.selectRead(f.view))!
    f.live[key]++
    expect(await s.reserve(f.view, reply.ref, ids, f.pending.signal)).toBeUndefined()
    expect(await s.closed).toEqual(closed)
    f.erased()
    expect(f.reader.writes).toHaveLength(1)
  },
)

it.each(['replace', 'symlink', 'mode', 'rewrite', 'permission', 'expiry', 'pending', 'B3 veto'] as const)(
  'discards a consumed reference on %s before B3 takes ownership',
  async (mode) => {
    const f = await setup()
    const s = f.bind()
    const reply = (await s.selectRead(f.view))!
    const read = vi.spyOn(f.handles()[0], 'read')
    if (mode === 'replace' || mode === 'symlink') {
      await rename(f.left, f.moved)
      if (mode === 'replace') await writeFile(f.left, 'left')
      else await symlink(f.right, f.left)
    }
    if (mode === 'mode') await chmod(f.left, 0o400)
    if (mode === 'rewrite') await writeFile(f.left, 'edit')
    if (mode === 'permission') f.native.current.mockReturnValue(false)
    if (mode === 'expiry') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000)
    if (mode === 'pending') f.pending.abort()
    if (mode === 'B3 veto') vi.spyOn(f.reader.instance, 'current').mockReturnValue(false)
    expect(await s.reserve(f.view, reply.ref, ids, f.pending.signal)).toBeUndefined()
    if (mode !== 'B3 veto') expect(read).not.toHaveBeenCalled()
    expect(await s.closed).toEqual(closed)
    expect(await s.reserve(f.view, reply.ref, ids, new AbortController().signal)).toBeUndefined()
    expect(f.reader.writes).toHaveLength(1)
    f.erased()
  },
)

it('expires idle selections even if the caller never reserves', async () => {
  const f = await setup()
  const s = f.bind({ ttlMs: 60 })
  expect(await s.selectRead(f.view)).toBeTruthy()
  expect(await s.closed).toEqual(closed)
  f.erased()
})

it('cancels without a ref and waits for cleanup', async () => {
  const f = await setup()
  f.native.select.mockResolvedValue(null)
  const s = f.bind()
  expect(await s.selectRead(f.view)).toBeNull()
  expect(await s.closed).toEqual(closed)
  f.erased()
  expect(f.reader.writes).toHaveLength(1)
})

it('cleans a late native delivery after the view disappears', async () => {
  const f = await setup()
  const finish = deferred<void>()
  const select = f.native.select.getMockImplementation()!
  f.native.select.mockImplementation(async (signal) => {
    const pair = await select(signal)
    await finish.promise
    return pair
  })
  const s = f.bind()
  const result = s.selectRead(f.view)
  await f.opened.promise
  const read = vi.spyOn(f.handles()[0], 'read')
  f.page.abort()
  expect(f.native.select.mock.calls[0][0].aborted).toBe(true)
  expect(f.native.release).not.toHaveBeenCalled()
  finish.resolve()
  await expect(result).rejects.toThrow('Reader selection unavailable')
  expect(read).not.toHaveBeenCalled()
  expect(await s.closed).toEqual(closed)
  f.erased()
})

it('hides native failures after only one file opens', async () => {
  const f = await setup()
  await rename(f.right, f.moved)
  const s = f.bind()
  await expect(s.selectRead(f.view)).rejects.toEqual(new Error('Reader selection unavailable'))
  expect(await s.closed).toEqual(closed)
  f.erased()
  expect(f.reader.writes).toHaveLength(1)
})

it('refuses format denial and nonsynchronous authority', async () => {
  for (const denied of [true, false]) {
    const f = await setup()
    if (!denied) f.authority.current.mockReturnValue(Promise.resolve(true) as unknown as boolean)
    const s = f.bind({ accepts: () => !denied })
    await expect(s.selectRead(f.view)).rejects.toThrow()
    if (!denied) expect(f.native.select).not.toHaveBeenCalled()
    expect(await s.closed).toEqual(closed)
    f.erased()
  }
})

it('holds the lease during uncertain admission and releases only through B3 rollback', async () => {
  const f = await setup()
  const s = f.bind()
  const reply = (await s.selectRead(f.view))!
  const r = (await s.reserve(f.view, reply.ref, ids, f.pending.signal))!
  f.page.abort()
  f.pending.abort()
  await turn()
  expect(f.native.release).not.toHaveBeenCalled()
  await r.rollback()
  expect(await s.closed).toEqual(closed)
  expect(f.reader.writes).toHaveLength(1)
  f.erased()
})

it.each(['before', 'reserved', 'committed'] as const)('joins logout and B3 drain at %s', async (when) => {
  const f = await setup()
  const s = f.bind()
  const reply = (await s.selectRead(f.view))!
  if (when !== 'before') {
    const r = (await s.reserve(f.view, reply.ref, ids, f.pending.signal))!
    if (when === 'committed') r.commit(ids)
  }
  f.login.abort()
  expect(await s.drain('logout')).toEqual(closed)
  expect(f.reader.writes).toHaveLength(1)
  f.erased()
})

it.each(['reject', 'blocked', 'late', 'owned'] as const)(
  'fences unproven %s cleanup and never upgrades it',
  async (mode) => {
    const f = await setup()
    const proof = deferred<Stop>()
    f.native.release.mockImplementation(async () => {
      if (mode === 'reject') throw new Error('unknown')
      return mode === 'late' ? proof.promise : blocked
    })
    const s = f.bind({ cleanupMs: 50 })
    const reply = (await s.selectRead(f.view))!
    if (mode === 'owned') {
      const reservation = (await s.reserve(f.view, reply.ref, ids, f.pending.signal))!
      await expect(reservation.rollback()).rejects.toThrow()
    } else s.detach()
    expect(await s.closed).toEqual(blocked)
    proof.resolve(closed)
    await turn()
    expect(await s.drain('disable')).toEqual(blocked)
    expect(f.authority.block).toHaveBeenCalledOnce()
    f.erased()
  },
)

it('never resumes an interrupted reserve or wipes an outstanding read early', async () => {
  const f = await setup()
  const s = f.bind()
  const reply = (await s.selectRead(f.view))!
  const [left, right] = f.handles()
  const original = left.read.bind(left)
  const started = deferred<void>()
  const resume = deferred<void>()
  const readRight = vi.spyOn(right, 'read')
  const hold = new Proxy(original, {
    async apply(target, receiver, args) {
      const result = await Reflect.apply(target, receiver, args)
      started.resolve()
      await resume.promise
      return result
    },
  })
  vi.spyOn(left, 'read').mockImplementation(hold)
  const result = s.reserve(f.view, reply.ref, ids, f.pending.signal)
  await started.promise
  f.pending.abort()
  await turn()
  expect(f.native.release).not.toHaveBeenCalled()
  expect(left.fd).toBeGreaterThanOrEqual(0)
  resume.resolve()
  expect(await result).toBeUndefined()
  expect(await s.closed).toEqual(closed)
  expect(readRight).not.toHaveBeenCalled()
  expect(f.reader.writes).toHaveLength(1)
  f.erased()
})

it('does not let a reentrant cancellation inside the B3 guard transfer the lease', async () => {
  const f = await setup()
  const s = f.bind()
  const reply = (await s.selectRead(f.view))!
  vi.spyOn(f.reader.instance, 'current').mockImplementationOnce(() => {
    f.pending.abort()
    return true
  })
  expect(await s.reserve(f.view, reply.ref, ids, f.pending.signal)).toBeUndefined()
  expect(await s.closed).toEqual(closed)
  expect(f.reader.writes).toHaveLength(1)
  f.erased()
})

it('fences a hung picker, rejects another binding and still closes the late handles', async () => {
  const f = await setup()
  const late = deferred<void>()
  const original = f.native.select.getMockImplementation()!
  f.native.select.mockImplementation(async (signal) => {
    const files = await original(signal)
    await late.promise
    return files
  })
  const s = f.bind({ cleanupMs: 50 })
  const waiting = s.selectRead(f.view)
  await f.opened.promise
  s.detach()
  expect(await f.attempt.closed).toEqual(closed)
  const another = f.binding.owner.prepare(f.page.signal, async () => closed)!
  expect(another).toBeDefined()
  expect(bindPairSelection({ ...f.binding, attempt: another }, f.authority, { ...f.native }, f.policy)).toBeUndefined()
  await another.cancel()
  await expect(waiting).rejects.toThrow('Reader selection unavailable')
  expect(await s.closed).toEqual(blocked)
  expect(f.native.release).not.toHaveBeenCalled()
  expect(f.authority.block).toHaveBeenCalledOnce()
  const finished = deferred<void>()
  f.native.release.mockImplementation(async () => {
    finished.resolve()
    return closed
  })
  late.resolve()
  await finished.promise
  expect(await s.drain('quit')).toEqual(blocked)
  f.erased()
})

it('rejects an invalid boundary before any result projection', async () => {
  const f = await setup()
  const s = f.bind({ isBoundary: () => false })
  const reply = (await s.selectRead(f.view))!
  const reservation = (await s.reserve(f.view, reply.ref, ids, f.pending.signal))!
  const job = reservation.commit(ids)
  const result = job.execute({ signal: f.login.signal, checkpoint: async () => {} })
  await turn()
  f.reader.respond()
  expect(await result).toEqual({ state: 'interrupted', cleanup: closed })
  expect(await s.closed).toEqual(closed)
  expect(f.policy.project).not.toHaveBeenCalled()
  f.erased()
})
