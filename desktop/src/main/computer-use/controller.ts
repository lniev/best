import { randomUUID } from 'node:crypto'
import {
  COMPUTER_USE_PREVIEW_MAX_LENGTH,
  COMPUTER_USE_GRANTS_MAX,
  computerUseGrantSchema,
  type ComputerUseCommand,
  type ComputerUseGrant,
  type ComputerUseState,
} from '@best/contracts'
import { ensure } from '../agent/errors'
import type { HostTurn } from '../agent/registry'
import { createCloudActions } from './cloud-actions'
import {
  CloudComputerClient,
  type CloudBinding,
  type CloudBindingContext,
  type CloudConnection,
} from './cloud-client'
import { consentSubject, consentText, type ConsentSubject } from './consent'
import { startComputerUseMcp } from './mcp'
import { connectComputerUse, probeComputerUse, type ComputerUseSession } from './provider'

export type ComputerUseMcp = { name: string; url: string; token: string }
type Call = ComputerUseSession['call']
type ToolName = Parameters<Call>[0]
type ToolResult = Awaited<ReturnType<Call>>
type Entry = ComputerUseState['history'][number]
type Reason = 'finished' | 'stopped' | 'error'
type GrantSource = ComputerUseGrant['source']
const ASK_TIMEOUT = 75_000
const DISCARD_WAIT = 1_500
const SESSION_LABEL = 'Allow for this session'
const APPROVE_CHOICE = '本轮允许'
const FOREVER_CHOICE = '始终允许'
const LABELS: Record<ToolName, string> = {
  cua_get_api_reference: '查看电脑操作说明',
  cua_run_code: '操作电脑',
  cua_reset: '重置电脑操作',
}
/** 只使用固定中文文案；任何失败都不透出原始异常。 */
const MSG = {
  unavailable: '电脑操作不可用：内置执行器未安装或权限不完整。',
  locked: '电脑已锁定，无法操作。',
  busy: '电脑正被其他任务占用，请稍后再试。',
  idle: '没有进行中的电脑操作。',
  approval: '该授权申请已失效。',
  cancelled: '电脑操作已取消。',
  failed: '电脑操作执行失败。',
  closing: '电脑操作正在关闭。',
  cloudUnsupported: '当前版本不支持云端电脑操作。',
  grantFailed: '记住授权失败，本次操作未获授权。',
} as const
const SAFE = new Set<string>(Object.values(MSG))

const clip = (value: string, max: number): string => {
  if (value.length <= max) return value
  const cut = value.slice(0, max)
  const last = cut.charCodeAt(cut.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut
}

/** 摘要只保留短而安全的描述：拒绝链接、凭据类字样、长文本与代码内容。 */
function actionOf(name: ToolName, args: Record<string, unknown>): string {
  const label = LABELS[name]
  if (name !== 'cua_run_code') return label
  const raw = typeof args.description === 'string' ? args.description : ''
  let out = ''
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0
    if (code >= 0x20 && !(code >= 0x7f && code <= 0x9f)) out += ch
    if (out.length > 160) break
  }
  out = out.replace(/\s+/g, ' ').trim()
  const sensitive =
    /:\/\/|www\.|[\w.+-]+@[\w-]+\.|token|bearer|password|passwd|secret|api[ _-]?key|authorization|cookie|代码|密钥|密码|\bcode\b/i
  if (sensitive.test(out) || out.length > 80 || /[A-Za-z0-9+/_=-]{24,}/.test(out)) return label
  return clip(out, 256) || label
}

/** 授权作用域：同账号 + 来源 + 类型 + 稳定主题摘要，绝不按名称授权。 */
const grantScope = (grant: Pick<ComputerUseGrant, 'source' | 'kind' | 'subjectId'>): string =>
  [grant.source, grant.kind, grant.subjectId].join('\0')

