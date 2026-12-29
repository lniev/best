import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  linkSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createDeviceOpener,
  type DeviceApp,
  type DeviceProtection,
} from '../../../../src/main/local-plugins/device-writer'
import { openDatabase } from '../../../../src/main/local-plugins/database'
import type { LocalItem } from '../../../../src/main/local-plugins/installations'
import type { LocalBinding } from '../../../../src/main/local-plugins/native'
import { openLocalInstallations } from '../../../../src/main/local-plugins/persistent'
import {
  createLocalProvider,
  type InstallSource,
  type DeviceWriter,
  type OpenDevice,
} from '../../../../src/main/local-plugins/provider'

const reader = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ dialog: {} }))
vi.mock('../../../../src/main/local-plugins/mac-reader', () => ({ openMacReader: reader }))

let profile: string
beforeEach(() => {
  profile = realpathSync(mkdtempSync(join(tmpdir(), 'device-writer-')))
})
afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(profile, { recursive: true, force: true })
})
function login(userId = 23, realm = '1'.repeat(64)) {
  const life = new AbortController()
  const binding: LocalBinding = Object.freeze({
    userId,
    realm,
    loginScope: randomBytes(32).toString('hex'),
    signal: life.signal,
  })
  return { life, binding }
}
function fixture() {
  const master = randomBytes(32)
  const app: DeviceApp = {
    isReady: () => true,
    isPackaged: true,
    hasSingleInstanceLock: () => true,
    getPath: () => profile,
  }
  const protection: DeviceProtection = {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    encryptStringAsync: vi.fn(async (input) => {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', master, nonce)
      return Buffer.concat([nonce, cipher.update(input, 'utf8'), cipher.final(), cipher.getAuthTag()])
    }),
    decryptStringAsync: vi.fn(async (input) => {
      const cipher = createDecipheriv('aes-256-gcm', master, input.subarray(0, 12))
      cipher.setAuthTag(input.subarray(-16))
      return {
        result: Buffer.concat([cipher.update(input.subarray(12, -16)), cipher.final()]).toString('utf8'),
        shouldReEncrypt: false,
      }
    }),
  }
  const boundary = { current: vi.fn(() => true) }
  const open: OpenDevice = createDeviceOpener(app, protection, boundary)!
  async function acquire(binding = login().binding) {
    const writer = await open(binding)
    expect(writer).not.toBeNull()
    return writer!
  }
  return { app, protection, boundary, open, acquire }
}
function database(binding: LocalBinding, writer: DeviceWriter) {
  return openDatabase(writer.storage, Object.freeze({ ...binding, deviceScope: writer.deviceScope }))
}
function oldItem(): LocalItem {
  return Object.freeze({
    kind: 'local-reader',
    pluginId: 'fixture',
    name: 'fixture',
    sidebar: false,
    progress: false,
    requestsResult: false,
    packageVersion: '1.0.0',
    bundleDigest: 'a'.repeat(64),
    localId: 'local:' + randomUUID(),
    localRevisionId: 'revision:' + randomUUID(),
    version: 1,
    grantEpoch: 1,
    enabled: false,
    state: 'ready',
    sourceId: 'source',
    programId: 'program',
    programVersion: '1',
    programDigest: 'f'.repeat(64),
    policyRevision: 'policy',
  })
}
it('keeps missing or unsupported device boundaries closed', () => {
  const f = fixture()
  expect(createDeviceOpener(f.app, f.protection, null)).toBeNull()
  vi.stubGlobal('process', Object.create(process, { arch: { value: 'x64' } }))
  expect(createDeviceOpener(f.app, f.protection, f.boundary)).toBeNull()
  expect(f.protection.isAsyncEncryptionAvailable).not.toHaveBeenCalled()
})

