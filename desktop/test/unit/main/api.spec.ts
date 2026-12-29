import { once } from 'node:events'
import { createServer } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import { serveApi } from '../../../src/main/api'
import { desktopConfig, localOrigin } from '../../../src/main/config'

const tools = '/api/agent/skill-tools'
const config = desktopConfig(true, { BEST_DESKTOP_API_ORIGIN: 'https://api.example.org' })

function fromPage(path: string, init: RequestInit = {}) {
  return Object.assign(new Request(new URL(path, localOrigin), init), { initiatorOrigin: localOrigin })
}

it('allows only the exact translation model lookup from the workbench', async () => {
  const path = '/api/agent/translation-model'
  const send = vi.fn(async () => Response.json({ data: { model: null } }))
  const response = await serveApi(fromPage(path), config, send)
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('no-store')
  for (const request of [
    fromPage(path + '?userId=1'), fromPage(path + '/'), fromPage(path + '#other'),
    fromPage(path, { method: 'POST' }),
    fromPage('/api/admin/models/' + crypto.randomUUID() + '/translation', { method: 'PUT' }),
  ]) {
    expect((await serveApi(request, config, send)).status).toBe(403)
  }
  expect(send).toHaveBeenCalledExactlyOnceWith(config.api + path, expect.objectContaining({ method: 'GET' }))
})

describe('skill tool directory', () => {
  it('forwards only the signed-in GET to the configured API and rejects redirects', async () => {
    const request = fromPage(tools, {
      headers: {
        origin: localOrigin, 'sec-fetch-site': 'same-origin', authorization: 'Bearer test',
        cookie: 'wrong=1', 'x-user-id': 'wrong',
      },
    })
    const send = vi.fn(async (_url: string, init: RequestInit) => {
      expect(Object.fromEntries(new Headers(init.headers))).toEqual({
        authorization: 'Bearer test', origin: config.api,
      })
      return Response.redirect('https://other.invalid')
    })
    const response = await serveApi(request, config, send)
    expect(send).toHaveBeenCalledExactlyOnceWith(config.api + tools, {
      method: 'GET', body: undefined, signal: request.signal, headers: expect.any(Headers),
      credentials: 'omit', redirect: 'error', cache: 'no-store',
    })
    expect(response.type).toBe('error')
    expect(response.headers.has('location')).toBe(false)
  })

  it.each(['POST', 'PATCH', 'PUT', 'DELETE', 'HEAD', 'OPTIONS'])('rejects %s', async method => {
    const send = vi.fn()
    expect((await serveApi(fromPage(tools, { method }), config, send)).status).toBe(403)
    expect(send).not.toHaveBeenCalled()
  })

  it.each([
    tools + '/', tools + '/id', tools + '-extra', tools + '%2Fid', tools + '?', tools + '?userId=1',
    tools + '#other', '/api/agent/skill%2Dtools', '/api/agent/Skill-tools', 'https://other.invalid' + tools,
  ])('rejects non-exact URL %s', async path => {
    const send = vi.fn()
    expect((await serveApi(fromPage(path), config, send)).status).toBe(403)
    expect(send).not.toHaveBeenCalled()
  })

  it('rejects missing and conflicting renderer origins and a body', async () => {
    const send = vi.fn()
    for (const request of [
      new Request(localOrigin + tools),
      Object.assign(fromPage(tools), { initiatorOrigin: 'https://other.invalid' }),
      fromPage(tools, { headers: { origin: 'null' } }),
      fromPage(tools, { headers: { origin: 'https://other.invalid' } }),
      fromPage(tools, { headers: { 'sec-fetch-site': 'cross-site' } }),
      Object.defineProperty(fromPage(tools), 'body', { value: new ReadableStream() }),
    ]) {
      expect((await serveApi(request, config, send)).status).toBe(403)
    }
    expect(send).not.toHaveBeenCalled()
  })
})

it('forwards the empty tool directory and large UTF-8 skill writes without truncation', async () => {
  const seen: unknown[] = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    seen.push([request.method, request.url, request.headers['content-type'], Buffer.concat(chunks).toString()])
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ code: 0, message: 'ok', requestId: 'r', data: { list: [] } }))
  })
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No local port')
    const backend = desktopConfig(true, { BEST_DESKTOP_API_ORIGIN: 'http://127.0.0.1:' + address.port })
    const catalog = await serveApi(fromPage(tools), backend, fetch)
    expect(catalog.headers.get('cache-control')).toBe('no-store')
    expect(await catalog.json()).toMatchObject({ data: { list: [] } })
    const path = '/api/agent/skills'
    const item = path + '/' + crypto.randomUUID()
    const post = JSON.stringify({
      name: '示例', slug: 'example', instructions: '文'.repeat(50_000),
      references: Array.from({ length: 4 }, (_, i) => ({
        path: `references/${i}.txt`, content: '引'.repeat(2_000),
      })),
    })
    const patch = JSON.stringify({ expectedVersion: 1, instructions: '\u0001'.repeat(50_000) })
    for (const body of [post, patch]) {
      expect(Buffer.byteLength(body)).toBeGreaterThan(100 * 1024)
      expect(Buffer.byteLength(body)).toBeLessThanOrEqual(480 * 1024)
    }
    await serveApi(fromPage(path, { method: 'POST', body: post }), backend, fetch)
    await serveApi(fromPage(item, { method: 'PATCH', body: patch }), backend, fetch)
    expect(seen).toEqual([
      ['GET', tools, undefined, ''],
      ['POST', path, 'application/json', post],
      ['PATCH', item, 'application/json', patch],
    ])
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

