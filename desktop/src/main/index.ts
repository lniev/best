import { app, BrowserWindow, Menu, nativeTheme, net, session } from 'electron'
import { join } from 'node:path'
import { createLocalDesktop } from './local-plugins'
import { createDesktopTasks } from './plugin-tasks'
import { attachPlugins } from './plugins'
import { exclusivePluginPost, plugins } from './plugins/routes'
import { serveApi } from './api'
import { captionOptions, syncCaptionTheme } from './caption'
import { desktopConfig } from './config'
import { allowRequest, serveRenderer } from './renderer'
import { previewTarget, servePreview } from './visualization'
import { visualizationOrigin } from '../shared/visualizations'
import { RendererRequests } from './requests'
import { createDesktopHost, type DesktopHost } from './local-host'
import { createAgents } from './agent'
import { localToolsAvailable } from './projects/access'
import { configureProfilePaths } from './profile-paths'

const productName = 'Everon'

// macOS selects this app's existing secure storage during Electron startup.
// Restore the public name before creating any UI, including the default app menu.
if (process.platform === 'darwin') {
  app.setName('Best')
  app.once('ready', () => {
    app.setName(productName)
    const menu = Menu.getApplicationMenu()
    if (menu?.items[0]?.role?.toLowerCase() === 'appmenu' && menu.items[0].label !== productName) {
      Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, ...menu.items.slice(1)]))
    }
  })
}

function windowIcon() {
  const root = app.isPackaged && process.resourcesPath ? process.resourcesPath : join(__dirname, '../..')
  if (process.platform === 'darwin') {
    // The packaged app uses its bundle icon. Electron itself owns the Dock tile in development.
    if (!app.isPackaged) app.dock?.setIcon(join(root, 'build/dock.png'))
    return undefined
  }
  return join(root, process.platform === 'win32' ? 'build/icon.ico' : 'build/icon.png')
}

