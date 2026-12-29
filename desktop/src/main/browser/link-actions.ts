import { BrowserWindow, WebContentsView, shell, type Session } from 'electron'
import type { SidebarBrowserCommand } from '@best/contracts'
import { AgentError } from '../agent/errors'
import { browserUrl } from './policy'

type OpenLinkCommand = Extract<SidebarBrowserCommand, { op: 'openLink' }>
type Partition = { session: Session; owners: Set<number> }
type Profile = { ready: (session: Session) => Promise<void> }

const SAVE_TIMEOUT = 60_000
const blocked = '仅支持不含账号密码的 HTTP 或 HTTPS 网页，不能打开 Best 内部地址。'
const prevent = (event: Electron.Event) => event.preventDefault()
const asError = (message: string, cause: unknown) =>
  cause instanceof AgentError ? cause : new AgentError(message, { cause })

// 与 createPage 的 restricted 设置一致：无 preload、Best 协议或共享 renderer。
export function restrictedPreferences(session: Session): Electron.WebPreferences {
  return {
    session,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    plugins: false,
    devTools: true,
    disableDialogs: true,
    disableHtmlFullscreenWindowResize: true,
    navigateOnDragDrop: false,
    spellcheck: false,
    focusOnNavigation: false,
  }
}

function cleanTitle(raw: unknown): string {
  return typeof raw === 'string'
    ? raw
        .replace(/[\p{Cc}\p{Bidi_Control}]/gu, '')
        .trim()
        .slice(0, 1024)
    : ''
}

export function createLinkActions(options: {
  owner: BrowserWindow
  appOrigin: string
  ordinary: Partition
  profile: Profile
}) {
  const { owner, appOrigin, ordinary, profile } = options
  const cleanups = new Set<() => void>()
  let disposed = false
  const alive = () => !disposed && !owner.isDestroyed()

  // 独立窗口与下载视图共用的安全边界：无弹窗、无 webview，离开许可地址即中止；子框架只拦截。
  function protect(abort: () => void, wc: Electron.WebContents) {
    const guard = (event: Electron.Event<{ url: string; isMainFrame: boolean }>) => {
      if (browserUrl(event.url, appOrigin)) return
      event.preventDefault()
      if (event.isMainFrame) abort()
    }
    wc.on('will-navigate', guard)
    wc.on('will-frame-navigate', guard)
    wc.on('will-redirect', guard)
    wc.on('will-attach-webview', prevent)
    wc.setWindowOpenHandler(() => ({ action: 'deny' as const }))
    wc.on('render-process-gone', abort)
  }

  async function openWindow(url: string) {
    const child = new BrowserWindow({
      parent: BrowserWindow.fromWebContents(owner.webContents) ?? undefined,
      width: 960,
      height: 720,
      show: false,
      webPreferences: restrictedPreferences(ordinary.session),
    })
    const wc = child.webContents
    const id = wc.id
    ordinary.owners.add(id)
    let current = url
    const release = () => {
      cleanups.delete(destroy)
      ordinary.owners.delete(id)
    }
    const destroy = () => {
      release()
      if (!child.isDestroyed()) child.destroy()
    }
    cleanups.add(destroy)
    protect(destroy, wc)
    // 始终显示可信当前域名前缀，屏蔽网页自行设置的标题。
    const setLabel = (title: unknown) => {
      const host = new URL(browserUrl(current, appOrigin) ?? url).host
      const safe = cleanTitle(title)
      if (!child.isDestroyed()) {
        child.setTitle(safe ? `${host} · ${safe}` : host)
      }
    }
    setLabel('')
    wc.on('page-title-updated', (event, title) => {
      event.preventDefault()
      setLabel(title)
    })
    wc.on('did-navigate', (_event, next) => {
      current = next
      setLabel(wc.isDestroyed() ? '' : wc.getTitle())
    })
    wc.on('did-fail-load', (_event, code, _reason, _failedUrl, main) => {
      if (main && code !== -3) destroy()
    })
    // 用户关窗只释放；加载被拒（ERR_ABORTED 除外）时清理并上抛。
    child.once('closed', release)
    wc.once('destroyed', release)
    child.once('ready-to-show', () => {
      if (!child.isDestroyed()) child.show()
    })
    try {
      await wc.loadURL(url)
    } catch (error) {
      destroy()
      if ((error as { errno?: unknown })?.errno === -3) return
      throw asError('无法打开新窗口，请检查网络后重试。', error)
    }
  }

  // 未挂载的 WebContentsView 仅作为下载来源，不导航主界面也不执行页面内容。
  function saveLink(url: string) {
    return new Promise<void>((resolve, reject) => {
      const view = new WebContentsView({ webPreferences: restrictedPreferences(ordinary.session) })
      const wc = view.webContents
      const id = wc.id
      ordinary.owners.add(id)

      // The profile's will-download listener runs first and owns the Save dialog.
      // Only the detached view for this particular request can fulfill the handoff.
      function release() {
        if (!cleanups.delete(release)) return
        clearTimeout(timer)
        ordinary.session.off('will-download', onDownload)
        ordinary.owners.delete(id)
        if (!view.webContents.isDestroyed()) wc.close({ waitForBeforeUnload: false })
        resolve()
      }
      function onDownload(event: Electron.Event, item: Electron.DownloadItem, source: Electron.WebContents) {
        if (source !== wc) return
        clearTimeout(timer)
        ordinary.session.off('will-download', onDownload)
        if (event.defaultPrevented) {
          // Cancelling the dialog invalidates the item immediately.
          setImmediate(release)
        } else {
          item.once('done', release)
        }
        resolve()
      }
      function fail() {
        reject(new AgentError('无法保存该链接，请检查网络后重试。'))
        release()
      }
      const timer = setTimeout(fail, SAVE_TIMEOUT)
      timer.unref()
      cleanups.add(release)
      ordinary.session.on('will-download', onDownload)
      wc.once('destroyed', release)
      protect(fail, wc)
      try {
        wc.downloadURL(url)
      } catch {
        fail()
      }
    })
  }

  async function handle(command: OpenLinkCommand): Promise<void> {
    if (!alive()) return
    const url = browserUrl(command.url, appOrigin)
    if (!url) throw new AgentError(blocked)
    if (command.action === 'external') {
      try {
        await shell.openExternal(url)
      } catch (error) {
        throw asError('无法打开外部浏览器。', error)
      }
      return
    }
    try {
      await profile.ready(ordinary.session)
    } catch (error) {
      throw asError('浏览器配置未就绪，请稍后重试。', error)
    }
    if (!alive()) return
    if (command.action === 'window') await openWindow(url)
    else await saveLink(url)
  }

  function dispose() {
    if (disposed) return
    disposed = true
    for (const cleanup of [...cleanups]) cleanup()
    cleanups.clear()
  }

  return { handle, dispose }
}
