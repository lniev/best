import { EventEmitter } from 'node:events'
import type { Link } from '@best/workspace/plugin-runtime'
import type { PluginTaskPlatform, PluginTaskView } from '@best/workspace/plugin-task-host'
import { expect, it, vi } from 'vitest'
import { createSdkPage } from '../../../../src/main/plugins/view'

const electron = vi.hoisted(() => ({
  session: { fromPartition: vi.fn() },
  WebContentsView: vi.fn(),
  MessageChannelMain: vi.fn(),
}))
vi.mock('electron', () => electron)

function setup() {
  const runtime = Object.freeze({
    instanceId: 'a'.repeat(32),
    sdk: true,
    html: '<p>isolated</p>',
    desktopPolicy: 'sandbox allow-scripts',
  } as const)
  const partition = Object.assign(new EventEmitter(), {
    protocol: { handle: vi.fn(), unhandle: vi.fn() },
    webRequest: { onBeforeRequest: vi.fn() },
    setPermissionCheckHandler: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(),
    setDisplayMediaRequestHandler: vi.fn(),
    isPersistent: vi.fn(() => false),
    closeAllConnections: vi.fn(),
    clearData: vi.fn(),
  })
  const port = () =>
    Object.assign(new EventEmitter(), {
      postMessage: vi.fn(),
      start: vi.fn(),
      close: vi.fn(),
    })
  const port1 = port()
  const port2 = port()
  electron.MessageChannelMain.mockClear().mockImplementation(function () {
    return { port1, port2 }
  })
  electron.session.fromPartition.mockReturnValue(partition)
  const frame = { url: '', detached: false, postMessage: vi.fn() }
  let loaded!: () => void
  const wc = Object.assign(new EventEmitter(), {
    session: partition,
    id: 1,
    mainFrame: frame,
    getURL: () => frame.url,
    setWindowOpenHandler: vi.fn(),
    setWebRTCIPHandlingPolicy: vi.fn(),
    isDestroyed: () => false,
    close: vi.fn(),
    focus: vi.fn(),
    loadURL: (url: string) =>
      new Promise<void>((resolve) => {
        frame.url = url
        loaded = resolve
      }),
  })
  const view = { webContents: wc, setVisible: vi.fn(), setBounds: vi.fn() }
  electron.WebContentsView.mockImplementation(function () {
    return view
  })
  const owner = {
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    isDestroyed: () => false,
  } as unknown as Electron.BrowserWindow
  const life = new AbortController()
  const receive = vi.fn()
  const attach = vi.fn<PluginTaskView['attach']>((_, link, source) => {
    link.listen(receive, () => source.onStatus('blocked'))
  })
  const binding = {
    target: { userId: 7, installationId: 'i', revisionId: 'r', version: 1, packageDigest: 'd', viewId: 'main' },
    signal: life.signal,
    close: vi.fn(() => life.abort()),
    attach,
  }
  const platform = {
    current: vi.fn(() => true),
    context: () => ({ locale: 'zh-CN', platform: 'desktop', theme: 'light' }) as const,
    openView: vi.fn<PluginTaskPlatform['openView']>(async () => true),
  }
  const notify = vi.fn()
  const open = () => createSdkPage(owner, runtime, binding, platform, notify)
  const commit = () => {
    wc.emit('did-start-navigation', { url: frame.url, isMainFrame: true, isSameDocument: false })
    const serve = partition.protocol.handle.mock.lastCall![1]
    const response = serve(new Request(frame.url))
    expect(response.headers.get('content-security-policy')).toBe(runtime.desktopPolicy)
    wc.emit('did-navigate', {}, frame.url)
  }
  async function load() {
    loaded()
    await Promise.resolve()
    await Promise.resolve()
  }
  return {
    runtime,
    view,
    wc,
    frame,
    partition,
    binding,
    life,
    notify,
    platform,
    open,
    commit,
    load,
    port1,
    port2,
    receive,
    source: () => attach.mock.calls[0][2],
    link: (): Link => attach.mock.calls[0][1],
  }
}

const rect = { x: 0, y: 90, width: 300, height: 270 }

it('transfers only after first load and waits for private ready before exposing a native view', async () => {
  const h = setup()
  const page = h.open()
  page.bounds(rect)
  h.commit()
  h.wc.emit('page-title-updated', {}, 'best-package:' + h.runtime.instanceId + ':ready')
  expect(electron.MessageChannelMain).not.toHaveBeenCalled()
  await h.load()
  expect(h.binding.attach).toHaveBeenCalledOnce()
  expect(h.binding.attach.mock.calls[0][0]).toBe(h.runtime)
  expect(h.frame.postMessage).toHaveBeenCalledExactlyOnceWith(
    'best:static-sdk-v1',
    'best-package:' + h.runtime.instanceId + ':offer',
    [h.port2],
  )
  expect(h.port1.start).toHaveBeenCalledOnce()
  expect(() => h.link().listen(vi.fn(), vi.fn())).toThrow()
  h.port1.emit('message', { data: 'private', ports: [] })
  expect(h.receive).toHaveBeenCalledExactlyOnceWith('private')
  expect(h.notify).not.toHaveBeenCalled()
  expect(h.view.setVisible).not.toHaveBeenCalledWith(true)
  h.source().onStatus('ready')
  expect(h.notify).toHaveBeenCalledExactlyOnceWith('displayed')
  expect(h.view.setVisible).toHaveBeenLastCalledWith(true)
  const next = vi.fn(async () => h.binding)
  await h.source().openView(h.binding.target, h.life.signal, next)
  expect(h.platform.openView).toHaveBeenCalledExactlyOnceWith(h.binding.target, h.life.signal, next)
  expect(next).not.toHaveBeenCalled()
  page.close()
  page.close()
  expect(h.port1.close).toHaveBeenCalledOnce()
  expect(h.port2.close).not.toHaveBeenCalled()
  expect(h.binding.close).toHaveBeenCalledOnce()
  expect(h.port1.eventNames()).toEqual([])
})

