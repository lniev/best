import { randomUUID } from 'node:crypto'
import { createPluginRuntime, PLUGIN_RUNTIME_TIMEOUT_MS } from '@best/workspace/plugin-runtime'
import { powerMonitor, shell } from 'electron'
import type { DesktopTasks } from '../plugin-tasks'
import { attachTaskWindow } from '../plugin-tasks/window'
import { uuid } from '../device/channel'
import type { DesktopConfig } from '../config'
import type { Send } from '../local-host/messages'
import type { PageEvent } from '../../shared/plugins'
import { PluginAuthority, leaseMs, sameTarget, type Grant } from './authority'
import { attachAppWindow } from './app-window'
import { fetchDocument } from './document'
import { pluginPolicy } from './policy'
import { createPage, type PluginPage } from './view'

type Active = {
  key: string
  target: Grant['target']
  started: number
  lease: number
  frame: Electron.WebFrameMain
  loading: AbortController
  status: PageEvent
  page?: PluginPage
  rect: Electron.Rectangle | null
  gesture?: { at: number, position: number }
  external?: AbortController
}

export function bounds(value: unknown, size: number[], zoom: number) {
  if (!Array.isArray(value) || value.length !== 4 || !value.every(Number.isSafeInteger) ||
    !Number.isFinite(zoom) || zoom <= 0) return null
  const [x, y, right, bottom] = value.map((n, i) => i < 2 ? Math.ceil(n * zoom) : Math.floor(n * zoom))
  if (x < 0 || y <= 0 || right <= x || bottom <= y || right > size[0] || bottom > size[1]) return null
  return { x, y, width: right - x, height: bottom - y }
}

