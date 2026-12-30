import { once } from 'node:events'
import { createServer } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import { desktopConfig, localOrigin } from '../../src/main/config'
import { allowRequest, assetPath, contentPolicy, serveRenderer } from '../../src/main/renderer'

describe('desktop origins', () => {
  const dev = {
    NODE_ENV_ELECTRON_VITE: 'development',
    ELECTRON_RENDERER_URL: 'http://127.0.0.1:5173/',
  }

  it('only uses Vite in unpackaged development', () => {
    expect(desktopConfig(false, dev)).toMatchObject({
      origin: 'http://127.0.0.1:5173', api: 'http://127.0.0.1:4310',
    })
    expect(desktopConfig(true, dev)).toMatchObject({ origin: localOrigin, api: undefined })
    expect(desktopConfig(false, { ELECTRON_RENDERER_URL: dev.ELECTRON_RENDERER_URL }).origin)
      .toBe(localOrigin)
    expect(() => desktopConfig(false, { ...dev, ELECTRON_RENDERER_URL: 'http://localhost:5173' }))
      .toThrow()
  })

  it.each([
    'http://example.org', 'https://user@example.org', 'https://example.org/api',
    'https://example.org/../', 'https://example.org?x', 'https://example.org#x',
    'http://127.0.0.1.evil:80', 'http://127.0.0.1:80000', 'http://2130706433:4310',
    localOrigin, 'file:///tmp/',
  ])('fails closed on invalid API configuration %s', (value) => {
    expect(desktopConfig(false, { ...dev, BEST_DESKTOP_API_ORIGIN: value }).api).toBeUndefined()
  })

  it('isolates backends including ports and development mode', () => {
    const env = { BEST_DESKTOP_API_ORIGIN: 'https://api.example.org:4430/' }
    const prod = desktopConfig(true, env)
    expect(prod.api).toBe('https://api.example.org:4430')
    expect(prod.partition).not.toBe(desktopConfig(false, { ...env, ...dev }).partition)
    expect(prod.partition).not.toBe(desktopConfig(true, {
      BEST_DESKTOP_API_ORIGIN: 'https://api.example.org',
    }).partition)
  })

  it('limits HMR and inline script execution to development', () => {
    const production = contentPolicy(desktopConfig(true, {}))
    expect(production).toContain("script-src 'self';")
    expect(production).toContain("default-src 'none'")
    expect(production).not.toContain('ws:')
    expect(contentPolicy(desktopConfig(false, dev))).toContain('ws://127.0.0.1:5173')
  })

  it('bounds Vite connections and retries only interrupted module reads once', async () => {
    const attempts = new Map<string, number>()
    let active = 0
    let peak = 0
    const server = createServer((req, res) => {
      const path = req.url!
      const count = (attempts.get(path) ?? 0) + 1
      attempts.set(path, count)
      if (path === '/broken.js' || (path === '/reset.js' && count === 1)) {
        req.socket.destroy()
        return
      }
      if (path === '/redirect.js') {
        res.writeHead(302, { location: '/other.js' }).end()
        return
      }
      if (path === '/missing.js') {
        res.writeHead(404).end()
        return
      }
      peak = Math.max(++active, peak)
      res.writeHead(200, { 'Content-Type': 'text/javascript' })
      res.write('export ')
      setTimeout(() => {
        active--
        res.end('default 1')
      }, 5)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Missing port')
      const origin = 'http://127.0.0.1:' + address.port
      const config = desktopConfig(false, { ...dev, ELECTRON_RENDERER_URL: origin })
      const load = (path: string, init?: RequestInit) =>
        serveRenderer(new Request(origin + path, init), config, vi.fn())
      const requests = Array.from({ length: 50 }, (_, n) => load('/' + n + '.js'))
      const responses = await Promise.all([...requests, load('/reset.js')])
      expect(peak).toBeGreaterThan(1)
      expect(peak).toBeLessThanOrEqual(12)
      expect(attempts.get('/reset.js')).toBe(2)
      for (const response of responses) {
        expect(response.headers.get('content-type')).toBe('text/javascript')
        expect(response.headers.get('content-security-policy')).toBe(contentPolicy(config))
        expect(await response.text()).toBe('export default 1')
      }
      await expect(load('/broken.js')).rejects.toThrow()
      expect(attempts.get('/broken.js')).toBe(2)
      await expect(load('/redirect.js')).rejects.toThrow()
      expect(attempts.get('/redirect.js')).toBe(1)
      expect(attempts.has('/other.js')).toBe(false)
      expect((await load('/missing.js')).status).toBe(404)
      expect(attempts.get('/missing.js')).toBe(1)
      await expect(load('/cancelled.js', { signal: AbortSignal.abort() })).rejects.toThrow()
      expect((await load('/api/auth/refresh')).status).toBe(403)
      expect((await load('/start', { method: 'POST' })).status).toBe(403)
      expect(attempts.has('/cancelled.js')).toBe(false)
      expect(attempts.has('/api/auth/refresh')).toBe(false)
      expect(attempts.has('/start')).toBe(false)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('only admits app pages, packaged assets, same-origin fetch and development HMR', () => {
    const config = desktopConfig(true, {})
    const app = new URL(localOrigin)
    const api = new URL('/api/auth/login', app)
    expect(allowRequest(config, app, 'mainFrame')).toBe(true)
    expect(allowRequest(config, app, 'subFrame')).toBe(false)
    expect(allowRequest(config, api, 'mainFrame')).toBe(false)
    expect(allowRequest(config, api, 'script')).toBe(false)
    expect(allowRequest(config, api, 'xhr')).toBe(true)
    expect(allowRequest(config, new URL('https://best.invalid.evil/assets/x.js'), 'script')).toBe(false)
    expect(allowRequest(config, new URL('file:///etc/hosts'), 'xhr')).toBe(false)
    const socket = new URL('ws://127.0.0.1:5173')
    expect(allowRequest(config, socket, 'webSocket')).toBe(false)
    expect(allowRequest(desktopConfig(false, dev), socket, 'webSocket')).toBe(true)
    socket.port = '5174'
    expect(allowRequest(desktopConfig(false, dev), socket, 'webSocket')).toBe(false)
  })

  it('serves the bundled document and chunks with no backend configured', async () => {
    const read = vi.fn(async (_url: string) => new Response('local', {
      headers: { 'content-type': 'text/html' },
    }))
    const config = desktopConfig(true, {})
    const load = (url: string) => serveRenderer(new Request(url), config, read)
    const response = await load(localOrigin + '/chat/a')
    expect(await response.text()).toBe('local')
    expect(response.headers.get('content-security-policy')).toBe(contentPolicy(config))
    expect(read).toHaveBeenCalledWith(expect.stringMatching(/\/renderer\/index\.html$/))
    await load(localOrigin + '/assets/app-123.js')
    expect(read).toHaveBeenLastCalledWith(expect.stringMatching(/\/renderer\/assets\/app-123\.js$/))
    expect((await load('https://other.invalid/')).status).toBe(403)
    expect((await load(localOrigin + '/api/admin')).status).toBe(404)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it.each(['/assets/../main/index.js', '/assets/%2e%2e%2fsecret.js', '/assets/..', '/etc/passwd',
    '//example.org/x', '/assets/sub/a.js', '/assets/.env', '/assets/..\\secret.js',
  ])('rejects unbundled path %s', (path) => {
    expect(assetPath(path)).toBeUndefined()
  })
})
