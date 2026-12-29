import { expect, it, onTestFinished, vi } from 'vitest'
import { legacyPluginCatalogSnapshot, pluginCatalogSnapshotV2Schema, pluginReadOptionsSchema } from '@best/contracts'
import type { AppPost } from '@best/workspace/plugin-app-host'
import { PluginAuthority } from '../../../../src/main/plugins/authority'
import { fixture } from '../local-host/host.fixture'

const uuid = () => crypto.randomUUID()
const installationId = uuid(),
  revisionId = uuid(),
  viewId = 'month'
const target = { userId: 7, installationId, version: 2, revisionId, packageDigest: 'a'.repeat(64), viewId }
const declaration = {
  kind: 'remote-read',
  version: 1,
  mcp: [{ id: 'calendar', label: 'declared', transport: 'remote' }],
  tools: [{ id: 'events', binding: 'calendar', name: 'listEvents' }],
  chatTools: ['events'],
}
const item = {
  installationId,
  revisionId,
  version: 2,
  enabled: true,
  source: 'directory',
  removing: false,
  pluginId: 'calendar',
  icon: null,
  name: 'Calendar',
  kind: 'hybrid',
  packageDigest: target.packageDigest,
  packageVersion: '1.0.0',
  sidebarView: viewId,
  openViews: [viewId],
  unsupported: [],
  requestedPermissions: [],
  readDeclaration: declaration,
}
const v2 = pluginCatalogSnapshotV2Schema.parse({
  userId: 7,
  list: [item],
  catalogVersion: 3,
  pinsVersion: 1,
  pinnedIds: [],
  protocolVersion: 2,
})
const v1 = legacyPluginCatalogSnapshot(v2)
const connection = {
  connectionId: uuid(),
  serviceId: uuid(),
  revision: 3,
  transport: 'streamable-http',
  status: 'available',
}
const link = { ref: 'events', linkId: uuid(), toolId: 'mcp.t' + uuid().replaceAll('-', '') + '@1', revision: 3 }
const at = { installationId, expectedRevisionId: revisionId, expectedVersion: 2 }
const options = pluginReadOptionsSchema.parse({
  at,
  sidebarView: viewId,
  declaration,
  links: [link],
  candidates: [
    {
      connection: { ...connection, label: 'Bound', enabled: true, hasCredential: true },
      origin: 'https://calendar.example.org',
      tools: { list: [{ ...connection, name: 'listEvents', id: link.toolId, description: 'Day', effect: 'read' }] },
    },
  ],
})
const auth = '/api/auth/plugin-app/'
const plugins = '/api/agent/plugins/'
const read = plugins + 'v2/' + installationId + '/read/'
const resource = { expectedVersion: 2, revisionId, viewId }
const json = (data: unknown) =>
  Response.json(
    { code: 0, message: 'ok', requestId: 'r', data },
    {
      headers: { 'x-request-id': 'r', 'cache-control': 'no-store' },
    },
  )

