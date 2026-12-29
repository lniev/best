import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createMcpTokenEstimator } from '@best/mcp-client'
import type { DiscoveredEntry } from './discovery'
import type { PluginToolInput, DiscoveredMcpRequest, DiscoveredMcpList } from '@best/contracts'
import { AgentError, ensure } from '../agent/errors'
import { createMcpPool, allowedMcpTools, type McpPoolOptions, type Client } from './discovered-pool'

type ToolsPayload = { tools: Array<{ pluginName: string; name: string; linkId: string; description?: string; inputSchema: Record<string, unknown> }> }
type Link = { id: string; client: Client; name: string; pluginName: string }
const MAX_TOOLS = 256, MAX_BYTES = 192 * 1024
const BATCH = 4
const MAX_EXPIRED = 512
const enc = new TextEncoder()
const bytes = (s: string) => enc.encode(s).length
const textError = '本机 MCP 调用失败'
const textBusy = '请等当前 MCP 操作结束再清理'
const limited = (list: unknown[]) => {
  const out: unknown[] = []
  let size = bytes(JSON.stringify({ tools: [] }))
  for (const item of list) {
    if (out.length >= MAX_TOOLS) break
    const add = bytes(JSON.stringify(item)) + (out.length ? 1 : 0)
    if (size + add > MAX_BYTES) continue
    out.push(item)
    size += add
  }
  return JSON.stringify({ tools: out })
}
const check = (signal: AbortSignal, pool: McpPoolOptions) => {
  ensure(!signal.aborted && pool.valid(), '权限已失效')
}

