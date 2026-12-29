import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import { guestDialogs } from './dialogs'
import { BrowserError, type PageProtocol } from './backend'

// CDP session routing and network-idle tracking adapted from browser-harness
// 0.1.16 daemon.py and helpers.py (desktop/third-party/browser-harness-LICENSE.txt).
type Frame = { id: string; url: string; name?: string }
type Tree = { frame: Frame; childFrames?: Tree[] }
type RequestSummary = {
  ref: string
  url: string
  method: string
  status?: number
  mime?: string
  done?: boolean
  failed?: boolean
  bytes?: number
  id: string
}
export function cleanText(text: string, limit = 140) {
  if (
    /Bearer\s|@|-----BEGIN|password|authorization|cookie|token|secret|api[-_ ]?key|密码|口令|验证码|凭证|银行卡|密钥|(?:\d[ -]?){13,19}/i.test(
      text,
    )
  )
    return '（已隐藏）'
  return text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, limit)
}
export function pageAddress(raw: string) {
  const url = URL.parse(raw)
  return url && /^https?:$/.test(url.protocol)
    ? url.origin + cleanText(url.pathname.replace(/[^/]{25,}/g, '…'), 200)
    : '（已隐藏）'
}

export class EmbeddedProtocol implements PageProtocol {
  private readonly debug: Electron.Debugger
  private attached = false
  private ended = false
  private sequence = 0
  private readonly requests = new Map<string, RequestSummary>()
  private readonly inflight = new Set<string>()
  private readonly children = new Map<string, string>()
  private readonly frameRefs = new Map<string, { id: string; session?: string }>()
  private lastActivity = Date.now()
  private native?: ReturnType<typeof guestDialogs>
  private dialog?: string
  private dialogTimer?: NodeJS.Timeout
  private readonly dialogWaiters = new Set<() => void>()
  private readonly lifetime = new AbortController()

  constructor(
    private readonly wc: WebContents,
    private readonly check: () => void,
  ) {
    this.debug = wc.debugger
  }

