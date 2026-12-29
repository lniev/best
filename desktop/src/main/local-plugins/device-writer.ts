import { createHmac, createSecretKey, hkdfSync, randomBytes, type KeyObject } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Protection } from '../plugin-task-store/vault'
import { check, digest } from './archive'
import { openDatabase, type LocalStorage } from './database'
import type { LocalItem } from './installations'
import type { LocalBinding } from './native'
import type { DeviceWriter, OpenDevice } from './provider'
import { blocked, closed } from './task-result'

export type DeviceApp = Pick<Electron.App, 'isReady' | 'isPackaged' | 'hasSingleInstanceLock' | 'getPath'>
export type DeviceProtection = Pick<
  Protection,
  'isAsyncEncryptionAvailable' | 'encryptStringAsync' | 'decryptStringAsync'
>
// Only the signed Mac host can establish non-roaming storage, backup exclusion,
// anti-rollback and continued protection of the profile and its ancestors.
export type DeviceBoundary = Readonly<{ current(profile: string, partition: string): boolean }>

// Darwin <sys/fcntl.h>. Node does not export these two flags. Only used after
// the native platform check. The kernel releases the lock on process death.
const exclusive = 0x20
const noFollowAny = 0x20000000
const readFlags = constants.O_RDONLY | constants.O_NONBLOCK | noFollowAny
const maxEnvelope = 16384
const writers = new Set<string>()
const issued = new WeakSet<AbortSignal>()

function identity(info: BigIntStats) {
  return info.dev + ':' + info.ino
}

function directory(path: string, profile = false) {
  const info = lstatSync(path, { bigint: true })
  check(
    info.isDirectory() &&
      info.uid === BigInt(process.getuid!()) &&
      (profile ? !(info.mode & 0o022n) : (info.mode & 0o7777n) === 0o700n),
  )
  return identity(info)
}

function regular(info: BigIntStats) {
  check(
    info.isFile() && info.nlink === 1n && info.uid === BigInt(process.getuid!()) && (info.mode & 0o7777n) === 0o600n,
  )
  return identity(info)
}

function stamp(info: BigIntStats) {
  check(info.size > 0 && info.size <= maxEnvelope)
  return [regular(info), info.size, info.mtimeNs, info.ctimeNs].join(':')
}

function envelope(path: string) {
  const before = stamp(lstatSync(path, { bigint: true }))
  const fd = openSync(path, readFlags)
  try {
    const info = fstatSync(fd, { bigint: true })
    check(stamp(info) === before)
    const bytes = Buffer.alloc(Number(info.size))
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset)
      check(count > 0)
      offset += count
    }
    check(stamp(fstatSync(fd, { bigint: true })) === before)
    return { bytes, before }
  } finally {
    closeSync(fd)
  }
}

// Never recreate missing material in a previously initialized partition.
async function unlock(protection: DeviceProtection, owner: string, existing?: Buffer) {
  const fresh = existing ? undefined : JSON.stringify([1, owner, randomBytes(32).toString('hex')])
  const bytes = existing ?? (await protection.encryptStringAsync(fresh!))
  check(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= maxEnvelope)
  const { result, shouldReEncrypt } = await protection.decryptStringAsync(bytes)
  check(shouldReEncrypt === false && (!fresh || (result === fresh && !bytes.includes(fresh))))
  const record = JSON.parse(result)
  check(
    Array.isArray(record) &&
      record.length === 3 &&
      record[0] === 1 &&
      record[1] === owner &&
      typeof record[2] === 'string' &&
      /^[a-f0-9]{64}$/.test(record[2]),
  )
  const seed = Buffer.from(record[2], 'hex')
  try {
    const scope = createHmac('sha256', seed)
      .update('local-device/' + owner)
      .digest('hex')
    const raw = Buffer.from(hkdfSync('sha256', seed, owner, 'local-installations', 32))
    try {
      return { bytes, scope, key: createSecretKey(raw) }
    } finally {
      raw.fill(0)
    }
  } finally {
    seed.fill(0)
  }
}

function valid(binding: LocalBinding) {
  return (
    Object.isFrozen(binding) &&
    Number.isSafeInteger(binding.userId) &&
    binding.userId > 0 &&
    [binding.realm, binding.loginScope].every((tag) => typeof tag === 'string' && /^[a-f0-9]{64}$/.test(tag)) &&
    binding.signal instanceof AbortSignal &&
    !binding.signal.aborted &&
    !issued.has(binding.signal)
  )
}

