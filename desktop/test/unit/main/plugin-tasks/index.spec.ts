import { expect, it, onTestFinished, vi } from 'vitest'
import { pluginCatalogSnapshotSchema, pluginPackageSummary, validatePluginPackage } from '@best/contracts'
import { createSquaresAdapter } from '@best/workspace/plugin-tasks'
import { createPluginRuntime, type Link } from '@best/workspace/plugin-runtime'
import { desktopConfig } from '../../../../src/main/config'
import { createDesktopTasks } from '../../../../src/main/plugin-tasks'
import { PluginAuthority } from '../../../../src/main/plugins/authority'
import { fixture as account } from '../local-host/host.fixture'
import { fixture } from '../plugin-task-store/fixture'

const native = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  return { app: {}, safeStorage: {}, powerMonitor: new EventEmitter() }
})
vi.mock('electron', () => native)

async function harness(registered = true) {
  const { options } = await fixture()
  const { api, auth, login } = account()
  const requestLock = vi.fn(() => true)
  Object.assign(native.app, options.app, { requestSingleInstanceLock: requestLock })
  Object.assign(native.safeStorage, options.protection)
  const manifest = {
    schemaVersion: 1,
    id: 'test-app',
    name: '任务测试',
    packageVersion: '1.0.0',
    sdkMajor: 1,
    hostedOperations: [{ target: 'math.squares' }],
    entrypoints: { sidebar: { view: 'main' }, chat: { panels: ['main'], cards: [] } },
    views: [{ id: 'main', surface: 'workspace', kind: 'page', source: { type: 'bundle', path: 'ui/main.html' } }],
    permissions: ['services.call', 'tasks.observe'].map((action) => ({ view: 'main', action, target: 'math.squares' })),
  }
  const pack = await validatePluginPackage(
    ['plugin.json', 'ui/main.html'].map((path, i) => ({
      path,
      kind: 'file' as const,
      bytes: Buffer.from(i ? '<p>task</p>' : JSON.stringify(manifest)),
    })),
  )
  const item = {
    ...pluginPackageSummary(pack),
    installationId: crypto.randomUUID(),
    revisionId: crypto.randomUUID(),
    enabled: true,
    version: 2,
    source: 'directory',
    icon: null,
    removing: false,
    packageDigest: pack.digest,
    pluginId: manifest.id,
    packageVersion: manifest.packageVersion,
  }
  const { installationId, revisionId, packageDigest, version } = item
  const target = { userId: login.userId, installationId, revisionId, packageDigest, version, viewId: 'main' }
  const data = pluginCatalogSnapshotSchema.parse({
    userId: 7,
    catalogVersion: 2,
    pinsVersion: 1,
    pinnedIds: [],
    list: [item],
  })
  const resources = {
    ...target,
    files: pack.files.map((f) => ({ path: f.path, base64: Buffer.from(f.bytes).toString('base64') })),
  }
  const envelope = (value: unknown) => Response.json({ code: 0, data: value, message: 'ok', requestId: 'r' })
  const send = vi.fn(async (_url: string, _init: RequestInit) => envelope(resources))
  const tasks = createDesktopTasks(
    desktopConfig(true, { BEST_DESKTOP_API_ORIGIN: api }),
    send,
    registered ? { squares: createSquaresAdapter({ batchSize: 1, confirmAfter: 2 }) } : undefined,
  )!
  onTestFinished(() => tasks.stop())
  const authority = new PluginAuthority(api, vi.fn(), vi.fn(), tasks)
  const authRequest = (path: string, response: Response) =>
    authority.forward(async () => response, api + '/api/auth/' + path, {
      method: 'POST',
      redirect: 'error',
      credentials: 'include',
    })
  await authRequest('login', Response.json(auth))
  const init = {
    method: 'GET',
    redirect: 'error',
    credentials: 'omit',
    headers: { authorization: 'Bearer ' + login.accessToken },
  } as const
  const catalog = () => authority.forward(async () => envelope(data), api + '/api/agent/plugins/catalog', init)
  await catalog()
  const session = tasks.current()!
  const ui = { currentChat: vi.fn(() => true), changed: vi.fn(), confirm: vi.fn(async () => true) }
  tasks.attach(ui)
  const signal = new AbortController().signal
  return {
    api,
    auth,
    login,
    authRequest,
    init,
    data,
    authority,
    send,
    resources,
    catalog,
    session,
    tasks,
    target,
    requestLock,
    envelope,
    ui,
    signal,
  }
}

