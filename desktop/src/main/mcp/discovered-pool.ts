import { scanMcpConfigs, type DiscoveredEntry } from './discovery'
import { connectDiscoveredMcp } from './discovered-client'
import { ensure, AgentError } from '../agent/errors'
import type {
  DiscoveredMcpRequest,
  DiscoveredMcpList,
} from '@best/contracts'

export type Client = Awaited<ReturnType<typeof connectDiscoveredMcp>>
type Slot = { controller: AbortController; pending: Promise<Client>; client?: Client }
export type McpPoolOptions = {
  secret: string
  enabled: string[]
  save: (ids: string[]) => void
  valid: () => boolean
  estimate?: (tools: readonly { name: string; description?: string; inputSchema: unknown }[]) => Promise<number | undefined>
}
export type PoolServer = DiscoveredMcpList['servers'][number]

const MAX_TOOLS = 256
const ERR_PERMISSION = '未获得该 MCP 服务的启动授权。'
const ERR_STOPPED = 'MCP 服务已停止。'
const ERR_CONNECT = 'MCP 服务连接失败，请稍后重试。'
const ERR_SCAN = 'MCP 配置扫描失败，请稍后重试。'
const ERR_BUSY = '正在处理其他 MCP 操作，请稍后重试。'
const ERR_DENIED = '未确认启用该 MCP 服务。'
const ERR_INVALID = '无法确认该 MCP 配置，请刷新后重试。'
const ERR_TOOLS = '该 MCP 服务返回的工具列表过多或名称不合法。'
const ERR_CLOSE = '清理 MCP 连接失败，请稍后重试。'

const CONTROL = /[\p{Cc}\p{Bidi_Control}]/u

function bad(reason: string): never {
  throw new AgentError(reason)
}

function safeName(name: string): boolean {
  return name.length > 0 && name.length <= 256 && !CONTROL.test(name)
}

export function allowedMcpTools(entry: DiscoveredEntry, client: Client): string[] {
  if (client.tools.length > MAX_TOOLS) bad(ERR_TOOLS)
  const only = entry.only ? new Set(entry.only) : undefined
  const excluded = new Set(entry.excluded ?? [])
  const names: string[] = []
  const seen = new Set<string>()
  for (const tool of client.tools) {
    if (!tool || typeof tool.name !== 'string' || !safeName(tool.name)) bad(ERR_TOOLS)
    if (seen.has(tool.name)) continue
    seen.add(tool.name)
    if (only && !only.has(tool.name)) continue
    if (excluded.has(tool.name)) continue
    names.push(tool.name)
  }
  return names
}

function originOf(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.username || parsed.password) return '无法识别的地址'
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : '无法识别的地址'
  } catch {
    return '无法识别的地址'
  }
}

function describe(entry: DiscoveredEntry): string {
  const transport = entry.transport === 'stdio' ? '本地进程（stdio）' : '网络连接（' + (entry.transport === 'http' ? 'HTTP' : 'SSE') + '）'
  let target = '无法识别的地址'
  if (entry.launch?.type === 'stdio') {
    const parts = entry.launch.command.split(/[\\/]/)
    target = '可执行文件：' + (parts[parts.length - 1] || '未知') + '（参数与环境变量已隐藏）'
  } else if (entry.launch?.type === 'http' || entry.launch?.type === 'sse') {
    target = '地址来源：' + originOf(entry.launch.url)
  }
  return [
    '服务：' + entry.name,
    '来源：' + (entry.sources.filter(safeName).join('、') || '未知'),
    '类型：' + transport,
    target,
  ].join('\n')
}

function approvalDetail(): string {
  return [
    '启用后，该 MCP 服务将以你的用户权限在本机启动（本地进程）或建立网络连接，',
    '该授权仅控制 Everon 是否使用该服务，不会修改原 MCP 客户端或其配置。',
  ].join('\n')
}

function usable(entry: DiscoveredEntry | undefined): entry is DiscoveredEntry & { launch: NonNullable<DiscoveredEntry['launch']> } {
  return !!entry && !entry.reason && !!entry.launch
}

function blockedReason(entry: DiscoveredEntry): string {
  return entry.reason || '该配置未通过安全检查，已被阻止。'
}

