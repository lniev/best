import { createCipheriv, createHash, pbkdf2Sync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  decryptChromiumValue, deriveChromiumKey, getLinuxChromiumKey, getWindowsChromiumKey,
} from '../../../../../src/main/browser/cookie-import/decrypt'

it('decrypts a macOS v10 cookie and validates the schema v24 host hash', () => {
  const key = pbkdf2Sync('test-password', 'saltysalt', 1003, 16, 'sha1')
  const host = 'example.com'
  const plain = Buffer.concat([createHash('sha256').update(host).digest(), Buffer.from('cookie-value')])
  const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '))
  const encrypted = Buffer.concat([Buffer.from('v10'), cipher.update(plain), cipher.final()])
  expect(decryptChromiumValue(encrypted, { mode: 'aes-128-cbc', keysByVersion: { v10: key } }, host, 24))
    .toBe('cookie-value')
  expect(decryptChromiumValue(encrypted, { mode: 'aes-128-cbc', keysByVersion: { v10: key } }, 'other.test', 24))
    .toBeNull()
})

it('refuses app-bound v20 values and garbage input', () => {
  const key = { mode: 'aes-128-cbc' as const, keysByVersion: { v10: Buffer.alloc(16) } }
  expect(decryptChromiumValue(Buffer.from('v20not-decryptable'), key, 'example.com', 24)).toBeNull()
  expect(decryptChromiumValue(Buffer.from('random'), key, 'example.com', 24)).toBeNull()
})

it('unwraps the Windows Local State DPAPI key and decrypts AES-GCM v10 with host hash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'best-dpapi-test-'))
  const appKey = Buffer.alloc(32, 7)
  try {
    writeFileSync(join(dir, 'Local State'), JSON.stringify({
      os_crypt: { encrypted_key: Buffer.concat([Buffer.from('DPAPI'), appKey]).toString('base64') },
    }))
    const key = await getWindowsChromiumKey(join(dir, 'Local State'), async () => appKey)
    expect(key).toMatchObject({ mode: 'aes-256-gcm' })
    expect(key?.keysByVersion.v10).toEqual(appKey)
    const host = 'example.com'
    const nonce = Buffer.alloc(12, 3)
    const cipher = createCipheriv('aes-256-gcm', appKey, nonce)
    const plain = Buffer.concat([createHash('sha256').update(host).digest(), Buffer.from('windows-secret')])
    const encrypted = Buffer.concat([
      Buffer.from('v10'), nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag(),
    ])
    expect(decryptChromiumValue(encrypted, key!, host, 24)).toBe('windows-secret')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('builds Linux v10 peanuts and v11 Secret Service keys from separate key material', async () => {
  const key = await getLinuxChromiumKey('chrome', async () => 'keyring-secret')
  expect(key.keysByVersion.v10).toEqual(deriveChromiumKey('peanuts', 1))
  expect(key.keysByVersion.v11).toEqual(deriveChromiumKey('keyring-secret', 1))
  expect(key.keysByVersion.v10).not.toEqual(key.keysByVersion.v11)
  const fallback = await getLinuxChromiumKey('chrome', async () => null)
  expect(fallback.keysByVersion.v10).toBeDefined()
  expect(fallback.keysByVersion.v11).toBeUndefined()
})
