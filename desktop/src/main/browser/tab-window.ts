import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { app, BrowserWindow, net, screen, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import {
  sidebarBrowserCommandSchema, sidebarBrowserStateSchema,
  type SidebarBrowserCommand, type SidebarBrowserState,
} from '@best/contracts'
import type { TabAction, TabWindowState } from '../../shared/tab-window'
import { captionLight, onCaptionLightChange } from '../caption'
import { installLiveMenus } from './live-menu'
import { preparePartition } from './partition'
import { browserUrl } from './policy'
import { allowTabRequest, serveTabAsset, tabWindowOrigin, tabWindowUrl } from './tab-window-assets'

const channel = 'browser:tab-window'
const passive = new Set(['state', 'bounds', 'hide', 'library', 'browserChoices', 'extensions',
  'services', 'diagnostics', 'cookieImportStatus', 'cookieImportCancel'])
const actions = new Set<TabAction>([
  'new', 'private', 'select', 'close', 'reopen', 'dock', 'drag', 'drop', 'cancel',
  'settings', 'quote', 'review', 'share',
])

type Callbacks = {
  state(): TabWindowState
  command(command: SidebarBrowserCommand): Promise<SidebarBrowserState>
  action(op: TabAction, pageId?: string): void
  dockAll(): void
  closeAll(): void
  dragging(value: boolean, pageId: string): void
  resize(): void
}

function placement(owner: BrowserWindow, fromDrag: boolean) {
  const host = owner.getBounds()
  const cursor = fromDrag ? screen.getCursorScreenPoint() : undefined
  const { workArea: area } = cursor ? screen.getDisplayNearestPoint(cursor) : screen.getDisplayMatching(host)
  const width = Math.min(area.width, Math.max(720, Math.min(1140, Math.round(host.width * 0.8))))
  const height = Math.min(area.height, Math.max(520, Math.min(860, Math.round(host.height * 0.85))))
  const left = cursor ? cursor.x - 190 : host.x + (host.width - width) / 2
  const top = cursor ? cursor.y - 20 : host.y + (host.height - height) / 2
  return {
    x: Math.max(area.x, Math.min(Math.round(left), area.x + area.width - width)),
    y: Math.max(area.y, Math.min(Math.round(top), area.y + area.height - height)),
    width, height, minWidth: Math.min(640, width), minHeight: Math.min(320, height),
  }
}

function contains(rect: Electron.Rectangle, point: Electron.Point) {
  return point.x >= rect.x && point.x < rect.x + rect.width && point.y >= rect.y && point.y < rect.y + rect.height
}

export function createTabWindow(owner: BrowserWindow, callbacks: Callbacks, fromDrag: boolean) {
  const origin = tabWindowOrigin(owner.webContents.mainFrame.url, !app.isPackaged && import.meta.env.DEV)
  const entry = tabWindowUrl(origin)
  // No app partition, registered app preloads, credentials or API handlers.
  // Guest pages keep their own, separately managed WebContentsView sessions.
  const session = preparePartition('everon-tab-toolbar-' + randomUUID())
  const protocol = new URL(origin).protocol.slice(0, -1)
  const blockDownload = (event: Electron.Event) => event.preventDefault()
  session.on('will-download', blockDownload)
  session.protocol.handle(protocol, async request => {
    try {
      return await serveTabAsset(origin, request, url => net.fetch(url))
    } catch {
      return Response.error()
    }
  })
  const window = new BrowserWindow({
    ...placement(owner, fromDrag),
    ...(process.platform === 'darwin' && { titleBarStyle: 'hidden', trafficLightPosition: { x: 14, y: 14 } }),
    show: false, autoHideMenuBar: true, title: 'Everon · 浏览器',
    webPreferences: {
      preload: join(__dirname, '../preload/tab-window.js'), session,
      sandbox: true, nodeIntegration: false, contextIsolation: true, webSecurity: true,
      devTools: false, webviewTag: false, spellcheck: false, navigateOnDragDrop: false,
    },
  })
  const wc = window.webContents
  const ipc = wc.ipc
  const contentsId = wc.id
  const menuIds = new Set<number>()
  session.webRequest.onBeforeRequest((details, reply) => {
    const menuStyle = typeof details.webContentsId === 'number' && menuIds.has(details.webContentsId) &&
      ['stylesheet', 'font', 'image'].includes(details.resourceType)
    reply({ cancel: (!menuStyle && details.webContentsId !== contentsId) || !allowTabRequest(origin, details) })
  })

  let requested = false
  let started = false
  let shown = false
  let ending = false
  let destroyed = false
  let dragging: string | undefined
  let selected: string | undefined
  let lastTabs: string | undefined
  let lastTitle: string | undefined
  let timeout: NodeJS.Timeout | undefined
  const live = () => !destroyed && !ending && !window.isDestroyed() && !wc.isDestroyed() && !owner.isDestroyed()
  // Only the trusted owner supplies the chrome palette. No guest page state or
  // renderer command is accepted as a source for it.
  function toolbarState(): TabWindowState {
    const light = captionLight(owner)
    return { ...callbacks.state(), ...(light !== undefined && { light }) }
  }
  const trusted = (event: IpcMainEvent | IpcMainInvokeEvent) =>
    requested && live() && event.sender === wc && !!event.senderFrame && !event.senderFrame.detached &&
    event.senderFrame === wc.mainFrame && event.senderFrame.url === entry
  const visible = () => shown && window.isVisible() && !window.isMinimized()
  const menus = installLiveMenus(
    window,
    id => live() && visible() && window.isFocused() && wc.mainFrame.url === entry && callbacks.state().activeId === id,
    child => {
      const id = child.webContents.id
      menuIds.add(id)
      child.once('closed', () => menuIds.delete(id))
    },
  )
  function endDrag() {
    if (!dragging) return
    const id = dragging
    dragging = undefined
    callbacks.dragging(false, id)
  }
  function finish(action: 'closeAll' | 'dockAll') {
    if (ending || destroyed) return
    ending = true
    stopTheme()
    clearTimeout(timeout)
    endDrag()
    callbacks[action]()
  }
  function failed() {
    finish('dockAll')
  }
  function tabsChanged() {
    if (!live() || !started || wc.mainFrame.url !== entry) return
    const state = toolbarState()
    // A navigation can emit many loading/diagnostics updates without a
    // single change to the title or the tab strip.
    const stamp = JSON.stringify(state)
    if (stamp === lastTabs) return
    lastTabs = stamp
    if (selected !== state.activeId) menus.close()
    selected = state.activeId
    if (dragging && !state.tabs.some(tab => tab.id === dragging)) endDrag()
    const title = state.tabs.find(tab => tab.id === selected)?.title
    const caption = title ? title.replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 256) + ' · Everon' : 'Everon · 浏览器'
    if (caption !== lastTitle) {
      window.setTitle(caption)
      lastTitle = caption
    }
    wc.send(channel + ':tabs', state)
  }
  const stopTheme = onCaptionLightChange(owner, tabsChanged)

  function receive(event: IpcMainEvent, op: TabAction | 'ready', ...args: unknown[]) {
    if (!trusted(event) || !started) return
    if (op === 'ready') {
      if (shown || args.length) return
      clearTimeout(timeout)
      shown = true
      tabsChanged()
      window.show()
      return
    }
    if (!actions.has(op) || args.length !== 2 || !visible()) return
    const [requestedId, gesture] = args
    const state = callbacks.state()
    const id = requestedId === undefined ? state.activeId : requestedId
    if (typeof id !== 'string' || !state.tabs.some(tab => tab.id === id)) return
    if (op === 'cancel') {
      if (dragging === id) endDrag()
      return
    }
    if (typeof gesture !== 'boolean') return
    const fromMenu = id === state.activeId && menus.consumeTabAction(op, id)
    if (!fromMenu && (!gesture || !window.isFocused())) return
    if (op === 'drag') {
      if (dragging || !requestedId) return
      dragging = id
      callbacks.dragging(true, id)
    } else if (op === 'drop') {
      if (dragging !== id || !requestedId) return
      const point = screen.getCursorScreenPoint()
      endDrag()
      if (live() && owner.isVisible() && !owner.isMinimized() &&
        !contains(window.getBounds(), point) && contains(owner.getContentBounds(), point)) callbacks.action('dock', id)
    } else callbacks.action(op, id)
  }

  ipc.handle(channel, async (event, raw: unknown, ...args: unknown[]) => {
    const denied = { error: '当前网页标签不可用，请重新操作' }
    if (!trusted(event)) return denied
    if (raw === 'start' && !args.length) {
      started = true
      return { result: toolbarState() }
    }
    if (!started || args.length !== 1 || typeof args[0] !== 'boolean') return denied
    const cmd = sidebarBrowserCommandSchema.safeParse(raw).data
    if (!cmd || !('pageId' in cmd) || !cmd.pageId) return denied
    const state = callbacks.state()
    if (!state.tabs.some(tab => tab.id === cmd.pageId)) return denied
    if (!passive.has(cmd.op)) {
      if (state.activeId !== cmd.pageId || !visible()) return denied
      if (!menus.consume(cmd) && (!args[0] || !window.isFocused())) return denied
    }
    if (cmd.op === 'navigate' && !browserUrl(cmd.url, origin)) return { error: '请输入有效的网页地址' }
    try {
      const result = sidebarBrowserStateSchema.safeParse(await callbacks.command(cmd)).data
      if (!trusted(event) || !result || (result.pageId && result.pageId !== cmd.pageId)) return denied
      return { result }
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      return /^[\p{Script=Han}]/u.test(message) && message.length <= 256 && !/[\p{Cc}\p{Cf}\\/]/u.test(message)
        ? { error: message } : denied
    }
  })
  const block = (event: Electron.Event) => event.preventDefault()
  wc.on('will-navigate', block)
  wc.on('will-frame-navigate', block)
  wc.on('will-redirect', block)
  wc.on('will-attach-webview', block)
  wc.once('preload-error', failed)
  wc.once('render-process-gone', failed)
  ipc.on(channel, receive)
  window.on('blur', endDrag)
  window.on('resize', () => { if (live()) callbacks.resize() })
  window.on('close', event => {
    if (!destroyed) {
      event.preventDefault()
      finish('closeAll')
    }
  })
  window.once('closed', () => {
    session.off('will-download', blockDownload)
    session.webRequest.onBeforeRequest(null)
    session.protocol.unhandle(protocol)
    finish('closeAll')
  })

  return {
    window, tabsChanged,
    update(state: SidebarBrowserState) {
      if (!live() || !started || wc.mainFrame.url !== entry || !state.pageId) return
      if (!callbacks.state().tabs.some(tab => tab.id === state.pageId)) return
      const next = sidebarBrowserStateSchema.safeParse(state)
      if (next.success) wc.send(channel + ':browser', next.data)
    },
    show() {
      if (!live() || requested) return
      requested = true
      timeout = setTimeout(failed, origin.startsWith('http:') ? 30_000 : 10_000)
      timeout.unref()
      void window.loadURL(entry).catch(failed)
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      stopTheme()
      clearTimeout(timeout)
      menus.close()
      ipc.off(channel, receive)
      ipc.removeHandler(channel)
      if (!window.isDestroyed()) window.destroy()
    },
  }
}
