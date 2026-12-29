import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { parsePluginBinding, validatePluginPackage } from '@best/contracts'
import { desktopConfig, localOrigin } from '../../../../src/main/config'
import { attachPlugins, bounds } from '../../../../src/main/plugins'
import { plugins } from '../../../../src/main/plugins/routes'
import { fixture } from '../local-host/host.fixture'

const mocks = vi.hoisted(() => ({
  open: vi.fn(), resolve: vi.fn(), create: vi.fn(), fetch: vi.fn(),
  embeds: new Map<string, string>(),
}))
vi.mock('electron', () => ({
  shell: { openExternal: mocks.open },
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}))
vi.mock('../../../../src/main/plugins/policy', () => ({
  pluginPolicy: () => ({ resolve: mocks.resolve, embeds: mocks.embeds }),
}))
vi.mock('../../../../src/main/plugins/document', () => ({ fetchDocument: mocks.fetch }))
vi.mock('../../../../src/main/plugins/view', () => ({ createPage: mocks.create }))

const installationId = crypto.randomUUID()
const key = crypto.randomUUID()
const binding = parsePluginBinding('https://calendar.example.org/month')!
const target = { installationId, version: 2, userId: 7, binding }
const resolvePath = plugins + '/' + installationId + '/resolve'
const envelope = (data: unknown) => Response.json({ code: 0, message: 'ok', requestId: 'r', data })
const list = (enabled: boolean) => envelope({
  userId: 7, catalogVersion: 3, pinsVersion: 1, pinnedIds: [],
  list: [{ installationId, binding, name: '日历', icon: null, version: 2, enabled }],
})

function harness() {
  vi.useFakeTimers()
  const { auth, api, login } = fixture()
  const frame = { detached: false, url: localOrigin + '/#/chat' }
  const handlers = new Map<string, (...args: unknown[]) => Promise<boolean>>()
  const ipc = Object.assign(new EventEmitter(), {
    handle: (name: string, handler: (...args: unknown[]) => Promise<boolean>) => handlers.set(name, handler),
  })
  const wc = Object.assign(new EventEmitter(), {
    ipc, mainFrame: frame, isDestroyed: () => false, send: vi.fn(), getZoomFactor: () => 1,
  })
  const owner = Object.assign(new EventEmitter(), {
    webContents: wc, getContentSize: () => [800, 600], isFocused: () => true, isDestroyed: () => false,
    isVisible: () => true, isMinimized: () => false,
  })
  const observe = attachPlugins(owner as unknown as Electron.BrowserWindow,
    desktopConfig(true, { BEST_DESKTOP_API_ORIGIN: api }), {})
  const event = { sender: wc, senderFrame: frame }
  const send = vi.fn(async (_url: string, _init: RequestInit) => envelope(target))
  const request = (path = resolvePath, token = login.accessToken, data: object = { expectedVersion: 2 },
    signal?: AbortSignal) => observe(send)(api + path, {
    method: path === plugins || path === plugins + '/catalog' || path.startsWith(plugins + '/operations/')
      ? 'GET' : 'POST',
    body: new TextEncoder().encode(JSON.stringify(data)).buffer, signal,
    redirect: 'error', credentials: 'omit', headers: { authorization: 'Bearer ' + token },
  })
  const authenticate = () => {
    send.mockResolvedValueOnce(Response.json(auth))
    return request('/api/auth/login')
  }
  const start = (caller = event, id = installationId, version = 2) =>
    ipc.emit('plugin:open', caller, key, id, version, 7)
  const external = handlers.get('plugin:external')!
  const click = () => {
    ipc.emit('plugin:bounds', event, key, [0, 80, 700, 500])
    wc.emit('before-mouse-event', {}, { type: 'mouseUp', button: 'left' })
    ipc.emit('plugin:gesture', event, key)
  }
  const page = { close: vi.fn(), bounds: vi.fn(), focus: vi.fn() }
  mocks.resolve.mockResolvedValue('93.184.216.34')
  mocks.embeds.set(binding.url, 'a'.repeat(64))
  mocks.fetch.mockResolvedValue({ status: 'ok' })
  mocks.create.mockImplementation((_owner, _url, _doc, notify) => {
    queueMicrotask(() => notify('displayed'))
    return page
  })
  async function load() {
    await authenticate()
    await request()
    start()
    await vi.advanceTimersByTimeAsync(0)
  }
  return { request, authenticate, start, load, page, click, external, wc, owner, ipc, event, send }
}

