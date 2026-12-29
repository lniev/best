import type { ToolCallUpdate } from '@agentclientprotocol/sdk'
import type { AgentTurn } from '@best/agent-core'
import { isComputerTool, isComputerUseServer, computerToolLabel } from './computer-use'

type Raw = Record<string, unknown>
const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
const rec = (v: unknown): Raw => (typeof v === 'object' && v ? (v as Raw) : {})
const cuaKind = ['edit', 'delete', 'move', 'execute']
const thread = (v: string) =>
  isComputerUseServer(v) || isComputerTool(v) || /(?:^|__)cua_/.test(v) || /^mcp__best-computer-use(?:-|__)/.test(v)

function fields(call: ToolCallUpdate) {
  const meta = rec(call._meta)
  const mcp = rec(meta.mcp)
  const list = (snake: string, camel: string) =>
    [mcp[camel], mcp[snake], meta[camel], meta[snake]].filter(
      (v, i, a) => v !== undefined && v !== null && a.indexOf(v) === i
    )
  return { servers: list('server_name', 'serverName'), tools: list('tool_name', 'toolName') }
}
const anyClaim = (call: ToolCallUpdate, cached?: string) => {
  const { servers, tools } = fields(call)
  return [call.name, cached, call.title, ...servers, ...tools].some(
    (v) => typeof v === 'string' && thread(v.trim())
  )
}

export function claimsCua(call: ToolCallUpdate, cached?: string): boolean {
  return anyClaim(call, cached)
}

export function cuaTitleLabel(call: ToolCallUpdate, cached?: string): string | undefined {
  const { servers, tools } = fields(call)
  const tail = (v: unknown) => str(v)?.split('__').at(-1)
  for (const v of [call.name, cached, call.title, ...servers, ...tools]) {
    const name = tail(v)
    if (name && isComputerTool(name)) return computerToolLabel(name)
  }
  return anyClaim(call, cached) ? '操作电脑' : undefined
}

export function resolveCuaCall(
  call: ToolCallUpdate,
  cached: string | undefined,
  server: AgentTurn['computerUseMcp'],
  isKimi: boolean
): { claimed: boolean; allow: boolean } {
  const deny = { claimed: true, allow: false }
  if (!anyClaim(call, cached)) return { claimed: false, allow: false }
  const name = str(server?.name)
  if (!name?.trim() || (call.kind && cuaKind.includes(call.kind))) return deny
  const { servers, tools } = fields(call)
  const prefix = 'mcp__' + name + '__'
  const exact = (v: unknown): v is string =>
    typeof v === 'string' && v.startsWith(prefix) && isComputerTool(v.slice(prefix.length))
  const own = str(call.name)
  const title = str(call.title)
  const plain = (v?: string) => v === undefined || v === v.trim()
  if (!plain(own) || !plain(title)) return deny
  const byMeta = servers.length === 1 && tools.length === 1 && servers[0] === name && isComputerTool(tools[0])
  if ((servers.length || tools.length) && !byMeta) return deny
  const expected = byMeta ? prefix + String(tools[0]) : own ?? cached ?? (isKimi ? title : undefined)
  if (!exact(expected)) return deny
  if (own !== undefined && own !== expected && !(byMeta && own === tools[0])) return deny
  if (cached !== undefined && cached !== expected && !(byMeta && cached === tools[0])) return deny
  if (title && (title.startsWith('mcp__') || thread(title)) && title !== expected && !(byMeta && title === tools[0])) return deny
  return { claimed: true, allow: true }
}
