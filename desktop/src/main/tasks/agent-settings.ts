import { localSnapshotSchema, type LocalAgentInfo, type LocalCommand } from '@best/contracts'
import { ensure } from '../agent/errors'
import type { HostAdapter } from '../agent/registry'
import type { ModelCatalogs } from './model-catalogs'
import { programPath, type AgentPreferences } from '../storage/persistence'
import { supportsCompaction } from './context-usage'

type Id = LocalAgentInfo['id']
type Choice = Extract<LocalCommand, { op: 'agentEnabled' | 'defaultAgent' | 'defaultModel' | 'setAutoCompact' }>
export type RefreshEngines = (paths: AgentPreferences['paths']) => HostAdapter[]
export const modelList = localSnapshotSchema.shape.agents.element.shape.models
export const probeResult = localSnapshotSchema.shape.agents.element.pick({
  login: true,
  checkedAt: true,
  diagnostic: true,
  version: true,
})

export function sameProgram(a: HostAdapter, b: HostAdapter) {
  return a.info.id === b.info.id && a.executable === b.executable && a.fingerprint === b.fingerprint
}

// Adapted from Orca shared/agent-launch/catalog/tui-agent-selection.ts and
// choices/agent-launch-settings.ts (MIT, desktop/third-party/orca-LICENSE.txt).
// A disabled preference never changes the underlying installation probe.
export class AgentSettings {
  constructor(
    private readonly engines: HostAdapter[],
    readonly saved: AgentPreferences | undefined,
    private readonly catalogs: ModelCatalogs,
  ) {
    this.engines = engines.filter((engine) => engine.info.id !== 'best-local')
    // 历史保留原 id，等可用再迁移偏好
    if (!saved) return
    const cloned = structuredClone(saved)
    cloned.disabled = cloned.disabled.filter((id) => id !== 'best-local')
    delete cloned.models['best-local']
    delete cloned.paths['best-local']
    if (saved.defaultAgentId === 'best-local') {
      const next = this.engines.find(
        (engine) => engine.info.available && !cloned.disabled.includes(engine.info.id),
      )
      if (next) cloned.defaultAgentId = next.info.id
    }
    this.saved = cloned
  }

  private get preferences(): AgentPreferences {
    return this.saved ?? { defaultAgentId: 'cloud', disabled: [], paths: {}, models: {} }
  }

  private enabled(id: Id) {
    return !this.preferences.disabled.includes(id)
  }

  private find(id: Id) {
    return this.engines.find((engine) => engine.info.id === id)
  }

  installed(id: Id) {
    ensure(id !== 'best-local', 'Everon Local 已下线，仅可查看历史会话')
    const engine = this.find(id)
    ensure(engine, '未知的 Agent')
    return engine
  }

  available(id: Id) {
    const engine = this.find(id)
    return this.enabled(id) && engine?.info.available ? engine : undefined
  }

  require(id: Id) {
    ensure(id !== 'best-local', 'Everon Local 已下线，仅可查看历史会话')
    const engine = this.available(id)
    ensure(engine, this.enabled(id) ? '该 Agent 不可用，请检查安装和配置' : '该 Agent 已停用，请先启用')
    return engine
  }

  get defaultAgentId() {
    const preferred = this.preferences.defaultAgentId
    if (preferred === 'best-local') return undefined
    return preferred !== 'cloud' && this.available(preferred) ? preferred : 'cloud'
  }

  modelEngines() {
    return this.engines.filter(engine => engine.models && this.available(engine.info.id))
  }

  autoCompact(id: Id) {
    const engine = this.find(id)
    if (engine && supportsCompaction(engine.info)) return this.preferences.autoCompact?.[id] ?? true
  }

  describe(engine: HostAdapter): LocalAgentInfo {
    const { info } = engine
    const enabled = this.enabled(info.id)
    const catalog = enabled && info.available ? this.catalogs.lookup(engine) : undefined
    const saved = this.preferences.models[info.id]
    let models = catalog?.models ?? info.models
    const missing = saved && !models.some((model) => model.id === saved)
    const retired = this.catalogs.needsVerification(info.id)
    if (!catalog && !retired && missing) models = [...models, { id: saved, name: saved }]
    return {
      ...info,
      ...catalog,
      autoCompact: this.autoCompact(info.id),
      ...(retired && { modelsLoaded: false }),
      ...(enabled && info.available && this.catalogs.rechecking(engine) && { modelsRefreshing: true as const }),
      enabled,
      available: enabled && info.available,
      reason: enabled ? info.reason : '已停用，可在 Agent 管理中重新启用',
      models,
      defaultModelId: (catalog || retired) && missing ? 'default' : saved ?? 'default',
      customPath: !!this.preferences.paths[info.id],
      canListModels: !!engine.models,
    }
  }

  list() {
    return this.engines.map(engine => this.describe(engine))
  }

  acceptsModel(info: LocalAgentInfo, modelId: string): boolean {
    return info.models.some((model) => model.id === modelId)
  }

  choose(command: Choice) {
    const next = structuredClone(this.preferences)
    const id = command.agentId
    if (command.op === 'defaultAgent') {
      if (id !== 'cloud') this.require(id)
      next.defaultAgentId = id
    } else if (command.op === 'setAutoCompact') {
      this.installed(command.agentId)
      ensure(this.autoCompact(command.agentId) !== undefined, '该 Agent 不支持由 Everon 发起压缩')
      next.autoCompact = { ...next.autoCompact, [command.agentId]: command.enabled }
    } else if (command.op === 'agentEnabled') {
      this.installed(command.agentId)
      const disabled = new Set(next.disabled)
      if (command.enabled) disabled.delete(command.agentId)
      else {
        disabled.add(command.agentId)
        if (next.defaultAgentId === id) next.defaultAgentId = 'cloud'
      }
      next.disabled = [...disabled]
    } else {
      this.installed(command.agentId)
      if (command.modelId === 'default') delete next.models[command.agentId]
      else {
        ensure(this.acceptsModel(this.describe(this.require(command.agentId)), command.modelId), '该 Agent 不支持所选模型')
        next.models[command.agentId] = command.modelId
      }
    }
    return new AgentSettings(this.engines, next, this.catalogs)
  }

  scan(refresh: RefreshEngines | undefined, change?: { id: Id; path?: string }) {
    ensure(refresh, '当前环境不支持重新检测')
    const next = structuredClone(this.preferences)
    if (change) {
      if (change.path === undefined) delete next.paths[change.id]
      else {
        ensure(programPath.safeParse(change.path).success, '请选择本机可执行文件')
        next.paths[change.id] = change.path
      }
    }
    const scanned = refresh({ ...next.paths })
    if (change?.path) {
      const selected = scanned.find((e) => e.info.id === change.id)
      ensure(
        selected?.info.available && selected.executable && selected.info.customPath,
        '所选程序不可用，请检查文件名、路径和执行权限',
      )
    }
    for (const item of scanned) {
      const previous = this.find(item.info.id)
      if (!previous || !sameProgram(item, previous)) {
        delete next.models[item.info.id]
        continue
      }
      const { resume, checkedAt, diagnostic, version, login } = previous.info
      Object.assign(item.info, { resume, checkedAt, diagnostic, version, login })
    }
    return new AgentSettings(scanned, next, this.catalogs)
  }

  canKeepScheduled(id: Id, next: AgentSettings) {
    const before = this.available(id)
    const after = next.available(id)
    return !!before && !!after && sameProgram(before, after)
  }
}