export function createDiscoveredMcp(options: McpPoolOptions & { plugins?: (input: PluginToolInput, signal: AbortSignal) => Promise<string> }) {
  const counter = createMcpTokenEstimator(join(__dirname, 'mcp-token-worker.js'))
  const pool = createMcpPool({ ...options, estimate: counter.estimate })
  const links = new Map<string, Link>()
  const expired = new Set<string>()
  const slots = new WeakMap<Client, Map<string, string>>()
  let active = 0
  let clearing = false
  const expire = (linkId: string) => {
    expired.delete(linkId)
    expired.add(linkId)
    if (expired.size > MAX_EXPIRED) {
      const oldest = expired.values().next().value
      if (oldest !== undefined) expired.delete(oldest)
    }
  }
  const detach = () => {
    for (const linkId of links.keys()) expire(linkId)
    links.clear()
  }
  const track = async <T>(fn: () => Promise<T>): Promise<T> => {
    active++
    try {
      return await fn()
    } finally {
      active--
    }
  }
  const linkIdOf = (client: Client, toolName: string): string => {
    let map = slots.get(client)
    if (!map) {
      map = new Map<string, string>()
      slots.set(client, map)
    }
    let id = map.get(toolName)
    if (!id) {
      id = randomUUID()
      map.set(toolName, id)
    }
    return id
  }
  const prune = () => {
    for (const [linkId, link] of links.entries()) {
      if (!pool.live(link.id, link.client)) links.delete(linkId)
    }
  }
  const discoveredTools = async (signal: AbortSignal): Promise<ToolsPayload['tools']> => {
    const { entries } = await pool.scan()
    check(signal, options)
    const active = entries.filter(entry => pool.enabled.has(entry.id))
    const pairs: Array<readonly [DiscoveredEntry, Client]> = []
    for (let i = 0; i < active.length; i += BATCH) {
      check(signal, options)
      const batch = active.slice(i, i + BATCH)
      const settled = await Promise.all(
        batch.map(async entry => {
          try {
            const client = await pool.connect(entry)
            return [entry, client] as const
          } catch {
            return null
          }
        }),
      )
      check(signal, options)
      for (const pair of settled) if (pair) pairs.push(pair)
    }
    prune()
    const discovered: ToolsPayload['tools'] = []
    for (const [entry, client] of pairs) {
      if (!pool.live(entry.id, client)) continue
      const permitted = new Set(allowedMcpTools(entry, client))
      for (const tool of client.tools) {
        if (!permitted.has(tool.name)) continue
        const linkId = linkIdOf(client, tool.name)
        links.set(linkId, { id: entry.id, client, name: tool.name, pluginName: entry.name })
        const desc = typeof tool.description === 'string' ? tool.description.slice(0, 500) : undefined
        discovered.push({ linkId, pluginName: entry.name, name: tool.name, description: desc, inputSchema: tool.inputSchema })
      }
    }
    return discovered
  }
  const pluginTools = async (signal: AbortSignal) => {
    if (!options.plugins) return []
    try {
      const raw = await options.plugins({ op: 'list' }, signal)
      const parsed = JSON.parse(raw) as ToolsPayload
      return Array.isArray(parsed?.tools) ? parsed.tools : []
    } catch {
      return []
    }
  }
  const manage = async (input: DiscoveredMcpRequest, confirm: Parameters<typeof pool.manage>[1]): Promise<DiscoveredMcpList> => {
    const clear = input.op === 'clearCache'
    if (clearing || (clear && active > 0)) throw new AgentError(textBusy)
    if (clear) clearing = true
    return track(async () => {
      try {
        if (clear) {
          detach()
          counter.clear()
        }
        const result = await pool.manage(input, confirm)
        if (clear) return result
        if (!options.plugins) return result
        try {
          const raw = await options.plugins({ op: 'list' }, pool.signal)
          const parsed = JSON.parse(raw) as ToolsPayload
          const list = Array.isArray(parsed?.tools) ? parsed.tools : []
          const groups = new Map<string, ToolsPayload['tools']>()
          for (const t of list) {
            const g = groups.get(t.pluginName)
            if (g) g.push(t)
            else groups.set(t.pluginName, [t])
          }
          result.plugins = await Promise.all([...groups].map(async ([name, tools]) => {
            const toolTokens = await counter.estimate(tools).catch(() => undefined)
            return { id: tools[0].linkId, name, toolNames: tools.map(t => t.name), ...(toolTokens !== undefined && { toolTokens }) }
          }))
        } catch {
          result.warnings.push('本机插件工具加载失败')
        }
        return result
      } finally {
        if (clear) clearing = false
      }
    })
  }
  const execute = async (input: PluginToolInput, signal: AbortSignal): Promise<string> => {
    ensure(!clearing, textBusy)
    return track(() => run(input, signal))
  }
  const run = async (input: PluginToolInput, signal: AbortSignal): Promise<string> => {
    if (input.op === 'list') {
      if (pool.enabled.size === 0) {
        const plugins = options.plugins
        ensure(!!plugins, '没有可用的工具')
        return plugins(input, signal)
      }
      check(signal, options)
      const [discovered, plugins] = await Promise.all([
        discoveredTools(signal).catch(() => []),
        pluginTools(signal),
      ])
      check(signal, options)
      return limited([...discovered, ...plugins])
    }
    const hit = input.linkId ? links.get(input.linkId) : undefined
    if (!hit) {
      if (input.linkId && expired.has(input.linkId)) ensure(false, '链接失效')
      const plugins = options.plugins
      ensure(!!plugins, '没有可用的工具')
      return plugins(input, signal)
    }
    await pool.scan()
    check(signal, options)
    ensure(pool.live(hit.id, hit.client), '链接失效')
    let output: string
    try {
      output = await hit.client.call(hit.name, input.args ?? {}, signal)
    } catch {
      await pool.invalidate(hit.id, hit.client)
      throw new AgentError(textError)
    }
    await pool.scan()
    check(signal, options)
    ensure(pool.live(hit.id, hit.client), '链接失效')
    return JSON.stringify({ pluginName: hit.pluginName, name: hit.name, output })
  }
  const stop = async () => {
    detach()
    counter.clear()
    await pool.stop()
  }
  return { manage, execute, stop }
}
