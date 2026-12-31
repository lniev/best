/// <reference lib="dom" />
import { contextBridge, ipcRenderer } from 'electron'
import type { TabWindowBridge } from '../shared/tab-window'

const channel = 'browser:tab-window'

if (process.isMainFrame && location.pathname === '/tab-window.html' && !location.search && !location.hash &&
  (location.origin === 'https://best.invalid' || /^http:\/\/127\.0\.0\.1:\d+$/.test(location.origin))) {
  const gesture = () => navigator.userActivation.isActive && document.hasFocus()
  // A captured pointer may outlive Chromium's transient activation. Bind
  // drag and release to one trusted pointer on this exact tab, with no
  // screen coordinates or drag payload supplied by the renderer.
  type Press = { id: string; pointer: number; x: number; y: number; moved: boolean; dragging: boolean }
  let press: Press | undefined
  let release: Press | undefined
  function tab(target: EventTarget | null) {
    return target instanceof Element
      ? target.closest<HTMLElement>('[role="tab"][data-browser-tab-id]')?.dataset.browserTabId
      : undefined
  }
  function cancel() {
    const held = press ?? release
    press = release = undefined
    if (held?.dragging) ipcRenderer.send(channel, 'cancel', held.id, false)
  }
  window.addEventListener('pointerdown', event => {
    if (!event.isTrusted || !event.isPrimary) return
    cancel()
    const id = event.button === 0 && document.hasFocus() && tab(event.target)
    if (id) press = {
      id, pointer: event.pointerId, x: event.clientX, y: event.clientY, moved: false, dragging: false,
    }
  }, true)
  window.addEventListener('pointermove', event => {
    if (event.isTrusted && press && event.pointerId === press.pointer &&
      Math.hypot(event.clientX - press.x, event.clientY - press.y) >= 5) press.moved = true
  }, true)
  window.addEventListener('pointerup', event => {
    if (!event.isTrusted || !press || event.pointerId !== press.pointer) return
    if (!press.dragging || event.button !== 0 || tab(event.target) !== press.id) return cancel()
    const held = release = press
    press = undefined
    setTimeout(() => { if (release === held) cancel() }, 0)
  }, true)
  for (const type of ['pointercancel', 'lostpointercapture'] as const)
    window.addEventListener(type, event => {
      if (event.isTrusted && press?.pointer === event.pointerId) cancel()
    }, true)
  window.addEventListener('keydown', event => {
    if (event.isTrusted && event.key === 'Escape') cancel()
  }, true)
  window.addEventListener('blur', cancel)

  async function request(...args: unknown[]) {
    const reply = await ipcRenderer.invoke(channel, ...args)
    if (reply?.error) throw new Error(reply.error)
    if (!reply?.result) throw new Error('网页窗口已关闭')
    return reply.result
  }
  const bridge: TabWindowBridge = {
    start: () => request('start'),
    ready: () => ipcRenderer.send(channel, 'ready'),
    onTabs(callback) {
      const emit = (_event: Electron.IpcRendererEvent, state: Parameters<typeof callback>[0]) => callback(state)
      ipcRenderer.on(channel + ':tabs', emit)
      return () => ipcRenderer.removeListener(channel + ':tabs', emit)
    },
    browser: command => request(command, gesture()),
    onBrowser(callback, pageId) {
      const emit = (_event: Electron.IpcRendererEvent, state: Parameters<typeof callback>[0]) => {
        if (state.pageId === pageId) callback(state)
      }
      ipcRenderer.on(channel + ':browser', emit)
      return () => ipcRenderer.removeListener(channel + ':browser', emit)
    },
    action(op, pageId) {
      if (op === 'drag') {
        if (!press || press.dragging || !press.moved || press.id !== pageId || !document.hasFocus()) return
        press.dragging = true
        ipcRenderer.send(channel, op, pageId, true)
      } else if (op === 'drop') {
        if (!release || release.id !== pageId) return
        release = undefined
        ipcRenderer.send(channel, op, pageId, true)
      } else if (op === 'cancel') cancel()
      else ipcRenderer.send(channel, op, pageId, gesture())
    },
  }
  contextBridge.exposeInMainWorld('everonTab', bridge)
}