it('rejects the old static resource path for SDK views and independently binds every returned field', async () => {
  const h = await harness()
  const { installationId, version, viewId, revisionId } = h.target
  const path = h.api + '/api/agent/plugins/' + installationId + '/resources'
  const input = { expectedVersion: version, revisionId, viewId }
  expect(
    (await h.authority.forward(h.send, path, { ...h.init, method: 'POST', body: Buffer.from(JSON.stringify(input)) }))
      .status,
  ).toBe(403)
  expect(h.send).not.toHaveBeenCalled()
  await h.session.ready()
  expect(await h.session.resources(h.target, h.signal)).toEqual(h.resources)
  const [url, init] = h.send.mock.calls[0]
  expect(url).toBe(path)
  expect(init).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store' })
  expect(new Headers(init.headers).get('authorization')).toBe('Bearer ' + h.login.accessToken)
  expect(JSON.parse(String(init.body))).toEqual(input)
  for (const diff of [
    { userId: 8 },
    { installationId: crypto.randomUUID() },
    { version: 3 },
    { revisionId: crypto.randomUUID() },
    { packageDigest: 'f'.repeat(64) },
    { viewId: 'other' },
  ]) {
    h.send.mockResolvedValueOnce(h.envelope({ ...h.resources, ...diff }))
    await expect(h.session.resources(h.target, h.signal)).rejects.toThrow()
  }
})

it.each(['lock', 'protection'])('limits unavailable %s to plugin tasks', async (reason) => {
  const h = await harness()
  if (reason === 'lock') {
    Object.assign(native.app, { hasSingleInstanceLock: () => false })
    h.requestLock.mockReturnValue(false)
  } else Object.assign(native.safeStorage, { isAsyncEncryptionAvailable: async () => false })
  await expect(h.session.ready()).rejects.toThrow()
  expect((await h.catalog()).status).toBe(200)
  expect(h.authority.signedIn).toBe(true)
  expect(h.ui.confirm).not.toHaveBeenCalled()
})

it('shares a single writer, refuses stale grants, and keeps refresh distinct from logout', async () => {
  const h = await harness(false)
  const hosts = await Promise.all(Array.from({ length: 8 }, () => h.session.ready()))
  expect(new Set(hosts).size).toBe(1)
  expect(h.session.snapshot()).toEqual({ rows: [], targets: [] })
  await h.authRequest('refresh', Response.json(h.auth))
  expect(h.tasks.current()).toBe(h.session)
  h.session.floorAt(3)
  expect(h.session.current(h.target)).toBe(false)
  await h.catalog()
  expect(h.session.current(h.target)).toBe(false)
  await h.session.observe({ ...h.data, catalogVersion: 3 }, Date.now())
  expect(h.session.current(h.target)).toBe(true)
  await h.authRequest('refresh', new Response(null, { status: 401 }))
  expect(h.tasks.current()).toBeUndefined()
  expect(h.session.current(h.target)).toBe(false)
})

it('requires a one-use local upgrade drain and seals a write even if its caller leaves', async () => {
  const h = await harness()
  const id = h.target.installationId
  const host = (await h.session.ready())!
  const send = vi.fn(async () => new Response())
  expect((await h.session.write(id, 'upgrade', send)).status).toBe(409)
  const wait = new AbortController()
  await h.session.upgrade(id, wait.signal)
  await expect(host.prepare({ kind: 'sidebar', target: h.target }, h.signal)).rejects.toThrow()
  const uploading = h.session.write(id, 'upgrade', send)
  wait.abort()
  expect((await uploading).status).toBe(200)
  expect((await h.session.write(id, 'upgrade', send)).status).toBe(409)
  expect(send).toHaveBeenCalledOnce()
  expect(h.session.current(h.target)).toBe(false)
})

