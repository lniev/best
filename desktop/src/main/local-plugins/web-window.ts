import { randomUUID } from 'node:crypto'
import { BrowserWindow, session } from 'electron'
import type { Stop } from '../reader'
import { deferred } from '../reader/transport'
import { blocked, closed, confirm, verified } from './task-result'
import type { WebPage, WebView } from './web-service'

export type ServiceWindow = {
  ready: Promise<boolean>
  close(): Promise<Stop>
}

// Only L18 may provide this document. The child never sees the listener,
// credentials, private commands, renderer preload or a reusable URL.
export function openWebWindow(
  owner: Electron.BrowserWindow,
  page: WebPage,
  view: WebView,
  permitted: () => boolean,
  lost: () => void,
): ServiceWindow {
  const ready = deferred<boolean>()
  const site = 'https://' + randomUUID() + '.invalid/'
  let isolated: Electron.Session | undefined
  let window: Electron.BrowserWindow | undefined
  let closing: Promise<Stop> | undefined
  let requested = false,
    served = false,
    registered = false
  let timer: NodeJS.Timeout | undefined
  const current = () =>
    !closing &&
    !page.signal.aborted &&
    !view.signal.aborted &&
    verified(() => !owner.isDestroyed() && permitted() && page.current()) &&
    !closing

  function close() {
    if (closing) return closing
    const proof = deferred<Stop>()
    closing = proof.promise
    clearTimeout(timer)
    ready.resolve(false)
    page.signal.removeEventListener('abort', fail)
    view.signal.removeEventListener('abort', fail)
    void confirm(async () => {
      const child = window
      if (child && !child.isDestroyed()) {
        child.hide()
        child.destroy()
      }
      if (isolated) {
        isolated.webRequest.onBeforeRequest((_request, reply) => reply({ cancel: true }))
        if (registered) isolated.protocol.unhandle('https')
        await Promise.all([isolated.clearStorageData(), isolated.closeAllConnections()])
      }
      return child && !child.isDestroyed() ? blocked : closed
    }, 3000).then(proof.resolve)
    return closing
  }
  function fail() {
    if (!closing) {
      void close()
      lost()
    }
  }

  async function load() {
    if (!current()) return fail()
    const partition = (isolated = session.fromPartition('local-web-' + randomUUID(), { cache: false }))
    if (partition.isPersistent() || partition.getPreloadScripts().length) return fail()
    partition.setPermissionCheckHandler(() => false)
    partition.setPermissionRequestHandler((_wc, _permission, reply) => reply(false))
    partition.setDevicePermissionHandler(() => false)
    partition.setDisplayMediaRequestHandler((_request, reply) => reply({}))
    partition.on('will-download', (event) => event.preventDefault())
    const child = (window = new BrowserWindow({
      parent: owner,
      show: false,
      title: 'Everon · 本机应用',
      width: 800,
      height: 600,
      autoHideMenuBar: true,
      webPreferences: {
        session: partition,
        sandbox: true,
        contextIsolation: true,
        javascript: false,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        webSecurity: true,
        webviewTag: false,
        allowRunningInsecureContent: false,
        devTools: false,
        plugins: false,
        spellcheck: false,
        disableDialogs: true,
        navigateOnDragDrop: false,
        focusOnNavigation: false,
        disableHtmlFullscreenWindowResize: true,
      },
    }))
    // An app-level creation listener can revoke the login synchronously.
    if (closing) {
      if (!child.isDestroyed()) child.destroy()
      return
    }
    const wc = child.webContents
    child.once('closed', fail)
    child.on('page-title-updated', (event) => event.preventDefault())
    wc.once('destroyed', fail)
    wc.on('render-process-gone', fail)
    wc.on('unresponsive', fail)
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    const deny = (event: Electron.Event) => {
      event.preventDefault()
      fail()
    }
    wc.on('will-frame-navigate', deny)
    wc.on('will-redirect', deny)
    wc.on('will-attach-webview', deny)
    wc.on('did-navigate-in-page', fail)
    let navigated = false
    wc.on('did-start-navigation', (event) => {
      if (navigated || !event.isMainFrame || event.isSameDocument || event.url !== site) return fail()
      navigated = true
    })
    partition.webRequest.onBeforeRequest((request, reply) => {
      const allow =
        !requested &&
        request.resourceType === 'mainFrame' &&
        request.method === 'GET' &&
        request.url === site &&
        request.webContentsId === wc.id &&
        current()
      if (allow) requested = true
      reply({ cancel: !allow })
    })
    partition.protocol.handle('https', (request) => {
      if (!requested || served || request.url !== site || request.method !== 'GET' || !current())
        return Response.error()
      served = true
      const document = page.take(view)
      if (!document) return Response.error()
      try {
        if (!current()) return Response.error()
        return new Response(document.bytes, {
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy': document.policy,
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
            'X-Content-Type-Options': 'nosniff',
          },
        })
      } finally {
        document.bytes.fill(0)
      }
    })
    registered = true
    if (!current()) return fail()
    timer = setTimeout(fail, 5000)
    await child.loadURL(site)
    if (
      !current() ||
      !served ||
      !navigated ||
      child.isDestroyed() ||
      wc.isDestroyed() ||
      wc.session !== partition ||
      wc.mainFrame.detached ||
      wc.mainFrame.parent !== null ||
      wc.mainFrame.url !== site ||
      wc.getURL() !== site
    )
      return fail()
    clearTimeout(timer)
    if (owner.isVisible() && !owner.isMinimized()) child.showInactive()
    if (!current()) return fail()
    ready.resolve(true)
  }
  page.signal.addEventListener('abort', fail, { once: true })
  view.signal.addEventListener('abort', fail, { once: true })
  void Promise.resolve().then(load).catch(fail)
  return { ready: ready.promise, close }
}
