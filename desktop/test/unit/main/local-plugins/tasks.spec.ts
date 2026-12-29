import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createLocalTasks, type LocalIntent } from '../../../../src/main/local-plugins/tasks'
import type { ReaderContext } from '../../../../src/main/local-plugins/installations'
import type { ReaderInstance, Stop } from '../../../../src/main/reader'
import { deferred } from '../../../../src/main/reader/transport'
import { limits, turn } from '../reader/reader.fixture'

const closed = { state: 'closed' } as const
const shutdown = { state: 'blocked' } as const
const config = { fileBytes: 2048, inputBytes: 4096, ttlMs: 2000, cleanupMs: 500 }

function setup() {
  const view = new AbortController()
  const grant = new AbortController()
  const login = new AbortController()
  const installation = new AbortController()
  const context: ReaderContext = Object.freeze({
    scope: {},
    signal: installation.signal,
    owner: {
      userId: 1,
      realm: 'a'.repeat(64),
      loginScope: 'b'.repeat(64),
      deviceScope: 'c'.repeat(64),
      signal: login.signal,
    },
    item: {
      kind: 'local-reader' as const,
      localId: 'local:1',
      localRevisionId: 'revision:1',
      version: 2,
      grantEpoch: 1,
      pluginId: 'example',
      name: 'example',
      packageVersion: '1.0.0',
      bundleDigest: 'a'.repeat(64),
      sidebar: false,
      progress: true,
      requestsResult: false,
      sourceId: 'test',
      programId: 'reader',
      programVersion: '1.0',
      programDigest: 'b'.repeat(64),
      policyRevision: '1',
      enabled: true,
      state: 'ready' as const,
    },
  })
  const tasks = createLocalTasks(
    {
      current: (c) => c === context && !login.signal.aborted && !installation.signal.aborted,
      image: () => ({ handle: {}, entry: 'services/reader', byteLength: 1, sha256: context.item.programDigest }),
    },
    config,
  )
  onTestFinished(async () => {
    await tasks.close()
  })
  const approve = vi.fn<LocalIntent['approve']>(async () => true)
  const discard = vi.fn<LocalIntent['discard']>(async () => closed)
  const launch = vi.fn<LocalIntent['launch']>(() => {
    throw new Error('unexpected launch')
  })
  const accepts = vi.fn<LocalIntent['accepts']>(() => false)
  const pair = vi.fn<LocalIntent['pair']>(() => null)
  const current = vi.fn(() => true)
  const intent: LocalIntent = Object.freeze({
    context,
    view: {},
    closed: view.signal,
    pending: () => !view.signal.aborted,
    grant: Object.freeze({ signal: grant.signal, current }),
    approve,
    discard,
    launch,
    accepts,
    pair,
  })
  const submit = () => tasks.submit(context, 'request', intent)
  return {
    tasks,
    context,
    view,
    grant,
    login,
    installation,
    intent,
    submit,
    approve,
    discard,
    launch,
    accepts,
    pair,
    current,
  }
}

it('claims a pending click once and never resumes a denied prompt on refresh', async () => {
  const f = setup()
  const approval = deferred<boolean>()
  f.approve.mockReturnValue(approval.promise)
  const first = f.submit(),
    duplicate = f.submit()
  await turn()
  expect(f.tasks.idle(f.context.scope)).toBe(false)
  expect(f.approve).toHaveBeenCalledTimes(1)
  approval.resolve(false)
  const card = await first
  expect(card?.state).toBe('not_accepted')
  expect(await duplicate).toBe(card)
  f.approve.mockResolvedValue(true)
  expect(await f.submit()).toBe(card)
  expect(await f.tasks.submit(f.context, 'another', f.intent)).toBeUndefined()
  expect(f.launch).not.toHaveBeenCalled()
  expect(f.discard).toHaveBeenCalledTimes(1)
  expect(f.tasks.idle(f.context.scope)).toBe(true)
})

it('waits for discard on early close, ignores late approval and rejects a copied context', async () => {
  const f = setup(),
    approval = deferred<boolean>(),
    proof = deferred<Stop>()
  f.approve.mockReturnValue(approval.promise)
  f.discard.mockReturnValue(proof.promise)
  const pending = f.submit()
  await turn()
  f.view.abort()
  await turn()
  expect(f.discard).toHaveBeenCalledTimes(1)
  expect(f.tasks.idle(f.context.scope)).toBe(false)
  approval.resolve(true)
  proof.resolve(closed)
  expect((await pending)?.state).toBe('not_accepted')
  expect(f.launch).not.toHaveBeenCalled()
  expect(f.tasks.lookup({ ...f.context }, 'request')).toBeUndefined()
})

