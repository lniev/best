import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import type { AgentActivity, AgentTurn } from '@best/agent-core'
import { AgentError, ensure } from '../errors'
import { isClaudeEffort, listedClaudeModels } from '../inventory/models'
import { probeEnvironment } from '../inventory/probe'
import { createIncrementalNdjsonFramer } from './codex/orca/json-stream/main-process-ndjson-framer'
import { readFirstString, readRecord, readString } from './codex/orca/item-fields'
import {
  computerToolLabel,
  computerUseServer,
  isComputerTool,
  isComputerUseServer,
} from './computer-use'
import { claudeInput } from './input'
import { claudeUsage } from './claude-usage'
import { launch, programEnv, readOnlyLauncher, type Program } from './process'
import { approveClaude } from './tool-permission'
import { parseImagePart, recordStructuredImages, type StructuredImage } from './image-recording'
import { delegate, delegateInfo } from './delegate'
import { activityTargets } from './activity-targets'

// 识别 CUA 相关工具名；是否放行由 canUseTool 的精确校验决定。
function isCuaName(name: string, sourceName: unknown) {
  return (
    isComputerUseServer(sourceName) ||
    name.startsWith('mcp__best-computer-use') ||
    /(?:^|__)cua_/.test(name)
  )
}

function cuaToolAllowed(name: string, mcpSource: unknown, serverName: string | undefined) {
  if (!serverName || typeof name !== 'string') return false
  const mcp = `mcp__${serverName}__`
  const exact = name.startsWith(mcp) ? name.slice(mcp.length) : undefined
  const exactTool = exact !== undefined && isComputerTool(exact)
  if (mcpSource !== undefined && mcpSource !== null) {
    if (typeof mcpSource !== 'object') return false
    const record = mcpSource as Record<string, unknown>
    if (record.name !== serverName || typeof record.source !== 'string' || record.source.length === 0)
      return false
    if (name.includes('__')) return exactTool
    return isComputerTool(name)
  }
  return exactTool
}

// From Orca 1.4.214 claude-model-list-probe.ts (MIT). "claude models"
// would start a conversation. A control-only stdin never supplies a prompt.
export async function claudeModels(program: Program, root: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const proc = launch({ ...program, env: probeEnvironment }, root, [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--strict-mcp-config',
    '--settings',
    '{"disableAllHooks":true}',
    // Follow the user's provider settings without importing a project's config.
    '--setting-sources',
    'user',
    '--tools',
    '',
    '--no-session-persistence',
  ])
  const requestId = 'best-model-discovery'
  const result = Promise.withResolvers<ReturnType<typeof listedClaudeModels>>()
  const fail = () => result.reject(new AgentError('无法读取 Claude Code 模型，请核对 CLI 版本和登录状态'))
  const limit = AbortSignal.any([signal, AbortSignal.timeout(15000)])
  const framer = createIncrementalNdjsonFramer(
    (message) => {
      const frame = readRecord(message)
      const response = readRecord(frame.response)
      if (frame.type !== 'control_response' || response.request_id !== requestId) return
      const { models } = readRecord(response.response)
      if (response.subtype !== 'success' || !Array.isArray(models) || models.length > 1000) return fail()
      result.resolve(listedClaudeModels(models))
    },
    fail,
    { maxLineBytes: 1024 * 1024, acceptLine: (line) => line.includes(requestId) },
  )
  limit.addEventListener('abort', fail, { once: true })
  proc.child.once('close', fail)
  try {
    proc.child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      try {
        framer.feed(chunk)
      } catch {
        fail()
      }
    })
    proc.child.stdin.end(
      JSON.stringify({
        type: 'control_request',
        request_id: requestId,
        request: { subtype: 'list_models' },
      }) + '\n',
    )
    return await result.promise
  } finally {
    limit.removeEventListener('abort', fail)
    await proc.close()
  }
}

