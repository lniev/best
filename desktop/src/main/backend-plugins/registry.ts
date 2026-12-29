import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type {
  BackendGrant,
  BackendManifest,
  BackendPermission,
  BackendPluginRequest,
  BackendPluginState,
} from '@best/contracts'
import type { PluginToolInput } from '@best/contracts'
import { ensure } from '../agent/errors'
import { readBackendBundle, verifyBackendBundle, type BackendBundle } from './bundle'
import { BackendBindings } from './bindings'
import { backendSupported } from './sandbox'

export type InstalledBackend = {
  bundle: BackendBundle
  enabled: boolean
  grants: BackendGrant[]
}

type Options = {
  userId: number
  initial?: readonly InstalledBackend[]
  enabled: boolean
  valid: () => boolean
  projects: () => BackendPluginState['projects']
  activeProject: () => string | undefined
  project: (id: string) => string
  choose: () => Promise<string | undefined>
  confirm: (title: string, detail: string, signal: AbortSignal, acceptLabel: string) => Promise<boolean>
  save: (records: InstalledBackend[]) => void
}

const MAX_PLUGINS = 24
const TICKET_TTL_MS = 5 * 60 * 1000
const PERMISSION_LABEL: Record<BackendPermission, string> = {
  'project.read': '读取项目文件',
  'project.write': '写入/删除/覆盖项目文件',
  network: '联网',
}

type Ticket = {
  manifest: BackendManifest
  digest: string
  bytes: number
  bundle: BackendBundle
  expiresAt: number
}
function compareVersion(a: string, b: string): number {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i]
  }
  return 0
}

function cloneGrants(grants: readonly BackendGrant[]): BackendGrant[] {
  return grants.map((g) => ({ projectId: g.projectId, tools: [...g.tools], permissions: [...g.permissions] }))
}

function cloneRecords(records: readonly InstalledBackend[]): InstalledBackend[] {
  return records.map((r) => ({ bundle: r.bundle, enabled: r.enabled, grants: cloneGrants(r.grants) }))
}

function sameGrant(a: BackendGrant | null, b: BackendGrant | null): boolean {
  if (a === null || b === null) return a === b
  return isDeepStrictEqual(
    { projectId: a.projectId, tools: [...a.tools].sort(), permissions: [...a.permissions].sort() },
    { projectId: b.projectId, tools: [...b.tools].sort(), permissions: [...b.permissions].sort() },
  )
}

function isSubset(next: BackendGrant, prev: BackendGrant): boolean {
  const tools = new Set(prev.tools)
  const perms = new Set(prev.permissions)
  return next.tools.every((t) => tools.has(t)) && next.permissions.every((p) => perms.has(p))
}

export class BackendRegistry {
  private readonly options: Options
  private recordsList: InstalledBackend[]
  private ticket: { id: string; value: Ticket } | undefined
  private readonly bindings: BackendBindings

  private busy = false
  private projectRevision = 0

  constructor(options: Options) {
    this.options = options
    this.bindings = new BackendBindings(() => this.recordsList, options.project, options.valid)
    this.recordsList = cloneRecords(options.initial ?? [])
  }

  records(): InstalledBackend[] {
    return cloneRecords(this.recordsList)
  }

  private readonly life = new AbortController()

  private assertValid(): void {
    ensure(this.options.valid() && !this.life.signal.aborted, '当前账户或会话已失效，无法操作本机插件')
  }

  private find(id: string, digest: string): InstalledBackend {
    const record = this.recordsList.find((r) => r.bundle.manifest.id === id)
    ensure(record !== undefined, '未找到该本机插件')
    ensure(record.bundle.digest === digest, '插件摘要不匹配，可能已被替换')
    return record
  }

  private state(preview?: BackendPluginState['preview']): BackendPluginState {
    const projects = this.options.projects()
    const activeProjectId = this.options.activeProject()
    const base: BackendPluginState = {
      userId: this.options.userId,
      available: this.options.enabled && backendSupported,
      projects,
      plugins: this.recordsList.map((r) => ({
        manifest: r.bundle.manifest,
        digest: r.bundle.digest,
        enabled: r.enabled,
        grants: cloneGrants(r.grants),
      })),
    }
    if (!base.available) base.reason = backendSupported ? '本机插件存储不可用' : '当前系统不支持本机插件沙箱'
    if (activeProjectId !== undefined) base.activeProjectId = activeProjectId
    if (preview !== undefined) base.preview = preview
    return base
  }

