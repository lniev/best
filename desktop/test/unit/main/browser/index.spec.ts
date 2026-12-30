import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { createSidebarBrowser } from '../../../../src/main/browser'
import { browserBounds, browserUrl } from '../../../../src/main/browser/policy'

const electron = vi.hoisted(() => ({
  app: { getPath: () => process.env.TMPDIR ?? '/tmp' },
  BrowserWindow: { fromWebContents: vi.fn(() => null) },
  session: { fromPartition: vi.fn() },
  WebContentsView: vi.fn(),
}))
vi.mock('electron', () => electron)
vi.mock('../../../../src/main/browser/profile', () => ({
  createBrowserProfile: () => ({
    attach: () => () => {},
    command: vi.fn(async () => ({})),
    ready: vi.fn(async () => {}),
    record: vi.fn(),
    restored: vi.fn(() => undefined),
    restoredProfileId: vi.fn(() => undefined),
    forgetProfile: vi.fn(),
    forget: vi.fn(),
    dispose: vi.fn(),
  }),
}))
vi.mock('../../../../src/main/browser/extensions', () => ({
  createExtensions: () => ({
    start: async () => {},
    command: async () => [],
    owns: () => false,
    dispose: () => {},
  }),
}))

const origin = 'http://127.0.0.1:5173'
const url = 'http://localhost:3000/'
const account = { api: 'http://127.0.0.1:4310', userId: 42 }
const bounds = { op: 'bounds', x: 600, y: 180, width: 360, height: 420 } as const

it('admits local previews while excluding the host, credentials and non-web navigations', () => {
  expect(browserUrl(url, origin)).toBe(url)
  expect(browserUrl('http://127.0.0.1:4000', origin)).toBe('http://127.0.0.1:4000/')
  expect(browserUrl('https://example.test', origin)).toBe('https://example.test/')
  for (const address of [
    origin, 'http://127.1:5173/page', 'https://best.invalid.:4000/', 'https://user:pass@example.test/',
    'file:///tmp/document', 'javascript:alert(0)', 'data:text/html,hello', 'mailto:user@example.test',
    'ws://localhost:3000', 'https://example.test/' + '字'.repeat(1000),
  ]) expect(browserUrl(address, origin)).toBeUndefined()
  expect(browserUrl('ws://localhost:3000', origin, true)).toBe('ws://localhost:3000/')
  expect(browserUrl('ws://127.0.0.1:5173', origin, true)).toBeUndefined()
})

it('scales CSS bounds once and preserves the rail, tabs and address bar when maximized', () => {
  expect(browserBounds(bounds, [1200, 750], 1.25)).toEqual({ x: 750, y: 225, width: 450, height: 525 })
  const full = { x: 0, y: 0, width: 1600, height: 900 }
  expect(browserBounds(full, [1200, 700], 1)).toEqual({ x: 52, y: 87, width: 1148, height: 613 })
  expect(browserBounds(full, [640, 500], 1)).toEqual({ x: 52, y: 87, width: 588, height: 413 })
  expect(browserBounds(bounds, [600, 480], 1)).toBeUndefined()
})

// One Electron.Session mock shared by all guests, with per-partition webRequest listeners.
function session(name: string) {
  const isolated = Object.assign(new EventEmitter(), {
    name,
    webRequest: {
      onBeforeRequest: vi.fn(), onBeforeSendHeaders: vi.fn(), onCompleted: vi.fn(), onErrorOccurred: vi.fn(),
    },
    setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(), setDisplayMediaRequestHandler: vi.fn(),
    closeAllConnections: vi.fn(async () => {}), clearData: vi.fn(async () => {}),
  })
  sessions.set(name, isolated)
  return isolated
}
const sessions = new Map<string, ReturnType<typeof session>>()
electron.session.fromPartition.mockImplementation((name: string) => sessions.get(name) ?? session(name))

let nextGuestId = 7
function guest(privateSession?: ReturnType<typeof session>) {
  let zoomFactor = 1
  const wc = Object.assign(new EventEmitter(), {
    id: nextGuestId++,
    setWindowOpenHandler: vi.fn(), setWebRTCIPHandlingPolicy: vi.fn(),
    loadURL: vi.fn(async () => {}), isDestroyed: () => false, close: vi.fn(),
    focus: vi.fn(), isFocused: () => true,
    getZoomFactor: () => zoomFactor,
    setZoomFactor: vi.fn((value: number) => { zoomFactor = value }),
    reload: vi.fn(), reloadIgnoringCache: vi.fn(),
    executeJavaScriptInIsolatedWorld: vi.fn(async () => '公共说明'),
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    getURL: () => '',
  })
  let visible = false
  const view = {
    webContents: wc, setVisible: vi.fn((value: boolean) => { visible = value }),
    getVisible: () => visible, setBounds: vi.fn(),
  }
  electron.WebContentsView.mockImplementationOnce(function () { return view })
  return { view, wc, session: privateSession }
}

