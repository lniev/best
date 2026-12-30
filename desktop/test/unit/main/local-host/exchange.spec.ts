import { createPublicKey, randomUUID, verify } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { deployment, mayRelease } from '../../../../src/main/local-host/deployment'
import { exchange, readLogin } from '../../../../src/main/local-host/exchange'
import { LOCAL_PROFILE_ID } from '../../../../src/shared/local-profile'
import { identity, newSettings, vault } from '../../../../src/main/local-host/vault'
import { fixture } from './host.fixture'

it('never accepts the on-device profile ID as an authenticated account', () => {
  const { auth, login } = fixture()
  const claims = { sub: String(LOCAL_PROFILE_ID), sid: login.sessionId, exp: login.expiresAt / 1000 }
  const accessToken = 'x.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.x'
  expect(() => readLogin({
    ...auth,
    data: { ...auth.data, user: { id: LOCAL_PROFILE_ID, username: 'guest' }, accessToken },
  })).toThrow()
})

it('isolates encrypted settings by endpoint and account, refuses unavailable protection and erases on request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'best-local-vault-'))
  try {
    const { config, stop } = fixture()
    const data = newSettings()
    const memory = new Map<string, string>()
    const protection = {
      isEncryptionAvailable: () => true,
      encryptStringAsync: async (value: string) => {
        const handle = randomUUID()
        memory.set(handle, value)
        return Buffer.from(handle)
      },
      decryptStringAsync: async (handle: Buffer) => ({ result: memory.get(handle.toString())!, shouldReEncrypt: false }),
    }
    const store = vault(root, protection, config, 7)
    expect(await store.load()).toBeUndefined()
    await store.save(data, stop.signal)
    expect(await store.load()).toEqual(data)
    expect(await vault(root, protection, config, 8).load()).toBeUndefined()
    expect(await vault(root, protection, { ...config, endpoint: 'tls://localhost:443' }, 7).load()).toBeUndefined()
    const dir = join(root, 'local-mcp')
    const file = join(dir, (await readdir(dir))[0])
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(await readFile(file, 'utf8')).not.toContain(data.privateKey)
    await expect(store.save(newSettings(), AbortSignal.abort())).rejects.toThrow()
    expect(await store.load()).toEqual(data)
    protection.isEncryptionAvailable = () => false
    await expect(store.load()).rejects.toThrow()
    protection.isEncryptionAvailable = () => true
    await store.erase()
    expect(await store.load()).toBeUndefined()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it.each(['pair', 'connect', 'revoke'] as const)('signs a single login-bound D1 challenge for %s', async action => {
  const { config, login, stop, lease } = fixture()
  const settings = { ...newSettings(), deviceId: action === 'pair' ? null : lease.deviceId, revoking: action === 'revoke' }
  const { publicKey } = identity(settings)
  const nonce = 'n'.repeat(43)
  const expiresAt = Date.now() + 30_000
  const send = vi.fn(async (api: string, access: string, body: object) => {
    expect(api).toBe(config.api)
    expect(access).toBe(login.accessToken)
    expect(JSON.stringify(body)).not.toContain(settings.privateKey)
    if (!('signature' in body)) {
      expect(body).toEqual({ kind: 'challenge', action, deviceId: settings.deviceId, publicKey })
      return { kind: 'challenge', nonce, expiresAt, userId: 7, sessionId: login.sessionId }
    }
    const bytes = Buffer.from(JSON.stringify([
      'best-device-session/1', config.endpoint, action, settings.deviceId, publicKey, 7, login.sessionId, nonce, expiresAt,
    ]))
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), type: 'spki', format: 'der' })
    expect(verify(null, bytes, key, Buffer.from(String(body.signature), 'base64'))).toBe(true)
    return action === 'revoke' ? { kind: 'revoked' } : { kind: 'ticket', ticket: 't'.repeat(43) }
  })
  expect(await exchange(config, login, settings, action, () => true, stop.signal, send))
    .toBe(action === 'revoke' ? undefined : 't'.repeat(43))
  expect(send).toHaveBeenCalledTimes(2)
})

it.each(['expired', 'other login', 'extra field', 'cancelled', 'foreground lost'])('refuses %s before signing', async mode => {
  const { config, login, stop } = fixture()
  let current = true
  const send = vi.fn(async () => {
    if (mode === 'cancelled') stop.abort()
    if (mode === 'foreground lost') current = false
    return {
      kind: 'challenge', userId: 7, sessionId: mode === 'other login' ? randomUUID() : login.sessionId,
      nonce: 'n'.repeat(43), expiresAt: Date.now() + (mode === 'expired' ? -1 : 10_000),
      ...(mode === 'extra field' && { endpoint: 'other' }),
    }
  })
  await expect(exchange(config, login, newSettings(), 'pair', () => current, stop.signal, send)).rejects.toThrow()
  expect(send).toHaveBeenCalledOnce()
})

it('accepts only trusted profiles and explicit output shapes', () => {
  const { api, config, auth } = fixture()
  const service = config.services[0]
  expect(mayRelease(service, 'convert', { cm: 125 })).toBe(true)
  expect(mayRelease(service, 'convert', { cm: '125' })).toBe(false)
  expect(mayRelease(service, 'convert', { cm: 125, other: true })).toBe(false)
  expect(mayRelease(service, 'other', { cm: 125 })).toBe(false)
  expect(() => deployment(JSON.stringify(config), 'https://different.invalid')).toThrow()
  expect(() => deployment(JSON.stringify(config).replace('converter', '../converter'), api)).toThrow()
  expect(() => deployment(JSON.stringify(config).replace('number', 'string'), api)).toThrow()
  expect(() => readLogin({ ...auth, data: { ...auth.data, user: { id: 12, username: 'wrong' } } })).toThrow()
})
