import { EventEmitter } from 'node:events'
import { setImmediate as turn } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { desktopConfig, localOrigin } from '../../../../src/main/config'
import { createLocalDesktop } from '../../../../src/main/local-plugins'
import { parseCommand } from '../../../../src/main/local-plugins/channel'
import type { LocalBinding, LocalProvider, NativeWorkspace } from '../../../../src/main/local-plugins/native'
import { createDesktopTasks } from '../../../../src/main/plugin-tasks'
import { PluginAuthority } from '../../../../src/main/plugins/authority'
import { deferred } from '../../../../src/main/reader/transport'
import { fixture } from '../local-host/host.fixture'

class Port extends EventEmitter {
  postMessage = vi.fn()
  close = vi.fn()
  start = vi.fn()
  request(data: unknown) {
    this.emit('message', { data, ports: [] })
  }
}
const electron = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  return {
    powerMonitor: new EventEmitter(),
    app: { hasSingleInstanceLock: vi.fn(() => true), requestSingleInstanceLock: vi.fn(() => false) },
    safeStorage: {},
  }
})
vi.mock('electron', () => ({
  ...electron,
  MessageChannelMain: class {
    port1 = new Port()
    port2 = { peer: this.port1, close: vi.fn() }
  },
}))

function setup(provider: LocalProvider | null = null) {
  const frame = {
    url: localOrigin + '/',
    origin: localOrigin,
    parent: null,
    detached: false,
    isDestroyed: () => false,
    postMessage: vi.fn((_topic: string, _data: unknown, _ports: { peer: Port }[]) => {}),
  }
  const wc = Object.assign(new EventEmitter(), {
    ipc: new EventEmitter(),
    mainFrame: frame,
    isLoadingMainFrame: () => false,
    isDestroyed: () => false,
  })
  const owner = Object.assign(new EventEmitter(), { webContents: wc, isDestroyed: () => false })
  const { api, auth } = fixture()
  const config = desktopConfig(true, { BEST_DESKTOP_API_ORIGIN: api })
  const network = vi.fn(async () => Response.error())
  const cloud = createDesktopTasks(config, network)!
  const local = createLocalDesktop(config, provider)
  const binding = local.attach(owner as unknown as Electron.BrowserWindow, cloud)
  const authority = new PluginAuthority(
    api,
    () => {},
    () => {},
    binding.bridge,
  )
  const send = binding.observe((url, init) => authority.forward(async () => Response.json(auth), url, init))
  function connect(senderFrame: object = frame) {
    wc.ipc.emit('best:local-connect', { sender: wc, senderFrame, ports: [] })
    return frame.postMessage.mock.calls.at(-1)?.[2][0].peer
  }
  async function stop() {
    authority.reset()
    await cloud.stop()
    await local.stop()
  }
  return {
    frame,
    connect,
    stop,
    network,
    binding,
    auth,
    login: () => send(api + '/api/auth/refresh', { method: 'POST', redirect: 'error' }),
  }
}

it('rejects approval, identity, path, duplicate pins and reordered commands', () => {
  const command = { n: 1, action: 'compare', row: 1 }
  expect(parseCommand(command, 1)).toEqual(command)
  expect(parseCommand(command, 2)).toBeUndefined()
  for (const extra of [
    { approved: true },
    { account: 1 },
    { path: 'x' },
    { taskId: 'fake' },
    { row: '1' },
    { row: -1 },
  ]) {
    expect(parseCommand({ ...command, ...extra }, 1)).toBeUndefined()
  }
  for (const rows of [[1, 1], [0], ['1'], new Array(2)])
    expect(parseCommand({ action: 'pins', rows, n: 1 }, 1)).toBeUndefined()
})

