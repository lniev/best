import { join } from 'node:path'
import type { PluginTaskApproval } from '@best/workspace/plugin-task-host'
import type { DesktopTasks, TaskLogin } from './index'
import type { TaskReply } from '../../shared/plugin-tasks'
import { check, uuid } from '../device/channel'
import { prompts } from '../local-host/prompt'
import { intent, request } from './requests'
import { taskSurface } from './surface'

type Surface = ReturnType<typeof taskSurface>
type Caller = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => boolean

function question(action: PluginTaskApproval) {
  switch (action.kind) {
    case 'launch':
      return action.intent.kind === 'card'
        ? '从当前消息重新打开已关联的任务？这不会重新运行计算。'
        : 'anchor' in action.intent
          ? '从当前消息打开插件面板？支持任务卡的操作可关联这条消息。不会把消息内容交给插件。'
          : '打开插件视图？这次确认仅用于打开页面。'
    case 'call':
      return action.call.target === 'math.squares'
        ? '计算从 1 到 ' + action.call.input.count + ' 的整数平方？关闭面板后计算仍会继续。'
        : ''
    case 'open':
      return '打开此插件的另一个视图「' + action.viewId + '」？'
    case 'stop':
    case 'cancel':
      return '停止这项计算？已经完成的操作无法撤回。'
    case 'clear':
      return '清除这项计算的结果？清除后无法恢复。'
    case 'decide':
      return action.allow ? '允许继续计算剩余项目？' : '拒绝继续计算剩余项目？'
  }
}

const bidiControl = /\p{Bidi_Control}/gu
const clean = (text: string) => text.replace(bidiControl, (c) => '\\u' + c.charCodeAt(0).toString(16))

