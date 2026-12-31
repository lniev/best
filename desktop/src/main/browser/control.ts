import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { WebContents } from 'electron'
import type { BrowserTurn } from './harness/backend'
import { Automation, AutomationError, type RunOptions } from '@best/browser-harness'
import { save } from './harness/files'
import { browserActionSchema, type BrowserAction, type SidebarBrowserState } from '@best/contracts'
import { BrowserError, type BrowserBackend, type BrowserBinding, type BrowserTabs } from './harness/backend'
import { PageHarness } from './harness/page'
import { cleanText } from './harness/protocol'

// Will-download gating and user-download ticket adapted from Orca 1.4.214
// src/main/browser/agent-browser/... (MIT, desktop/third-party/orca-LICENSE.txt):
// only explicit user mouse/key interaction may open the native save dialog.

type Grant = {
  turn: BrowserTurn
  pageId: string
  projectId: string
  wc: WebContents
  harness: PageHarness
  takeover: () => void
  dispatching?: boolean
  restoreScheduling?: () => void
  popup?: string
  cleanups: (() => void)[]
  clearTicket?: () => void
  importAbort?: AbortController
}

const DOWNLOAD_TICKET_MS = 1200
const MAX_DIAG_LOGS = 8
const MAX_DIAG_REQUESTS = 8

const SENSITIVE_TEXT =
  /(?:password|passwd|secret|token|authorization|cookie|api[-_ ]?key|credit\s*card|card\s*number|cvv|cvc|iban|密码|口令|验证码|密钥|私钥|凭证|银行卡|信用卡)/i

function scrub(value: string, limit: number) {
  const flat = value
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (
    /Bearer\s|-----BEGIN|\b(?:password|passwd|secret|token|authorization|cookie)\s*[:=]/i.test(flat) ||
    SENSITIVE_TEXT.test(flat)
  ) {
    return '（已脱敏）'
  }
  const masked = flat
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '（已隐藏邮箱）')
    .replace(/(?:\d[ -]?){13,19}/g, '（已隐藏号码）')
  return masked.length > limit ? masked.slice(0, limit) + '…' : masked
}

function safePageUrl(raw: string, base?: string) {
  try {
    const url = base === undefined ? new URL(raw) : new URL(raw, base)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '（无法显示地址）'
    const segments = url.pathname.split('/').map((segment) => {
      if (!segment || segment.length <= 24) return segment
      try {
        return decodeURIComponent(segment).length > 24 ? '…' : segment
      } catch {
        return segment
      }
    })
    return url.origin + segments.join('/')
  } catch {
    return '（无法显示地址）'
  }
}

const labels: Record<BrowserAction['op'], string> = {
  read: '读取',
  click: '点击',
  fill: '填写',
  verify: '验证',
  screenshot: '截图',
  inspect: '查看元素',
  scroll: '滚动',
  wait: '等待',
  navigate: '导航',
  diagnostics: '诊断',
  tabs: '列出标签',
  open: '打开新标签',
  switch: '切换标签',
  close: '关闭标签',
  back: '后退',
  forward: '前进',
  reload: '刷新',
  ax: '查看无障碍树',
  frames: '查看子框架',
  hover: '悬停',
  drag: '拖拽',
  doubleClick: '双击',
  rightClick: '右键点击',
  press: '按键',
  select: '选择选项',
  upload: '上传文件',
  download: '下载文件',
  network: '查看网络请求',
  response: '分析响应',
  dialog: '处理弹窗',
  highlight: '高亮',
  js: '分析网页',
  changes: '对比页面',
  record: '录制网页',
  replay: '回放步骤',
  report: '生成验收报告',
  help: '浏览器用法',
  batch: '批量操作',
  form: '填写并核对表单',
  import: '请求导入 Cookie',
}

