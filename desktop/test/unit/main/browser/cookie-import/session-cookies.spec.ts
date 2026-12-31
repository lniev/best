import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'

const fakeStorage = vi.hoisted(() => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(Buffer.from(value).toString('base64')),
    decryptString: (value: Buffer) => Buffer.from(value.toString(), 'base64').toString('utf8'),
  },
}))
vi.mock('electron', () => fakeStorage)

import { createSessionCookieStore, removeSessionCookieFiles } from '../../../../../src/main/browser/session-cookies'
import type { CookieJar } from '../../../../../src/main/browser/cookie-import/writer'
import type { JarCookie, SourceCookie } from '../../../../../src/main/browser/cookie-import/types'

function fakeJar() {
  let values: JarCookie[] = []
  const jar: CookieJar = {
    readAll: vi.fn(async () => values.map((item) => ({ ...item }))),
    write: vi.fn(async (list: SourceCookie[]) => {
      for (const item of list) {
        const index = values.findIndex((old) =>
          old.name === item.name && old.domain === item.domain && old.path === item.path)
        if (index >= 0) values[index] = { ...item, session: true }
        else values.push({ ...item, session: true })
      }
      return { written: list.length, rejected: 0 }
    }),
    remove: vi.fn(async () => {}),
    flush: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
  }
  return {
    jar,
    set(list: JarCookie[]) { values = list },
    values: () => values,
  }
}

function cookie(overrides: Partial<JarCookie> = {}): JarCookie {
  return {
    name: 'sid', value: 'secret-value', domain: 'example.com', path: '/',
    hostOnly: true, secure: true, httpOnly: true, sameSite: 'lax', session: true,
    ...overrides,
  }
}

it('encrypts session cookies to disk with CDP metadata and restores them into a new session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'best-session-cookie-test-'))
  const file = join(dir, 'session.json')
  try {
    const firstSession = new EventEmitter()
    const firstJar = fakeJar()
    firstJar.set([cookie({
      partitionKey: { topLevelSite: 'https://top.example', hasCrossSiteAncestor: true },
    })])
    const store = createSessionCookieStore({
      session: { cookies: firstSession } as never,
      file,
      createJar: async () => firstJar.jar,
    })
    await store.ready()
    await store.capture()
    const raw = readFileSync(file, 'utf8')
    expect(raw).toContain('"sealed"')
    expect(raw).not.toContain('secret-value')
    expect(readFileSync(`${file}.bak`, 'utf8')).toContain('"sealed"')
    store.dispose()

    const secondJar = fakeJar()
    const restored = createSessionCookieStore({
      session: { cookies: new EventEmitter() } as never,
      file,
      createJar: async () => secondJar.jar,
    })
    await restored.ready()
    expect(secondJar.jar.write).toHaveBeenCalledWith([
      expect.objectContaining({
        name: 'sid', value: 'secret-value', session: true,
        partitionKey: { topLevelSite: 'https://top.example', hasCrossSiteAncestor: true },
      }),
    ])
    expect(secondJar.values()[0]?.partitionKey?.topLevelSite).toBe('https://top.example')
    restored.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

async function snapshotFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'best-session-clear-'))
  const file = join(dir, 'session.json')
  const source = fakeJar()
  source.set([cookie()])
  const open = (jar: CookieJar) => createSessionCookieStore({
    session: { cookies: new EventEmitter() } as never, file, createJar: async () => jar,
  })
  const initial = open(source.jar)
  await initial.flush()
  initial.dispose()
  return { file, open, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

it('does not dispatch a pending restore once clearing starts', async () => {
  const { file, open, cleanup } = await snapshotFixture()
  const target = fakeJar()
  const store = open(target.jar)
  try {
    await store.clear()
    expect(target.jar.write).not.toHaveBeenCalled()
    expect(existsSync(file)).toBe(false)
    expect(existsSync(`${file}.bak`)).toBe(false)
  } finally {
    store.dispose()
    cleanup()
  }
})

it('waits for an already dispatched restore before completing a clear', async () => {
  const { file, open, cleanup } = await snapshotFixture()
  const target = fakeJar()
  const started = Promise.withResolvers<void>()
  const delayedWrite = Promise.withResolvers<void>()
  const order: string[] = []
  vi.mocked(target.jar.write).mockImplementationOnce(async () => {
    started.resolve()
    await delayedWrite.promise
    order.push('write')
    return { written: 1, rejected: 0 }
  })
  const store = open(target.jar)
  try {
    await started.promise
    const clear = store.clear().then(() => { order.push('clear') })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(order).toEqual([])
    delayedWrite.resolve()
    await clear
    expect(order).toEqual(['write', 'clear'])
    expect(existsSync(file)).toBe(false)
    expect(existsSync(`${file}.bak`)).toBe(false)
  } finally {
    delayedWrite.resolve()
    await store.ready()
    store.dispose()
    cleanup()
  }
})

it('never falls back to a pre-clear backup after removing a site', async () => {
  const { file, open, cleanup } = await snapshotFixture()
  const target = fakeJar()
  const store = open(target.jar)
  try {
    await store.ready()
    const remaining = cookie({ domain: 'remaining.test' })
    target.set([remaining])
    await store.flushAfterSiteClear()
    store.dispose()
    writeFileSync(file, 'corrupt')
    const reopened = fakeJar()
    const restored = open(reopened.jar)
    await restored.ready()
    restored.dispose()
    expect(reopened.values()).toEqual([remaining])
  } finally {
    store.dispose()
    cleanup()
  }
})

it('fails closed if recapturing after a site clear fails', async () => {
  const { file, open, cleanup } = await snapshotFixture()
  const target = fakeJar()
  const store = open(target.jar)
  try {
    await store.ready()
    vi.mocked(target.jar.readAll).mockRejectedValueOnce(new Error('read failed'))
    await expect(store.flushAfterSiteClear()).rejects.toThrow()
    expect(existsSync(file)).toBe(false)
    expect(existsSync(`${file}.bak`)).toBe(false)
  } finally {
    store.dispose()
    cleanup()
  }
})

it('reports snapshot deletion failures, still clears the other file, and permits retries', async () => {
  const { file, open, cleanup } = await snapshotFixture()
  const store = open(fakeJar().jar)
  try {
    await store.ready()
    rmSync(file)
    mkdirSync(file)
    await expect(store.clear()).rejects.toThrow('未能清除')
    expect(existsSync(`${file}.bak`)).toBe(false)
    rmSync(file, { recursive: true })
    await expect(store.clear()).resolves.toBeUndefined()
  } finally {
    store.dispose()
    cleanup()
  }
})

it('deletes both snapshots of an unopened profile without starting a restore', async () => {
  const { file, cleanup } = await snapshotFixture()
  try {
    removeSessionCookieFiles(file)
    expect(existsSync(file)).toBe(false)
    expect(existsSync(`${file}.bak`)).toBe(false)
  } finally {
    cleanup()
  }
})
