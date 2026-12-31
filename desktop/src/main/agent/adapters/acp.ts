import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  PROTOCOL_VERSION,
  RequestError,
  type NewSessionResponse,
  type PromptResponse,
  type ToolCallUpdate,
  type ToolKind,
} from '@agentclientprotocol/sdk'
import type { AgentActivity, AgentFileEdit, AgentTurn } from '@best/agent-core'
import { isSearchTitle } from '../../../shared/tool-label'
import { activityTargets } from './activity-targets'
import { AgentError, AgentSignInRequired, ensure } from '../errors'
import type { Program } from './process'
import { AcpTransport, type AcpHandlers, type AcpTurn, type AcpSessions } from './acp-sessions'
import { KimiWakeup } from './kimi-wakeup'
import { estimateUnits } from '../../tasks/output-speed'
import { acpCommandPreviews, approveAcp } from './tool-permission'
import { commandHints } from './command-input'
import { readFirstString, readRecord } from './codex/orca/item-fields'
import { acpModelOption, listedAcpModels } from '../inventory/models'
import { applyAcpControls, describeAcpModel, selectAcpModel } from './acp-options'
import { claimsCua, cuaTitleLabel, resolveCuaCall } from './cui-acp'
import { computerUseServer } from './computer-use'
import { parseImagePart, recordStructuredImages, type StructuredImage } from './image-recording'
import { contextWindow } from './usage'
import { KimiContext } from './kimi-context'
import { delegate, delegateInfo, delegateResult } from './delegate'

// Prompt image blocks adapted from Orca acp-prompt-content.ts (MIT, desktop/third-party/orca-LICENSE.txt).
// Only host-validated turn.input.images (data:image/...;base64,...) are forwarded.
type AcpImageBlock = { type: 'image'; mimeType: 'image/png' | 'image/jpeg' | 'image/webp'; data: string }

function acpImageBlocks(images: readonly string[]): AcpImageBlock[] {
  return images.map((url) => {
    const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(url)
    ensure(match && Buffer.from(match[2], 'base64').toString('base64') === match[2], '图片内容无效，请重新选择')
    return { type: 'image' as const, mimeType: match[1] as AcpImageBlock['mimeType'], data: match[2] }
  })
}

export async function runAcp(program: Program, turn: AcpTurn, negotiated?: (resume: boolean) => void) {
  if (turn.task.compact) {
    ensure(turn.task.agentId === 'kimi' && turn.nativeId?.trim() && !turn.input?.images.length,
      '仅可压缩已建立的 Kimi 会话')
    await connectAcp(program, turn.root, turn.signal, { turn, negotiated, selected: 'default' })
    return
  }
  // Images are only rejected once the ACP agent's prompt capability is known.
  let selected = turn.task.modelId
  let defaultEffort = turn.model?.defaultEffort
  const resetModel = selected === 'default' && turn.previousModelId && turn.previousModelId !== 'default'
  const resetEffort =
    !turn.task.effort && turn.previousEffort && !defaultEffort && turn.model?.efforts?.length !== 0
  if (turn.nativeId && (resetModel || resetEffort)) {
    // A restored session carries the last manual choice, not the native default.
    // Probe only on reset when the catalog cannot already supply the level.
    const catalog = await readCatalog(
      program,
      turn.root,
      turn.signal,
      turn.nativeId,
      turn.task.permission === 'read-only',
      selected === 'default' ? undefined : selected,
    )
    turn.active()
    const configured = selected === 'default' ? catalog.defaultId : selected
    ensure(
      configured && catalog.models.some((item) => item.id === configured),
      '无法确认 ACP 本机默认模型，请刷新并明确选择模型。本轮未发送',
    )
    selected = configured
    defaultEffort = catalog.models.find((item) => item.id === configured)?.defaultEffort ?? defaultEffort
  }
  await connectAcp(program, turn.root, turn.signal, { turn, negotiated, selected, defaultEffort })
}

export async function acpModels(program: Program, root: string, signal: AbortSignal, forModel?: string) {
  return (await readCatalog(program, root, signal, undefined, false, forModel)).models
}

async function readCatalog(
  program: Program,
  root: string,
  signal: AbortSignal,
  protectedId?: string,
  readOnly = false,
  forModel?: string,
) {
  try {
    const catalog = await connectAcp(program, root, signal, { protectedId, readOnly, forModel })
    ensure(catalog)
    return catalog
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof AgentError) throw error
    if (error instanceof RequestError && error.code === -32000)
      throw new AgentSignInRequired('请先在本机登录 Agent 后再刷新模型')
    throw new AgentError('无法读取 ACP 模型，请检查程序版本和本机登录状态')
  }
}

function acpAction(kind: ToolKind): AgentActivity['action'] {
  if (kind === 'execute') return 'command'
  if (kind === 'read' || kind === 'search') return kind
  if (kind === 'edit' || kind === 'delete' || kind === 'move') return 'edit'
  return 'tool'
}

const fileSearch = /^(?:grep|glob|grep_search|grepsearch|search_files|find_files)$/i
// Some peers omit kind or advertise their shell as "other". An exact tool
// name can identify it. Never parse a free-form activity title as a command.
const shellTool = /^(?:bash|shell|powershell|terminal|exec_command|execute_command|run_shell_command|run_command)$/i
function acpInputPath(input: Record<string, unknown>) {
  const paths = ['path', 'file_path', 'filePath']
  return readFirstString(input, paths) ?? readFirstString(readRecord(input.arguments), paths)
}

type AcpFile = Omit<AgentFileEdit, 'id' | 'phase'>

// Adapted from Orca 1.4.214 acp-scratch-edit-approval.ts and acp-tool-timeline.ts
// (MIT, desktop/third-party/orca-LICENSE.txt). Only edit tools supply file
// targets. Never infer a path from human-readable titles or command strings.
function acpFileHints(update: ToolCallUpdate, kind: ToolKind | undefined) {
  const files = new Map<string, AcpFile>()
  const target = (path: string | null) => {
    if (path) files.set(path, kind === 'delete' ? { path, after: null } : { path })
  }
  target(acpInputPath(readRecord(update.rawInput)))
  for (const location of update.locations ?? []) target(location.path)
  for (const item of update.content ?? []) {
    if (item.type === 'diff' && item.path) {
      // ACP marks oldText optional; only an explicit null is a new-file claim,
      // never turn omitted metadata into a missing-file baseline.
      files.set(item.path, {
        path: item.path,
        ...(item.oldText !== undefined && { before: item.oldText }),
        after: kind === 'delete' ? null : item.newText,
      })
    }
  }
  return files
}

