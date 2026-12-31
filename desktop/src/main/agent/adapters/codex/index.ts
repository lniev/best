import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AgentTurn } from '@best/agent-core'
import { localTaskSchema } from '@best/contracts'
import { JSONRPCClient, JSONRPCErrorException, type JSONRPCResponse } from 'json-rpc-2.0'
import { z } from 'zod'
import { AgentError, AgentSignInRequired, ensure } from '../../errors'
import { isCodexEffort, listCodexModelPages } from '../../inventory/models'
import { probeEnvironment } from '../../inventory/probe'
import { launch, type Program } from '../process'
import { computerUseServer, isComputerTool, isComputerUseServer } from '../computer-use'
import { sampleCodexPrompt } from './composer-predictions'
import { CodexWriter } from './writer-lifecycle'
import { codexInput } from '../input'
import { codexEvents, commandCall, compactionEvent } from './events'
import { codexCollab } from './collab'
import { codexImages } from './generated-images'
import { isGeneratedImageItem } from './image-generation'
import { codexApproval, codexPermissions } from './permissions'
import { projectSkillExclusions } from './project-skill-exclusions'
import { createIncrementalNdjsonFramer } from './orca/json-stream/main-process-ndjson-framer'
import { readRecord, readString } from './orca/item-fields'
import {
  readCodexThreadId,
  readCodexTurnErrorMessage,
  readCodexTurnId,
  readCodexTurnStatus,
} from './thread-facts'

type Frame = { method: string; id?: number | string; params: Record<string, unknown> }
const frameSchema = z.object({
  method: z.string(),
  id: z.union([z.number(), z.string()]).optional(),
  params: z.record(z.string(), z.unknown()).default({}),
})

const pluginServerIsClaim = (serverName: unknown) =>
  typeof serverName === 'string' &&
  (serverName === 'best-plugins' || serverName.startsWith('best-plugins-'))

function codexPluginToolAllowed(
  turn: AgentTurn,
  params: Record<string, unknown>,
  meta: Record<string, unknown>,
): boolean {
  const mcp = turn.pluginToolsMcp
  const rawCandidates = [meta.tool_name, meta.toolName, params.toolName, params.tool_name]
  const supplied = rawCandidates.filter((value) => value !== undefined)
  const cuaMcp = computerUseServer(turn)
  const names = supplied.filter((value): value is string => typeof value === 'string')
  const cuaClaim =
    isComputerUseServer(params.serverName) ||
    (!!cuaMcp && params.serverName === cuaMcp.name) ||
    supplied.some((name) => typeof name === 'string' && /(?:^|__)cua_/.test(name))
  if (cuaClaim) {
    return (
      !!cuaMcp &&
      params.serverName === cuaMcp.name &&
      supplied.length > 0 &&
      names.length === supplied.length &&
      names.every((name) => name.length > 0 && isComputerTool(name)) &&
      new Set(names).size === 1
    )
  }
  const terminalMcp = turn.terminalServicesMcp
  const terminalTools = new Set(['dev_service', 'list_terminals', 'read_thread_terminal'])
  const terminalClaim =
    (typeof params.serverName === 'string' &&
      (params.serverName === 'best-services' || params.serverName.startsWith('best-services-'))) ||
    (!!terminalMcp && params.serverName === terminalMcp.name) ||
    names.some((name) => /(?:^|__)(?:dev_service|list_terminals|read_thread_terminal)$/.test(name))
  if (terminalClaim) {
    if (
      !terminalMcp ||
      params.serverName !== terminalMcp.name ||
      supplied.length === 0 ||
      names.length !== supplied.length
    )
      return false
    const prefix = 'mcp__' + terminalMcp.name + '__'
    const allowed = (name: string) =>
      terminalTools.has(name) ||
      (name.startsWith(prefix) && terminalTools.has(name.slice(prefix.length)))
    return names.every(allowed) && new Set(names).size === 1
  }
  const reservedServer = pluginServerIsClaim(params.serverName)
  const claimed = names.some((name) => /(?:^|__)(?:plugin_tool|global_skill|parent_context|code_guide)$/.test(name))
  if (!reservedServer && !claimed) return true
  if (!mcp || params.serverName !== mcp.name || supplied.length !== names.length) return false
  if (names.length === 0) {
    return !mcp.globalSkills && !mcp.parentContext && !mcp.codeGuide && mcp.pluginTools !== false
  }
  if (!names.every((name) => name === names[0])) return false
  switch (names[0]) {
    case 'plugin_tool':
      return mcp.pluginTools !== false
    case 'global_skill':
      return mcp.globalSkills === true
    case 'parent_context':
      return mcp.parentContext === true
    case 'code_guide':
      return mcp.codeGuide === true
    default:
      return false
  }
}

