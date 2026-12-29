import { randomUUID } from 'node:crypto'
import { chmod, readFile, readdir, rename, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { openDesktopTaskStore } from '../../../../src/main/plugin-task-store'
import { fixture, queued, signal } from './fixture'

const unavailable = '本机任务存储不可用'

it('requires the app profile lock, current native login and OS protection; never falls back to plaintext', async () => {
  const f = await fixture()
  const { app, protection } = f.options
  for (const overrides of [
    { app: { ...app, isReady: () => false } },
    { app: { ...app, hasSingleInstanceLock: () => false } },
    { currentLogin: () => null },
    { currentLogin: () => ({ ...f.login, sessionId: 'renderer' }) },
    { currentLogin: () => ({ ...f.login, expiresAt: Date.now() - 1 }) },
    { signal: AbortSignal.abort() },
    { api: 'file:///not-allowed' },
    { protection: { ...protection, isAsyncEncryptionAvailable: async () => false } },
    { protection: { ...protection, encryptStringAsync: async () => { throw new Error('private detail') } } },
  ]) {
    await expect(openDesktopTaskStore({ ...f.options, ...overrides })).rejects.toThrow(unavailable)
  }
  expect(await readdir(f.root)).toEqual([])
  const session = await f.open()
  f.options.app.hasSingleInstanceLock = () => false
  expect(session.current()).toBeNull()
  await expect(session.store.load()).rejects.toThrow(unavailable)
  f.options.app.hasSingleInstanceLock = () => true
  await session.logout()
})

it('keeps the only writer until the trusted release drain finishes and gives logout priority', async () => {
  const f = await fixture()
  const attempts = await Promise.allSettled(Array.from({ length: 8 }, () => f.open()))
  const winners = attempts.filter(a => a.status === 'fulfilled')
  expect(winners).toHaveLength(1)
  const session = winners[0].value
  await session.store.commit({ kind: 'create', value: queued() }, signal)
  let resolve!: () => void
  const drain = new Promise<void>(done => { resolve = done })
  const closing = session.close({ settled: () => drain })
  expect(session.identity.signal.reason).toBe('best:plugin-tasks:release')
  expect(session.current()).toBeNull()
  await expect(f.open()).rejects.toThrow(unavailable)
  f.controller.abort('best:plugin-tasks:release')
  const logout = session.logout()
  resolve()
  await Promise.all([closing, logout])
  f.options.signal = signal
  await expect(f.open()).rejects.toThrow(unavailable)
  f.login.sessionId = randomUUID()
  const fresh = await f.open()
  expect(await fresh.store.load()).toEqual([])
  await fresh.logout()
})

it('isolates API deployment, device and session and allows refresh of the same verified sid only', async () => {
  const f = await fixture()
  const original = await f.open()
  const scope = original.identity
  const tag = await original.store.tag('synthetic-request')
  const value = queued()
  await original.store.commit({ kind: 'create', value }, signal)
  const other = await openDesktopTaskStore({ ...f.options, api: 'http://127.0.0.1:4311' })
  expect(other.identity.deviceScope).not.toBe(scope.deviceScope)
  expect(await other.store.load()).toEqual([])
  await other.logout()
  const second = await fixture()
  const device = await openDesktopTaskStore({ ...f.options, app: second.options.app })
  expect(device.identity.deviceScope).not.toBe(scope.deviceScope)
  expect(await device.store.tag('synthetic-request')).not.toBe(tag)
  await device.logout()
  f.login.expiresAt = Date.now() - 1
  expect(original.current()).toBeNull()
  await expect(original.store.load()).rejects.toThrow(unavailable)
  f.login.expiresAt = Date.now() + 10_000
  expect(original.current()).toEqual(original.store.scope)
  await original.close(null)
  const same = await f.open()
  expect(await same.store.tag('synthetic-request')).toBe(tag)
  expect(await same.store.load()).toEqual([value])
  f.login.sessionId = randomUUID()
  expect(same.current()).toBeNull()
  await expect(same.store.load()).rejects.toThrow(unavailable)
  await same.logout()
  const another = await f.open()
  expect(another.identity.loginScope).not.toBe(scope.loginScope)
  expect(another.identity.deviceScope).toBe(scope.deviceScope)
  expect(await another.store.tag('synthetic-request')).not.toBe(tag)
  expect(await another.store.load()).toEqual([])
  await expect(same.store.commit({ kind: 'create', value }, signal)).rejects.toThrow(unavailable)
  await another.close(null)
  f.login.userId++
  const changed = await f.open()
  expect(changed.identity.loginScope).not.toBe(another.identity.loginScope)
  expect(await changed.store.load()).toEqual([])
  await changed.logout()
})

it('aborts a queued write before acceptance and rechecks the login before atomic rename', async () => {
  const f = await fixture()
  const session = await f.open()
  const abort = new AbortController()
  const value = queued()
  const pending = session.store.commit({ kind: 'create', value }, abort.signal)
  abort.abort('untrusted reason')
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  let checks = 0
  const next = randomUUID()
  const late = await fixture()
  late.options.currentLogin = () => {
    if (checks > 0 && ++checks === 3) late.login.sessionId = next
    return late.login
  }
  const stale = await late.open()
  checks = 1
  await expect(stale.store.commit({ kind: 'create', value }, signal)).rejects.toThrow(unavailable)
  expect(stale.current()).toBeNull()
  await stale.close(null)
  expect(await readdir(await late.directory())).toEqual(['index'])
  const fresh = await late.open()
  expect(await fresh.store.load()).toEqual([])
  await fresh.logout()
  expect(await session.store.load()).toEqual([])
  await session.logout()
})

it('rejects corruption, symlinks, permissive files, key loss and a missing ledger without silently starting over', async () => {
  const f = await fixture()
  const session = await f.open()
  await session.store.commit({ kind: 'create', value: queued() }, signal)
  await session.close(null)
  const dir = await f.directory()
  const index = join(dir, 'index')
  const bytes = await readFile(index)
  await chmod(dir, 0o755)
  await expect(f.open()).rejects.toThrow(unavailable)
  await chmod(dir, 0o700)
  await chmod(index, 0o644)
  await expect(f.open()).rejects.toThrow(unavailable)
  await chmod(index, 0o600)
  const copy = join(dir, 'saved')
  await rename(index, copy)
  await symlink(copy, index)
  await expect(f.open()).rejects.toThrow(unavailable)
  await unlink(index)
  await expect(f.open()).rejects.toThrow(unavailable)
  await rename(copy, index)
  const damaged = Buffer.from(bytes)
  damaged[damaged.length - 1] ^= 1
  await writeFile(index, damaged)
  await expect(f.open()).rejects.toThrow(unavailable)
  expect(await readFile(index)).toEqual(damaged)
  await writeFile(index, bytes)
  f.secrets.clear()
  await expect(f.open()).rejects.toThrow(unavailable)
  expect(await readFile(index)).toEqual(bytes)
})

it('can retire an already released login but late cleanup never clears another account', async () => {
  const f = await fixture()
  const first = await f.open()
  await first.store.commit({ kind: 'create', value: queued() }, signal)
  await first.close(null)
  await first.logout()
  await expect(f.open()).rejects.toThrow(unavailable)
  f.login.sessionId = randomUUID()
  const previous = await f.open()
  await previous.close(null)
  f.login.sessionId = randomUUID()
  const another = await f.open()
  const value = queued()
  await another.store.commit({ kind: 'create', value }, signal)
  await previous.logout()
  expect(await another.store.load()).toEqual([value])
  await another.logout()
})

it('clears the old scope when logout arrives during async OS decryption', async () => {
  const f = await fixture()
  const first = await f.open()
  await first.store.commit({ kind: 'create', value: queued() }, signal)
  await first.close(null)
  const decrypt = f.options.protection.decryptStringAsync
  f.options.protection.decryptStringAsync = async handle => {
    f.controller.abort()
    return decrypt(handle)
  }
  await expect(f.open()).rejects.toThrow(unavailable)
  f.options.signal = signal
  f.options.protection.decryptStringAsync = decrypt
  await expect(f.open()).rejects.toThrow(unavailable)
  f.login.sessionId = randomUUID()
  const next = await f.open()
  expect(await next.store.load()).toEqual([])
  await next.logout()
})

it('cleans orphan ciphertext and a pending index on recovery without losing committed receipts', async () => {
  const f = await fixture()
  const first = await f.open()
  const value = queued()
  await first.store.commit({ kind: 'create', value }, signal)
  await first.close(null)
  const dir = await f.directory()
  await writeFile(join(dir, 'pending'), Buffer.alloc(128), { mode: 0o600 })
  await writeFile(join(dir, 'b'.repeat(64)), Buffer.alloc(64), { mode: 0o600 })
  const next = await f.open()
  expect(await readdir(dir)).toEqual(['index'])
  expect(await next.store.load()).toEqual([value])
  await next.logout()
})
