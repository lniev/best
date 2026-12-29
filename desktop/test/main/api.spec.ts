import { once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import { serveApi } from '../../src/main/api'
import { desktopConfig, localOrigin } from '../../src/main/config'

const login = '/api/auth/login'
const messages = '/api/agent/conversations/test-id/messages'
const config = desktopConfig(true, { BEST_DESKTOP_API_ORIGIN: 'https://api.example.org' })

function fromPage(path: string, init: RequestInit = {}) {
  return Object.assign(new Request(new URL(path, localOrigin), init), { initiatorOrigin: localOrigin })
}

async function loopback(listener: RequestListener) {
  const server = createServer(listener)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No test port')
  return {
    ...desktopConfig(true, { BEST_DESKTOP_API_ORIGIN: 'http://127.0.0.1:' + address.port }),
    close() {
      server.close()
      server.closeAllConnections()
    },
  }
}

describe('Best API boundary', () => {
  it.each([
    ['POST', 'https://other.invalid/api/auth/login'], ['GET', '/api/auth/login'],
    ['GET', '/api/admin/models'], ['POST', '/api/agent/models'],
    ['GET', '/api/agent/conversations/%2Fadmin'], ['GET', '/api/agent/skills/evil%255C'],
    ['GET', '/api/agent/skills//id'], ['POST', '/api/auth/other'], ['PATCH', messages],
  ])('blocks %s %s', async (method, path) => {
    const send = vi.fn()
    expect((await serveApi(fromPage(path, { method }), config, send)).status).toBe(403)
    expect(send).not.toHaveBeenCalled()
  })

  it('requires an authentic initiator even when Origin and Fetch Metadata are absent', async () => {
    const send = vi.fn()
    const request = fromPage(login, { method: 'POST' })
    for (const value of [undefined, 'null', 'https://other.invalid']) {
      Object.assign(request, { initiatorOrigin: value })
      expect((await serveApi(request, config, send)).status).toBe(403)
    }
    for (const [key, value] of [['origin', 'null'], ['sec-fetch-site', 'cross-site']]) {
      const wrong = fromPage(login, { method: 'POST', headers: { [key]: value } })
      expect((await serveApi(wrong, config, send)).status).toBe(403)
    }
    expect(send).not.toHaveBeenCalled()
  })

  it('does not send credentials when configuration is missing', async () => {
    const send = vi.fn()
    const response = await serveApi(fromPage(login, { method: 'POST' }), desktopConfig(true, {}), send)
    expect(response.type).toBe('error')
    expect(send).not.toHaveBeenCalled()
  })

  it.each([
    ['GET', 'models'], ['GET', 'conversations?limit=20'], ['POST', 'conversations'],
    ['GET', 'conversations/id'], ['PATCH', 'conversations/id'], ['DELETE', 'conversations/id'],
    ['GET', 'conversations/id/messages?cursor=a%2Fb'], ['POST', 'conversations/id/messages'],
    ['GET', 'skills?search=%E6%B5%8B%E8%AF%95'], ['POST', 'skills'],
    ['GET', 'skills/id'], ['PATCH', 'skills/id'], ['DELETE', 'skills/id?expectedVersion=2'],
  ])('forwards %s /api/agent/%s once, even for an expired access token', async (method, route) => {
    const path = '/api/agent/' + route
    const send = vi.fn(async () => new Response('{"code":20003}', {
      status: 401, headers: { 'content-type': 'application/json' },
    }))
    const response = await serveApi(fromPage(path, { method }), config, send)
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ code: 20003 })
    expect(send).toHaveBeenCalledExactlyOnceWith(config.api + path, expect.objectContaining({
      method, credentials: 'omit', redirect: 'error', cache: 'no-store',
    }))
  })

  it.each(['login', 'refresh', 'logout'])('uses only dedicated session cookies for %s', async action => {
    const request = fromPage('/api/auth/' + action, {
      method: 'POST',
      headers: { Origin: localOrigin, Cookie: 'wrong=1', Authorization: 'Bearer wrong' },
    })
    const response = await serveApi(request, config, async (_url, init) => {
      expect(init.credentials).toBe('include')
      expect(init.redirect).toBe('error')
      expect(new Headers(init.headers).get('cookie')).toBeNull()
      expect(new Headers(init.headers).get('authorization')).toBeNull()
      return new Response('denied', {
        status: 401,
        headers: { 'set-cookie': 'test=1', 'content-type': 'text/html' },
      })
    })
    expect(response.headers.has('set-cookie')).toBe(false)
    expect(response.headers.get('content-type')).toBe('text/plain')
    expect(response.status).toBe(401)
  })

  it('preserves the query, JSON body, bearer and chat errors without arbitrary headers', async () => {
    let received
    const backend = await loopback(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      received = { body, headers: req.headers, url: req.url }
      res.writeHead(409, {
        'content-type': 'application/json', 'x-chat-error': 'skill-unavailable', 'refresh': '1',
      })
      res.end('{"code":409}')
    })
    try {
      const path = messages + '?cursor=a%2Fb&limit=2'
      const request = fromPage(path, {
        method: 'POST',
        body: '{"input":1}',
        headers: { authorization: 'Bearer test', cookie: 'wrong=1', 'x-forwarded-host': 'bad' },
      })
      const response = await serveApi(request, backend, fetch)
      expect(response.status).toBe(409)
      expect(response.headers.get('x-chat-error')).toBe('skill-unavailable')
      expect(response.headers.has('refresh')).toBe(false)
      expect(await response.json()).toEqual({ code: 409 })
      expect(received).toMatchObject({
        url: path, body: '{"input":1}',
        headers: { authorization: 'Bearer test', origin: backend.api, 'content-type': 'application/json' },
      })
      expect(received).not.toHaveProperty('headers.cookie')
      expect(received).not.toHaveProperty('headers.x-forwarded-host')
    } finally {
      backend.close()
    }
  })

  it('does not expose an unhandled redirect response to the renderer', async () => {
    const request = fromPage(login, { method: 'POST' })
    const response = await serveApi(request, config, async () => Response.redirect('https://other.invalid'))
    expect(response.type).toBe('error')
    expect(response.headers.get('location')).toBeNull()
  })

  it('never follows backend redirects', async () => {
    let calls = 0
    const backend = await loopback((_req, res) => {
      calls++
      res.writeHead(307, { location: '/untrusted' }).end()
    })
    try {
      await expect(serveApi(fromPage(login, { method: 'POST' }), backend, fetch)).rejects.toThrow()
      expect(calls).toBe(1)
    } finally {
      backend.close()
    }
  })

  it('streams the first SSE chunk while upstream is open, then propagates cancellation', async () => {
    let markClosed!: () => void
    const closed = new Promise<void>((resolve) => { markClosed = resolve })
    const backend = await loopback((_req, res) => {
      res.on('close', markClosed)
      res.writeHead(200, {
        'content-type': 'text/event-stream', 'x-vercel-ai-ui-message-stream': 'v1',
      })
      res.write('data: first\n\n')
    })
    const cancel = new AbortController()
    try {
      const request = fromPage(messages, { method: 'POST', signal: cancel.signal })
      const response = await serveApi(request, backend, fetch)
      expect(response.headers.get('x-vercel-ai-ui-message-stream')).toBe('v1')
      const reader = response.body!.getReader()
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: first\n\n')
      cancel.abort()
      await expect(reader.read()).rejects.toMatchObject({ name: 'AbortError' })
      await closed
    } finally {
      cancel.abort()
      backend.close()
    }
  })
})
