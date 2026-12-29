// Compatible with Orca 1.4.214 (MIT · see desktop/third-party/orca-LICENSE.txt)
import { createHash } from 'node:crypto'
import type { AgentActivity, AgentTurn } from '@best/agent-core'
import { readRecord, readString } from './orca/item-fields'
type Meta = NonNullable<AgentActivity['subagent']>
type Stage = NonNullable<Meta['stage']>
type State = AgentActivity['state']
type Raw = Record<string, unknown>
type Child = {
  key: string
  state?: State
  name?: string
  model?: string
  task?: string
  childTurn?: string
  finalText?: string
  result?: string
  published?: State
  seen?: Set<string>
}
type Tool = { start?: Raw; failed?: boolean }

const CREATED_MAX = 128,
  EMIT_MAX = 384,
  TEXT_MAX = 96 * 1024
const TERMINAL = new Set<State>(['completed', 'failed', 'cancelled'])
const TOOL_STAGES: Record<string, [Stage, string]> = {
  spawnAgent: ['spawn', '启动子智能体'],
  wait: ['wait', '等待子智能体'],
  closeAgent: ['close', '关闭子智能体'],
  sendInput: ['send', '向子智能体发送消息'],
}
const ITEM_STAGES: Record<string, string> = {
  commandExecution: '已执行命令',
  fileChange: '已修改文件',
  mcpToolCall: '已调用工具',
  webSearch: '已搜索网页',
}
const STATUS: Record<string, State> = {
  pendingInit: 'pending',
  running: 'running',
  completed: 'completed',
  errored: 'failed',
  shutdown: 'cancelled',
  interrupted: 'cancelled',
}
const CONTROL = /[\p{Cc}\p{Cf}\p{Cs}]/u
const DONE = (s: State | undefined): s is 'completed' | 'failed' | 'cancelled' =>
  s === 'completed' || s === 'failed' || s === 'cancelled'