function claudeTool(name: string): [AgentActivity['action'], string] {
  if (isCuaName(name, undefined))
    return ['tool', computerToolLabel(name.split('__').at(-1) ?? '') ?? '电脑操作']
  if (name === 'Bash') return ['command', '执行命令']
  if (name === 'Read') return ['read', '读取文件']
  if (name === 'LS') return ['list', '列出文件']
  if (name === 'Glob') return ['search', '查找文件']
  if (name === 'Grep') return ['search', '搜索内容']
  if (name === 'WebSearch') return ['search', '搜索网页']
  if (name === 'WebFetch') return ['read', '读取网页']
  if (name === 'Write') return ['edit', '写入文件']
  if (['Edit', 'MultiEdit', 'NotebookEdit'].includes(name)) return ['edit', '编辑文件']
  return ['tool', '使用工具 · ' + name]
}

type ClaudeToolCall = { title: string; activity: AgentActivity; name: string; path?: string }

function finishEdit(turn: AgentTurn, call: ClaudeToolCall, result: unknown) {
  if (!turn.fileEdit || call.activity.action !== 'edit') return
  const output = readRecord(result)
  const reported = readString(output, 'filePath')
  const path = call.path ?? reported
  if (!path) return
  const { id, state } = call.activity
  const mismatch = reported && resolve(turn.root, reported) !== resolve(turn.root, path)
  if (state !== 'completed' || output.staged === true || mismatch) {
    turn.fileEdit({ id, path, phase: 'failed' })
    return
  }
  // FileWriteOutput also uses null for omitted large originals.
  // Only an explicit create proves that the file did not exist.
  const create = call.name === 'Write' && output.type === 'create'
  const before = typeof output.originalFile === 'string' ? output.originalFile : create ? null : undefined
  const after = call.name === 'Write' && typeof output.content === 'string' ? output.content : undefined
  turn.fileEdit({ id, path, phase: 'done', before, after })
}

function claudeToolResultImages(result: unknown): StructuredImage[] {
  const images: StructuredImage[] = []
  try {
    if (!Array.isArray(result)) return images
    for (const block of result) {
      if (!block || typeof block !== 'object') continue
      const record = block as Record<string, unknown>
      if (record.type !== 'tool_result' || !Array.isArray(record.content)) continue
      for (const entry of record.content) {
        if (!entry || typeof entry !== 'object') continue
        const part = entry as Record<string, unknown>
        if (part.type !== 'image') continue
        const source = typeof part.source === 'object' && part.source !== null
          ? (part.source as Record<string, unknown>)
          : undefined
        const image = parseImagePart(source?.data ?? part.data, source?.media_type ?? part.mimeType)
        if (image) images.push(image)
        if (images.length >= 24) return images
      }
    }
  } catch {
    return []
  }
  return images
}

