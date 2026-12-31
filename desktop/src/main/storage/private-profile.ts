import { createHash, randomFillSync } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { ensure, HistoryBusyError } from '../agent/errors'
import { LOCAL_PROFILE_ID } from '../../shared/local-profile'

// A storage/partition name, never a server origin. Local history stays on this
// device even if a subsequent launch changes or omits the Best API endpoint.
export const LOCAL_PROFILE_SCOPE = 'best-local-profile'
const localScope = JSON.stringify(['best.desktop.guest', LOCAL_PROFILE_ID])
const deviceScope = JSON.stringify(['best.desktop.history'])
const sessionScope = JSON.stringify(['best.desktop.sessions'])
const sessionMarker = '.history-initialized'

// Adapted from Orca's shared/secure-storage/owned-private-directory.ts and
// main/sqlite/harden-database-files.ts (MIT, desktop/third-party/orca-LICENSE.txt).
// Refuse changed permissions rather than chmod a path that might be an alias.
function owned(info: BigIntStats, kind: 'root' | 'directory' | 'file') {
  ensure(info.uid === BigInt(process.getuid!()) && !info.isSymbolicLink())
  if (kind === 'root') ensure(info.isDirectory() && !(info.mode & 0o022n))
  else if (kind === 'directory') ensure(info.isDirectory() && (info.mode & 0o7777n) === 0o700n)
  else ensure(info.isFile() && info.nlink === 1n && (info.mode & 0o7777n) === 0o600n)
  return [info.dev, info.ino, info.birthtimeNs].join(':')
}

const writers = new Set<string>()
const noFollow = process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW
const create = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow

function entry(path: string) {
  return owned(lstatSync(path, { bigint: true }), 'file')
}

function keyStamp(info: BigIntStats) {
  ensure(info.size === 32n)
  return [owned(info, 'file'), info.ctimeNs, info.mtimeNs].join(':')
}

export function openPrivateProfile(root: string, api: string, userId: number, beforeCreate?: () => void) {
  ensure(typeof process.getuid === 'function' && Number.isSafeInteger(userId) && userId > 0)
  if (userId === LOCAL_PROFILE_ID) ensure(api === LOCAL_PROFILE_SCOPE)
  else {
    const origin = new URL(api)
    ensure(
      origin.origin === api &&
        (origin.protocol === 'https:' || (origin.protocol === 'http:' && origin.hostname === '127.0.0.1')),
    )
  }
  const scope = userId === LOCAL_PROFILE_ID
    ? localScope
    : JSON.stringify(['best.desktop.local', api, userId])
  return openScope(root, scope, beforeCreate)
}

// Never reuse the earlier project-only index or a login's history key.
export function openDeviceProfile(root: string) {
  return openScope(root, deviceScope)
}

export function openExistingDeviceProfile(root: string) {
  if (!lstatSync(scopeDirectory(root, deviceScope), { throwIfNoEntry: false })) return
  return openDeviceProfile(root)
}

function scopeDirectory(profile: string, scope: string) {
  return join(profile, 'agent-' + createHash('sha256').update(scope).digest('hex'))
}

export function openExistingLocalProfile(root: string) {
  if (!lstatSync(scopeDirectory(root, localScope), { throwIfNoEntry: false })) return
  return openScope(root, localScope)
}

function canonicalDirectory(root: string) {
  ensure(typeof process.getuid === 'function')
  ensure(isAbsolute(root) && !/\.asar(\/|$)/i.test(root))
  const profile = realpathSync.native(root)
  const selected =
    process.platform === 'darwin' ? resolve(root).replace(/^\/(?=tmp\/|var\/)/, '/private/') : resolve(root)
  ensure(profile.normalize() === selected.normalize())
  return profile
}