it('rejects an unconfirmed launch, an inactive chat, an optimistic message and a changed login', async () => {
  const h = await harness()
  const host = (await h.session.ready())!
  const anchor = { conversationId: crypto.randomUUID(), messageId: crypto.randomUUID() }
  const launch = () => host.prepare({ kind: 'chat', target: h.target, anchor }, h.signal)
  h.ui.confirm.mockResolvedValueOnce(false)
  await expect(launch()).rejects.toThrow()
  h.ui.currentChat.mockReturnValueOnce(false)
  await expect(launch()).rejects.toThrow()
  expect(h.send).not.toHaveBeenCalled()
  const now = new Date().toISOString()
  const conversation = {
    id: anchor.conversationId,
    title: '测试',
    modelId: crypto.randomUUID(),
    pinnedAt: null,
    createdAt: now,
    updatedAt: now,
  }
  const message = {
    id: anchor.messageId,
    clientMessageId: anchor.messageId,
    role: 'user',
    status: 'completed',
    content: '问题',
    conversationId: conversation.id,
    parentId: null,
    createdAt: now,
    updatedAt: now,
  }
  h.send
    .mockResolvedValueOnce(h.envelope(conversation))
    .mockResolvedValueOnce(h.envelope({ list: [message], nextCursor: null }))
  await expect(launch()).rejects.toThrow()
  expect(h.send.mock.calls.map(([url]) => url)).toEqual(
    ['', '/messages?limit=100'].map((path) => h.api + '/api/agent/conversations/' + conversation.id + path),
  )
  const page = await host.prepare({ kind: 'sidebar', target: h.target }, h.signal)
  await h.authRequest('refresh', Response.json(account().auth))
  expect(page.signal.aborted).toBe(true)
  expect(h.tasks.current()).not.toBe(h.session)
  await expect(h.session.resources(h.target, h.signal)).rejects.toThrow()
})

it('retains the same-login writer handoff and still erases a released partition on logout', async () => {
  const h = await harness()
  const first = await h.session.ready()
  await h.tasks.stop()
  expect(h.tasks.current()).toBeUndefined()
  expect(first?.list()).toEqual([])
  const next = createDesktopTasks(desktopConfig(true, { BEST_DESKTOP_API_ORIGIN: h.api }), h.send)!
  onTestFinished(() => next.stop())
  next.login(h.login)
  const successor = next.current()!
  await successor.observe(h.data, Date.now())
  await successor.ready()
  expect(successor.current(h.target)).toBe(true)
  h.tasks.logout()
  await h.tasks.stop()
  expect(successor.current(h.target)).toBe(false)
})

it('ignores a successful mixed directory read that arrives after sign-out', async () => {
  const h = await harness()
  let release!: (response: Response) => void
  const response = new Promise<Response>((resolve) => {
    release = resolve
  })
  const read = h.authority.forward(() => response, h.api + '/api/agent/plugins/catalog', h.init)
  await h.authRequest('logout', new Response())
  release(h.envelope(h.data))
  expect((await read).type).toBe('error')
  expect(h.tasks.current()).toBeUndefined()
  await expect(h.session.ready()).rejects.toThrow()
})

it('does not reopen a suspended writer from a renderer catalog already in flight', async () => {
  const h = await harness()
  await h.session.ready()
  const pending = h.catalog()
  native.powerMonitor.emit('lock-screen')
  expect((await pending).type).toBe('error')
  expect(h.session.current(h.target)).toBe(false)
  await h.catalog()
  expect(h.session.current(h.target)).toBe(true)
})

it('keeps management catalogs out of task authority while invalidating superseded versions', async () => {
  const h = await harness()
  await h.session.ready()
  const get = (data: unknown, path = 'v2/catalog') =>
    h.authority.forward(async () => h.envelope(data), h.api + '/api/agent/plugins/' + path, h.init)
  const v2 = { ...h.data, protocolVersion: 2 }
  expect((await get(v2)).status).toBe(200)
  expect(h.session.current(h.target)).toBe(true)
  for (const data of [h.data, { ...v2, protocolVersion: 3 }, { ...v2, userId: 8 }, { ...v2, extra: true }])
    expect((await get(data)).type).toBe('error')
  expect((await get(v2, 'catalog')).type).toBe('error')
  expect(h.session.current(h.target)).toBe(false)
  await get(v2)
  expect(h.session.current(h.target)).toBe(false)
  await h.catalog()
  expect(h.session.current(h.target)).toBe(true)
  await get({ ...v2, catalogVersion: 3 })
  await h.catalog()
  expect(h.session.current(h.target)).toBe(false)
  expect((await get(v2)).type).toBe('error')
  await get({ ...h.data, catalogVersion: 3 }, 'catalog')
  expect(h.session.current(h.target)).toBe(true)
})

