import { createHash, randomUUID } from 'node:crypto'
import {
  automationDeviceReplySchema,
  automationSpecSchema,
  localTaskSchema,
  successResponseSchema,
  type AutomationBridgeReply,
  type AutomationBridgeRequest,
  type AutomationLease,
  type AutomationSpec,
  type GuideTopic,
  type LocalTask,
} from '@best/contracts'
import { AgentError, ensure } from '../agent/errors'
import type { CloudConnection } from '../computer-use/cloud-client'
import type { ProjectCatalog } from '../projects/catalog'
import type { AgentSettings } from '../tasks/agent-settings'
import type { Start } from '../tasks/turn-input'
import { automationPrompt, publishReport, readReport } from './report'
import { learningPlan } from './learning-plan'

type Running = { task: LocalTask; settled: Promise<void>; controller: AbortController }

type Options = {
  deviceId: string
  signal: AbortSignal
  connection?: CloudConnection
  projects: ProjectCatalog
  study(projectId: string): { topics: GuideTopic[]; names: string[] }
  agents(): AgentSettings
  start(command: Start): Running
  persist(): void
  check(): void
}

type Execute = Extract<AutomationBridgeRequest, { op: 'execute' }>
const deviceReply = successResponseSchema(automationDeviceReplySchema)

export class DesktopAutomations {
  private nextStudyCheck = 0
  private syncingStudy = false
  private ticket?: { id: string; expires: number; spec: AutomationSpec; digest: string }
  private active = false

  constructor(private readonly options: Options) {}