describe.skipIf(process.platform !== 'darwin' || process.arch !== 'arm64')('device writer on Apple Silicon', () => {
  it('rejects unpackaged runtime, invalid or expired bindings and absent profile ownership before touching storage', async () => {
    const f = fixture()
    const { binding, life } = login()
    for (const invalid of [
      { ...binding },
      Object.freeze({ ...binding, userId: 0 }),
      Object.freeze({ ...binding, realm: 'wrong' }),
    ])
      expect(await f.open(invalid)).toBeNull()
    life.abort()
    expect(await f.open(binding)).toBeNull()
    f.boundary.current.mockReturnValueOnce(false)
    expect(await f.open(login().binding)).toBeNull()
    const development = createDeviceOpener({ ...f.app, isPackaged: false }, f.protection, f.boundary)!
    expect(await development(login().binding)).toBeNull()
    f.app.hasSingleInstanceLock = () => false
    expect(await f.open(login().binding)).toBeNull()
    expect(f.protection.encryptStringAsync).not.toHaveBeenCalled()
    expect(readdirSync(profile)).toEqual([])
  })

  it('holds exclusion during asynchronous key protection, drops a late opening and permits a fresh login', async () => {
    const f = fixture()
    const { binding, life } = login()
    let continueOpen!: (ok: boolean) => void
    vi.mocked(f.protection.isAsyncEncryptionAvailable).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          continueOpen = resolve
        }),
    )
    const first = f.open(binding)
    expect(await f.open(login().binding)).toBeNull()
    life.abort()
    continueOpen(true)
    expect(await first).toBeNull()
    expect(readdirSync(profile)).toEqual([])
    const fresh = await f.acquire()
    expect(await fresh.close()).toEqual({ state: 'closed' })
  })

  it('hands T16 the real writer and waits for its native close proof after C6 cleanup', async () => {
    const f = fixture()
    const { binding, life } = login()
    const source = { distribution: {}, load: vi.fn() } as unknown as InstallSource
    const provider = createLocalProvider(source, f.open, null)!
    const recover = vi.fn(async () => 'closed')
    let finish!: () => void, called!: () => void
    const reached = new Promise<void>((resolve) => {
      called = resolve
    })
    reader.mockReturnValueOnce({
      recover,
      custody: { pin: async () => null, release: async () => 'blocked' },
      verify: async () => null,
      close: () =>
        new Promise((resolve) => {
          finish = () => resolve({ state: 'closed' })
          called()
        }),
    })
    const workspace = (await provider.open(binding))!
    const owner = Object.freeze({ ...binding, deviceScope: workspace.deviceScope })
    const registry = await openLocalInstallations({
      login: () => owner,
      storage: workspace.storage,
      recover: workspace.recover,
      idle: () => false,
      verify: workspace.verify,
      cleanup: async () => 'blocked',
      custody: workspace.custody,
    })
    expect(recover).toHaveBeenCalledWith(null)
    life.abort()
    await registry.close()
    const closing = workspace.close()
    await reached
    expect(workspace.storage.current()).toBe(true)
    expect(await f.open(login().binding)).toBeNull()
    finish()
    expect(await closing).toEqual({ state: 'closed' })
    expect(workspace.storage.current()).toBe(false)
    expect(source.load).not.toHaveBeenCalled()
    const next = await f.acquire()
    await next.close()
  })

  it('holds a real Darwin directory lock until close and retires each issued binding', async () => {
    const f = fixture()
    const { binding, life } = login()
    const writer = await f.acquire(binding)
    const path = writer.storage.root
    const take = () => openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK | 0x20)
    expect(take).toThrow()
    expect(await f.open(login().binding)).toBeNull()
    life.abort()
    expect(writer.storage.current()).toBe(true)
    expect(() => writer.storage.key).toThrow()
    expect(await writer.recover(null)).toBe('blocked')
    expect(take).toThrow()
    const done = writer.close()
    expect(writer.close()).toBe(done)
    expect(writer.storage.current()).toBe(false)
    expect(await done).toEqual({ state: 'closed' })
    const lock = take()
    try {
      expect(await f.open(login().binding)).toBeNull()
    } finally {
      closeSync(lock)
    }
    const fresh = await f.acquire()
    expect(await fresh.close()).toEqual({ state: 'closed' })
  })

  it('reopens the same protected partition across logins, never from an old capability', async () => {
    const f = fixture()
    const { binding } = login()
    const writer = await f.acquire(binding)
    const { storage, deviceScope } = writer
    const key = storage.key
    expect(key.symmetricKeySize).toBe(32)
    expect(readFileSync(join(storage.root, 'device')).includes(key.export())).toBe(false)
    expect(await writer.close()).toEqual({ state: 'closed' })
    expect(await f.open(binding)).toBeNull()
    expect(await f.open(Object.freeze({ ...binding }))).toBeNull()
    const second = await f.acquire()
    expect(second.deviceScope).toBe(deviceScope)
    expect(second.storage.root).toBe(storage.root)
    expect(second.storage.key.equals(key)).toBe(true)
    expect(storage.current()).toBe(false)
    expect(() => storage.key).toThrow()
    expect(await second.close()).toEqual({ state: 'closed' })
  })

  it('keeps the C6 cleanup transaction alive after abort and closes only after C6 has drained', async () => {
    const { binding, life } = login()
    const f = fixture()
    const writer = await f.acquire(binding)
    const owner = Object.freeze({ ...binding, deviceScope: writer.deviceScope })
    const session = await openLocalInstallations({
      login: () => owner,
      storage: writer.storage,
      recover: writer.recover,
      idle: () => false,
      verify: async () => null,
      cleanup: async () => 'blocked',
      custody: { pin: async () => null, release: async () => 'blocked' },
    })
    expect(session.list()).toEqual([])
    life.abort()
    expect(await f.open(login().binding)).toBeNull()
    await session.close()
    expect(await writer.close()).toEqual({ state: 'closed' })
    const next = await f.acquire()
    expect(await next.close()).toEqual({ state: 'closed' })
  })

  it('isolates accounts and realms including a copied protected envelope', async () => {
    const f = fixture()
    const first = await f.acquire()
    const source = join(first.storage.root, 'device')
    const bytes = readFileSync(source)
    await first.close()
    for (const [id, realm] of [
      [42, '1'.repeat(64)],
      [23, '2'.repeat(64)],
    ] as const) {
      const other = await f.acquire(login(id, realm).binding)
      expect(other.deviceScope).not.toBe(first.deviceScope)
      expect(other.storage.root).not.toBe(first.storage.root)
      const target = join(other.storage.root, 'device')
      await other.close()
      writeFileSync(target, bytes)
      expect(await f.open(login(id, realm).binding)).toBeNull()
      expect(readFileSync(source)).toEqual(bytes)
    }
    const own = await f.acquire()
    expect(own.deviceScope).toBe(first.deviceScope)
    await own.close()
  })

  it('matches a prior C6 revision from the authenticated ledger only once', async () => {
    const f = fixture()
    const a = login()
    const writer = await f.acquire(a.binding)
    const db = database(a.binding, writer)
    const old = oldItem()
    db.replace(null, old, Buffer.from('opaque test revision'))
    db.close()
    await writer.close()
    const next = await f.acquire()
    expect(await next.recover(null)).toBe('closed')
    expect(await next.recover(Object.freeze({ ...old }))).toBe('closed')
    expect(await next.close()).toEqual({ state: 'closed' })
    expect(await next.recover(old)).toBe('blocked')
  })

  it('rejects a fabricated old revision or unexpected recovery order', async () => {
    const f = fixture()
    const writer = await f.acquire()
    expect(await writer.recover(oldItem())).toBe('blocked')
    expect(writer.storage.current()).toBe(false)
    expect(await writer.close()).toEqual({ state: 'blocked' })
    expect(await f.open(login().binding)).toBeNull()
  })

  it('rejects another installation or revision after the partition has been checked', async () => {
    const f = fixture()
    const { binding } = login()
    const first = await f.acquire(binding)
    const db = database(binding, first)
    const old = oldItem()
    db.replace(null, old, Buffer.from('isolated prior object'))
    db.close()
    await first.close()
    const next = await f.acquire()
    expect(await next.recover(null)).toBe('closed')
    const changed = Object.freeze({ ...old, localRevisionId: 'revision:' + randomUUID() })
    expect(await next.recover(changed)).toBe('blocked')
    expect(await next.recover(old)).toBe('blocked')
    expect(await next.close()).toEqual({ state: 'blocked' })
  })

  it('does not release a writer before a cancelled recovery check has settled', async () => {
    const f = fixture()
    const { binding, life } = login()
    const writer = await f.acquire(binding)
    let finish!: (value: boolean) => void
    vi.mocked(f.protection.isAsyncEncryptionAvailable).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    const proof = writer.recover(null)
    await Promise.resolve()
    life.abort()
    const closing = writer.close()
    expect(await f.open(login().binding)).toBeNull()
    finish(true)
    expect(await proof).toBe('blocked')
    expect(await closing).toEqual({ state: 'closed' })
    const next = await f.acquire()
    expect(await next.close()).toEqual({ state: 'closed' })
  })

  it('does not replace an inaccessible key or create a new database over a missing one', async () => {
    const f = fixture()
    const first = await f.acquire()
    const root = first.storage.root
    await first.close()
    const before = readFileSync(join(root, 'device'))
    expect(await fixture().open(login().binding)).toBeNull()
    expect(readFileSync(join(root, 'device'))).toEqual(before)
    const sql = readdirSync(root).find((n) => n.endsWith('.sqlite'))!
    unlinkSync(join(root, sql))
    expect(await f.open(login().binding)).toBeNull()
    expect(readdirSync(root)).toEqual(['device'])
    expect(f.protection.encryptStringAsync).toHaveBeenCalledTimes(1)
  })

  it.each(['missing', 'link', 'alias', 'permissions', 'unknown'])(
    'refuses %s material without collecting unrelated files',
    async (kind) => {
      const f = fixture()
      const writer = await f.acquire()
      const root = writer.storage.root
      await writer.close()
      const device = join(root, 'device')
      const other = join(profile, 'untouched')
      writeFileSync(other, 'unrelated', { mode: 0o600 })
      if (kind === 'missing') unlinkSync(device)
      if (kind === 'link') {
        unlinkSync(device)
        symlinkSync(other, device)
      }
      if (kind === 'alias') linkSync(device, join(profile, 'alias'))
      if (kind === 'permissions') chmodSync(device, 0o644)
      if (kind === 'unknown') writeFileSync(join(root, 'orphan'), 'unknown')
      expect(await f.open(login().binding)).toBeNull()
      expect(readFileSync(other, 'utf8')).toBe('unrelated')
      expect(f.protection.encryptStringAsync).toHaveBeenCalledTimes(1)
    },
  )

  it('refuses an unavailable protector before acquisition and fences a lost protection during recovery', async () => {
    const f = fixture()
    vi.mocked(f.protection.isAsyncEncryptionAvailable).mockResolvedValueOnce(false)
    expect(await f.open(login().binding)).toBeNull()
    expect(readdirSync(profile)).toEqual([])
    const writer = await f.acquire()
    vi.mocked(f.protection.isAsyncEncryptionAvailable).mockResolvedValueOnce(false)
    expect(await writer.recover(null)).toBe('blocked')
    expect(writer.storage.current()).toBe(false)
    expect(await writer.close()).toEqual({ state: 'blocked' })
  })

  it('latches lost profile ownership and never clears it by switching the lock back', async () => {
    const f = fixture()
    const writer = await f.acquire()
    f.app.hasSingleInstanceLock = () => false
    expect(writer.storage.current()).toBe(false)
    f.app.hasSingleInstanceLock = () => true
    expect(writer.storage.current()).toBe(false)
    expect(await writer.close()).toEqual({ state: 'blocked' })
  })

  it('refuses to release while C6 still holds a writer', async () => {
    const { binding } = login()
    const writer = await fixture().acquire(binding)
    const db = database(binding, writer)
    expect(await writer.close()).toEqual({ state: 'blocked' })
    db.close()
    expect(writer.storage.current()).toBe(false)
  })
})