function host() {
  const owner = Object.assign(new EventEmitter(), {
    webContents: { isDestroyed: () => false, getZoomFactor: () => 1 },
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    isDestroyed: () => false, getContentSize: () => [960, 600],
    isFocused: () => true, isVisible: () => true, isMinimized: () => false,
  })
  const report = vi.fn()
  return {
    owner, report,
    ...createSidebarBrowser(owner as unknown as Electron.BrowserWindow, origin, report, account),
  }
}

it('reuses one persistent ordinary partition per account, keeps private data separate and never clears ordinary data on close', async () => {
  const { owner, report, request, dispose } = host()
  const ordinary = electron.session.fromPartition.mock.calls[0][0]
  expect(ordinary).toMatch(/^persist:sidebar-/)
  const ordinarySession = sessions.get(ordinary)!
  const first = guest()
  const shown = await request(bounds)
  expect(shown).not.toBe(bounds)
  expect((await request({ op: 'navigate', url: origin })).error).toBeTruthy()
  expect(electron.WebContentsView).not.toHaveBeenCalled()
  expect((await request({ op: 'navigate', url })).url).toBe(url)
  expect(electron.WebContentsView).toHaveBeenCalledTimes(1)
  const prefs = electron.WebContentsView.mock.calls[0][0].webPreferences
  expect(prefs).toMatchObject({ sandbox: true, nodeIntegration: false, contextIsolation: true, webSecurity: true })
  expect(prefs).not.toHaveProperty('preload')
  expect(prefs.session).toBe(ordinarySession)
  expect(first.wc.setWindowOpenHandler.mock.calls[0][0]()).toEqual({ action: 'deny' })
  // Hidden then shown again reuses the view without reloading.
  expect(first.view.setVisible).toHaveBeenLastCalledWith(true)
  await request({ op: 'hide' })
  expect(first.view.setVisible).toHaveBeenLastCalledWith(false)
  await request(bounds)
  expect(first.view.setVisible).toHaveBeenLastCalledWith(true)
  await vi.waitFor(() => expect(first.wc.loadURL).toHaveBeenCalledTimes(1))
  // Redirects to disallowed addresses are blocked.
  const deny = vi.fn()
  first.wc.emit('will-redirect', { url: 'https://best.invalid/', isMainFrame: true, preventDefault: deny })
  expect(deny).toHaveBeenCalledOnce()
  expect((await request({ op: 'state' })).error).toBeTruthy()
  // Retry reloads the page, then close releases the guest.
  expect((await request({ op: 'reload' })).error).toBeUndefined()
  await vi.waitFor(() => expect(first.wc.loadURL).toHaveBeenCalledTimes(2))
  expect((await request({ op: 'close' })).url).toBe('')
  expect(first.wc.close).toHaveBeenCalledWith({ waitForBeforeUnload: false })
  // Stale reports from a destroyed guest are ignored.
  report.mockClear()
  first.wc.emit('page-title-updated', {}, 'old title')
  first.wc.emit('destroyed')
  await Promise.resolve()
  expect(report).not.toHaveBeenCalled()
  // Another ordinary tab reuses the same session and a single request policy listener.
  const second = guest()
  expect((await request({ op: 'navigate', url })).url).toBe(url)
  expect(electron.WebContentsView).toHaveBeenCalledTimes(2)
  expect(electron.WebContentsView.mock.calls[1][0].webPreferences.session).toBe(ordinarySession)
  expect(second.wc.id).not.toBe(first.wc.id)
  expect(ordinarySession.webRequest.onBeforeRequest).toHaveBeenCalledTimes(1)
  // The shared policy admits only the current ordinary guest.
  const policy = ordinarySession.webRequest.onBeforeRequest.mock.calls[0][0]
  const decide = (details: unknown) => {
    let result: unknown
    policy(details, (response: unknown) => { result = response })
    return result
  }
  const from = (wcId: number) => ({ url, resourceType: 'mainFrame', webContentsId: wcId })
  expect(decide(from(second.wc.id))).toEqual({ cancel: false })
  expect(decide(from(first.wc.id))).toEqual({ cancel: true })
  expect(ordinarySession.clearData).not.toHaveBeenCalled()
  // A private page gets its own temporary partition, never the persistent one.
  const privatePage = crypto.randomUUID()
  const privateGuest = guest()
  await request({ op: 'navigate', pageId: privatePage, url, privateMode: true })
  expect(electron.WebContentsView).toHaveBeenCalledTimes(3)
  const privateSession = electron.WebContentsView.mock.calls[2][0].webPreferences.session
  expect(privateSession).not.toBe(ordinarySession)
  expect(privateSession.name).not.toMatch(/^persist:/)
  expect(privateSession.webRequest.onBeforeRequest).toHaveBeenCalledTimes(1)
  let allowed: unknown
  privateSession.webRequest.onBeforeRequest.mock.calls[0][0](from(privateGuest.wc.id), (r: unknown) => {
    allowed = r
  })
  expect(allowed).toEqual({ cancel: false })
  expect(decide(from(privateGuest.wc.id))).toEqual({ cancel: true })
  // Disposing the private tab clears its session data and never the ordinary one.
  await request({ op: 'dispose', pageId: privatePage })
  await vi.waitFor(() => expect(privateSession.clearData).toHaveBeenCalled())
  expect(ordinarySession.clearData).not.toHaveBeenCalled()
  // Disposing the whole browser leaves stored ordinary data intact.
  dispose()
  expect((await request({ op: 'navigate', url })).url).toBe('')
  expect(owner.listenerCount('resize')).toBe(0)
  expect(ordinarySession.webRequest.onBeforeRequest).toHaveBeenCalledTimes(1)
  expect(ordinarySession.clearData).not.toHaveBeenCalled()
})

