import {
  createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes,
} from 'node:crypto'
import { constants, renameSync } from 'node:fs'
import { lstat, mkdir, open, readdir, rmdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { check } from '../device/channel'
import { isTag, type Items, type Ledger } from './records'

export type Protection = Pick<Electron.SafeStorage, 'isAsyncEncryptionAvailable' |
  'encryptStringAsync' | 'decryptStringAsync' | 'getSelectedStorageBackend'>

const maxIndex = 2 * 1024 * 1024
const maxResult = 512 * 1024
const indexName = 'index'
const pending = 'pending'
const blob = (key: string) => createHash('sha256').update(key).digest('hex')

function encrypt(key: Buffer, owner: string, data: unknown) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(owner))
  const encrypted = cipher.update(JSON.stringify(data), 'utf8')
  return Buffer.concat([iv, encrypted, cipher.final(), cipher.getAuthTag()])
}

function decrypt(key: Buffer, owner: string, bytes: Buffer) {
  check(bytes.length > 28)
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  cipher.setAAD(Buffer.from(owner))
  cipher.setAuthTag(bytes.subarray(-16))
  return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString('utf8'))
}

async function read(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    const info = await file.stat()
    check(info.isFile() && info.nlink === 1 && info.uid === process.getuid?.() &&
      !(info.mode & 0o077) && info.size > 0 && info.size <= limit)
    const bytes = Buffer.alloc(info.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset)
      check(bytesRead > 0)
      offset += bytesRead
    }
    return bytes
  } finally {
    await file.close()
  }
}

async function write(path: string, bytes: Buffer, limit: number) {
  check(bytes.length <= limit)
  const file = await open(path, 'wx', 0o600)
  try {
    try {
      await file.writeFile(bytes)
      await file.sync()
    } finally {
      await file.close()
    }
  } catch (error) {
    await unlink(path).catch(() => {})
    throw error
  }
}

async function syncDirectory(dir: string) {
  const file = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    await file.sync()
  } finally {
    await file.close()
  }
}

async function directory(path: string) {
  const info = await lstat(path)
  check(info.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o077))
  return info
}

export async function openVault(root: string, api: string, protection: Protection, guard: () => void) {
  const owner = 'best-plugin-tasks/1/' + api
  const dir = join(root, 'plugin-tasks-' + createHash('sha256').update(owner).digest('hex'))
  const index = join(dir, indexName)
  const temporary = join(dir, pending)
  check(await protection.isAsyncEncryptionAvailable())
  if (process.platform === 'linux') {
    check(['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'].includes(protection.getSelectedStorageBackend()))
  }
  guard()
  const created = await mkdir(dir, { recursive: true, mode: 0o700 })
  const base = await directory(dir)
  const key = Buffer.alloc(32)
  const indexKey = () => Buffer.from(hkdfSync('sha256', key, owner, 'index', 32))
  let sealed: Buffer
  let saved: Ledger | undefined
  let cleanupFailed = false

  async function verify() {
    const info = await directory(dir)
    check(info.dev === base.dev && info.ino === base.ino)
  }

  try {
    if (created) {
      key.set(randomBytes(32))
      sealed = await protection.encryptStringAsync(key.toString('hex'))
    } else {
      // An existing directory with a missing or unreadable index may have
      // outstanding receipts. Never reinitialize it as an empty login.
      const bytes = await read(index, maxIndex)
      const size = bytes.readUInt32BE()
      check(size > 0 && size <= 16384 && bytes.length > size + 4)
      sealed = bytes.subarray(4, 4 + size)
      const { result, shouldReEncrypt } = await protection.decryptStringAsync(sealed)
      check(isTag(result))
      key.write(result, 'hex')
      saved = decrypt(indexKey(), owner, bytes.subarray(4 + size))
      check(saved && isTag(saved.loginScope) && typeof saved.ended === 'boolean' && Array.isArray(saved.entries))
      if (shouldReEncrypt) sealed = await protection.encryptStringAsync(result)
      else sealed = Buffer.from(sealed)
    }
    check(sealed.length > 0 && sealed.length <= 16384)
    await verify()
    guard()
  } catch (error) {
    key.fill(0)
    if (created) {
      // Only remove an empty directory created by this failed initialization.
      await rmdir(dir).catch(() => {})
    }
    throw error
  }

  function mac(parts: readonly unknown[]) {
    return createHmac('sha256', key).update(JSON.stringify([owner, ...parts])).digest('hex')
  }

  async function collect(ledger: Ledger) {
    await verify()
    const retained = new Set(ledger.entries.flatMap(entry => entry.result ? [blob(entry.result)] : []))
    for (const name of await readdir(dir)) {
      if (name === pending || (isTag(name) && !retained.has(name))) await unlink(join(dir, name))
    }
  }

  async function result(ref: string): Promise<Items> {
    await verify()
    const bytes = await read(join(dir, blob(ref)), maxResult)
    return decrypt(Buffer.from(ref, 'hex'), owner, bytes)
  }

  // Only the index contains the random result keys. Orphan ciphertext from
  // a crash is unreferenced and collected on the next exclusive open.
  async function save(ledger: Ledger, beforeCommit: () => void, addition?: { ref: string, items: Items }) {
    await verify()
    const header = Buffer.alloc(4)
    header.writeUInt32BE(sealed.length)
    const bytes = Buffer.concat([header, sealed, encrypt(indexKey(), owner, ledger)])
    const retained = new Set(ledger.entries.map(entry => entry.result))
    const discarded = saved?.entries.filter(entry => entry.result && !retained.has(entry.result)) ?? []
    let staged = false
    let resultPath: string | undefined
    try {
      if (addition) {
        const path = join(dir, blob(addition.ref))
        await write(path, encrypt(Buffer.from(addition.ref, 'hex'), owner, addition.items), maxResult)
        resultPath = path
        await syncDirectory(dir)
      }
      await write(temporary, bytes, maxIndex)
      staged = true
      await verify()
      beforeCommit()
      // No await between the final authorization/abort check and commit.
      renameSync(temporary, index)
      saved = ledger
    } catch (error) {
      if (staged) await unlink(temporary).catch(() => {})
      if (resultPath) await unlink(resultPath).catch(() => {})
      throw error
    }
    // A completed rename must never be reported to K as a rejected write.
    try {
      await syncDirectory(dir)
      for (const { result } of discarded) {
        if (result) await unlink(join(dir, blob(result))).catch(error => {
          if (error.code !== 'ENOENT') throw error
        })
      }
    } catch {
      cleanupFailed = true
    }
  }

  return {
    mac, save, collect, result,
    async discardUnused() {
      if (created && !saved) await rmdir(dir).catch(() => {})
    },
    async purge(loginScope: string) {
      if (saved?.loginScope !== loginScope) return
      const empty = { loginScope, ended: true, entries: [] }
      if (!saved.ended) await save(empty, guard)
      await collect(empty)
      check(!cleanupFailed)
    },
    saved: () => saved,
    healthy: () => !cleanupFailed,
    destroy() { key.fill(0); saved = undefined },
  }
}