// Unlike account profiles the session database lives directly in its own
// private directory. Other session files may already be present.
export function openSessionProfile(home: string, beforeCreate?: () => void) {
  ensure(isAbsolute(home) && resolve(home) === home && !/\.asar(\/|$)/i.test(home))
  if (!lstatSync(home, { throwIfNoEntry: false })) {
    const parent = canonicalDirectory(dirname(home))
    owned(lstatSync(parent, { bigint: true }), 'root')
    mkdirSync(home, { mode: 0o700 })
  }
  const directory = canonicalDirectory(home)
  owned(lstatSync(directory, { bigint: true }), 'directory')
  const has = (file: string) => !!lstatSync(join(directory, file), { throwIfNoEntry: false })
  const fresh = !has('history.sqlite')
  ensure(fresh === !has('history.key'))
  if (has(sessionMarker)) {
    entry(join(directory, sessionMarker))
    ensure(!fresh)
  }
  if (fresh) ensure(!['-journal', '-shm', '-wal'].some(suffix => has('history.sqlite' + suffix)))
  return openFiles(directory, sessionScope, directory, beforeCreate, fresh)
}

// A missing pair after successful initialization must never resurrect an
// obsolete device backup. Existing profiles can predate this marker.
export function markSessionInitialized(files: ReturnType<typeof openSessionProfile>) {
  files.check()
  const marker = join(dirname(files.path), sessionMarker)
  if (!lstatSync(marker, { throwIfNoEntry: false })) {
    const fd = openSync(marker, create, 0o600)
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }
  entry(marker)
}

// Only unwind our own empty, rolled-back pair. On any ambiguity leave the
// files untouched so the next open fails closed.
export function discardEmptySession(files: ReturnType<typeof openSessionProfile>) {
  if (!files.fresh) return
  files.check()
  const directory = dirname(files.path)
  if (lstatSync(join(directory, sessionMarker), { throwIfNoEntry: false })) return
  if (lstatSync(files.path).size || lstatSync(files.path + '-journal', { throwIfNoEntry: false })) return
  unlinkSync(files.path)
  unlinkSync(join(directory, 'history.key'))
}

function openScope(root: string, scope: string, beforeCreate?: () => void) {
  const profile = canonicalDirectory(root)
  return openFiles(profile, scope, scopeDirectory(profile, scope), beforeCreate)
}

function openFiles(profile: string, scope: string, directory: string, beforeCreate?: () => void, freshSession?: boolean) {
  const base = owned(lstatSync(profile, { bigint: true }), 'root')
  const path = join(directory, 'history.sqlite')
  const secret = join(directory, 'history.key')
  if (writers.has(directory)) throw new HistoryBusyError()
  writers.add(directory)
  const key = Buffer.alloc(32)
  let released = false
  function release() {
    if (released) return
    released = true
    key.fill(0)
    writers.delete(directory)
  }
  try {
    const fresh = freshSession ?? !lstatSync(directory, { throwIfNoEntry: false })
    if (fresh && beforeCreate) {
      beforeCreate()
      ensure(realpathSync.native(profile) === profile && owned(lstatSync(profile, { bigint: true }), 'root') === base)
    }
    if (fresh && freshSession === undefined) mkdirSync(directory, { mode: 0o700 })
    const account = owned(lstatSync(directory, { bigint: true }), 'directory')
    if (fresh) {
      randomFillSync(key)
      const fd = openSync(secret, create, 0o600)
      try {
        writeFileSync(fd, key)
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      closeSync(openSync(path, create, 0o600))
    }
    // A partial first creation or a missing key is not a fresh account.
    const stamp = keyStamp(lstatSync(secret, { bigint: true }))
    if (!fresh) {
      const fd = openSync(secret, constants.O_RDONLY | constants.O_NONBLOCK | noFollow)
      try {
        ensure(keyStamp(fstatSync(fd, { bigint: true })) === stamp)
        ensure(readSync(fd, key, 0, key.length, 0) === key.length)
      } finally {
        closeSync(fd)
      }
    }
    const database = entry(path)
    function check() {
      ensure(
        realpathSync.native(directory) === directory &&
          owned(lstatSync(profile, { bigint: true }), 'root') === base,
      )
      ensure(owned(lstatSync(directory, { bigint: true }), 'directory') === account)
      ensure(entry(path) === database && keyStamp(lstatSync(secret, { bigint: true })) === stamp)
      for (const suffix of ['-wal', '-shm', '-journal']) {
        const info = lstatSync(path + suffix, { bigint: true, throwIfNoEntry: false })
        if (info) ensure(suffix === '-journal' && owned(info, 'file'))
      }
    }
    check()
    return { path, fresh, key, owner: JSON.stringify([profile, scope]), check, release }
  } catch (error) {
    release()
    throw error
  }
}
