/// <reference lib="dom" />
import { contextBridge, ipcRenderer } from 'electron'
import { createAppViews } from './app-view'
import { attachLocalPlugins } from './local-plugins'
import type { TaskBridge } from '../shared/plugin-tasks'
import type { PluginBridge } from '../shared/plugins'

attachLocalPlugins()

// Registered only in the Best renderer session. Main-world callers cannot
// supply rectangles, URLs, callbacks into Electron or synthetic activations.
function visibleBounds(slot?: 'sidebar' | 'panel', expected?: HTMLElement) {
  const selector = slot ? '[data-plugin-task-viewport="' + slot + '"]' : ':not([data-plugin-task-viewport])'
  const containers = document.querySelectorAll<HTMLElement>('[data-plugin-container]' + selector)
  const container = containers[0]
  const workspace = container?.closest('[data-plugin-workspace]')
  const toolbar = workspace?.querySelector('[data-plugin-toolbar]')
  if (containers.length !== 1 || (slot && container !== expected) ||
    (slot !== 'panel' && (!workspace || !toolbar)) || document.visibilityState !== 'visible' ||
    container.dataset.obscured === 'true' || container.closest('[inert], [aria-hidden="true"]') ||
    document.querySelector('dialog[open], [aria-modal="true"]:not([hidden]), [role="menu"]:not([hidden])') ||
    !container.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return null
  const box = container.getBoundingClientRect()
  const area = (workspace ?? container).getBoundingClientRect()
  const bar = toolbar?.getBoundingClientRect()
  const x = Math.ceil(box.left)
  const y = Math.ceil(box.top)
  const right = Math.floor(box.right)
  const bottom = Math.floor(box.bottom)
  if ((bar && (bar.height <= 0 || y < bar.bottom)) || x < Math.max(0, area.left) ||
    y < Math.max(0, area.top) || right > Math.min(innerWidth, area.right) ||
    bottom > Math.min(innerHeight, area.bottom) || x >= right || y >= bottom) return null
  for (const left of [x, (x + right) / 2, right - 1]) {
    for (const top of [y, (y + bottom) / 2, bottom - 1]) {
      if (document.elementFromPoint(left, top) !== container) return null
    }
  }
  return [x, y, right, bottom]
}

if (process.isMainFrame && (location.origin === 'https://best.invalid' ||
  /^http:\/\/127\.0\.0\.1:\d+$/.test(location.origin))) {
  const apps = createAppViews(() => visibleBounds())
  let current: { key: string, notify: Parameters<PluginBridge['open']>[4] } | undefined
  let last = ''
  let sent = 0
  let frame = 0
  function layout() {
    if (!current) return
    const bounds = visibleBounds()
    const value = JSON.stringify(bounds)
    if (last !== value || performance.now() - sent > 500) {
      ipcRenderer.send('plugin:bounds', current.key, bounds)
      last = value
      sent = performance.now()
    }
  }
  function tick() {
    if (!current) return
    layout()
    frame = requestAnimationFrame(tick)
  }
  const changes = new MutationObserver(layout)
  document.addEventListener('visibilitychange', layout)
  window.addEventListener('click', event => {
    if (!current || !event.isTrusted || !navigator.userActivation.isActive ||
      !document.hasFocus() || !(event.target instanceof Element) ||
      !event.target.closest('[data-plugin-workspace] button[data-plugin-external]:enabled')) return
    ipcRenderer.send('plugin:gesture', current.key)
  }, true)
  ipcRenderer.on('plugin:event', (_event, key, status) => {
    if (current && current.key === key) current.notify(status)
  })
  function close(key: string) {
    if (apps?.close(key)) return
    if (current?.key !== key) return
    current = undefined
    changes.disconnect()
    cancelAnimationFrame(frame)
    ipcRenderer.send('plugin:close', key)
  }
  function watch(key: string, notify: Parameters<PluginBridge['openPackage']>[2], start: () => void) {
    apps?.stop()
    if (current) close(current.key)
    current = { key, notify }
    last = ''
    start()
    changes.observe(document, { attributes: true, childList: true, subtree: true })
    tick()
  }
  const bridge: PluginBridge = {
    open(key, id, version, user, notify) {
      watch(key, notify, () => ipcRenderer.send('plugin:open', key, id, version, user))
    },
    openPackage(key, target, notify) {
      const { userId, installationId, version, revisionId, viewId, packageDigest } = target
      watch(key, notify, () => ipcRenderer.send('plugin:package', key, {
        userId, installationId, version, revisionId, viewId, packageDigest,
      }))
    },
    ...(apps && {
      openApp(key, target, notify) {
        if (current) close(current.key)
        apps.open(key, target, notify)
      },
      endAppRead(key) { apps.endRead(key) },
    } satisfies Pick<PluginBridge, 'openApp' | 'endAppRead'>),
    close,
    focus(key) { if (!apps?.focus(key)) ipcRenderer.send('plugin:focus', key) },
    async external(key) {
      if (current?.key !== key || !document.hasFocus() || !navigator.userActivation.isActive || !visibleBounds())
        return false
      return ipcRenderer.invoke('plugin:external', key)
    },
    cancel(key) { ipcRenderer.send('plugin:cancel', key) },
  }
  contextBridge.exposeInMainWorld('bestPlugins', bridge)
}

// Separate from the static surface. A panel may temporarily obscure a sidebar.
// Never let the main world supply coordinates or use the task bridge in a child.
if (process.isMainFrame && (location.origin === 'https://best.invalid' ||
  /^http:\/\/127\.0\.0\.1:\d+$/.test(location.origin))) {
  type TaskPage = {
    notify: Parameters<TaskBridge['open']>[2]
    slot: 'sidebar' | 'panel'
    container: HTMLElement
    last: string
    sent: number
  }
  const pages = new Map<string, TaskPage>()
  let frame = 0
  function layout() {
    for (const [key, page] of pages) {
      const bounds = visibleBounds(page.slot, page.container)
      const value = JSON.stringify(bounds)
      if (page.last !== value || performance.now() - page.sent > 500) {
        ipcRenderer.send('plugin-task:bounds', key, bounds)
        page.last = value
        page.sent = performance.now()
      }
    }
  }
  function tick() {
    layout()
    if (pages.size) frame = requestAnimationFrame(tick)
  }
  const observer = new MutationObserver(layout)
  document.addEventListener('visibilitychange', layout)
  function close(key: string) {
    if (!pages.delete(key)) return
    ipcRenderer.send('plugin-task:close', key)
    if (!pages.size) {
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
  }
  ipcRenderer.on('plugin-task:event', (_, key, status) => {
    const page = pages.get(key)
    if (!page) return
    if (status !== 'displayed' && status !== 'return') close(key)
    page.notify(status)
  })
  const tasks: TaskBridge = {
    request: (key, request) => ipcRenderer.invoke('plugin-task:request', key, request),
    cancel: key => ipcRenderer.send('plugin-task:cancel', key),
    suspend: () => ipcRenderer.send('plugin-task:suspend'),
    revoke: id => ipcRenderer.send('plugin-task:revoke', id),
    watch(changed) {
      const listener = () => changed()
      ipcRenderer.on('plugin-task:changed', listener)
      return () => { ipcRenderer.off('plugin-task:changed', listener) }
    },
    open(key, intent, notify) {
      const slot = intent.kind === 'sidebar' ? 'sidebar' : 'panel'
      const containers = document.querySelectorAll<HTMLElement>(
        '[data-plugin-container][data-plugin-task-viewport="' + slot + '"]',
      )
      if (containers.length !== 1 || pages.has(key)) return notify('blocked')
      for (const [id, page] of pages) if (page.slot === slot) close(id)
      pages.set(key, { notify, slot, container: containers[0], last: '', sent: 0 })
      ipcRenderer.send('plugin-task:open', key, intent)
      if (pages.size === 1) {
        observer.observe(document, { attributes: true, childList: true, subtree: true })
        tick()
      } else layout()
    },
    close,
    focus(key) { if (pages.has(key)) ipcRenderer.send('plugin-task:focus', key) },
  }
  contextBridge.exposeInMainWorld('bestPluginTasks', tasks)
}