afterEach(() => {
  mocks.embeds.clear()
  vi.resetAllMocks()
  vi.useRealTimers()
})

it('requires the current main frame, login bearer and a single-use matching resolution', async () => {
  const h = harness()
  expect((await h.request()).status).toBe(401)
  await h.authenticate()
  expect((await h.request(resolvePath, 'wrong')).status).toBe(401)
  h.start()
  expect(mocks.resolve).not.toHaveBeenCalled()
  await h.request()
  h.start({ ...h.event, senderFrame: { ...h.event.senderFrame } })
  expect(mocks.resolve).not.toHaveBeenCalled()
  h.start(h.event, installationId, 3)
  expect(mocks.resolve).not.toHaveBeenCalled()
  await h.request()
  h.start()
  await vi.advanceTimersByTimeAsync(0)
  expect(mocks.create).toHaveBeenCalledOnce()
  h.start()
  expect(h.page.close).toHaveBeenCalledOnce()
  expect(mocks.resolve).toHaveBeenCalledOnce()
})

it('drops late resolve responses after sign-out, newer resolves and newer revoking lists', async () => {
  const h = harness()
  await h.authenticate()
  for (const next of ['resolve', 'list', 'logout']) {
    let finish!: (response: Response) => void
    h.send.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const old = h.request()
    if (next === 'resolve') {
      await h.request()
      h.start()
      await vi.advanceTimersByTimeAsync(0)
    } else if (next === 'list') {
      h.send.mockResolvedValueOnce(list(false))
      await h.request(plugins)
    } else await h.request('/api/auth/logout')
    finish(envelope(target))
    await old
    h.start()
    expect(mocks.resolve).toHaveBeenCalledOnce()
  }
})

it('only extends the lease from a fresh matching catalog and destroys independently of layout pulses', async () => {
  const h = harness()
  await h.load()
  await vi.advanceTimersByTimeAsync(9000)
  h.send.mockResolvedValueOnce(list(true))
  await h.request(plugins)
  await vi.advanceTimersByTimeAsync(14999)
  h.ipc.emit('plugin:bounds', h.event, key, [20, 80, 600, 500])
  expect(h.page.bounds).toHaveBeenLastCalledWith({ x: 20, y: 80, width: 580, height: 420 })
  expect(h.page.close).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(h.page.close).toHaveBeenCalledOnce()
  expect(h.wc.send).toHaveBeenLastCalledWith('plugin:event', key, 'expired')
})

it.each(['blur', 'hide', 'minimize', 'closed', 'logout', 'disabled', 'crash'])('revokes on %s', async reason => {
  const h = harness()
  await h.load()
  if (reason === 'logout') await h.request('/api/auth/logout')
  else if (reason === 'disabled') {
    h.send.mockResolvedValueOnce(list(false))
    await h.request(plugins)
  } else if (reason === 'crash') h.wc.emit('render-process-gone')
  else h.owner.emit(reason)
  expect(h.page.close).toHaveBeenCalledOnce()
  h.ipc.emit('plugin:focus', h.event, key)
  expect(h.page.focus).not.toHaveBeenCalled()
})

