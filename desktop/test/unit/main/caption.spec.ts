import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { captionLight, captionOptions, onCaptionLightChange, syncCaptionTheme } from '../../../src/main/caption'
import { localOrigin } from '../../../src/main/config'

afterEach(() => {
  vi.unstubAllGlobals()
})

it('keeps native traffic lights, the Windows menu and overlay, and other platform defaults', () => {
  expect(captionOptions('darwin', false)).toEqual({
    titleBarStyle: 'hidden',
    trafficLightPosition: { x: 14, y: 15 },
    titleBarOverlay: true,
  })
  expect(captionOptions('win32', false)).toEqual({
    titleBarStyle: 'hidden',
    autoHideMenuBar: true,
    titleBarOverlay: { height: 44, color: '#00000000', symbolColor: '#171719' },
  })
  expect(captionOptions('win32', true).titleBarOverlay).toMatchObject({ symbolColor: '#f2f2f2' })
  expect(captionOptions('linux', true)).toEqual({})
})

function setup(platform: NodeJS.Platform = 'win32') {
  const ipc = new EventEmitter()
  const mainFrame = { detached: false, url: localOrigin + '/#/chat' }
  const sender = { ipc, mainFrame, isDestroyed: () => false }
  const owner = Object.assign(new EventEmitter(), {
    webContents: sender,
    isDestroyed: () => false,
    setTitleBarOverlay: vi.fn(),
  }) as unknown as Electron.BrowserWindow & { setTitleBarOverlay: ReturnType<typeof vi.fn> }
  syncCaptionTheme(owner, localOrigin, platform)
  const event = { sender, senderFrame: mainFrame }
  return { owner, ipc, mainFrame, event }
}

it('restricts Windows caption updates to one live main frame and removes the listener on close', () => {
  const { owner, ipc, mainFrame, event } = setup('win32')
  ipc.emit('caption:light', { ...event, sender: {} }, true)
  ipc.emit('caption:light', { ...event, senderFrame: null }, true)
  ipc.emit('caption:light', { ...event, senderFrame: { ...mainFrame } }, true)
  ipc.emit('caption:light', event, 'true')
  ipc.emit('caption:light', event, true, false)
  mainFrame.detached = true
  ipc.emit('caption:light', event, false)
  mainFrame.detached = false
  mainFrame.url = localOrigin + '.example/'
  ipc.emit('caption:light', event, false)
  expect(owner.setTitleBarOverlay).not.toHaveBeenCalled()
  expect(captionLight(owner)).toBeUndefined()
  mainFrame.url = localOrigin + '/#/login'
  ipc.emit('caption:light', event, false)
  ipc.emit('caption:light', event, true)
  expect(captionLight(owner)).toBe(true)
  expect(owner.setTitleBarOverlay.mock.calls).toEqual([
    [captionOptions('win32', true).titleBarOverlay],
    [captionOptions('win32', false).titleBarOverlay],
  ])
  owner.emit('closed')
  expect(ipc.listenerCount('caption:light')).toBe(0)
})

it('records the macOS palette without touching the native overlay', () => {
  const { owner, ipc, mainFrame, event } = setup('darwin')
  ipc.emit('caption:light', { ...event, sender: {} }, true)
  ipc.emit('caption:light', event, 'false')
  ipc.emit('caption:light', event, true, false)
  ipc.emit('caption:light', { ...event, senderFrame: null }, true)
  ipc.emit('caption:light', { ...event, senderFrame: { ...mainFrame } }, true)
  mainFrame.detached = true
  ipc.emit('caption:light', event, true)
  mainFrame.detached = false
  mainFrame.url = localOrigin + '.example/'
  ipc.emit('caption:light', event, true)
  expect(captionLight(owner)).toBeUndefined()
  expect(owner.setTitleBarOverlay).not.toHaveBeenCalled()
  mainFrame.url = localOrigin + '/#/chat/1'
  ipc.emit('caption:light', event, false)
  expect(captionLight(owner)).toBe(false)
  ipc.emit('caption:light', event, true)
  expect(captionLight(owner)).toBe(true)
  expect(owner.setTitleBarOverlay).not.toHaveBeenCalled()
  owner.emit('closed')
  expect(ipc.listenerCount('caption:light')).toBe(0)
})

it('releases each detached observer independently and drops cached appearance on close', () => {
  const { owner, ipc, event } = setup('darwin')
  const removed = vi.fn()
  const stop = onCaptionLightChange(owner, removed)
  ipc.emit('caption:light', event, true)
  stop()
  const kept = vi.fn()
  onCaptionLightChange(owner, kept)
  stop()
  ipc.emit('caption:light', event, false)
  expect(removed).toHaveBeenCalledOnce()
  expect(kept).toHaveBeenCalledOnce()
  owner.emit('closed')
  expect(captionLight(owner)).toBeUndefined()
  ipc.emit('caption:light', event, true)
  expect(kept).toHaveBeenCalledOnce()
})

it('ignores Linux without touching the Windows overlay', () => {
  const { owner, ipc, event } = setup('linux')
  ipc.emit('caption:light', event, true)
  ipc.emit('caption:light', event, false)
  expect(captionLight(owner)).toBeUndefined()
  expect(owner.setTitleBarOverlay).not.toHaveBeenCalled()
  owner.emit('closed')
  expect(ipc.listenerCount('caption:light')).toBe(0)
})