async function connect<T>(
  program: Program,
  cwd: string,
  signal: AbortSignal,
  interact: (
    client: JSONRPCClient,
    handle: (listener: (message: Frame) => void) => void,
    write: (data: object) => void,
  ) => Promise<T>,
  extra: string[] = [],
  experimentalApi = false,
  writer?: CodexWriter,
) {
  signal.throwIfAborted()
  const proc = launch(program, cwd, ['app-server', ...extra])
  const { stdin, stdout } = proc.child
  let listener: ((message: Frame) => void) | undefined
  const failure = new AgentError('Codex 连接已关闭，请检查 CLI 版本、登录与项目权限')
  const write = (payload: object) => {
    if (!stdin.writable) throw failure
    stdin.write(JSON.stringify(payload) + '\n')
  }
  // Codex uses the JSON-RPC envelope without the jsonrpc version field.
  const rpc = new JSONRPCClient(({ id, method, params }) => write({ id, method, params }))
  const close = async () => {
    try {
      rpc.rejectAllPendingRequests('Codex disconnected')
    } finally {
      await proc.close()
    }
  }
  writer?.attach(proc.closed, close)
  const stop = Promise.withResolvers<never>()
  const fail = () => stop.reject(failure)
  void proc.closed.then(fail)
  const cancel = () => stop.reject(signal.reason)
  signal.addEventListener('abort', cancel, { once: true })
  const framer = createIncrementalNdjsonFramer(
    (record) => {
      const data = readRecord(record)
      if ('method' in data) {
        const message = frameSchema.parse(data)
        if (listener) listener(message)
        else if (message.id != null)
          write({ id: message.id, error: { code: -32601, message: 'Unsupported' } })
      } else if ('id' in data) {
        rpc.receive({ ...data, jsonrpc: '2.0' } as JSONRPCResponse)
      } else fail()
    },
    fail,
    // A native userMessage echo can contain 8 MiB of images as base64.
    { maxLineBytes: 16 * 1024 * 1024 },
  )
  stdout.setEncoding('utf8')
  stdout.on('data', (chunk: string) => {
    try {
      framer.feed(chunk)
    } catch {
      fail()
    }
  })
  async function handshake() {
    await rpc
      .timeout(15000)
      .request('initialize', {
        clientInfo: { name: 'best_desktop', title: 'Everon', version: '0.1.0' },
        ...(experimentalApi && { capabilities: { experimentalApi: true } }),
      })
    signal.throwIfAborted()
    write({ method: 'initialized', params: {} })
    return interact(rpc, (fn) => { listener = fn }, write)
  }
  try {
    return await Promise.race([stop.promise, handshake()])
  } finally {
    listener = undefined
    signal.removeEventListener('abort', cancel)
    // No server-initiated tool/approval calls are handled after the turn.
    if (!writer) await close()
  }
}

export function codexModels(program: Program, root: string, signal: AbortSignal) {
  return connect({ ...program, env: probeEnvironment }, root, signal, (rpc) =>
    listCodexModelPages((params) => {
      signal.throwIfAborted()
      return rpc.timeout(15000).request('model/list', params)
    }),
  ).catch(error => {
    if (requiresLogin(error)) throw new AgentSignInRequired('请先在本机登录 Codex 后再刷新模型')
    throw error
  })
}

