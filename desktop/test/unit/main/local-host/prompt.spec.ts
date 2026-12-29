import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { documentUrl, prompts } from '../../../../src/main/local-host/prompt'

class Dialog extends EventEmitter {
  static last: Dialog
  webContents = Object.assign(new EventEmitter(), {
    ipc: new EventEmitter(), mainFrame: { url: documentUrl }, send: vi.fn(), setWindowOpenHandler: vi.fn(),
  })
  constructor(readonly options: Electron.BrowserWindowConstructorOptions) { super(); Dialog.last = this }
  visible = false
  destroyed = false
  isVisible = () => this.visible
  isFocused = () => this.visible
  size: [number, number] = [0, 0]
  show = () => { this.visible = true; this.size[1] -= 32 }
  setContentSize = vi.fn((width: number, height: number) => { this.size = [width, height] })
  getContentSize = () => [...this.size] as [number, number]
  isDestroyed = () => this.destroyed
  destroy = () => { this.destroyed = true; this.emit('closed') }
  loadURL = async (url: string) => { expect(url).toBe(documentUrl) }
}

vi.mock('electron', () => ({
  get BrowserWindow() { return Dialog },
  nativeTheme: { shouldUseDarkColors: false },
  session: { fromPartition: () => ({
    webRequest: { onBeforeRequest: vi.fn() }, on: vi.fn(), setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(),
  }) },
}))
afterEach(() => vi.restoreAllMocks())

function setup(measured: unknown = 186.3) {
  const owner = {
    isFocused: () => true, isVisible: () => true, isDestroyed: () => false, isMinimized: () => false,
    getContentBounds: () => ({ width: 1024, height: 800 }),
  }
  const { ask } = prompts(owner as Electron.BrowserWindow, '/trusted/preload', vi.fn())
  const controller = new AbortController()
  const shown = vi.fn()
  const pending = ask('Approve', 'only this result', ['Allow'], controller.signal, shown)
  const dialog = Dialog.last
  const wc = dialog.webContents
  const event = { sender: wc, senderFrame: wc.mainFrame }
  const stage = (name: string, ...args: unknown[]) => wc.ipc.emit('review:' + name, event, ...args)
  stage('ready')
  expect(wc.send).toHaveBeenCalledWith('review:content', 'Approve', 'only this result', ['Allow'], undefined, true)
  expect(shown).not.toHaveBeenCalled()
  stage('rendered', measured)
  if (measured === 186.3) {
    expect(dialog.setContentSize).toHaveBeenCalledWith(436, 187)
    expect(dialog.setContentSize).toHaveBeenCalledTimes(2)
    expect(dialog.getContentSize()).toEqual([436, 187])
    expect(wc.send).toHaveBeenCalledWith('review:visible')
    expect(shown).not.toHaveBeenCalled()
  }
  return { controller, dialog, wc, event, stage, pending, shown }
}

it('waits for visible content and consumes one isolated decision', async () => {
  const h = setup()
  expect(h.dialog.options).toMatchObject({ modal: true, show: false, webPreferences: {
    sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false, webviewTag: false,
  } })
  h.stage('shown')
  h.stage('shown')
  expect(h.shown).toHaveBeenCalledOnce()
  h.stage('decision', 0)
  h.stage('decision', -1)
  expect(await h.pending).toBe(0)
  expect(h.dialog.destroyed).toBe(true)
})

it.each(['abort', 'sender', 'frame', 'early', 'extra', 'hidden', 'closed', 'lost focus'])('destroys and refuses on %s', async reason => {
  const h = setup()
  if (reason !== 'early') h.stage('shown')
  if (reason === 'abort') h.controller.abort()
  if (reason === 'sender') h.wc.ipc.emit('review:decision', { ...h.event, sender: {} }, 0)
  if (reason === 'frame') h.wc.ipc.emit('review:decision', { ...h.event, senderFrame: {} }, 0)
  if (reason === 'extra') h.stage('decision', 0, 'replacement')
  if (reason === 'hidden') h.dialog.visible = false
  if (reason === 'closed') h.dialog.destroy()
  if (reason === 'lost focus') h.dialog.emit('blur')
  h.stage('decision', 0)
  expect(h.dialog.destroyed).toBe(true)
  expect(await h.pending).toBe(-1)
})

it.each([0, -5, Number.NaN, 999])('rejects bad measurement %s or caps height', async measured => {
  const h = setup(measured)
  if (measured === 999) {
    expect(h.dialog.setContentSize).toHaveBeenCalledWith(436, 540)
    expect(h.dialog.getContentSize()).toEqual([436, 540])
  }
  else {
    expect(h.dialog.destroyed).toBe(true)
    expect(h.dialog.setContentSize).not.toHaveBeenCalled()
    expect(await h.pending).toBe(-1)
    return
  }
  h.stage('shown')
  h.stage('decision', 0)
  expect(await h.pending).toBe(0)
})