function validGrants(input: unknown): ComputerUseGrant[] {
  if (!Array.isArray(input)) return []
  const ids = new Set<string>()
  const scopes = new Set<string>()
  const out: ComputerUseGrant[] = []
  for (const item of input) {
    if (out.length >= COMPUTER_USE_GRANTS_MAX) break
    const parsed = computerUseGrantSchema.safeParse(item)
    if (!parsed.success) continue
    const grant = parsed.data
    if (grant.source === 'cloud' && grant.kind === 'input') continue
    const scope = grantScope(grant)
    if (ids.has(grant.id) || scopes.has(scope)) continue
    ids.add(grant.id)
    scopes.add(scope)
    out.push(grant)
  }
  return out
}

const failure = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true })
const safeMessage = (error: unknown): string =>
  error instanceof Error && SAFE.has(error.message) ? error.message : MSG.failed

/** 本机与云端共用的图像能力判断：仅依赖模型是否接受图片输入。 */
type ImageCapableTurn = { readonly model?: { readonly images?: boolean } }

function modelResult(result: ToolResult, turn: ImageCapableTurn): ToolResult {
  if (turn.model?.images !== false) return result
  const content = result.content.filter((block): block is Extract<ToolResult['content'][number], { type: 'text' }> =>
    block.type === 'text',
  )
  const dropped = result.content.length - content.length
  if (dropped > 0) {
    content.push({ type: 'text', text: `当前模型不支持图片输入，已省略本次返回的 ${dropped} 张截图（界面仍会显示预览）。` })
  }
  return result.isError ? { content, isError: true } : { content }
}

export type ComputerUseControllerOptions = {
  userId: number
  enabled: boolean
  valid: () => boolean
  publish: (state: ComputerUseState) => void
  saveEnabled: (enabled: boolean) => void
  cloud?: CloudConnection
  cloudEnabled?: boolean
  remembered?: ComputerUseGrant[]
  savePreferences?: (cloudEnabled: boolean, remembered: ComputerUseGrant[]) => void
}

type BindingContext = Pick<HostTurn, 'signal' | 'model' | 'recordImages'> & {
  task: { id: string; projectId: string; conversationId: string; compact?: boolean; permission?: string }
  active(): void
}
interface Binding {
  turn: BindingContext
  agentName: string
  stop: () => void
  controller: AbortController
  endpoint?: { mcp: ComputerUseMcp; dispose(): void }
  isCloud?: boolean
  /** 本次绑定已使用的已记住授权 id，撤销时据此终止当前任务。 */
  usedGrantIds: Set<string>
  /** 本次绑定内用户已拒绝的主题（仅内存），避免同一任务重复弹窗。 */
  denied?: Set<string>
  session?: Promise<ComputerUseSession>
  queue: Promise<void>
  close?: Promise<void>
  entry?: Entry
  onAbort: () => void
}

export class ComputerUseController {
  private state: ComputerUseState
  private readonly bindings = new Set<Binding>()
  private owner?: Binding
  private pending?: {
    id: string
    resolve: (choice: number | null) => void
    binding: Binding
    subject?: ConsentSubject
    source: GrantSource
    grantId?: string
    grantKey?: string
    grantName?: string
    canRemember: boolean
    expire: () => void
    at: number
  }
  private probing?: Promise<void>
  private closing?: Promise<void>
  private cloudEnabled = false
  private cloudPreferred = false
  private cloud?: CloudComputerClient
  private cloudEpoch = 0
  private cloudStart?: Promise<void>

  constructor(private readonly options: ComputerUseControllerOptions) {
    const remembered = validGrants(options.remembered)
    const enabled = options.enabled
    this.cloudPreferred = enabled && options.cloudEnabled === true
    this.state = {
      userId: options.userId, revision: 0, enabled, installed: false, accessibility: false,
      screenRecording: false, locked: false, phase: 'idle', history: [], allowedApps: [],
      remembered,
    }
  }