  // Never read a map to send it unless an active cloud lesson has opted in.
  // Keep the private state, source paths and grades inside the main process.
  async syncStudy(force = false) {
    const { connection, deviceId, signal, projects, check } = this.options
    if (!connection || signal.aborted || this.syncingStudy || (!force && Date.now() < this.nextStudyCheck)) return
    this.syncingStudy = true
    this.nextStudyCheck = Date.now() + 5 * 60_000
    const send = async (plan?: string) => {
      check()
      const response = await fetch(connection.api + '/api/agent/automations/device', {
        method: 'POST',
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + connection.token(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ op: 'study', deviceId, plan }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      })
      if (!response.ok) return false
      const { data } = deviceReply.parse(await response.json())
      check()
      return data.wantsStudy === true
    }
    try {
      if (!(await send())) return
      const project = projects.list().find((item) => item.authorized && !item.projectless)
      if (!project) return
      projects.project(project.id)
      const { topics, names } = this.options.study(project.id)
      const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())
      const plan = learningPlan(topics, names, day)
      if (plan) await send(plan)
    } catch {
      // Offline or expired session. Keep the prior lesson plan and try on a later poll.
    } finally {
      this.syncingStudy = false
    }
  }

  private binding(spec: AutomationSpec) {
    const { deviceId, projects } = this.options
    ensure(spec.executor === 'desktop' && spec.deviceId === deviceId && spec.projectId, '此订阅不属于当前设备')
    const agentId = localTaskSchema.shape.agentId.parse(spec.agentId)
    const adapter = this.options.agents().require(agentId)
    const project = projects.project(spec.projectId)
    const record = projects.get(spec.projectId)
    ensure(!record.projectless, '请为自动化选择项目文件夹')
    const modelId = this.options.agents().describe(adapter).defaultModelId ?? 'default'
    const digest = createHash('sha256')
      // PostgreSQL jsonb does not preserve key order. Normalize both the
      // desktop form and the server's lease in the same schema order.
      .update(
        JSON.stringify([
          automationSpecSchema.parse(spec),
          adapter.executable,
          adapter.fingerprint,
          modelId,
          record.identity,
        ]),
      )
      .digest('hex')
    return { agentId, modelId, project, record, digest }
  }

  async request(request: AutomationBridgeRequest): Promise<AutomationBridgeReply> {
    const { deviceId, projects, agents } = this.options
    this.options.check()
    switch (request.op) {
      case 'list':
        void this.syncStudy()
        return {
          op: 'list',
          desktop: {
            deviceId,
            projects: projects
              .list()
              .filter((p) => p.authorized && !p.projectless)
              .map((p) => ({ id: p.id, name: p.alias || p.name })),
            agents: agents()
              .list()
              .filter((a) => a.available && a.id !== 'best-local')
              .map(({ id, name }) => ({ id, name })),
          },
        }
      case 'prepare': {
        const { spec } = request
        automationPrompt(spec)
        const { digest } = this.binding(spec)
        this.ticket = { id: randomUUID(), expires: Date.now() + 120000, spec, digest }
        return { op: 'prepare', ticket: this.ticket.id }
      }
      case 'commit': {
        const pending = this.ticket
        ensure(
          pending && pending.expires > Date.now() && pending.id === request.ticket,
          '本机授权已过期，请重新保存订阅',
        )
        this.ticket = undefined
        const { record, digest } = this.binding(pending.spec)
        ensure(digest === pending.digest, '本机程序或项目已变化，请重新保存订阅')
        const previous = record.automationGrants
        const grants = (previous ?? []).filter((grant) => grant.subscriptionId !== request.subscriptionId)
        ensure(grants.length < 512, '当前项目的订阅授权已满')
        record.automationGrants = [...grants, { subscriptionId: request.subscriptionId, digest }]
        try {
          this.options.persist()
        } catch (error) {
          record.automationGrants = previous
          throw error
        }
        return { op: 'commit' }
      }
      case 'execute':
        ensure(!this.active, '当前设备已有订阅任务正在执行')
        this.active = true
        try {
          return { op: 'execute', output: await this.execute(request) }
        } finally {
          this.active = false
        }
    }
  }

  // Neither the lease parameters nor the task text are trusted from a page.
  private async heartbeat({ id, token }: Execute): Promise<AutomationLease> {
    const { connection, deviceId, signal } = this.options
    this.options.check()
    ensure(connection, '请重新登录后运行本机订阅')
    const response = await fetch(connection.api + '/api/agent/automations/device', {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + connection.token(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'heartbeat', id, deviceId, token }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    })
    ensure(response.ok, '本机任务已过期或被撤销')
    const { lease } = deviceReply.parse(await response.json()).data
    this.options.check()
    ensure(lease && lease.id === id && lease.token === token, '本机任务已过期或被撤销')
    return lease
  }

  private async execute(request: Execute) {
    const { spec, subscriptionId, id } = await this.heartbeat(request)
    const current = () => {
      const binding = this.binding(spec)
      ensure(
        binding.record.automationGrants?.some(
          (g) => g.subscriptionId === subscriptionId && g.digest === binding.digest,
        ),
        '请在本机打开订阅设置，核对任务并重新保存',
      )
      return binding
    }
    const { agentId, modelId, project, record } = current()
    const running = this.options.start({
      op: 'start',
      agentId,
      modelId,
      projectId: record.id,
      taskId: id,
      prompt: automationPrompt(spec, () => this.options.study(record.id)),
      side: true,
      permission: 'read-only',
      skipAutoSkills: true,
    })

    let closed = false
    let timer: NodeJS.Timeout
    const renew = async () => {
      try {
        const latest = await this.heartbeat(request)
        if (closed) return
        ensure(latest.subscriptionId === subscriptionId && current().project === project)
        timer = setTimeout(() => void renew(), 30000)
      } catch {
        if (!closed) running.controller.abort()
      }
    }
    timer = setTimeout(() => void renew(), 30000)
    try {
      await running.settled
    } finally {
      closed = true
      clearTimeout(timer)
    }
    this.options.check()
    ensure(current().project === project, '项目授权已变化')
    const output = readReport(running.task, spec)
    if (spec.storage !== 'project') return output
    const latest = await this.heartbeat(request)
    ensure(latest.subscriptionId === subscriptionId && current().project === project, '订阅或项目授权已变化')
    try {
      return publishReport(project, id, output, this.options.signal)
    } catch {
      throw new AgentError('报告已生成，写入项目 docs 目录失败，请检查目录权限和重名文件')
    }
  }
}
