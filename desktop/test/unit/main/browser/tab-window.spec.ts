import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { SidebarBrowserState } from '@best/contracts'
import { afterEach, expect, it, vi } from 'vitest'
import { createTabWindow } from '../../../../src/main/browser/tab-window'
import { syncCaptionTheme } from '../../../../src/main/caption'

const electron = vi.hoisted(() => ({
  app: { isPackaged: false },
  BrowserWindow: Object.assign(vi.fn(), { fromWebContents: vi.fn() }),
  session: { fromPartition: vi.fn() },
  screen: { getCursorScreenPoint: vi.fn(), getDisplayMatching: vi.fn(), getDisplayNearestPoint: vi.fn() },
}))
vi.mock('electron', () => electron)
const channel = 'browser:tab-window'
const pageId = randomUUID()
const otherId = randomUUID()
const initial: SidebarBrowserState = {
  pageId, title: 'Example', url: 'https://example.test/', loading: true,
  canGoBack: true, canGoForward: false,
}
const shells = new Set<ReturnType<typeof createTabWindow>>()
afterEach(() => {
  for (const shell of shells) shell.destroy()
  shells.clear()
  vi.useRealTimers()
})

function fixture(fromDrag = false) {
  const partition = Object.assign(new EventEmitter(), {
    setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(),
    setDisplayMediaRequestHandler: vi.fn(), setDevicePermissionHandler: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn() }, protocol: { handle: vi.fn(), unhandle: vi.fn() },
  })
  electron.session.fromPartition.mockReturnValue(partition)
  const host = { x: 20, y: 30, width: 1280, height: 900 }
  electron.screen.getDisplayMatching.mockReturnValue({ workArea: { x: 0, y: 24, width: 1500, height: 1000 } })
  electron.screen.getDisplayNearestPoint.mockReturnValue({ workArea: { x: -780, y: -530, width: 780, height: 510 } })
  electron.screen.getCursorScreenPoint.mockReturnValue({ x: -5, y: -21 })
  const owner = Object.assign(new EventEmitter(), {
    getBounds: () => host, getContentBounds: () => host,
    isDestroyed: () => false, isVisible: () => true, isMinimized: vi.fn(() => false),
    webContents: { ipc: new EventEmitter(), isDestroyed: () => false, mainFrame: { url: 'https://best.invalid/#/chat' } },
  })
  const frame = { url: '', detached: false }
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() })
  const wc = Object.assign(new EventEmitter(), {
    id: 1, mainFrame: frame, ipc, setWindowOpenHandler: vi.fn(), send: vi.fn(),
    isDestroyed: () => false,
  })
  const window = Object.assign(new EventEmitter(), {
    webContents: wc, loadURL: vi.fn(async (url: string) => { frame.url = url }),
    show: vi.fn(), setTitle: vi.fn(), isDestroyed: () => false,
    isVisible: () => true, isMinimized: () => false, isFocused: vi.fn(() => true),
    getBounds: () => ({ x: 150, y: 130, width: 810, height: 660 }),
    destroy: vi.fn(() => { window.emit('closed') }),
  })
  electron.BrowserWindow.mockImplementation(function () { return window })
  const state = {
    activeId: pageId, tabs: [{ id: pageId, title: 'Example' }, { id: otherId, title: 'Other' }],
    platform: 'darwin', canReopen: false,
  }
  const callbacks = {
    state: () => state, action: vi.fn(), command: vi.fn(async () => initial),
    closeAll: vi.fn(), dockAll: vi.fn(), dragging: vi.fn(), resize: vi.fn(),
  }
  const shell = createTabWindow(owner as unknown as Electron.BrowserWindow, callbacks, fromDrag)
  shells.add(shell)
  const event = { sender: wc, senderFrame: frame }
  const invoke = (...args: unknown[]) => ipc.handle.mock.calls[0][1](event, ...args)
  const send = (...args: unknown[]) => ipc.emit(channel, event, ...args)
  const ready = () => { shell.show(); void invoke('start'); send('ready') }
  const options = electron.BrowserWindow.mock.calls.at(-1)![0]
  return { owner, shell, window, wc, frame, callbacks, options, send, ready, invoke, partition, state }
}