export function attachTaskWindow(
  owner: Electron.BrowserWindow,
  origin: string,
  tasks: DesktopTasks,
  caller: Caller,
  signedIn: () => boolean,
  bounds: (value: unknown) => Electron.Rectangle | null,
) {
  const wc = owner.webContents
  const surfaces = new Map<string, { panel: boolean; view: Surface; chat?: string }>()
  const commands = new Map<string, AbortController>()
  let reviewing = false
  let changed: NodeJS.Immediate | undefined
  let closed = false
  const review = prompts(owner, join(__dirname, '../preload/index.js'), reset)
  function authorized() {
    return (
      !closed &&
      !owner.isDestroyed() &&
      !wc.isDestroyed() &&
      !wc.mainFrame.detached &&
      signedIn() &&
      !wc.mainFrame.url.startsWith(origin + '/#/login')
    )
  }
  function foreground() {
    return authorized() && review.foreground()
  }
  function reset() {
    for (const { view } of surfaces.values()) view.close('expired')
    surfaces.clear()
    for (const controller of commands.values()) controller.abort()
    commands.clear()
  }
  function hide() {
    for (const { view } of surfaces.values()) view.bounds(null)
  }
  async function prompt(
    signal: AbortSignal,
    detail: string,
    label: string,
    verify: () => boolean,
    acceptLabel = '确认',
  ) {
    if (!detail || reviewing || !foreground() || signal.aborted || !verify()) return false
    const frame = wc.mainFrame
    const login = tasks.current()
    reviewing = true
    for (const { view } of surfaces.values()) view.obscure(true)
    try {
      const result = await review.ask(
        '插件操作确认',
        label + '\n\n' + detail,
        [acceptLabel],
        AbortSignal.any([signal, AbortSignal.timeout(55_000)]),
      )
      for (const { view } of surfaces.values()) view.obscure(false)
      if (!owner.isDestroyed() && !owner.isFocused() && !signal.aborted) {
        // Closing an owned sheet restores parent focus asynchronously on macOS.
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer)
            owner.off('focus', done)
            resolve()
          }
          const timer = setTimeout(done, 500)
          owner.once('focus', done)
        })
      }
      return (
        result === 0 &&
        !signal.aborted &&
        foreground() &&
        wc.mainFrame === frame &&
        login === tasks.current() &&
        verify()
      )
    } finally {
      reviewing = false
      if (!foreground()) reset()
      else for (const { view } of surfaces.values()) view.obscure(false)
    }
  }
  function findView(instanceId: string) {
    for (const entry of surfaces.values())
      if (entry.view.matches(instanceId) && entry.view.current()) return entry
    return
  }
  const detach = tasks.attach({
    currentChat: (id) => foreground() && wc.mainFrame.url === origin + '/#/chat/' + id,
    changed() {
      if (closed || changed) return
      changed = setImmediate(() => {
        changed = undefined
        for (const { view } of surfaces.values()) if (!view.current()) view.close('expired')
        if (authorized()) wc.send('plugin-task:changed')
      })
    },
    async confirm(action, name, signal) {
      const detail = question(action)
      const login = tasks.current()
      const reference = action.kind === 'launch' ? action.intent : action
      const position =
        'taskId' in reference ? login?.snapshot().rows.findIndex((row) => row.taskId === reference.taskId) : undefined
      const label = position !== undefined && position >= 0 ? '（当前任务列表第 ' + (position + 1) + ' 项）' : ''
      return prompt(signal, detail, '插件「' + name + '」' + label, () =>
        'instanceId' in action
          ? [...surfaces.values()].some((s) => s.view.matches(action.instanceId))
          : true,
      )
    },
    hostView(instanceId) {
      const entry = findView(instanceId)
      if (!entry || !foreground()) return
      const frame = wc.mainFrame
      const login = tasks.current()
      const live = () =>
        foreground() &&
        wc.mainFrame === frame &&
        login === tasks.current() &&
        findView(instanceId) === entry &&
        entry.view.current()
      const check = () => {
        if (!live()) throw new Error()
      }
      return {
        check,
        confirm: async (title, detail, signal) => {
          if (!live() || signal.aborted || reviewing || !foreground()) return false
          return prompt(
            signal,
            clean(detail),
            clean(title),
            () => live() && entry.view.matches(instanceId),
            '授权并记住',
          )
        },
        browser: (url?: string) => entry.view.browser(url),
      }
    },
  })
  function valid(login: TaskLogin, frame: Electron.WebFrameMain) {
    return authorized() && frame === wc.mainFrame && login === tasks.current()
  }
  wc.ipc.handle('plugin-task:request', async (event, key, raw, ...extra): Promise<TaskReply> => {
    const login = tasks.current()
    if (
      !caller(event) ||
      !authorized() ||
      !login ||
      extra.length ||
      !uuid(key) ||
      commands.has(key) ||
      commands.size >= 128
    )
      return null
    const frame = wc.mainFrame
    const controller = new AbortController()
    const { signal } = controller
    commands.set(key, controller)
    let keep = false
    try {
      const message = request(raw)
      const host = await login.ready()
      check(valid(login, frame) && !signal.aborted)
      switch (message.kind) {
        case 'list':
        case 'verified':
          return login.snapshot()
        case 'cards': {
          const cards = (await host?.cards(message.anchor, signal)) ?? []
          return valid(login, frame) && !signal.aborted ? cards : null
        }
        case 'result': {
          check(host && foreground())
          const page = await host.readResult(message.query, signal)
          return valid(login, frame) && foreground() && !signal.aborted ? page : null
        }
        case 'command':
          check(host && foreground())
          await host.command(message.action, signal)
          break
        case 'upgrade':
          await login.upgrade(message.installationId, signal)
          keep = valid(login, frame) && !signal.aborted
          break
      }
      return valid(login, frame) && !signal.aborted ? true : null
    } catch {
      return null
    } finally {
      if (!keep) {
        controller.abort()
        if (commands.get(key) === controller) commands.delete(key)
      }
    }
  })
  wc.ipc.on('plugin-task:cancel', (event, key, ...extra) => {
    if (!caller(event) || !uuid(key) || extra.length) return
    commands.get(key)?.abort()
    commands.delete(key)
  })
  wc.ipc.on('plugin-task:suspend', (event, ...extra) => {
    if (!caller(event) || extra.length) return
    reset()
    tasks.current()?.suspend()
  })
  wc.ipc.on('plugin-task:revoke', (event, id, ...extra) => {
    if (!caller(event) || !uuid(id) || extra.length) return
    // A renderer hint may close a page, but never erase a task partition.
    for (const { view } of surfaces.values()) if (view.target()?.installationId === id) view.close('expired')
  })
  wc.ipc.on('plugin-task:open', (event, key, raw, ...extra) => {
    if (!caller(event) || !uuid(key) || surfaces.has(key) || extra.length) return
    const login = tasks.current()
    const frame = wc.mainFrame
    try {
      check(login && foreground() && !reviewing)
      const parsed = intent(raw, login.userId)
      const chat = 'anchor' in parsed ? origin + '/#/chat/' + parsed.anchor.conversationId : undefined
      check(!chat || chat === frame.url)
      const panel = parsed.kind !== 'sidebar'
      for (const entry of surfaces.values()) if (entry.panel === panel) entry.view.close('expired')
      const view: Surface = taskSurface(
        owner,
        login,
        parsed,
        () => valid(login, frame) && foreground() && (!chat || frame.url === chat) && surfaces.get(key)?.view === view,
        (status) => {
          if (surfaces.get(key)?.view !== view) return
          if (status !== 'displayed' && status !== 'return') surfaces.delete(key)
          if (valid(login, frame)) wc.send('plugin-task:event', key, status)
        },
      )
      surfaces.set(key, { panel, view, chat })
      void view.start()
    } catch {
      wc.send('plugin-task:event', key, 'denied')
    }
  })
  wc.ipc.on('plugin-task:close', (event, key, ...extra) => {
    if (!caller(event) || !uuid(key) || extra.length) return
    surfaces.get(key)?.view.close()
    surfaces.delete(key)
  })
  wc.ipc.on('plugin-task:focus', (event, key, ...extra) => {
    if (caller(event) && uuid(key) && !extra.length && foreground()) surfaces.get(key)?.view.focus()
  })
  wc.ipc.on('plugin-task:bounds', (event, key, rect, ...extra) => {
    if (!caller(event) || !uuid(key) || extra.length) return
    const view = surfaces.get(key)?.view
    if (view) view.bounds(view.current() ? bounds(rect) : null)
  })
  owner.on('resize', hide)
  owner.on('blur', () => {
    if (!reviewing) reset()
  })
  owner.on('hide', reset)
  owner.on('minimize', reset)
  wc.on('render-process-gone', reset)
  wc.on('unresponsive', reset)
  wc.on('did-start-navigation', (event) => {
    if (event.isMainFrame && (!event.isSameDocument || event.url.startsWith(origin + '/#/login'))) reset()
  })
  wc.on('did-navigate-in-page', (_event, url, main) => {
    if (!main) return
    for (const entry of surfaces.values()) if (entry.chat && entry.chat !== url) entry.view.close('expired')
  })
  owner.once('closed', () => {
    closed = true
    clearImmediate(changed)
    detach()
    reset()
  })
  return reset
}