export function createControl(
  find: (pageId: string) => WebContents | undefined,
  select: (turn: BrowserTurn) => string | undefined,
  isCovered: (pageId: string) => boolean,
  diagnostics: (wc: WebContents) => NonNullable<SidebarBrowserState['diagnostics']>,
  sendNotice: (pageId: string, message: string) => void,
  acceptUrl: (url: string) => string | undefined,
  tabs: BrowserTabs,
  importCookies?: (turn: BrowserTurn, pageId: string, source: string | undefined, signal: AbortSignal) => Promise<string>,
): BrowserBackend & {
  takeover(id: string): void
  dispatching(id?: string): boolean
  popup(id: string, url: string): boolean
} {
  const grants = new Map<BrowserTurn, Grant>()
  const byPage = new Map<string, Grant>()

  function lookup(pageId: string) {
    try {
      return find(pageId)
    } catch {
      return undefined
    }
  }

  function covered(pageId: string) {
    try {
      return isCovered(pageId) === true
    } catch {
      return false
    }
  }

  function notifyMessage(pageId: string, message: string) {
    if (!sendNotice) return
    try {
      sendNotice(pageId, message)
    } catch {
      // A destroyed window must not break message dispatch.
    }
  }

  // Chromium may throttle an occluded guest even when its tool tab is active.
  // Keep it responsive only for the current tool dispatch, never while the
  // model is thinking. A tab switch or takeover also releases the override.
  function interactiveScheduling(grant: Grant) {
    const { wc } = grant
    if (grant.restoreScheduling || wc.isDestroyed() || !wc.getBackgroundThrottling?.()) return
    wc.setBackgroundThrottling(false)
    grant.restoreScheduling = () => {
      grant.restoreScheduling = undefined
      if (!wc.isDestroyed()) wc.setBackgroundThrottling(true)
    }
  }

  function release(grant: Grant | undefined) {
    if (!grant) return
    grant.importAbort?.abort()
    if (grants.get(grant.turn) === grant) grants.delete(grant.turn)
    if (byPage.get(grant.pageId) === grant) byPage.delete(grant.pageId)
    grant.restoreScheduling?.()
    grant.harness.dispose()
    tabs.status(grant.pageId, false)
    for (const cleanup of grant.cleanups.splice(0)) {
      try {
        cleanup()
      } catch {
        // Listeners may already belong to a destroyed WebContents.
      }
    }
  }

  function clear(pageId?: string) {
    if (pageId === undefined) {
      for (const turn of [...grants.keys()]) release(grants.get(turn))
      return
    }
    const grant = byPage.get(pageId)
    if (grant) release(grant)
  }

  function diagnosticText(grant: Grant) {
    let data: NonNullable<SidebarBrowserState['diagnostics']> | undefined
    try {
      data = diagnostics ? diagnostics(grant.wc) : undefined
    } catch {
      data = undefined
    }
    const logs = (data?.logs ?? [])
      .filter((item) => item.level === 'error' || item.level === 'warn')
      .slice(-MAX_DIAG_LOGS)
    const requests = (data?.requests ?? [])
      .filter((item) => item.status >= 400 || !!item.error)
      .slice(-MAX_DIAG_REQUESTS)
    const lines = ['最近错误与失败请求（已脱敏）：']
    if (logs.length) {
      lines.push('错误日志：')
      for (const item of logs) lines.push(`- [${item.level}] ${scrub(item.text, 240)}`)
    } else lines.push('错误日志：（无）')
    if (requests.length) {
      lines.push('失败请求：')
      for (const item of requests) {
        const method = scrub(item.method || '', 16)
        const path = safePageUrl(item.url)
        const err = item.error ? ` 错误：${scrub(item.error, 120)}` : ''
        lines.push(`- ${method} ${path} → ${item.status || '失败'}（${item.ms}ms）${err}`)
      }
    } else lines.push('失败请求：（无）')
    return lines.join('\n')
  }

  function attach(grant: Grant, turn: BrowserTurn) {
    const wc = grant.wc
    const onAbort = () => release(grant)
    turn.signal.addEventListener('abort', onAbort, { once: true })
    grant.cleanups.push(() => turn.signal.removeEventListener('abort', onAbort))

    const reset = () => {
      grant.importAbort?.abort()
      if (!wc.isDestroyed()) grant.harness.reset()
      else release(grant)
    }
    const onStart = (event: { isMainFrame: boolean }) => {
      if (event.isMainFrame) reset()
    }
    const onGone = () => release(grant)
    wc.on('did-start-navigation', onStart)
    wc.on('did-navigate', reset)
    wc.on('did-navigate-in-page', reset)
    wc.on('render-process-gone', onGone)
    wc.on('destroyed', onGone)

    // A short-lived one-shot ticket, only opened by a real user mouseUp/Enter while
    // the guest is visible and focused. Agent clicks/fills clear it before acting.
    let ticket = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const clearTicket = () => {
      ticket = 0
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
    }
    const userActive = () => {
      if (wc.isDestroyed()) return false
      if (!wc.isFocused()) return false
      return lookup(grant.pageId) === wc
    }
    const openTicket = () => {
      if (grant.dispatching || !userActive()) return
      clearTicket()
      ticket = Date.now() + DOWNLOAD_TICKET_MS
      timer = setTimeout(() => {
        timer = undefined
        ticket = 0
      }, DOWNLOAD_TICKET_MS)
      timer.unref?.()
    }
    const onMouse = (_event: Electron.Event, mouse: Electron.MouseInputEvent) => {
      if (mouse.type === 'mouseUp' && mouse.button === 'left') openTicket()
    }
    const onKey = (event: Electron.Event, input: Electron.Input) => {
      if (event.defaultPrevented || input.type !== 'keyDown' || input.isAutoRepeat) return
      if (input.key === 'Enter') openTicket()
    }
    const session = wc.session
    wc.on('before-mouse-event', onMouse)
    wc.on('before-input-event', onKey)
    grant.clearTicket = clearTicket
    grant.cleanups.push(() => {
      clearTicket()
      wc.off('did-start-navigation', onStart)
      wc.off('did-navigate', reset)
      wc.off('did-navigate-in-page', reset)
      wc.off('render-process-gone', onGone)
      wc.off('destroyed', onGone)
      wc.off('before-mouse-event', onMouse)
      wc.off('before-input-event', onKey)
    })
    // Session-level will-download gate: allow only a recent real-user ticket;
    // everything else is prevented.
    const onSessionDownload = (event: Electron.Event, _item: Electron.DownloadItem, contents: WebContents) => {
      if (contents !== wc) return
      if (userActive() && ticket > Date.now()) {
        clearTicket()
        return
      }
      event.preventDefault()
      notifyMessage(grant.pageId, '已阻止非用户触发的下载及保存框，请通过用户点击链接或按钮下载。')
    }
    session.prependListener('will-download', onSessionDownload)
    grant.cleanups.push(() => {
      session.removeListener('will-download', onSessionDownload)
    })
  }

  function bind(turn: BrowserTurn): BrowserBinding | undefined {
    if (turn.signal.aborted) return
    const { projectId, permission } = turn.task
    let selected = select(turn)
    let closed = false
    const created = new Set<string>()
    const life = new AbortController()
    const signal = AbortSignal.any([turn.signal, life.signal])
    // The per-turn queue runs one action at a time. Never apply a request
    // cancellation to the next action or the whole conversation.
    let importRequest: AbortSignal | undefined
    let tail = Promise.resolve()
    const list = () => tabs.list(projectId)
    const dispose = () => {
      if (closed) return
      closed = true
      automation.dispose()
      life.abort()
      turn.signal.removeEventListener('abort', dispose)
      for (const id of created) tabs.cancel(id)
      release(grants.get(turn))
    }
    turn.signal.addEventListener('abort', dispose, { once: true })
    function current() {
      if (signal.aborted || closed) throw new BrowserError('本轮网页控制已停止。')
      turn.active()
    }
    function writable() {
      if (permission === 'read-only') throw new BrowserError('只读模式不允许操作网页。')
    }
    function valid(raw?: string, base?: string) {
      const url = raw && URL.parse(raw.trim(), base)
      const accepted = url && acceptUrl(url.href)
      if (!accepted) throw new BrowserError('请使用有效的 HTTP(S) 网址，不能访问 Everon 内部页面。')
      return accepted
    }
    async function ready(id: string) {
      const end = Date.now() + 14000
      do {
        current()
        const wc = lookup(id)
        if (wc && list().some((t) => t.id === id && t.visible)) return wc
        if (covered(id)) throw new BrowserError('当前页面被遮挡，请先关闭菜单。')
        await delay(end - Date.now() > 13750 ? 12 : 65, undefined, { signal })
      } while (Date.now() < end)
      throw new BrowserError('标签不可见或页面加载超时，请核对当前项目及标签状态。')
    }
    async function acquire(id: string) {
      const old = grants.get(turn)
      if (old && old.pageId !== id) release(old)
      const wc = await ready(id)
      current()
      const existing = byPage.get(id)
      if (existing && existing.turn !== turn) throw new BrowserError('该页面正在由另一个任务操作。')
      if (existing && existing.wc === wc) return existing
      const live = () => {
        current()
        if (grants.get(turn) !== grant || wc.isDestroyed() || !list().some((t) => t.id === id))
          throw new BrowserError('网页控制已失效。')
        if (lookup(id) !== wc && !wc.isLoadingMainFrame()) throw new BrowserError('目标网页已切换或被遮挡。')
      }
      const grant: Grant = {
        turn,
        projectId,
        pageId: id,
        wc,
        takeover: () => {
          dispose()
          turn.stopBrowser?.()
        },
        harness: new PageHarness(wc, turn, live),
        cleanups: [],
      }
      byPage.set(id, grant)
      grants.set(turn, grant)
      attach(grant, turn)
      tabs.status(id, true)
      return grant
    }

    async function execute(action: BrowserAction, options?: RunOptions): ReturnType<BrowserBinding['execute']> {
      current()
      const { op, tab } = action
      if (op === 'tabs')
        return (
          list()
            .map((t) =>
              [
                t.id,
                t.id === selected ? '当前' : '',
                t.visible ? '可见' : '未选中',
                cleanText(t.title),
                safePageUrl(t.url),
              ].join(' '),
            )
            .join('\n')
            .slice(0, 5200) || '本项目暂无网页，请用 open 打开网址。'
        )
      if (op === 'open' || op === 'switch' || op === 'close' || (op === 'navigate' && !selected)) {
        writable()
        const create = op === 'open' || op === 'navigate'
        const id = create ? randomUUID() : (tab ?? (op === 'close' ? selected : undefined))
        if (!id || (!create && !list().some((t) => t.id === id))) throw new BrowserError('请选择本项目的普通标签 ID。')
        if (byPage.has(id) && byPage.get(id)?.turn !== turn) throw new BrowserError('该页已被其他任务占用。')
        if (op === 'close') {
          if (!created.has(id)) throw new BrowserError('只能关闭本轮创建的标签。')
          if (selected === id) {
            release(grants.get(turn))
            selected = undefined
          }
          tabs.request({ op: 'close', pageId: id, projectId })
          created.delete(id)
          return '已请求关闭标签 ' + id
        }
        const url = create ? valid(action.text) : undefined
        if (create && created.size >= 12) throw new BrowserError('本轮最多创建 12 个网页，请先关闭不再需要的标签。')
        if (create) created.add(id)
        selected = id
        tabs.request({ op: create ? 'open' : 'switch', pageId: id, projectId }, url)
        try {
          const grant = await acquire(id)
          await grant.harness.connect()
          return '当前标签 ' + id + ' ' + safePageUrl(grant.wc.getURL()) + '，请 read 读取页面。'
        } finally {
          tabs.cancel(id)
        }
      }
      if (tab && tab !== selected) throw new BrowserError('请先 switch 到目标标签。')
      if (!selected || (!grants.has(turn) && !list().some((t) => t.id === selected && t.visible)))
        throw new BrowserError('请先用 open 打开网址，或 tabs 后用 switch 选中已有网页。')
      const grant = await acquire(selected)
      const { wc } = grant
      if (options?.compact || op === 'wait') interactiveScheduling(grant)
      if (op === 'import') {
        writable()
        if (!importCookies) throw new BrowserError('当前环境不支持由 Agent 请求导入 Cookie。')
        if (turn.remote) throw new BrowserError('远程任务不能请求读取本机浏览器 Cookie。')
        if (grants.get(turn) !== grant || wc.isDestroyed() || lookup(grant.pageId) !== wc)
          throw new BrowserError('网页控制已失效。')
        const page = new AbortController()
        grant.importAbort = page
        const live = AbortSignal.any([signal, page.signal, ...(importRequest ? [importRequest] : [])])
        try {
          if (live.aborted) throw new BrowserError('网页导入请求已失效。')
          const result = await importCookies(turn, grant.pageId, action.text, live)
          if (live.aborted) throw new BrowserError('网页导入请求已失效。')
          return result
        } finally {
          grant.importAbort = undefined
        }
      }
      if (op === 'diagnostics') return diagnosticText(grant)
      if (op === 'network') {
        const active = (await grant.harness.connect()).network()
        const recent = diagnostics(wc)
          .requests.slice(-12)
          .map((row) => [row.method, safePageUrl(row.url), row.status || '失败', row.ms + 'ms'].join(' '))
        return [active, ...(recent.length ? ['近期请求摘要（仅带 r 编号的请求可查看响应）', ...recent] : [])]
          .join('\n')
          .slice(0, 7500)
      }
      grant.clearTicket?.()
      if (['navigate', 'back', 'forward', 'reload'].includes(op)) {
        writable()
        const target = op === 'navigate' ? valid(action.text, wc.getURL()) : undefined
        await grant.harness.connect()
        grant.harness.reset()
        if (target) {
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(16000)])
          const stop = () => {
            if (!wc.isDestroyed()) wc.stop()
          }
          deadline.addEventListener('abort', stop, { once: true })
          try {
            await wc.loadURL(target)
          } finally {
            deadline.removeEventListener('abort', stop)
          }
        } else if (op === 'reload') wc.reload()
        else if (op === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack()
        else if (op === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward()
        else throw new BrowserError('没有可用的历史记录。')
        if (!target) await delay(16, undefined, { signal })
        await ready(selected)
        return '当前网页 ' + safePageUrl(wc.getURL()) + '，请重新读取元素。'
      }
      const dispatch = ['click', 'rightClick', 'doubleClick', 'drag', 'press', 'fill', 'select', 'upload'].includes(op)
      grant.dispatching = dispatch
      try {
        const result = await grant.harness.run(action, options)
        if (dispatch && grant.popup) {
          const url = grant.popup
          grant.popup = undefined
          return execute({ op: 'open', text: url })
        }
        return result
      } finally {
        grant.dispatching = false
        grant.popup = undefined
      }
    }

    const automation = new Automation(
      execute,
      current,
      !turn.remote && permission !== 'read-only'
        ? (html) => save(turn, current, 'best-review-' + randomUUID() + '.html', Buffer.from(html))
        : undefined,
      () => {
        const grant = grants.get(turn)
        return grant ? grant.pageId + ':' + grant.wc.id + ':' + grant.harness.version : ''
      },
    )
    return {
      dispose,
      execute(raw, requestSignal) {
        const action = browserActionSchema.parse(raw)
        const known = grants.get(turn)
        const seen = known?.harness.version
        const run = async () => {
          current()
          if (action.op === 'import' && requestSignal?.aborted) throw new BrowserError('网页导入请求已失效。')
          // Do not carry a queued write across a page switch or a new document.
          if (
            known &&
            (grants.get(turn) !== known || known.harness.version !== seen) &&
            !['read', 'tabs', 'ax', 'frames', 'open', 'switch'].includes(action.op)
          )
            throw new BrowserError('页面已变化，请先重新读取。')
          const id = 'browser-' + randomUUID()
          const progress = (state: 'running' | 'completed' | 'failed') =>
            turn.emit('progress', '浏览器 · ' + labels[action.op], { id, action: 'tool', state })
          progress('running')
          try {
            if (action.op === 'import') importRequest = requestSignal
            const result = await automation.execute(action)
            current()
            progress('completed')
            return result
          } catch (error) {
            if (!turn.signal.aborted) progress('failed')
            if (error instanceof BrowserError) throw error
            if (error instanceof AutomationError) throw new BrowserError(error.message)
            throw new BrowserError('操作未完成，请先重新读取页面，勿重复提交。')
          } finally {
            importRequest = undefined
            grants.get(turn)?.restoreScheduling?.()
          }
        }
        const result = tail.then(run)
        tail = result.then(
          () => {},
          () => {},
        )
        return result
      },
    }
  }

  return {
    kind: 'embedded',
    bind,
    clear,
    takeover(id) {
      byPage.get(id)?.takeover()
    },
    dispatching(id) {
      return !!id && !!byPage.get(id)?.dispatching
    },
    popup(id, url) {
      const grant = byPage.get(id)
      if (!grant?.dispatching) return false
      if (!grant.popup && grant.turn.task.permission !== 'read-only') grant.popup = acceptUrl(url)
      return true
    },
  }
}