  private commit(next: InstalledBackend[], id: string, projectId?: string): void {
    this.options.save(cloneRecords(next))
    this.recordsList = next
    if (projectId !== undefined) this.bindings.revoke(id, projectId)
    else this.bindings.revoke(id)
  }

  async manage(request: BackendPluginRequest): Promise<BackendPluginState> {
    this.assertValid()
    if (request.op === 'list') return this.state()
    ensure(this.options.enabled, '本机插件存储不可用')
    ensure(backendSupported, '当前系统不支持本机插件沙箱')
    ensure(!this.busy, '已有本机插件操作正在进行，请稍后再试')
    this.busy = true
    try {
      switch (request.op) {
        case 'preview':
          return await this.preview()
        case 'discard':
          if (this.ticket?.id === request.ticket) this.ticket = undefined
          return this.state()
        case 'install':
          return await this.install(request.ticket)
        case 'enable':
          return this.enable(request.id, request.digest, request.enabled)
        case 'remove':
          return await this.remove(request.id, request.digest)
        case 'grant':
          return await this.grant(request.id, request.digest, request.grant, request.expected)
      }
    } finally {
      this.busy = false
    }
  }

  private async preview(): Promise<BackendPluginState> {
    this.ticket = undefined
    const dir = await this.options.choose()
    if (dir === undefined) return this.state()
    this.assertValid()
    const bundle = await readBackendBundle(dir)
    verifyBackendBundle(bundle)
    this.assertValid()
    const id = randomUUID()
    this.ticket = {
      id,
      value: {
        manifest: bundle.manifest,
        digest: bundle.digest,
        bytes: bundle.bytes,
        bundle,
        expiresAt: Date.now() + TICKET_TTL_MS,
      },
    }
    return this.state({ ticket: id, manifest: bundle.manifest, digest: bundle.digest, bytes: bundle.bytes })
  }

  private async install(ticketId: string): Promise<BackendPluginState> {
    ensure(this.ticket?.id === ticketId, '安装票据无效或已使用')
    const ticket = this.ticket.value
    this.ticket = undefined
    ensure(ticket.expiresAt >= Date.now(), '安装票据已过期')
    this.assertValid()
    const { manifest, bundle } = ticket
    const existing = this.recordsList.find((r) => r.bundle.manifest.id === manifest.id)
    if (existing !== undefined) {
      ensure(
        compareVersion(manifest.packageVersion, existing.bundle.manifest.packageVersion) > 0,
        '升级必须使用更高的三段式版本号',
      )
    } else {
      ensure(this.recordsList.length < MAX_PLUGINS, `最多只能安装 ${MAX_PLUGINS} 个本机插件`)
    }
    const next = this.recordsList.filter((r) => r.bundle.manifest.id !== manifest.id)
    next.push({ bundle, enabled: false, grants: [] })
    this.commit(next, manifest.id)
    return this.state()
  }

  private enable(id: string, digest: string, enabled: boolean): BackendPluginState {
    this.find(id, digest)
    const next = cloneRecords(this.recordsList)
    const target = next.find((r) => r.bundle.manifest.id === id)!
    target.enabled = enabled
    if (!enabled) target.grants = []
    this.commit(next, id)
    return this.state()
  }

  private async remove(id: string, digest: string): Promise<BackendPluginState> {
    const record = this.find(id, digest)
    const { manifest } = record.bundle
    const controller = this.life
    const ok = await this.options.confirm(
      '移除本机插件',
      `将移除插件「${manifest.name}」(${manifest.id} ${manifest.packageVersion})，不会删除原目录文件。`,
      controller.signal,
      '移除',
    )
    ensure(ok, '已取消移除插件')
    this.assertValid()
    this.find(id, digest)
    const next = this.recordsList.filter((r) => r.bundle.manifest.id !== id)
    this.commit(next, id)
    return this.state()
  }

