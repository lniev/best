import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { session, WebContentsView } from 'electron'
import { readPluginRuntimeStatus } from '@best/workspace/plugin-runtime'
import { attachSdkView, type SdkView } from './sdk-view'
import { trackMcpAppData, type McpAppOwner } from './mcp-app-data'
import type { DocumentResult } from './document'

export type PluginPage = {
  displayed(rect: Electron.Rectangle): boolean
  obscured(rect: Electron.Rectangle): boolean
  bounds(rect: Electron.Rectangle | null): void
  focus(): void
  close(): void
}

type Notify = (status: 'displayed' | 'blocked' | 'failed' | 'return' | 'timeout' | 'unsupported') => void

export function createSdkPage(
  owner: Electron.BrowserWindow,
  runtime: SdkView['runtime'],
  binding: SdkView['binding'],
  platform: SdkView['platform'],
  notify: Notify,
): PluginPage {
  if (runtime.sdk !== true || binding.signal.aborted || platform.current() !== true) {
    throw new Error('SDK view unavailable')
  }
  return createIsolatedPage(owner, 'https://' + randomUUID() + '.invalid/', {
    status: 'ok', bytes: new TextEncoder().encode(runtime.html), policy: runtime.desktopPolicy,
  }, notify, undefined, { runtime, binding, platform })
}

export function createPage(
  owner: Electron.BrowserWindow,
  url: string,
  document: Extract<DocumentResult, { status: 'ok' }>,
  notify: Notify,
  instanceId?: string,
  mcpOwner?: McpAppOwner,
): PluginPage {
  return createIsolatedPage(owner, url, document, notify, instanceId, undefined, mcpOwner)
}