function start() {
  const config = desktopConfig(app.isPackaged || !import.meta.env.DEV, process.env)
  const icon = windowIcon()
  const { origin, development, partition } = config
  const renderer = session.fromPartition(partition, { cache: false })
  const backend = session.fromPartition(partition + '-api', { cache: false })
  const requests = new RendererRequests()
  const send: DesktopHost['send'] = (url, init) => backend.fetch(url, init)
  const host = createDesktopHost(config, send)
  const agents = createAgents(origin, config.api)
  const tasks = createDesktopTasks(config, send, { hostCall: agents.pluginHost })
  const local = createLocalDesktop(config)
  let observe: ReturnType<typeof attachPlugins> | undefined
  if (process.platform === 'darwin' || process.platform === 'win32') {
    renderer.registerPreloadScript({
      type: 'frame', filePath: join(__dirname, '../preload/caption.js'), includeGlobs: [origin + '/*'],
    })
  }
  renderer.registerPreloadScript({
    type: 'frame', filePath: join(__dirname, '../preload/agent.js'), includeGlobs: [origin + '/*'],
  })
  if (config.api) {
    renderer.registerPreloadScript({
      type: 'frame', filePath: join(__dirname, '../preload/plugins.js'), includeGlobs: [origin + '/*'],
    })
  }
  let quitting = false
  let window: BrowserWindow | null = null

  app.on('before-quit', event => {
    event.preventDefault()
    if (quitting) return
    quitting = true
    requests.cancelAll()
    void Promise.allSettled([agents.stop(), local.stop(), host?.stop(), tasks?.stop()]).then(results => {
      if (results.some(result => result.status === 'rejected')) throw new Error()
    }).then(() => app.exit(0), () => {
      console.error('本机服务清理失败')
      app.exit(1)
    })
  })

  renderer.setPermissionCheckHandler(() => false)
  renderer.setPermissionRequestHandler((_contents, _permission, reply) => reply(false))
  renderer.on('will-download', (event) => event.preventDefault())
  renderer.webRequest.onBeforeRequest((details, reply) => {
    const url = new URL(details.url)
    const trusted = !quitting && !!window && !window.isDestroyed() &&
      details.webContentsId === window.webContents.id &&
      (!url.pathname.startsWith('/api/') || details.frame === window.webContents.mainFrame) &&
      allowRequest(config, url, details.resourceType)
    if (trusted && url.pathname.startsWith('/api/')) {
      const sensitive = details.method === 'POST' &&
        (url.pathname.startsWith('/api/auth/') || (!!host && url.pathname.endsWith('/messages')) ||
          exclusivePluginPost(url.pathname))
      if (!requests.begin(details, sensitive)) return reply({ cancel: true })
    }
    reply({ cancel: !trusted })
  })
  renderer.webRequest.onCompleted(({ id }) => requests.finish(id, false))
  renderer.webRequest.onErrorOccurred(({ id }) => requests.finish(id, true))

  const preview = (request: Request) => servePreview(request, origin, agents.visualization)
  if (development) renderer.protocol.handle('https', preview)
  renderer.protocol.handle(development ? 'http' : 'https', async (request) => {
    try {
      const url = new URL(request.url)
      if (url.origin === visualizationOrigin) return preview(request)
      const path = url.pathname
      if (path.startsWith('/api/')) {
        const canonical = request.url === origin + path
        const useHost = host && (path.startsWith('/api/auth/') ||
          (canonical && /^application\/json(;|$)/i.test(request.headers.get('content-type') ?? '')))
        const tracked = path.startsWith('/api/auth/') || path.startsWith(plugins)
        if (tracked && !canonical) return Response.error()
        const forward = useHost ? host.send : send
        return await serveApi(request, config, tracked && observe ? observe(forward) : forward, requests.claim(request))
      }
      return await serveRenderer(request, config, (url) => net.fetch(url))
    } catch {
      // A blocked redirect or unreachable backend must fail fetch without
      // logging sensitive request details or replacing the local document.
      return Response.error()
    }
  })

  function openWindow() {
    if (window) {
      if (window.isMinimized()) window.restore()
      window.focus()
      return
    }
    window = new BrowserWindow({
      icon,
      width: 1200,
      height: 800,
      minWidth: 640,
      minHeight: 480,
      title: productName,
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#1a1b1d' : '#ffffff',
      ...captionOptions(process.platform, nativeTheme.shouldUseDarkColors),
      webPreferences: {
        session: renderer,
        additionalArguments: localToolsAvailable ? ['--best-project-files'] : [],
        ...(host && { preload: host.preload }),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        webviewTag: false,
        devTools: development,
      },
    })
    const contents = window.webContents
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    syncCaptionTheme(window, origin)
    host?.attach(window)
    agents.attach(window)
    contents.ipc.handle('agent:startup', async (event, ...args) => {
      if (!config.api || args.length || event.sender !== contents ||
          event.senderFrame !== contents.mainFrame ||
          !contents.mainFrame.url.startsWith(origin + '/')) return 'offline'
      // A fresh install needs no network round trip. Only the normal refresh
      // endpoint can turn an existing HttpOnly cookie into an account session.
      const cookies = await backend.cookies.get({
        url: config.api + '/api/auth/refresh', name: 'best_refresh',
      })
      return cookies.length ? 'restore' : 'local'
    })
    if (config.api) {
      const binding = local.attach(window, tasks)
      const forward = attachPlugins(window, config, process.env, binding.bridge)
      observe = send => {
        const dispatch = binding.observe(forward(send))
        return agents.observe(dispatch)
      }
    }
    contents.on('will-frame-navigate', (event) => {
      const url = URL.parse(event.url)
      if (url && !event.isMainFrame && event.frame?.parent === contents.mainFrame && previewTarget(url)) return
      event.preventDefault()
    })
    contents.on('will-redirect', (event) => event.preventDefault())
    contents.on('will-attach-webview', (event) => event.preventDefault())
    window.on('closed', () => {
      requests.cancelAll()
      observe = undefined
      window = null
    })
    void window.loadURL(origin + '/').catch(() => {
      console.error('无法加载 Everon 本地页面')
    })
  }

  openWindow()
  app.on('activate', openWindow)
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

async function launch() {
  configureProfilePaths(app)
  await app.whenReady()
  start()
}

void launch().catch(() => {
  console.error('Everon 桌面应用启动失败')
  app.quit()
})