function claudeTools(turn: AgentTurn) {
  // Streaming starts and assistant blocks can describe the same invocation.
  // Keep only its public name; neither arguments nor tool_result text are shown.
  const calls = new Map<string, ClaudeToolCall>()
  const targets = activityTargets(turn.root)
  function report(title: string, activity: AgentActivity) {
    const { action } = activity
    turn.emit(action === 'command' ? 'command' : action === 'edit' ? 'file' : 'progress', activity.subagent ? '子智能体' : title, activity)
  }
  return {
    start(key: string, name: string, input: unknown) {
      if (!key || !name) return
      let call = calls.get(key)
      const first = !call
      if (!call) {
        const [action, title] = claudeTool(name)
        const activity: AgentActivity = { id: 't' + (calls.size + 1), action, state: 'running' }
        if (activity.action === 'tool') {
          const meta = delegate(turn.task.id, activity.id, name)
          if (meta) {
            // Only the description of an Agent/Task tool input becomes the task summary.
            const info = delegateInfo('claude', name, input)
            activity.subagent = info ? { ...meta, ...info } : meta
          }
        }
        call = { title, activity, name }
        calls.set(key, call)
      }
      if (call.name !== name || call.activity.state !== 'running') return
      const { action } = call.activity
      const fields = readRecord(input)
      const path = name === 'Read' || action === 'edit'
        ? readFirstString(fields, ['file_path', 'path', 'notebook_path'])
        : null
      let groupKey: string | undefined
      if (path) groupKey = targets.file(name === 'Read' ? 'read' : 'edit', [path])
      if (name === 'Glob' || name === 'Grep') groupKey = targets.search(fields, name)
      const learned = groupKey && !call.activity.groupKey
      if (learned) call.activity = { ...call.activity, groupKey }
      if (first || learned) report(call.title, call.activity)
      if (!path || call.path || action !== 'edit') return
      // Orca native-chat-edit-normalize.ts. A streamed start can have no input
      // yet. Edit's old_string/new_string are snippets, never whole files.
      call.path = path
      turn.fileEdit?.({ id: call.activity.id, path, phase: 'start' })
    },
    finish(key: string, state: 'completed' | 'failed' | 'cancelled', result?: unknown, toolResultContent?: unknown) {
      const call = calls.get(key)
      // Only known tool invocations that completed successfully may record images.
      if (!call || call.activity.state !== 'running') return
      if (state === 'completed' && toolResultContent !== undefined) {
        const images = claudeToolResultImages([{ type: 'tool_result', content: toolResultContent }])
        if (images.length) recordStructuredImages(turn, images)
      }
      call.activity = { ...call.activity, state }
      if (call.activity.subagent) call.activity.subagent = { ...call.activity.subagent, stage: 'update' }
      finishEdit(turn, call, result)
      report(call.title, call.activity)
    },
  }
}