describe('personal MCP routes', () => {
  const root = '/api/agent/mcp/'
  const collection = root + 'connections'
  const item = collection + '/12345678-abcd-4123-adef-123456789abc'
  const approvals = root + 'approvals'
  const routes = [
    ['GET', collection], ['POST', collection], ['PUT', item],
    ['PATCH', item + '/enabled'], ['PUT', item + '/credential'],
    ['DELETE', item + '?expectedRevision=2147483647'], ['POST', item + '/discover'],
    ['GET', item + '/tools'], ['PATCH', item + '/tools'],
    ['GET', approvals], ['POST', approvals + '/decision'],
  ]
  function request(method: string, path: string) {
    return fromPage(path, {
      method,
      body: ['GET', 'DELETE', 'HEAD'].includes(method) ? undefined : '{}',
      headers: {
        'content-type': 'application/json', 'sec-fetch-site': 'same-origin',
        authorization: 'Bearer test', cookie: 'ignore', 'x-device-proof': 'ignore',
      },
    })
  }

  it('forwards only the exact method matrix and strips renderer-supplied credentials', async () => {
    for (const path of new Set(routes.map(([, path]) => path))) {
      for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
        const allowed = routes.some(([verb, route]) => verb === method && route === path)
        const send = vi.fn(async (url: string, init: RequestInit) => {
          expect(url).toBe(config.api + path)
          expect(init).toMatchObject({ method, redirect: 'error', credentials: 'omit', cache: 'no-store' })
          expect(Object.fromEntries(new Headers(init.headers))).toEqual({
            origin: config.api, authorization: 'Bearer test',
            ...(init.body && { 'content-type': 'application/json' }),
          })
          return Response.json(null)
        })
        const result = await serveApi(request(method, path), config, send)
        expect(result.status).toBe(allowed ? 200 : 403)
        expect(send).toHaveBeenCalledTimes(allowed ? 1 : 0)
      }
    }
  })

  it('rejects ambiguous paths, invalid revisions, bodies, sources and invocation routes', async () => {
    const send = vi.fn()
    const invalid = [
      ...routes.flatMap(([method, path]) => ['/', '?', '#', '?other=1', '&other=2'].map(s => request(method, path + s))),
      ...['', '0', '01', '1.0', '-1', '1&expectedRevision=1', '2147483648', '%31'].map(value =>
        request('DELETE', item + '?expectedRevision=' + value)),
      ...[item.toUpperCase(), item.replace('-4', '-5'), item.replace('-a', '-A'), item.replace('-adef', '-cdef')].map(
        path => request('PUT', path)),
      ...[item + '/call', item + '/tools/call', root + 'device', root + 'device-session', approvals, approvals + '%2Fdecision'].map(
        path => request('POST', path)),
      fromPage(approvals + '/decision', { method: 'POST', body: '{}' }),
      fromPage(collection, { method: 'POST', headers: { 'content-type': 'application/json' } }),
      fromPage(item + '?expectedRevision=1', { method: 'DELETE', body: '{}' }),
      Object.assign(request('GET', approvals), { initiatorOrigin: 'https://other.invalid' }),
      fromPage(collection, { headers: { 'sec-fetch-site': 'same-site' } }),
    ]
    for (const input of invalid) expect((await serveApi(input, config, send)).status).toBe(403)
    expect(send).not.toHaveBeenCalled()
  })
})

describe('agent files route', () => {
  const conversationId = '12345678-abcd-4123-adef-123456789abc'
  const path = `/api/agent/files?conversationId=${conversationId}&origin=`

  it.each(['generated', 'uploaded'])('forwards GET with origin=%s', async origin => {
    const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json(null))
    const response = await serveApi(fromPage(path + origin), config, send)
    expect(send).toHaveBeenCalledExactlyOnceWith(config.api + path + origin, expect.objectContaining({
      method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store',
    }))
    expect(response.status).toBe(200)
  })

  it.each([
    '/api/agent/files?conversationId=' + conversationId + '&origin=other',
    '/api/agent/files?conversationId=' + conversationId + '&origin=generated&origin=uploaded',
    '/api/agent/files?conversationId=' + conversationId + '&origin=generated&origin=generated',
  ])('rejects invalid or duplicate origin: %s', async url => {
    const send = vi.fn()
    expect((await serveApi(fromPage(url), config, send)).status).toBe(403)
    expect(send).not.toHaveBeenCalled()
  })

  it.each(['artifact', 'source'])('forwards group=%s with conversationId', async group => {
    const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json(null))
    const url = `/api/agent/files?conversationId=${conversationId}&group=${group}`
    expect((await serveApi(fromPage(url), config, send)).status).toBe(200)
    expect(send).toHaveBeenCalledExactlyOnceWith(config.api + url, expect.objectContaining({ method: 'GET' }))
  })

  it.each([
    '/api/agent/files?group=artifact',
    '/api/agent/files?conversationId=' + conversationId + '&group=other',
    '/api/agent/files?conversationId=' + conversationId + '&group=artifact&group=source',
    '/api/agent/files?conversationId=' + conversationId + '&group=artifact&group=artifact',
    '/api/agent/files?conversationId=' + conversationId + '&group=artifact&origin=uploaded',
  ])('rejects invalid group query: %s', async url => {
    const send = vi.fn()
    expect((await serveApi(fromPage(url), config, send)).status).toBe(403)
    expect(send).not.toHaveBeenCalled()
  })
})
