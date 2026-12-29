import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import type { AppHostOptions, AppSources } from '@best/workspace/plugin-app-host'
import type { AppReply } from '../../../../src/shared/plugin-app'
import { desktopConfig } from '../../../../src/main/config'
import { attachPlugins } from '../../../../src/main/plugins'

const mocks = vi.hoisted(() => ({
  authority: vi.fn(),
  create: vi.fn(),
  host: vi.fn(),
  renderer: {},
  backend: {},
}))
vi.mock('electron', () => ({
  powerMonitor: { on: vi.fn(), off: vi.fn() },
  session: { fromPartition: (name: string) => (name.endsWith('-api') ? mocks.backend : mocks.renderer) },
}))
vi.mock('../../../../src/main/plugins/authority', () => ({ PluginAuthority: mocks.authority }))
vi.mock('../../../../src/main/plugins/view', () => ({ createPage: mocks.create }))
vi.mock('@best/workspace/plugin-app-host', () => ({ createPluginAppHost: mocks.host }))
vi.mock('@best/workspace/plugin-runtime', () => ({
  createPluginRuntime: async () => ({ html: '', instanceId: 'instance' }),
  PLUGIN_RUNTIME_TIMEOUT_MS: 5000,
}))

const target = {
  userId: 7,
  installationId: crypto.randomUUID(),
  version: 1,
  revisionId: crypto.randomUUID(),
  viewId: 'month',
  packageDigest: 'a'.repeat(64),
}
const viewport = [10, 70, 790, 599]
const layout = { action: 'layout', viewport: [10, 200, 790, 599], controls: [10, 70, 790, 200] }
const proof = { via: 'mouse', button: [30, 90, 140, 130] }
const tick = () => vi.advanceTimersByTimeAsync(0)

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { resolve, promise }
}

function harness() {
  vi.useFakeTimers()
  const frame = { url: 'https://best.invalid/#/chat', detached: false }
  const wc = Object.assign(new EventEmitter(), {
    ipc: Object.assign(new EventEmitter(), { handle: vi.fn() }),
    mainFrame: frame,
    isDestroyed: () => false,
    getZoomFactor: () => 1,
    isFocused: vi.fn(() => true),
    send: vi.fn(),
    session: mocks.renderer,
  })
  const owner = Object.assign(new EventEmitter(), {
    webContents: wc,
    getContentSize: () => [800, 600],
    isFocused: vi.fn(() => true),
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
  })
  const port = Object.assign(new EventEmitter(), {
    postMessage: vi.fn<(message: AppReply) => void>(),
    close: vi.fn(),
    start: vi.fn(),
  })
  const activation = deferred<void>()
  const source = new AbortController()
  const list = {
    signal: source.signal,
    current: () => !source.signal.aborted,
    tools: [{ name: 'first' }, { name: 'second' }],
    at: {},
    sidebarView: 'month',
  } as unknown as AppSources
  const life = new AbortController()
  const access = {
    target,
    signal: life.signal,
    sources: vi.fn(async (_signal: AbortSignal) => list),
    current: () => true,
  }
  const authority = { signedIn: true, discard: vi.fn(), appAccess: vi.fn(() => access), take: vi.fn() }
  mocks.authority.mockImplementation(function () {
    return authority
  })
  const page = {
    obscured: vi.fn(() => true),
    bounds: vi.fn(),
    displayed: vi.fn(() => true),
    close: vi.fn(),
    focus: vi.fn(),
  }
  let notify!: (status: string) => void
  mocks.create.mockImplementation((_owner, _url, _doc, report) => {
    notify = report
    return page
  })
  const channel = new AbortController()
  let callbacks!: AppHostOptions
  const host = {
    signal: channel.signal,
    close: vi.fn(() => channel.abort()),
    open: vi.fn(async () => {
      expect(await callbacks.display({ ...target, files: [] }, channel.signal)).toBe(true)
      await activation.promise
    }),
    input: vi.fn(async (_list, _tool, gesture) => {
      expect(callbacks.consume('input', gesture)).toBe(true)
      expect(callbacks.consume('input', gesture)).toBe(false)
      callbacks.clear()
      callbacks.present({
        kind: 'input',
        key: 'form',
        fields: { type: 'object', additionalProperties: false },
        expiresAt: new Date(Date.now() + 30000).toISOString(),
      })
    }),
    prepare: vi.fn(async (_key, args, gesture) => {
      expect(callbacks.consume('prepare', gesture)).toBe(true)
      callbacks.clear()
      callbacks.present({
        kind: 'approval',
        key: 'review',
        tool: list.tools[1],
        args,
        expiresAt: new Date(Date.now() + 30000).toISOString(),
      })
    }),
    decide: vi.fn(async (_key, action, gesture) => {
      expect(callbacks.consume(action, gesture)).toBe(true)
      callbacks.clear()
      if (action === 'allow') callbacks.present({ kind: 'result', output: { count: 2 } })
    }),
  }
  mocks.host.mockImplementation((options) => {
    callbacks = options
    return host
  })
  attachPlugins(
    owner as unknown as Electron.BrowserWindow,
    desktopConfig(true, { BEST_DESKTOP_API_ORIGIN: 'https://api.invalid' }),
    {},
  )
  const event = { sender: wc, senderFrame: frame, ports: [port] }
  const connect = (change = {}, input = {}) =>
    wc.ipc.emit('best:app-open', { ...event, ...change }, { target, viewport, ...input })
  let n = 0
  async function send(data: object, ports: object[] = []) {
    port.emit('message', { data: { n: ++n, ...data }, ports })
    await tick()
    return n
  }
  function click(x = 60) {
    wc.emit('before-mouse-event', {}, { type: 'mouseUp', button: 'left', x, y: 100, clickCount: 1 })
  }
  async function act(action: string, fields = {}) {
    click()
    return send({ action, proof, ...fields })
  }
  async function load() {
    connect()
    await tick()
    notify('displayed')
    await tick()
    expect(port.postMessage).not.toHaveBeenCalled()
    activation.resolve()
    await tick()
    expect(port.postMessage).toHaveBeenCalledWith({ kind: 'displayed' })
    await send(layout)
    expect(page.bounds).toHaveBeenLastCalledWith({ x: 10, y: 200, width: 780, height: 399 })
  }
  return {
    owner,
    wc,
    event,
    port,
    connect,
    load,
    click,
    send,
    act,
    life,
    host,
    source,
    channel,
    list,
    access,
    page,
    authority,
    activation,
    notify: (status: string) => notify(status),
  }
}

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.resetAllMocks()
})