  async request(command: ComputerUseCommand): Promise<ComputerUseState> {
    ensure(this.closing === undefined && this.options.valid(), MSG.closing)
    switch (command.op) {
      case 'status':
        if (this.state.revision === 0) {
          await this.probe()
          await this.autoCloud()
        }
        return structuredClone(this.state)
      case 'refresh':
        await this.probe()
        await this.autoCloud()
        return structuredClone(this.state)
      case 'enable':
        this.options.saveEnabled(command.enabled)
        if (command.enabled) {
          this.patch({ enabled: true, phase: this.state.phase === 'stopped' ? 'idle' : this.state.phase })
          await this.probe()
        } else {
          this.patch({ enabled: false, history: [], preview: undefined })
          this.stopAll()
          this.cloudPreferred = false
          await this.closeCloud()
        }
        return structuredClone(this.state)
      case 'cloud':
        if (command.enabled) {
          ensure(this.state.enabled && this.options.cloud, MSG.cloudUnsupported)
          this.persistPreferences(true)
          this.cloudPreferred = true
          await this.startCloud()
        } else {
          this.cloudPreferred = false
          this.persistPreferences(false)
          await this.closeCloud()
        }
        return structuredClone(this.state)
      case 'stop':
        ensure(this.owner !== undefined && this.owner.turn.task.id === command.taskId, MSG.idle)
        this.stopOwner()
        return structuredClone(this.state)
      case 'decide': {
        const pending = this.pending
        const approval = this.state.approval
        ensure(pending !== undefined && approval?.id === command.id && pending.id === approval.id, MSG.approval)
        ensure(
          pending.binding === this.owner &&
            this.alive(pending.binding) &&
            Date.now() - pending.at < ASK_TIMEOUT,
          MSG.approval,
        )
        const choice = command.choice
        const scoped =
          pending.subject !== undefined && pending.grantKey !== undefined && pending.grantName !== undefined
        ensure(
          choice === null ||
            choice === 0 ||
            (choice === 1 && pending.canRemember && scoped),
          MSG.approval,
        )
        if (choice === 1) {
          ensure(
            pending.grantId !== undefined &&
              pending.subject !== undefined &&
              pending.grantKey !== undefined &&
              pending.grantName !== undefined,
            MSG.approval,
          )
          const grant: ComputerUseGrant = {
            id: pending.grantId,
            source: pending.source,
            kind: pending.subject.kind === 'input' ? 'input' : 'app',
            name: pending.grantName,
            subjectId: pending.grantKey,
          }
          try {
            this.addGrant(grant)
            pending.binding.usedGrantIds.add(grant.id)
          } catch {
            // 持久化失败拒绝本次授权，不静默放行。
            pending.expire()
            ensure(false, MSG.grantFailed)
          }
        }
        pending.resolve(choice)
        return structuredClone(this.state)
      }
      case 'forget': {
        const target = this.state.remembered?.find((grant) => grant.id === command.id)
        const next = (this.state.remembered ?? []).filter((grant) => grant.id !== command.id)
        if (target === undefined) return structuredClone(this.state)
        this.persistPreferences(this.cloudPreferred, next)
        this.patch({ remembered: next })
        if (this.owner?.usedGrantIds.has(target.id)) this.stopOwner()
        for (const binding of [...this.bindings]) {
          if (binding.usedGrantIds.has(target.id)) void this.release(binding, 'stopped')
        }
        return structuredClone(this.state)
      }
      case 'clear':
        if (this.owner === undefined) this.patch({ history: [], phase: this.cloudEnabled ? this.state.phase : 'idle', preview: undefined })
        return structuredClone(this.state)
      default:
        ensure(false, '不支持的电脑操作')
    }
  }

  close(): Promise<void> {
    if (this.closing !== undefined) return this.closing
    this.cloudEnabled = false
    const cloud = this.closeCloud()
    this.patch({ enabled: false, history: [], preview: undefined, phase: 'stopped' })
    this.closing = Promise.resolve()
      .then(async () => {
        const bindings = [...this.bindings]
        this.stopAll()
        await Promise.all([...bindings.map((b) => this.release(b, 'stopped')), cloud])
      })
      .then(() => undefined)
    return this.closing
  }

  private cloudClient(epoch: number): CloudComputerClient {
    const connection = this.options.cloud
    ensure(connection, MSG.cloudUnsupported)
    const client = new CloudComputerClient(
      connection,
      (context) => this.bindCloud(context, epoch),
      (status) => {
        if (epoch !== this.cloudEpoch || !this.cloudEnabled || this.closing !== undefined || !this.options.valid()) return
        this.patch({ cloud: status })
      },
    )
    this.cloud = client
    return client
  }

