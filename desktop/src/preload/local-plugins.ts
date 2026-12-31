/// <reference lib="dom" />
/// <reference types="vite/client" />
import { ipcRenderer, type IpcRendererEvent } from 'electron'
import { createElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { receiveDiffViews } from '../renderer/src/document-diff/channel'
import diffStyles from '../renderer/src/document-diff/view.module.css?inline'
import { connectLocal, type PanelState } from '../renderer/src/local-plugins/client'
import { LocalPanel } from '../renderer/src/local-plugins/panel'
import controls from '@best/ui/controls.css?inline'
import feedback from '@best/workspace/feedback.css?inline'
import styles from '../renderer/src/local-plugins/styles.css?inline'

const roots = new WeakMap<HTMLElement, ShadowRoot>()
const trusted = () =>
  location.origin === 'https://best.invalid' &&
  location.pathname === '/' &&
  !location.search &&
  !location.hash.startsWith('#/login')

// The workbench supplies an empty mount only. Keep the protocol, replies,
// component tree and result text in this isolated world and closed shadow.
function openPanel(container: HTMLElement, kind: 'tasks' | 'directory') {
  const shadow = roots.get(container) ?? container.attachShadow({ mode: 'closed' })
  roots.set(container, shadow)
  const css = document.createElement('style')
  css.textContent = [controls, feedback, styles, diffStyles].join('\n')
  const content = document.createElement('div')
  content.className = 'mount'
  shadow.replaceChildren(css, content)
  const root = createRoot(content)
  let live = true
  let waiting = false
  let timer: number
  let client: ReturnType<typeof connectLocal> | undefined

  function render(state: PanelState) {
    if (!live) return
    flushSync(() =>
      root.render(
        createElement(LocalPanel, { kind, state, send: (action) => client?.request(action), reconnect: connect }),
      ),
    )
  }
  function connect() {
    if (!live || waiting || !trusted()) return
    client?.stop()
    client = undefined
    waiting = true
    render({})
    timer = window.setTimeout(() => {
      waiting = false
      render({ issue: 'stale', disconnected: true })
    }, 4000)
    ipcRenderer.send('best:local-connect')
  }
  function accept(event: IpcRendererEvent, value: unknown, ...extra: unknown[]) {
    if (
      !live ||
      !waiting ||
      !trusted() ||
      !container.isConnected ||
      event.ports.length !== 1 ||
      value !== null ||
      extra.length
    ) {
      for (const port of event.ports) port.close()
      return
    }
    waiting = false
    clearTimeout(timer)
    client = connectLocal(event.ports[0], render, (task) => {
      shadow.querySelector<HTMLButtonElement>('[data-view-task="' + task + '"]')?.focus({ preventScroll: true })
    })
  }
  // A command must originate in the isolated controls. Main independently
  // checks the action against the exact native gesture and current target.
  const guard = (e: Event) => {
    if (
      !e.isTrusted ||
      !live ||
      !trusted() ||
      !container.isConnected ||
      container.closest('[hidden],[inert],[aria-hidden="true"]')
    )
      e.stopImmediatePropagation()
  }
  shadow.addEventListener('click', guard, true)
  const detach = receiveDiffViews((host) => {
    if (client && live && trusted() && container.isConnected) return client.mount(host)
    queueMicrotask(() => host.back())
    return () => {}
  })
  ipcRenderer.on('best:local-port', accept)
  connect()
  return () => {
    live = false
    clearTimeout(timer)
    ipcRenderer.off('best:local-port', accept)
    shadow.removeEventListener('click', guard, true)
    detach()
    client?.stop()
    root.unmount()
    shadow.replaceChildren()
    if (container.isConnected && kind === 'directory') shadow.append('关闭本机任务面板后可继续管理应用。')
  }
}

export function attachLocalPlugins() {
  if (
    !process.isMainFrame ||
    !process.contextIsolated ||
    !process.sandboxed ||
    location.origin !== 'https://best.invalid' ||
    location.pathname !== '/' ||
    location.search
  )
    return

  let container: HTMLElement | undefined
  let dispose: (() => void) | undefined
  function reconcile() {
    const slots = trusted()
      ? [
          ...document.querySelectorAll<HTMLElement>(
            'main[aria-label="扩展中心"] [role="tabpanel"] [data-best-local="directory"], section[aria-label="任务面板"] > [data-best-local="tasks"]',
          ),
        ].filter((n) => !n.closest('[hidden],[inert],[aria-hidden="true"]'))
      : []
    const next =
      slots.find((n) => n.dataset.bestLocal === 'tasks') ?? slots.find((n) => n.dataset.bestLocal === 'directory')
    if (next === container) return
    dispose?.()
    container = next
    dispose = next ? openPanel(next, next.dataset.bestLocal === 'tasks' ? 'tasks' : 'directory') : undefined
  }
  // Ignore unrelated updates such as streamed chat text. The skills panel
  // can stay mounted while it is hidden behind another workspace.
  const includesSlot = (node: Node) =>
    node instanceof Element &&
    (node.hasAttribute('data-best-local') || node.querySelector('[data-best-local]') !== null)
  const watch = new MutationObserver((records) => {
    if (
      records.some((record) =>
        record.type === 'attributes'
          ? record.attributeName === 'data-best-local' || includesSlot(record.target)
          : [...record.addedNodes, ...record.removedNodes].some(includesSlot),
      )
    )
      reconcile()
  })
  watch.observe(document, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['hidden', 'inert', 'aria-hidden', 'data-best-local'],
  })
  window.addEventListener('hashchange', reconcile)
  window.addEventListener('popstate', reconcile)
  window.addEventListener(
    'pagehide',
    () => {
      watch.disconnect()
      window.removeEventListener('hashchange', reconcile)
      window.removeEventListener('popstate', reconcile)
      dispose?.()
    },
    { once: true },
  )
  reconcile()
}