it('keeps the scope blocked when revoked preparation has no cleanup proof', async () => {
  const f = setup()
  f.approve.mockReturnValue(deferred<boolean>().promise)
  f.discard.mockResolvedValue(shutdown)
  const pending = f.submit()
  await turn()
  f.installation.abort()
  expect(await pending).toBeUndefined()
  expect(await f.tasks.drain(f.context.scope)).toEqual(shutdown)
  expect(await f.tasks.close()).toEqual(shutdown)
  expect(f.launch).not.toHaveBeenCalled()
})

it('binds a click to the original context and cancels a waiting prompt without dispatch', async () => {
  const f = setup()
  const other = setup()
  expect(await other.tasks.submit(other.context, 'request', f.intent)).toBeUndefined()
  f.approve.mockReturnValue(deferred<boolean>().promise)
  const pending = f.submit()
  await turn()
  const [card] = f.tasks.list(f.context)
  expect(card.state).toBe('pending')
  expect((await f.tasks.cancel(f.context, card.taskId))?.state).toBe('not_accepted')
  expect((await pending)?.state).toBe('not_accepted')
  expect(f.launch).not.toHaveBeenCalled()
  expect(f.discard).toHaveBeenCalledOnce()
})

// Synthetic protocol endpoint, actual B2/B3 supervision and F4 file leases.
async function endpoint(closeAtCommit = false) {
  const f = setup()
  const folder = await mkdtemp(join(tmpdir(), 'local-task-'))
  onTestFinished(() => rm(folder, { recursive: true, force: true }))
  const a = join(folder, 'a.txt'),
    b = join(folder, 'b.txt')
  await writeFile(a, 'same')
  await writeFile(b, 'same')
  const release = vi.fn(async (): Promise<Stop> => closed)
  f.pair.mockReturnValue({ select: async () => [await open(a, 'r'), await open(b, 'r')], current: () => true, release })
  const writes: string[] = []
  const child = Object.assign(new EventEmitter(), {
    pid: 42,
    exitCode: null,
    signalCode: null,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new Writable({
      write(chunk, _, cb) {
        const line = chunk.toString()
        writes.push(line)
        cb()
        if (line.startsWith('HELLO '))
          queueMicrotask(() => child.stdout.write('READY 1 ' + line.trim().split(' ')[2] + ' reader.compare 1.0\n'))
      },
    }),
    kill: vi.fn((signal: string) => {
      queueMicrotask(() => {
        child.emit('exit', null, signal)
        child.emit('close', null, signal)
      })
      return true
    }),
  })
  const cleanup = vi.fn(async (): Promise<Stop> => closed)
  let checks = 0
  const instance: ReaderInstance = {
    child: child as unknown as ChildProcessWithoutNullStreams,
    version: '1.0',
    limits,
    signal: f.grant.signal,
    current: () => {
      // Once selection starts, B3 checks the instance on reserve, on
      // reservation.current and inside commit, in that order.
      if (closeAtCommit && f.pair.mock.calls.length && ++checks === 3) f.view.abort()
      return true
    },
    cleanup,
  }
  f.launch.mockReturnValue(instance)
  f.accepts.mockImplementation((i) => i === instance)
  return { ...f, child, writes, release, cleanup }
}

it('aborts inside the final transfer check before sending any business frame', async () => {
  const f = await endpoint(true)
  expect((await f.submit())?.state).toBe('not_accepted')
  expect(f.view.signal.aborted).toBe(true)
  expect(f.writes).toHaveLength(1)
  expect(f.release).toHaveBeenCalledOnce()
  expect(f.cleanup).toHaveBeenCalledOnce()
})

async function running() {
  const f = await endpoint()
  const { child, writes, release, cleanup } = f
  const card = await f.submit()
  expect(card?.state).toBe('running')
  f.view.abort()
  await turn()
  const frame = writes[1].trim().split(' ').slice(1, 3).join(' ')
  function finish(line: string) {
    child.stdout.end(line.replace('@', frame) + '\n')
    child.stderr.end()
    child.emit('exit', 0, null)
    child.emit('close', 0, null)
  }
  return { ...f, taskId: card!.taskId, writes, finish, release, cleanup, child, frame }
}