it('projects only the trusted owner theme at startup and on changes, without guest control', async () => {
  const first = fixture()
  const second = fixture()
  for (const { owner } of [first, second]) {
    syncCaptionTheme(owner as unknown as Electron.BrowserWindow, 'https://best.invalid', 'darwin')
  }
  const sender = first.owner.webContents
  const event = { sender, senderFrame: sender.mainFrame }
  sender.ipc.emit('caption:light', event, false)
  first.shell.show()
  expect(await first.invoke('start')).toEqual({ result: { ...first.state, light: false } })
  first.send('ready')
  second.ready()
  expect(second.wc.send).toHaveBeenCalledWith(channel + ':tabs', second.state)
  first.wc.send.mockClear()
  second.wc.send.mockClear()
  sender.ipc.emit('caption:light', { ...event, sender: first.wc }, true)
  sender.ipc.emit('caption:light', { ...event, senderFrame: first.frame }, true)
  first.wc.ipc.emit('caption:light', event, true)
  sender.ipc.emit('caption:light', event, false)
  expect(first.wc.send).not.toHaveBeenCalled()
  sender.ipc.emit('caption:light', event, true)
  expect(first.wc.send).toHaveBeenCalledExactlyOnceWith(channel + ':tabs', { ...first.state, light: true })
  expect(second.wc.send).not.toHaveBeenCalled()
  first.shell.destroy()
  sender.ipc.emit('caption:light', event, false)
  expect(first.wc.send).toHaveBeenCalledOnce()
})

it('waits for the isolated main document to render and limits the bridge to tabs in this window', async () => {
  const { shell, window, wc, options, partition, frame, callbacks, send, invoke, state } = fixture()
  expect(options).not.toHaveProperty('parent')
  expect(options.webPreferences).toMatchObject({
    sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
    devTools: false, webviewTag: false, preload: expect.stringMatching(/tab-window\.js$/),
  })
  const block = vi.fn()
  for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview'])
    wc.emit(event, { preventDefault: block })
  expect(block).toHaveBeenCalledTimes(4)
  shell.show()
  expect(frame.url).toBe('https://best.invalid/tab-window.html')
  const guard = partition.webRequest.onBeforeRequest.mock.calls[0][0]
  const reply = vi.fn()
  for (const webContentsId of [2, 1]) guard({ resourceType: 'mainFrame', webContentsId, method: 'GET', url: frame.url }, reply)
  expect(reply.mock.calls).toEqual([[{ cancel: true }], [{ cancel: false }]])
  send('ready')
  expect(await invoke('start')).toEqual({ result: state })
  wc.ipc.emit(channel, { sender: wc, senderFrame: { ...frame } }, 'ready')
  expect(window.show).not.toHaveBeenCalled()
  send('ready')
  expect(window.show).toHaveBeenCalledOnce()
  expect(wc.send).toHaveBeenCalledWith(channel + ':tabs', state)
  shell.update(initial)
  expect(wc.send).toHaveBeenLastCalledWith(channel + ':browser', initial)
  shell.update({ ...initial, pageId: randomUUID() })
  expect(wc.send).toHaveBeenCalledTimes(2)
  shell.tabsChanged()
  expect(wc.send).toHaveBeenCalledTimes(2)
  state.tabs[1].title = 'Renamed'
  shell.tabsChanged()
  expect(wc.send).toHaveBeenCalledTimes(3)
  expect(window.setTitle).toHaveBeenCalledOnce()
  state.activeId = otherId
  shell.tabsChanged()
  expect(window.setTitle).toHaveBeenLastCalledWith('Renamed · Everon')
  state.tabs.shift()
  shell.tabsChanged()
  expect(wc.send).toHaveBeenCalledTimes(5)
  expect(window.setTitle).toHaveBeenCalledTimes(2)
  window.emit('resize')
  expect(callbacks.resize).toHaveBeenCalledOnce()
})

it('requires a foreground gesture, a valid browser command, and a trusted active tab for user operations', async () => {
  const { window, wc, frame, callbacks, send, ready, invoke } = fixture()
  ready()
  wc.ipc.emit(channel, { sender: {}, senderFrame: frame }, 'dock', pageId, true)
  wc.ipc.emit(channel, { sender: wc, senderFrame: { ...frame } }, 'close', pageId, true)
  frame.detached = true
  await invoke({ op: 'back', pageId }, true)
  frame.detached = false
  window.isFocused.mockReturnValueOnce(false)
  await invoke({ op: 'reload', pageId }, true)
  await invoke({ op: 'back', pageId: otherId }, true)
  await invoke({ op: 'state', pageId: randomUUID() }, false)
  await invoke({ op: 'back', pageId }, false)
  await invoke({ op: 'back', pageId, extra: 'unsafe' }, true)
  await invoke({ op: 'reload' }, true)
  send('dispose', pageId, true)
  send('dock', pageId, true, { x: 10 })
  send('select', randomUUID(), true)
  for (const url of ['file:///tmp/doc', 'javascript:alert(1)', 'https://best.invalid/',
    'http://user:password@example.test', 'data:text/html,html']) await invoke({ op: 'navigate', pageId, url }, true)
  expect(callbacks.command).not.toHaveBeenCalled()
  expect(callbacks.action).not.toHaveBeenCalled()
  await invoke({ op: 'bounds', pageId, x: 0, y: 88, width: 700, height: 450 }, false)
  const next = { op: 'navigate', pageId, url: 'http://localhost:3000/path' }
  expect(await invoke(next, true)).toEqual({ result: initial })
  expect(callbacks.command).toHaveBeenLastCalledWith(next)
  send('select', otherId, true)
  expect(callbacks.action).toHaveBeenCalledWith('select', otherId)
})