async function connect(registered = true) {
  const h = await harness(registered)
  const host = (await h.session.ready())!
  const view = await host.prepare({ kind: 'sidebar', target: h.target }, h.signal)
  const runtime = await createPluginRuntime({ target: h.target, resources: h.resources, signal: view.signal })
  let receive!: (input: unknown) => void
  let challenge: object | undefined
  let reply: (ok: boolean) => void = () => {}
  const link: Link = {
    listen(next) {
      receive = next
      return () => {}
    },
    send(frame) {
      if ('challenge' in frame) challenge = frame
      if ('requestId' in frame) reply(frame.ok)
    },
    close: () => reply(false),
  }
  view.attach(runtime, link, {
    current: () => true,
    context: () => ({ locale: 'zh-CN', theme: 'light', platform: 'desktop' }),
    onStatus: () => {},
    openView: async () => false,
  })
  receive('best-package:' + runtime.instanceId + ':ready')
  const send = (method: string, params: object) =>
    new Promise<boolean>((resolve) => {
      reply = resolve
      receive({ method, requestId: crypto.randomUUID(), params })
    })
  expect(await send('connect', { sdkMajor: 1, ...challenge })).toBe(true)
  const { userId, installationId, revisionId, version } = h.target
  const lease = { userId, installationId, revisionId, version, leaseMs: 15000 }
  const call = () => send('services.call', { target: 'math.squares', input: { count: 4 } })
  return { ...h, host, view, call, lease }
}

it('sends no lease for the production default or an unapproved service call', async () => {
  for (const registered of [false, true]) {
    const h = await connect(registered)
    h.ui.confirm.mockResolvedValue(!registered)
    expect(await h.call()).toBe(false)
    expect(h.ui.confirm).toHaveBeenCalledTimes(registered ? 2 : 1)
    expect(h.send).not.toHaveBeenCalled()
    h.view.close()
    await h.tasks.stop()
  }
})

it('holds locally and sends only the authorized version and revision before acceptance', async () => {
  const h = await connect()
  const { installationId, revisionId, version } = h.target
  h.send.mockImplementation(async () => {
    expect(h.host.list()).toEqual([])
    return h.envelope(h.lease)
  })
  expect(await h.call()).toBe(true)
  expect(h.send).toHaveBeenCalledOnce()
  const [url, init] = h.send.mock.calls[0]
  expect(url).toBe(h.api + '/api/agent/plugins/' + installationId + '/task-lease')
  expect(init).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store' })
  expect(Object.fromEntries(new Headers(init.headers))).toEqual({
    authorization: 'Bearer ' + h.login.accessToken,
    origin: h.api,
    'content-type': 'application/json',
  })
  expect(JSON.parse(String(init.body))).toEqual({ expectedVersion: version, revisionId })
  h.view.close()
  await vi.waitFor(() => expect(h.host.list()[0]?.state).toBe('waiting_user'))
  expect(init.signal?.aborted).toBe(false)
  native.powerMonitor.emit('suspend')
  expect(init.signal?.aborted).toBe(true)
  expect(h.session.current(h.target)).toBe(false)
})

it.each([
  ['old server', () => new Response(null, { status: 404 })],
  ['unauthorized', () => new Response(null, { status: 401 })],
  ['redirect', () => Response.redirect('https://other.invalid')],
  ['extra envelope key', (h) => Response.json({ code: 0, data: h.lease, requestId: 'r', message: 'ok', extra: true })],
  ...[
    { version: 3 },
    { userId: 8 },
    { revisionId: crypto.randomUUID() },
    { installationId: crypto.randomUUID() },
    { leaseMs: 15001 },
    { taskId: 'injected' },
  ].map((diff) => [Object.keys(diff)[0], (h: Connected) => h.envelope({ ...h.lease, ...diff })] as const),
] satisfies ReadonlyArray<readonly [string, (h: Connected) => Response]>)(
  'refuses %s without accepting or replaying',
  async (_, response) => {
    const h = await connect()
    h.send.mockResolvedValueOnce(response(h))
    expect(await h.call()).toBe(false)
    expect(h.send).toHaveBeenCalledOnce()
    expect(h.host.list()).toEqual([])
  },
)