// Adapted from Orca acp-tool-content.ts (MIT). Only tool_call /
// tool_call_update content parts typed content→image are recorded; user
// attachments, ordinary text and other parts are never collected.
function acpToolImages(update: ToolCallUpdate): StructuredImage[] {
  const images: StructuredImage[] = []
  if (!Array.isArray(update.content)) return images
  try {
    for (const part of update.content) {
      if (part.type !== 'content') continue
      const inner = part.content as unknown as { type?: unknown; data?: unknown; mimeType?: unknown }
      if (!inner || inner.type !== 'image') continue
      const image = parseImagePart(inner.data, inner.mimeType)
      if (image) images.push(image)
      if (images.length >= 24) break
    }
  } catch {
    return []
  }
  return images
}

// Final Kimi Agent output: only public text content parts; never rawOutput,
// thoughts or intermediate statuses.
function acpFinalText(update: ToolCallUpdate): string | undefined {
  const parts: string[] = []
  for (const item of Array.isArray(update.content) ? update.content : []) {
    if (item.type !== 'content') continue
    const inner = item.content as unknown as { type?: unknown; text?: unknown }
    if (inner?.type === 'text' && typeof inner.text === 'string') parts.push(inner.text)
  }
  return parts.join('\n').trim() || undefined
}

// A summary chunk can precede the first status. Only publish the lifecycle,
// keeping the provider ID, summarized history and error details off the journal.
function acpCompactions(turn: AgentTurn) {
  const seen = new Map<string, AgentActivity>()
  return (key: string, status: string, detail?: string) => {
    if (typeof key !== 'string' || !key.trim() || key.length > 1024) return
    const previous = seen.get(key)
    if (previous && (previous.state !== 'running' || status === 'in_progress')) return
    if (status !== 'in_progress' && status !== 'completed' && status !== 'failed' && status !== 'cancelled')
      return
    const text = {
      in_progress: '正在压缩上下文',
      completed: '上下文已压缩',
      failed: '上下文压缩失败',
      cancelled: '已取消上下文压缩',
    }[status]
    const activity: AgentActivity = {
      id: previous?.id ?? 'ac' + (seen.size + 1),
      action: 'compact',
      state: status === 'in_progress' ? 'running' : status,
    }
    seen.set(key, activity)
    turn.emit('compact', detail ? text + ' · ' + detail : text, activity)
  }
}

function acpTools(turn: AgentTurn) {
  const targets = activityTargets(turn.root)
  // ACP patches may contain only a status. Keep the provider id and any private
  // input/output out of the journal, including updates to ignored thought calls.
  type AcpCall = {
    title: string
    activity: AgentActivity
    kind?: ToolKind
    cua: boolean
    command?: boolean
    // Recognized subagent name kept for follow-up updates (e.g. Kimi's first
    // update only has title "Agent", later ones drop the tool name).
    delegateName?: string
  }
  const calls = new Map<string, AcpCall>()
  const edits = new Map<string, Map<string, AcpFile>>()
  let sequence = 0
  return (update: ToolCallUpdate, phase: 'tool_call' | 'tool_call_update' | 'approved' | 'denied', toolName?: string) => {
    const key = update.toolCallId
    const failed = update.status === 'failed'
    if (phase !== 'denied' && phase !== 'approved' && !failed && update.content) {
      const images = acpToolImages(update)
      if (images.length) recordStructuredImages(turn, images)
    }
    // The host publishes one localized row per browser action, including
    // completion and failure. Suppress the duplicate, ephemeral MCP name.
    const browser = turn.browser?.mcp?.name
    if (browser && (toolName === 'mcp__' + browser + '__browser' ||
      update.title?.trim() === 'mcp__' + browser + '__browser' ||
      update.title?.trim() === 'Loading mcp__' + browser + '__browser')) return
    const prior = calls.get(key)
    if (update.kind === 'think') {
      if (prior?.command) turn.command?.({ id: prior.activity.id, phase: 'cancelled' })
      calls.delete(key)
      edits.delete(key)
      return
    }
    if (!key || (!prior && phase !== 'tool_call' && phase !== 'approved')) return
    const previous = prior?.activity
    if (previous && previous.state !== 'running' && previous.state !== 'pending') return
    const cua = prior?.cua === true || claimsCua(update, toolName)
    const title = cua
      ? prior?.cua
        ? prior.title
        : cuaTitleLabel(update, toolName) ?? '操作电脑'
      : update.title?.trim() || prior?.title || '调用工具'
    const kind = update.kind ?? prior?.kind
    const shell = shellTool.test(toolName ?? title)
    const command = !!turn.command && !cua && !toolName?.startsWith('mcp__') &&
      (kind === 'execute' || ((!kind || kind === 'other') && (prior?.command || shell)))
    if (phase === 'approved' && !command) return
    // Some ACP providers classify Grep as a read. Correct only the timeline,
    // leaving the permission request and file edit protocol untouched.
    const search = kind === 'read' &&
      (previous?.action === 'search' || fileSearch.test(toolName ?? '') || isSearchTitle(title))
    const action = cua ? 'tool' : search ? 'search' : kind ? acpAction(kind) : 'tool'
    const state =
      phase === 'denied'
        ? 'cancelled'
        : update.status === 'in_progress'
          ? 'running'
          : (update.status ?? previous?.state ?? 'running')
    const activity: AgentActivity = { id: previous?.id ?? 'a' + ++sequence, action, state }
    if (command && turn.command) {
      const paths = update.locations?.slice(0, 128).map(location => location.path)
      const ended = state === 'completed' || state === 'failed' || state === 'cancelled'
      // Kimi may send the command only as the single, explicit permission
      // argument. Never interpret tool output or an assistant message as input.
      const block = phase === 'approved' && turn.task.agentId === 'kimi' && shell && update.content?.length === 1
        ? update.content[0] : undefined
      const raw = update.rawInput ?? (block?.type === 'content' && block.content.type === 'text'
        ? block.content.text.replace(/^Requesting approval to /, '') : undefined)
      if (!prior?.command || ended || raw != null || paths?.length) {
        turn.command({
          id: activity.id,
          phase: state === 'completed' ? 'done' : state === 'failed' || state === 'cancelled' ? state : 'start',
          ...commandHints(raw),
          ...(paths?.length && { paths }),
        })
      }
    } else if (prior?.command) turn.command?.({ id: activity.id, phase: 'cancelled' })
    if (phase === 'approved') {
      // The request can precede even the first notification. Reserve the same
      // id for a status-only completion without logging permission input.
      if (prior) prior.command = true
      else calls.set(key, { title: '执行命令', activity, kind, cua, command })
      return
    }
    if (action === 'read' || action === 'search') {
      if (previous?.action === action && previous.groupKey) activity.groupKey = previous.groupKey
      const input = readRecord(update.rawInput)
      if (action === 'read') {
        const paths = update.locations?.map(location => location.path) ?? []
        const path = acpInputPath(input)
        if (path) paths.push(path)
        if (paths.length) activity.groupKey = targets.file('read', paths)
      } else if (fileSearch.test(toolName ?? '') || isSearchTitle(title)) {
        const args = readRecord(input.arguments ?? input)
        activity.groupKey = targets.search(args, toolName) ?? activity.groupKey
      }
    }
    const delegateName = prior?.delegateName ?? toolName ?? update.title?.trim()
    if (action === 'tool' && !cua) {
      const meta = previous?.subagent ?? delegate(turn.task.id, activity.id, delegateName)
      if (meta) {
        const next = { ...meta, stage: previous?.subagent ? ('update' as const) : ('spawn' as const) }
        // Only the official Kimi Agent tool supplies a task summary, and only a
        // completed update supplies its public text result.
        // Kimi may only reveal the exact tool name on a later update, so use the
        // recognized delegate name; never guess from a non-exact title.
        if (turn.task.agentId === 'kimi' && (delegateName === 'Agent' || delegateName === 'Task')) {
          const info = delegateInfo('kimi', delegateName, update.rawInput)
          if (info) {
            if (info.task) next.task = info.task
            if (info.name) next.name = info.name
            if (info.model) next.model = info.model
          }
          if (phase !== 'denied' && update.status === 'completed') {
            const result = delegateResult(acpFinalText(update))
            if (result) next.result = result
          }
        }
        activity.subagent = next
      }
    }
    const { id } = activity
    // An update can add locations or a diff without changing the visible row.
    if (action === 'edit') {
      const files = edits.get(key) ?? new Map<string, AcpFile>()
      const running = state === 'running' || state === 'pending'
      for (const [path, file] of acpFileHints(update, kind)) {
        if (running && !files.has(path)) turn.fileEdit?.({ ...file, id, phase: 'start' })
        files.set(path, turn.fileEdit ? { ...files.get(path), ...file } : { path })
      }
      if (files.size && kind !== 'move') activity.groupKey = targets.file('edit', files.keys())
      if (running) edits.set(key, files)
      else {
        edits.delete(key)
        for (const file of files.values())
          turn.fileEdit?.({ ...file, id, phase: state === 'completed' ? 'done' : 'failed' })
      }
    }
    calls.set(key, {
      title,
      activity,
      kind,
      cua,
      command,
      // Persist only an explicitly recognized subagent; ordinary tools stay unchanged.
      ...(activity.subagent ? { delegateName } : {}),
    })
    if (
      previous?.state === state &&
      previous.action === action &&
      previous.groupKey === activity.groupKey &&
      prior?.title === title &&
      // A task description first appearing on an otherwise identical row is new info.
      previous?.subagent?.task === activity.subagent?.task &&
      !activity.subagent?.result
    ) return
    turn.emit(action === 'command' ? 'command' : action === 'edit' ? 'file' : 'progress', activity.subagent ? '子智能体' : title, activity)
  }
}

