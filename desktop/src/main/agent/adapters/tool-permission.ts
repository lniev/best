import type { ToolCallUpdate } from '@agentclientprotocol/sdk'
import type { AgentApproval, AgentTurn } from '@best/agent-core'
import { createTwoFilesPatch } from 'diff'
import { readFirstString, readRecord } from './codex/orca/item-fields'

const pathKeys = ['path', 'file_path', 'filePath', 'filepath']
const commandKeys = ['command', 'cmd', 'script']
const toolName = /^[\w.-]{1,100}$/
const commandTool = /^(?:bash|shell|execute_command|run_shell_command|run_command|terminal|powershell)$/i
const readTool = /^(?:read|readfile|read_file)$/i

// Adapted from Orca's agent-session-approval-shell-detail.ts and kimi-dialect.ts
// (MIT, desktop/third-party/orca-LICENSE.txt). Separate the command from extra
// arguments. Kimi may place the command only in a text content block.
const approvalAction = /^Requesting approval to (.+)$/su
function argumentsOf(input: unknown) {
  const fields = readRecord(input)
  const key = commandKeys.find((k) => typeof fields[k] === 'string')
  if (!key) return { command: undefined, rest: input }
  const { [key]: command, ...rest } = fields
  return { command: command as string, rest }
}

function kindOf(call: ToolCallUpdate, name: string): AgentApproval['kind'] {
  if (call.kind === 'execute' || commandTool.test(name)) return 'command'
  if (['edit', 'delete', 'move'].includes(call.kind ?? '')) return 'edit'
  if (call.kind === 'fetch') return 'network'
  if (call.kind === 'read' && (!name || readTool.test(name))) return 'read'
  return 'tool'
}

// Never infer a safe read or a path from a display title. Require one
// structural path and no hidden secondary operation or extra arguments.
function readTarget(call: ToolCallUpdate) {
  const fields = readRecord(call.rawInput)
  if (
    Object.keys(fields).some((key) => !pathKeys.includes(key) && !['offset', 'limit', 'pages'].includes(key))
  )
    return
  if (['offset', 'limit'].some((key) => fields[key] != null && !Number.isSafeInteger(fields[key]))) return
  if (fields.pages != null && (typeof fields.pages !== 'string' || !/^[0-9,-]+$/.test(fields.pages))) return
  const path = readFirstString(fields, pathKeys)
  if (!path || pathKeys.some((key) => fields[key] != null && fields[key] !== path)) return
  if (call.locations?.some((item) => item.path !== path)) return
  if (call.content?.some((item) => item.type !== 'content' || item.content.type !== 'text')) return
  return path
}

function contentText(block: NonNullable<ToolCallUpdate['content']>[number]) {
  if (block.type === 'diff') {
    return (
      createTwoFilesPatch(
        'a/' + block.path,
        'b/' + block.path,
        block.oldText ?? '',
        block.newText,
        undefined,
        undefined,
        { context: 3, timeout: 100, maxEditLength: 4096 },
      ) ?? JSON.stringify(block)
    )
  }
  if (block.type === 'content' && block.content.type === 'text') {
    const text = block.content.text
    return approvalAction.exec(text)?.[1] ?? text
  }
  return JSON.stringify(block)
}

function approvalDetail(call: ToolCallUpdate, tool: string, kind: AgentApproval['kind']) {
  const { command, rest } = argumentsOf(call.rawInput)
  const items = new Set<string>()
  const add = (value?: string | null) => {
    if (value?.trim()) items.add(value)
  }
  add(command)
  if (kind === 'command' && typeof rest === 'string') add(rest)
  for (const block of call.content ?? []) add(contentText(block))
  if (call.title !== tool || (items.size === 0 && !rest)) add(call.title)
  for (const location of call.locations ?? []) add(location.path + (location.line ? ':' + location.line : ''))
  if (typeof rest === 'string') add(rest)
  else if (rest !== undefined && rest !== null && JSON.stringify(rest) !== '{}')
    add(JSON.stringify(rest, null, 2))
  return [...items].join('\n\n') || call.title || tool
}

async function approve(
  turn: AgentTurn,
  agent: string,
  call: ToolCallUpdate,
  kind: AgentApproval['kind'],
  tool: string,
) {
  const target = kind === 'read' ? readTarget(call) : undefined
  if (turn.task.permission === 'read-only' && !target) return false
  const scope: AgentApproval = { kind, tool, id: call.toolCallId, ...(target && { target }) }
  return turn.approve(agent + ' · ' + tool, approvalDetail(call, tool, kind), scope)
}

export function approveAcp(turn: AgentTurn, call: ToolCallUpdate) {
  const name = call.name?.trim() ?? ''
  const title = call.title?.trim() ?? ''
  const kind = kindOf(call, name || (commandTool.test(title) ? title : ''))
  const stable = name || (commandTool.test(title) ? title : '')
  const tool = toolName.test(stable)
    ? stable
    : kind === 'command'
      ? 'Shell'
      : kind === 'read'
        ? 'Read'
        : 'ACP'
  return approve(turn, 'ACP', call, kind, tool)
}

// Orca acp-timeline-requests.ts. A DeepSeek permission can carry only the
// id of a running command. Keep its preview for this one turn, not in history.
export function acpCommandPreviews() {
  const commands = new Map<string, ToolCallUpdate>()
  return {
    observe(call: ToolCallUpdate) {
      const id = call.toolCallId
      if (call.status === 'completed' || call.status === 'failed' || call.kind === 'think') {
        commands.delete(id)
        return
      }
      const prior = commands.get(id)
      const update = { ...prior, ...call }
      if (kindOf(update, update.name ?? update.title ?? '') !== 'command') {
        commands.delete(id)
        return
      }
      const { title, name, kind, rawInput } = update
      const preview = { toolCallId: id, title, name, kind, rawInput }
      if ((prior || commands.size < 32) && JSON.stringify(preview).length <= 65536) commands.set(id, preview)
      else commands.delete(id)
    },
    forRequest(call: ToolCallUpdate) {
      if (call.title || call.rawInput !== undefined || call.content?.length) return call
      const prior = commands.get(call.toolCallId)
      return prior ? { ...prior, ...call } : call
    },
  }
}

export function approveClaude(turn: AgentTurn, name: string, rawInput: unknown, id: string) {
  const kind =
    name === 'Read'
      ? 'read'
      : commandTool.test(name)
        ? 'command'
        : ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(name)
          ? 'edit'
          : ['WebFetch', 'WebSearch'].includes(name)
            ? 'network'
            : 'tool'
  return approve(turn, 'Claude Code', { toolCallId: id, rawInput }, kind, name)
}