it('requires a native input, explicit gesture and a later matching resolution for each external open', async () => {
  const h = harness()
  mocks.embeds.clear()
  await h.load()
  expect(mocks.fetch).not.toHaveBeenCalled()
  expect(h.wc.send).toHaveBeenLastCalledWith('plugin:event', key, 'unsupported')
  await h.request()
  h.ipc.emit('plugin:gesture', h.event, key)
  expect(await h.external(h.event, key)).toBe(false)
  h.click()
  expect(await h.external(h.event, key)).toBe(false)
  h.click()
  await h.request()
  expect(await h.external(h.event, key, 'https://other.invalid')).toBe(false)
  expect(await h.external(h.event, key)).toBe(true)
  expect(await h.external(h.event, key)).toBe(false)
  expect(mocks.open).toHaveBeenCalledExactlyOnceWith(binding.url)
})

it('does not hand off a cancelled, late, failed or changed target', async () => {
  const h = harness()
  mocks.embeds.clear()
  await h.load()
  h.click()
  await h.request()
  await vi.advanceTimersByTimeAsync(5001)
  expect(await h.external(h.event, key)).toBe(false)
  h.click()
  await h.request()
  const opening = h.external(h.event, key)
  h.ipc.emit('plugin:cancel', h.event, key)
  expect(await opening).toBe(false)
  h.click()
  h.send.mockResolvedValueOnce(envelope({ ...target, binding: parsePluginBinding(binding.url + 'ly') }))
  await h.request()
  expect(await h.external(h.event, key)).toBe(false)
  h.click()
  await h.request()
  mocks.resolve.mockRejectedValueOnce(new Error())
  expect(await h.external(h.event, key)).toBe(false)
  expect(mocks.open).not.toHaveBeenCalled()
  expect(h.wc.send).toHaveBeenLastCalledWith('plugin:event', key, 'blocked')
})

it('distinguishes a load timeout from an embedding denial, without reviving a late document', async () => {
  const h = harness()
  let finish!: (value: unknown) => void
  mocks.fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await h.load()
  await vi.advanceTimersByTimeAsync(10000)
  expect(h.wc.send).toHaveBeenLastCalledWith('plugin:event', key, 'timeout')
  finish({ status: 'ok' })
  await vi.advanceTimersByTimeAsync(0)
  expect(mocks.create).not.toHaveBeenCalled()
})

it('rounds edges inward at zoom and rejects invalid or out-of-window bounds', () => {
  expect(bounds([1, 5, 300, 400], [800, 600], 1.5)).toEqual({ x: 2, y: 8, width: 448, height: 592 })
  for (const value of [[1, 0, 50, 90], [0, 80, 900, 600], [0, 30, 3, Infinity],
    [0, 0.1, 400, 500], [0, 300, 400, 200], [-1, 1, 2, 4], null]) expect(bounds(value, [800, 600], 1)).toBeNull()
})

