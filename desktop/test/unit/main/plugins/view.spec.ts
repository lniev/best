import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { createPage } from '../../../../src/main/plugins/view'

const electron = vi.hoisted(() => ({ session: { fromPartition: vi.fn() }, WebContentsView: vi.fn() }))
vi.mock('electron', () => electron)

function setup() {
  const url = 'https://' + crypto.randomUUID() + '.invalid/'
  const instance = 'a'.repeat(32)
  const message = (status: string) => 'best-package:' + instance + ':' + status
  const protocol = { handle: vi.fn(), unhandle: vi.fn() }
  electron.session.fromPartition.mockReturnValue(Object.assign(new EventEmitter(), {
    protocol, webRequest: { onBeforeRequest: vi.fn() },
    setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(), setDisplayMediaRequestHandler: vi.fn(),
    closeAllConnections: vi.fn(), clearData: vi.fn(),
  }))
  let loaded!: () => void
  const wc = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: vi.fn(), setWebRTCIPHandlingPolicy: vi.fn(),
    getURL: () => url, mainFrame: { url }, getTitle: vi.fn(() => url),
    loadURL: () => new Promise<void>(resolve => { loaded = resolve }),
    isDestroyed: () => false, close: vi.fn(), focus: vi.fn(),
  })
  const native = { webContents: wc, setVisible: vi.fn(), setBounds: vi.fn() }
  electron.WebContentsView.mockImplementation(function () { return native })
  const owner = {
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() }, isDestroyed: () => false,
  }
  const policy = "sandbox allow-scripts; frame-ancestors 'none'; default-src 'none'; worker-src blob:"
  const notify = vi.fn()
  const page = createPage(owner as unknown as Electron.BrowserWindow, url, {
    status: 'ok', bytes: new TextEncoder().encode('document'), policy,
  }, notify, instance)
  const serve = protocol.handle.mock.lastCall![1]
  const response = serve(new Request(url))
  expect(response.headers.get('content-security-policy')).toBe(policy)
  expect(serve(new Request(url)).type).toBe('error')
  page.bounds({ x: 20, y: 90, width: 800, height: 300 })
  const title = (text: string) => wc.emit('page-title-updated', {}, text)
  const hidden = () => {
    expect(native.setVisible).not.toHaveBeenCalledWith(true)
    expect(notify).not.toHaveBeenCalledWith('displayed')
    page.focus()
    expect(wc.focus).not.toHaveBeenCalled()
  }
  return { native, wc, title, message, notify, page, hidden, loaded }
}

it.each(['load first', 'ready first', 'title fallback'])('gates display on load and the same instance (%s)', async order => {
  const h = setup()
  h.title(h.message('ready').replace('a'.repeat(32), 'b'.repeat(32)))
  if (order === 'ready first') h.title(h.message('ready'))
  if (order === 'title fallback') h.wc.getTitle.mockReturnValue(h.message('ready'))
  h.hidden()
  h.loaded()
  await Promise.resolve()
  if (order === 'load first') {
    h.hidden()
    h.title(h.message('ready'))
  }
  h.title(h.message('ready'))
  expect(h.notify).toHaveBeenCalledExactlyOnceWith('displayed')
  expect(h.native.setVisible).toHaveBeenLastCalledWith(true)
  h.title(h.message('blocked'))
  expect(h.notify).toHaveBeenLastCalledWith('blocked')
  h.page.close()
  h.page.close()
  expect(h.wc.close).toHaveBeenCalledExactlyOnceWith({ waitForBeforeUnload: false })
  expect(h.wc.listenerCount('page-title-updated')).toBe(0)
})

it('keeps a closed page hidden through late load and title events', async () => {
  const h = setup()
  h.title(h.message('ready'))
  h.page.close()
  h.loaded()
  await Promise.resolve()
  h.title(h.message('ready'))
  h.hidden()
})