  async start() {
    this.check()
    if (this.ended || this.debug.isAttached() || this.wc.isDevToolsOpened())
      throw new BrowserError('请先关闭此页的开发者工具，再重新读取网页。')
    this.debug.attach('1.3')
    this.attached = true
    this.native = guestDialogs(this.wc, this.check, cleanText)
    this.debug.on('detach', this.detached)
    this.debug.on('message', this.event)
    try {
      await this.send('Page.enable')
      await this.send('Network.enable', { maxTotalBufferSize: 4_000_000, maxResourceBufferSize: 512_000 })
      await this.send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
        filter: [{ type: 'iframe' }],
      })
    } catch (error) {
      this.dispose()
      throw error
    }
  }

  private detached = () => {
    this.attached = false
    this.dispose()
  }
  get closed() {
    return this.ended
  }
  get pending() {
    return this.native?.message() ?? this.dialog
  }
  get idle() {
    return !this.inflight.size && Date.now() - this.lastActivity >= 500
  }
  reset() {
    this.frameRefs.clear()
    this.requests.clear()
    this.inflight.clear()
    this.lastActivity = Date.now()
  }
  private event = (_event: Electron.Event, method: string, fields: Record<string, unknown>, sessionId?: string) => {
    if (this.ended || sessionId) return
    if (method === 'Target.attachedToTarget') {
      const target = fields.targetInfo as { type: string; targetId: string }
      if (target?.type === 'iframe') this.children.set(String(fields.sessionId), target.targetId)
    } else if (method === 'Target.detachedFromTarget') {
      this.children.delete(String(fields.sessionId))
    } else if (method === 'Page.javascriptDialogOpening') {
      this.dialog = String(fields.type) + ' ' + cleanText(String(fields.message))
      for (const notify of this.dialogWaiters) notify()
      this.dialogTimer = setTimeout(() => void this.answerDialog(false).catch(() => {}), 20000)
    } else if (method === 'Page.javascriptDialogClosed') {
      this.dialog = undefined
      clearTimeout(this.dialogTimer)
    } else if (method.startsWith('Network.') && typeof fields.requestId === 'string') {
      const id = fields.requestId
      if (method === 'Network.requestWillBeSent') {
        const request = fields.request as { url: string; method: string }
        if (!/^https?:/.test(request?.url)) return
        if (this.requests.size >= 100) {
          const first = this.requests.keys().next().value!
          this.requests.delete(first)
          this.inflight.delete(first)
        }
        this.requests.set(id, {
          ref: 'r' + ++this.sequence,
          url: pageAddress(request.url),
          method: cleanText(request.method, 20),
          id,
        })
        if (fields.loaderId !== '' && !['EventSource', 'WebSocket', 'Ping'].includes(String(fields.type)))
          this.inflight.add(id)
        this.lastActivity = Date.now()
      }
      const item = this.requests.get(id)
      if (!item) return
      if (method === 'Network.responseReceived') {
        const response = fields.response as { status: number; mimeType: string }
        item.status = response.status
        item.mime = cleanText(response.mimeType || '', 100)
        if (item.mime === 'text/event-stream') this.inflight.delete(id)
      }
      if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
        item.done = true
        item.failed = method.endsWith('Failed')
        item.bytes = Number(fields.encodedDataLength)
        if (this.inflight.delete(id)) this.lastActivity = Date.now()
      }
    }
  }

  async send<T = unknown>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    this.check()
    if (!this.attached || this.ended) throw new BrowserError('调试连接已断开，请重新读取页面。')
    const signal = this.lifetime.signal
    let timer: NodeJS.Timeout | undefined
    let cancel: () => void
    let notify: (() => void) | undefined
    // Chromium can hold mouseReleased until the JavaScript dialog is answered.
    // Let the agent see that dialog before waiting for another input command.
    const modal = new Promise<void>((resolve) => {
      if (method.startsWith('Input.')) {
        notify = resolve
        this.dialogWaiters.add(resolve)
      }
    })
    const stopped = new Promise<never>((_, reject) => {
      cancel = () => reject(new BrowserError('网页控制已结束。'))
      signal.addEventListener('abort', cancel, { once: true })
      timer = setTimeout(
        () =>
          reject(
            new BrowserError(this.dialog ? '有网页弹窗待处理，请使用 dialog。' : '网页响应超时，请先核对页面状态。'),
          ),
        6500,
      )
    })
    try {
      const result = await Promise.race([this.debug.sendCommand(method, params, sessionId), stopped, modal])
      this.check()
      return result as T
    } finally {
      clearTimeout(timer)
      if (notify) this.dialogWaiters.delete(notify)
      signal.removeEventListener('abort', cancel!)
    }
  }

  async answerDialog(accept: boolean, promptText?: string) {
    if (this.native?.message()) {
      this.native.answer(accept)
      return accept ? '已确认弹窗。' : '已关闭弹窗。'
    }
    if (!this.dialog) throw new BrowserError('当前没有待处理的原生弹窗。')
    await this.send('Page.handleJavaScriptDialog', { accept, promptText: promptText ?? '' })
    return accept ? '已确认弹窗。' : '已关闭弹窗。'
  }

  async frames() {
    const entries = new Map<string, Frame>()
    const walk = (tree: Tree) => {
      if (tree.frame && /^https?:/.test(tree.frame.url)) entries.set(tree.frame.id, tree.frame)
      tree.childFrames?.forEach(walk)
    }
    const { frameTree } = await this.send<{ frameTree: Tree }>('Page.getFrameTree')
    frameTree.childFrames?.forEach(walk)
    const sessions = new Map<string, string>()
    for (const [session, id] of [...this.children].slice(0, 32)) {
      try {
        const child = await this.send<{ frameTree: Tree }>('Page.getFrameTree', {}, session)
        if (child.frameTree.frame.id !== id) continue
        walk(child.frameTree)
        sessions.set(id, session)
      } catch {
        /* the frame may already be gone */
      }
    }
    this.frameRefs.clear()
    const lines = [...entries.values()].slice(0, 32).map(({ id, name, url }) => {
      const ref = 'f' + randomUUID().slice(0, 8)
      this.frameRefs.set(ref, { id, session: sessions.get(id) })
      return ref + ' ' + cleanText(name || '') + ' ' + pageAddress(url)
    })
    return lines.join('\n') || '没有可用的 HTTP(S) 子框架。'
  }

  private frame(ref: string) {
    const frame = this.frameRefs.get(ref)
    if (!frame || (frame.session && this.children.get(frame.session) !== frame.id))
      throw new BrowserError('子框架已失效，请重新获取 frames。')
    return frame
  }

  // Only host-authored expressions are evaluated. The caller supplies literal
  // action arguments, never JavaScript or arbitrary protocol method names.
  async evaluate<T>(code: string, ref: string, object = false): Promise<T> {
    const frame = this.frame(ref)
    const { executionContextId } = await this.send<{ executionContextId: number }>(
      'Page.createIsolatedWorld',
      { frameId: frame.id, worldName: 'best-browser-observation' },
      frame.session,
    )
    const { result, exceptionDetails } = await this.send<{
      result: { value: T; objectId?: string }
      exceptionDetails?: unknown
    }>(
      'Runtime.evaluate',
      { expression: code, contextId: executionContextId, returnByValue: !object, awaitPromise: true },
      frame.session,
    )
    if (exceptionDetails) throw new BrowserError('子框架已变更，请重新读取。')
    return object ? (result.objectId as T) : result.value
  }

  async accessibility(ref?: string) {
    const frame = ref ? this.frame(ref) : undefined
    type Node = {
      ignored: boolean
      role?: { value: string }
      name?: { value: string }
      properties?: { name: string; value: { value: unknown } }[]
    }
    const { nodes } = await this.send<{ nodes: Node[] }>(
      'Accessibility.getFullAXTree',
      frame ? { frameId: frame.id } : {},
      frame?.session,
    )
    const result = []
    for (const node of nodes) {
      const role = node.role?.value
      if (
        node.ignored ||
        !role ||
        !/^(heading|link|button|checkbox|radio|tab|menuitem|textbox|combobox|listbox|option|slider|switch|dialog|table|rowheader|columnheader|treeitem|alert)$/.test(
          role,
        )
      )
        continue
      const states =
        node.properties
          ?.filter((p) => ['checked', 'disabled', 'selected', 'expanded', 'level'].includes(p.name))
          .map((p) => p.name + '=' + String(p.value.value))
          .join(' ') ?? ''
      result.push('[' + role + '] ' + cleanText(node.name?.value ?? '', 96) + ' ' + states)
      if (result.length === 120) break
    }
    return result.join('\n').slice(0, 5400) || '未找到可访问控件，请读取 DOM 或截图。'
  }

  network() {
    return (
      [...this.requests.values()]
        .slice(-35)
        .map((r) => [r.ref, r.method, r.failed ? '失败' : (r.status ?? '请求中'), r.url, r.mime || ''].join(' '))
        .join('\n')
        .slice(-5800) || '连接后暂无请求，重载或操作后重试。'
    )
  }
  async response(ref: string) {
    const item = [...this.requests.values()].find((x) => x.ref === ref)
    if (!item?.done || item.failed) throw new BrowserError('请求未完成或已过期。')
    const meta = [item.method, item.url, item.status, item.mime, item.bytes + ' B'].join(' ')
    if (
      !/json/i.test(item.mime ?? '') ||
      item.bytes === undefined ||
      !Number.isFinite(item.bytes) ||
      item.bytes > 512000
    )
      return meta
    const body = await this.send<{ body: string; base64Encoded: boolean }>('Network.getResponseBody', {
      requestId: item.id,
    })
    if (body.base64Encoded || body.body.length > 512000) return meta
    // Expose structure and common status fields only. Never forward cookies,
    // arbitrary response bodies or credentials from sites the user is logged in to.
    function describe(value: unknown, depth: number): unknown {
      if (Array.isArray(value))
        return { count: value.length, first: depth < 3 ? describe(value[0], depth + 1) : undefined }
      if (depth >= 3 || !value || typeof value !== 'object') return typeof value
      return Object.fromEntries(
        Object.entries(value)
          .slice(0, 20)
          .map(([key, content]) => [
            cleanText(key, 48),
            /^(success|ok|code|status|total|count)$/i.test(key) && ['boolean', 'number'].includes(typeof content)
              ? content
              : describe(content, depth + 1),
          ]),
      )
    }
    try {
      return meta + '\n' + JSON.stringify(describe(JSON.parse(body.body), 0)).slice(0, 3500)
    } catch {
      return meta
    }
  }

  dispose() {
    if (this.ended) return
    this.ended = true
    clearTimeout(this.dialogTimer)
    this.lifetime.abort()
    this.native?.dispose()
    this.debug.off('detach', this.detached)
    this.debug.off('message', this.event)
    try {
      if (this.attached && !this.wc.isDestroyed() && this.debug.isAttached()) {
        if (this.dialog) void this.debug.sendCommand('Page.handleJavaScriptDialog', { accept: false }).catch(() => {})
        this.debug.detach()
      }
    } catch {
      /* contents already gone */
    }
    this.reset()
    this.children.clear()
  }
}
