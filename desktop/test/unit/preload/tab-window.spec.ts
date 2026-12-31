import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import type { TabWindowBridge } from '../../../src/shared/tab-window'

const ipc = vi.hoisted(() => ({ send: vi.fn(), invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() }))
const expose = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ contextBridge: { exposeInMainWorld: expose }, ipcRenderer: ipc }))
const channel = 'browser:tab-window'
afterEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

async function setup(main = true, url = 'https://best.invalid/tab-window.html') {
  const window = Object.assign(new EventEmitter(), { addEventListener: EventEmitter.prototype.on })
  const userActivation = { isActive: true }
  const hasFocus = vi.fn(() => true)
  const target = { closest: () => ({ dataset: { browserTabId: 'page' } }) }
  vi.stubGlobal('Element', Object)
  vi.stubGlobal('process', Object.create(process, { isMainFrame: { value: main } }))
  vi.stubGlobal('window', window)
  vi.stubGlobal('location', new URL(url))
  vi.stubGlobal('document', { hasFocus })
  vi.stubGlobal('navigator', { userActivation })
  await import('../../../src/preload/tab-window')
  return { window, target, hasFocus, userActivation, bridge: expose.mock.calls[0]?.[1] as TabWindowBridge }
}

it.each([
  [false, 'https://best.invalid/tab-window.html'],
  [true, 'https://best.invalid/'],
  [true, 'https://best.invalid/tab-window.html?extra'],
  [true, 'https://evil.test/tab-window.html'],
  [true, 'about:blank'],
] as const)('never gives the bridge to guests, menus or app frames (%s, %s)', async (main, url) => {
  await setup(main, url)
  expect(expose).not.toHaveBeenCalled()
})

it('exposes just the tab bridge on Vite, protects event objects and binds listeners to their requested tab', async () => {
  const { bridge, userActivation, hasFocus } = await setup(true, 'http://127.0.0.1:5173/tab-window.html')
  expect(expose).toHaveBeenCalledExactlyOnceWith('everonTab', bridge)
  expect(Object.keys(bridge).sort()).toEqual(['action', 'browser', 'onBrowser', 'onTabs', 'ready', 'start'])
  ipc.invoke.mockResolvedValueOnce({ result: { activeId: 'page' } })
  expect(await bridge.start()).toEqual({ activeId: 'page' })
  expect(ipc.invoke).toHaveBeenCalledWith(channel, 'start')
  bridge.ready()
  expect(ipc.send).toHaveBeenCalledExactlyOnceWith(channel, 'ready')
  const receive = vi.fn()
  const stop = bridge.onBrowser(receive, 'page')
  const [, emit] = ipc.on.mock.calls[0]
  emit({ private: true }, { pageId: 'other' })
  emit({ private: true }, { pageId: 'page' })
  expect(receive).toHaveBeenCalledExactlyOnceWith({ pageId: 'page' })
  stop()
  expect(ipc.removeListener).toHaveBeenCalledWith(channel + ':browser', emit)
  ipc.invoke.mockResolvedValueOnce({ error: '已失效' })
  await expect(bridge.browser({ op: 'reload', pageId: 'page' })).rejects.toThrow('已失效')
  expect(ipc.invoke).toHaveBeenLastCalledWith(channel, { op: 'reload', pageId: 'page' }, true)
  hasFocus.mockReturnValue(false)
  bridge.action('close', 'page')
  expect(ipc.send).toHaveBeenLastCalledWith(channel, 'close', 'page', false)
  hasFocus.mockReturnValue(true)
  userActivation.isActive = false
  bridge.action('settings', 'page')
  expect(ipc.send).toHaveBeenLastCalledWith(channel, 'settings', 'page', false)
})

it('captures only deliberate trusted drags and cancels Escape, blur or capture loss without forwarding coordinates', async () => {
  const { window, target, bridge } = await setup()
  const pointer = { isTrusted: true, target, isPrimary: true, pointerId: 7, button: 0, clientX: 18, clientY: 24 }
  const begin = () => {
    window.emit('pointerdown', pointer)
    window.emit('pointermove', { ...pointer, clientX: 40 })
    bridge.action('drag', 'page')
  }
  window.emit('pointerdown', { ...pointer, isTrusted: false })
  window.emit('pointermove', { ...pointer, clientX: 40 })
  bridge.action('drag', 'page')
  window.emit('pointerdown', pointer)
  window.emit('pointermove', { ...pointer, clientX: 19 })
  bridge.action('drag', 'page')
  bridge.action('drop', 'page')
  expect(ipc.send).not.toHaveBeenCalled()
  begin()
  window.emit('keydown', { isTrusted: true, key: 'Escape' })
  window.emit('pointerup', pointer)
  bridge.action('drop', 'page')
  begin()
  window.emit('blur')
  begin()
  window.emit('lostpointercapture', pointer)
  begin()
  window.emit('pointerup', { ...pointer, pointerId: 8 })
  bridge.action('drop', 'page')
  window.emit('pointerup', pointer)
  bridge.action('drop', 'other')
  bridge.action('drop', 'page')
  bridge.action('drop', 'page')
  expect(ipc.send.mock.calls).toEqual(['drag', 'cancel', 'drag', 'cancel', 'drag', 'cancel', 'drag', 'drop']
    .map(op => [channel, op, 'page', op !== 'cancel']))
})
