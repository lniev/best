import { randomUUID } from 'node:crypto'
import { BrowserWindow, nativeTheme, session } from 'electron'
import { captionLight } from '../caption'

export type ServicePresentation = Readonly<{ name: string; port: number; cwd: string; command: string }>
export type Ask = (title: string, detail: string, choices: string[], signal: AbortSignal, shown?: () => void, service?: ServicePresentation) => Promise<number>

const MAX_HEIGHT = 540
const MIN_HEIGHT = 240
const MIN_RENDERED = 140

export const documentUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Everon · 本机安全确认</title></head><body></body></html>`)

export function prompts(owner: BrowserWindow, preload: string, background: () => void) {
  let child: BrowserWindow | undefined
  let partition: Electron.Session | undefined
  function isolatedSession() {
    if (partition) return partition
    const isolated = session.fromPartition('review-' + randomUUID(), { cache: false })
    isolated.setPermissionCheckHandler(() => false)
    isolated.setPermissionRequestHandler((_wc, _permission, reply) => reply(false))
    isolated.on('will-download', e => e.preventDefault())
    isolated.webRequest.onBeforeRequest((details, reply) => {
      reply({ cancel: details.url !== documentUrl || details.resourceType !== 'mainFrame' })
    })
    partition = isolated
    return isolated
  }
  const foreground = () => !owner.isDestroyed() && owner.isVisible() && !owner.isMinimized() &&
    (owner.isFocused() || (!!child && !child.isDestroyed() && child.isVisible() && child.isFocused()))
  const ask: Ask = (title, detail, choices, signal, shown, service) => new Promise(resolve => {
    if (signal.aborted || child || !foreground()) return resolve(-1)
    const parentBounds = owner.getContentBounds()
    const preferred = service || choices.length > 1 ? 500
      : title.length + detail.length > 320 ? 556 : 436
    const width = Math.min(preferred, Math.max(300, parentBounds.width - 36))
    const initialHeight = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, parentBounds.height - 64))
    const light = captionLight(owner) ?? !nativeTheme.shouldUseDarkColors
    const dialog = new BrowserWindow({
      parent: owner, modal: true, frame: false, hasShadow: true, resizable: false, show: false,
      useContentSize: true, width, height: initialHeight,
      backgroundColor: light ? '#ffffff' : '#242528',
      fullscreenable: false, minimizable: false, autoHideMenuBar: true,
      title: service ? 'Everon · 服务授权' : 'Everon · 本机安全确认',
      webPreferences: {
        preload, session: isolatedSession(), contextIsolation: true, sandbox: true, nodeIntegration: false,
        webSecurity: true, devTools: false, webviewTag: false, spellcheck: false,
      },
    })
    child = dialog
    const wc = dialog.webContents
    const valid = (event: Electron.IpcMainEvent) => child === dialog && !signal.aborted &&
      !dialog.isDestroyed() && event.sender === wc && event.senderFrame === wc.mainFrame &&
      wc.mainFrame.url === documentUrl
    let displayed = false
    const cancel = () => finish(-1)
    const timeout = setTimeout(cancel, 120_000)
    function finish(index: number) {
      if (child !== dialog) return
      child = undefined
      clearTimeout(timeout)
      signal.removeEventListener('abort', cancel)
      if (!dialog.isDestroyed()) dialog.destroy()
      resolve(index)
    }
    signal.addEventListener('abort', cancel, { once: true })
    dialog.once('closed', cancel)
    dialog.once('blur', () => {
      if (child !== dialog) return
      cancel()
      if (!foreground()) background()
    })
    wc.once('render-process-gone', cancel)
    wc.on('will-navigate', event => { event.preventDefault(); cancel() })
    wc.on('will-attach-webview', event => event.preventDefault())
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.ipc.once('review:ready', event => {
      if (!valid(event)) return cancel()
      wc.send('review:content', title, detail, choices, service, light)
    })
    wc.ipc.once('review:rendered', (event, measured, ...rest) => {
      if (!valid(event) || !foreground()) return cancel()
      if (rest.length || typeof measured !== 'number' || !Number.isFinite(measured) || measured <= 0) return cancel()
      const height = Math.min(initialHeight, Math.max(MIN_RENDERED, Math.ceil(measured)))
      const visible = () => {
        if (child === dialog && dialog.isVisible() && dialog.isFocused()) wc.send('review:visible')
      }
      dialog.setContentSize(width, height)
      dialog.show()
      // macOS may recalculate the sheet content area on the first show(), so reapply the size if it changed.
      if (child !== dialog || dialog.isDestroyed()) return
      if (dialog.getContentSize()[1] !== height) dialog.setContentSize(width, height)
      if (dialog.isFocused()) visible()
      else dialog.once('focus', visible)
    })
    wc.ipc.once('review:shown', event => {
      if (!valid(event) || !dialog.isVisible() || !dialog.isFocused()) return cancel()
      try {
        shown?.()
        displayed = true
      } catch { cancel() }
    })
    wc.ipc.once('review:decision', (event, index, ...rest) => {
      if (!valid(event) || !displayed || !dialog.isVisible() || !dialog.isFocused() || rest.length ||
        !Number.isInteger(index) || index < 0 || index >= choices.length) return cancel()
      finish(index)
    })
    void dialog.loadURL(documentUrl).catch(cancel)
  })
  return { ask, foreground }
}
