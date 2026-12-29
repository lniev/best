import { randomUUID } from 'node:crypto'
import type { IPty } from 'node-pty'
import {
  terminalCommandSchema,
  type TerminalCommand,
  type TerminalEvent,
  type TerminalResult,
} from '@best/contracts'
import { AgentError, ensure } from '../../agent/errors'
import type { Project } from '../../projects/access'
import { terminate } from './retire'
import { launch } from './shell'

type Host = {
  project(projectId: string): Project
  emit(event: TerminalEvent): void
}
type Session = {
  projectId: string
  sessionId?: string
  terminalId: string
  controller: AbortController
  check(): void
  process?: IPty
  closed: Promise<void>
}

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
  let stopped = false

  function forProject(projectId: string) {
    return [...sessions.values()].filter((session) => session.projectId === projectId)
  }

  async function start({ projectId, sessionId, cols, rows }: Extract<TerminalCommand, { op: 'start' }>) {
    ensure(process.platform === 'darwin', '交互终端仅支持 macOS')
    const project = host.project(projectId)
    const existing = forProject(projectId).find((session) => session.sessionId === sessionId)
    if (existing) {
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
      sessionId,
      terminalId,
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
        const finished = observe(pty, session, (data) =>
          host.emit({ kind: 'data', projectId, terminalId, data }),
        )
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
        ensure(session.process)
        if (command.op === 'resize') session.process.resize(command.cols, command.rows)
        else session.process.write(command.data)
      } catch {
        session.controller.abort()
        throw new AgentError('终端不可用或项目授权已失效')
      }
    }
    return { terminalId }
  }

  async function stop() {
    stopped = true
    await Promise.all([...sessions.values()].map(close))
  }
  return { request, revoke, stop, has: (projectId: string) => forProject(projectId).length > 0 }
}