it('expires only the authenticated application view when its site data is cleared', async () => {
  const h = harness()
  await h.load()
  const owner = mocks.create.mock.calls[0][5] as { userId: number; expire(): void }
  expect(owner.userId).toBe(h.access.target.userId)
  owner.expire()
  owner.expire()
  await tick()
  expect(h.port.close).toHaveBeenCalledTimes(1)
  expect(h.page.close).toHaveBeenCalledTimes(1)
  expect(h.port.postMessage).toHaveBeenCalledWith({ kind: 'closed', status: 'expired' })
})

it.each(['sender', 'frame', 'foreground', 'login', 'viewport', 'fields'])(
  'rejects a wrong %s before access',
  (reason) => {
    const h = harness()
    if (reason === 'foreground') h.owner.isFocused.mockReturnValue(false)
    if (reason === 'login') h.authority.signedIn = false
    h.connect(
      reason === 'sender' ? { sender: {} } : reason === 'frame' ? { senderFrame: {} } : {},
      reason === 'viewport' ? { viewport: null } : reason === 'fields' ? { login: {} } : {},
    )
    expect(h.port.close).toHaveBeenCalledOnce()
    expect(h.authority.appAccess).not.toHaveBeenCalled()
  },
)

it('allows a hidden controls slot during activation but never a query before the first live layout', async () => {
  const h = harness()
  h.connect()
  await tick()
  expect(h.authority.appAccess).toHaveBeenCalledWith(target, mocks.backend, expect.any(AbortSignal))
  await h.send({ action: 'layout', viewport, controls: null })
  h.notify('displayed')
  await tick()
  await h.act('sources')
  h.activation.resolve()
  await tick()
  expect(h.access.sources).not.toHaveBeenCalled()
  expect(h.port.postMessage).not.toHaveBeenCalledWith({ kind: 'displayed' })
  expect(h.page.close).toHaveBeenCalledOnce()
})

it.each(['allow', 'deny'])('pairs each %s step with the exact source, button and panel', async (action) => {
  const h = harness()
  await h.load()
  expect(h.host.open).toHaveBeenCalledOnce()
  expect(h.access.sources).not.toHaveBeenCalled()
  const source = await h.act('sources')
  h.wc.emit('before-input-event', {}, { type: 'keyDown', key: 'Enter' })
  await h.send({ action: 'input', source, index: 1, proof: { ...proof, via: 'Enter' } })
  expect(h.host.input.mock.calls[0][0]).toBe(h.list)
  expect(h.host.input.mock.calls[0][1]).toBe(h.list.tools[1])
  h.wc.emit('before-input-event', {}, { type: 'keyUp', key: ' ' })
  await h.send({ action: 'prepare', key: 'form', args: { all: true }, proof: { ...proof, via: ' ' } })
  const n = await h.act(action, { key: 'review' })
  expect(h.host.decide).toHaveBeenCalledExactlyOnceWith('review', action, expect.any(Object))
  expect(h.port.postMessage).toHaveBeenLastCalledWith({
    kind: 'done',
    n,
    panel: action === 'deny' ? null : { kind: 'result', output: { count: 2 } },
  })
  expect(h.wc.send).not.toHaveBeenCalled()
  await h.act(action, { key: 'review' })
  expect(h.host.decide).toHaveBeenCalledOnce()
  expect(h.port.close).toHaveBeenCalledOnce()
})