async function harness() {
  const { api, login, auth: session } = fixture()
  const authority = new PluginAuthority(api, vi.fn(), vi.fn())
  const owner = new AbortController()
  const stream = new AbortController()
  onTestFinished(() => {
    authority.reset()
    vi.useRealTimers()
  })
  const sign = (path = 'login') =>
    authority.forward(async () => Response.json(session), api + '/api/auth/' + path, {
      method: 'POST',
      redirect: 'error',
      credentials: 'include',
    })
  const observe = (path: string, data: unknown, method = 'GET') =>
    authority.forward(async () => json(data), api + plugins + path, {
      method,
      redirect: 'error',
      credentials: 'omit',
      headers: { Authorization: 'Bearer ' + login.accessToken },
    })
  const catalog = () => observe('catalog', v1)
  const management = () => observe('v2/catalog', v2)
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => json(options))
  const open = (value: unknown = target) => authority.appAccess(value, { fetch }, owner.signal)
  const init = (body: unknown, headers: Record<string, string> = {}): AppPost => ({
    method: 'POST',
    signal: stream.signal,
    keepalive: false,
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    credentials: Object.keys(headers).length ? 'omit' : 'include',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  const start = init({ installationId, ...resource })
  async function active() {
    await sign()
    await catalog()
    await management()
    const a = open()!
    await a.post(auth + 'channel', start)
    await a.post(plugins + installationId + '/resources', init(resource, { 'X-Best-App-Step': uuid() }))
    await a.post(auth + 'control', init({ kind: 'activate', challenge: uuid(), target }))
    return a
  }
  return { api, authority, sign, observe, catalog, management, open, owner, stream, login, init, start, active, fetch }
}

it('requires the observed login, the original six fields and both matching catalogs, irrespective of page claims', async () => {
  const h = await harness()
  expect(h.open()).toBeNull()
  await h.sign()
  await h.management()
  expect(h.open()).toBeNull()
  await h.catalog()
  expect(h.open()).toBeNull()
  await h.observe('v2/catalog', { ...v2, list: [{ ...item, name: 'Changed' }] })
  expect(h.open()).toBeNull()
  await h.management()
  for (const field of [
    { userId: 8 },
    { installationId: uuid() },
    { version: 3 },
    { revisionId: uuid() },
    { packageDigest: 'b'.repeat(64) },
    { viewId: 'day' },
    { extra: true },
  ])
    expect(h.open({ ...target, ...field })).toBeNull()
  const a = h.open()!
  expect(a.current(target)).toBe(true)
  expect(a.current({ ...target, version: 3 })).toBe(false)
  expect(h.open()).toBeNull()
  expect(a.login()).toBe(a.login())
  expect(a.login()?.sessionId).not.toBe(h.login.sessionId)
  expect(Object.keys(a.login()!).sort()).toEqual(['expiresAt', 'sessionId', 'userId'])
  await expect(a.sources(h.stream.signal)).rejects.toThrow()
  expect(h.fetch).not.toHaveBeenCalled()
  await h.observe('v2/catalog', {
    ...v2,
    list: [
      {
        ...item,
        readDeclaration: { ...declaration, mcp: [{ id: 'calendar', label: 'Changed', transport: 'remote' }] },
      },
    ],
  })
  expect(a.signal.aborted).toBe(true)
  expect(h.open()).toBeNull()
})

it('does not infer registration from historical unsupported features or disabled packages', async () => {
  const h = await harness()
  for (const changed of [
    { ...item, enabled: false },
    { ...item, readDeclaration: undefined, unsupported: ['chat', 'tools', 'mcp'] },
  ]) {
    await h.sign()
    const data = pluginCatalogSnapshotV2Schema.parse({ ...v2, list: [changed] })
    await h.observe('catalog', legacyPluginCatalogSnapshot(data))
    await h.observe('v2/catalog', data)
    expect(h.open()).toBeNull()
  }
})

it('renews only on V1, expires the selection from the start of options and never revives the old view', async () => {
  vi.useFakeTimers()
  const h = await harness()
  const a = await h.active()
  const s = await a.sources(h.stream.signal)
  vi.advanceTimersByTime(10000)
  await h.catalog()
  vi.advanceTimersByTime(5000)
  expect(s.current()).toBe(false)
  expect(a.current(target)).toBe(true)
  await h.management()
  vi.advanceTimersByTime(10000)
  expect(a.signal.aborted).toBe(true)
  await h.catalog()
  expect(a.current(target)).toBe(false)
  expect(h.open()).toBeNull()
})

it('uses only the exact fixed API and original credential, never a page cookie, token or source', async () => {
  const h = await harness()
  const a = await h.active()
  const s = await a.sources(h.stream.signal)
  expect(s.tools).toEqual([
    {
      link,
      connectionId: connection.connectionId,
      serviceId: connection.serviceId,
      service: 'Bound',
      name: 'listEvents',
      origin: 'https://calendar.example.org',
      hasCredential: true,
    },
  ])
  expect([s, s.at, s.tools, s.tools[0], s.tools[0].link].every(Object.isFrozen)).toBe(true)
  for (const [i, [url, init]] of h.fetch.mock.calls.entries()) {
    expect(url).toBe(
      h.api + [auth + 'channel', plugins + installationId + '/resources', auth + 'control', read + 'options'][i],
    )
    expect(init).toMatchObject({
      credentials: i === 0 || i === 2 ? 'include' : 'omit',
      redirect: 'error',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      method: 'POST',
    })
    const headers = new Headers(init!.headers)
    expect(headers.get('authorization')).toBe('Bearer ' + h.login.accessToken)
    expect(headers.get('origin')).toBe(h.api)
    expect(headers.has('cookie') || headers.has('referer')).toBe(false)
  }
  const prefix = 'v2/' + installationId + '/read/'
  await h.observe('v2/' + uuid() + '/read/unbind', null, 'POST')
  await h.observe(prefix + 'options', options, 'POST')
  expect(s.current()).toBe(true)
  await h.observe(prefix + 'options', { ...options, links: [] }, 'POST')
  expect(s.signal.aborted).toBe(true)
  const next = await a.sources(h.stream.signal)
  await h.observe(prefix + 'bind', link, 'POST')
  expect(next.signal.aborted).toBe(true)
  expect(a.current(target)).toBe(true)
})

it('rejects stale targets, declarations, request ids, unknown fields and unbound or substituted links', async () => {
  const h = await harness()
  const a = await h.active()
  for (const response of [
    json({ ...options, at: { ...at, expectedVersion: 3 } }),
    json({ ...options, sidebarView: 'day' }),
    json({ ...options, extra: true }),
    json({ ...options, links: [{ ...link, revision: 4 }] }),
    json({
      ...options,
      declaration: { ...declaration, mcp: [{ id: 'calendar', label: 'other', transport: 'remote' }] },
    }),
    Response.json(
      { code: 0, message: 'ok', data: options, requestId: 'other' },
      { headers: { 'x-request-id': 'r', 'cache-control': 'no-store' } },
    ),
  ]) {
    h.fetch.mockResolvedValueOnce(response)
    await expect(a.sources(h.stream.signal)).rejects.toThrow()
  }
  h.fetch.mockResolvedValueOnce(json({ ...options, links: [] }))
  expect((await a.sources(h.stream.signal)).tools).toEqual([])
  const count = h.fetch.mock.calls.length
  await expect(
    a.post(
      read + 'app/input',
      h.init(
        { expectedVersion: 2, expectedRevisionId: revisionId, viewId, link },
        { 'X-Best-App-Step': uuid(), 'X-Best-App-Request': uuid() },
      ),
    ),
  ).rejects.toThrow()
  expect(h.fetch).toHaveBeenCalledTimes(count)
})

it('cancels in-flight options at refresh start even for the same login and drops ignored late replies', async () => {
  const h = await harness()
  const a = await h.active()
  let reply!: (response: Response) => void
  h.fetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        reply = resolve
      }),
  )
  const work = a.sources(h.stream.signal)
  const refresh = h.sign('refresh')
  expect(a.login()).toBeNull()
  expect(a.signal.aborted).toBe(true)
  expect(h.fetch.mock.lastCall![1]!.signal!.aborted).toBe(true)
  reply(json(options))
  await expect(work).rejects.toThrow()
  await refresh
  expect(a.login()).toBeNull()
  expect(h.open()?.login()).toBeTruthy()
})

