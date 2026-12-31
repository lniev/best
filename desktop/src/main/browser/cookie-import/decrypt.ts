import { execFile } from 'node:child_process'
import { createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { ChromiumKey } from './types'
import type { ResolvedCookieSource } from './sources'

export type { ChromiumKey }

const IV = Buffer.alloc(16, ' ')
const HASH_VERSION = 24
const DPAPI_PREFIX = Buffer.from('DPAPI', 'utf8')

function runProgram(file: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      timeout: 30_000,
      encoding: 'utf8',
      env: env ? { ...process.env, ...env } : process.env,
      windowsHide: true,
    }, (error, stdout) => {
      if (error) reject(error)
      else resolve(typeof stdout === 'string' ? stdout : '')
    })
  })
}

function runSecurity(args: string[]): Promise<string> {
  return runProgram('security', args)
}

export function deriveChromiumKey(secret: string | Buffer, iterations: number): Buffer {
  return pbkdf2Sync(secret, 'saltysalt', iterations, 16, 'sha1')
}

export async function getMacChromiumKey(service: string, account: string): Promise<ChromiumKey | null> {
  try {
    const password = (await runSecurity([
      'find-generic-password', '-s', service, '-a', account, '-w',
    ])).trim()
    const key = deriveChromiumKey(password, 1003)
    return { mode: 'aes-128-cbc', keysByVersion: { v10: key, v11: key } }
  } catch {
    return null
  }
}

function dpapiPowerShell(blobBase64: string): Promise<string> {
  const script = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Security',
    '$blob=[Convert]::FromBase64String($env:BEST_DPAPI_BLOB)',
    '$plain=[System.Security.Cryptography.ProtectedData]::Unprotect($blob,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Convert]::ToBase64String($plain)',
  ].join(';')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return runProgram('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded,
  ], { BEST_DPAPI_BLOB: blobBase64 })
}

export async function getWindowsChromiumKey(
  localStatePath: string | undefined,
  unprotect: (blob: Buffer) => Promise<Buffer> = async (blob) =>
    Buffer.from((await dpapiPowerShell(blob.toString('base64'))).trim(), 'base64'),
): Promise<ChromiumKey | null> {
  if (!localStatePath) return null
  let osCrypt: unknown
  try {
    const state = JSON.parse(readFileSync(localStatePath, 'utf8')) as { os_crypt?: { encrypted_key?: unknown } }
    osCrypt = state.os_crypt?.encrypted_key
  } catch {
    return null
  }
  if (typeof osCrypt !== 'string' || !osCrypt) return null
  let wrapped: Buffer
  try {
    wrapped = Buffer.from(osCrypt, 'base64')
  } catch {
    return null
  }
  if (wrapped.length <= DPAPI_PREFIX.length || !wrapped.subarray(0, DPAPI_PREFIX.length).equals(DPAPI_PREFIX)) return null
  try {
    const key = await unprotect(wrapped.subarray(DPAPI_PREFIX.length))
    if (!key || key.length === 0) return null
    const cbc = key.length === 32 ? pbkdf2Sync(key, 'saltysalt', 1, 16, 'sha1') : undefined
    return {
      mode: 'aes-256-gcm',
      keysByVersion: { v10: key },
      ...(cbc ? { fallbackCbcKeysByVersion: { v10: cbc } } : {}),
    }
  } catch {
    return null
  }
}

export async function getLinuxChromiumKey(
  app: string | undefined,
  lookup: (application: string) => Promise<string | null> = async (application) => {
    try {
      const secret = (await runProgram('secret-tool', ['lookup', 'application', application])).trim()
      return secret || null
    } catch {
      return null
    }
  },
): Promise<ChromiumKey> {
  const basic = deriveChromiumKey('peanuts', 1)
  const secret = app ? await lookup(app) : null
  const keyring = secret ? deriveChromiumKey(secret, 1) : null
  return {
    mode: 'aes-128-cbc',
    keysByVersion: {
      v10: basic,
      ...(keyring ? { v11: keyring } : {}),
    },
  }
}