it.each(['missing', 'outside', 'stale', 'blur', 'repeat', 'changed', 'overlap', 'replay', 'extra', 'hidden'])(
  'rejects %s proof or geometry',
  async (reason) => {
    const h = harness()
    await h.load()
    if (reason !== 'missing') h.click(reason === 'outside' ? 301 : 60)
    if (reason === 'stale') await vi.advanceTimersByTimeAsync(1001)
    if (reason === 'blur') h.wc.emit('blur')
    if (reason === 'repeat') h.wc.emit('before-input-event', {}, { type: 'keyDown', key: 'Enter', isAutoRepeat: true })
    if (reason === 'changed') await h.send({ ...layout, controls: [10, 80, 790, 200] })
    if (reason === 'overlap') await h.send({ ...layout, controls: [10, 80, 790, 201] })
    if (reason === 'hidden') h.page.displayed.mockReturnValue(false)
    await h.send({
      action: 'sources',
      proof,
      ...(reason === 'replay' && { n: 1 }),
      ...(reason === 'extra' && { tool: {} }),
    })
    expect(h.access.sources).not.toHaveBeenCalled()
    expect(h.port.close).toHaveBeenCalledOnce()
  },
)

it.each(['index', 'old', 'reused', 'expired', 'panel'])('rejects %s selection or panel', async (reason) => {
  const h = harness()
  await h.load()
  const source = await h.act('sources')
  if (reason === 'expired') h.source.abort()
  if (reason === 'old') await h.send({ action: 'cancel', source })
  if (reason === 'reused') await h.send({ action: 'input', source, index: 0, proof })
  else await h.act('input', { source, index: reason === 'index' ? 2 : 0 })
  if (reason === 'panel') await h.act('prepare', { key: 'other', args: {} })
  expect(h.host.input).toHaveBeenCalledTimes(reason === 'panel' ? 1 : 0)
  expect(h.host.prepare).not.toHaveBeenCalled()
  if (reason === 'expired') {
    expect(h.port.postMessage).toHaveBeenCalledWith({ kind: 'read-ended' })
    expect(h.host.close).toHaveBeenCalledOnce()
    expect(h.page.close).not.toHaveBeenCalled()
    expect(h.port.close).not.toHaveBeenCalled()
  } else expect(h.port.close).toHaveBeenCalledOnce()
})

it.each([
  'authority',
  'host',
  'port',
  'owner',
  'ordinary',
  'return',
  'timeout',
  'close',
  'frame',
  'resize',
  'navigation',
])('cleans up once on %s and drops late sources', async (reason) => {
  const h = harness()
  await h.load()
  const late = deferred<AppSources>()
  h.access.sources.mockReturnValueOnce(late.promise)
  await h.act('sources')
  if (reason === 'authority') h.life.abort()
  if (reason === 'host') h.channel.abort()
  if (reason === 'port') h.port.emit('close')
  if (reason === 'owner') h.owner.emit('blur')
  if (reason === 'ordinary') h.wc.ipc.emit('plugin:open', h.event, crypto.randomUUID())
  if (reason === 'return') h.notify('return')
  if (reason === 'timeout') await vi.advanceTimersByTimeAsync(1501)
  if (reason === 'close') await h.send({ action: 'close' })
  if (reason === 'resize') h.owner.emit('resize')
  if (reason === 'navigation')
    h.wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true, url: 'https://best.invalid/#/other' })
  if (reason === 'frame') {
    h.wc.mainFrame = { ...h.wc.mainFrame }
    await h.send(layout)
  }
  expect(h.access.sources.mock.calls[0][0].aborted).toBe(true)
  late.resolve(h.list)
  h.owner.emit('blur')
  await tick()
  expect(h.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'sources' }))
  expect(h.page.close).toHaveBeenCalledOnce()
  expect(h.port.close).toHaveBeenCalledOnce()
  expect(h.host.close).toHaveBeenCalledOnce()
})

