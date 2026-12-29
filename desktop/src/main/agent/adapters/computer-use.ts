import type { AgentTurn } from '@best/agent-core'

const computerToolLabels: Readonly<Record<string, string>> = {
  cua_get_api_reference: '查看电脑操作说明',
  cua_run_code: '操作电脑',
  cua_reset: '重置电脑操作',
}

export function computerUseServer(turn: AgentTurn | undefined) {
  const mcp = turn?.computerUseMcp
  if (!mcp || !turn || turn.task.compact || turn.task.permission === 'read-only') return undefined
  return typeof mcp.name === 'string' && mcp.name.trim().length > 0 ? mcp : undefined
}

export function isComputerUseServer(name: unknown): boolean {
  return name === 'best-computer-use' || (typeof name === 'string' && name.startsWith('best-computer-use-'))
}

export function isComputerTool(name: unknown): boolean {
  return typeof name === 'string' && Object.hasOwn(computerToolLabels, name)
}

export function computerToolLabel(name: string): string | undefined {
  return Object.hasOwn(computerToolLabels, name) ? computerToolLabels[name] : undefined
}
