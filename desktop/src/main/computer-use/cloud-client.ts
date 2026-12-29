import { randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  cloudComputerPollSchema,
  cloudComputerResultSchema,
  successResponseSchema,
  type CloudComputerAction,
  type CloudProjectFileAction,
  type RemoteBrowserAction,
  type CloudComputerJob,
  type CloudComputerPoll,
  type CloudComputerReply,
  type CloudComputerResult,
} from '@best/contracts'

export interface CloudConnection {
  api: string
  token: () => string
  browser?: boolean
  project?: { deviceId: string; conversationId: string; check(): void }
}

export interface CloudBindingContext {
  assistantId: string
  conversationId: string
  deviceId: string
  signal: AbortSignal
  /** `active` 是验证函数：绑定若已不再有效必须 throw，中止后绝不可恢复。 */
  active(): void
  stop(): void
}

export interface CloudBinding {
  execute(action: CloudComputerAction, signal: AbortSignal): Promise<CloudComputerResult>
  dispose(): Promise<void>
}

export interface BrowserBinding {
  executeBrowser(action: RemoteBrowserAction, signal: AbortSignal):Promise<CloudComputerResult>
  dispose(): Promise<void>
}
export interface ProjectBinding {
  executeProject(action: CloudProjectFileAction, signal: AbortSignal): Promise<CloudComputerResult>
  dispose(): Promise<void>
}
type DeviceBinding = CloudBinding | BrowserBinding | ProjectBinding

export type CloudLinkStatus = {
  phase: 'off' | 'connecting' | 'online' | 'error'
  name?: string
  id?: string
  error?: string
}

const OK = z.strictObject({ ok: z.literal(true) })
const REQUEST_TIMEOUT_MS = 15_000
const SHORT_TIMEOUT_MS = 3_000
const MAX_REMEMBERED_JOBS = 512
const MAX_REVOKED_ASSISTANTS = 512
const ERROR_MESSAGE = '云端电脑连接已断开，请重新连接。'
const FAILED_RESULT: CloudComputerResult = { ok: false, text: '电脑操作执行失败。' }
const STOPPED_MESSAGE = '电脑操作已中止。'

function normalizeApi(raw: string): string {
  const value = raw.trim().replace(/\/+$/, '')
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('invalid api')
  }
  if (url.origin !== value || url.username !== '' || url.password !== '') throw new Error('invalid api')
  if (url.protocol === 'https:') return url.origin
  if (url.protocol === 'http:') {
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return url.origin
  }
  throw new Error('invalid api')
}

type BindingRecord = {
  readonly assistantId: string
  readonly conversationId: string
  readonly ctx: CloudBindingContext
  readonly instance: DeviceBinding
  readonly detach: () => Promise<void>
  /** 一旦撤销即永久失效，晚到的 poll 不可将其恢复。 */
  revoked: boolean
  phase: 'idle' | 'executing' | 'replying'
  queued?: CloudComputerJob
}

type Session = {
  readonly controller: AbortController
  readonly base: string
  readonly deviceId: string
  readonly key: string
  readonly name: string
  projectAssistant?: string
  record: BindingRecord | undefined
  cleanup: Promise<void>
  ended: boolean
}

export class CloudComputerClient {
  private closed = false
  private closing: Promise<void> | undefined
  private session: Session | undefined
  private readonly handled = new Set<string>()
  private readonly revoked = new Set<string>()

  constructor(
    private readonly connection: CloudConnection,
    private readonly bind: (context: CloudBindingContext) => DeviceBinding,
    private readonly changed: (status: CloudLinkStatus) => void,
  ) {}

