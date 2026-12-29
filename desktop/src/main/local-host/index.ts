import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { app, powerMonitor, safeStorage } from 'electron'
import { localOrigin, type DesktopConfig } from '../config'
import { deployment, type Deployment } from './deployment'
import { readLogin, type Login } from './exchange'
import { Manager } from './manager'
import { forward, type Send } from './messages'
import { prompts } from './prompt'
import { vault, type Protection } from './vault'

export interface DesktopHost {
  preload: string
  send: Send
  attach(window: Electron.BrowserWindow): void
  stop(): Promise<void>
}

export function createDesktopHost(config: DesktopConfig, send: Send): DesktopHost | undefined {
  if (!config.api || config.development || config.origin !== localOrigin ||
    !app.isPackaged || process.platform !== 'darwin') return
  try {
    const raw = readFileSync(join(app.getAppPath(), 'out/main/local-mcp.json'), 'utf8')
    const manifest = deployment(raw, config.api)
    // The deployment manifest is inside the signed app. Development and
    // ad-hoc builds cannot opt into the native capability.
    execFileSync('/usr/bin/codesign', [
      '--verify', '--strict', '-R=anchor apple generic and identifier "com.best.desktop"',
      resolve(process.execPath, '../../..'),
    ], { env: {}, stdio: 'ignore', timeout: 5000 })
    const host = bindDesktop(manifest, send, app.getPath('userData'), process.resourcesPath, safeStorage)
    const stop = () => { void host.stop().catch(() => {}) }
    powerMonitor.on('lock-screen', stop)
    powerMonitor.on('suspend', stop)
    return host
  } catch { return }
}

export function bindDesktop(config: Deployment, send: Send, root: string, resources: string, protection: Protection): DesktopHost {
  const preload = join(__dirname, '../preload/index.js')
  const { api } = config
  let owner: Electron.BrowserWindow | undefined
  let ui: ReturnType<typeof prompts> | undefined
  let login: Login | undefined
  let expiry: NodeJS.Timeout | undefined
  let generation = 0
  let manager: Manager | undefined
  let closing = Promise.resolve()
  let gesture = -Infinity

  function disconnect() {
    gesture = -Infinity
    const previous = manager
    manager = undefined
    if (previous) {
      closing = Promise.all([closing, previous.close()]).then(() => {})
      void closing.catch(() => {})
    }
    return closing
  }

  function reset() {
    generation++
    clearTimeout(expiry)
    login = undefined
    return disconnect()
  }

  function trusted(window: Electron.BrowserWindow) {
    if (owner !== window || window.isDestroyed() || window.webContents.isDestroyed()) return false
    const frame = window.webContents.mainFrame
    return !frame.detached && /^https:\/\/best\.invalid\/(?:#.*)?$/.test(frame.url)
  }

  function current(window: Electron.BrowserWindow) {
    return trusted(window) && !!ui?.foreground() && !!login && login.expiresAt > Date.now() &&
      !window.webContents.mainFrame.url.startsWith(localOrigin + '/#/login')
  }

  function attach(window: Electron.BrowserWindow) {
    void reset()
    owner = window
    const lost = () => { if (owner === window) void disconnect() }
    const local = prompts(window, preload, lost)
    ui = local
    const wc = window.webContents
    const caller = (event: Electron.IpcMainInvokeEvent) => current(window) && window.isFocused() &&
      event.sender === wc && event.senderFrame === wc.mainFrame
    wc.on('before-input-event', (_, key) => {
      if (key.type === 'keyDown' && !key.isAutoRepeat && ['Enter', ' '].includes(key.key) && current(window))
        gesture = performance.now()
    })
    wc.on('before-mouse-event', (_, mouse) => {
      if (mouse.type === 'mouseUp' && mouse.button === 'left' && current(window)) gesture = performance.now()
    })
    wc.ipc.handle('local:directory', (event, ...args) => {
      if (args.length || !caller(event)) return []
      const active = manager?.running
      return active ? [structuredClone(active.directory)] : []
    })
    wc.ipc.handle('local:manage', async (event, ...args) => {
      try {
        if (args.length || !caller(event) || performance.now() - gesture > 1500 || !login) return false
        gesture = -Infinity
        const { sessionId, userId } = login
        const frame = wc.mainFrame
        const valid = () => current(window) && frame === wc.mainFrame && login?.sessionId === sessionId && login.userId === userId
        await closing
        if (!valid()) return false
        manager ??= new Manager({
          config, resources: join(resources, 'local-mcp'), ask: local.ask,
          store: vault(root, protection, config, userId), login: () => login!, current: valid,
          window: Object.freeze({ userId, sessionId, windowId: window.id, frameId: frame.frameTreeNodeId }),
        })
        await manager.open()
        return valid()
      } catch { return false }
    })
    wc.on('did-start-navigation', event => {
      if (owner !== window || !event.isMainFrame) return
      if (!event.isSameDocument || event.url.startsWith(localOrigin + '/#/login')) void reset()
      else if (manager?.scope) void disconnect()
    })
    wc.on('render-process-gone', () => { if (owner === window) void reset() })
    window.on('hide', lost)
    window.on('minimize', lost)
    window.on('blur', () => {
      // A modal takes focus from its own parent. All other focus loss revokes.
      setImmediate(() => { if (!local.foreground()) lost() })
    })
    window.once('closed', () => {
      if (owner !== window) return
      owner = undefined
      ui = undefined
      void reset()
    })
  }

  const wrapped: Send = async (url, init) => {
    const window = owner
    if (!window || !trusted(window)) return send(url, init)
    const path = new URL(url).pathname
    if (path.startsWith('/api/auth/')) {
      const refresh = path === '/api/auth/refresh'
      if (!refresh) void reset()
      const attempt = ++generation
      const frame = window.webContents.mainFrame
      try {
        const response = await send(url, init)
        if (path === '/api/auth/logout') return response
        try {
          if (response.status !== 200 || response.redirected || init.method !== 'POST' ||
            init.redirect !== 'error' || url !== api + path) throw new Error()
          const next = readLogin(await response.clone().json())
          if (attempt !== generation || !trusted(window) || frame !== window.webContents.mainFrame) return response
          if (init.signal?.aborted) throw new Error()
          if (login?.userId !== next.userId || login.sessionId !== next.sessionId) void disconnect()
          login = next
          clearTimeout(expiry)
          expiry = setTimeout(reset, next.expiresAt - Date.now())
        } catch {
          if (attempt === generation) void reset()
        }
        return response
      } catch (error) {
        if (attempt === generation) void reset()
        throw error
      }
    }
    if (!login || !manager || !ui || !current(window) || !window.isFocused()) return send(url, init)
    const original = login
    const session = manager
    const route = window.webContents.mainFrame.url
    const thread = route.slice((localOrigin + '/#/chat/').length)
    if (route !== localOrigin + '/#/chat/' + thread ||
      url !== api + '/api/agent/conversations/' + thread + '/messages') return send(url, init)
    return forward(api, original, session, ui.ask, send, url, init,
      () => current(window) && window.webContents.mainFrame.url === route && login === original && session === manager)
  }
  return { preload, attach, send: wrapped, stop: reset }
}