function accountFailure(message: string) {
  return /\b(?:unauthorized|forbidden|unauthenticated|not logged in|sign in|login required|account mismatch|different account|authentication required)\b/i.test(
    message,
  )
}

function requiresLogin(error: unknown) {
  return (
    error instanceof JSONRPCErrorException &&
    (error.code === 401 ||
      error.code === 403 ||
      readRecord(error.data).action === 'relogin' ||
      accountFailure(error.message))
  )
}

// Adapted from Orca 1.4.214 codex-structured-thread-open.ts (MIT, desktop/third-party/orca-LICENSE.txt).
// A refusal must refer to this exact thread. Never unarchive, replace or re-send on the user's behalf.
function resumeFailure(error: unknown, threadId: string, writer: CodexWriter): AgentError {
  if (error instanceof JSONRPCErrorException) {
    const { code, message } = error
    if (code === -32600) {
      if (message.endsWith(`no rollout found for thread id ${threadId}`))
        return new AgentError('找不到原 Codex 会话，请检查原账户和本机历史，或新建会话')
      if (/\bthread\s+(\S+)\s+already has an active writer\b/i.exec(message)?.[1] === threadId) {
        writer.refused('busy')
        return new AgentError('原 Codex 会话正在使用，请在原窗口结束操作后再继续')
      }
      if (/\bthread\s+(\S+)\s+is closing\b/i.exec(message)?.[1] === threadId) {
        writer.refused('closing')
        return new AgentError('原 Codex 会话正在关闭，请稍后再试')
      }
      if (/\b(?:session|thread)\s+(\S+)\s+is archived\b/i.exec(message)?.[1] === threadId)
        return new AgentError('原 Codex 会话已归档，请在 Codex 中取消归档后再继续')
    }
  }
  if (requiresLogin(error)) return new AgentError('Codex 无法访问原会话，请使用原账户重新登录后再继续')
  return new AgentError('无法恢复原 Codex 会话，请核对账户、项目和 CLI 版本。本轮问题未发送')
}

// Adapted from Orca codex-configured-launch-defaults.ts (MIT, desktop/third-party/orca-LICENSE.txt).
// An omitted/null model on thread/resume keeps the previous override. Resolve
// the launch default explicitly when the user switches back to it.
async function turnModel(rpc: JSONRPCClient, turn: AgentTurn) {
  if (turn.task.compact) return
  if (turn.task.modelId !== 'default') return turn.task.modelId
  if (!turn.nativeId || !turn.previousModelId || turn.previousModelId === 'default') return
  try {
    const response = await rpc.timeout(15000).request('config/read', { cwd: turn.root, includeLayers: false })
    const { model } = z.object({ model: z.string().trim().nullish() }).parse(readRecord(response).config)
    if (model) return localTaskSchema.shape.modelId.parse(model)
    let recommended: string | undefined
    const choices = await listCodexModelPages(async (params) => {
      turn.active()
      const page = readRecord(await rpc.timeout(15000).request('model/list', params))
      if (Array.isArray(page.data)) {
        for (const raw of page.data) {
          const item = readRecord(raw)
          if (item.isDefault !== true || item.hidden === true) continue
          const name = localTaskSchema.shape.modelId.parse(item.model ?? item.id)
          ensure(!recommended || recommended === name)
          recommended = name
        }
      }
      return page
    })
    ensure(recommended && choices.some((item) => item.id === recommended))
    return recommended
  } catch {
    turn.signal.throwIfAborted()
    throw new AgentError('无法确认 Codex 本机默认模型，请刷新并明确选择模型。本轮未发送')
  }
}

