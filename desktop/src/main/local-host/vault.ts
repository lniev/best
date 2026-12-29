import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { check, digest, uuid } from '../device/channel'
import type { Deployment } from './deployment'

export type Protection = Pick<Electron.SafeStorage, 'isEncryptionAvailable' | 'encryptStringAsync' | 'decryptStringAsync'>
export type Settings = {
  privateKey: string
  deviceId: string | null
  added: string[]
  revoking: boolean
}

export function newSettings(): Settings {
  const { privateKey } = generateKeyPairSync('ed25519')
  return {
    privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    deviceId: null, added: [], revoking: false,
  }
}

export function identity(settings: Settings) {
  const key = createPrivateKey({ key: Buffer.from(settings.privateKey, 'base64'), type: 'pkcs8', format: 'der' })
  check(key.asymmetricKeyType === 'ed25519')
  const bytes = createPublicKey(key).export({ format: 'der', type: 'spki' })
  return {
    publicKey: bytes.toString('base64'),
    keyHash: digest(bytes),
    sign: (data: Uint8Array) => sign(null, data, key),
  }
}

export function vault(root: string, protection: Protection, config: Deployment, userId: number) {
  const owner = digest(JSON.stringify(['best-local/1', config.api, config.endpoint, userId]))
  const dir = join(root, 'local-mcp')
  const path = join(dir, owner)
  async function prepare() {
    check(protection.isEncryptionAvailable())
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const stat = await lstat(dir)
    check(stat.isDirectory() && !(stat.mode & 0o077) && stat.uid === process.getuid?.())
  }
  return {
    async load(): Promise<Settings | undefined> {
      await prepare()
      const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
        .catch(error => {
          if (error.code !== 'ENOENT') throw error
          return undefined
        })
      if (!file) return
      try {
        const stat = await file.stat()
        check(stat.isFile() && stat.size <= 16384 && stat.uid === process.getuid?.() && !(stat.mode & 0o077))
        const { result } = await protection.decryptStringAsync(await file.readFile())
        const data: Settings & { owner: string } = JSON.parse(result)
        check(data.owner === owner && typeof data.revoking === 'boolean' &&
          (data.deviceId === null || uuid(data.deviceId)) &&
          Array.isArray(data.added) && data.added.every(id => typeof id === 'string'))
        identity(data)
        const { privateKey, deviceId, added, revoking } = data
        return { privateKey, deviceId, added, revoking }
      } finally {
        await file.close()
      }
    },
    async save(data: Settings, signal: AbortSignal) {
      await prepare()
      const bytes = await protection.encryptStringAsync(JSON.stringify({ ...data, owner }))
      signal.throwIfAborted()
      const temporary = join(dir, randomUUID())
      const file = await open(temporary, 'wx', 0o600)
      try {
        try {
          await file.writeFile(bytes)
          await file.sync()
        } finally {
          await file.close()
        }
        signal.throwIfAborted()
        await rename(temporary, path)
      } catch (error) {
        await unlink(temporary).catch(() => {})
        throw error
      }
    },
    async erase() {
      await prepare()
      await unlink(path)
    },
  }
}