it.each(['frame', 'detached', 'partition', 'persistent', 'lease', 'abort', 'repeat', 'preload'])(
  'fails closed before handoff on %s',
  async (reason) => {
    const h = setup()
    h.open().bounds(rect)
    h.commit()
    if (reason === 'frame') h.wc.mainFrame = { ...h.frame }
    if (reason === 'detached') h.frame.detached = true
    if (reason === 'partition') h.wc.session = Object.assign(new EventEmitter(), h.partition)
    if (reason === 'persistent') h.partition.isPersistent.mockReturnValue(true)
    if (reason === 'lease') h.platform.current.mockReturnValue(false)
    if (reason === 'abort') h.life.abort()
    if (reason === 'repeat') h.wc.emit('did-start-navigation', { isMainFrame: true, url: h.frame.url })
    if (reason === 'preload') h.wc.emit('preload-error')
    await h.load()
    expect(h.wc.close).toHaveBeenCalledOnce()
    expect(h.binding.attach).not.toHaveBeenCalled()
    expect(h.view.setVisible).not.toHaveBeenCalledWith(true)
    expect(h.notify).toHaveBeenCalledExactlyOnceWith(reason === 'preload' ? 'failed' : 'blocked')
  },
)

it.each(['messageerror', 'close', 'ports', 'expired', 'navigation', 'failed', 'acknowledgment'])(
  'tears down the channel without exposing the document on %s',
  async (reason) => {
    const h = setup()
    h.open().bounds(rect)
    h.commit()
    await h.load()
    if (reason === 'ports') {
      const extra = { close: vi.fn() }
      h.port1.emit('message', { data: {}, ports: [extra] })
      expect(extra.close).toHaveBeenCalledOnce()
    } else if (reason === 'expired') {
      h.platform.current.mockReturnValue(false)
      h.port1.emit('message', { data: {}, ports: [] })
    } else if (reason === 'navigation') h.wc.emit('did-navigate-in-page', {}, h.frame.url, true)
    else if (reason === 'failed') h.source().onStatus('failed')
    else if (reason === 'acknowledgment') {
      h.notify.mockImplementationOnce(() => h.platform.current.mockReturnValue(false))
      h.source().onStatus('ready')
    } else h.port1.emit(reason)
    h.source().onStatus('ready')
    expect(h.receive).not.toHaveBeenCalled()
    expect(h.view.setVisible).not.toHaveBeenCalledWith(true)
    expect(h.wc.close).toHaveBeenCalledOnce()
    expect(h.port1.close).toHaveBeenCalledOnce()
    expect(h.port1.eventNames()).toEqual([])
    expect(h.life.signal.aborted).toBe(true)
  },
)

it.each(['attach', 'post', 'no listener', 'revoked'])(
  'closes both ends on unsuccessful transfer (%s)',
  async (reason) => {
    const h = setup()
    const fail = () => {
      throw new Error('failed')
    }
    if (reason === 'attach') h.binding.attach.mockImplementationOnce(fail)
    if (reason === 'post') h.frame.postMessage.mockImplementationOnce(fail)
    if (reason === 'no listener') h.binding.attach.mockImplementationOnce(() => {})
    if (reason === 'revoked') h.binding.attach.mockImplementationOnce((_, link) => link.close())
    h.open().bounds(rect)
    h.commit()
    await h.load()
    expect(h.port1.close).toHaveBeenCalledOnce()
    expect(h.port2.close).toHaveBeenCalledOnce()
    expect(h.notify).toHaveBeenCalledExactlyOnceWith(reason === 'attach' || reason === 'post' ? 'failed' : 'blocked')
    expect(h.wc.close).toHaveBeenCalledOnce()
    expect(h.view.setVisible).not.toHaveBeenCalledWith(true)
  },
)

it('rejects an expired binding before allocating an isolated view', () => {
  const h = setup()
  h.life.abort()
  electron.WebContentsView.mockClear()
  expect(h.open).toThrow()
  expect(electron.WebContentsView).not.toHaveBeenCalled()
})

it('stops outbound delivery when the lease changes after a successful handshake', async () => {
  const h = setup()
  h.open().bounds(rect)
  h.commit()
  await h.load()
  h.source().onStatus('ready')
  h.platform.current.mockReturnValue(false)
  h.link().send({ challenge: 'a'.repeat(32) })
  await Promise.resolve()
  expect(h.port1.postMessage).not.toHaveBeenCalled()
  expect(h.wc.close).toHaveBeenCalledOnce()
  expect(h.notify).toHaveBeenLastCalledWith('blocked')
})
