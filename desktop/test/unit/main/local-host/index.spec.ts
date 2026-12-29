import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { serveApi } from '../../../../src/main/api'
import { desktopConfig, localOrigin } from '../../../../src/main/config'
import { bindDesktop, createDesktopHost } from '../../../../src/main/local-host'
import { Manager } from '../../../../src/main/local-host/manager'
import * as messages from '../../../../src/main/local-host/messages'
import { RendererRequests } from '../../../../src/main/requests'
import { fixture } from './host.fixture'

vi.mock('electron', () => ({ app: { isPackaged: false } }))
afterEach(() => vi.restoreAllMocks())

function harness() {
  const { auth, config, directory } = fixture()
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
  const frame = { url: localOrigin + '/#/chat', detached: false, frameTreeNodeId: 4 }
  const wc = Object.assign(new EventEmitter(), {
    mainFrame: frame, isDestroyed: () => false,
    ipc: { handle: (name: string, fn: (...args: unknown[]) => Promise<unknown>) => handlers.set(name, fn) },
  })
  let focused = true
  const window = Object.assign(new EventEmitter(), {
    webContents: wc, id: 2, isDestroyed: () => false, isVisible: () => true,
    isMinimized: () => false, isFocused: () => focused,
  })
  const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json(auth))
  const host = bindDesktop(config, send, '/unused', '/unused', {
    isEncryptionAvailable: () => false, encryptStringAsync: vi.fn(), decryptStringAsync: vi.fn(),
  })
  host.attach(window as unknown as Electron.BrowserWindow)
  const open = vi.spyOn(Manager.prototype, 'open').mockResolvedValue()
  const close = vi.spyOn(Manager.prototype, 'close').mockResolvedValue()
  vi.spyOn(Manager.prototype, 'running', 'get').mockReturnValue({ directory, service: config.services[0], device: {} as never })
  const event = { sender: wc, senderFrame: frame }
  const manage = handlers.get('local:manage')!
  const list = handlers.get('local:directory')!
  const click = () => wc.emit('before-mouse-event', {}, { type: 'mouseUp', button: 'left' })
  const request = (path: string) => serveApi(Object.assign(new Request(localOrigin + path, {
    method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', 'X-Best-Device-Proof': 'fake' },
  }), { initiatorOrigin: localOrigin }), desktopConfig(true, { BEST_DESKTOP_API_ORIGIN: config.api }), host.send)
  return { host, event, open, close, manage, list, click, request, wc, window, send, directory, blur: () => { focused = false } }
}

it('exposes no native entry point for empty or development configurations', () => {
  expect(createDesktopHost(desktopConfig(true, {}), vi.fn())).toBeUndefined()
  expect(createDesktopHost(desktopConfig(false, {
    NODE_ENV_ELECTRON_VITE: 'development', ELECTRON_RENDERER_URL: 'http://127.0.0.1:4300',
  }), vi.fn())).toBeUndefined()
})

it('requires a top frame, trusted login and one native gesture, accepts no IPC arguments', async () => {
  const h = harness()
  try {
    h.click()
    expect(await h.manage(h.event)).toBe(false)
    expect((await h.request('/api/agent/mcp/device-session')).status).toBe(403)
    expect(h.send).not.toHaveBeenCalled()
    await h.request('/api/auth/login')
    expect(new Headers(h.send.mock.calls[0][1].headers).has('x-best-device-proof')).toBe(false)
    expect(await h.manage(h.event)).toBe(false)
    h.click()
    expect(await h.manage({ ...h.event, senderFrame: {} })).toBe(false)
    expect(await h.manage(h.event, 'program')).toBe(false)
    expect(await h.manage(h.event)).toBe(true)
    expect(await h.manage(h.event)).toBe(false)
    expect(h.open).toHaveBeenCalledOnce()
    expect(await h.list(h.event)).toEqual([h.directory])
    expect(await h.list(h.event, {})).toEqual([])
    expect(await h.list({ ...h.event, sender: {} })).toEqual([])
    await h.request('/api/auth/refresh')
    expect(h.close).not.toHaveBeenCalled()
    h.blur()
    expect(await h.list(h.event)).toEqual([])
  } finally { await h.host.stop() }
})

it.each(['logout', 'same user login', 'closed', 'navigation', 'crash', 'hidden', 'blur'])('revokes on %s', async action => {
  const h = harness()
  try {
    await h.request('/api/auth/login')
    h.click()
    expect(await h.manage(h.event)).toBe(true)
    if (action === 'logout') await h.request('/api/auth/logout')
    if (action === 'same user login') await h.request('/api/auth/login')
    if (action === 'closed') h.window.emit('closed')
    if (action === 'navigation') h.wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    if (action === 'crash') h.wc.emit('render-process-gone')
    if (action === 'hidden') h.window.emit('hide')
    if (action === 'blur') {
      h.blur()
      h.window.emit('blur')
      await new Promise(resolve => setImmediate(resolve))
    }
    expect(h.close).toHaveBeenCalledOnce()
    expect(await h.list(h.event)).toEqual([])
  } finally { await h.host.stop() }
})

it('rejects ambiguous POST ownership while preserving unrelated requests', () => {
  const pending = new RendererRequests()
  const data = { method: 'POST', url: localOrigin + '/api/agent/conversations/a/messages' }
  expect(pending.begin({ ...data, id: 1 }, true)).toBe(true)
  const signal = pending.claim(new Request(data.url, { method: data.method }))
  expect(pending.begin({ ...data, id: 2 }, true)).toBe(false)
  expect(pending.begin({ ...data, id: 3, method: 'GET' })).toBe(true)
  pending.finish(1, true)
  expect(signal.aborted).toBe(true)
  expect(pending.begin({ ...data, id: 4 }, true)).toBe(true)
})

it('allows only the active conversation to request native proof and invalidates on route change', async () => {
  const h = harness()
  const id = '0a3ab036-877c-4240-b55e-80b22b75aab8'
  const proof = vi.spyOn(messages, 'forward').mockResolvedValue(Response.json({}))
  try {
    await h.request('/api/auth/login')
    h.click()
    await h.manage(h.event)
    const request = () => h.request('/api/agent/conversations/' + id + '/messages')
    await request()
    expect(proof).not.toHaveBeenCalled()
    h.event.senderFrame.url = localOrigin + '/#/chat/' + id
    await request()
    expect(proof).toHaveBeenCalledOnce()
    const valid = proof.mock.calls[0][7]
    expect(valid()).toBe(true)
    h.event.senderFrame.url = localOrigin + '/#/chat'
    expect(valid()).toBe(false)
  } finally { await h.host.stop() }
})