it('rejects a mismatched action confirmation and discards its late business reply', async () => {
  const h = await harness()
  const a = await h.active()
  await a.sources(h.stream.signal)
  const request = uuid()
  const body = { expectedVersion: 2, expectedRevisionId: revisionId, viewId, link }
  let reply!: (response: Response) => void
  h.fetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        reply = resolve
      }),
  )
  const work = a.post(read + 'app/input', h.init(body, { 'X-Best-App-Step': uuid(), 'X-Best-App-Request': request }))
  const action = {
    kind: 'action',
    challenge: uuid(),
    request,
    intent: { kind: 'input', installationId, body: { ...body, viewId: 'other' } },
  }
  await expect(a.post(auth + 'control', h.init(action))).rejects.toThrow()
  reply(json(null))
  await expect(work).rejects.toThrow()
  await expect(a.post(auth + 'control', h.init({ ...action, intent: { ...action.intent, body } }))).rejects.toThrow()
  expect(h.fetch).toHaveBeenCalledTimes(5)
})

it('revokes the view and selected tool on a new catalog floor without borrowing its lease', async () => {
  const h = await harness()
  const a = await h.active()
  const s = await a.sources(h.stream.signal)
  await h.observe('v2/catalog', { ...v2, catalogVersion: 4 })
  expect(s.signal.aborted).toBe(true)
  expect(a.signal.aborted).toBe(true)
  expect(a.login()).toBeTruthy()
  await h.observe('catalog', { ...v1, catalogVersion: 4 })
  expect(h.open()).toBeNull()
})

it('permits one independent terminal control only for the still-live credential', async () => {
  for (const revoked of [false, true]) {
    const h = await harness()
    const a = await h.active()
    h.owner.abort()
    h.stream.abort()
    if (revoked) h.authority.reset()
    const close = { ...h.init({ kind: 'close', closeKey: uuid() }), keepalive: true, signal: AbortSignal.timeout(3000) }
    if (revoked) await expect(a.post(auth + 'control', close)).rejects.toThrow()
    else expect((await a.post(auth + 'control', close)).status).toBe(200)
    await expect(a.post(auth + 'control', close)).rejects.toThrow()
    expect(h.fetch).toHaveBeenCalledTimes(revoked ? 3 : 4)
  }
})

it('rejects arbitrary paths, headers, redirects and mismatched registration before sending', async () => {
  const h = await harness()
  await h.sign()
  await h.catalog()
  await h.management()
  for (const [path, init] of [
    [auth + 'channel?x', h.start],
    [h.api + auth + 'channel', h.start],
    [auth + 'control', h.start],
    [auth + 'channel', { ...h.start, headers: { ...h.start.headers, Cookie: 'bad' } }],
    [auth + 'channel', { ...h.start, credentials: 'omit' }],
    [auth + 'channel', { ...h.start, redirect: 'follow' }],
    [auth + 'channel', h.init({ ...resource, installationId: uuid() })],
    [auth + 'channel', h.init({ ...resource, installationId, userId: 7 })],
  ] as const) {
    const owner = new AbortController()
    const a = h.authority.appAccess(target, { fetch: h.fetch }, owner.signal)!
    await expect(a.post(path, init as AppPost)).rejects.toThrow()
    owner.abort()
  }
  expect(h.fetch).not.toHaveBeenCalled()
})