it('never re-shows a lost native surface on a layout heartbeat', async () => {
  const h = harness()
  await h.load()
  h.page.bounds.mockClear()
  h.page.displayed.mockReturnValue(false)
  await h.send(layout)
  expect(h.page.bounds).not.toHaveBeenCalled()
  expect(h.port.close).toHaveBeenCalledOnce()
})

it('rejects an attached port without invoking any source', async () => {
  const h = harness()
  await h.load()
  const extra = { close: vi.fn() }
  await h.send({ action: 'sources', proof }, [extra])
  expect(extra.close).toHaveBeenCalledOnce()
  expect(h.port.close).toHaveBeenCalledOnce()
  expect(h.access.sources).not.toHaveBeenCalled()
})

it('cancels an unconsumed action even when the host fails before consumption', async () => {
  const h = harness()
  await h.load()
  const source = await h.act('sources')
  h.host.input.mockRejectedValueOnce(new Error())
  await h.act('input', { source, index: 0 })
  expect(h.port.close).toHaveBeenCalledOnce()
  expect(h.page.close).toHaveBeenCalledOnce()
  expect(h.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'done' }))
})

it('drops a cancelled read and ignores its late answer after a new query', async () => {
  const h = harness()
  await h.load()
  const late = deferred<AppSources>()
  h.access.sources.mockReturnValueOnce(late.promise)
  const old = await h.act('sources')
  await h.send({ action: 'cancel', source: old })
  const current = await h.act('sources')
  late.resolve(h.list)
  await tick()
  expect(h.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'sources', n: old }))
  expect(h.port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'sources', n: current }))
  expect(h.port.close).not.toHaveBeenCalled()
})

const staticLayout = { action: 'layout', viewport, controls: null }

it.each(['end-read', 'obscure'])('requires completed activation before %s can retain anything', async (action) => {
  const h = harness()
  h.connect()
  await tick()
  h.notify('displayed')
  await tick()
  await h.send({ action })
  h.activation.resolve()
  await tick()
  expect(h.port.close).toHaveBeenCalledOnce()
  expect(h.page.close).toHaveBeenCalledOnce()
  expect(h.port.postMessage).not.toHaveBeenCalledWith({ kind: 'read-ended' })
})

it.each(['form', 'approval', 'result', 'request'])('keeps the original static page after %s expiry', async (state) => {
  const h = harness()
  await h.load()
  const late = deferred<AppSources>()
  if (state === 'request') h.access.sources.mockReturnValueOnce(late.promise)
  const source = await h.act('sources')
  if (state === 'request') {
    for (let i = 0; i < 15; i++) {
      await vi.advanceTimersByTimeAsync(1000)
      await h.send(i === 14 ? staticLayout : layout)
    }
    late.resolve(h.list)
    await tick()
  } else {
    await h.act('input', { source, index: 0 })
    if (state !== 'form') await h.act('prepare', { key: 'form', args: { all: true } })
    if (state === 'result') await h.act('allow', { key: 'review' })
    h.source.abort()
  }
  expect(h.port.postMessage).toHaveBeenCalledWith({ kind: 'read-ended' })
  expect(h.access.sources.mock.calls[0][0].aborted).toBe(true)
  expect(h.host.close).toHaveBeenCalledOnce()
  expect(h.page.close).not.toHaveBeenCalled()
  await h.send(staticLayout)
  await h.act('sources')
  expect(h.access.sources).toHaveBeenCalledOnce()
  expect(h.host.open).toHaveBeenCalledOnce()
  expect(h.page.bounds).toHaveBeenLastCalledWith({ x: 10, y: 70, width: 780, height: 529 })
  expect(h.port.close).not.toHaveBeenCalled()
  h.life.abort()
  expect(h.page.close).toHaveBeenCalledOnce()
})