async function openThread(
  rpc: JSONRPCClient,
  turn: AgentTurn,
  policy: ReturnType<typeof codexPermissions>,
  writer: CodexWriter,
  model?: string,
): Promise<unknown> {
  // Adapted from Orca 1.4.214 bot-tools-codex.ts codexBotToolsThreadConfig
  // (MIT, desktop/third-party/orca-LICENSE.txt). Dotted keys add a thread-only
  // server to the existing config instead of replacing it or touching global files.
  const mcpServers: Record<string, unknown> = {}
  let hasMcp = false
  for (const mcp of [
    turn.browser?.mcp,
    turn.terminalServicesMcp,
    turn.pluginToolsMcp,
    computerUseServer(turn),
  ]) {
    if (!mcp) continue
    hasMcp = true
    const key = `mcp_servers.${mcp.name}`
    mcpServers[`${key}.url`] = mcp.url
    mcpServers[`${key}.http_headers`] = { Authorization: 'Bearer ' + mcp.token }
    mcpServers[`${key}.enabled`] = true
  }
  const excluded = await projectSkillExclusions(turn.root, turn.signal)
  turn.active()
  if (excluded.length > 0) {
    mcpServers['skills.config'] = excluded.map((path) => ({ path, enabled: false }))
  }
  const config = {
    cwd: turn.root,
    ...policy.thread,
    ...(model && { model }),
    ...((hasMcp || excluded.length > 0) && { config: mcpServers }),
  }
  const { nativeId } = turn
  if (nativeId === undefined) {
    return rpc.timeout(30000).request('thread/start', {
      ...config,
      ...((turn.recordImages || turn.command) && { experimentalRawEvents: true }),
    })
  }

  // Keep the original thread. Best already has the visible history.
  ensure(nativeId.trim(), '原 Codex 会话标识无效，请新建会话')
  try {
    return await rpc
      .timeout(30000)
      .request('thread/resume', { ...config, threadId: nativeId, excludeTurns: true })
  } catch (error) {
    turn.signal.throwIfAborted()
    throw resumeFailure(error, nativeId, writer)
  }
}

// Orca 1.4.214 codex-message-compiler.ts (MIT, desktop/third-party/orca-LICENSE.txt).
// Omission inherits the prior turn's tier and effort. Restore the advertised
// default when leaving an explicit level; never guess a level or billable tier.
async function turnControls(rpc: JSONRPCClient, turn: AgentTurn, opened: unknown) {
  const { task } = turn
  const thread = readRecord(opened)
  let model = turn.model
  const actual = readString(thread, 'model')
  // The project can configure a different launch model from the account's
  // recommended one. Confirm the actual choices without overriding the model.
  if (task.modelId === 'default' && actual && actual !== model?.id &&
    (task.effort || task.fast || turn.previousEffort)) {
    const listing = await listCodexModelPages((params) => {
      turn.active()
      return rpc.timeout(15000).request('model/list', params)
    })
    model = listing.find((row) => row.id === actual)
    ensure(model, '当前 Codex 默认模型未提供可验证的选项，请明确选择模型。本轮未发送')
  }
  let effort = task.effort
  if (effort) {
    ensure(
      isCodexEffort(effort) && (model?.efforts ?? ['low', 'medium', 'high']).includes(effort),
      '当前 Codex 模型不支持该思考强度',
    )
  } else if (turn.nativeId && turn.previousEffort && model?.efforts?.length !== 0) {
    effort = model?.defaultEffort
    if (!effort) {
      const reply = await rpc.timeout(15000).request('config/read', { cwd: turn.root, includeLayers: false })
      const configured = readRecord(readRecord(reply).config).model_reasoning_effort
      if (isCodexEffort(configured)) effort = configured
    }
    ensure(
      isCodexEffort(effort) && (!model?.efforts || model.efforts.includes(effort)),
      '无法确认 Codex 默认思考强度，请刷新模型或明确选择档位。本轮未发送',
    )
  }
  let serviceTier: string | undefined
  if (task.fast) {
    ensure(model?.supportsFast && model.fastTier, '当前 Codex 模型不支持 Fast')
    serviceTier = model.fastTier
  } else if (task.fast === false || turn.previousFast || model?.supportsFast ||
    thread.serviceTier === 'fast' || thread.serviceTier === 'priority') {
    serviceTier = 'default'
  }
  return { ...(effort && { effort }), ...(serviceTier && { serviceTier }) }
}