  private startCloud(): Promise<void> {
    if (this.cloud !== undefined && this.state.cloud?.phase !== 'error') return Promise.resolve()
    this.cloudStart ??= this.openCloud().finally(() => {
      this.cloudStart = undefined
    })
    return this.cloudStart
  }

  private async openCloud(): Promise<void> {
    ensure(this.options.cloud, MSG.cloudUnsupported)
    this.cloudEnabled = true
    const epoch = ++this.cloudEpoch
    if (!this.ready() || this.probing !== undefined) await this.probe()
    if (epoch !== this.cloudEpoch) return
    if (
      !this.cloudEnabled || this.closing !== undefined || !this.options.valid() ||
      !this.state.enabled || !this.ready()
    ) {
      await this.closeCloud()
      return
    }
    if (this.cloud !== undefined && this.state.cloud?.phase !== 'error') return
    // 重复开启：先关闭旧连接再重新连接，避免同一链接两套会话。
    const previous = this.cloud
    if (previous !== undefined) {
      this.cloud = undefined
      await previous.close().catch(() => {})
      if (epoch !== this.cloudEpoch) return
    }
    if (!this.cloudEnabled || this.closing !== undefined || !this.options.valid()) return
    this.cloudClient(epoch).start()
  }

  /** 首次成功预检（或启用回退）后按偏好自动连接云端，避免重复并发。 */
  private async autoCloud(): Promise<void> {
    if (!this.cloudPreferred || this.cloudEnabled || !this.ready() || !this.options.cloud) return
    if (this.closing !== undefined || !this.options.valid() || !this.state.enabled) return
    try {
      await this.startCloud()
    } catch {
      // 自动连接失败保留偏好，允许用户手动重连。
    }
  }

  private persistPreferences(cloudEnabled: boolean, remembered?: ComputerUseGrant[]): void {
    this.options.savePreferences?.(cloudEnabled, structuredClone(remembered ?? this.state.remembered ?? []))
  }

  private addGrant(grant: ComputerUseGrant): void {
    const current = this.state.remembered ?? []
    const scope = grantScope(grant)
    const scopes = new Map(current.map((item) => [item.id, grantScope(item)]))
    const next = [
      ...current.filter((item) => item.id !== grant.id && scopes.get(item.id) !== scope),
      grant,
    ].slice(-COMPUTER_USE_GRANTS_MAX)
    this.persistPreferences(this.cloudPreferred, next)
    this.patch({ remembered: next })
  }

  private async closeCloud(): Promise<void> {
    this.cloudEpoch++
    this.cloudEnabled = false
    const client = this.cloud
    if (client === undefined) {
      if (this.closing === undefined && this.options.valid()) this.patch({ cloud: { phase: 'off' } })
      return
    }
    this.cloud = undefined
    try {
      await client.close()
    } catch {
      // 关闭失败不影响本机撤销
    }
    if (this.closing === undefined && this.options.valid()) this.patch({ cloud: { phase: 'off' } })
  }

  /** 云端绑定：同步建立，独立于 HostTurn，复用本机 controller 的 owner/审批/停止/清理。 */
  private bindCloud(context: CloudBindingContext, epoch: number): CloudBinding {
    const controller = new AbortController()
    const turn: BindingContext = {
      task: { id: context.assistantId, projectId: context.deviceId, conversationId: context.conversationId },
      signal: AbortSignal.any([controller.signal, context.signal]),
      active: () => context.active(),
    }
    let binding: Binding
    binding = {
      turn, agentName: 'Everon Cloud', stop: () => context.stop(), controller,
      queue: Promise.resolve(), isCloud: true,
      usedGrantIds: new Set(),
      onAbort: () => void this.release(binding, this.cloudReleaseReason(binding)),
    }
    context.signal.addEventListener('abort', binding.onAbort, { once: true })
    this.bindings.add(binding)
    const actions = createCloudActions((name, args, callSignal) => this.run(binding, name, args, callSignal))
    return {
      execute: async (action, actionSignal) => {
        if (epoch !== this.cloudEpoch || !this.alive(binding) || actionSignal.aborted) {
          return { ok: false, text: MSG.cancelled }
        }
        try {
          const result = await actions(action, actionSignal)
          if (epoch !== this.cloudEpoch || !this.alive(binding) || actionSignal.aborted) {
            return { ok: false, text: MSG.cancelled }
          }
          return result
        } catch {
          return { ok: false, text: actionSignal.aborted ? MSG.cancelled : MSG.failed }
        }
      },
      dispose: async () => {
        await this.release(binding, this.cloudReleaseReason(binding))
      },
    }
  }

