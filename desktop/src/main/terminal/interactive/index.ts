import { randomUUID } from 'node:crypto'
import type { IPty } from 'node-pty'
import {
  terminalCommandSchema,
  threadTerminalInputSchema,
  type TerminalCommand,
  type TerminalEvent,
  type TerminalOwner,
  type TerminalResult,
  type ThreadTerminalInfo,
  type ThreadTerminalInput,
  type ThreadTerminalResult,
} from '@best/contracts'
import { AgentError, ensure } from '../../agent/errors'
import type { Project } from '../../projects/access'
import type { Listener } from '../services/discovery'
import { inspectTerminals } from './inspect'
import { TerminalOutput } from './output'
import { terminate } from './retire'
import { launch } from './shell'

type Host = {
  project(projectId: string): Project
  emit(event: TerminalEvent): void
}
type QueryScope = {
  projectId: string
  conversationId: string
  signal: AbortSignal
  check(): void
  matchListener?: (listener: Listener) => string | undefined
}
type Session = {
  projectId: string
  root: string
  sessionId?: string
  terminalId: string
  title: string
  owner?: TerminalOwner
  activeAt: number
  output: TerminalOutput
  controller: AbortController
  check(): void
  process?: IPty
  closed: Promise<void>
}
type Inspection = Awaited<ReturnType<typeof inspectTerminals>> extends Map<number, infer Value>
  ? Value
  : never
type LiveSession = { session: Session; process: IPty }

// Buffer short bursts and pause the native stream before a fast producer can
// build an unbounded IPC queue. Keep parsing output while a project is hidden.
function observe(pty: IPty, session: Session, send: (text: string) => void) {
  const { controller } = session
  const { signal } = controller
  const exit = Promise.withResolvers<number>()
  let exited = false
  let queue = ''
  let paused = false
  let timer: NodeJS.Timeout | undefined
  let closing: Promise<void> | undefined
  const drain = () => {
    if (!queue || signal.aborted) return
    try {
      session.check()
      let end = Math.min(queue.length, 16384)
      if (end < queue.length && /[\uD800-\uDBFF]/.test(queue[end - 1])) end--
      const data = queue.slice(0, end)
      queue = queue.slice(end)
      send(data)
      if (paused && !exited && queue.length < 65536) {
        paused = false
        pty.resume()
      }
      timer = queue && !exited ? setTimeout(drain, 12) : undefined
    } catch {
      controller.abort()
    }
  }
  const cancel = () => {
    queue = ''
    clearTimeout(timer)
    if (!exited) closing = terminate(pty, () => !exited && session.process === pty)
  }
  signal.addEventListener('abort', cancel, { once: true })
  const data = pty.onData((text) => {
    if (signal.aborted || exited) return
    queue += text
    if (!paused && queue.length >= 192 * 1024) {
      pty.pause()
      paused = true
    }
    timer ??= setTimeout(drain, 8)
  })
  const ended = pty.onExit((event) => {
    exited = true
    clearTimeout(timer)
    while (queue && !signal.aborted) drain()
    exit.resolve(event.signal ? 128 + event.signal : event.exitCode)
  })
  const monitor = setInterval(() => {
    try {
      session.check()
    } catch {
      controller.abort()
    }
  }, 500)
  return exit.promise.finally(async () => {
    clearTimeout(timer)
    clearInterval(monitor)
    signal.removeEventListener('abort', cancel)
    data.dispose()
    ended.dispose()
    await closing
  })
}