async function packageHarness() {
  const h = harness()
  await h.authenticate()
  const manifest = {
    schemaVersion: 1, id: 'desktop-example', name: '示例', packageVersion: '1.0.0',
    entrypoints: { sidebar: { view: 'main' } },
    views: [{ id: 'main', surface: 'workspace', kind: 'page', source: { type: 'bundle', path: 'ui/index.html' } }],
  }
  const files = Object.entries({
    'plugin.json': JSON.stringify(manifest), 'ui/index.html': '<p>desktop content</p>',
  }).map(([path, value]) => ({ path, bytes: Buffer.from(value), kind: 'file' as const }))
  const { digest } = await validatePluginPackage(files)
  const id = crypto.randomUUID()
  const revisionId = crypto.randomUUID()
  const ref = {
    installationId: id, revisionId, viewId: 'main', userId: 7, version: 2, packageDigest: digest,
  }
  const resources = { ...ref, files: files.map(({ path, bytes }) => ({ path, base64: bytes.toString('base64') })) }
  const catalog = (change: object = {}, catalogVersion = 3) => {
    h.send.mockResolvedValueOnce(envelope({
      userId: 7, catalogVersion, pinsVersion: 1, pinnedIds: [],
      list: [
        { installationId, name: '日历', binding, icon: null, version: 2, enabled: true },
        {
          installationId: id, revisionId, packageDigest: digest, enabled: true, name: manifest.name, icon: null,
          version: 2, source: 'directory', pluginId: manifest.id, packageVersion: manifest.packageVersion,
          kind: 'app', sidebarView: 'main', openViews: ['main'], requestedPermissions: [], unsupported: [],
          removing: false, ...change,
        },
      ],
    }))
    return h.request(plugins + '/catalog')
  }
  const read = (signal?: AbortSignal, change: object = {}) => h.request(plugins + '/' + id + '/resources',
    undefined, { revisionId, viewId: 'main', expectedVersion: 2, ...change }, signal)
  const startPackage = (input: object = ref) => h.ipc.emit('plugin:package', h.event, key, input)
  async function obtain(change: object = {}, signal?: AbortSignal) {
    h.send.mockResolvedValueOnce(envelope({ ...resources, ...change }))
    return read(signal)
  }
  async function display() {
    expect((await catalog()).status).toBe(200)
    expect((await obtain()).status).toBe(200)
    startPackage()
    await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledOnce())
    expect(h.wc.send).toHaveBeenLastCalledWith('plugin:event', key, 'displayed')
  }
  return { ...h, catalog, read, ref, resources, startPackage, obtain, display }
}

it('uses backend files once, passes the runtime policy, hides on obstruction and refuses package handoff', async () => {
  const h = await packageHarness()
  await h.display()
  const [, url, doc, , instance] = mocks.create.mock.calls[0]
  expect(url).toMatch(/^https:\/\/[0-9a-f-]{36}\.invalid\/$/)
  const html = new TextDecoder().decode(doc.bytes)
  expect(html).toContain('desktop content')
  expect(html).not.toContain(h.ref.installationId)
  expect(html).toContain('best-package:' + instance + ':')
  const policy = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1]
  expect(doc.policy).toBe("sandbox allow-scripts; frame-ancestors 'none'; " + policy)
  h.click()
  expect(await h.external(h.event, key)).toBe(false)
  expect(mocks.resolve).not.toHaveBeenCalled()
  expect(mocks.open).not.toHaveBeenCalled()
  h.ipc.emit('plugin:bounds', h.event, key, null)
  expect(h.page.bounds).toHaveBeenLastCalledWith(null)
  h.startPackage()
  expect(h.page.close).toHaveBeenCalledOnce()
  expect(h.wc.send).toHaveBeenLastCalledWith('plugin:event', key, 'expired')
})

it('requires a fresh mixed catalog before fetching and rejects all mismatched resource or IPC fields', async () => {
  const h = await packageHarness()
  expect((await h.read()).status).toBe(403)
  await h.catalog()
  for (const change of [{ expectedVersion: 3 }, { viewId: 'other' }, { revisionId: crypto.randomUUID() }])
    expect((await h.read(undefined, change)).status).toBe(403)
  expect(h.send).toHaveBeenCalledTimes(2)
  for (const change of [{ userId: 8 }, { installationId }, { version: 3 }, { viewId: 'other' },
    { revisionId: crypto.randomUUID() }, { packageDigest: '0'.repeat(64) }]) {
    expect((await h.obtain(change)).type).toBe('error')
    h.startPackage()
    expect((await h.obtain()).status).toBe(200)
    h.startPackage({ ...h.ref, ...change })
    h.startPackage()
  }
  for (const change of [{ html: '<p>' }, { files: [] }, { path: 'a' }, { policy: '*' }]) {
    await h.obtain()
    h.startPackage({ ...h.ref, ...change })
    h.startPackage()
  }
  await vi.advanceTimersByTimeAsync(15000)
  expect((await h.read()).status).toBe(403)
  expect(mocks.create).not.toHaveBeenCalled()
})