export async function getChromiumKey(source: ResolvedCookieSource): Promise<ChromiumKey | null> {
  const platform = source.platform ?? process.platform
  if (source.keyProvider === 'windows-dpapi' || (platform === 'win32' && source.kind === 'chromium')) {
    return getWindowsChromiumKey(source.localStatePath)
  }
  if (source.keyProvider === 'linux-secret-service' || (platform === 'linux' && source.kind === 'chromium')) {
    return getLinuxChromiumKey(source.keychainIdentifier ?? source.family)
  }
  if (source.keychain) return getMacChromiumKey(source.keychain.service, source.keychain.account)
  return null
}

function decodeValue(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return bytes.toString('latin1')
  }
}

function decryptCbc(data: Buffer, key: Buffer): Buffer | null {
  if (data.length === 0 || data.length % 16 !== 0) return null
  try {
    const decipher = createDecipheriv('aes-128-cbc', key, IV)
    decipher.setAutoPadding(false)
    const plain = Buffer.concat([decipher.update(data), decipher.final()])
    const padding = plain[plain.length - 1] ?? 0
    if (padding < 1 || padding > 16 || padding > plain.length) return null
    for (let i = plain.length - padding; i < plain.length; i++) {
      if (plain[i] !== padding) return null
    }
    return plain.subarray(0, plain.length - padding)
  } catch {
    return null
  }
}

function decryptGcm(data: Buffer, key: Buffer): Buffer | null {
  if (data.length < 28) return null
  const nonce = data.subarray(0, 12)
  const authTag = data.subarray(data.length - 16)
  const cipherText = data.subarray(12, data.length - 16)
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce)
    decipher.setAuthTag(authTag)
    return Buffer.concat([decipher.update(cipherText), decipher.final()])
  } catch {
    return null
  }
}

function decryptWithKey(version: string, data: Buffer, key: ChromiumKey): Buffer | null {
  if (version === 'v20') return null
  if (key.mode === 'aes-256-gcm') {
    const value = key.keysByVersion[version] ?? Object.values(key.keysByVersion)[0]
    const plain = value ? decryptGcm(data, value) : null
    if (plain) return plain
    const fallback = key.fallbackCbcKeysByVersion?.[version]
    if (fallback && version === 'v10') return decryptCbc(data, fallback)
    return null
  }
  if (version === 'v12') {
    if (!key.portalKeys?.length) return null
    for (const portalKey of key.portalKeys) {
      const value = decryptGcm(data, portalKey)
      if (value) return value
    }
    return null
  }
  if (version !== 'v10' && version !== 'v11') return null
  const value = key.keysByVersion[version]
  if (!value) return null
  return decryptCbc(data, value)
}

/**
 * Decrypt a Chromium encrypted cookie value. v20 uses Chrome's app-bound
 * encryption and is deliberately not supported; the caller reports it as a
 * warning rather than guessing a key.
 */
export function decryptChromiumValue(
  encrypted: Buffer,
  key: ChromiumKey,
  host: string,
  schemaVersion: number | null,
): string | null {
  if (!encrypted.length) return null
  const version = encrypted.subarray(0, 3).toString('utf8')
  if (!/^v\d\d$/.test(version) || version === 'v20') return null
  const plain = decryptWithKey(version, encrypted.subarray(3), key)
  if (!plain) return null
  if (schemaVersion !== null && schemaVersion >= HASH_VERSION) {
    const expected = createHash('sha256').update(host).digest()
    if (plain.length < 32 || !plain.subarray(0, 32).equals(expected)) return null
    return decodeValue(plain.subarray(32))
  }
  return decodeValue(plain)
}

export function encryptedCookieVersion(encrypted: Uint8Array): string | null {
  const bytes = Buffer.from(encrypted)
  if (bytes.length < 3) return null
  const version = bytes.subarray(0, 3).toString('utf8')
  return /^v\d\d$/.test(version) ? version : null
}