it('separates split tabs and delivers only explicit and still-current picks and shortcuts', async () => {
  const { report, request, dispose } = host()
  const pageId = crypto.randomUUID()
  const sibling = crypto.randomUUID()
  const { view, wc } = guest()
  const other = guest()
  await request({ op: 'navigate', pageId, url })
  await request({ op: 'navigate', pageId: sibling, url: url + 'other' })
  await request({ ...bounds, pageId, x: 52, width: 455 })
  await request({ ...bounds, pageId: sibling })
  wc.emit('did-stop-loading')
  const click = () => {
    const event = { preventDefault: vi.fn() }
    for (const type of ['mouseDown', 'mouseUp']) {
      wc.emit('before-mouse-event', event, { type, x: 12, y: 25, button: 'left' })
    }
    return event.preventDefault
  }
  expect(click()).not.toHaveBeenCalled()
  expect(wc.executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled()
  expect((await request({ op: 'pick', pageId })).picking).toBe(true)
  expect(click()).toHaveBeenCalledTimes(2)
  await vi.waitFor(() => expect(report).toHaveBeenCalledWith(expect.objectContaining({ pageId, pickedText: '公共说明' })))
  expect(wc.executeJavaScriptInIsolatedWorld).toHaveBeenCalledWith(1001, [{ code: expect.any(String) }], false)
  expect((await request({ op: 'state', pageId })).pickedText).toBeUndefined()
  wc.emit('before-input-event', { preventDefault: vi.fn() }, {
    type: 'keyDown', code: 'KeyT', meta: process.platform === 'darwin', control: process.platform !== 'darwin',
  })
  expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ pageId, shortcut: 'new' }))
  expect((await request({ op: 'state', pageId })).shortcut).toBeUndefined()
  const pending = Promise.withResolvers<string>()
  wc.executeJavaScriptInIsolatedWorld.mockReturnValueOnce(pending.promise)
  report.mockClear()
  await request({ op: 'pick', pageId })
  click()
  await request({ op: 'hide', pageId })
  pending.resolve('过期内容')
  await pending.promise
  await Promise.resolve()
  expect(report).not.toHaveBeenCalledWith(expect.objectContaining({ pickedText: expect.anything() }))
  expect(view.getVisible()).toBe(false)
  expect(other.view.getVisible()).toBe(true)
  await request({ op: 'dispose', pageId })
  expect(wc.close).toHaveBeenCalledOnce()
  expect((await request({ op: 'state', pageId })).url).toBe('')
  expect((await request({ op: 'state', pageId: sibling })).url).toBe(url + 'other')
  expect(other.wc.close).not.toHaveBeenCalled()
  dispose()
  expect(other.wc.close).toHaveBeenCalledOnce()
})

