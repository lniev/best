import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { createSidebarBrowser } from '../../../../src/main/browser'
import { browserBounds, browserUrl } from '../../../../src/main/browser/policy'

const electron = vi.hoisted(() => ({
  BrowserWindow: { fromWebContents: vi.fn(() => null) },
  session: { fromPartition: vi.fn() },
  WebContentsView: vi.fn(),
}))
vi.mock('electron', () => electron)
const tabWindow = vi.hoisted(() => vi.fn<typeof import('../../../../src/main/browser/tab-window').createTabWindow>())
vi.mock('../../../../src/main/browser/tab-window', () => ({ createTabWindow: tabWindow }))
const browsers = vi.hoisted(() => ({ open: vi.fn(async () => {}), remember: vi.fn() }))
vi.mock('../../../../src/main/browser/external-browsers', () => ({
  availableBrowsers: () => [{ id: 'default', name: '系统默认浏览器' }, { id: 'chrome', name: 'Google Chrome' }],
  openInBrowser: browsers.open,
}))
vi.mock('../../../../src/main/browser/profile', () => ({
  createBrowserProfile: () => ({
    preferredBrowser: () => 'chrome',
    rememberBrowser: browsers.remember,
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
  expect(browserBounds(full, [640, 500], 1, true)).toEqual({ x: 0, y: 81, width: 640, height: 419 })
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
    reload: vi.fn(), reloadIgnoringCache: vi.fn(), findInPage: vi.fn(() => 7), openDevTools: vi.fn(),
    executeJavaScriptInIsolatedWorld: vi.fn(async () => '公共说明'),
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    getURL: (): string => '',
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
    show: vi.fn(), focus: vi.fn(), restore: vi.fn(),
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

it('opens only the visible current page and remembers the origin without its path or query', async () => {
  const { request, dispose } = host()
  const pageId = crypto.randomUUID()
  const { wc } = guest()
  const address = url + 'preview?q=1'
  Object.assign(wc, { getURL: () => address })
  await request({ op: 'navigate', pageId, url: address })
  await request({ ...bounds, pageId })
  wc.emit('did-navigate', {}, address)
  wc.emit('did-stop-loading')
  const list = await request({ op: 'browserChoices', pageId })
  expect(list.browserChoices).toMatchObject({ origin: 'http://localhost:3000', preferred: 'chrome' })
  const open = { op: 'openInBrowser', pageId, expectedUrl: address, browser: 'chrome', remember: true } as const
  await expect(request({ ...open, expectedUrl: url + 'other' })).rejects.toThrow('网页')
  await request(open)
  expect(browsers.open).toHaveBeenCalledExactlyOnceWith('chrome', address)
  expect(browsers.remember).toHaveBeenCalledExactlyOnceWith('http://localhost:3000', 'chrome')
  await request({ op: 'hide', pageId })
  await expect(request(open)).rejects.toThrow('网页')
  expect(browsers.open).toHaveBeenCalledOnce()
  dispose()
})


it('refuses stale or private cookie targets before opening a file or accessing a source', async () => {
  const { request, dispose } = host()
  const pageId = crypto.randomUUID()
  const file = {
    op: 'cookieImportFile', pageId, operationId: crypto.randomUUID(),
    profileId: 'default', scope: { kind: 'page', site: 'other.test' },
  } as const
  try {
    await expect(request(file)).resolves.toMatchObject({ errorCode: 'blocked' })
    const { wc } = guest()
    Object.assign(wc, { getURL: () => url })
    await request({ op: 'navigate', pageId, url })
    wc.emit('did-navigate', {}, url)
    wc.emit('did-stop-loading')
    await expect(request(file)).resolves.toMatchObject({ errorCode: 'blocked' })
    await expect(request({ ...file, scope: { kind: 'all' }, profileId: 'stale' }))
      .resolves.toMatchObject({ errorCode: 'blocked' })
    await request({ op: 'dispose', pageId })
    guest()
    await request({ op: 'navigate', pageId, url, privateMode: true })
    await expect(request({ ...file, scope: { kind: 'all' } })).resolves.toMatchObject({ errorCode: 'blocked' })
    await expect(request({ op: 'cookieImportStatus', pageId })).resolves.toMatchObject({ errorCode: 'blocked' })
    await expect(request({ op: 'cookieRefresh', pageId })).resolves.toMatchObject({ errorCode: 'blocked' })
  } finally {
    dispose()
  }
})

const floatingBounds = { x: 0, y: 86, width: 726, height: 491 }
function floatingShell() {
  const contentView = { addChildView: vi.fn(), removeChildView: vi.fn() }
  const shell = {
    window: { contentView, getContentSize: () => [726, 577],
      webContents: { isDestroyed: () => false, getZoomFactor: () => 1, focus: vi.fn() }, focus: vi.fn(),
      isDestroyed: () => false, isVisible: () => true,
      isFocused: () => true, isMinimized: () => false } as unknown as Electron.BrowserWindow,
    show: vi.fn(), destroy: vi.fn(), update: vi.fn(), tabsChanged: vi.fn(),
  }
  tabWindow.mockReturnValueOnce(shell)
  return { shell, contentView }
}

it.each([false, true])('moves one live guest in and out without a second navigation (private=%s)', async privateMode => {
  const { request, owner, getVisibleGuest, report, dispose } = host()
  const { view, wc } = guest()
  const { shell, contentView } = floatingShell()
  const pageId = crypto.randomUUID()
  const projectId = crypto.randomUUID()
  const scope = { ...bounds, pageId, projectId }
  await request({ op: 'navigate', url, pageId, ...(privateMode && { privateMode: true as const }) })
  await request(scope)
  await vi.waitFor(() => expect(wc.loadURL).toHaveBeenCalledOnce())
  wc.getURL = () => url
  wc.emit('did-navigate', {}, url)
  wc.emit('did-stop-loading')
  if (!privateMode) expect(getVisibleGuest(pageId)).toBe(wc)
  const detach = { op: 'detachTab' as const, pageId, projectId }
  expect((await request({ ...detach, projectId: crypto.randomUUID() })).error).toBeTruthy()
  // The drag mask already hid this page before the actual drop.
  await request({ op: 'hide', pageId })
  expect((await request(detach)).error).toBeUndefined()
  const callbacks = tabWindow.mock.lastCall![1]
  await callbacks.command({ op: 'bounds', pageId, ...floatingBounds })
  expect(shell.show).toHaveBeenCalledOnce()
  expect(report).toHaveBeenCalledWith(expect.objectContaining({
    tabWindow: expect.objectContaining({ pageId, projectId, op: 'detached' }),
  }))
  expect(owner.contentView.removeChildView).toHaveBeenCalledWith(view)
  expect(contentView.addChildView).toHaveBeenCalledExactlyOnceWith(view)
  expect(getVisibleGuest(pageId)).toBeUndefined()
  expect((await request(detach)).error).toBeTruthy()
  await request({ op: 'dispose', pageId })
  await request({ op: 'close', pageId })
  await request({ op: 'navigate', pageId, url: url + 'not-requested' })
  await request({ ...scope, projectId: crypto.randomUUID() })
  owner.emit('resize')
  expect(view.setBounds).toHaveBeenLastCalledWith(floatingBounds)
  expect(view.getVisible()).toBe(true)
  expect(wc.close).not.toHaveBeenCalled()
  wc.emit('page-title-updated', {}, 'same state')
  expect(shell.update).toHaveBeenCalledWith(expect.objectContaining({ title: 'same state' }))
  callbacks.dragging(true, pageId)
  callbacks.dragging(false, pageId)
  callbacks.action('dock', pageId)
  expect(report).toHaveBeenLastCalledWith(expect.objectContaining({
    tabWindow: { pageId, projectId, op: 'dock', title: 'same state', ...(privateMode && { privateMode: true }) },
  }))
  expect(contentView.removeChildView).toHaveBeenCalledExactlyOnceWith(view)
  expect(owner.contentView.addChildView).toHaveBeenLastCalledWith(view)
  expect(view.getVisible()).toBe(false)
  expect(shell.destroy).toHaveBeenCalledOnce()
  await request({ op: 'dispose', pageId })
  await request({ op: 'state', pageId, restoreId: pageId })
  await request(scope)
  callbacks.closeAll()
  expect(view.getVisible()).toBe(true)
  expect(wc.loadURL).toHaveBeenCalledExactlyOnceWith(url)
  expect(wc.close).not.toHaveBeenCalled()
  if (!privateMode) expect(getVisibleGuest(pageId)).toBe(wc)
  await request({ op: 'dispose', pageId })
  dispose()
  expect(wc.close).toHaveBeenCalledOnce()
})

it.each([false, true])('can move a blank browser tab before its first navigation (private=%s)', async privateMode => {
  const { request, dispose } = host()
  const { shell, contentView } = floatingShell()
  const pageId = crypto.randomUUID()
  const projectId = crypto.randomUUID()
  await request({ op: 'state', pageId, privateMode })
  await request({ ...bounds, pageId, projectId })
  expect((await request({ op: 'detachTab', pageId, projectId, fromDrag: true })).error).toBeUndefined()
  const tabs = tabWindow.mock.lastCall![1]
  expect(tabs.state().activeId).toBe(pageId)
  expect(contentView.addChildView).not.toHaveBeenCalled()
  const { view, wc } = guest()
  await tabs.command({ op: 'navigate', pageId, url, privateMode })
  await tabs.command({ ...floatingBounds, op: 'bounds', pageId })
  await vi.waitFor(() => expect(wc.loadURL).toHaveBeenCalledExactlyOnceWith(url))
  expect(contentView.addChildView).toHaveBeenCalledWith(view)
  expect(view.getVisible()).toBe(true)
  tabs.closeAll()
  expect(shell.destroy).toHaveBeenCalledOnce()
  dispose()
})

it('rolls back failed attachment, closes only the detached tab and disposes remaining windows with the owner', async () => {
  const { request, owner, removeProject, dispose } = host()
  const projectId = crypto.randomUUID()
  for (const action of ['fail', 'close', 'project', 'owner']) {
    const pageId = crypto.randomUUID()
    const { wc, view } = guest()
    const { shell, contentView } = floatingShell()
    await request({ ...bounds, projectId, pageId })
    await request({ op: 'navigate', url, pageId })
    if (action === 'fail') contentView.addChildView.mockImplementationOnce(() => { throw new Error('attach') })
    const result = await request({ op: 'detachTab', pageId, projectId, fromDrag: true })
    if (action === 'fail') {
      expect(result.error).toBeTruthy()
      expect(view.getVisible()).toBe(true)
      expect(owner.contentView.addChildView).toHaveBeenLastCalledWith(view)
      expect(wc.close).not.toHaveBeenCalled()
      await request({ op: 'dispose', pageId })
    } else {
      expect(result.error).toBeUndefined()
      if (action === 'close') tabWindow.mock.lastCall![1].closeAll()
      if (action === 'project') removeProject(projectId)
      if (action === 'owner') owner.emit('closed')
    }
    expect(shell.destroy).toHaveBeenCalledOnce()
    expect(wc.close).toHaveBeenCalledOnce()
  }
  dispose()
})

it('opens links in a full browser, scopes actions to its active tab and returns pages independently', async () => {
  const { request, report, owner, getVisibleGuest, dispose } = host()
  const projectId = crypto.randomUUID()
  const { shell, contentView } = floatingShell()
  const first = guest()
  await request({ op: 'openLink', action: 'window', url, projectId })
  const tabs = tabWindow.mock.lastCall![1]
  const pageId = tabs.state().activeId
  const show = () => tabs.command({ op: 'bounds', pageId: tabs.state().activeId, ...floatingBounds })
  await show()
  await vi.waitFor(() => expect(first.wc.loadURL).toHaveBeenCalledExactlyOnceWith(url))
  expect(contentView.addChildView).toHaveBeenCalledWith(first.view)
  first.wc.getURL = () => url
  first.wc.emit('did-navigate', {}, url)
  first.wc.emit('did-stop-loading')
  expect(getVisibleGuest(pageId)).toBeUndefined()
  expect(await tabs.command({ op: 'bookmark', pageId })).toHaveProperty('library')
  await tabs.command({ op: 'zoom', pageId, direction: 'in' })
  expect(first.wc.setZoomFactor).toHaveBeenCalledWith(1.1)
  await tabs.command({ op: 'find', pageId, query: 'demo', next: false, forward: true })
  expect(first.wc.findInPage).toHaveBeenCalledWith('demo', { forward: true, findNext: true })
  await tabs.command({ op: 'devTools', pageId })
  expect(first.wc.openDevTools).toHaveBeenCalledWith({ mode: 'detach' })
  await expect(tabs.command({ op: 'browserPasswords', pageId })).rejects.toThrow()
  await expect(tabs.command({ op: 'shareBrowser', pageId, enabled: true })).rejects.toThrow()
  await expect(tabs.command({ op: 'state', pageId, restoreId: crypto.randomUUID() })).rejects.toThrow()
  await expect(tabs.command({ op: 'bounds', pageId, ...floatingBounds, projectId: crypto.randomUUID() })).rejects.toThrow()
  tabs.action('settings', pageId)
  expect(report).toHaveBeenCalledWith(expect.objectContaining({
    tabWindow: expect.objectContaining({ op: 'settings', pageId, projectId }),
  }))

  const second = guest()
  first.wc.emit('before-mouse-event', { preventDefault: vi.fn() }, { type: 'mouseDown' })
  const popup = first.wc.setWindowOpenHandler.mock.calls[0][0]
  expect(popup({ url: url + 'child', frameName: '_blank' })).toEqual({ action: 'deny' })
  await vi.waitFor(() => expect(second.wc.loadURL).toHaveBeenCalledExactlyOnceWith(url + 'child'))
  const child = tabs.state().activeId
  expect(child).not.toBe(pageId)
  expect(first.view.getVisible()).toBe(false)
  expect(first.wc.close).not.toHaveBeenCalled()
  await expect(tabs.command({ op: 'reload', pageId })).rejects.toThrow()
  await show()
  expect(second.view.getVisible()).toBe(true)
  second.wc.emit('before-input-event', { preventDefault: vi.fn() }, { type: 'keyDown', code: 'Tab', control: true })
  expect(tabs.state().activeId).toBe(pageId)
  await show()
  expect(first.view.getVisible()).toBe(true)
  expect(second.view.getVisible()).toBe(false)
  expect(first.wc.loadURL).toHaveBeenCalledOnce()
  tabs.action('review', pageId)
  expect(report).toHaveBeenLastCalledWith(expect.objectContaining({
    tabWindow: expect.objectContaining({ op: 'dock', pageId, projectId, intent: 'review' }),
  }))
  expect(owner.contentView.addChildView).toHaveBeenCalledWith(first.view)
  expect(tabs.state().activeId).toBe(child)
  expect(shell.destroy).not.toHaveBeenCalled()
  tabs.closeAll()
  expect(second.wc.close).toHaveBeenCalledOnce()
  expect(first.wc.close).not.toHaveBeenCalled()
  expect(shell.destroy).toHaveBeenCalledOnce()
  dispose()
})

it('keeps private tabs out of the library and reopen stack, including shortcuts inside the guest', async () => {
  const { request, dispose } = host()
  const { shell } = floatingShell()
  const { wc } = guest()
  await request({ op: 'openLink', action: 'window', url })
  const tabs = tabWindow.mock.lastCall![1]
  const first = tabs.state().activeId
  const key = (code: string, shift = false) => wc.emit('before-input-event', { preventDefault: vi.fn() }, {
    type: 'keyDown', code, shift, meta: process.platform === 'darwin', control: process.platform !== 'darwin',
  })
  await tabs.command({ op: 'bounds', pageId: first, ...floatingBounds })
  key('KeyF')
  expect(shell.update).toHaveBeenCalledWith(expect.objectContaining({ pageId: first, shortcut: 'find' }))
  key('KeyN', true)
  const pageId = tabs.state().activeId
  expect(tabs.state().tabs[1]).toMatchObject({ id: pageId, privateMode: true })
  const privateTab = guest()
  await tabs.command({ op: 'navigate', pageId, url: url + 'private', privateMode: true })
  for (const op of ['library', 'bookmark', 'clearHistory', 'extensions', 'cookieImportStatus'] as const)
    await expect(tabs.command({ op, pageId })).rejects.toThrow()
  tabs.action('share', pageId)
  expect(tabs.state().activeId).toBe(pageId)
  tabs.action('close', pageId)
  expect(privateTab.wc.close).toHaveBeenCalledOnce()
  expect(tabs.state()).toMatchObject({ activeId: first, canReopen: false })
  await tabs.command({ op: 'bounds', pageId: first, ...floatingBounds })
  key('KeyT')
  const next = tabs.state().activeId
  guest()
  await tabs.command({ op: 'navigate', pageId: next, url: url + 'new' })
  tabs.action('close', next)
  expect(tabs.state().canReopen).toBe(true)
  const restored = guest()
  tabs.action('reopen')
  expect(tabs.state().canReopen).toBe(false)
  expect(tabs.state().activeId).not.toBe(next)
  await vi.waitFor(() => expect(restored.wc.loadURL).toHaveBeenCalledExactlyOnceWith(url + 'new'))
  tabs.dockAll()
  expect(wc.close).not.toHaveBeenCalled()
  expect(restored.wc.close).not.toHaveBeenCalled()
  expect(shell.destroy).toHaveBeenCalledOnce()
  dispose()
})
