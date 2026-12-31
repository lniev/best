import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { localOrigin } from '../../src/main/config'

it('owns one sandboxed window and recreates it without registering a second protocol', async () => {
  const root = mkdtempSync(join(tmpdir(), 'everon-startup-'))
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true,
    commandLine: { hasSwitch: () => false },
    getPath: () => root,
    setPath: vi.fn(),
    setName: vi.fn(),
    whenReady: vi.fn(async () => { app.emit('ready') }),
    quit: vi.fn(),
  })
  const renderer = Object.assign(new EventEmitter(), {
    protocol: { handle: vi.fn() },
    registerPreloadScript: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn(), onCompleted: vi.fn(), onErrorOccurred: vi.fn() },
    setPermissionCheckHandler: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
  })
  const windows: TestWindow[] = []
  class TestWindow extends EventEmitter {
    static fromWebContents() { return undefined }
    webContents = Object.assign(new EventEmitter(), {
      id: 42, ipc: Object.assign(new EventEmitter(), { handle: vi.fn() }),
      mainFrame: { url: localOrigin + '/' }, isDestroyed: () => false,
      setWindowOpenHandler: vi.fn(), send: vi.fn(),
    })
    loadURL = vi.fn(async () => {})
    focus = vi.fn()
    isDestroyed = () => false
    isMinimized = () => false
    constructor(readonly options: Electron.BrowserWindowConstructorOptions) {
      super()
      windows.push(this)
    }
  }
  const fromPartition = vi.fn().mockReturnValueOnce(renderer).mockReturnValueOnce({})
  const Menu = {
    getApplicationMenu: () => ({ items: [{ role: 'appmenu', label: 'Best' }, { role: 'filemenu' }] }),
    buildFromTemplate: vi.fn((items: unknown[]) => items),
    setApplicationMenu: vi.fn(),
  }
  vi.doMock('electron', () => ({
    app, Menu, BrowserWindow: TestWindow, session: { fromPartition }, nativeTheme: { shouldUseDarkColors: true },
    powerMonitor: new EventEmitter(),
  }))
  try {
    await import('../../src/main/index')
    expect(app.setPath.mock.calls).toEqual([
      ['userData', join(root, 'Best')], ['sessionData', join(root, 'Best')],
    ])
    expect(app.setPath.mock.invocationCallOrder[1]).toBeLessThan(app.whenReady.mock.invocationCallOrder[0])
    expect(app.whenReady.mock.invocationCallOrder[0]).toBeLessThan(fromPartition.mock.invocationCallOrder[0])
    if (process.platform === 'darwin') {
      expect(app.setName.mock.calls).toEqual([['Best'], ['Everon']])
      expect(Menu.setApplicationMenu).toHaveBeenCalledWith([{ role: 'appMenu' }, { role: 'filemenu' }])
    }
    expect(windows).toHaveLength(1)
    const window = windows[0]
    expect(window.options.title).toBe('Everon')
    expect(window.options.webPreferences).toMatchObject({
      contextIsolation: true, sandbox: true, nodeIntegration: false,
      webSecurity: true, webviewTag: false, devTools: false,
    })
    expect(window.options.webPreferences?.preload).toBeUndefined()
    expect(window.loadURL).toHaveBeenCalledWith(localOrigin + '/')
    const ipc = window.webContents.ipc.handle.mock.calls
    expect(ipc.map(([name]) => name)).toContain('agent:open-local')
    const startup = ipc.find(([name]) => name === 'agent:startup')![1]
    await expect(startup({ sender: window.webContents, senderFrame: window.webContents.mainFrame }))
      .resolves.toBe('offline')
    expect(renderer.registerPreloadScript).toHaveBeenCalledWith({
      type: 'frame', filePath: expect.stringMatching(/[/\\]preload[/\\]agent\.js$/), includeGlobs: [localOrigin + '/*'],
    })
    expect(window.webContents.setWindowOpenHandler.mock.calls[0][0]()).toEqual({ action: 'deny' })
    const preventDefault = vi.fn()
    for (const event of ['will-frame-navigate', 'will-redirect', 'will-attach-webview']) {
      window.webContents.emit(event, { preventDefault })
    }
    renderer.emit('will-download', { preventDefault })
    expect(preventDefault).toHaveBeenCalledTimes(4)
    expect(renderer.setPermissionCheckHandler.mock.calls[0][0]()).toBe(false)
    const deny = vi.fn()
    renderer.setPermissionRequestHandler.mock.calls[0][0](window.webContents, 'clipboard-read', deny)
    expect(deny).toHaveBeenCalledWith(false)
    const check = renderer.webRequest.onBeforeRequest.mock.calls[0][0]
    const reply = vi.fn()
    check({ url: localOrigin, webContentsId: 43, resourceType: 'mainFrame' }, reply)
    expect(reply).toHaveBeenCalledWith({ cancel: true })
    app.emit('activate')
    expect(window.focus).toHaveBeenCalledOnce()
    expect(windows).toHaveLength(1)
    window.emit('closed')
    app.emit('activate')
    expect(windows).toHaveLength(2)
    expect(renderer.protocol.handle).toHaveBeenCalledOnce()
    if (process.platform === 'darwin' || process.platform === 'win32') {
      expect(renderer.registerPreloadScript).toHaveBeenCalledTimes(2)
      expect(renderer.registerPreloadScript).toHaveBeenCalledWith({
        type: 'frame', filePath: expect.stringMatching(/[/\\]preload[/\\]caption\.js$/), includeGlobs: [localOrigin + '/*'],
      })
      expect(windows[1].options.titleBarStyle).toBe('hidden')
    } else {
      expect(renderer.registerPreloadScript).toHaveBeenCalledTimes(1)
      expect(windows[1].options.titleBarStyle).toBeUndefined()
    }
    expect(fromPartition.mock.calls[0][0]).not.toBe(fromPartition.mock.calls[1][0])
  } finally {
    vi.doUnmock('electron')
    rmSync(root, { recursive: true, force: true })
  }
})