  /** 云端正常结束（无执行中任务/审批且功能仍开启）按 finished 收尾，残留 running 记录记为 cancelled。 */
  private cloudReleaseReason(binding: Binding): Reason {
    const busy = this.owner === binding && (binding.entry !== undefined || this.pending !== undefined || this.state.approval !== undefined)
    return !this.cloudEnabled || busy ? 'stopped' : 'finished'
  }

  async bind(turn: HostTurn, agentName: string, stop: () => void) {
    const context: BindingContext = { ...turn, active: () => turn.active() }
    if (!this.canBind(context)) return undefined
    if (!this.ready() || this.probing !== undefined) await this.probe()
    if (!this.canBind(context) || !this.ready()) return undefined
    let binding: Binding
    binding = {
      turn: context, agentName: clip(agentName.trim() || 'agent', 256), stop, controller: new AbortController(),
      queue: Promise.resolve(), usedGrantIds: new Set(),
      onAbort: () => void this.release(binding, 'stopped'),
    }
    const signal = AbortSignal.any([binding.controller.signal, context.signal])
    context.signal.addEventListener('abort', binding.onAbort, { once: true })
    this.bindings.add(binding)
    try {
      const started = await startComputerUseMcp((name, args, callSignal) => this.run(binding, name, args, callSignal), signal)
      if (signal.aborted || !this.bindings.has(binding) || !this.canBind(context) || !this.ready()) {
        started.dispose()
        throw new Error(MSG.cancelled)
      }
      binding.endpoint = started
      return { mcp: started.mcp, dispose: () => this.release(binding, 'finished') }
    } catch {
      await this.release(binding, 'stopped')
      return undefined
    }
  }

  private canBind(turn: BindingContext): boolean {
    return (
      !turn.signal.aborted && this.closing === undefined && this.state.enabled && this.options.valid() &&
      !turn.task.compact && turn.task.permission !== 'read-only'
    )
  }

  private trusted(): boolean {
    return this.closing === undefined && this.options.valid()
  }

  private patch(next: Partial<ComputerUseState>): void {
    this.state = { ...this.state, ...next, revision: this.state.revision + 1 }
    if (this.options.valid() && this.closing === undefined) {
      try {
        this.options.publish(structuredClone(this.state))
      } catch {
        // 外层发布失败不影响状态。
      }
    }
  }

  private probe(): Promise<void> {
    this.probing ??= (async () => {
      const allowed = () => this.closing === undefined && this.options.valid()
      const lost = () => {
        if (this.owner !== undefined) this.stopOwner()
      }
      try {
        const result = await probeComputerUse()
        if (!allowed()) {
          lost()
          return
        }
        const installed = result.installed === true
        const next = {
          installed, accessibility: installed && result.accessibility === true,
          screenRecording: installed && result.screenRecording === true, locked: installed && result.locked === true,
          version: typeof result.version === 'string' && result.version ? clip(result.version, 128) : undefined,
        }
        const ok = next.installed && next.accessibility && next.screenRecording && !next.locked
        if (ok) {
          this.patch({ ...next, error: undefined })
          return
        }
        const message = next.locked ? MSG.locked : MSG.unavailable
        if (this.owner !== undefined) this.stopOwner()
        this.patch({ ...next, error: message })
      } catch {
        if (!allowed()) {
          lost()
          return
        }
        if (this.owner !== undefined) this.stopOwner()
        this.patch({ installed: false, accessibility: false, screenRecording: false, locked: false, error: MSG.unavailable })
      }
    })().finally(() => { this.probing = undefined })
    return this.probing
  }