// Keep structured tool names reported by tool_call / tool_call_update for the
// current turn so a permission request that only carries the toolCallId can
// still be matched to the real MCP tool. Never derive names from titles.
// Kimi Code may omit `name`; only a full MCP tool ID (mcp__server__tool) is
// cached in that case.
function acpToolNames(isKimi: boolean) {
  const names = new Map<string, string>()
  return {
    observe(call: ToolCallUpdate) {
      const key = call.toolCallId
      const name = call.name?.trim()
      if (call.status === 'completed' || call.status === 'failed' || call.kind === 'think') {
        names.delete(key)
        return
      }
      if (!key) return
      if (!name) {
        if (!isKimi) return
        const title = call.title?.trim()
        if (!title || !mcpStructuredName.test(title)) return
        if (names.has(key) && names.get(key) !== title) names.delete(key)
        else if (!names.has(key)) {
          while (names.size >= 256) {
            const oldest = names.keys().next().value
            if (oldest === undefined) break
            names.delete(oldest)
          }
          names.set(key, title)
        }
        return
      }
      if (names.has(key)) {
        if (names.get(key) !== name) names.delete(key)
        return
      }
      while (names.size >= 256) {
        const oldest = names.keys().next().value
        if (oldest === undefined) break
        names.delete(oldest)
      }
      names.set(key, name)
    },
    forRequest(call: ToolCallUpdate) {
      const name = call.name?.trim() || names.get(call.toolCallId)
      return name ? { ...call, name } : call
    },
    cachedName(id: string) {
      return names.get(id)
    },
    clear() {
      names.clear()
    },
  }
}