  private async grant(
    id: string,
    digest: string,
    grant: BackendGrant,
    expected: BackendGrant | null,
  ): Promise<BackendPluginState> {
    const record = this.find(id, digest)
    ensure(record.enabled, '插件未启用，无法授权')
    const { manifest } = record.bundle
    const project = this.options.projects().find((p) => p.id === grant.projectId)
    ensure(project !== undefined && project.authorized, '目标项目未授权')
    const toolNames = new Set(manifest.tools.map((t) => t.name))
    for (const name of grant.tools) ensure(toolNames.has(name), `插件未声明工具「${name}」`)
    const declared = new Set<BackendPermission>()
    for (const tool of manifest.tools) for (const p of tool.permissions) declared.add(p)
    for (const p of grant.permissions) ensure(declared.has(p), `插件未声明权限「${p}」`)
    const prev = record.grants.find((g) => g.projectId === grant.projectId) ?? null
    ensure(sameGrant(prev, expected), '授权已被修改，请刷新后重试')
    const empty = grant.tools.length === 0 && grant.permissions.length === 0
    if (!empty && (prev === null || !isSubset(grant, prev))) {
      const root = this.options.project(grant.projectId)
      const revision = this.projectRevision
      const detail = this.confirmDetail(manifest, digest, project.name, root, grant)
      const controller = this.life
      const ok = await this.options.confirm('授权本机插件', detail, controller.signal, '授权')
      ensure(ok, '已取消授权')
      this.assertValid()
      ensure(
        revision === this.projectRevision && root === this.options.project(grant.projectId),
        '项目授权已变化',
      )
      const fresh = this.find(id, digest)
      ensure(fresh.enabled, '插件已停用，无法授权')
      const freshPrev = fresh.grants.find((g) => g.projectId === grant.projectId) ?? null
      ensure(sameGrant(freshPrev, expected), '授权已被修改，请刷新后重试')
    }
    const next = cloneRecords(this.recordsList)
    const target = next.find((r) => r.bundle.manifest.id === id)!
    target.grants = target.grants.filter((g) => g.projectId !== grant.projectId)
    if (!empty)
      target.grants.push({
        projectId: grant.projectId,
        tools: [...grant.tools],
        permissions: [...grant.permissions],
      })
    this.commit(next, id, grant.projectId)
    return this.state()
  }

  private confirmDetail(
    manifest: BackendManifest,
    digest: string,
    projectName: string,
    projectPath: string,
    grant: BackendGrant,
  ): string {
    const lines = [
      `插件：${manifest.name} (${manifest.id} ${manifest.packageVersion})`,
      `摘要：${digest.slice(0, 12)}`,
      `项目：${projectName} (${projectPath})`,
      '本次保存的权限：' + (grant.permissions.map((p) => PERMISSION_LABEL[p]).join('、') || '无'),
      '工具与所需权限：',
    ]
    for (const name of grant.tools) {
      const tool = manifest.tools.find((t) => t.name === name)!
      const perms = tool.permissions.map((p) => PERMISSION_LABEL[p]).join('、') || '无'
      lines.push(`- ${name}：${perms}`)
    }
    lines.push(
      '工具结果可能提供给所选 Agent 和模型。授权联网后，插件可以对外发送数据。可在本机后端管理中撤销。',
    )
    return lines.join('\n')
  }

  forget(projectId: string): void {
    this.projectRevision++
    const next = cloneRecords(this.recordsList).map((r) => ({
      ...r,
      grants: r.grants.filter((g) => g.projectId !== projectId),
    }))
    this.recordsList = next
    this.bindings.revoke(undefined, projectId)
  }

  stop(): void {
    this.ticket = undefined
    this.life.abort()
    this.bindings.close()
  }

  bind(
    projectId: string,
    readOnly: boolean,
    active: () => void,
    signal: AbortSignal,
    fallback?: (input: PluginToolInput) => Promise<string>,
  ): ((input: PluginToolInput) => Promise<string>) | undefined {
    this.assertValid()
    if (!backendSupported || !this.options.enabled) return fallback
    const combined = AbortSignal.any([signal, this.life.signal])
    return this.bindings.bind(projectId, readOnly, active, combined, fallback)
  }
}
