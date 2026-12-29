import { describe, expect, it, vi } from 'vitest'
import { serveApi } from '../../../../src/main/api'
import { desktopConfig, localOrigin } from '../../../../src/main/config'
import { PLUGIN_UPLOAD_JSON_BYTES } from '@best/contracts'
import { RendererRequests } from '../../../../src/main/requests'
import { exclusivePluginPost, plugins } from '../../../../src/main/plugins/routes'

const config = desktopConfig(true, { BEST_DESKTOP_API_ORIGIN: 'https://api.example.org' })
const id = '11111111-1111-4111-8111-111111111111'
const operationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const input = { operationId, name: '日历', url: 'https://calendar.example.org/month' }
const item = { operationId, expectedVersion: 2 }
const upload = {
  operationId, source: 'directory', packageDigest: 'f'.repeat(64),
  files: [{ path: 'plugin.json', base64: 'e30=' }, { path: 'ui/index.html', base64: 'YQ==' }],
}
const install = { ...upload, expectedCatalogVersion: 1 }
const upgrade = { ...upload, expectedVersion: 2, expectedRevisionId: operationId }
const readSupport = 'remote-read-v1'
const routes: [string, string, object?][] = [
  ['GET', ''], ['POST', '', input],
  ['PUT', '/pins', { operationId, expectedPinsVersion: 1, pins: [{ installationId: id, expectedVersion: 2 }] }],
  ['PUT', '/' + id, { ...input, ...item }],
  ['PATCH', '/' + id + '/enabled', { ...item, enabled: false }],
  ['POST', '/' + id + '/remove', item],
  ['POST', '/' + id + '/resolve', { expectedVersion: 2 }],
  ['GET', '/operations/' + operationId],
  ['GET', '/catalog'],
  ['PUT', '/catalog/pins', { operationId, expectedPinsVersion: 1, pins: [] }],
  ['POST', '/packages', install],
  ['POST', '/' + id + '/upgrade', upgrade],
  ['GET', '/v2/catalog'],
  ['POST', '/v2/packages', { ...install, readSupport }],
  ['POST', '/v2/' + id + '/upgrade', { ...upgrade, readSupport }],
  ['POST', '/' + id + '/resources', { expectedVersion: 2, revisionId: operationId, viewId: 'main' }],
]

function fromPage(method: string, suffix: string, data?: object, type = 'application/json') {
  return Object.assign(new Request(localOrigin + plugins + suffix, {
    method, body: data && JSON.stringify(data),
    headers: { 'content-type': type, authorization: 'Bearer test', cookie: 'secret=1', 'x-device-proof': 'ignored' },
  }), { initiatorOrigin: localOrigin })
}

describe('workspace read tools', () => {
  const target = { expectedVersion: 2, expectedRevisionId: operationId }
  const link = { linkId: id, ref: 'days', toolId: 'mcp.t' + operationId.replaceAll('-', '') + '@1', revision: 2 }
  const pick = { ref: link.ref, toolId: link.toolId, connectionId: id, expectedRevision: 2, expectedLinkId: null }
  const read = plugins + '/v2/' + id + '/read/'
  const chat = '/api/agent/conversations/' + id + '/plugin-messages'
  const approvals = '/api/agent/mcp/v2/approvals'
  const message = { content: 'day', clientMessageId: id, pluginSelection: { ...target, installationId: id, tools: [link] } }
  const endpoints: [string, object?][] = [
    [read + 'options', target], [read + 'bind', { ...target, pick }], [read + 'unbind', { ...target, linkId: id }],
    [chat, message], [approvals], [approvals + '/decision', { approvalId: id, callId: operationId, phase: 'invoke', decision: 'allow' }],
  ]
  function page(path: string, data?: object, method = data ? 'POST' : 'GET') {
    return Object.assign(new Request(localOrigin + path, {
      method, body: data && JSON.stringify(data),
      headers: { authorization: 'Bearer token', 'content-type': 'application/json', cookie: 'forged=1', 'x-user-id': '9' },
    }), { initiatorOrigin: localOrigin })
  }

  it.each(endpoints)('restricts %s to its exact schema and fixed origin', async (path, data) => {
    const send = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe(config.api + path)
      expect(init).toMatchObject({ credentials: 'omit', cache: 'no-store', redirect: 'error' })
      expect(Object.fromEntries(new Headers(init.headers))).toEqual({
        authorization: 'Bearer token', origin: config.api, ...(data && { 'content-type': 'application/json' }),
      })
      if (data) expect(JSON.parse(Buffer.from(init.body as ArrayBuffer).toString())).toEqual(data)
      return new Response('original', { status: 401, headers: {
        'x-request-id': 'r', 'content-type': 'application/json', 'cache-control': 'private, no-store',
      } })
    })
    for (const request of [
      page(path + '?', data), page(path + '?extra=1', data), page(path + '/', data),
      page(path, data, 'PUT'), page(path, { ...data, userId: 7 }), page(path, data ? undefined : {}),
    ]) expect((await serveApi(request, config, send)).status).toBe(403)
    const missing = page(path, data)
    missing.headers.delete('authorization')
    expect((await serveApi(missing, config, send)).status).toBe(403)
    const response = await serveApi(page(path, data), config, send)
    expect(send).toHaveBeenCalledOnce()
    expect(response.status).toBe(401)
    expect(response.headers.get('x-request-id')).toBe('r')
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(await response.text()).toBe('original')
  })

  it('keeps both private headers and all app endpoints out of ordinary authenticated requests', async () => {
    const send = vi.fn()
    for (const [path, data] of [...endpoints, ['/api/auth/refresh', {}] as const,
      [plugins + '/' + id + '/resources', { expectedVersion: 2, revisionId: operationId, viewId: 'main' }] as const]) {
      for (const header of ['X-Best-App-Step', 'x-best-app-request']) {
        const request = page(path, data)
        request.headers.set(header, '')
        expect((await serveApi(request, config, send)).status).toBe(403)
      }
    }
    for (const path of ['/api/auth/plugin-app/channel', '/api/auth/plugin-app/control', read + 'app/input',
      read + 'app/prepare', read + 'app/decide', chat.replace(id, 'bad'), read.replace(id, 'local') + 'bind'])
      expect((await serveApi(page(path, {}), config, send)).status).toBe(403)
    expect((await serveApi(page(chat, { ...message, retryOf: id }), config, send)).status).toBe(403)
    expect((await serveApi(page(chat, { ...message, content: 'x'.repeat(102400) }), config, send)).status).toBe(413)
    expect(send).not.toHaveBeenCalled()
  })
})