export function attachPlugins(owner: Electron.BrowserWindow, config: DesktopConfig, env: NodeJS.ProcessEnv, tasks?: DesktopTasks) {
  const wc = owner.webContents
  const policy = pluginPolicy(config, env)
  let active: Active | undefined
  let input = -Infinity
  let deadline: NodeJS.Timeout | undefined
  let layoutTimer: NodeJS.Timeout | undefined
  let loadTimer: NodeJS.Timeout | undefined

  function trusted() {
    if (owner.isDestroyed() || wc.isDestroyed() || wc.mainFrame.detached) return false
    const url = wc.mainFrame.url
    return url === config.origin + '/' || url.startsWith(config.origin + '/#')
  }
  function foreground() {
    return trusted() && !wc.mainFrame.url.startsWith(config.origin + '/#/login') &&
      owner.isVisible() && owner.isFocused() && !owner.isMinimized()
  }
  function current(view: Active) {
    return active === view && foreground() && wc.mainFrame === view.frame && authority.signedIn &&
      Date.now() >= view.started && Date.now() < view.lease
  }
  function close(reason?: PageEvent) {
    const view = active
    active = undefined
    input = -Infinity
    clearTimeout(deadline)
    clearTimeout(layoutTimer)
    clearTimeout(loadTimer)
    if (!view) return
    view.external?.abort()
    view.loading.abort()
    view.page?.close()
    if (reason && trusted() && wc.mainFrame === view.frame) wc.send('plugin:event', view.key, reason)
  }
  function expire() {
    expireApp()
    authority.discard()
    close('expired')
  }
  function renew(started: number) {
    if (!active) return
    active.lease = started + leaseMs
    if (!current(active)) return expire()
    clearTimeout(deadline)
    deadline = setTimeout(expire, active.lease - Date.now())
  }
  const authority = new PluginAuthority(config.api!, expire, (matches, started, urlOnly) => {
    if (!active || urlOnly && !('binding' in active.target)) return
    if (!matches(active.target) || !current(active)) return close('expired')
    if (started !== undefined && started + leaseMs > active.lease) renew(started)
  }, tasks)
  const expireApp = attachAppWindow(owner, config, authority, foreground,
    value => bounds(value, owner.getContentSize(), wc.getZoomFactor()), () => {
      close('expired')
      authority.discard()
    })
  function notify(view: Active, status: PageEvent) {
    if (active !== view) return
    if (!current(view)) return expire()
    if (!('binding' in view.target) && status !== 'displayed' && status !== 'return') return close(status)
    if (status === 'blocked' || status === 'failed' || status === 'expired') return close(status)
    if (status !== 'return') {
      clearTimeout(loadTimer)
      view.status = status
      if (status !== 'displayed') {
        view.loading.abort()
        view.page?.close()
        view.page = undefined
      }
    }
    wc.send('plugin:event', view.key, status)
  }
  async function load(view: Active, grant: Grant) {
    const { signal } = view.loading
    try {
      if (grant.kind === 'package') {
        const { target, resources } = grant
        const doc = await createPluginRuntime({ target, resources, signal })
        if (signal.aborted || !current(view)) return
        if (doc.sdk) return close('blocked')
        view.page = createPage(owner, 'https://' + randomUUID() + '.invalid/', {
          status: 'ok', bytes: new TextEncoder().encode(doc.html), policy: doc.desktopPolicy,
        }, status => notify(view, status), doc.instanceId)
        view.page.bounds(view.rect)
        return
      }
      const { url } = grant.target.binding
      const address = await policy.resolve(url, signal)
      if (signal.aborted || !current(view)) return
      const digest = policy.embeds.get(url)
      if (!digest) return notify(view, 'unsupported')
      const doc = await fetchDocument(url, address, digest, signal)
      if (signal.aborted || !current(view)) return
      if (doc.status !== 'ok') return notify(view, doc.status)
      view.page = createPage(owner, url, doc, status => notify(view, status))
      view.page.bounds(view.rect)
    } catch {
      if (!signal.aborted) notify(view, 'blocked')
    }
  }
  const caller = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) =>
    trusted() && event.sender === wc && event.senderFrame === wc.mainFrame
  function open(key: string, grant?: Grant) {
    expireApp()
    close()
    if (!grant || !foreground()) return wc.send('plugin:event', key, 'expired')
    const view: Active = {
      target: grant.target, started: grant.started, frame: wc.mainFrame, key,
      loading: new AbortController(), status: 'loading', rect: null, lease: grant.started + leaseMs,
    }
    active = view
    renew(grant.started)
    if (!current(view)) return
    loadTimer = setTimeout(() => notify(view, 'timeout'), PLUGIN_RUNTIME_TIMEOUT_MS)
    void load(view, grant)
  }
  wc.ipc.on('plugin:open', (event, key, id, version, user, ...extra) => {
    if (!caller(event) || !uuid(key) || extra.length) return
    open(key, authority.take(id, version, user))
  })
  wc.ipc.on('plugin:package', (event, key, target, ...extra) => {
    if (!caller(event) || !uuid(key) || extra.length) return
    open(key, authority.takePackage(target))
  })
  wc.ipc.on('plugin:close', (event, key) => {
    if (caller(event) && active?.key === key) close()
  })
  wc.ipc.on('plugin:focus', (event, key) => {
    if (caller(event) && active && active.key === key && current(active)) active.page?.focus()
  })
  function hide() {
    if (!active) return
    active.rect = null
    active.gesture = undefined
    active.external?.abort()
    active.page?.bounds(null)
  }
  wc.ipc.on('plugin:bounds', (event, key, rect) => {
    if (!caller(event) || !active || active.key !== key) return
    if (!current(active)) return expire()
    active.rect = bounds(rect, owner.getContentSize(), wc.getZoomFactor())
    if (active.rect) active.page?.bounds(active.rect)
    else hide()
    clearTimeout(layoutTimer)
    // Layout pulses can hide the native surface, never renew its authorization.
    layoutTimer = setTimeout(hide, 1500)
  })
  wc.on('before-input-event', (_, key) => {
    if (key.type === 'keyDown' && !key.isAutoRepeat && ['Enter', ' '].includes(key.key)) input = performance.now()
  })
  wc.on('before-mouse-event', (_, mouse) => {
    if (mouse.type === 'mouseUp' && mouse.button === 'left') input = performance.now()
  })
  wc.ipc.on('plugin:gesture', (event, key) => {
    if (!caller(event) || !active || !('binding' in active.target) || !active.rect || active.key !== key ||
      !current(active) || performance.now() - input > 1500 || active.status === 'loading') return
    input = -Infinity
    active.gesture = { at: performance.now(), position: authority.position }
  })
  wc.ipc.on('plugin:cancel', (event, key) => {
    if (!caller(event) || !active || active.key !== key) return
    active.gesture = undefined
    active.external?.abort()
  })
  wc.ipc.handle('plugin:external', async (event, key, ...extra) => {
    const view = active
    if (!caller(event) || !view || !('binding' in view.target) || !view.rect || view.key !== key ||
      extra.length || !current(view) || !view.gesture || view.external) return false
    const gesture = view.gesture
    view.gesture = undefined
    const target = view.target
    const grant = authority.take(target.installationId, target.version, target.userId)
    if (!grant || grant.sequence <= gesture.position || !sameTarget(grant.target, target) ||
      performance.now() - gesture.at > 5000) return false
    const controller = new AbortController()
    view.external = controller
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
      try {
        await policy.resolve(target.binding.url, signal)
      } catch {
        if (!controller.signal.aborted) notify(view, 'blocked')
        return false
      }
      if (signal.aborted || !current(view) || performance.now() - gesture.at > 5000) return false
      await shell.openExternal(target.binding.url)
      return true
    } catch { return false }
    finally { view.external = undefined }
  })

  const resetTasks = tasks && attachTaskWindow(owner, config.origin, tasks, caller,
    () => trusted() && authority.signedIn, value => bounds(value, owner.getContentSize(), wc.getZoomFactor()))
  function secure() {
    resetTasks?.()
    expire()
  }
  owner.on('resize', hide)
  owner.on('resize', expireApp)
  owner.on('blur', expire)
  owner.on('hide', expire)
  owner.on('minimize', expire)
  powerMonitor.on('suspend', secure)
  powerMonitor.on('lock-screen', secure)
  wc.on('did-start-navigation', event => {
    if (event.isMainFrame) expireApp()
    if (event.isMainFrame && (!event.isSameDocument || event.url.startsWith(config.origin + '/#/login')))
      authority.reset()
  })
  wc.on('render-process-gone', () => authority.reset())
  wc.on('unresponsive', expire)
  owner.once('closed', () => {
    powerMonitor.off('suspend', secure)
    powerMonitor.off('lock-screen', secure)
    authority.reset()
  })
  return (send: Send): Send => async (url, init) => {
    if (!trusted() || (url.endsWith('/resources') && !foreground())) return Response.error()
    return authority.forward(send, url, init)
  }
}