export function createMcpPool(options: McpPoolOptions) {
  const lifetime = new AbortController()
  const signal = lifetime.signal
  const enabled = new Set<string>(options.enabled)
  const map = new Map<string, Slot>()
  const failed = new Set<string>()
  let stopped = false
  let busy = false

  const live = (id: string, client: Client): boolean =>
    options.valid() && !stopped && !signal.aborted && enabled.has(id) && map.get(id)?.client === client

  async function closeSlot(slot: Slot): Promise<void> {
    slot.controller.abort()
    let client: Client | undefined
    try {
      client = await slot.pending
    } catch {
      client = undefined
    }
    if (client) {
      try {
        await client.close()
      } catch {
        // 关闭失败不阻断后续清理。
      }
    }
  }

  async function drop(id: string, slot?: Slot): Promise<void> {
    const current = slot ?? map.get(id)
    if (!current) return
    if (map.get(id) === current) map.delete(id)
    failed.delete(id)
    await closeSlot(current)
  }

  async function clearCache(): Promise<void> {
    const slots = [...map.entries()]
    // 移除所有连接槽（含建立中），保留 enabled 与已持久化状态。
    for (const [id, slot] of slots) {
      if (map.get(id) === slot) map.delete(id)
    }
    failed.clear()
    let closeError = false
    await Promise.all(
      slots.map(async ([, slot]) => {
        slot.controller.abort()
        let client: Client | undefined
        try {
          client = await slot.pending
        } catch {
          client = undefined
        }
        if (!client) return
        try {
          await client.close()
        } catch {
          closeError = true
        }
      }),
    )
    if (closeError) bad(ERR_CLOSE)
  }

  async function invalidate(id: string, client: Client): Promise<void> {
    const slot = map.get(id)
    if (slot?.client !== client) return
    await drop(id, slot)
    if (enabled.has(id) && !map.has(id)) failed.add(id)
  }

  function open(entry: DiscoveredEntry & { launch: NonNullable<DiscoveredEntry['launch']> }): Promise<Client> {
    const existing = map.get(entry.id)
    if (existing) return existing.pending
    const controller = new AbortController()
    const connectSignal = AbortSignal.any([signal, controller.signal])
    const fail = (): never => {
      if (map.get(entry.id) === slot) map.delete(entry.id)
      failed.add(entry.id)
      bad(ERR_CONNECT)
    }
    failed.delete(entry.id)
    const pending = connectDiscoveredMcp(entry.launch, connectSignal)
      .then(async client => {
        if (map.get(entry.id) !== slot || stopped || signal.aborted || !options.valid()) {
          try {
            await client.close()
          } catch {
            // 忽略关闭错误。
          }
          throw new AgentError(ERR_CONNECT)
        }
        slot.client = client
        return client
      })
      .catch(() => fail())
    const slot: Slot = { controller, pending }
    map.set(entry.id, slot)
    return pending
  }

  async function scan(): Promise<{ entries: DiscoveredEntry[]; warnings: string[] }> {
    ensure(options.valid() && !stopped, ERR_STOPPED)
    let result: { entries: DiscoveredEntry[]; warnings: string[] }
    try {
      result = await scanMcpConfigs(options.secret)
    } catch {
      bad(ERR_SCAN)
    }
    ensure(options.valid() && !stopped, ERR_STOPPED)
    const gone = new Set<string>()
    for (const id of [...enabled]) {
      const entry = result.entries.find(item => item.id === id)
      if (!entry || entry.reason || !entry.launch) gone.add(id)
    }
    for (const id of gone) enabled.delete(id)
    if (gone.size > 0) options.save([...enabled])
    const closing: Promise<void>[] = []
    for (const id of gone) {
      failed.delete(id)
      const slot = map.get(id)
      if (slot) {
        map.delete(id)
        closing.push(closeSlot(slot))
      }
    }
    await Promise.all(closing)
    return result
  }

  async function connect(entry: DiscoveredEntry): Promise<Client> {
    ensure(options.valid() && !stopped, ERR_STOPPED)
    ensure(enabled.has(entry.id), ERR_PERMISSION)
    ensure(usable(entry), ERR_PERMISSION)
    return open(entry)
  }

  async function project(entries: DiscoveredEntry[]): Promise<DiscoveredMcpList['servers']> {
    return Promise.all(entries.map(async (entry): Promise<PoolServer> => {
      const isEnabled = enabled.has(entry.id)
      const base = { id: entry.id, name: entry.name, sources: entry.sources, transport: entry.transport, enabled: isEnabled }
      if (!usable(entry)) return { ...base, enabled: false, status: 'blocked', reason: blockedReason(entry) }
      if (!isEnabled) return { ...base, status: 'off' }
      const slot = map.get(entry.id)
      const client = slot?.client
      if (!client || !live(entry.id, client)) {
        return slot || !failed.has(entry.id) ? { ...base, status: 'idle' } : { ...base, status: 'unavailable', reason: ERR_CONNECT }
      }
      const toolNames = allowedMcpTools(entry, client)
      let toolTokens: number | undefined
      const estimate = options.estimate
      if (estimate && toolNames.length > 0) {
        const permitted = new Set(toolNames)
        const tools = client.tools
          .filter(tool => permitted.has(tool.name))
          .map(tool => ({
            name: tool.name,
            ...(typeof tool.description === 'string' ? { description: tool.description.slice(0, 500) } : {}),
            inputSchema: tool.inputSchema,
          }))
        if (tools.length > 0) {
          try {
            const value = await estimate(tools)
            if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) toolTokens = value
          } catch {
            // 估算失败仅忽略计数。
          }
        }
      }
      if (!options.valid() || stopped || !live(entry.id, client)) {
        return enabled.has(entry.id) ? { ...base, status: 'idle' } : { ...base, enabled: false, status: 'off' }
      }
      return {
        ...base,
        status: 'ready',
        toolNames,
        startupMs: client.startupMs,
        ...(toolTokens !== undefined ? { toolTokens } : {}),
        ...(client.memoryMiB !== undefined ? { memoryMiB: client.memoryMiB } : {}),
      }
    }))
  }

  async function manage(
    input: DiscoveredMcpRequest,
    confirm: (title: string, detail: string, signal: AbortSignal) => Promise<boolean>,
  ): Promise<DiscoveredMcpList> {
    ensure(options.valid() && !stopped, ERR_STOPPED)
    if (input.op === 'list') {
      const result = await scan()
      return { servers: await project(result.entries), plugins: [], warnings: result.warnings }
    }
    ensure(!busy, ERR_BUSY)
    busy = true
    try {
      if (input.op === 'clearCache') {
        await clearCache()
        return { servers: [], plugins: [], warnings: [] }
      }
      await handle(input, confirm)
      const result = await scan()
      return { servers: await project(result.entries), plugins: [], warnings: result.warnings }
    } finally {
      busy = false
    }
  }

  async function handle(
    input: Exclude<DiscoveredMcpRequest, { op: 'list' } | { op: 'clearCache' }>,
    confirm: (title: string, detail: string, signal: AbortSignal) => Promise<boolean>,
  ): Promise<void> {
    ensure(options.valid() && !stopped, ERR_STOPPED)
    if (input.op === 'set' && !input.enabled) {
      if (!enabled.has(input.id)) return
      enabled.delete(input.id)
      failed.delete(input.id)
      try {
        options.save([...enabled])
      } finally {
        await drop(input.id)
      }
      return
    }
    const first = await scan()
    const entry = first.entries.find(item => item.id === input.id)
    if (input.op === 'set') {
      if (!usable(entry)) bad(ERR_PERMISSION)
      if (!enabled.has(input.id)) {
        const asked = new AbortController()
        const stopListener = (): void => asked.abort()
        signal.addEventListener('abort', stopListener, { once: true })
        let approved = false
        try {
          approved = await confirm('启用 MCP 服务', describe(entry) + '\n\n' + approvalDetail(), asked.signal)
        } catch {
          approved = false
        } finally {
          signal.removeEventListener('abort', stopListener)
        }
        ensure(approved, ERR_DENIED)
        ensure(options.valid() && !stopped, ERR_STOPPED)
        const again = await scan()
        const matched = again.entries.find(item => item.id === input.id)
        ensure(usable(matched), ERR_INVALID)
        let client: Client
        try {
          client = await open(matched)
        } catch {
          bad(ERR_CONNECT)
        }
        const third = await scan()
        const current = third.entries.find(item => item.id === input.id)
        const slot = map.get(input.id)
        if (!usable(current) || slot?.client !== client || !options.valid() || stopped) {
          await drop(input.id, slot)
          bad(ERR_INVALID)
        }
        enabled.add(input.id)
        try {
          options.save([...enabled])
        } catch (error) {
          enabled.delete(input.id)
          await drop(input.id, slot)
          throw error
        }
        return
      }
      if (usable(entry) && map.get(input.id)?.client) return
      if (!usable(entry)) bad(ERR_INVALID)
      await drop(input.id)
      try {
        await open(entry)
      } catch {
        bad(ERR_CONNECT)
      }
      return
    }

    if (!enabled.has(input.id)) bad(ERR_PERMISSION)
    await drop(input.id)
    if (!usable(entry)) bad(ERR_INVALID)
    try {
      await open(entry)
    } catch {
      bad(ERR_CONNECT)
    }
  }

  async function stop(): Promise<void> {
    if (stopped) return
    stopped = true
    lifetime.abort()
    const slots = [...map.values()]
    map.clear()
    failed.clear()
    await Promise.all(slots.map(closeSlot))
  }

  return { enabled, signal, scan, manage, connect, live, invalidate, stop }
}

export type McpPool = ReturnType<typeof createMcpPool>