describe('plugin proxy', () => {
  it.each(routes)('only forwards %s %s with the original contract and credentials omitted', async (method, path, data) => {
    const send = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe(config.api + plugins + path)
      expect(init).toMatchObject({ credentials: 'omit', method, redirect: 'error', cache: 'no-store' })
      expect(Object.fromEntries(new Headers(init.headers))).toEqual({
        authorization: 'Bearer test', origin: config.api, ...(data && { 'content-type': 'application/json' }),
      })
      if (data) expect(JSON.parse(Buffer.from(init.body as ArrayBuffer).toString())).toEqual(data)
      else expect(init.body).toBeUndefined()
      return Response.redirect('https://other.invalid')
    })
    const response = await serveApi(fromPage(method, path, data), config, send)
    expect(response.type).toBe('error')
    expect(send).toHaveBeenCalledOnce()
  })

  it('accepts only UTF-8 JSON uploads and preserves an explicit network failure', async () => {
    const send = vi.fn(async () => Response.error())
    const data = { ...upload, expectedCatalogVersion: 1 }
    const make = (type: string) => fromPage('POST', '/packages', data, type)
    expect((await serveApi(make('application/json; charset=UTF-8'), config, send)).type).toBe('error')
    const encoded = make('application/json')
    encoded.headers.set('content-transfer-encoding', 'base64')
    for (const request of [encoded, make('application/json; charset=ascii'), make('application/json; x=y')])
      expect((await serveApi(request, config, send)).status).toBe(403)
    expect(send).toHaveBeenCalledOnce()
  })

  it('limits actual streamed bytes on all four uploads only, and forwards exactly the checked bytes', async () => {
    expect(PLUGIN_UPLOAD_JSON_BYTES).toBe(1_572_864)
    for (const [method, path, data] of routes) {
      if (!data) continue
      const limit = path.endsWith('/packages') || path.endsWith('/upgrade') ? PLUGIN_UPLOAD_JSON_BYTES : 102_400
      const json = Buffer.from(JSON.stringify(data))
      const bytes = Buffer.concat([json, Buffer.alloc(limit - json.length, 32)])
      const send = vi.fn(async (_url: string, init: RequestInit) => {
        expect(Buffer.from(init.body as ArrayBuffer).equals(bytes)).toBe(true)
        return Response.json({})
      })
      for (const overflow of [false, true]) {
        const request = fromPage(method, path, data)
        request.headers.set('content-length', '1')
        const cancel = vi.fn()
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(bytes.subarray(0, 3))
            controller.enqueue(bytes.subarray(3))
            if (overflow) controller.enqueue(Buffer.from(' '))
            else controller.close()
          }, cancel,
        })
        Object.defineProperty(request, 'body', { value: body })
        expect((await serveApi(request, config, send)).status).toBe(overflow ? 413 : 200)
        expect(cancel).toHaveBeenCalledTimes(overflow ? 1 : 0)
      }
      const encoded = fromPage(method, path, data)
      encoded.headers.set('content-encoding', 'gzip')
      expect((await serveApi(encoded, config, send)).status).toBe(403)
      expect(send).toHaveBeenCalledOnce()
    }
  })

  it('pairs each sensitive POST with one cancellation and stops reading unfinished uploads', async () => {
    for (const suffix of ['/packages', '/' + id + '/upgrade', '/v2/packages', '/v2/' + id + '/upgrade',
      '/' + id + '/resources', '/' + id + '/resolve']) {
      const requests = new RendererRequests()
      const request = fromPage('POST', suffix, item)
      const { method, url } = request
      const exclusive = exclusivePluginPost(plugins + suffix)
      expect(requests.begin({ id: 1, method, url }, exclusive)).toBe(true)
      expect(requests.begin({ id: 2, method, url }, exclusive)).toBe(false)
      const cancel = vi.fn()
      Object.defineProperty(request, 'body', { value: new ReadableStream({ cancel }) })
      const send = vi.fn()
      const pending = serveApi(request, config, send, requests.claim(request))
      requests.finish(1, true)
      expect((await pending).type).toBe('error')
      expect(cancel).toHaveBeenCalledOnce()
      expect(send).not.toHaveBeenCalled()
    }
  })

  it('separates V2 uploads from V1 and never forwards the private lease route', async () => {
    const send = vi.fn(async () => Response.json({}))
    const path = '/v2/' + id + '/upgrade'
    const lease = '/' + id + '/task-lease'
    expect(exclusivePluginPost(plugins + lease)).toBe(false)
    for (const request of [
      fromPage('POST', lease, { expectedVersion: 2, revisionId: operationId }),
      fromPage('POST', '/v2' + lease, { expectedVersion: 2, revisionId: operationId }),
      fromPage('POST', '/packages', { ...install, readSupport }),
      fromPage('POST', '/' + id + '/upgrade', { ...upgrade, readSupport }),
      fromPage('POST', '/v2/packages', install),
      fromPage('POST', '/v2/packages', { ...install, readSupport: 'none-v1' }),
      fromPage('POST', path, upgrade),
      fromPage('POST', path, { ...upgrade, readSupport: 'other' }),
      fromPage('POST', path.replace(id, operationId.toUpperCase()), { ...upgrade, readSupport }),
      fromPage('POST', path.replace(id, 'local'), { ...upgrade, readSupport }),
      fromPage('POST', path.replace('v2', '%762'), { ...upgrade, readSupport }),
      fromPage('POST', path, { ...upgrade, readSupport }, 'application/json, application/json'),
      fromPage('POST', path, { ...upgrade, readSupport }, 'application/json;charset=ascii'),
    ]) expect((await serveApi(request, config, send)).status).toBe(403)
    for (const [method, suffix, body] of routes.filter(([, path]) => path.startsWith('/v2/'))) {
      for (const header of ['initiatorOrigin', 'Origin', 'Sec-Fetch-Site']) {
        const req = fromPage(method, suffix, body)
        if (header === 'initiatorOrigin') req.initiatorOrigin = 'null'
        else req.headers.set(header, header === 'Origin' ? 'https://other.invalid' : 'cross-site')
        expect((await serveApi(req, config, send)).status).toBe(403)
      }
    }
    expect(send).not.toHaveBeenCalled()
    const remove = fromPage('POST', path, { ...upgrade, readSupport: 'none-v1' })
    expect((await serveApi(remove, config, send)).status).toBe(200)
    expect(send).toHaveBeenCalledOnce()
  })

  it('rejects noncanonical paths, unknown methods, malformed bodies, impersonation and detached initiators', async () => {
    const send = vi.fn()
    for (const [method, path, data] of routes) {
      for (const suffix of ['?', '#', '/', '?x=y', '#foo', '%2F', '/other']) {
        expect((await serveApi(fromPage(method, path + suffix, data), config, send)).status).toBe(403)
      }
      for (const verb of ['GET', 'PUT', 'PATCH', 'POST', 'DELETE', 'HEAD', 'OPTIONS']) {
        if (routes.some(([m, p]) => m === verb && p === path)) continue
        const request = fromPage(verb, path, ['GET', 'HEAD'].includes(verb) ? undefined : data ?? item)
        expect((await serveApi(request, config, send)).status).toBe(403)
      }
      if (data) {
        for (const request of [fromPage(method, path), fromPage(method, path, data, 'text/plain'),
          fromPage(method, path, { ...data, userId: 7 })])
          expect((await serveApi(request, config, send)).status).toBe(403)
      }
    }
    for (const request of [
      fromPage('GET', '/operations/' + operationId.toUpperCase()),
      fromPage('POST', '/' + id.replace('4111', '5111') + '/resolve', { expectedVersion: 2 }),
      Object.assign(fromPage('GET', ''), { initiatorOrigin: 'null' }),
      Object.defineProperty(fromPage('GET', ''), 'body', { value: new ReadableStream() }),
    ]) expect((await serveApi(request, config, send)).status).toBe(403)
    expect(send).not.toHaveBeenCalled()
  })
})