type Connected = Awaited<ReturnType<typeof connect>>

function clock() {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
}

it('does not extend the admission deadline when the same login rotates successfully', async () => {
  clock()
  const h = await connect()
  h.session.renew({ ...h.login, expiresAt: Date.now() + 7000 })
  h.send.mockImplementation(async (url) => h.envelope(url.endsWith('/catalog') ? h.data : h.lease))
  expect(await h.call()).toBe(true)
  h.view.close()
  await vi.waitFor(() => expect(h.host.list()[0]?.state).toBe('waiting_user'))
  await h.authRequest('refresh', Response.json(h.auth))
  await vi.advanceTimersByTimeAsync(7100)
  await vi.waitFor(() => expect(h.host.list()[0]?.state).toBe('interrupted'))
  expect(h.session.current(h.target)).toBe(true)
  await vi.advanceTimersByTimeAsync(5000)
  expect(h.send.mock.calls.filter(([url]) => url.endsWith('/task-lease'))).toHaveLength(2)
})

it('checks the directory independently after closing the view and stops after losing authority', async () => {
  clock()
  const h = await connect()
  const paths: string[] = []
  h.send.mockImplementation(async (url) => {
    const path = url.split('/').at(-1)!
    paths.push(path)
    return h.envelope(path === 'catalog' ? h.data : h.lease)
  })
  await vi.advanceTimersByTimeAsync(5100)
  expect(await h.call()).toBe(true)
  expect(paths).toEqual(['task-lease'])
  h.view.close()
  await vi.waitFor(() => expect(h.host.list()[0]?.state).toBe('waiting_user'))
  await vi.advanceTimersByTimeAsync(15500)
  expect(h.host.list()[0]?.state).toBe('waiting_user')
  expect(paths.filter((path) => path === 'task-lease')).toHaveLength(4)
  expect(paths.filter((path) => path === 'catalog')).toHaveLength(4)
  h.data.catalogVersion++
  h.data.list[0].enabled = false
  await vi.advanceTimersByTimeAsync(5100)
  expect(h.session.current(h.target)).toBe(false)
  const count = paths.length
  await vi.advanceTimersByTimeAsync(16000)
  expect(paths).toHaveLength(count)
})

it('cannot keep a job alive by renewing leases after a failed directory check', async () => {
  clock()
  const h = await connect()
  h.send.mockImplementation(async (url) =>
    url.endsWith('/catalog') ? h.envelope({ ...h.data, protocolVersion: 2 }) : h.envelope(h.lease),
  )
  expect(await h.call()).toBe(true)
  h.view.close()
  await vi.waitFor(() => expect(h.host.list()[0]?.state).toBe('waiting_user'))
  await vi.advanceTimersByTimeAsync(5100)
  expect(h.session.current(h.target)).toBe(false)
  const count = h.send.mock.calls.length
  await vi.advanceTimersByTimeAsync(16000)
  expect(h.send).toHaveBeenCalledTimes(count)
})

it.each(['revoke', 'lock-screen', 'rotate', 'logout'])('drops a late lease after %s', async (reason) => {
  const h = await connect()
  let finish!: (value: Response) => void
  h.send.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  const pending = h.call()
  await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce())
  if (reason === 'rotate') await h.authRequest('refresh', Response.json(h.auth))
  else if (reason === 'logout') h.tasks.logout()
  else if (reason === 'revoke') h.session.revoke(h.target.installationId)
  else native.powerMonitor.emit('lock-screen')
  finish(h.envelope(h.lease))
  expect(await pending).toBe(false)
  expect(h.host.list()).toEqual([])
  expect(h.send).toHaveBeenCalledOnce()
})