it.each([true, false])('requires affirmative stop evidence for cancellation (confirmed=%s)', async (confirmed) => {
  const f = await running()
  const cancel = f.tasks.cancel(f.context, f.taskId)
  expect(f.tasks.get(f.context, f.taskId)?.state).toBe('cancelling')
  expect(f.writes.at(-1)).toBe('CANCEL ' + f.frame + '\n')
  f.finish(confirmed ? 'STOPPED @ 1' : 'RESULT @ 1 0')
  expect((await cancel)?.state).toBe(confirmed ? 'cancelled' : 'interrupted')
  expect(f.cleanup).toHaveBeenCalledOnce()
  expect(f.release).toHaveBeenCalledOnce()
  expect(f.tasks.result(f.context, f.taskId)).toBeUndefined()
})

it('publishes after F4 release and X8 commit, clears only after the active view closes', async () => {
  const f = await running()
  const release = deferred<Stop>()
  f.release.mockReturnValue(release.promise)
  f.child.stdout.write('PROGRESS ' + f.frame + ' 1 1 1\n')
  f.finish('RESULT @ 2 0')
  await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce())
  expect(f.tasks.get(f.context, f.taskId)).toMatchObject({ state: 'running', completed: 1, total: 1 })
  expect(f.tasks.result(f.context, f.taskId)).toBeUndefined()
  release.resolve(closed)
  const card = await f.tasks.settled(f.context, f.taskId)
  expect(card?.state).toBe('succeeded')
  expect(await f.submit()).toBe(card)
  const result = f.tasks.result(f.context, f.taskId)!
  const proof = deferred<Stop>()
  const session = Object.freeze({ signal: new AbortController().signal })
  const revoke = result.register(session, 'view', () => true, proof.promise)!
  expect(result.register(session, 'save', () => true, proof.promise)).toBeUndefined()
  await expect(result.diff.save(session)).rejects.toThrow()
  expect((await result.diff.page(session)).rows).toEqual([])
  revoke()
  await expect(result.diff.page(session)).rejects.toThrow()
  const clear = f.tasks.clear(f.context, f.taskId)
  expect(result.signal.aborted).toBe(true)
  expect(f.tasks.result(f.context, f.taskId)).toBeUndefined()
  expect(f.tasks.idle(f.context.scope)).toBe(false)
  expect(f.tasks.get(f.context, f.taskId)?.state).toBe('clearing')
  const again = f.tasks.clear(f.context, f.taskId)
  proof.resolve(closed)
  expect(await again).toEqual(closed)
  expect(await clear).toEqual(closed)
  expect(f.tasks.idle(f.context.scope)).toBe(true)
  expect((await f.submit())?.state).toBe('cleared')
  expect(f.launch).toHaveBeenCalledOnce()
})

it('waits for an accepted run and its file release on logout without publishing to the next login', async () => {
  const f = await running()
  const release = deferred<Stop>()
  f.release.mockReturnValue(release.promise)
  f.login.abort()
  const drain = f.tasks.drain(f.context.scope)
  expect(f.tasks.list(f.context)).toEqual([])
  expect(f.tasks.result(f.context, f.taskId)).toBeUndefined()
  await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce())
  expect(f.tasks.idle(f.context.scope)).toBe(false)
  release.resolve(closed)
  expect(await drain).toEqual(closed)
  expect(f.cleanup).toHaveBeenCalledOnce()
  expect(await f.submit()).toBeUndefined()
  expect(f.launch).toHaveBeenCalledOnce()
})

it('rechecks the grant before delivering a queued page and permanently retires the result', async () => {
  const f = await running()
  f.finish('RESULT @ 1 0')
  await f.tasks.settled(f.context, f.taskId)
  const result = f.tasks.result(f.context, f.taskId)!
  const proof = deferred<Stop>()
  const view = Object.freeze({ signal: new AbortController().signal })
  result.register(view, 'view', () => true, proof.promise)
  const read = result.diff.page(view)
  f.current.mockReturnValue(false)
  await expect(read).rejects.toThrow()
  expect(result.signal.aborted).toBe(true)
  f.current.mockReturnValue(true)
  expect(f.tasks.result(f.context, f.taskId)).toBeUndefined()
  proof.resolve(shutdown)
  expect(await f.tasks.close()).toEqual(shutdown)
})