it('denies untrusted frames and refuses all local effects without the native provider', async () => {
  const f = setup()
  try {
    await f.login()
    expect(f.connect({ ...f.frame })).toBeUndefined()
    f.frame.url = localOrigin + '/#/login'
    expect(f.connect()).toBeUndefined()
    f.frame.url = localOrigin + '/'
    const port = f.connect()!
    port.request({ n: 1, action: 'install' })
    port.request({ n: 2, action: 'compare', row: 1 })
    await turn()
    expect(port.postMessage.mock.calls).toEqual([[{ n: 1, issue: 'native' }], [{ n: 2, issue: 'native' }]])
    port.request({ n: 2, action: 'compare', row: 1 })
    expect(port.close).toHaveBeenCalledOnce()
    expect(electron.app.requestSingleInstanceLock).not.toHaveBeenCalled()
    expect(f.network).not.toHaveBeenCalled()
  } finally {
    await f.stop()
  }
})

it('shares one login across rotations and invalidates the port synchronously on lock', async () => {
  const open = vi.fn<LocalProvider['open']>(async () => null)
  const f = setup({ open })
  try {
    await f.login()
    const port = f.connect()!
    await f.login()
    expect(open).toHaveBeenCalledOnce()
    const identity = open.mock.calls[0][0]
    expect(Object.keys(identity).sort()).toEqual(['loginScope', 'realm', 'signal', 'userId'])
    expect(port.close).not.toHaveBeenCalled()
    electron.powerMonitor.emit('lock-screen')
    expect(identity.signal.aborted).toBe(true)
    expect(port.close).toHaveBeenCalledOnce()
    expect(f.network).not.toHaveBeenCalled()
  } finally {
    await f.stop()
  }
})

it('rejects a refresh begun before suspend even if it arrives after resume', async () => {
  const open = vi.fn<LocalProvider['open']>(async () => null)
  const f = setup({ open })
  try {
    const pending = f.login()
    electron.powerMonitor.emit('suspend')
    electron.powerMonitor.emit('resume')
    await pending
    expect(open).not.toHaveBeenCalled()
    await f.login()
    expect(open).toHaveBeenCalledOnce()
  } finally {
    await f.stop()
  }
})

it('denies an unavailable app writer without opening storage or starting a cloud lease', async () => {
  electron.app.hasSingleInstanceLock.mockReturnValueOnce(false)
  const open = vi.fn<LocalProvider['open']>(async () => null)
  const f = setup({ open })
  try {
    await f.login()
    const port = f.connect()!
    port.request({ n: 1, action: 'install' })
    await turn()
    expect(port.postMessage).toHaveBeenCalledWith({ n: 1, issue: 'storage' })
    expect(open).not.toHaveBeenCalled()
    expect(f.network).not.toHaveBeenCalled()
  } finally {
    await f.stop()
  }
})

it('does not leave a stale local session live on inconclusive refresh', async () => {
  let binding: LocalBinding | undefined
  const f = setup({
    open: async (value) => {
      binding = value
      return null
    },
  })
  try {
    await f.login()
    const port = f.connect()!
    await f.binding.observe(async () => Response.error())('https://api.invalid/api/auth/refresh', {})
    expect(binding?.signal.aborted).toBe(true)
    expect(port.close).toHaveBeenCalledOnce()
  } finally {
    await f.stop()
  }
})

it('fences a replacement login until late native open closes, blocking on missing proof', async () => {
  const first = deferred<NativeWorkspace>()
  const open = vi.fn<LocalProvider['open']>(() => first.promise)
  const f = setup({ open })
  await f.login()
  f.binding.bridge!.login(fixture().login)
  await turn()
  expect(open).toHaveBeenCalledOnce()
  expect(open.mock.calls[0][0].signal.aborted).toBe(true)
  const close = vi.fn(async () => ({ state: 'blocked' }))
  first.resolve({ close } as unknown as NativeWorkspace)
  await turn()
  expect(close).toHaveBeenCalledOnce()
  expect(open).toHaveBeenCalledOnce()
  await expect(f.stop()).rejects.toThrow()
})
