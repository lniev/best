import { randomUUID } from 'node:crypto'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { TaskRecord } from '@best/workspace/plugin-tasks'
import { fixture, queued, signal, target } from './fixture'

function step(previous: TaskRecord, state: 'running' | 'available' | 'expired'): TaskRecord {
  const { taskId, seq } = previous.snapshot
  const base = { taskId, seq: seq + 1 }
  return {
    ...previous,
    snapshot: state === 'running' ? { ...base, state } : {
      ...base, state: 'succeeded', result: state, progress: { completed: 101, total: 101 },
    },
  }
}
const items = Array.from({ length: 101 }, (_, i) => ({ index: i + 1, square: (i + 1) ** 2 }))

it('serializes competing creates and CAS, snapshots inputs and refuses extra data or altered ownership', async () => {
  const f = await fixture()
  const session = await f.open()
  const { store } = session
  const value = queued()
  const attempts = await Promise.allSettled(Array.from({ length: 32 }, () => store.commit({ kind: 'create', value }, signal)))
  expect(attempts.filter(a => a.status === 'fulfilled')).toHaveLength(1)
  for (const invalid of [
    { ...queued(), target: { ...target, userId: 24 } },
    { ...queued(), snapshot: value.snapshot },
    { ...queued(), input: { count: 20 } },
    { ...queued(), key: 'not-keyed' },
    step(queued(), 'running'),
  ]) await expect(store.commit({ kind: 'create', value: invalid }, signal)).rejects.toThrow()
  const running = step(value, 'running')
  for (const invalid of [
    { ...running, anchor: undefined },
    { ...running, target: { ...target, revisionId: randomUUID() } },
    { ...running, fingerprint: queued().fingerprint },
  ]) await expect(store.commit({ kind: 'update', value: invalid, expectedSeq: 1 }, signal)).rejects.toThrow()
  const competing = await Promise.allSettled([1, 1].map(expectedSeq =>
    store.commit({ kind: 'update', value: running, expectedSeq }, signal)))
  expect(competing.filter(a => a.status === 'fulfilled')).toHaveLength(1)
  const receipt = { key: queued().key, fingerprint: queued().fingerprint, status: 'not_accepted' as const }
  const saved = { ...receipt }
  const pending = store.commit({ kind: 'create', value: receipt }, signal)
  receipt.key = queued().key
  await pending
  const [copy] = await store.load()
  if ('snapshot' in copy) copy.snapshot.seq = 99
  expect(await store.load()).toEqual([running, saved])
  await session.close(null)
  const reopened = await f.open()
  expect(await reopened.store.load()).toEqual([running, saved])
  await reopened.logout()
})

it('commits complete results only, expires them with CAS and keeps the key across reopen and revoke', async () => {
  const f = await fixture()
  const session = await f.open()
  const { store } = session
  const value = queued()
  const id = value.snapshot.taskId
  const running = step(value, 'running')
  const success = step(running, 'available')
  await store.commit({ kind: 'create', value }, signal)
  await store.commit({ kind: 'update', value: running, expectedSeq: 1 }, signal)
  for (const bad of [undefined, [], items.slice(1), [...items.slice(0, 100), items[0]], [{ index: 1, square: 2 }, ...items.slice(1)]]) {
    await expect(store.commit({ kind: 'update', value: success, expectedSeq: 2, items: bad }, signal)).rejects.toThrow()
    expect(await store.load()).toEqual([running])
    await expect(store.read(id, 0, 20)).rejects.toThrow()
  }
  await store.commit({ kind: 'update', value: success, expectedSeq: 2, items }, signal)
  expect(await store.read(id, 0, 100)).toEqual(items.slice(0, 100))
  await expect(store.read(id, 0, 101)).rejects.toThrow()
  await expect(store.read(id, -1, 1)).rejects.toThrow()
  const dir = await f.directory()
  const files = await readdir(dir)
  expect(files).toHaveLength(2)
  for (const file of files) {
    const bytes = await readFile(join(dir, file))
    for (const sensitive of [id, f.login.sessionId, target.installationId, value.key, value.fingerprint,
      value.anchor!.messageId, 'succeeded', 'square', ...f.secrets.values()]) {
      expect(file.includes(sensitive) || bytes.includes(sensitive)).toBe(false)
    }
  }
  await session.close(null)
  const next = await f.open()
  expect(await next.store.read(id, 100, 20)).toEqual(items.slice(100))
  const expired = step(success, 'expired')
  await next.store.commit({ kind: 'update', value: expired, expectedSeq: 3 }, signal)
  expect(await readdir(dir)).toEqual(['index'])
  await next.close(null)
  const again = await f.open()
  expect(await again.store.load()).toEqual([expired])
  await expect(again.store.read(id, 0, 1)).rejects.toThrow()
  await expect(again.store.commit({ kind: 'create', value }, signal)).rejects.toThrow()
  await expect(again.store.commit({ kind: 'update', value: step(expired, 'available'), expectedSeq: 4, items }, signal)).rejects.toThrow()
  await again.store.commit({ kind: 'revoke', installationId: target.installationId }, signal)
  await again.close(null)
  const last = await f.open()
  expect(await last.store.load()).toEqual([{ key: value.key, fingerprint: value.fingerprint, status: 'revoked' }])
  await expect(last.store.commit({ kind: 'create', value }, signal)).rejects.toThrow()
  await last.logout()
})

it('checks authenticated result data and removes it on revoke even if unreadable', async () => {
  const f = await fixture()
  const session = await f.open()
  const { store } = session
  const value = queued()
  const running = step(value, 'running')
  await store.commit({ kind: 'create', value }, signal)
  await store.commit({ kind: 'update', value: running, expectedSeq: 1 }, signal)
  await store.commit({ kind: 'update', value: step(running, 'available'), expectedSeq: 2, items }, signal)
  const dir = await f.directory()
  const path = join(dir, (await readdir(dir)).find(name => name !== 'index')!)
  const bytes = await readFile(path)
  bytes[50] ^= 1
  await writeFile(path, bytes)
  await expect(store.read(value.snapshot.taskId, 0, 1)).rejects.toThrow('本机任务存储不可用')
  await store.commit({ kind: 'revoke', installationId: target.installationId }, signal)
  expect(await readdir(dir)).toEqual(['index'])
  await session.logout()
})

it('rolls back the staged result when a view aborts at the last authorization check', async () => {
  const f = await fixture()
  const abort = new AbortController()
  let checks = 0
  f.options.currentLogin = () => {
    if (checks > 0 && ++checks === 3) abort.abort()
    return f.login
  }
  const session = await f.open()
  const value = queued()
  const running = step(value, 'running')
  const success = step(running, 'available')
  await session.store.commit({ kind: 'create', value }, signal)
  await session.store.commit({ kind: 'update', value: running, expectedSeq: 1 }, signal)
  checks = 1
  await expect(session.store.commit({
    kind: 'update', value: success, expectedSeq: 2, items,
  }, abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(await readdir(await f.directory())).toEqual(['index'])
  expect(await session.store.load()).toEqual([running])
  await session.close(null)
  const next = await f.open()
  expect(await next.store.load()).toEqual([running])
  await expect(next.store.read(value.snapshot.taskId, 0, 1)).rejects.toThrow()
  await next.logout()
})
