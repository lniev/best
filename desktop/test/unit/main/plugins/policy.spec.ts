import { createHash } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { desktopConfig } from '../../../../src/main/config'
import { verifyDocument } from '../../../../src/main/plugins/document'
import { pluginPolicy } from '../../../../src/main/plugins/policy'

const url = 'https://calendar.example.org/month'
const config = desktopConfig(true, { BEST_DESKTOP_API_ORIGIN: 'https://api.example.org' })
const body = Buffer.from('<h1>日历</h1>')
const digest = createHash('sha256').update(body).digest('hex')
const policy = pluginPolicy(config, {
  PLUGIN_PROTECTED_DOMAINS: 'best.example.org,auth.example.net',
  BEST_DESKTOP_PLUGIN_EMBEDS: JSON.stringify({ [url]: digest, 'https://*.example.org/': digest }),
})

afterEach(() => vi.restoreAllMocks())

it('checks protected names, CNAME chains and all addresses independently of embedding', async () => {
  const aliases = vi.spyOn(Resolver.prototype, 'resolveCname').mockResolvedValue([])
  vi.spyOn(Resolver.prototype, 'resolve4').mockResolvedValue(['93.184.216.34'])
  const ipv6 = vi.spyOn(Resolver.prototype, 'resolve6').mockResolvedValue([])
  const signal = new AbortController().signal
  for (const address of ['https://api.example.org/', 'https://app.best.example.org/', 'https://auth.example.net/',
    'https://[::1]/', 'https://127.1/', 'https://user:secret@calendar.example.org/month', url + '?'])
    await expect(policy.resolve(address, signal)).rejects.toThrow()
  expect(aliases).not.toHaveBeenCalled()
  expect([...policy.embeds]).toEqual([[url, digest]])
  expect(await policy.resolve(url + 'ly', signal)).toBe('93.184.216.34')
  expect(aliases).toHaveBeenCalledWith('calendar.example.org.')
  aliases.mockResolvedValueOnce(['auth.example.net.'])
  await expect(policy.resolve(url, signal)).rejects.toThrow()
  aliases.mockResolvedValueOnce(['calendar.example.org'])
  await expect(policy.resolve(url, signal)).rejects.toThrow()
  for (const address of ['::ffff:127.0.0.1', '::1', '2001:db8::1', 'fc00::1', '2002::1']) {
    ipv6.mockResolvedValueOnce([address])
    await expect(policy.resolve(url, signal)).rejects.toThrow()
  }
  ipv6.mockRejectedValueOnce(new Error('timeout'))
  await expect(policy.resolve(url, signal)).rejects.toThrow()
  await expect(policy.resolve(url, AbortSignal.abort())).rejects.toThrow()
})

it('keeps the audited CSP, rejects redirects and distinguishes refusal from content changes', () => {
  const headers = { 'content-type': 'text/html;charset=utf-8' }
  const result = verifyDocument(200, { ...headers, 'content-security-policy': "script-src 'none'" }, body, digest)
  expect(result).toMatchObject({ status: 'ok', policy: expect.stringContaining("script-src 'none'") })
  expect(verifyDocument(302, { location: url }, body, digest).status).toBe('blocked')
  expect(verifyDocument(200, headers, Buffer.from('different'), digest).status).toBe('blocked')
  expect(verifyDocument(200, { ...headers, refresh: '1' }, body, digest).status).toBe('blocked')
  expect(verifyDocument(200, { ...headers, 'x-frame-options': 'DENY' }, body, digest).status).toBe('denied')
  expect(verifyDocument(200, { ...headers, 'content-security-policy': "frame-ancestors 'none'" }, body, digest).status)
    .toBe('denied')
  expect(verifyDocument(500, headers, body, digest).status).toBe('failed')
})