const mcpStructuredName =
  /^mcp__([A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?)__([A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?)$/
const mcpToolName = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?$/
const mcpExplicitNames = new Set(['Bash', 'Write', 'Read', 'Shell'])
const pluginServerName = (name: string) => name === 'best-plugins' || name.startsWith('best-plugins-')
const pluginToolName = 'plugin_tool'
const parentContextToolName = 'parent_context'
const codeGuideToolName = 'code_guide'
const terminalServiceToolNames = new Set(['dev_service', 'list_terminals', 'read_thread_terminal'])
function isHostTool(name: string | undefined): boolean {
  return (
    name === pluginToolName ||
    name === 'global_skill' ||
    name === parentContextToolName ||
    name === codeGuideToolName
  )
}

// Resolve the stable structured name for a permission request. Explicit
// shell/file executors (kind execute/edit/delete/move, names Bash/Write/Read/
// Shell, or a structured name conflicting with the cached real tool) never
// count as MCP. Otherwise: normalized structured `name` fully matching
// mcp__server__tool, or explicit `_meta.mcp` serverName+toolName. Only for
// Kimi without a structured `name`, a title exactly equal to the injected
// browser service's mcp__<name>__browser (really injected this turn), or a
// full MCP tool ID matching the same toolCallId from session/update, is
// accepted. Ordinary title words or arbitrary a__b are never accepted.
// plugin_tool and global_skill names must exactly match the servers and tools actually injected in this turn.
function resolveToolCall(
  call: ToolCallUpdate,
  toolNames: ReturnType<typeof acpToolNames>,
  browserMcp: { name: string } | undefined,
  terminalMcp: { name: string } | undefined,
  pluginMcp: AgentTurn['pluginToolsMcp'],
  isKimi: boolean,
) {
  const ownName = typeof call.name === 'string' ? call.name.trim() : ''
  const cached = toolNames.forRequest(call).name?.trim()
  const resolved = ownName && call.name !== ownName ? { ...call, name: ownName } : call
  const meta = readRecord(call._meta)
  const mcpMeta = readRecord(meta.mcp)
  const toolClaims = [meta.toolName, meta.tool_name, mcpMeta.toolName, mcpMeta.tool_name]
  const explicitNames = [ownName, cached, call.title?.trim()].filter(
    (v): v is string => !!v && (v === codeGuideToolName || v.startsWith('mcp__')),
  )
  const guide = [...toolClaims, ...explicitNames].some(
    v => typeof v === 'string' && /(?:^|__)code_guide$/.test(v.trim()),
  )
  if (guide) {
    const expected = 'mcp__' + pluginMcp?.name + '__' + codeGuideToolName
    const serverClaims = [meta.serverName, meta.server_name, mcpMeta.serverName, mcpMeta.server_name]
    if (
      !pluginMcp?.codeGuide ||
      ['execute', 'edit', 'delete', 'move'].includes(call.kind ?? '') ||
      serverClaims.some(v => v != null && v !== pluginMcp.name) ||
      toolClaims.some(v => v != null && v !== codeGuideToolName) ||
      [ownName, cached, ...explicitNames].some(v => !!v && v !== expected && v !== codeGuideToolName)
    ) return { call, mcp: false, denied: true }
  }
  const rejected = { call: resolved, mcp: false, denied: guide }
  const stableName =
    ownName || (call.status === 'completed' || call.status === 'failed' ? undefined : cached)
  const withName = stableName && !ownName ? { ...call, name: stableName } : resolved
  const reject = { call: withName, mcp: false, denied: guide }
  const metaName = (key: string) => readFirstString(mcpMeta, [key]) ?? readFirstString(meta, [key])
  const serverName = metaName('serverName') ?? metaName('server_name')
  const toolName = metaName('toolName') ?? metaName('tool_name')
  const hasMeta = !!serverName && !!toolName
  const structured = stableName ? mcpStructuredName.exec(stableName) : null
  const title = call.title?.trim()
  const titleParts = isKimi && !ownName && title ? mcpStructuredName.exec(title) : null
  const storedName = toolNames.cachedName(call.toolCallId)?.trim()
  const terminalServers: string[] = []
  const terminalTools: string[] = []
  let invalidTerminal = false
  const addServer = (value: unknown) => {
    if (value == null) return
    if (typeof value !== 'string') {
      invalidTerminal = true
      return
    }
    const trimmed = value.trim()
    if (trimmed) terminalServers.push(trimmed)
  }
  const addTool = (value: unknown) => {
    if (value == null) return
    if (typeof value !== 'string') {
      invalidTerminal = true
      return
    }
    const trimmed = value.trim()
    if (!trimmed) return
    const parts = mcpStructuredName.exec(trimmed)
    if (parts) {
      terminalServers.push(parts[1])
      terminalTools.push(parts[2])
    } else terminalTools.push(trimmed)
  }
  addServer(meta.serverName)
  addServer(meta.server_name)
  addServer(mcpMeta.serverName)
  addServer(mcpMeta.server_name)
  for (const claim of toolClaims) addTool(claim)
  addTool(ownName)
  addTool(cached)
  addTool(storedName)
  if (title) {
    const parts = mcpStructuredName.exec(title)
    if (parts) {
      terminalServers.push(parts[1])
      terminalTools.push(parts[2])
    } else if (title.startsWith('mcp__') || title.startsWith('best-services') ||
      terminalServiceToolNames.has(title)) {
      addTool(title)
    }
  }
  const terminalClaim =
    (terminalMcp !== undefined && terminalServers.some((v) => v === terminalMcp.name)) ||
    terminalServers.some((v) => v.startsWith('best-services')) ||
    terminalTools.some((v) =>
      terminalServiceToolNames.has(v) ||
      v.includes('best-services') ||
      /(?:^|__)(?:dev_service|list_terminals|read_thread_terminal)$/.test(v),
    )
  if (terminalClaim) {
    const hasIdentity =
      !!ownName ||
      !!cached ||
      !!storedName ||
      toolClaims.some((v) => v != null) ||
      [meta.serverName, meta.server_name, mcpMeta.serverName, mcpMeta.server_name].some((v) => v != null)
    const valid =
      !!terminalMcp &&
      !invalidTerminal &&
      !['execute', 'edit', 'delete', 'move'].includes(call.kind ?? '') &&
      (hasIdentity || (isKimi && !ownName)) &&
      terminalServers.length > 0 &&
      terminalServers.every((v) => v === terminalMcp.name) &&
      terminalTools.length > 0 &&
      new Set(terminalTools).size === 1 &&
      terminalServiceToolNames.has(terminalTools[0]!)
    return valid
      ? { call: withName, mcp: true }
      : { call: withName, mcp: false, denied: true }
  }
  if (call.kind === 'execute' || call.kind === 'edit' || call.kind === 'delete' || call.kind === 'move')
    return rejected
  if (ownName && mcpExplicitNames.has(ownName)) return rejected
  if (ownName && cached && cached !== ownName && !mcpStructuredName.test(ownName)) return rejected
  const claimed = (server?: string, tool?: string) =>
    (server !== undefined && pluginServerName(server)) || isHostTool(tool)
  const declared =
    claimed(structured?.[1], structured?.[2]) ||
    claimed(serverName ?? undefined, toolName ?? undefined) ||
    (isKimi && !ownName && claimed(titleParts?.[1] ?? title, titleParts?.[2])) ||
    isHostTool(stableName)
  if (declared) {
    if (!pluginMcp || (!structured && !titleParts && !hasMeta)) return reject
    if (stableName && !structured && (!isHostTool(stableName) || !hasMeta)) return reject
    const target = structured?.[2] ?? titleParts?.[2] ?? toolName
    if (
      target !== pluginToolName &&
      target !== 'global_skill' &&
      target !== parentContextToolName &&
      target !== codeGuideToolName
    )
      return reject
    if (target === pluginToolName && pluginMcp.pluginTools === false) return reject
    if (target === 'global_skill' && pluginMcp.globalSkills !== true) return reject
    if (target === parentContextToolName && pluginMcp.parentContext !== true) return reject
    if (target === codeGuideToolName && pluginMcp.codeGuide !== true) return reject
    if (
      [structured?.[1], titleParts?.[1], serverName].some(
        (v) => v != null && v !== pluginMcp.name,
      )
    ) {
      return reject
    }
    if (
      [structured?.[2], titleParts?.[2], toolName, structured ? undefined : stableName].some(
        (v) => v != null && v !== target,
      )
    ) {
      return reject
    }
    return { call: withName, mcp: true }
  }
  if (structured) {
    if (hasMeta && (serverName !== structured[1] || toolName !== structured[2]))
      return reject
    return { call: withName, mcp: true }
  }
  if (hasMeta) {
    if (mcpToolName.test(serverName!) && mcpToolName.test(toolName!)) return { call: withName, mcp: true }
    return reject
  }
  if (isKimi && !ownName) {
    if (title) {
      if (browserMcp && title === 'mcp__' + browserMcp.name + '__browser')
        return { call: withName, mcp: true }
      if (cached && title === cached && mcpStructuredName.test(title))
        return { call: withName, mcp: true }
    }
  }
  return reject
}

// Kimi Code 2.11.0 ACP 没有把 --skills-dir 交给服务端，因此只针对其两个项目技能目录过滤。
function kimiProjectSkillRoots(root: string): string[] {
  if (process.platform !== 'darwin') return []
  try {
    const workDir = realpathSync.native(root)
    const homeDir = realpathSync.native(homedir())
    if (workDir === homeDir) return []
    let projectRoot = workDir
    for (let dir = workDir; ; dir = dirname(dir)) {
      if (existsSync(join(dir, '.git'))) {
        projectRoot = dir
        break
      }
      const parent = dirname(dir)
      if (parent === dir) break
    }
    if (projectRoot === homeDir) return []
    return [join(projectRoot, '.agents', 'skills'), join(projectRoot, '.kimi-code', 'skills')]
  } catch {
    throw new AgentError('无法核对 Kimi 项目技能目录')
  }
}

type Lease = Awaited<ReturnType<AcpSessions['acquire']>>

// Bind all callbacks to one owner at a time. In particular, cached transport
// state cannot answer permission requests with a previous turn's authority.
function bindEvents(pipe: AcpTransport, turn: AcpTurn | undefined, signal: AbortSignal) {
  const tool = turn && acpTools(turn)
  const compact = turn && acpCompactions(turn)
  const toolNames = acpToolNames(turn?.task.agentId === 'kimi')
  const previews = acpCommandPreviews()
  const lane = { id: undefined as string | undefined, sending: false }
  let kimi: KimiContext | undefined
  const injectedNames = new Set<string>()
  const life = AbortSignal.any([signal, pipe.connection.signal])
  const wakeId = 'wake-' + (turn?.task.events.length ?? 0)
  const wakeup = turn?.task.agentId === 'kimi' && !turn.task.compact
    ? new KimiWakeup(life, state => {
        turn.emit('progress', state === 'waiting' ? '等待后台回复' : '正在接收后台回复', {
          id: wakeId, action: 'background', state: state === 'waiting' ? 'pending' : 'running',
        })
      }, pipe.background)
    : undefined
  if (turn?.task.agentId === 'kimi' && compact) kimi = new KimiContext(turn, life, compact, pipe.meter)
  const permission: AcpHandlers['permission'] = async (params) => {
    const { id } = lane
    if (!lane.sending || turn?.task.compact) return { outcome: { outcome: 'cancelled' as const } }
    // Orca acp-structured-permission-handler.ts (MIT). Best owns scoped
    // grants. Even a confirmed full-access turn never persists allow_always.
    const option = params.options.find((p) => p.kind === 'allow_once')
    const isKimi = turn?.task.agentId === 'kimi'
    const cuaMcp =
      turn?.computerUseMcp && injectedNames.has(turn.computerUseMcp.name)
        ? turn.computerUseMcp
        : undefined
    // CUA is resolved before anything else and never falls through to the
    // ordinary MCP or approval paths.
    const cua = resolveCuaCall(
      params.toolCall,
      toolNames.cachedName(params.toolCall.toolCallId),
      cuaMcp,
      isKimi,
    )
    const resolved = cua.claimed
      ? undefined
      : resolveToolCall(
          params.toolCall,
          toolNames,
          turn?.browser?.mcp && injectedNames.has(turn.browser.mcp.name) ? turn.browser.mcp : undefined,
          turn?.terminalServicesMcp && injectedNames.has(turn.terminalServicesMcp.name)
            ? turn.terminalServicesMcp
            : undefined,
          turn?.pluginToolsMcp && injectedNames.has(turn.pluginToolsMcp.name)
            ? turn.pluginToolsMcp
            : undefined,
          isKimi,
        )
    if (
      option?.optionId &&
      params.options.filter((p) => p.optionId === option.optionId).length === 1 &&
      params.toolCall.toolCallId &&
      turn &&
      id &&
      params.sessionId === id &&
      lane.sending &&
      !signal.aborted &&
      (cua.claimed
        ? cua.allow
        : resolved!.mcp || (!('denied' in resolved! && resolved.denied) && (await approveAcp(turn, previews.forRequest(resolved!.call))))) &&
      lane.sending &&
      !signal.aborted
    ) {
      turn.active()
      if (turn.command && resolved && !resolved.mcp)
        tool?.({ ...resolved.call, status: 'in_progress' }, 'approved', resolved.call.name ?? undefined)
      if (!cua.claimed && params.toolCall.kind && acpAction(params.toolCall.kind) === 'edit')
        tool?.({ ...params.toolCall, status: 'in_progress' }, 'tool_call')
      else if (!cua.claimed && !params.toolCall.kind && (params.toolCall.content || params.toolCall.locations))
        tool?.({ ...params.toolCall, status: 'in_progress' }, 'tool_call_update')
      return { outcome: { outcome: 'selected' as const, optionId: option.optionId } }
    }
    if (lane.sending && params.sessionId === id && !signal.aborted)
      tool?.({ toolCallId: params.toolCall.toolCallId }, 'denied')
    return { outcome: { outcome: 'cancelled' as const } }
  }
  const handlers: AcpHandlers = {
    async permission(params) {
      if (!lane.sending || !lane.id || params.sessionId !== lane.id) return { outcome: { outcome: 'cancelled' } }
      const resume = wakeup?.approval(params.toolCall)
      try {
        return await permission(params)
      } finally {
        resume?.()
      }
    },
    update(params) {
      const { id, sending } = lane
      const update = params.update
      if (!turn || !update || signal.aborted) return
      if (sending && id === params.sessionId) wakeup?.update(update)
      if (kimi?.update(params.sessionId, update)) return
      if (!id || !sending || params.sessionId !== id) return
      if (kimi && update.sessionUpdate === 'agent_thought_chunk' && update.content.type === 'text') {
        turn.generatedUnits?.(estimateUnits(update.content.text))
        return
      }
      if (update.sessionUpdate === 'usage_update') {
        const context = contextWindow(update.used, update.size)
        if (context) turn.usage?.(context)
        return
      }
      if (update.sessionUpdate === 'compaction_update')
        return compact?.(update.compactionId, update.status)
      if (update.sessionUpdate === 'compaction_summary_chunk')
        return compact?.(update.compactionId, 'in_progress')
      if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text')
        turn.emit('answer', update.content.text)
      if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        const priorName = toolNames.cachedName(update.toolCallId)
        toolNames.observe(update)
        previews.observe(update)
        const toolName =
          typeof update.name === 'string' && update.name.trim()
            ? update.name.trim()
            : toolNames.cachedName(update.toolCallId) ?? priorName
        tool?.(update, update.sessionUpdate, toolName)
      }
    },
  }
  pipe.handlers = handlers
  return {
    handlers, lane, kimi, injectedNames,
    resume(id: string) {
      lane.id = id
      lane.sending = true
      kimi?.ready(id)
      wakeup?.resume()
    },
    async drain() {
      const result = await wakeup?.drain()
      if (!result || result === 'none' || !turn) return
      turn.active()
      const complete = result === 'complete'
      turn.emit('progress', complete ? '已接收后台回复' : '后台回复未确认完成', {
        id: wakeId, action: 'background', state: complete ? 'completed' : 'failed',
      })
      ensure(complete, result === 'no-answer'
        ? 'Kimi 后台任务已结束，但未收到后续回复。请核对执行结果，系统未重发命令。'
        : 'Kimi 后台回复未正常结束，已保留收到的内容。请核对执行结果。')
    },
    dispose() {
      lane.sending = false
      injectedNames.clear()
      toolNames.clear()
      wakeup?.dispose()
      if (pipe.handlers === handlers) pipe.handlers = undefined
    },
  }
}

// An idle Kimi process can wake itself when a detached command exits. Acquire
// a fresh authority from the manager before accepting even the first frame.
function idleEvents(lease: Lease, wake?: AcpTurn['wakeAcp'], settled?: Promise<void>): AcpHandlers | undefined {
  const { pipe } = lease
  const id = pipe.nativeId
  for (const key of pipe.owners.keys()) if (!pipe.background.has(key)) pipe.owners.delete(key)
  if (!wake || !id || !pipe.background.size) return
  for (const key of pipe.background) if (!pipe.owners.has(key)) pipe.owners.set(key, wake)
  let opening: Promise<AcpHandlers | undefined> | undefined
  function open(toolId?: string) {
    // A process can finish while the parent is still capturing its patch.
    // Preserve order across that boundary, never deliver an old frame to a
    // different handler if an explicit send has acquired the session.
    return opening ??= Promise.resolve(settled).then(() => {
      if (pipe.handlers !== idle || pipe.dead || !id) return
      const receive = (toolId && pipe.owners.get(toolId)) ||
        (pipe.owners.size === 1 ? pipe.owners.values().next().value : undefined) || wake
      let target: AcpHandlers | undefined
      const accepted = receive?.(async turn => {
        ensure(lease.wake(), '后台会话已释放')
        const events = bindEvents(pipe, turn, turn.signal)
        events.resume(id)
        target = events.handlers
        let keep = false
        try {
          await events.drain()
          await events.kimi?.finishBackground()
          keep = true
        } finally {
          events.dispose()
          await lease.release(keep && !turn.signal.aborted, idleEvents(lease, receive))
        }
      })
      if (!accepted || !target) void lease.release(false)
      return target
    }).catch(() => {
      if (pipe.handlers === idle) void lease.release(false)
      return undefined
    })
  }
  const idle: AcpHandlers = {
    async permission(params) {
      if (params.sessionId === id) {
        const handlers = await open(params.toolCall.toolCallId)
        if (handlers) return handlers.permission(params)
      }
      return { outcome: { outcome: 'cancelled' } }
    },
    update(params) {
      if (params.sessionId !== id) return
      const u = params.update
      if (!opening) {
        if (u.sessionUpdate === 'tool_call_update' && (!pipe.background.has(u.toolCallId) ||
          (u.status !== 'completed' && u.status !== 'failed'))) return
        if ((u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk') &&
          u.content.type === 'text' && !u.content.text.trim()) return
        if (!['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(u.sessionUpdate)) return
      }
      void open(u.sessionUpdate === 'tool_call_update' ? u.toolCallId : undefined).then(h => h?.update(params))
    },
  }
  return idle
}

// Orca acp-prompt-request.ts (MIT). Retry only an explicit refusal before
// execution. Never retry a timeout, a dropped connection or accepted work.
async function sendPrompt(
  request: () => Promise<PromptResponse>, signal: AbortSignal, kimi: boolean, busy: () => void,
) {
  let wait = 1000
  for (;;) {
    signal.throwIfAborted()
    try {
      return await request()
    } catch (error) {
      if (!kimi || !(error instanceof RequestError) || error.code !== -32600 ||
        readRecord(error.data).code !== 'turn.agent_busy') throw error
      busy()
      await delay(wait, undefined, { signal })
      wait = Math.min(wait * 2, 5000)
    }
  }
}

async function connectAcp(
  program: Program,
  root: string,
  signal: AbortSignal,
  action:
    | { turn: AcpTurn; selected: string; negotiated?: (resume: boolean) => void; defaultEffort?: string }
    | { turn?: undefined; protectedId?: string; readOnly: boolean; forModel?: string },
) {
  const { turn } = action
  signal.throwIfAborted()
  const hidden = turn?.task.agentId === 'kimi' ? kimiProjectSkillRoots(root) : []
  const large = !!computerUseServer(turn)
  const lease = turn && await turn.acpSessions?.acquire(turn, program, hidden, large)
  const pipe = lease?.pipe ?? new AcpTransport(program, root, turn ? turn.task.permission === 'read-only' : action.readOnly, hidden, large)
  const { connection } = pipe
  const events = bindEvents(pipe, turn, signal)
  const { lane, kimi, injectedNames } = events
  let id: string | undefined
  let keep = false
  const agent = connection.agent
  async function writeConfig(sessionId: string, configId: string, value: string | boolean) {
    const reply = await agent.request<Pick<NewSessionResponse, 'configOptions'>>(
      'session/set_config_option',
      {
        sessionId,
        configId,
        ...(typeof value === 'boolean' ? { type: 'boolean' as const, value } : { value }),
      },
      opening,
    )
    return reply.configOptions
  }
  let cancelling: Promise<void> | undefined
  const cancel = () => {
    if (id) cancelling = agent.notify('session/cancel', { sessionId: id }).catch(() => {})
  }
  const options = { cancellationSignal: signal, stopWaitingOnCancel: true }
  const opening = {
    ...options,
    cancellationSignal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const init = pipe.init ??= await agent.request(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { session: { configOptions: { boolean: {} }, ...(turn && { compaction: {} }) } },
      },
      opening,
    )
    ensure(init.protocolVersion === PROTOCOL_VERSION, '不兼容的 ACP 协议版本')
    // Orca 1.4.214 acp-session-setup.ts (MIT, desktop/third-party/orca-LICENSE.txt).
    const capabilities = init.agentCapabilities
    const imageBlocks =
      turn && turn.input?.images.length
        ? (() => {
            ensure(
              turn.task.agentId === 'kimi' &&
                turn.model?.images !== false &&
                capabilities?.promptCapabilities?.image === true,
              '当前 ACP 程序不支持图片输入，请移除图片后发送，本轮未发送',
            )
            return acpImageBlocks(turn.input.images)
          })()
        : []
    const load = capabilities?.loadSession === true
    const resume = capabilities?.sessionCapabilities?.resume != null
    // Only advertise HTTP MCP when the agent declares support; otherwise skip
    // injection and continue the turn without MCP tools (never yolo mode).
    // Computer-use is injected only for a live non-compact, non-read-only turn.
    const mcpList =
      turn && !turn.task.compact && capabilities?.mcpCapabilities?.http === true
        ? [turn.browser?.mcp, turn.terminalServicesMcp, turn.pluginToolsMcp, computerUseServer(turn)]
            .filter((item) => item != null)
        : []
    const mcpServers = mcpList.map((item) => ({
      name: item.name,
      type: 'http' as const,
      url: item.url,
      headers: [{ name: 'Authorization', value: 'Bearer ' + item.token }],
    }))
    // A session may initialize every MCP server during opening. Choose one
    // instruction channel before that request, never prefix the user message.
    const systemPrompt = capabilities?.sessionCapabilities?.systemPrompt != null
    const fallback = systemPrompt ? undefined : mcpList.find((item) => item.setInstructions)
    const visual = turn?.visualAcceptance
    const visualInstructions = (systemPrompt || fallback) && visual &&
      mcpList.some((server) => server.name === visual.serverName)
      ? visual.instructions.trim()
      : ''
    const instructions = turn && !turn.task.compact
      ? [turn.instructions, mcpList.length > 0 && turn.toolInstructions, visualInstructions]
          .filter(Boolean).join('\n\n').trim()
      : ''
    const request = {
      cwd: root,
      mcpServers,
      ...(systemPrompt && instructions && {
        systemPrompt: { mode: 'append', content: [{ type: 'text' as const, text: instructions }] },
      }),
    }
    if (!turn) {
      // ACP publishes per-project options on session/new. This temporary
      // session never receives a prompt or a permission grant.
      const probe = await agent.request<NewSessionResponse>('session/new', request, opening)
      const sessionId = probe.sessionId
      ensure(sessionId !== action.protectedId, '无法区分临时会话和原会话，本轮未发送')
      try {
        // Orca acp-listing-session-models.ts: inspect only the demanded
        // model in this throwaway session. Keep the original default ID.
        const option = acpModelOption(probe.configOptions)
        const models = listedAcpModels(option)
        const active = models.find((row) => row.id === option?.currentValue)
        if (active) {
          active.isDefault = true
          describeAcpModel(active, probe.configOptions)
        }
        if (action.forModel && action.forModel !== 'default' && action.forModel !== active?.id) {
          const row = models.find((item) => item.id === action.forModel)
          ensure(row && sessionId, 'Agent 未提供所选模型，请刷新模型列表')
          const applied = await selectAcpModel(
            probe.configOptions,
            row.id,
            (key, value) => writeConfig(sessionId, key, value),
            signal,
          )
          describeAcpModel(row, applied)
        }
        return { models, defaultId: option?.currentValue }
      } finally {
        if (sessionId && !signal.aborted) {
          const cleanup = {
            cancellationSignal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
            stopWaitingOnCancel: true,
          }
          if (capabilities?.sessionCapabilities?.close)
            await agent.request('session/close', { sessionId }, cleanup).catch(() => {})
          if (capabilities?.sessionCapabilities?.delete && !cleanup.cancellationSignal.aborted)
            await agent.request('session/delete', { sessionId }, cleanup).catch(() => {})
        }
        signal.throwIfAborted()
      }
    }
    action.negotiated?.(load || resume)
    let config: NewSessionResponse['configOptions']
    if (turn.nativeId !== undefined)
      ensure(turn.nativeId.trim() && (load || resume), '此 ACP 程序无法恢复原会话，请新建会话')
    if (instructions) fallback?.setInstructions?.(instructions)
    if (turn.nativeId !== undefined) {
      try {
        // Each send binds fresh, short-lived MCP grants. Reopen only the
        // native session on this transport, not the account or CLI process.
        const warm = pipe.nativeId === turn.nativeId
        if (warm && capabilities?.sessionCapabilities?.close && !pipe.background.size)
          await agent.request('session/close', { sessionId: turn.nativeId }, opening)
        const existing = await agent.request<Pick<NewSessionResponse, 'configOptions'>>(
          warm && resume ? 'session/resume' : load ? 'session/load' : 'session/resume',
          { ...request, sessionId: turn.nativeId },
          opening,
        )
        config = existing.configOptions
      } catch (error) {
        turn.signal.throwIfAborted()
        if (error instanceof RequestError && error.code === -32002)
          throw new AgentError('找不到原 ACP 会话，请核对原账户和项目，或新建会话')
        if (error instanceof RequestError && error.code === -32000)
          throw new AgentError('ACP 程序需要重新登录，请使用原账户后再继续')
        throw new AgentError('无法恢复原 ACP 会话，请检查程序和项目权限。本轮问题未发送')
      }
      id = turn.nativeId
    } else {
      const created = await agent.request<NewSessionResponse>('session/new', request, opening)
      id = created.sessionId
      config = created.configOptions
    }
    turn.active()
    const sessionId = id
    ensure(sessionId?.trim(), 'Agent 未返回有效会话，本轮未发送')
    lane.id = pipe.nativeId = sessionId
    const reusable = !!(load || resume) && (turn.task.agentId === 'kimi' || !!capabilities?.sessionCapabilities?.close)
    const command = async (name: 'compact' | 'usage', cancellationSignal: AbortSignal) => {
      const result = await agent.request<PromptResponse>(
        'session/prompt',
        { sessionId, prompt: [{ type: 'text', text: '/' + name }] },
        { cancellationSignal, stopWaitingOnCancel: true },
      )
      ensure(result.stopReason === 'end_turn', 'Kimi 命令未正常结束')
    }
    if (turn.task.compact) {
      ensure(kimi && sessionId === turn.nativeId, '无法确认原 Kimi 会话')
      kimi.ready(sessionId)
      await kimi.compact(command)
      await kimi.finish(command)
      keep = reusable
      return
    }
    // Orca kimi-acp-launch-spec.ts and acp-live-permission-mode.ts (MIT).
    // A resumed Kimi session can report default while actually enforcing auto.
    // Reset on every handshake, before sending input. The host answers
    // individual permission requests, rather than persisting a bypass mode.
    if (turn.task.agentId === 'kimi') {
      const mode =
        config?.find((item) => item.type === 'select' && item.id === 'permission_mode') ??
        config?.find((item) => item.type === 'select' && item.category === 'mode')
      if (mode?.type === 'select') {
        const choices = mode.options.flatMap((item) => ('options' in item ? item.options : [item]))
        if (choices.some((item) => item.value === 'default')) {
          try {
            const applied = await agent.request<Pick<NewSessionResponse, 'configOptions'>>(
              'session/set_config_option',
              { sessionId: id, configId: mode.id, value: 'default' },
              opening,
            )
            ensure(applied.configOptions?.find((item) => item.id === mode.id)?.currentValue === 'default')
            config = applied.configOptions
          } catch {
            signal.throwIfAborted()
            throw new AgentError('Kimi 未确认工具权限，本轮未发送')
          }
        } else {
          ensure(!['auto', 'yolo'].includes(mode.currentValue), 'Kimi 无法关闭自动授权，本轮未发送')
        }
      }
    }
    const { selected, defaultEffort } = action
    const write = (key: string, value: string | boolean) => writeConfig(sessionId, key, value)
    if (selected !== 'default') config = await selectAcpModel(config, selected, write, signal)
    await applyAcpControls(turn, config, defaultEffort, write)
    await turn.filesReady
    turn.active()
    turn.bind(id)
    for (const server of mcpServers) injectedNames.add(server.name)
    const text = turn.input?.text ?? turn.task.prompt
    if (kimi) {
      await kimi.beginPrompt(sessionId)
      turn.active()
    }
    lane.sending = true
    if (visualInstructions) turn.emit('progress', '启用技能 · 视觉验收')
    const prompt = sendPrompt(() => agent.request<PromptResponse>(
      'session/prompt',
      {
        sessionId,
        prompt: [{ type: 'text', text }, ...imageBlocks],
      },
      options,
    ), signal, !!kimi, () => {
      // During a refusal there is no accepted target for a steer. Keep the
      // current send queued locally until Kimi explicitly accepts it.
      turn.onSteer?.(undefined)
    })
    // Orca 1.4.214 acp-steering-dialect.ts (MIT). Only the running prompt
    // accepts steering, never a second session/prompt or a maintenance command.
    const steerable = !!kimi && readRecord(readRecord(init._meta).steering).supported === true
    let steering: Promise<void> | undefined
    const inject = async (text: string) => {
      const uncertain = '未能确认 Kimi 补充指令的送达状态，请核对会话。不会自动重试。'
      const reply = await agent.request(
        '_session/steering',
        { sessionId, prompt: [{ type: 'text', text }] },
        { ...options, cancellationSignal: AbortSignal.any([signal, connection.signal, AbortSignal.timeout(15000)]) },
      ).catch(() => { throw new AgentError(uncertain) })
      turn.active()
      const { outcome } = readRecord(reply)
      ensure(outcome !== 'promptRequired', '当前 Kimi 回合已结束，补充指令未发送，请重新发送')
      ensure(outcome === 'injected', uncertain)
    }
    try {
      if (steerable) turn.onSteer?.((text) => {
        if (!lane.sending || signal.aborted) return Promise.reject(new AgentError('本轮已经结束'))
        if (steering) return Promise.reject(new AgentError('请等待上一条补充指令确认'))
        steering = inject(text).finally(() => { steering = undefined })
        return steering
      })
      const response = await prompt
      ensure(response.stopReason === 'end_turn', 'ACP 任务未正常结束')
    } finally {
      if (steerable) turn.onSteer?.(undefined)
      // end_turn may precede the in-flight receipt. Its failure belongs to
      // the caller of onSteer, not to the original answer.
      await steering?.catch(() => {})
    }
    await events.drain()
    lane.sending = false
    if (pipe.background.size) await kimi?.finishBackground()
    else await kimi?.finish(command)
    keep = reusable
  } finally {
    events.dispose()
    signal.removeEventListener('abort', cancel)
    if (cancelling) await Promise.race([cancelling, delay(500, undefined, { ref: false })])
    if (lease) await lease.release(keep && !signal.aborted, idleEvents(lease, turn?.wakeAcp, turn?.promptSettled))
    else await pipe.close()
  }
}