function createIsolatedPage(
  owner: Electron.BrowserWindow,
  url: string,
  document: Extract<DocumentResult, { status: 'ok' }>,
  report: Notify,
  instanceId?: string,
  sdk?: SdkView,
  mcpOwner?: McpAppOwner,
): PluginPage {
  // Never reuse partitions, even across two opens of the same installation.
  const isolated = session.fromPartition('plugin-' + randomUUID(), { cache: false })
  isolated.setPermissionCheckHandler(() => false)
  isolated.setPermissionRequestHandler((_wc, _permission, reply) => reply(false))
  isolated.setDevicePermissionHandler(() => false)
  isolated.setDisplayMediaRequestHandler((_request, reply) => reply({}))
  isolated.on('will-download', event => event.preventDefault())
  const view = new WebContentsView({
    webPreferences: {
      ...(sdk ? { preload: join(__dirname, '../preload/plugin-sdk.js') } : {}),
      session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false,
      nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webSecurity: true,
      allowRunningInsecureContent: false, devTools: false, webviewTag: false, spellcheck: false,
      disableDialogs: true, disableHtmlFullscreenWindowResize: true, navigateOnDragDrop: false,
      plugins: false, focusOnNavigation: false,
    },
  })
  const wc = view.webContents
  let closed = false
  let served = false
  let loaded = false
  let initialized = !sdk && instanceId === undefined
  let frame: Electron.WebFrameMain | undefined
  let disconnect: (() => void) | undefined
  let ready = false
  let rect: Electron.Rectangle | null = null
  function close() {
    if (closed) return
    closed = true
    wc.off('page-title-updated', titleChanged)
    sdk?.binding.signal.removeEventListener('abort', revoked)
    if (!owner.isDestroyed()) owner.contentView.removeChildView(view)
    disconnect?.()
    sdk?.binding.close()
    if (!wc.isDestroyed()) wc.close({ waitForBeforeUnload: false })
  }
  function notify(status: Parameters<Notify>[0]) {
    if (closed) return
    if (sdk && status !== 'displayed' && status !== 'return') close()
    report(status)
  }
  function revoked() { notify('blocked') }
  function current() {
    try {
      return !!sdk && !closed && served && loaded && !sdk.binding.signal.aborted &&
        !owner.isDestroyed() && !wc.isDestroyed() && wc.session === isolated && !isolated.isPersistent() &&
        !!frame && !frame.detached && frame === wc.mainFrame && frame.url === url &&
        wc.getURL() === url && sdk.platform.current() === true
    } catch { return false }
  }
  const block = (event: Electron.Event) => {
    event.preventDefault()
    if (!closed) notify('blocked')
  }
  wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  wc.on('will-frame-navigate', block)
  wc.on('will-redirect', block)
  wc.on('will-attach-webview', block)
  if (sdk) {
    let started = false
    wc.on('did-start-navigation', event => {
      if (started || event.url !== url || event.isSameDocument || !event.isMainFrame) return revoked()
      started = true
    })
    // A cross-document commit may replace the initial about:blank frame.
    wc.on('did-navigate', (_event, next) => {
      if (closed) return
      if (!started || frame || next !== url || !served) return revoked()
      frame = wc.mainFrame
    })
    wc.on('preload-error', () => notify('failed'))
    sdk.binding.signal.addEventListener('abort', revoked, { once: true })
  }
  wc.on('did-navigate-in-page', (_event, next, main) => {
    if (!closed && (sdk || !main || next !== url)) notify('blocked')
  })
  wc.on('before-input-event', (event, input) => {
    if (input.key === 'Escape' && input.type === 'keyDown' && !input.isAutoRepeat) {
      event.preventDefault()
      notify('return')
    }
  })
  wc.on('render-process-gone', () => { if (!closed) notify('failed') })
  // Only authenticated app pages are tracked here, never the shared partition.
  const appDestroyed = mcpOwner ? trackMcpAppData(mcpOwner, isolated) : undefined
  wc.once('destroyed', () => {
    // Keep the deny rules until Chromium has actually destroyed the document.
    try {
      wc.off('page-title-updated', titleChanged)
      if (!closed) notify('failed')
      isolated.protocol.unhandle('https')
      isolated.webRequest.onBeforeRequest(null)
    } finally {
      if (appDestroyed) appDestroyed()
      else void Promise.allSettled([isolated.closeAllConnections(), isolated.clearData()])
    }
  })
  // Serve the audited document once. No second network lookup, API scheme,
  // cookies, referrer, subresources, subframes or service worker access.
  isolated.webRequest.onBeforeRequest((details, reply) => {
    const allow = !closed && !served && details.webContentsId === wc.id &&
      details.resourceType === 'mainFrame' && details.url === url && details.method === 'GET'
    reply({ cancel: !allow })
    if (!closed && !allow && details.resourceType === 'mainFrame') notify('blocked')
  })
  isolated.protocol.handle('https', request => {
    if (closed || served || request.method !== 'GET' || request.url !== url) return Response.error()
    served = true
    return new Response(document.bytes, { headers: {
      'Content-Type': 'text/html;charset=utf-8', 'Content-Security-Policy': document.policy,
      'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'X-DNS-Prefetch-Control': 'off',
    } })
  })
  view.setVisible(false)
  owner.contentView.addChildView(view)
  function show() {
    if (closed) return
    if (sdk && ready && !current()) return revoked()
    if (ready && rect) view.setBounds(rect)
    view.setVisible(ready && !!rect)
  }
  function display() {
    if (closed || ready || !initialized || !loaded) return
    if (wc.getURL() !== url || wc.mainFrame.url !== url) return notify('blocked')
    if (sdk && !current()) return revoked()
    // Main must recheck foreground, login and lease before exposing the view.
    notify('displayed')
    if (closed) return
    ready = true
    show()
  }
  function status(title: string) {
    if (closed || !instanceId) return
    const state = readPluginRuntimeStatus(instanceId, title)
    if (!state) return
    if (state !== 'ready') return notify(state)
    initialized = true
    display()
  }
  function titleChanged(_event: Electron.Event, title: string) { status(title) }
  if (instanceId) wc.on('page-title-updated', titleChanged)
  void wc.loadURL(url).then(() => {
    if (closed) return
    if (!served || wc.getURL() !== url || wc.mainFrame.url !== url) return notify('blocked')
    if (!sdk) frame = wc.mainFrame
    loaded = true
    if (sdk) {
      if (!frame || !current()) return revoked()
      disconnect = attachSdkView(sdk, frame, current, state => {
        if (closed) return
        if (state !== 'ready') return notify(state)
        initialized = true
        display()
      })
      if (closed) disconnect()
      return
    }
    if (instanceId) status(wc.getTitle())
    display()
  }).catch(() => { if (!closed) notify('failed') })

  // A navigation overlay can hide this specific surface, never swap it
  // for a different document or make an independently hidden view current.
  function matches(expected: Electron.Rectangle, visible: boolean) {
    if (closed || !ready || !!rect !== visible || owner.isDestroyed() || wc.isDestroyed() ||
      view.getVisible() !== visible || wc.session !== isolated || isolated.isPersistent() ||
      !frame || frame.detached || frame !== wc.mainFrame || frame.url !== url || wc.getURL() !== url) return false
    const layers = owner.contentView.children
    const index = layers.indexOf(view)
    if (index < 0 || layers.slice(index + 1).some(layer => layer.getVisible())) return false
    const actual = view.getBounds()
    return actual.x === expected.x && actual.y === expected.y &&
      actual.width === expected.width && actual.height === expected.height
  }

  return {
    displayed: expected => matches(expected, true),
    obscured: expected => matches(expected, false),
    bounds(next) { rect = next; show() },
    focus() {
      if (closed || !ready || !rect) return
      if (sdk && !current()) return revoked()
      wc.focus()
    },
    close,
  }
}