  private ready(): boolean {
    return this.state.installed && this.state.accessibility && this.state.screenRecording && !this.state.locked
  }

  private stopAll(): void {
    const owner = this.owner
    this.stopOwner()
    for (const binding of [...this.bindings]) if (binding !== owner) void this.release(binding, 'stopped')
    this.patch({
      taskId: undefined, projectId: undefined, conversationId: undefined, agentName: undefined,
      action: undefined, approval: undefined, allowedApps: [], error: undefined, phase: 'stopped',
    })
  }

  private stopOwner(): void {
    const binding = this.owner
    if (binding === undefined) return
    void this.release(binding, 'stopped')
    try {
      binding.stop()
    } catch {
      // 停止回调异常不影响撤销。
    }
  }

  /** 幂等释放：同步移除连接与授权，关闭会话，仅 owner 负责结清展示状态。 */
  private release(binding: Binding, reason: Reason): Promise<void> {
    if (binding.close !== undefined) return binding.close
    if (!this.bindings.has(binding)) return Promise.resolve()
    const wasOwner = this.owner === binding
    if (wasOwner) this.owner = undefined
    this.bindings.delete(binding)
    binding.turn.signal.removeEventListener('abort', binding.onAbort)
    binding.controller.abort()
    binding.endpoint?.dispose()
    binding.endpoint = undefined
    if (wasOwner) {
      if (this.pending !== undefined) this.pending.resolve(null)
      const entry = binding.entry
      binding.entry = undefined
      const status = { finished: 'completed', stopped: 'cancelled', error: 'failed' }[reason] as Entry['status']
      // 已取消或已失败的操作保留原状态，不因异常释放被误标为 completed。
      const history = this.state.history.map((item) =>
        item.status === 'running' && (item === entry || reason !== 'finished')
          ? { ...item, status: item === entry ? status : 'cancelled' }
          : item,
      )
      this.patch({
        taskId: undefined, projectId: undefined, conversationId: undefined, agentName: undefined,
        action: undefined, approval: undefined, allowedApps: [], error: reason === 'error' ? MSG.failed : undefined,
        history: history.slice(-50), phase: reason === 'stopped' ? 'stopped' : 'idle',
        ...(reason !== 'finished' ? { preview: undefined } : {}),
      })
    }
    const session = binding.session
    binding.session = undefined
    binding.close = (async () => {
      if (session === undefined) return
      const opened = await Promise.race([
        session.catch(() => undefined),
        new Promise<undefined>((resolve) => {
          const timer = setTimeout(() => resolve(undefined), DISCARD_WAIT)
          timer.unref?.()
        }),
      ])
      await opened?.close().catch(() => undefined)
    })()
    return binding.close
  }

  private run(binding: Binding, name: ToolName, args: Record<string, unknown>, callSignal: AbortSignal): Promise<ToolResult> {
    const result = binding.queue.then(() => this.call(binding, name, args, callSignal))
    binding.queue = result.then(() => undefined, () => undefined)
    return result
  }

  private alive(binding: Binding): boolean {
    const { task } = binding.turn
    return (
      this.bindings.has(binding) && this.trusted() && !binding.controller.signal.aborted &&
      !binding.turn.signal.aborted && !task.compact && task.permission !== 'read-only' &&
      (!binding.isCloud || this.cloudEnabled)
    )
  }