it('only allows the active tab menu and consumes its native click once, even after the menu closes', async () => {
  const { window, wc, callbacks, send, ready, invoke, partition } = fixture()
  ready()
  const permit = wc.setWindowOpenHandler.mock.calls[0][0]
  const details = { url: 'about:blank', frameName: 'best-menu-more-' + pageId }
  expect(permit({ ...details, url: 'https://example.test' })).toEqual({ action: 'deny' })
  expect(permit({ ...details, frameName: 'best-menu-more-' + otherId })).toEqual({ action: 'deny' })
  expect(permit(details).action).toBe('allow')
  const child = Object.assign(new EventEmitter(), {
    isDestroyed: vi.fn(() => false), showInactive: vi.fn(), destroy: vi.fn(),
    webContents: Object.assign(new EventEmitter(), { id: 42, setWindowOpenHandler: vi.fn() }),
  })
  wc.emit('did-create-window', child, details)
  const menuResource = (resourceType: string, url: string) => {
    const reply = vi.fn()
    partition.webRequest.onBeforeRequest.mock.calls[0][0]({ method: 'GET', resourceType, url, webContentsId: 42 }, reply)
    return reply.mock.calls[0][0].cancel
  }
  const stylesheet = 'https://best.invalid/assets/stylesheet.css'
  expect(menuResource('stylesheet', stylesheet)).toBe(false)
  expect(menuResource('font', 'https://best.invalid/assets/font.woff2')).toBe(false)
  expect(menuResource('script', 'https://best.invalid/assets/script.js')).toBe(true)
  expect(menuResource('stylesheet', 'https://other.test/assets/stylesheet.css')).toBe(true)
  window.isFocused.mockReturnValue(false)
  child.webContents.emit('before-mouse-event', {}, { type: 'mouseUp' })
  await invoke({ op: 'reload', pageId }, false)
  await invoke({ op: 'reload', pageId }, false)
  expect(callbacks.command).toHaveBeenCalledOnce()
  child.webContents.emit('before-input-event', {}, { type: 'keyDown', key: 'Enter' })
  child.isDestroyed.mockReturnValue(true)
  child.emit('closed')
  expect(menuResource('stylesheet', stylesheet)).toBe(true)
  send('settings', otherId, false)
  send('dock', pageId, false)
  send('settings', pageId, false)
  send('private', pageId, false)
  expect(callbacks.action).toHaveBeenCalledExactlyOnceWith('settings', pageId)
})

it('binds each library, cookie and extension operation to its own menu gesture and expected follow-up', async () => {
  const { wc, ready, invoke, window } = fixture()
  ready()
  window.isFocused.mockReturnValue(false)
  const menu = (kind: string) => {
    const child = Object.assign(new EventEmitter(), {
      isDestroyed: () => false, showInactive: vi.fn(), destroy: vi.fn(),
      webContents: Object.assign(new EventEmitter(), { id: 11, setWindowOpenHandler: vi.fn() }),
    })
    wc.emit('did-create-window', child, { url: 'about:blank', frameName: 'best-menu-' + kind + '-' + pageId })
    return () => child.webContents.emit('before-mouse-event', {}, { type: 'mouseUp' })
  }
  const click = menu('more')
  for (const op of ['library', 'cookieImportStatus', 'browserChoices', 'extensions'])
    expect(await invoke({ op, pageId }, false)).toEqual({ result: initial })
  for (const cmd of [
    { op: 'clearHistory' }, { op: 'download', id: 'file', action: 'show' },
    { op: 'removeBookmark', url: 'https://example.test/' }, { op: 'cookieRefresh' },
    { op: 'configure', proxy: { mode: 'direct', server: '' } },
    { op: 'cookieSources' },
  ]) {
    expect(await invoke({ ...cmd, pageId }, false)).toHaveProperty('error')
    click()
    expect(await invoke({ ...cmd, pageId }, false)).toEqual({ result: initial })
    if (cmd.op === 'cookieSources') {
      expect(await invoke({ ...cmd, pageId }, false)).toHaveProperty('error')
      expect(await invoke({
        op: 'cookieSourceSites', pageId, source: { family: 'chrome', profile: 'demo' },
      }, false)).toHaveProperty('error')
    }
    if (cmd.op === 'configure') {
      const next = { op: 'reload', pageId }
      expect(await invoke(next, false)).toEqual({ result: initial })
      expect(await invoke(next, false)).toHaveProperty('error')
    }
  }
  const extension = menu('extensions')
  extension()
  expect(await invoke({ op: 'clearHistory', pageId }, false)).toHaveProperty('error')
  expect(await invoke({ op: 'installExtension', pageId }, false)).toEqual({ result: initial })
  expect(await invoke({ op: 'installExtension', pageId }, false)).toHaveProperty('error')
})