export function createDeviceOpener(
  app: DeviceApp,
  protection: DeviceProtection,
  boundary: DeviceBoundary | null,
): OpenDevice | null {
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || !boundary) return null
  return async (binding) => {
    let fd: number | undefined
    let writer: string | undefined
    let handedOff = false
    try {
      check(valid(binding) && app.isPackaged && app.isReady() && app.hasSingleInstanceLock())
      const profile = app.getPath('userData')
      const partition = digest(JSON.stringify(['best.local.device.v1', binding.realm, binding.userId]))
      const root = join(profile, 'local-plugins-' + partition)
      const path = join(root, 'device')
      check(isAbsolute(profile) && boundary.current(profile, root) === true && realpathSync(profile) === profile)
      const base = directory(profile, true)
      check(!writers.has(base))
      writers.add(base)
      writer = base
      const owned = () =>
        app.isPackaged &&
        app.isReady() &&
        app.hasSingleInstanceLock() &&
        app.getPath('userData') === profile &&
        boundary.current(profile, root) === true &&
        realpathSync(profile) === profile &&
        directory(profile, true) === base
      check((await protection.isAsyncEncryptionAvailable()) === true && valid(binding) && owned())
      const exists = !!lstatSync(root, { throwIfNoEntry: false })
      const owner = digest(JSON.stringify([partition, lstatSync(profile, { bigint: true }).ino.toString()]))
      const fresh = exists ? undefined : await unlock(protection, owner)
      check(valid(binding) && owned())
      if (fresh) mkdirSync(root, { mode: 0o700 })
      const id = directory(root)
      fd = openSync(root, readFlags | constants.O_DIRECTORY | exclusive)
      const locked = () =>
        fd !== undefined && owned() && directory(root) === id && identity(fstatSync(fd, { bigint: true })) === id
      check(locked())
      if (fresh) {
        const file = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollowAny, 0o600)
        try {
          writeFileSync(file, fresh.bytes)
          fsyncSync(file)
        } finally {
          closeSync(file)
        }
        fsyncSync(fd)
      }
      const { bytes, before } = envelope(path)
      const device = fresh ?? (await unlock(protection, owner, bytes))
      check(bytes.equals(device.bytes) && valid(binding) && locked())
      const deviceScope = device.scope
      const login = Object.freeze({ ...binding, deviceScope })
      // Match C6's fixed storage namespace before opening: a missing or foreign
      // file must never cause SQLite to create a replacement under a new key.
      const name =
        digest(JSON.stringify(['best.local.reader.v1', binding.realm, deviceScope, binding.userId])) + '.sqlite'
      const database = join(root, name)
      let dbId: string | undefined
      let lost = false
      let closing: ReturnType<DeviceWriter['close']> | undefined
      function layout() {
        check(locked() && stamp(lstatSync(path, { bigint: true })) === before)
        const names = readdirSync(root)
        check(names.every((n) => n === 'device' || n === name || n === name + '-journal'))
        if (dbId) check(regular(lstatSync(database, { bigint: true })) === dbId)
      }
      function current() {
        if (lost || fd === undefined) return false
        try {
          layout()
          return true
        } catch {
          lost = true
          return false
        }
      }
      layout()
      if (!fresh) dbId = regular(lstatSync(database, { bigint: true }))
      let key: KeyObject | undefined = device.key
      const storage: LocalStorage = Object.freeze({
        root,
        get key() {
          check(key)
          return key
        },
        current,
      })
      const initial = openDatabase(storage, login)
      const previous = new Map<string, LocalItem>()
      try {
        dbId = regular(lstatSync(database, { bigint: true }))
        for (const ref of initial.index().records) previous.set(ref.item.localId, ref.item)
      } finally {
        initial.close()
      }
      check(current() && valid(binding))
      let started = false
      let checking: Promise<boolean> | undefined
      const active = () => !closing && !binding.signal.aborted && current()
      const publicStorage: LocalStorage = Object.freeze({
        root,
        current: () => !closing && current(),
        get key() {
          check(active())
          return storage.key
        },
      })
      const result: DeviceWriter = Object.freeze({
        deviceScope,
        storage: publicStorage,
        async recover(item) {
          if (!active()) return 'blocked'
          if (checking) {
            lost = true
            return 'blocked'
          }
          try {
            checking = Promise.resolve().then(() => protection.isAsyncEncryptionAvailable())
            check((await checking) === true)
            if (!active()) return 'blocked'
            if (item === null) {
              check(!started)
              started = true
            } else {
              check(started && Object.isFrozen(item) && isDeepStrictEqual(previous.get(item.localId), item))
              previous.delete(item.localId)
            }
            return 'closed'
          } catch {
            lost = true
            return 'blocked'
          } finally {
            checking = undefined
          }
        },
        close() {
          // C6 needs ownership for its final transaction after login revocation.
          // The provider calls this only after C6 and the native owner close.
          return (closing ??= Promise.resolve().then(async () => {
            try {
              if (checking) await checking
              check(current() && fd !== undefined && (!started || !previous.size))
              const final = openDatabase(storage, login)
              try {
                const ledger = final.index()
                check(!ledger.dirty && ledger.records.every((r) => r.item.state === 'ready'))
              } finally {
                final.close()
              }
              check(current())
              closeSync(fd)
              fd = undefined
              writers.delete(base)
              return closed
            } catch {
              lost = true
              return blocked
            } finally {
              key = undefined
              previous.clear()
            }
          }))
        },
      })
      issued.add(binding.signal)
      handedOff = true
      return result
    } catch {
      return null
    } finally {
      if (!handedOff) {
        if (fd !== undefined)
          try {
            closeSync(fd)
          } catch {
            // Never retry a numeric descriptor or admit another writer when
            // releasing an unissued lease could not be confirmed.
            writer = undefined
          }
        if (writer) writers.delete(writer)
      }
    }
  }
}