function clean(value: string | null | undefined, max: number): string | undefined {
  if (!value) return undefined
  let out = ''
  for (const ch of value) {
    if (out.length >= max) break
    const cp = ch.codePointAt(0) ?? 0
    if (
      ch === '\r' ||
      ch === '\n' ||
      (!CONTROL.test(ch) && !(cp >= 0xd800 && cp <= 0xdfff) && out.length + ch.length <= max)
    )
      out += ch
  }
  return out || undefined
}
function receiversOf(item: Raw): string[] {
  const list = item.receiverThreadIds
  return Array.isArray(list) ? list.filter((v): v is string => typeof v === 'string' && v.length > 0) : []
}
function promptOf(item: Raw | undefined): string | undefined {
  const prompt = item?.prompt
  return typeof prompt === 'string' ? clean(prompt, 2000) : undefined
}
function describe(child: Child, item: Raw) {
  const path = readString(item, 'agentPath')
  if (path && path !== '/root') child.name = path.replace(/^\/root\//, '')
  const model = readString(item, 'model') ?? readString(readRecord(item.agent), 'model')
  if (model) child.model = model
  const prompt = promptOf(item)
  if (prompt) child.task = prompt
}

export function codexCollab(turn: AgentTurn) {
  const children = new Map<string, Child>(),
    tools = new Map<string, Tool>()
  let emits = 0,
    textTotal = 0
  const terminal = (c: Child) => c.published !== undefined && TERMINAL.has(c.published)
  const duplicate = (c: Child, s: State) => c.published === s && !(TERMINAL.has(s) && c.result === undefined)
  function childFor(rawId: string): Child | undefined {
    const existing = children.get(rawId)
    if (existing || children.size >= CREATED_MAX) return existing
    const child: Child = { key: 'sa-' + createHash('sha256').update(rawId).digest('hex').slice(0, 20) }
    children.set(rawId, child)
    return child
  }
  // Single emission path: public non-empty optional fields only.
  function emit(child: Child, stage: Stage, label: string, state: State) {
    if (
      emits >= EMIT_MAX ||
      terminal(child) ||
      (duplicate(child, state) && !(stage === 'update' && state === 'running' && label !== '子智能体'))
    )
      return
    const room = (max: number) => Math.min(max, Math.max(0, TEXT_MAX - textTotal))
    const brief = stage === 'update' && label !== '子智能体'
    const name = brief ? undefined : clean(child.name, room(100)),
      model = brief ? undefined : clean(child.model, room(128)),
      task = brief ? undefined : clean(child.task, room(2000))
    const result = TERMINAL.has(state) ? clean(child.finalText, room(6000)) : undefined
    const meta: Meta = { key: child.key, stage }
    if (name) meta.name = name
    if (model) meta.model = model
    if (task) meta.task = task
    if (result) meta.result = result
    emits += 1
    textTotal += (name?.length ?? 0) + (model?.length ?? 0) + (task?.length ?? 0) + (result?.length ?? 0)
    turn.emit('progress', label || '子智能体', { id: child.key, action: 'tool', state, subagent: meta })
    child.published = state
    if (result !== undefined) child.result = result
  }
  function setState(child: Child, state: State, stage: Stage, label: string) {
    if (
      terminal(child) ||
      duplicate(child, state) ||
      (state === 'pending' && (child.state === 'running' || TERMINAL.has(child.state ?? 'pending')))
    )
      return
    child.state = state
    emit(child, stage, label, state)
  }
  function stateOf(agents: Raw, rawId: string): [State | undefined, string | undefined] {
    if (!Object.hasOwn(agents, rawId)) return [undefined, undefined]
    const record = readRecord(agents[rawId])
    const status = readString(record, 'status') ?? ''
    return [
      Object.hasOwn(STATUS, status) ? STATUS[status] : undefined,
      readString(record, 'message') ?? undefined,
    ]
  }
  function runTool(tool: Tool, item: Raw, complete: boolean) {
    const rawTool = readString(item, 'tool') ?? '',
      agents = readRecord(item.agentsStates)
    const ids = Array.from(new Set([...receiversOf(tool.start ?? {}), ...receiversOf(item)])).slice(0, 128)
    if (rawTool !== 'spawnAgent') {
      if (!complete) {
        tool.start = item
        return
      }
      const entry = Object.hasOwn(TOOL_STAGES, rawTool) ? TOOL_STAGES[rawTool] : undefined,
        tag = entry?.[0],
        label = entry?.[1]
      if (!tag || !label) return
      for (const rawId of ids) {
        const child = children.get(rawId),
          [state, message] = stateOf(agents, rawId)
        if (!child) continue
        if (message !== undefined) child.finalText = message
        if (DONE(state)) setState(child, state, tag, label)
      }
      return
    }
    if (!complete) {
      if (tool.start) return
      tool.start = item
      for (const rawId of ids) {
        const child = childFor(rawId)
        if (!child) continue
        describe(child, item)
        emit(child, 'spawn', '启动子智能体', 'running')
      }
      return
    }
    if (ids.length === 0) {
      if (item.status !== 'failed' && item.status !== 'interrupted') return
      const itemId = readString(item, 'id')
      if (!itemId || tool.failed) return
      tool.failed = true
      const child = childFor('item:' + itemId)
      if (!child) return
      child.name = '子智能体'
      child.task = promptOf(tool.start) ?? promptOf(item)
      child.finalText = readString(readRecord(agents), 'message') ?? readString(item, 'message') ?? undefined
      emit(child, 'spawn', '子智能体', item.status === 'interrupted' ? 'cancelled' : 'failed')
      return
    }
    for (const rawId of ids) {
      const child = childFor(rawId)
      if (!child) continue
      if (!child.published) {
        describe(child, tool.start ?? item)
        emit(child, 'spawn', '启动子智能体', 'running')
      }
      const [state, message] = stateOf(agents, rawId)
      if (!DONE(state)) {
        if (item.status === 'failed' || item.status === 'interrupted')
          setState(child, item.status === 'failed' ? 'failed' : 'cancelled', 'update', '子智能体')
        continue
      }
      if (message !== undefined) child.finalText = message
      setState(child, state, 'update', '子智能体')
    }
  }
  function runActivity(item: Raw, complete: boolean) {
    const kind = readString(item, 'kind') ?? '',
      threadId = readString(item, 'agentThreadId') ?? ''
    if (kind === 'started') {
      const child = threadId && readString(item, 'agentPath') !== '/root' ? childFor(threadId) : undefined
      if (!child) return
      describe(child, item)
      if (!complete) {
        child.state = 'running'
        emit(child, 'spawn', '启动子智能体', 'running')
      } else emit(child, 'update', '子智能体', 'running')
      return
    }
    if (kind === 'interacted') return
    const status = kind,
      child = threadId ? children.get(threadId) : undefined
    if (!child) return
    if (status === 'completed' && child.childTurn) return
    if (status === 'completed') setState(child, 'completed', 'update', '子智能体')
    else if (status === 'interrupted') setState(child, 'cancelled', 'update', '子智能体')
    else if (status === 'failed') setState(child, 'failed', 'update', '子智能体')
  }

  return {
    parent(method: string, item: Raw): boolean {
      if (method !== 'item/started' && method !== 'item/completed') return false
      const type = item.type,
        complete = method === 'item/completed'
      if (type !== 'subAgentActivity' && type !== 'collabAgentToolCall') return false
      if (type === 'collabAgentToolCall') {
        const itemId = readString(item, 'id') ?? '',
          tool = tools.get(itemId) ?? {}
        if (itemId) {
          if (complete) tools.delete(itemId)
          else {
            if (tools.size >= 384 && !tools.has(itemId)) tools.delete(tools.keys().next().value as string)
            tools.set(itemId, tool)
          }
        }
        runTool(tool, item, complete)
      } else runActivity(item, complete)
      return true
    },
    child(threadId: string, turnId: string, method: string, params: Raw): void {
      const child = children.get(threadId)
      if (!child || !turnId || (child.childTurn !== undefined && child.childTurn !== turnId)) return
      if (method === 'turn/started') {
        if (terminal(child)) return
        if (!child.childTurn) child.childTurn = turnId
        return
      }
      if (terminal(child)) return
      if (!child.childTurn || child.childTurn !== turnId) return
      if (method === 'turn/completed') {
        const status = readString(readRecord(params.turn), 'status') ?? ''
        const state =
          status === 'completed'
            ? 'completed'
            : status === 'failed'
              ? 'failed'
              : status === 'interrupted'
                ? 'cancelled'
                : 'running'
        if (DONE(state)) setState(child, state, 'update', '子智能体')
        child.childTurn = undefined
        return
      }
      if (method !== 'item/completed' || terminal(child)) return
      const item = readRecord(params.item),
        itemId = readString(item, 'id'),
        seen = child.seen ?? (child.seen = new Set())
      if (seen.size >= 512) return
      if (item.type === 'agentMessage') {
        if (
          item.commentary === true ||
          item.phase === 'commentary' ||
          typeof item.text !== 'string' ||
          !item.text ||
          (itemId && seen.has(itemId))
        )
          return
        if (itemId) seen.add(itemId)
        child.finalText = clean(item.text, 6000)
        return
      }
      const itemType =
        typeof item.type === 'string' && Object.hasOwn(ITEM_STAGES, item.type) ? item.type : undefined
      const label = itemType ? ITEM_STAGES[itemType] : undefined
      if (!label || !itemId || seen.has(itemId)) return
      seen.add(itemId)
      emit(child, 'update', label, 'running')
    },
  }
}