it('renews packages only from a matching mixed catalog, never the URL subset or a layout pulse', async () => {
  const h = await packageHarness()
  await h.display()
  await vi.advanceTimersByTimeAsync(9000)
  await h.catalog()
  await vi.advanceTimersByTimeAsync(9000)
  h.send.mockResolvedValueOnce(list(true))
  await h.request(plugins)
  h.click()
  expect(h.page.close).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(6000)
  expect(h.page.close).toHaveBeenCalledOnce()
})

it.each(['blur', 'logout', 'disabled', 'removed', 'revision', 'digest', 'view', 'runtime timeout'])(
  'destroys the package on %s and ignores a stale ready', async reason => {
    const h = await packageHarness()
    await h.display()
    const notify = mocks.create.mock.calls[0][3]
    if (reason === 'blur') h.owner.emit('blur')
    if (reason === 'logout') await h.request('/api/auth/logout')
    if (reason === 'disabled') await h.catalog({ enabled: false }, 4)
    if (reason === 'removed') await h.catalog({ removing: true, enabled: false }, 4)
    if (reason === 'revision') await h.catalog({ revisionId: crypto.randomUUID() }, 4)
    if (reason === 'digest') await h.catalog({ packageDigest: 'a'.repeat(64) }, 4)
    if (reason === 'view') await h.catalog({ openViews: ['other'], sidebarView: 'other' }, 4)
    if (reason === 'runtime timeout') notify('timeout')
    expect(h.page.close).toHaveBeenCalledOnce()
    notify('displayed')
    expect(h.wc.send).toHaveBeenLastCalledWith('plugin:event', key, reason === 'runtime timeout' ? 'timeout' : 'expired')
  },
)

it('drops pending, cancelled and superseded grants, including a revoked grant after a stale catalog', async () => {
  const h = await packageHarness()
  await h.catalog()
  const cancel = new AbortController()
  await h.obtain({}, cancel.signal)
  cancel.abort()
  h.startPackage()
  for (const action of ['resolve', 'blur', 'disable']) {
    let finish!: (value: Response) => void
    h.send.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const pending = h.read()
    const signal = h.send.mock.lastCall![1].signal
    expect(signal?.aborted).toBe(false)
    if (action === 'resolve') await h.request()
    if (action === 'blur') h.owner.emit('blur')
    if (action === 'disable') {
      await h.catalog({ enabled: false }, 4)
      await h.catalog({}, 3)
    }
    expect(signal?.aborted).toBe(true)
    finish(envelope(h.resources))
    expect((await pending).type).toBe('error')
    h.startPackage()
  }
  expect((await h.read()).status).toBe(403)
  expect(mocks.create).not.toHaveBeenCalled()
})

it('never uses a newer receipt or inconsistent catalog as authority to restore a stale grant', async () => {
  const h = await packageHarness()
  await h.catalog()
  await h.obtain()
  const operationId = crypto.randomUUID()
  h.send.mockResolvedValueOnce(envelope({ operationId, userId: 7, installationId: h.ref.installationId, catalogVersion: 4 }))
  const path = plugins + '/operations/' + operationId
  expect((await h.request(path)).status).toBe(200)
  h.startPackage()
  expect((await h.read()).status).toBe(403)
  await h.catalog({}, 4)
  expect((await h.obtain()).status).toBe(200)
  expect((await h.catalog({ enabled: false }, 4)).type).toBe('error')
  h.startPackage()
  expect(mocks.create).not.toHaveBeenCalled()
})

it.each([401, 403, 409])('keeps backend %s available to the caller while discarding package authority', async status => {
  const h = await packageHarness()
  await h.catalog()
  h.send.mockResolvedValueOnce(Response.json({ status }, { status }))
  const denied = await h.read()
  expect(denied.status).toBe(status)
  expect(h.send.mock.lastCall![1].signal?.aborted).toBe(false)
  expect(await denied.json()).toEqual({ status })
  h.startPackage()
  expect(h.wc.send).toHaveBeenLastCalledWith('plugin:event', key, 'expired')
})