// One host per authenticated main window. This channel is independent of
// Agent tools; the caller validates the sender and the user gesture for input.
export function createTerminalHost(host: Host) {
  // Only the main-issued terminalId can address a process. The optional tab
  // identifier deduplicates starts within a project, including the bottom slot.
  const sessions = new Map<string, Session>()
  const lifetime = new AbortController()
  let activity = 0
  let terminalNumber = 0
  let stopped = false

  function forProject(projectId: string) {
    return [...sessions.values()].filter((session) => session.projectId === projectId)
  }

  function touch(session: Session) {
    session.activeAt = ++activity
  }

  function live(
    session: Session,
    scope: Pick<QueryScope, 'projectId' | 'conversationId'>,
  ): LiveSession | undefined {
    if (
      session.projectId !== scope.projectId ||
      session.owner?.kind !== 'conversation' ||
      session.owner.id !== scope.conversationId ||
      session.controller.signal.aborted ||
      sessions.get(session.terminalId) !== session
    )
      return
    const process = session.process
    if (!process) return
    return { session, process }
  }

  function matching(scope: Pick<QueryScope, 'projectId' | 'conversationId'>) {
    const entries: LiveSession[] = []
    for (const session of sessions.values()) {
      const entry = live(session, scope)
      if (entry) entries.push(entry)
    }
    return entries.sort((left, right) => right.session.activeAt - left.session.activeAt)
  }

  function guardScope(scope: QueryScope) {
    ensure(!stopped && !lifetime.signal.aborted && !scope.signal.aborted, '终端查询已失效')
    scope.check()
    try {
      host.project(scope.projectId)
    } catch (error) {
      throw error instanceof AgentError ? error : new AgentError('终端授权已失效，请重新打开')
    }
  }

  function checkSession(session: Session) {
    try {
      session.check()
    } catch (error) {
      throw error instanceof AgentError ? error : new AgentError('终端已关闭或无权访问')
    }
  }

  function describe(session: Session, active: boolean, detail?: Inspection): ThreadTerminalInfo {
    return {
      terminalId: session.terminalId,
      title: session.title,
      active,
      ...(detail?.cwd ? { cwd: detail.cwd } : {}),
      ...(detail?.command ? { command: detail.command } : {}),
      state: detail?.state ?? 'unknown',
      ports: detail?.ports.slice(0, 64) ?? [],
      ...(detail?.serviceIds?.length ? { serviceIds: detail.serviceIds.slice(0, 100) } : {}),
    }
  }

  async function inspectScope(scope: QueryScope, entries: LiveSession[]) {
    if (entries.length === 0) return []
    for (const { session } of entries) checkSession(session)
    let details: Awaited<ReturnType<typeof inspectTerminals>>
    try {
      details = await inspectTerminals(
        entries[0].session.root,
        entries.map(({ process }) => process.pid),
        AbortSignal.any([scope.signal, lifetime.signal]),
        scope.matchListener,
      )
    } catch (error) {
      guardScope(scope)
      throw error instanceof AgentError ? error : new AgentError('终端状态检查失败')
    }
    guardScope(scope)
    const checked: { session: Session; process: IPty; detail?: Inspection }[] = []
    for (const entry of entries) {
      const current = live(entry.session, scope)
      if (!current || current.process !== entry.process) continue
      checkSession(current.session)
      checked.push({ ...current, detail: details.get(current.process.pid) })
    }
    return checked
  }

  async function start({
    projectId,
    sessionId,
    owner,
    title,
    cols,
    rows,
  }: Extract<TerminalCommand, { op: 'start' }>) {
    ensure(process.platform === 'darwin', '交互终端仅支持 macOS')
    const project = host.project(projectId)
    const existing = forProject(projectId).find((session) => session.sessionId === sessionId)
    if (existing) {
      ensure(
        existing.owner?.kind === owner?.kind && existing.owner?.id === owner?.id,
        '终端会话已被其他会话占用',
      )
      existing.check()
      ensure(existing.process, '终端正在启动，请稍候')
      existing.process.resize(cols, rows)
      return { terminalId: existing.terminalId }
    }
    ensure(sessions.size < 8, '最多运行 8 个项目终端，请先终止闲置终端')
    const controller = new AbortController()
    const terminalId = randomUUID()
    const started = Promise.withResolvers<TerminalResult>()
    const session: Session = {
      projectId,
      root: project.root,
      sessionId,
      terminalId,
      title: title ?? `终端${++terminalNumber}`,
      owner: owner ? { kind: owner.kind, id: owner.id } : undefined,
      activeAt: ++activity,
      output: new TerminalOutput(),
      controller,
      closed: Promise.resolve(),
      check() {
        ensure(
          !stopped &&
            !controller.signal.aborted &&
            sessions.get(terminalId) === session &&
            host.project(projectId) === project,
          '终端授权已失效，请重新打开',
        )
      },
    }
    // Reserve before the native launch so revocation can cancel a pending launch.
    sessions.set(terminalId, session)
    session.closed = run()
    return started.promise

    async function run() {
      let exitCode: number | undefined
      try {
        session.check()
        const native = await import('node-pty')
        session.check()
        const pty = launch(native, project.root, cols, rows)
        session.process = pty
        const finished = observe(pty, session, (data) => {
          if (session.owner) session.output.append(data)
          host.emit({ kind: 'data', projectId, terminalId, data })
        })
        started.resolve({ terminalId })
        exitCode = await finished
      } catch (error) {
        if (session.process) {
          session.process.kill('SIGKILL')
          exitCode = 1
        }
        started.reject(
          error instanceof AgentError ? error : new AgentError('终端启动失败，请检查本机运行环境'),
        )
      } finally {
        session.process = undefined
        session.output.clear()
        sessions.delete(terminalId)
        if (!stopped && exitCode !== undefined) {
          try {
            host.emit({ kind: 'exit', projectId, terminalId, exitCode })
          } catch {
            /* window already closed */
          }
        }
      }
    }
  }

  function close(session: Session) {
    session.output.clear()
    session.controller.abort()
    return session.closed
  }

  async function revoke(projectId: string) {
    await Promise.all(forProject(projectId).map(close))
  }

  async function request(input: TerminalCommand): Promise<TerminalResult> {
    const command = terminalCommandSchema.safeParse(input).data
    ensure(command && !stopped, '终端请求无效或已过期')
    if (command.op === 'input') ensure(Buffer.byteLength(command.data) <= 16384, '单次输入不能超过 16 KiB')
    if (command.op === 'start') return start(command)
    const { projectId, terminalId } = command
    const session = sessions.get(terminalId)
    ensure(session && session.projectId === projectId, '终端已关闭')
    if (command.op === 'stop') await close(session)
    else {
      try {
        session.check()
        if (command.op === 'activate') touch(session)
        else {
          ensure(session.process)
          if (command.op === 'resize') session.process.resize(command.cols, command.rows)
          else {
            session.process.write(command.data)
            touch(session)
          }
        }
      } catch {
        session.controller.abort()
        throw new AgentError('终端不可用或项目授权已失效')
      }
    }
    return { terminalId }
  }

  // Main-only transition: a draft terminal becomes owned by the conversation
  // created on its first send. Existing owners are never overwritten.
  function bindDraft(projectId: string, draftId: string, conversationId: string) {
    if (stopped) return
    for (const session of sessions.values()) {
      if (
        session.projectId === projectId &&
        session.owner?.kind === 'draft' &&
        session.owner.id === draftId
      ) {
        session.owner = { kind: 'conversation', id: conversationId }
      }
    }
  }

  // Closed or archived conversations stop being addressable immediately. Their
  // live terminals remain independent project terminals with no cached output.
  function detachConversations(ids: ReadonlySet<string>) {
    if (stopped) return
    for (const session of sessions.values()) {
      if (session.owner?.kind === 'conversation' && ids.has(session.owner.id)) {
        session.owner = undefined
        session.output.clear()
      }
    }
  }

  async function query(scope: QueryScope, input: ThreadTerminalInput): Promise<ThreadTerminalResult> {
    const command = threadTerminalInputSchema.safeParse(input).data
    ensure(command, '终端查询无效或已过期')
    guardScope(scope)
    if (command.op === 'list') {
      const checked = await inspectScope(scope, matching(scope))
      const activeId = checked[0]?.session.terminalId
      return {
        terminals: checked.map(({ session, detail }) =>
          describe(session, session.terminalId === activeId, detail),
        ),
      }
    }
    let target: LiveSession | undefined
    if (command.terminalId) {
      const session = sessions.get(command.terminalId)
      target = session && live(session, scope)
    } else {
      target = matching(scope)[0]
    }
    ensure(target, command.terminalId ? '终端已关闭或无权访问' : '当前会话没有可用终端')
    const checked = await inspectScope(scope, [target])
    const current = checked[0]
    ensure(current, '终端已关闭或无权访问')
    ensure(
      current.session === target.session && current.process === target.process,
      '终端已关闭或无权访问',
    )
    const activeId = matching(scope)[0]?.session.terminalId
    const snapshot = current.session.output.read(command.lines)
    return {
      terminal: describe(current.session, current.session.terminalId === activeId, current.detail),
      output: snapshot.output,
      truncated: snapshot.truncated,
    }
  }

  async function stop() {
    stopped = true
    lifetime.abort()
    await Promise.all([...sessions.values()].map(close))
  }
  return {
    request,
    revoke,
    stop,
    has: (projectId: string) => forProject(projectId).length > 0,
    bindDraft,
    detachConversations,
    query,
  }
}