  start(): void {
    if (this.closed) return
    if (this.session) return
    const base = (() => {
      try {
        return normalizeApi(this.connection.api)
      } catch {
        return undefined
      }
    })()
    this.handled.clear()
    this.revoked.clear()
    const { project, browser } = this.connection
    if (!base || (browser && project)) {
      this.emit({ phase: 'error', error: ERROR_MESSAGE })
      return
    }
    const deviceId = project?.deviceId ?? randomUUID()
    const session: Session = {
      controller: new AbortController(),
      base,
      deviceId,
      key: randomBytes(32).toString('base64url'),
      name: project ? '项目文件' : `${browser ? '内置浏览器' : '本机 Mac'} · ${deviceId.slice(0, 4)}`,
      record: undefined,
      cleanup: Promise.resolve(),
      ended: false,
    }
    this.session = session
    this.emit({ phase: 'connecting', name: session.name, id: deviceId })
    void this.run(session)
  }

  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closed = true
    const session = this.session
    const cleanup = session ? this.endSession(session) : Promise.resolve()
    this.closing = cleanup.then(() => {
      this.session = undefined
      this.emit({ phase: 'off' })
    })
    return this.closing
  }

  private emit(status: CloudLinkStatus): void {
    try {
      this.changed(status)
    } catch {
      // Ignore observer failures; they must not break the transport.
    }
  }

  private async run(session: Session): Promise<void> {
    const signal = session.controller.signal
    try {
      const { project, browser } = this.connection
      await this.request(session, 'connect', {
        id: session.deviceId,
        name: session.name,
        ...(browser && { kind: 'browser' }),
        ...(project && { kind: 'project', conversationId: project.conversationId }),
      }, OK, signal)
      if (signal.aborted) return
      project?.check()
      this.emit({ phase: 'online', name: session.name, id: session.deviceId })
      // 服务端 poll 已长轮询，循环间不再 sleep。
      while (!signal.aborted) {
        const data = await this.request(session, 'poll', {}, cloudComputerPollSchema, signal)
        if (signal.aborted) return
        this.receive(session, data)
        if (signal.aborted) return
      }
    } catch {
      if (signal.aborted) return
      await this.failSession(session)
    }
  }

  private async failSession(session: Session): Promise<void> {
    if (this.session !== session || session.ended) return
    await this.endSession(session)
    if (this.session !== session) return
    this.session = undefined
    if (!this.closed) this.emit({ phase: 'error', error: ERROR_MESSAGE })
  }

  /** 幂等结束会话：撤销并立即 dispose 当前绑定，链入清理 Promise 并在完成后 disconnect。 */
  private endSession(session: Session): Promise<void> {
    if (!session.ended) {
      session.ended = true
      session.controller.abort()
      const record = session.record
      session.record = undefined
      session.cleanup = Promise.all([session.cleanup, this.revoke(record), this.disconnect(session)]).then(() => {})
    }
    return session.cleanup
  }

  private receive(session: Session, poll: CloudComputerPoll): void {
    if (session.ended) return
    const assistantId = poll.activeAssistantId
    const project = this.connection.project
    const job = poll.job
    if (project) {
      // A poll can identify the active turn before its first file request.
      // Never transfer this capability to a later turn, even in the same chat.
      if ((session.projectAssistant && session.projectAssistant !== assistantId) ||
          (job && (job.conversationId !== project.conversationId || job.assistantId !== assistantId ||
            !('fileOp' in job.action)))) {
        void this.close()
        return
      }
      if (assistantId) session.projectAssistant = assistantId
    } else if (job && 'fileOp' in job.action) {
      void this.failSession(session)
      return
    }
    if (assistantId !== null && this.revoked.has(assistantId)) return
    const current = session.record
    if (current && current.assistantId !== assistantId) {
      // activeAssistantId 已切换或变 null：立即同步撤销并释放旧 binding。
      session.record = undefined
      session.cleanup = Promise.all([session.cleanup, this.revoke(current)]).then(() => {})
    }
    if (assistantId === null) return
    if (!job || job.assistantId !== assistantId) return
    if (this.handled.has(job.id)) return
    const record = session.record
    if (record) {
      if (record.revoked || record.conversationId !== job.conversationId) return
      if (record.ctx.signal.aborted) return
      if (record.phase === 'executing') {
        // 服务端同一时间只有一个未完成 job；执行阶段的并发 job 忽略且不排队。
        return
      }
      if (record.phase === 'replying') {
        // reply 尚在途：暂存下一个有效 job，reply 成功后串行派发。
        if (!record.queued) record.queued = job
        return
      }
      this.dispatch(session, record, job)
      return
    }
    // 仅在首个有效 job 匹配 activeAssistantId 后创建 binding，conversationId 取自该 job。
    const created = this.createBinding(session, assistantId, job.conversationId)
    if (!created) {
      void this.failSession(session)
      return
    }
    session.record = created
    this.dispatch(session, created, job)
  }

  private dispatch(session: Session, record: BindingRecord, job: CloudComputerJob): void {
    if (record.revoked || record.ctx.signal.aborted || record.phase !== 'idle') return
    if (this.handled.has(job.id)) return
    this.remember(job.id)
    record.phase = 'executing'
    void this.execute(session, record, job)
  }

  private remember(id: string): void {
    this.handled.add(id)
    if (this.handled.size > MAX_REMEMBERED_JOBS) {
      const oldest = this.handled.values().next().value
      if (oldest !== undefined) this.handled.delete(oldest)
    }
  }

  private rememberRevoked(assistantId: string): void {
    this.revoked.add(assistantId)
    if (this.revoked.size > MAX_REVOKED_ASSISTANTS) {
      const oldest = this.revoked.values().next().value
      if (oldest !== undefined) this.revoked.delete(oldest)
    }
  }

  private isCurrent(session: Session, record: BindingRecord): boolean {
    return !session.ended && this.session === session && session.record === record &&
      !record.revoked && record.ctx.signal.aborted === false
  }

  private async execute(session: Session, record: BindingRecord, job: CloudComputerJob): Promise<void> {
    if (!this.isCurrent(session, record)) return
    let result: CloudComputerResult
    try {
      const target = record.instance
      const { project, browser } = this.connection
      const raw = 'fileOp' in job.action
        ? project && 'executeProject' in target && await target.executeProject(job.action, record.ctx.signal)
        : 'op' in job.action
          ? browser && 'executeBrowser' in target && await target.executeBrowser(job.action, record.ctx.signal)
          : !browser && !project && 'execute' in target && await target.execute(job.action, record.ctx.signal)
      const parsed = cloudComputerResultSchema.safeParse(raw)
      result = parsed.success ? parsed.data : FAILED_RESULT
    } catch {
      result = FAILED_RESULT
    }
    // 撤销后迟到结果一律忽略；旧任务的 finally 不影响新轮。
    if (!this.isCurrent(session, record)) return
    const reply: CloudComputerReply = { id: job.id, assistantId: job.assistantId, result }
    record.phase = 'replying'
    try {
      await this.request(session, 'reply', reply, OK, record.ctx.signal)
    } catch {
      if (this.isCurrent(session, record)) await this.failSession(session)
      return
    }
    if (!this.isCurrent(session, record)) return
    record.phase = 'idle'
    const queued = record.queued
    record.queued = undefined
    if (queued) {
      const current = session.record
      if (!current || current !== record || queued.conversationId !== record.conversationId) return
      this.dispatch(session, current, queued)
    }
  }

  private createBinding(session: Session, assistantId: string, conversationId: string): BindingRecord | undefined {
    const controller = new AbortController()
    const signal = AbortSignal.any([session.controller.signal, controller.signal])
    let record: BindingRecord | undefined
    const ctx: CloudBindingContext = {
      assistantId,
      conversationId,
      deviceId: session.deviceId,
      signal,
      active: () => {
        if (!record || record.revoked || signal.aborted) throw new Error(STOPPED_MESSAGE)
      },
      stop: () => {
        if (record) this.stopBinding(session, record)
      },
    }
    let instance: DeviceBinding
    try {
      instance = this.bind(ctx)
    } catch {
      controller.abort()
      return undefined
    }
    record = {
      assistantId,
      conversationId,
      ctx,
      instance,
      revoked: false,
      phase: 'idle',
      queued: undefined,
      detach: async () => {
        controller.abort()
        try {
          await instance.dispose()
        } catch {
          // ignore dispose failures
        }
      },
    }
    return record
  }

  /**
   * 同步撤销 record：作废、立即 abort 并调用 dispose，记录已撤销 assistantId。
   * 绝不等待正在运行的 execute。撤销一旦发生即不可逆：active() 必然 throw，
   * signal 保持 aborted，晚到的 poll 不能将其恢复。
   */
  private revoke(record: BindingRecord | undefined): Promise<void> {
    if (!record || record.revoked) return Promise.resolve()
    record.revoked = true
    record.queued = undefined
    record.phase = 'idle'
    this.rememberRevoked(record.assistantId)
    return record.detach()
  }

  private stopBinding(session: Session, record: BindingRecord): void {
    if (session.ended || this.session !== session || record.revoked) return
    if (session.record !== record) return
    session.record = undefined
    // 先原子作废并立即 dispose，不等待旧执行就向 server 发一次 cancel。
    session.cleanup = Promise.all([session.cleanup, this.revoke(record)]).then(() => {})
    void (async () => {
      try {
        await this.request(session, 'cancel', { assistantId: record.assistantId }, OK, session.controller.signal, SHORT_TIMEOUT_MS)
      } catch {
        if (!session.ended && this.session === session && !session.record) await this.failSession(session)
      }
    })()
  }

  private async request<T>(
    session: Session,
    op: 'connect' | 'poll' | 'reply' | 'cancel',
    body: unknown,
    dataSchema: z.ZodType<T>,
    signal: AbortSignal,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    this.connection.project?.check()
    const token = this.connection.token()
    if (!token) throw new Error('missing token')
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    deadline.throwIfAborted()
    let response: Response
    try {
      response = await fetch(`${session.base}/api/agent/computer-use/${op}`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Origin: session.base,
          'X-Best-Computer-Id': session.deviceId,
          'X-Best-Computer-Key': session.key,
        },
        body: JSON.stringify(body),
        signal: deadline,
      })
    } catch {
      throw new Error('request failed')
    }
    if (!response.ok || response.redirected) {
      await response.body?.cancel().catch(() => {})
      throw new Error('request failed')
    }
    if (!/^application\/json(;|$)/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel().catch(() => {})
      throw new Error('bad response')
    }
    let raw: unknown
    try {
      raw = await response.json()
    } catch {
      throw new Error('bad response')
    }
    const parsed = successResponseSchema(dataSchema).safeParse(raw)
    if (!parsed.success) throw new Error('bad response')
    return parsed.data.data
  }

  private async disconnect(session: Session): Promise<void> {
    try {
      const token = this.connection.token()
      if (!token) return
      const response = await fetch(`${session.base}/api/agent/computer-use/disconnect`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Origin: session.base,
          'X-Best-Computer-Id': session.deviceId,
          'X-Best-Computer-Key': session.key,
        },
        body: '{}',
        signal: AbortSignal.timeout(SHORT_TIMEOUT_MS),
      })
      await response.body?.cancel().catch(() => {})
    } catch {
      // best effort
    }
  }
}