  private async call(binding: Binding, name: ToolName, args: Record<string, unknown>, callSignal: AbortSignal): Promise<ToolResult> {
    if (!this.alive(binding) || callSignal.aborted) return failure(MSG.cancelled)
    if (this.owner !== undefined && this.owner !== binding) return failure(MSG.busy)
    if (!this.ready()) return failure(this.state.locked ? MSG.locked : MSG.unavailable)
    const onCallAbort = () => void this.release(binding, 'stopped')
    callSignal.addEventListener('abort', onCallAbort, { once: true })
    const signal = AbortSignal.any([callSignal, binding.controller.signal, binding.turn.signal])
    const { task } = binding.turn
    const entry: Entry = { label: actionOf(name, args), at: Date.now(), status: 'running' }
    let recorded = false
    try {
      binding.turn.active()
      if (!this.alive(binding) || signal.aborted) return failure(MSG.cancelled)
      if (this.owner !== undefined && this.owner !== binding) return failure(MSG.busy)
      if (this.owner === undefined) {
        this.owner = binding
        this.patch({
          taskId: task.id, projectId: task.projectId, conversationId: task.conversationId,
          agentName: binding.agentName, allowedApps: [], error: undefined,
          history: [], preview: undefined, action: undefined, approval: undefined,
        })
      }
      binding.entry = entry
      recorded = true
      this.patch({
        phase: 'starting', action: entry.label, approval: undefined, error: undefined,
        history: [...this.state.history, entry].slice(-50),
      })
      const session = await this.session(binding)
      if (!this.alive(binding) || signal.aborted) return failure(MSG.cancelled)
      binding.turn.active()
      if (this.owner !== binding) return failure(MSG.cancelled)
      this.patch({ phase: 'running' })
      const result = await session.call(name, args, signal)
      if (!this.alive(binding) || signal.aborted || this.owner !== binding) return failure(MSG.cancelled)
      binding.turn.active()
      // 工具异常交还 Agent 自行更正，保持当前连接并正常收尾本次记录，不提前返回。
      const preview = this.previewOf(result)
      if (binding.entry === entry) {
        entry.status = result.isError ? 'failed' : 'completed'
        binding.entry = undefined
      }
      this.patch({
        phase: 'ready', action: undefined, error: result.isError ? MSG.failed : undefined,
        preview: preview ?? this.state.preview,
        history: this.state.history.map((item) => (item === entry ? { ...entry } : item)),
      })
      if (!binding.isCloud) this.recordImages(binding, result)
      return modelResult(result, binding.turn)
    } catch (error) {
      const message = safeMessage(error)
      if (recorded && this.owner === binding && this.alive(binding)) {
        entry.status = message === MSG.cancelled ? 'cancelled' : 'failed'
        if (binding.entry === entry) binding.entry = undefined
        this.patch({ history: this.state.history.map((item) => (item === entry ? { ...entry } : item)) })
      }
      if (message !== MSG.cancelled && this.alive(binding)) {
        if (this.owner === binding) this.patch({ phase: 'error', error: message, action: undefined, preview: undefined })
        await this.release(binding, 'error')
      }
      return failure(message)
    } finally {
      callSignal.removeEventListener('abort', onCallAbort)
    }
  }

  private session(binding: Binding): Promise<ComputerUseSession> {
    if (binding.session !== undefined) return binding.session
    const signal = AbortSignal.any([binding.controller.signal, binding.turn.signal])
    const session = connectComputerUse(signal, (message, labels, askSignal) =>
      this.ask(binding, message, labels, askSignal),
    )
    binding.session = session
    session.catch(() => {
      if (binding.session === session) binding.session = undefined
    })
    return session
  }