it('allows only the existing static surface to resume, after a fresh layout', async () => {
  const h = harness()
  await h.load()
  const source = await h.act('sources')
  await h.act('input', { source, index: 0 })
  h.click()
  await h.send({ action: 'end-read' })
  await h.send({ action: 'end-read' })
  const hidden = await h.send({ action: 'obscure' })
  expect(h.page.bounds).toHaveBeenLastCalledWith(null)
  expect(h.port.postMessage).toHaveBeenLastCalledWith({ kind: 'layout', n: hidden })
  await h.send({ action: 'focus' })
  await h.send({ action: 'prepare', key: 'form', args: { all: true }, proof })
  expect(h.host.prepare).not.toHaveBeenCalled()
  expect(h.page.focus).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1000)
  await h.send({ action: 'obscure' })
  await vi.advanceTimersByTimeAsync(1000)
  const resumed = await h.send({ action: 'resume', viewport })
  expect(h.port.postMessage).toHaveBeenLastCalledWith({ kind: 'layout', n: resumed })
  expect(h.page.bounds).toHaveBeenLastCalledWith({ x: 10, y: 70, width: 780, height: 529 })
  expect(h.page.focus).toHaveBeenCalledOnce()
  await h.send(layout)
  await h.act('sources')
  expect(h.access.sources).toHaveBeenCalledOnce()
  expect(h.page.bounds).toHaveBeenLastCalledWith({ x: 10, y: 70, width: 780, height: 529 })
  expect(h.port.postMessage.mock.calls.filter(([m]) => m.kind === 'read-ended')).toHaveLength(1)
  expect(h.authority.appAccess).toHaveBeenCalledOnce()
  expect(h.port.close).not.toHaveBeenCalled()
  await h.send({ action: 'obscure' })
  await h.send({ action: 'close' })
  expect(h.page.close).toHaveBeenCalledOnce()
  expect(h.host.close).toHaveBeenCalledOnce()
})

it.each([
  'authority',
  'hidden surface',
  'old frame',
  'stale pulse',
  'owner',
  'disconnect',
  'layout',
  'extra field',
  'invalid bounds',
  'replay',
])('never resumes after %s invalidates a covered page', async (reason) => {
  const h = harness()
  await h.load()
  await h.send({ action: 'obscure' })
  expect(h.host.close).toHaveBeenCalledOnce()
  if (reason === 'authority') h.life.abort()
  if (reason === 'hidden surface') h.page.obscured.mockReturnValue(false)
  if (reason === 'old frame') h.wc.mainFrame = { ...h.wc.mainFrame }
  if (reason === 'stale pulse') await vi.advanceTimersByTimeAsync(1501)
  if (reason === 'owner') h.owner.emit('blur')
  if (reason === 'disconnect') h.port.emit('close')
  if (reason === 'layout') await h.send(staticLayout)
  await h.send({
    action: 'resume',
    viewport: reason === 'invalid bounds' ? [0, 0, 10, 10] : viewport,
    ...(reason === 'extra field' && { controls: null }),
    ...(reason === 'replay' && { n: 2 }),
  })
  expect(h.page.focus).not.toHaveBeenCalled()
  expect(h.page.close).toHaveBeenCalledOnce()
  expect(h.port.close).toHaveBeenCalledOnce()
})

it.each(['reject', 'resolve'])('discards a late action that will %s after read cancellation', async (result) => {
  const h = harness()
  await h.load()
  const source = await h.act('sources')
  const delayed = deferred<void>()
  const input = h.host.input.getMockImplementation()!
  h.host.input.mockImplementationOnce(async (...args) => {
    await input(...args)
    await delayed.promise
    if (result === 'reject') throw new Error()
  })
  await h.act('input', { source, index: 0 })
  await h.send({ action: 'obscure' })
  delayed.resolve()
  await tick()
  expect(h.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'done' }))
  expect(h.host.close).toHaveBeenCalledOnce()
  expect(h.page.close).not.toHaveBeenCalled()
  await h.send({ action: 'resume', viewport })
  expect(h.page.focus).toHaveBeenCalledOnce()
})

it('treats a proven idle deadline as terminal only for the private read', async () => {
  const h = harness()
  await h.load()
  for (let i = 0; i < 60; i++) {
    await vi.advanceTimersByTimeAsync(1000)
    await h.send(layout)
  }
  h.channel.abort()
  expect(h.port.postMessage).toHaveBeenLastCalledWith({ kind: 'read-ended' })
  expect(h.page.close).not.toHaveBeenCalled()
  await h.send(staticLayout)
  await h.send({ action: 'resume', viewport })
  expect(h.page.close).toHaveBeenCalledOnce()
})

it('does not misclassify a failed input under the preceding idle deadline', async () => {
  const h = harness()
  await h.load()
  for (let i = 0; i < 59; i++) {
    await vi.advanceTimersByTimeAsync(1000)
    await h.send(layout)
  }
  const source = await h.act('sources')
  const delayed = deferred<void>()
  const input = h.host.input.getMockImplementation()!
  h.host.input.mockImplementationOnce(async (...args) => {
    await input(...args)
    await delayed.promise
  })
  await h.act('input', { source, index: 0 })
  await vi.advanceTimersByTimeAsync(1001)
  h.channel.abort()
  delayed.resolve()
  await tick()
  expect(h.page.close).toHaveBeenCalledOnce()
  expect(h.port.postMessage).not.toHaveBeenCalledWith({ kind: 'read-ended' })
})