export async function runClaude(program: Program, turn: AgentTurn) {
  const { effort, fast } = turn.task
  if (effort !== undefined)
    ensure(isClaudeEffort(effort) && turn.model?.efforts?.includes(effort), '当前 Claude 模型不支持该思考强度')
  if (fast) ensure(turn.model?.supportsFast, '当前 Claude 模型不支持 Fast')
  const protect = turn.task.permission === 'read-only' ? readOnlyLauncher(turn.root) : undefined
  const { query } = await import('@anthropic-ai/claude-agent-sdk')
  await turn.filesReady
  turn.active()
  ensure(turn.nativeId === undefined || turn.nativeId.trim(), '原 Claude Code 会话标识无效，请新建会话')
  const abortController = new AbortController()
  const cancel = () => abortController.abort()
  turn.signal.addEventListener('abort', cancel, { once: true })
  let received = false
  const tools = claudeTools(turn)
  const usage = turn.usage && claudeUsage()
  const model = turn.task.modelId === 'default' ? undefined : turn.task.modelId
  // Orca claude-structured-options.ts (MIT, desktop/third-party/orca-LICENSE.txt).
  // A live model change requires streaming input. Hold the question until the
  // SDK has accepted setModel, including undefined to reset the CLI default.
  const switchModel =
    turn.nativeId && turn.previousModelId !== undefined && turn.previousModelId !== turn.task.modelId
  // Orca claude-structured-options.ts and claude-structured-spawn-options.ts.
  // Flag settings are session-only. Hold user input until the model and all
  // requested overrides have been accepted, including an explicit reset.
  const resetEffort = !!turn.nativeId && !!turn.previousEffort && effort === undefined
  const setFast = !!fast || !!turn.previousFast
  const ready = switchModel || effort || resetEffort || setFast ? Promise.withResolvers<boolean>() : undefined
  // 电脑操作服务仅在本轮注入：非 compact 且非只读。
  const computerUseMcp = computerUseServer(turn)
  const mcpServers = Object.fromEntries(
    [turn.browser?.mcp, turn.terminalServicesMcp, turn.pluginToolsMcp, computerUseMcp].flatMap((mcp) =>
      mcp
        ? [[mcp.name, {
            type: 'http' as const,
            url: mcp.url,
            headers: { Authorization: 'Bearer ' + mcp.token },
          }]]
        : [],
    ),
  )
  try {
    let retained = false
    const execution = query({
      prompt: claudeInput(turn, ready?.promise),
      options: {
        abortController,
        ...(turn.prediction && { promptSuggestions: true }),
        cwd: turn.root,
        pathToClaudeCodeExecutable: program.file,
        env: programEnv(program),
        ...(model && { model }),
        resume: turn.nativeId,
        // The SDK otherwise snapshots the first prompt and ignores later
        // changes to the host's per-turn rules on resume.
        systemPrompt: {
          type: 'preset',
          preset: 'claude_code',
          snapshot: false,
          ...(turn.instructions && { append: turn.instructions }),
        },
        // Orca claude-structured-permission-options.ts (MIT). Select a mode
        // explicitly to override the user's default. Best answers consent
        // callbacks even for full access, without a permanent CLI grant.
        permissionMode: protect ? 'dontAsk' : 'default',
        ...(protect && {
          tools: ['Read', 'Glob', 'Grep'],
          spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) => {
            const start = protect(command, args)
            return spawn(start.file, start.args, { cwd, env, signal, stdio: ['pipe', 'pipe', 'ignore'] })
          },
        }),
        // Match discovery's account/provider while excluding local and project settings.
        settingSources: ['user'],
        // 仅限制主会话的原生技能目录，文件访问仍受既有权限控制。
        skills: [],
        settings: {
          disableAllHooks: true,
          ...((turn.model?.supportsFast || setFast || fast === false) && { fastMode: false }),
        },
        settingsDelivery: 'initialize',
        strictMcpConfig: true,
        ...(Object.keys(mcpServers).length > 0 && { mcpServers }),
        includePartialMessages: true,
        canUseTool: async (name, input, options) => {
          if (!options.signal.aborted && claudeTool(name)[0] === 'edit')
            tools.start(options.toolUseID, name, input)
          const mcpSource = (options as { mcpServer?: unknown }).mcpServer
          const sourceObject = typeof mcpSource === 'object' && mcpSource !== null
          const sourceRecord = sourceObject ? (mcpSource as Record<string, unknown>) : undefined
          const sourceName = sourceRecord?.name
          const validSourceName = typeof sourceName === 'string' && sourceName.length > 0
          const sourceType = sourceRecord?.source
          // 电脑操作（CUA）工具须严格匹配本轮注入的服务与白名单，绝不回落普通自动放行或用户审批。
          if (isCuaName(name, sourceName)) {
            const allowed = cuaToolAllowed(name, mcpSource, computerUseMcp?.name)
            const ok = !options.signal.aborted && allowed
            turn.active()
            if (options.signal.aborted) tools.finish(options.toolUseID, 'cancelled')
            return ok && !options.signal.aborted
              ? { behavior: 'allow', updatedInput: input }
              : { behavior: 'deny', message: '本轮不允许执行此电脑操作' }
          }
          const guide = name === 'code_guide' || name.endsWith('__code_guide')
          const claimedPlugin =
            name.startsWith('mcp__best-plugins') ||
            (typeof sourceName === 'string' && sourceName.startsWith('best-plugins')) ||
            name === 'plugin_tool' ||
            name === 'global_skill' ||
            name === 'parent_context' ||
            guide ||
            name.endsWith('__plugin_tool') ||
            name.endsWith('__global_skill') ||
            name.endsWith('__parent_context')
          const pluginAllowed = (() => {
            if (!claimedPlugin) return undefined
            const mcp = turn.pluginToolsMcp
            if (!mcp) return false
            const targets: string[] = []
            if (mcp.pluginTools !== false) targets.push('plugin_tool')
            if (mcp.globalSkills === true) targets.push('global_skill')
            if (mcp.parentContext === true) targets.push('parent_context')
            if (mcp.codeGuide === true) targets.push('code_guide')
            const strictSource = Boolean(sourceObject) && validSourceName && sourceName === mcp.name
            const sourceEmpty = mcpSource === undefined || mcpSource === null
            return targets.some(
              (target) =>
                (name === `mcp__${mcp.name}__${target}` && (sourceEmpty || strictSource)) ||
                (name === target && strictSource),
            )
          })()
          const mcpAllowed =
            pluginAllowed ??
            (sourceObject &&
              validSourceName &&
              typeof sourceType === 'string' &&
              sourceType.length > 0)
          const ok =
            !options.signal.aborted &&
            (mcpAllowed || (!guide && (await approveClaude(turn, name, input, options.toolUseID))))
          turn.active()
          if (!ok || options.signal.aborted) tools.finish(options.toolUseID, 'cancelled')
          return ok && !options.signal.aborted
            ? { behavior: 'allow', updatedInput: input }
            : { behavior: 'deny', message: '用户未授权此次操作' }
        },
      },
    })
    try {
      if (ready) {
        try {
          if (switchModel) {
            await execution.setModel(model)
            turn.active()
          }
          if (effort || resetEffort || setFast) {
            await execution.applyFlagSettings({
              ...(isClaudeEffort(effort) ? { effortLevel: effort } : resetEffort ? { effortLevel: null } : {}),
              ...(setFast && { fastMode: fast === true }),
            })
          }
          turn.active()
          ready.resolve(true)
        } catch {
          turn.signal.throwIfAborted()
          throw new AgentError('Claude Code 未确认所选模型、思考强度或 Fast 设置，本轮未发送')
        }
      }
      const iterator = execution[Symbol.asyncIterator]()
      while (true) {
        const next = await iterator.next()
        if (next.done) break
        const message = next.value
        turn.active()
        if (turn.nativeId && message.session_id && message.session_id !== turn.nativeId) {
          abortController.abort()
          throw new AgentError('Claude Code 返回了不同的会话，已停止。请核对原账户及项目')
        }
        if (message.type === 'system' && message.subtype === 'init') turn.bind(message.session_id)
        usage?.observe(message)
        if (message.type === 'system' && message.subtype === 'compact_boundary')
          turn.emit('compact', '上下文已压缩')
        if (message.type === 'stream_event') {
          const event = message.event
          if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
            turn.emit('answer', event.delta.text)
            received = true
          } else if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') {
            tools.start(event.content_block.id, event.content_block.name, event.content_block.input)
          }
        }
        if (message.type === 'assistant' && !('isReplay' in message && message.isReplay)) {
          for (const block of message.message.content)
            if (block.type === 'tool_use') tools.start(block.id, block.name, block.input)
        }
        if (
          message.type === 'user' &&
          !('isReplay' in message && message.isReplay) &&
          !readRecord(message.tool_use_result).detachedToolCall &&
          Array.isArray(message.message.content)
        ) {
          const result = message.message.content.length === 1 ? message.tool_use_result : undefined
          for (const block of message.message.content)
            if (block.type === 'tool_result')
              tools.finish(block.tool_use_id, block.is_error ? 'failed' : 'completed', result, block.content)
        }
        if (message.type === 'result') {
          ensure(
            message.subtype === 'success' && !message.is_error,
            'Claude Code 未完成任务，请检查本机登录与权限',
          )
          turn.bind(message.session_id)
          const totals = usage?.result(message)
          if (totals) turn.usage?.(totals)
          if (!received) turn.emit('answer', message.result)
          if (turn.prediction) {
            const sessionId = message.session_id
            const lifetime = turn.prediction.offer(async (signal) => {
              while (!signal.aborted) {
                const item = await iterator.next()
                if (item.done || item.value.session_id !== sessionId) return null
                if (item.value.type === 'prompt_suggestion') return item.value.suggestion
                if (item.value.type !== 'system') return null
              }
              return null
            })
            retained = true
            void lifetime.finally(() => execution.close()).catch(() => {})
          }
          return
        }
      }
      throw new Error('missing result')
    } finally {
      ready?.resolve(false)
      if (!retained) execution.close()
    }
  } catch (error) {
    turn.signal.throwIfAborted()
    if (!turn.nativeId || error instanceof AgentError) throw error
    throw new AgentError('无法继续原 Claude Code 会话，请核对原账户、项目和本轮执行结果')
  } finally {
    turn.signal.removeEventListener('abort', cancel)
  }
}
