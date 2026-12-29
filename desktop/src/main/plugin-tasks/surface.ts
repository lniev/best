import { randomUUID } from 'node:crypto'
import { createPluginRuntime, PLUGIN_RUNTIME_TIMEOUT_MS, type PackageTarget } from '@best/workspace/plugin-runtime'
import type { PluginTaskIntent, PluginTaskPlatform, PluginTaskView } from '@best/workspace/plugin-task-host'
import { TaskError } from '@best/workspace/plugin-tasks'
import { check } from '../device/channel'
import { createWorkspaceBrowser, splitRect, type WorkspaceBrowser } from '../plugins/workspace-browser'
import { createPage, createSdkPage, type PluginPage } from '../plugins/view'
import type { PageEvent } from '../../shared/plugins'
import type { TaskLogin } from './index'

type Page = {
  target: PackageTarget
  binding?: PluginTaskView
  native?: PluginPage
  browser?: WorkspaceBrowser
  busy?: boolean
  timer?: NodeJS.Timeout
  closed?: boolean
  instance?: string
  abandon?: () => void
}

export function taskSurface(
  owner: Electron.BrowserWindow,
  login: TaskLogin,
  intent: PluginTaskIntent,
  current: () => boolean,
  notify: (status: PageEvent) => void,
) {
  const controller = new AbortController()
  const { signal } = controller
  let page: Page | undefined
  let pending: Page | undefined
  let rect: Electron.Rectangle | null = null
  let pulse: NodeJS.Timeout | undefined
  let obscured = false

  function destroy(p?: Page) {
    if (!p || p.closed) return
    p.closed = true
    clearTimeout(p.timer)
    p.abandon?.()
    p.binding?.close()
    p.browser?.close()
    p.native?.close()
  }

  function close(reason?: PageEvent) {
    if (signal.aborted) return
    controller.abort()
    clearTimeout(pulse)
    destroy(page)
    destroy(pending)
    if (reason) notify(reason)
  }

  function live(p: Page) {
    return (
      !signal.aborted &&
      !p.closed &&
      (p === page || p === pending) &&
      !p.binding?.signal.aborted &&
      current() &&
      login.current(p.target)
    )
  }

  function layout() {
    const hidden = obscured || signal.aborted || !rect
    const split = rect && !hidden && page?.browser ? splitRect(rect) : undefined
    page?.native?.bounds(hidden ? null : split ? split[0] : rect)
    for (const p of [page, pending]) {
      if (!p?.browser) continue
      p.browser.bounds(hidden || p !== page ? null : split ? split[1] : null)
    }
  }

  function ensureBrowser(p: Page) {
    p.browser ??= createWorkspaceBrowser(owner, {
      live: () => live(p) && p === page && !!rect && !obscured,
      apiOrigins: () => (login.api ? [login.api] : []),
    })
    return p.browser
  }

  // 仅当前可见的 SDK surface 可以访问自己的临时浏览器，绝不跨 view。
  async function browser(url?: string): Promise<string> {
    const p = page
    if (!p || p.closed || signal.aborted || obscured || !rect) {
      throw new TaskError('NOT_READY')
    }
    if (!p.binding || !p.native || !p.instance || p.binding.signal.aborted || !live(p) || current() === false) {
      throw new TaskError('DENIED')
    }
    if ((url === undefined && !p.browser) || p.busy) throw new TaskError('NOT_READY')
    const life = p.binding.signal
    p.busy = true
    try {
      if (url === undefined) return await p.browser!.read(life)
      const view = ensureBrowser(p)
      try {
        await view.open(url, life)
      } catch (error) {
        if (p.browser === view) {
          try {
            view.close()
          } catch {}
          p.browser = undefined
          layout()
        }
        throw error
      }
      layout()
      return '已打开'
    } catch (error) {
      if (error instanceof TaskError) throw error
      const code = error instanceof Error && error.message === 'DENIED' ? 'DENIED' : 'NOT_READY'
      throw new TaskError(code)
    } finally {
      p.busy = false
    }
  }

  // Keep the source alive through U's final authorization check and T's reply.
  // A failed destination never receives the source's channel or chat origin.
  async function build(p: Page) {
    const { target, binding } = p
    const life = binding?.signal ?? signal
    const resources = await login.resources(target, life)
    check(live(p))
    const runtime = await createPluginRuntime({ target, resources, signal: life })
    check(live(p) && !!runtime.sdk === !!binding)
    return new Promise<boolean>((resolve, reject) => {
      p.instance = runtime.instanceId
      p.abandon = () => resolve(false)
      let shown = false
      function status(event: PageEvent) {
        if (p.closed || signal.aborted) return resolve(false)
        if (event === 'return') {
          if (page === p && live(p)) notify(event)
          return
        }
        clearTimeout(p.timer)
        if (event === 'displayed' && live(p)) {
          shown = true
          if (p === page) {
            layout()
            notify(event)
          }
          return resolve(true)
        }
        if (page === p) close(event === 'displayed' ? 'expired' : event)
        else destroy(p)
        resolve(false)
      }
      const openView: PluginTaskPlatform['openView'] = async (next, channel, prepareNext) => {
        if (!shown || !live(p) || page !== p || pending || channel.aborted || !rect || obscured) return false
        const ticket = await prepareNext?.()
        const child: Page = (pending = { target: ticket?.target ?? next, binding: ticket })
        const cancel = () => destroy(child)
        channel.addEventListener('abort', cancel, { once: true })
        try {
          if (!live(p) || channel.aborted || !(await build(child)) || !live(child) || !live(p)) {
            destroy(child)
            return false
          }
          setImmediate(() => {
            if (pending !== child || !live(child) || !live(p) || channel.aborted) {
              destroy(child)
            } else {
              page = child
              destroy(p)
              layout()
            }
            if (pending === child) pending = undefined
          })
          return true
        } catch {
          destroy(child)
          return false
        } finally {
          channel.removeEventListener('abort', cancel)
          if (child.closed && pending === child) pending = undefined
        }
      }
      p.timer = setTimeout(() => status('timeout'), PLUGIN_RUNTIME_TIMEOUT_MS)
      try {
        p.native = binding
          ? createSdkPage(
              owner,
              runtime,
              binding,
              {
                current: () => live(p),
                context: () => ({ locale: 'zh-CN', theme: 'light', platform: 'desktop' }),
                openView,
              },
              status,
            )
          : createPage(
              owner,
              'https://' + randomUUID() + '.invalid/',
              {
                status: 'ok',
                bytes: new TextEncoder().encode(runtime.html),
                policy: runtime.desktopPolicy,
              },
              status,
              runtime.instanceId,
            )
        if (p.closed || signal.aborted) p.native.close()
        else p.native.bounds(p === page && !obscured ? rect : null)
      } catch (error) {
        clearTimeout(p.timer)
        reject(error)
      }
    })
  }

  async function start() {
    try {
      const host = await login.ready()
      if (!host || !current() || signal.aborted) return close('unsupported')
      const binding = await host.prepare(intent, signal)
      page = { binding, target: binding.target }
      if (!live(page)) return close('expired')
      await build(page)
    } catch {
      close('denied')
    }
  }
  return {
    start,
    close,
    browser,
    current: () => !signal.aborted && current() && (!page || live(page)),
    matches: (instance: string) =>
      !!page && page.instance === instance && !!rect && !obscured && live(page) && !!page.binding,
    target: () => page?.target,
    focus() {
      if (page && live(page) && !obscured && rect) page.native?.focus()
    },
    obscure(value: boolean) {
      obscured = value
      layout()
    },
    bounds(next: Electron.Rectangle | null) {
      clearTimeout(pulse)
      rect = next
      layout()
      if (rect)
        pulse = setTimeout(() => {
          rect = null
          layout()
        }, 1500)
    },
  }
}
