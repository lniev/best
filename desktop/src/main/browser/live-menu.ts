import { BrowserWindow } from 'electron'
import type { SidebarBrowserCommand } from '@best/contracts'
import type { TabAction } from '../../shared/tab-window'
// 参考 Orca（MIT）桌面实现，许可见 desktop/third-party/orca-LICENSE.txt。
export type LiveMenuKind = 'more' | 'extensions' | 'suggestions'
type Ticket = { pageId: string; kind: LiveMenuKind; time: number; once?: 'reload' }
type State = { child: BrowserWindow | null; entries: { pageId: string; kind: LiveMenuKind }[]; tickets: Ticket[] }
const pagePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const kindOps: Record<LiveMenuKind, string[]> = {
  more: ['navigate', 'configure', 'download', 'removeBookmark', 'clearHistory', 'devTools', 'reload',
    'openInBrowser', 'forgetBrowser', 'hardReload', 'zoom', 'pick', 'cancelPick',
    'shareBrowser', 'feedback', 'cancelFeedback', 'close'],
  extensions: ['installExtension', 'manageExtension', 'navigate'],
  suggestions: ['navigate'],
}
function parseName(name: string): { kind: LiveMenuKind; pageId: string } | undefined {
  const m = /^best-menu-(more|extensions|suggestions)-(.+)$/.exec(name)
  if (!m || !pagePattern.test(m[2])) return
  return { kind: m[1] as LiveMenuKind, pageId: m[2] }
}
const installed = new WeakMap<BrowserWindow, State>()
export function menuVisible(owner: BrowserWindow, pageId: string) {
  const s = installed.get(owner)
  return !!s?.child && !s.child.isDestroyed() && s.child.isVisible() && s.entries.some(e => e.pageId === pageId)
}
export function dismissLiveMenu(owner: BrowserWindow): boolean {
  const s = installed.get(owner)
  const child = s?.child
  if (!s || !child || child.isDestroyed() || !child.isVisible()) return false
  s.child = null
  s.entries.length = 0
  child.close()
  return true
}
export function installLiveMenus(
  owner: BrowserWindow,
  valid: (pageId: string, kind: LiveMenuKind) => boolean,
  registerMenu?: (child: BrowserWindow) => void,
) {
  const s: State = { child: null, entries: [], tickets: [] }
  installed.set(owner, s)
  const parent = BrowserWindow.fromWebContents(owner.webContents) ?? owner
  const destroy = () => {
    if (s.child && !s.child.isDestroyed()) s.child.destroy()
    s.child = null
    s.entries.length = 0
  }
  owner.webContents.setWindowOpenHandler(details => {
    const parsed = parseName(details.frameName)
    if (details.url !== 'about:blank' || !parsed || !valid(parsed.pageId, parsed.kind) || !owner.isVisible() || owner.isMinimized()) return { action: 'deny' }
    return { action: 'allow', overrideBrowserWindowOptions: { parent, show: false, frame: false, transparent: true, resizable: true, hasShadow: false, fullscreenable: false, skipTaskbar: true, backgroundColor: '#00000000' } }
  })
  owner.webContents.on('did-create-window', (child, details) => {
    const parsed = parseName(details.frameName)
    if (!parsed) { destroy(); return }
    destroy()
    s.child = child
    registerMenu?.(child)
    s.entries.push(parsed)
    const wc = child.webContents
    const block = (e: Electron.Event) => e.preventDefault()
    wc.on('will-navigate', block); wc.on('will-frame-navigate', block); wc.on('will-redirect', block); wc.on('will-attach-webview', block)
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    const record = () => { s.tickets = [{ ...parsed, time: Date.now() }] }
    wc.on('before-mouse-event', (_e, mouse) => { if (mouse.type === 'mouseUp') record() })
    wc.on('before-input-event', (_e, key) => { if (key.type === 'keyDown' && ['Enter', ' '].includes(key.key)) record() })
    child.once('closed', () => {
      if (s.child !== child) return
      s.child = null
      s.entries.length = 0
    })
    setImmediate(() => {
      if (child.isDestroyed() || !valid(parsed.pageId, parsed.kind)) return
      child.showInactive()
    })
  })
  owner.on('move', destroy); owner.on('resize', destroy); owner.once('closed', destroy)
  return {
    // Only the detached toolbar consumes these actions. Use the same ticket
    // queue so one click cannot authorize both an action and a page command.
    consumeTabAction(op: TabAction, pageId: string) {
      if (!['settings', 'quote', 'review', 'share', 'private', 'close'].includes(op)) return false
      const now = Date.now()
      const index = s.tickets.findIndex(t => !t.once && t.kind === 'more' && t.pageId === pageId &&
        now >= t.time && now - t.time <= 1000)
      if (index < 0) return false
      s.tickets.splice(index, 1)
      return true
    },
    consume(input: SidebarBrowserCommand) {
      const c = input as { op?: string; pageId?: string }
      const now = Date.now()
      const op = c.op ?? ''
      const ok = (t: Ticket) => now >= t.time && now - t.time <= 1000 && (!c.pageId || t.pageId === c.pageId) &&
        (t.once ? t.once === op : kindOps[t.kind].includes(op) ||
          (t.kind === 'more' && op === 'cookieSources' && c.pageId === t.pageId) ||
          (!!registerMenu && t.kind === 'more' && op === 'cookieRefresh'))
      const i = s.tickets.findIndex(t => ok(t) && !t.once)
      const j = i >= 0 ? i : s.tickets.findIndex(ok)
      if (j < 0) return false
      const t = s.tickets[j]
      s.tickets.splice(j, 1)
      if (op === 'configure')
        s.tickets.push({ pageId: t.pageId, kind: 'more', time: now, once: 'reload' })
      return true
    },
    close() { destroy(); s.tickets.length = 0 },
  }
}