export async function runCodex(program: Program, turn: AgentTurn) {
  const readOnly = turn.task.permission === 'read-only'
  const policy = codexPermissions(turn.task.permission)
  ensure(!turn.task.compact || turn.nativeId, '请先打开已有的 Codex 会话再压缩')
  let finished = false
  let stopImages: (() => void) | undefined
  const deadline = turn.task.compact ? AbortSignal.timeout(120000) : undefined
  const signal = deadline ? AbortSignal.any([turn.signal, deadline]) : turn.signal
  const writer = new CodexWriter(program.env?.CODEX_HOME ?? join(program.env?.HOME ?? homedir(), '.codex'))
  try {
    if (turn.nativeId !== undefined) {
      await writer.reserve(turn.nativeId, signal)
      turn.active()
    }
    return await connect(
      turn.browser?.mcp || turn.terminalServicesMcp || turn.pluginToolsMcp ||
        computerUseServer(turn)
        ? {
            ...program,
            env: {
              ...program.env,
              NO_PROXY: '127.0.0.1,localhost,::1',
              no_proxy: '127.0.0.1,localhost,::1',
            },
          }
        : program,
      turn.root,
      signal,
      async (rpc, handle, write) => {
        const model = await turnModel(rpc, turn)
        turn.active()
        const start = await openThread(rpc, turn, policy, writer, model)
        turn.active()
        const threadId = readCodexThreadId(start)
        ensure(threadId && (!turn.nativeId || threadId === turn.nativeId), 'Codex 会话不可恢复，请新建会话')
        if (turn.nativeId === undefined) writer.bind(threadId)
        policy.verify(start)
        if (model) ensure(readRecord(start).model === model, 'Codex 未确认所选模型，请重新选择。本轮未发送')
        await turn.filesReady
        turn.active()
        turn.bind(threadId)
        const end = Promise.withResolvers<void>()
        let turnId: string | null = null
        const rollout = readString(readRecord(readRecord(start).thread), 'path')
        const images = codexImages(turn, threadId, program.env, rollout)
        stopImages = images.stop
        const collab = codexCollab(turn)
        const events = codexEvents(turn, images, collab)
        const announced = new Map<string, Record<string, unknown>>()
        let compacted = false
        const interrupt = () => {
          if (turnId) rpc.notify('turn/interrupt', { threadId, turnId })
        }
        signal.addEventListener('abort', interrupt, { once: true })
        // A resumed thread can replay older turns before turn/start replies. Only
        // the reply identifies our turn, including for approval and cancellation.
        const early: Frame[] = []
        let buffered = 0
        let bufferedImages = 0
        function dispatch({ method, params, id }: Frame) {
          const current = readCodexThreadId(params) === threadId
          const eventTurn = readCodexTurnId(params)
          if (finished) return
          if (id != null) {
            if (!current || !eventTurn || eventTurn !== turnId || turn.signal.aborted) {
              write({ id, error: { code: -32601, message: 'Unsupported request' } })
              return
            }
            if (method === 'mcpServer/elicitation/request') {
              const meta = readRecord(params._meta)
              const mode = params.mode
              const schema = params.requestedSchema
              const record = readRecord(schema)
              const rawProperties = record.properties
              const properties = readRecord(rawProperties)
              const emptySchema =
                schema == null ||
                (record.type === 'object' &&
                  rawProperties === properties &&
                  Object.keys(properties).length === 0)
              if (
                typeof params.serverName === 'string' &&
                params.serverName.trim().length > 0 &&
                meta.codex_approval_kind === 'mcp_tool_call' &&
                (mode === undefined || mode === null || mode === 'form') &&
                emptySchema &&
                codexPluginToolAllowed(turn, params, meta)
              ) {
                write({ id, result: { action: 'accept', content: null, _meta: null } })
                return
              }
              write({ id, error: { code: -32601, message: 'Unsupported request' } })
              return
            }
            if (!['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) {
              write({ id, error: { code: -32601, message: 'Unsupported request' } })
              return
            }
            const itemId = readString(params, 'itemId')
            const request = itemId && codexApproval(method, params, announced.get(itemId))
            if (readOnly || turn.task.compact || !request) {
              write({ id, result: { decision: 'decline' } })
              return
            }
            void turn
              .approve(request.title, request.detail, request.scope)
              .then((ok) => {
                turn.active()
                if (finished) return
                if (ok) events(method, params)
                write({ id, result: { decision: ok ? 'accept' : 'decline' } })
              })
              .catch(end.reject)
            return
          }
          if (!current && id == null && threadId && turnId && eventTurn && !finished && !turn.signal.aborted) {
            const childId = readCodexThreadId(params)
            if (childId) {
              collab.child(childId, eventTurn, method, params)
              return
            }
          }
          if (!current || !eventTurn || eventTurn !== turnId || turn.signal.aborted) return
          if (method === 'turn/completed') {
            finished = true
            if (readCodexTurnStatus(params) === 'completed') {
              if (turn.task.compact && !compacted)
                end.reject(new AgentError('Codex 未确认压缩完成，请检查会话状态'))
              else end.resolve()
            } else if (turn.nativeId && accountFailure(readCodexTurnErrorMessage(params) ?? ''))
              end.reject(new AgentError('Codex 登录或账户权限已变化，请核对原账户及本轮执行结果'))
            else end.reject(new AgentError('Codex 这一轮未完成，请核对登录、权限和项目状态'))
          } else if (
            !turn.task.compact ||
            method === 'thread/tokenUsage/updated' ||
            compactionEvent(method, params)
          ) {
            // Current Codex can send only the itemId and a reason in the
            // approval callback. Keep the announced operation until it ends.
            const item = readRecord(params.item)
            const key = readString(item, 'id')
            if (key && method === 'item/completed') announced.delete(key)
            if (key && method === 'item/started' && announced.size < 64 &&
              (item.type === 'commandExecution' || item.type === 'fileChange'))
              announced.set(key, { command: item.command, cwd: item.cwd, changes: item.changes })
            if (method === 'item/fileChange/patchUpdated' && typeof params.itemId === 'string' &&
              params.changes && (announced.has(params.itemId) || announced.size < 64))
              announced.set(params.itemId, { changes: params.changes })
            if (compactionEvent(method, params) === 'done') compacted = true
            events(method, params)
          }
        }
        handle((frame) => {
          // Only bounded command inputs and generated images may pass the raw
          // filter. Dispatch still verifies the live thread and turn.
          if (frame.id == null && frame.method.startsWith('rawResponse')) {
            if (frame.method !== 'rawResponseItem/completed' && frame.method !== 'rawResponseItem/started') return
            if (!isGeneratedImageItem(frame.params.item) && !(turn.command &&
              frame.method === 'rawResponseItem/completed' && commandCall(readRecord(frame.params.item)))) return
          }
          if (frame.id == null && readRecord(frame.params.item).type === 'userMessage') return
          // Orca codex-structured-prompt-ownership.ts: thread/compact/start only
          // acknowledges receipt. Observe the distinct turn from the live stream.
          if (
            turn.task.compact &&
            !turnId &&
            frame.id == null &&
            readCodexThreadId(frame.params) === threadId
          ) {
            const kind = compactionEvent(frame.method, frame.params)
            if (frame.method === 'turn/started' || kind) {
              turnId = readCodexTurnId(frame.params)
              if (turnId && frame.method === 'thread/compacted') {
                events(frame.method, frame.params)
                finished = true
                end.resolve()
                return
              }
            }
          }
          if (turnId !== null) return dispatch(frame)
          if (frame.id == null && readCodexThreadId(frame.params) !== threadId) return
          const size = Buffer.byteLength(JSON.stringify(frame))
          if (frame.id == null && isGeneratedImageItem(frame.params.item)) bufferedImages += size
          else buffered += size
          ensure(
            early.length < 512 && buffered <= 4 * 1024 * 1024 && bufferedImages <= 16 * 1024 * 1024,
            'Codex 启动时返回了过多事件',
          )
          early.push(frame)
        })
        try {
          if (turn.task.compact) {
            await Promise.all([rpc.timeout(30000).request('thread/compact/start', { threadId }), end.promise])
            return
          }
          const controls = await turnControls(rpc, turn, start)
          turn.active()
          // Thread instructions can retain the initial rules after resume.
          // Codex deduplicates unchanged context by source, so use a fresh
          // source for each turn, even when consecutive rules are identical.
          const additionalContext = turn.instructions
            ? {
                [randomUUID()]: {
                  kind: 'application',
                  value: '以下应用规则仅限当前一轮，后续轮次不继承。\n' + turn.instructions,
                },
              }
            : {}
          const send = Promise.resolve(
            rpc.timeout(30000).request('turn/start', {
              threadId,
              input: codexInput(turn),
              ...((turn.instructions || turn.nativeId) && { additionalContext }),
              ...(model && { model }),
              ...controls,
              summary: 'auto',
              ...policy.turn,
            }),
          ).then((reply) => {
            const expectedTurnId = readCodexTurnId(reply)
            ensure(expectedTurnId && expectedTurnId.trim() && expectedTurnId.length <= 512, 'Codex 未返回本轮标识')
            const owner = readCodexThreadId(reply)
            ensure(!owner || owner === threadId, 'Codex 返回了不同的会话，已停止')
            turn.active()
            turnId = expectedTurnId
            turn.bindCodexTurn?.(turnId, images.rolloutPath)
            images.begin(turnId)
            for (const frame of early) dispatch(frame)
            early.length = 0
            if (finished || turn.signal.aborted) return
            // Adapted from Orca codex-structured-turn-steer.ts. A supplement must
            // target exactly the active turn; never fall back to a new request.
            turn.onSteer?.(async (text) => {
              turn.active()
              ensure(!finished, '本轮已经结束')
              const response = await Promise.resolve(
                rpc.timeout(15000).request('turn/steer', {
                  threadId,
                  expectedTurnId,
                  clientUserMessageId: randomUUID(),
                  input: [{ type: 'text', text }],
                }),
              ).catch(() => {
                throw new AgentError('未能确认补充指令结果，请核对当前对话后再操作')
              })
              turn.active()
              ensure(
                readCodexTurnId(response) === expectedTurnId,
                'Codex 补充指令未绑定至当前轮次，请检查会话',
              )
            })
          })
          await Promise.all([send, end.promise])
          const expectedTurnId = turnId
          if (expectedTurnId) await images.finish(rpc, expectedTurnId)
          if (expectedTurnId && turn.prediction && !signal.aborted) {
            writer.retain(
              turn.prediction.offer((sampleSignal) =>
                sampleCodexPrompt(rpc, threadId, expectedTurnId, AbortSignal.any([sampleSignal, writer.predictionSignal])),
              ),
            )
          }
        } catch (error) {
          if (turn.nativeId && requiresLogin(error))
            throw new AgentError('Codex 登录或账户权限已变化，请核对原账户及本轮执行结果')
          throw error
        } finally {
          signal.removeEventListener('abort', interrupt)
        }
      },
      policy.args,
      !!turn.prediction || !!turn.recordImages || !!turn.instructions || !!turn.nativeId,
      writer,
    )
  } catch (error) {
    if (deadline?.aborted && !turn.signal.aborted)
      throw new AgentError('Codex 压缩未在限定时间内完成，请检查会话状态')
    throw error
  } finally {
    try {
      await writer.finish()
    } finally {
      finished = true
      stopImages?.()
      turn.onSteer?.(undefined)
    }
  }
}
