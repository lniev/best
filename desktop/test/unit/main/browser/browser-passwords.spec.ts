import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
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

import { createBrowserPasswordVault } from '../../../../src/main/browser/browser-passwords'

it('encrypts saved passwords, updates matching logins and removes entries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'best-password-vault-'))
  const file = join(dir, 'passwords.json')
  try {
    let now = 1000
    const vault = createBrowserPasswordVault({ file, now: () => now++ })
    expect(vault.import([{ origin: 'https://example.com', username: 'me', password: 'first' }]))
      .toEqual({ added: 1, updated: 0 })
    expect(vault.import([{ origin: 'https://example.com', username: 'me', password: 'second' }]))
      .toEqual({ added: 0, updated: 1 })
    const list = vault.list()
    expect(list).toEqual([expect.objectContaining({ origin: 'https://example.com', username: 'me' })])
    expect(Object.keys(list[0])).not.toContain('password')
    expect(vault.reveal(list[0].id)).toBe('second')
    expect(readFileSync(file, 'utf8')).not.toContain('second')
    expect(vault.remove(list[0].id)).toBe(true)
    expect(vault.list()).toEqual([])
    vault.import([{ origin: 'https://other.example', username: '', password: 'secret' }])
    vault.clear()
    expect(vault.list()).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