  private ask(binding: Binding, message: string, labels: string[], askSignal: AbortSignal): Promise<number | null> {
    if (!this.alive(binding) || this.owner !== binding || askSignal.aborted || this.pending !== undefined) {
      return Promise.resolve(null)
    }
    const subject = consentSubject(message, labels)
    const approveIndex = labels.indexOf(SESSION_LABEL)
    if (subject === undefined || approveIndex < 0) return Promise.resolve(null)
    const source: GrantSource = binding.isCloud ? 'cloud' : 'local'
    // 云端禁止全局键盘鼠标控制，本机独立授权。
    if (source === 'cloud' && subject.kind === 'input') return Promise.resolve(null)
    const grantKey = subject.subjectId
    const grantName = subject.kind === 'input' ? subject.label : subject.app
    const remembered =
      grantKey !== undefined
        ? this.state.remembered?.find(
            (grant) =>
              grant.source === source &&
              grant.kind === subject.kind &&
              grant.subjectId === grantKey,
          )
        : undefined
    if (remembered !== undefined) {
      // 已记住授权：匹配后直接放行对应选项，并更新 allowedApps。
      binding.usedGrantIds.add(remembered.id)
      if (subject.kind === 'app') {
        const allowedApps = this.state.allowedApps.includes(subject.app)
          ? this.state.allowedApps
          : [...this.state.allowedApps, subject.app].slice(0, 64)
        this.patch({ allowedApps })
      }
      return Promise.resolve(approveIndex)
    }
    if (binding.denied !== undefined && this.isDenied(binding.denied, subject)) return Promise.resolve(null)
    const canRemember =
      grantKey !== undefined &&
      this.canRemember() &&
      (this.state.remembered?.length ?? 0) < COMPUTER_USE_GRANTS_MAX
    return new Promise<number | null>((resolve) => {
      const id = randomUUID()
      let settled = false
      const finish = (choice: number | null) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        askSignal.removeEventListener('abort', onAbort)
        if (this.pending?.resolve === finish) this.pending = undefined
        const allow = choice !== null
        if (!allow) {
          const denied = (binding.denied ??= new Set<string>())
          if (subject.kind === 'input') denied.add('input\0*')
          else if (grantKey !== undefined) denied.add(`app\0${grantKey}`)
          else if (subject.app !== '') denied.add(`name\0${subject.app}`)
        }
        if (allow && this.owner === binding && this.alive(binding) && !askSignal.aborted) {
          if (subject.kind === 'app') {
            const allowedApps = this.state.allowedApps.includes(subject.app)
              ? this.state.allowedApps
              : [...this.state.allowedApps, subject.app].slice(0, 64)
            this.patch({ allowedApps })
          }
          this.patch({ phase: 'running', approval: undefined })
          resolve(approveIndex)
        } else {
          if (this.owner === binding && this.state.approval?.id === id) {
            this.patch({
              approval: undefined,
              phase: this.state.phase === 'waiting' ? 'running' : this.state.phase,
            })
          }
          resolve(null)
        }
      }
      const onAbort = () => finish(null)
      const timer = setTimeout(() => finish(null), ASK_TIMEOUT)
      timer.unref?.()
      askSignal.addEventListener('abort', onAbort, { once: true })
      const grantId = canRemember ? randomUUID() : undefined
      this.pending = {
        id, resolve: finish, binding, subject, source,
        grantId,
        grantKey,
        grantName: canRemember ? grantName : undefined,
        canRemember,
        expire: () => finish(null),
        at: Date.now(),
      }
      this.patch({
        approval: {
          id,
          message: consentText(subject, canRemember),
          choices: canRemember ? [APPROVE_CHOICE, FOREVER_CHOICE] : [APPROVE_CHOICE],
        },
        phase: 'waiting', action: undefined,
      })
    })
  }

  private canRemember(): boolean {
    return typeof this.options.savePreferences === 'function'
  }

  /** 同一绑定内按 kind+subjectId 拒绝；无 id 的应用按名称兜底拒绝。 */
  private isDenied(denied: Set<string>, subject: ConsentSubject): boolean {
    if (subject.kind === 'input') return denied.has('input\0*')
    if (subject.subjectId !== undefined) {
      return denied.has(`app\0${subject.subjectId}`) || denied.has(`name\0${subject.app}`)
    }
    return denied.has(`name\0${subject.app}`)
  }

  private recordImages(binding: Binding, result: ToolResult): void {
    const images = result.content.flatMap((block) =>
      block.type === 'image' ? [{ data: block.data, mimeType: block.mimeType }] : [],
    )
    if (images.length === 0) return
    try {
      if (!this.alive(binding) || binding.turn.signal.aborted) return
      binding.turn.recordImages?.(images)
    } catch {
      // 记录图像失败不影响工具结果。
    }
  }

  private previewOf(result: ToolResult): ComputerUseState['preview'] | undefined {
    let last: Extract<ToolResult['content'][number], { type: 'image' }> | undefined
    for (const block of result.content) if (block.type === 'image') last = block
    if (last === undefined) return undefined
    const dataUrl = `data:${last.mimeType};base64,${last.data}`
    if (dataUrl.length > COMPUTER_USE_PREVIEW_MAX_LENGTH) return undefined
    return { dataUrl, at: Date.now() }
  }
}
