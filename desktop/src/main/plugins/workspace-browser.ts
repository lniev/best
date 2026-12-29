import { randomUUID } from 'node:crypto'
import { WebContentsView } from 'electron'
import { preparePartition } from '../browser/partition'
import { browserUrl } from '../browser/policy'
import { runPageAction } from '../browser/page-actions'
import { TaskError } from '@best/workspace/plugin-tasks'

export type WorkspaceBrowser = {
  open(url: string, signal: AbortSignal): Promise<void>
  read(signal: AbortSignal): Promise<string>
  readonly visible: boolean
  bounds(rect: Electron.Rectangle | null): void
  close(): void
}

export function splitRect(rect: Electron.Rectangle): [Electron.Rectangle, Electron.Rectangle] {
  const { x, y, width, height } = rect
  const side = width >= 660
  const first = {
    x,
    y,
    width: side ? Math.floor(width / 2) : width,
    height: side ? height : Math.floor(height / 2),
  }
  const second = side
    ? { x: x + first.width, y, width: width - first.width, height }
    : { x, y: y + first.height, width, height: height - first.height }
  return [first, second]
}

function isSnapshot(value: unknown): value is { url: string; title: string; text: string } {
  if (!value || typeof value !== 'object') return false
  const snap = value as Record<string, unknown>
  return typeof snap.url === 'string' && typeof snap.title === 'string' && typeof snap.text === 'string'
}

export function createWorkspaceBrowser(
  owner: Electron.BrowserWindow,
  trusted: { live(): boolean; apiOrigins(): readonly string[] },
): WorkspaceBrowser {
  const isolated = preparePartition('plugin-browser-' + randomUUID())
  const originOf = (value: string) => {
    try {
      return new URL(value).origin
    } catch {
      return ''
    }
  }
  const appOrigin = originOf(owner.webContents.getURL())
  const allowed = (raw: string) => {
    const target = originOf(browserUrl(raw, appOrigin) ?? '')
    return !!target && target !== appOrigin && !trusted.apiOrigins().includes(target)
  }
  const view = new WebContentsView({
    webPreferences: {
      session: isolated,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      devTools: false,
      webviewTag: false,
      disableDialogs: true,
      disableHtmlFullscreenWindowResize: true,
      focusOnNavigation: false,
    },
  })
  const wc = view.webContents
  owner.contentView.addChildView(view)
  view.setVisible(false)
  let visible = false,
    origin = '',
    generation = 0,
    loading = false,
    closed = false,
    busy = false
  let attached = true
  const permitted = (url: string) =>
    trusted.live() &&
    !closed &&
    !wc.isDestroyed() &&
    originOf(owner.webContents.getURL()) === appOrigin &&
    allowed(url)
  const deny = (): never => {
    throw new TaskError('DENIED')
  }
  const notReady = (): never => {
    throw new TaskError('NOT_READY')
  }
  const cancelled = (): never => {
    throw new DOMException('已取消', 'AbortError')
  }
  const check = (before: string) => {
    if (closed || wc.isDestroyed() || !trusted.live() || !visible || loading) notReady()
    if (!permitted(before) || !origin || originOf(before) !== origin) deny()
  }
  const onBeforeRequest = (
    details: Electron.OnBeforeRequestListenerDetails,
    reply: (response: Electron.CallbackResponse) => void,
  ) => {
    const cross = details.resourceType === 'mainFrame' && originOf(details.url) !== origin
    reply({ cancel: !permitted(details.url) || cross })
  }
  isolated.webRequest.onBeforeRequest(onBeforeRequest)
  const onWillDownload = (event: Electron.Event) => event.preventDefault()
  isolated.on('will-download', onWillDownload)
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  const onStartLoading = () => {
    loading = true
  }
  const onStopLoading = () => {
    loading = false
  }
  wc.on('did-start-loading', onStartLoading)
  wc.on('did-stop-loading', onStopLoading)
  const onAbort = () => {
    if (!closed && !wc.isDestroyed()) wc.stop()
  }
  return {
    get visible() {
      return visible && !closed && !wc.isDestroyed()
    },
    bounds(next) {
      if (closed) return
      visible = !!next && !!origin && permitted(wc.getURL()) && originOf(wc.getURL()) === origin
      if (next) view.setBounds(next)
      view.setVisible(visible)
    },
    async open(raw, signal) {
      if (busy || closed) notReady()
      if (!trusted.live() || wc.isDestroyed() || loading || signal.aborted || !allowed(raw)) deny()
      const next = browserUrl(raw, appOrigin) as string
      busy = true
      const gen = ++generation
      origin = originOf(next)
      loading = true
      const combined = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
      combined.addEventListener('abort', onAbort, { once: true })
      let failure: unknown
      try {
        await wc.loadURL(next)
      } catch (error) {
        failure = error
      } finally {
        combined.removeEventListener('abort', onAbort)
        busy = false
        if (!closed && !wc.isDestroyed() && !wc.isLoading()) loading = false
      }
      if (failure instanceof TaskError && failure.code === 'DENIED') throw failure
      if (signal.aborted) cancelled()
      if (gen !== generation || closed || wc.isDestroyed() || !trusted.live()) notReady()
      if (combined.aborted) {
        throw new TaskError('NOT_READY')
      }
      if (failure) throw failure instanceof TaskError ? failure : new TaskError('NOT_READY')
      if (!permitted(wc.getURL()) || originOf(wc.getURL()) !== origin) deny()
    },
    async read(signal) {
      if (busy || closed) notReady()
      const gen = generation,
        before = wc.getURL()
      check(before)
      if (signal.aborted) cancelled()
      busy = true
      let result: Awaited<ReturnType<typeof runPageAction>>
      try {
        result = await runPageAction(wc, { op: 'read' })
      } finally {
        busy = false
      }
      if (signal.aborted) cancelled()
      if (closed || wc.isDestroyed() || !trusted.live() || !visible || loading) notReady()
      if (wc.getURL() !== before) notReady()
      check(before)
      if (!result.ok) throw new TaskError('NOT_READY')
      const snap = result.snapshot
      if (!isSnapshot(snap)) throw new TaskError('NOT_READY')
      if (
        generation !== gen ||
        closed ||
        wc.isDestroyed() ||
        !trusted.live() ||
        !permitted(before) ||
        !allowed(snap.url) ||
        originOf(snap.url) !== origin
      )
        deny()
      const address = new URL(browserUrl(snap.url, appOrigin) ?? snap.url)
      address.search = ''
      address.hash = ''
      return JSON.stringify({ title: snap.title, url: address.href, text: snap.text })
    },
    close() {
      if (closed) return
      closed = true
      generation++
      origin = ''
      visible = false
      isolated.webRequest.onBeforeRequest(null)
      isolated.removeListener('will-download', onWillDownload)
      if (!wc.isDestroyed()) {
        wc.removeListener('did-start-loading', onStartLoading)
        wc.removeListener('did-stop-loading', onStopLoading)
      }
      try {
        view.setVisible(false)
      } catch {}
      if (attached) {
        attached = false
        if (typeof owner.isDestroyed === 'function' && !owner.isDestroyed()) {
          try {
            owner.contentView.removeChildView(view)
          } catch {}
        }
      }
      try {
        if (!wc.isDestroyed()) wc.close()
      } catch {}
      void isolated.clearStorageData().catch(() => {})
    },
  }
}