it('applies page zoom, hard reloads and reports the history shortcut', async () => {
  const { report, request, dispose } = host()
  const pageId = crypto.randomUUID()
  const { wc } = guest()
  await request({ op: 'navigate', pageId, url })
  await request({ ...bounds, pageId })
  wc.emit('did-stop-loading')

  const zoomedIn = await request({ op: 'zoom', pageId, direction: 'in' })
  expect(zoomedIn.zoom).toBeCloseTo(1.1)
  expect(wc.setZoomFactor).toHaveBeenLastCalledWith(1.1)
  expect((await request({ op: 'zoom', pageId, direction: 'reset' })).zoom).toBe(1)
  expect((await request({ op: 'zoom', pageId, direction: 'out' })).zoom).toBeCloseTo(0.9)
  expect((await request({ op: 'zoom', pageId, direction: 'reset' })).zoom).toBe(1)

  await request({ op: 'hardReload', pageId })
  expect(wc.reloadIgnoringCache).toHaveBeenCalledTimes(1)
  expect(wc.reload).not.toHaveBeenCalled()

  wc.emit('before-input-event', { preventDefault: vi.fn() }, {
    type: 'keyDown', code: 'KeyH', meta: process.platform === 'darwin', control: process.platform !== 'darwin',
  })
  expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ pageId, shortcut: 'history' }))
  expect((await request({ op: 'state', pageId })).shortcut).toBeUndefined()

  wc.emit('before-input-event', { preventDefault: vi.fn() }, {
    type: 'keyDown', code: 'KeyR', shift: true,
    meta: process.platform === 'darwin', control: process.platform !== 'darwin',
  })
  expect(wc.reloadIgnoringCache).toHaveBeenCalledTimes(2)

  wc.emit('before-input-event', { preventDefault: vi.fn() }, {
    type: 'keyDown', code: 'Equal', meta: process.platform === 'darwin', control: process.platform !== 'darwin',
  })
  expect(wc.setZoomFactor).toHaveBeenLastCalledWith(1.1)
  wc.emit('before-input-event', { preventDefault: vi.fn() }, {
    type: 'keyDown', code: 'Digit0', meta: process.platform === 'darwin', control: process.platform !== 'darwin',
  })
  expect(wc.setZoomFactor).toHaveBeenLastCalledWith(1)

  await request({ op: 'dispose', pageId })
  dispose()
})

it('delivers a one-shot cover frame only for the still-visible committed page', async () => {
  const { report, request, dispose } = host()
  const pageId = crypto.randomUUID()
  const { view, wc } = guest()
  const image = () => ({
    isEmpty: () => false, getSize: () => ({ width: 300, height: 200 }),
    resize: () => image(), toJPEG: vi.fn(() => Buffer.from([1, 2, 3])),
  })
  const capture = vi.fn(async () => image())
  Object.assign(wc, { getURL: () => url, capturePage: capture })
  const cover = { op: 'coverFrame', pageId } as const
  // Not committed yet: no capture.
  await request({ op: 'navigate', pageId, url })
  await request({ ...bounds, pageId })
  expect((await request(cover)).coverFrame).toBeUndefined()
  expect(capture).not.toHaveBeenCalled()
  wc.emit('did-navigate', {}, url)
  wc.emit('did-stop-loading')
  report.mockClear()
  const first = await request(cover)
  expect(first.coverFrame).toBe('data:image/jpeg;base64,AQID')
  expect(capture).toHaveBeenCalledTimes(1)
  expect((await request({ op: 'state', pageId }))).not.toHaveProperty('coverFrame')
  expect(report.mock.calls.flatMap(([state]) => Object.keys(state))).not.toContain('coverFrame')
  expect(view.getVisible()).toBe(true)
  // Hidden while a capture is pending: the resolved frame is dropped.
  const pending = Promise.withResolvers<ReturnType<typeof image>>()
  capture.mockReturnValueOnce(pending.promise)
  const late = request(cover)
  await request({ op: 'hide', pageId })
  pending.resolve(image())
  expect((await late).coverFrame).toBeUndefined()
  expect(view.getVisible()).toBe(false)
  // Hidden pages are never captured.
  capture.mockClear()
  expect((await request(cover)).coverFrame).toBeUndefined()
  expect(capture).not.toHaveBeenCalled()
  dispose()
})