it('clamps windows to the cursor display and requires a live drag over the exposed owner', () => {
  const { options, window, owner, send, ready, callbacks } = fixture(true)
  expect(options).toMatchObject({ x: -780, y: -530, width: 780, height: 510 })
  ready()
  const cursor = electron.screen.getCursorScreenPoint
  cursor.mockReturnValue({ x: 60, y: 80 })
  send('drop', pageId, true)
  send('drag', pageId, true)
  window.emit('blur')
  send('drop', pageId, true)
  send('drag', pageId, true)
  send('cancel', pageId, false)
  send('drop', pageId, true)
  send('drag', pageId, true)
  owner.isMinimized.mockReturnValueOnce(true)
  send('drop', pageId, true)
  for (const point of [{ x: 200, y: 220 }, { x: -60, y: 40 }]) {
    cursor.mockReturnValue(point)
    send('drag', pageId, true)
    send('drop', pageId, true)
  }
  expect(callbacks.action).not.toHaveBeenCalled()
  cursor.mockReturnValue({ x: 60, y: 80 })
  send('drag', pageId, true)
  send('drop', otherId, true)
  send('drop', pageId, true)
  send('drop', pageId, true)
  expect(callbacks.action).toHaveBeenCalledExactlyOnceWith('dock', pageId)
  expect(callbacks.dragging.mock.calls).toEqual(Array(6).fill([[true, pageId], [false, pageId]]).flat())
})

it('defers destruction to the owner and never resends callbacks during teardown', () => {
  const { window, shell, callbacks, send, ready, partition } = fixture()
  ready()
  const preventDefault = vi.fn()
  window.emit('close', { preventDefault })
  expect(preventDefault).toHaveBeenCalledOnce()
  expect(window.destroy).not.toHaveBeenCalled()
  shell.destroy()
  shell.destroy()
  send('dock', pageId, true)
  expect(window.destroy).toHaveBeenCalledOnce()
  expect(callbacks.closeAll).toHaveBeenCalledOnce()
  expect(callbacks.action).not.toHaveBeenCalled()
  expect(window.webContents.ipc.removeHandler).toHaveBeenCalledWith(channel)
  expect(partition.listenerCount('will-download')).toBe(0)
  expect(partition.webRequest.onBeforeRequest).toHaveBeenLastCalledWith(null)
  expect(partition.protocol.unhandle).toHaveBeenCalledExactlyOnceWith('https')
  const other = fixture()
  other.ready()
  other.send('close', pageId, true)
  other.shell.destroy()
  expect(other.callbacks.action).toHaveBeenCalledExactlyOnceWith('close', pageId)
  expect(other.callbacks.closeAll).not.toHaveBeenCalled()
})

it('requests a single return to the owner if loading fails, stalls or the toolbar renderer exits', async () => {
  vi.useFakeTimers()
  const first = fixture()
  first.window.loadURL.mockRejectedValueOnce(new Error('load failed'))
  first.shell.show()
  await Promise.resolve()
  expect(first.callbacks.dockAll).toHaveBeenCalledOnce()
  const second = fixture()
  second.shell.show()
  vi.advanceTimersByTime(12000)
  second.send('ready')
  expect(second.window.show).not.toHaveBeenCalled()
  expect(second.callbacks.dockAll).toHaveBeenCalledOnce()
  const third = fixture()
  third.ready()
  third.wc.emit('render-process-gone')
  third.wc.emit('preload-error')
  expect(third.callbacks.dockAll).toHaveBeenCalledOnce()
})
