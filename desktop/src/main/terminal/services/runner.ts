import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:os'
import { basename } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { AgentError, ensure } from '../../agent/errors'
import { loginShell } from '../login-shell'
import { currentListener, originalAlive, sameListener } from './discovery'
import type { Listener } from './discovery'

export type Running = {
  group: number
  ended: Promise<void>
  alive(): boolean
  output(): string
  stop(immediate?: boolean): Promise<void>
  exitCode(): number | undefined
}

const KEEP = 32 * 1024
const DEADLINE = 12_000
const STOP_WAIT = 5_000

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const errno = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}
const cancel = (signal: AbortSignal) => ensure(!signal.aborted, '操作已取消')
const pause = async (attempt: number, limit: number, signal: AbortSignal) => {
  cancel(signal)
  await sleep(Math.min(attempt * 25, limit))
  cancel(signal)
}

// 已登记命令作为 shell 源，工作目录走独立参数，命令前写入随机标记并合并 stdout/stderr；
// 读取时丢弃标记之前的登录启动输出。
// 参考 Orca src/main/pty/shell-startup/posix-shell-startup-command.ts、
// src/main/providers/local-pty/local-pty-launch-plan.ts 与
// src/main/startup/shell-environment/login-shell-environment.ts
// (MIT, desktop/third-party/orca-LICENSE.txt)。
function shellInvocation(shell: string, cwd: string, command: string, marker: string): string[] {
  const name = basename(shell).toLowerCase()
  if (name === 'fish') {
    return [
      '-ilc',
      `builtin cd -- "$argv[1]"; or exit 125\nset -e argv[1]\nbegin\nbuiltin printf '%s' '${marker}'\n${command}\nend 2>&1`,
      cwd,
    ]
  }
  const isBashOrZsh = name === 'bash' || name === 'zsh'
  const cd = isBashOrZsh
    ? 'set +m\nbuiltin cd -- "$1" || exit 125\nshift'
    : 'cd -- "$1" || exit 125\nshift'
  const printf = isBashOrZsh ? 'builtin printf' : 'printf'
  return [
    '-ilc',
    `${cd}\nexec 2>&1\n${printf} '%s' '${marker}'\n${command}`,
    shell,
    cwd,
  ]
}

const keep = (buffer: Buffer): Buffer => (buffer.length > KEEP ? buffer.subarray(buffer.length - KEEP) : buffer)
const clip = (text: string): string => {
  let bytes = 0
  let index = text.length
  for (let i = 0; i < text.length; ) {
    const code = text.codePointAt(i)!
    const size = code > 0xffff ? 4 : code > 0x7ff ? 3 : code > 0x7f ? 2 : 1
    if (bytes + size > KEEP) { index = i; break }
    bytes += size
    i += code > 0xffff ? 2 : 1
  }
  return text.slice(0, index)
}
const clean = (text: string): string =>
  stripVTControlCharacters(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[\p{Cc}\p{Cf}]/gu, (ch) => (ch === '\n' || ch === '\t' ? ch : ''))
export const redactServiceText = (text: string): string =>
  text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED]')
    .replace(/\b(?:Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(
      /\b(?:authorization|cookie|set-cookie|x-api-key|api[-_]?key|secret|token)\b\s*[:=]\s*(?:bearer\s+)?[^\s,;]+/gi,
      '[REDACTED]',
    )
    .replace(/(?:^|[\s"'])([-\w]*(?:pass(?:word)?|secret|token|api[-_]?key|credential)[-\w]*)\s*[:=]\s*("[^"]*"|'[^']*'|\S+)/gim, '$1: [REDACTED]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED]')
    .replace(/(\w+:)?\/\/[^\s/:@]+:[^\s/@]+@/g, '$1//[REDACTED]@')

export function launch(cwd: string, command: string, onExit: (run: Running) => void): Running {
  ensure(typeof cwd === 'string' && cwd.length > 0, '项目目录无效')
  ensure(typeof command === 'string' && command.trim().length > 0, '服务命令无效')
  const { shell, env } = loginShell()
  const outputMarker = randomUUID()
  const child = spawn(shell, shellInvocation(shell, cwd, command, outputMarker), {
    cwd,
    detached: true,
    shell: false,
    stdio: ['ignore', 'pipe', 'ignore'],
    env,
  })
  let exited = false
  let code: number | undefined
  let logs: Buffer = Buffer.alloc(0)
  let stopping: Promise<void> | undefined
  const { promise: ended, resolve: finish } = Promise.withResolvers<void>()
  const group = child.pid
  if (group === undefined) {
    child.once('error', () => {})
    child.once('exit', () => {})
    child.once('close', () => {})
    child.stdout.once('error', () => {})
    throw new AgentError('服务启动失败，未取得进程号')
  }
  const pidAlive = () => {
    try { process.kill(-group, 0); return true } catch (error) {
      const code = errno(error)
      if (code === 'ESRCH') return false
      if (code === 'EPERM') return true
      throw new AgentError('无法检查服务进程状态，请手动停止后重试')
    }
  }
  const marker = Buffer.from(outputMarker)
  let pendingPrefix: Buffer | null = Buffer.alloc(0)
  const append = (chunk: Buffer) => {
    if (!Buffer.isBuffer(chunk)) return
    if (!pendingPrefix) {
      logs = keep(Buffer.concat([logs, chunk]))
      return
    }
    const buffer = Buffer.concat([pendingPrefix, chunk])
    const index = buffer.indexOf(marker)
    if (index < 0) {
      pendingPrefix = buffer.subarray(Math.max(0, buffer.length - (marker.length - 1)))
      return
    }
    pendingPrefix = null
    logs = keep(Buffer.concat([logs, buffer.subarray(index + marker.length)]))
  }
  child.stdout.on('data', append)
  child.stdout.on('error', () => {})
  const killGroup = (signal: 'SIGTERM' | 'SIGKILL'): void => {
    try { process.kill(-group, signal) } catch (error) {
      if (errno(error) === 'ESRCH') return
      throw new AgentError('无法结束服务进程，请手动停止后重试')
    }
  }
  const waitGroupGone = async (wait: number): Promise<void> => {
    const until = Date.now() + wait
    while (pidAlive() && Date.now() < until) await sleep(25)
    ensure(!pidAlive(), '无法结束服务进程，请手动停止后重试')
  }
  const killGroupNow = async (): Promise<void> => {
    if (!pidAlive()) return
    killGroup('SIGKILL')
    return waitGroupGone(2_000)
  }
  const stopGroup = async (): Promise<void> => {
    if (!pidAlive()) return
    killGroup('SIGTERM')
    const until = Date.now() + 3_000
    while (pidAlive() && Date.now() < until) await sleep(25)
    if (pidAlive()) {
      killGroup('SIGKILL')
    }
    await waitGroupGone(2_000)
  }
  let terminating: Promise<void> | undefined
  const run: Running = {
    group,
    ended,
    alive: () => !exited,
    output: () => clip(redactServiceText(clean(logs.toString('utf8')))),
    stop: (immediate = false) => {
      if (immediate) return terminating ??= killGroupNow()
      return stopping ??= stopGroup()
    },
    exitCode: () => code,
  }
  child.once('error', () => {
    exited = true
    void run.stop().catch(() => {})
  })
  child.once('exit', (status, signal) => {
    exited = true
    code = status ?? (signal ? 128 + constants.signals[signal] : undefined)
    void run.stop().catch(() => {})
  })
  child.once('close', () => {
    exited = true
    finish()
    onExit(run)
  })
  return run
}

export async function retireExternal(identity: Listener, signal: AbortSignal, check: () => void): Promise<void> {
  check()
  cancel(signal)
  ensure(identity.pid !== process.pid, '拒绝停止本进程')
  ensure(Number.isInteger(identity.pid) && identity.pid > 0, '进程号无效')
  ensure(Number.isInteger(identity.port) && identity.port > 0 && identity.port <= 65535, '端口号无效')
  const before = await currentListener(identity.port, signal)
  if (!before) {
    ensure(!(await originalAlive(identity, signal)), '原服务已释放端口但进程仍在运行，请等待退出后重试')
    return
  }
  ensure(sameListener(before, identity), '端口已被其它服务占用，已取消操作')
  cancel(signal)
  check()
  if (!(await originalAlive(identity, signal))) return
  cancel(signal)
  check()
  try { process.kill(identity.pid, 'SIGTERM') } catch (error) {
    if (errno(error) !== 'ESRCH') throw new AgentError('无法停止外部服务，请手动停止后重试')
  }
  const deadline = Date.now() + STOP_WAIT
  while (Date.now() < deadline) {
    cancel(signal)
    check()
    const now = await currentListener(identity.port, signal)
    if (now === undefined) {
      if (!(await originalAlive(identity, signal))) return
      await pause(2, 100, signal)
      continue
    }
    ensure(sameListener(now, identity), '端口已被其它服务占用，已取消操作')
    await pause(2, 100, signal)
  }
  throw new AgentError('原服务进程未退出或端口未释放，请手动停止后重试')
}

export async function waitForReady(run: Running, port: number, signal: AbortSignal, check: () => void): Promise<Listener> {
  ensure(Number.isInteger(port) && port > 0 && port <= 65535, '端口号无效')
  const uid = process.getuid?.()
  ensure(uid !== undefined, '当前系统不支持进程发现')
  const started = Date.now()
  let attempts = 0
  while (Date.now() - started < DEADLINE) {
    check()
    cancel(signal)
    ensure(run.alive(), '服务已退出，无法启动')
    attempts += 1
    await Promise.race([run.ended, sleep(Math.min(attempts * 100, 300))])
    cancel(signal)
    check()
    ensure(run.alive(), '服务已退出，无法启动')
    const listener = await currentListener(port, signal)
    if (listener === undefined) {
      await pause(attempts, 200, signal)
      continue
    }
    ensure(listener.uid === uid, '端口被其它用户的服务占用，已取消操作')
    ensure(listener.pgid === run.group, '端口被其它服务占用，已取消操作')
    return listener
  }
  throw new AgentError(run.alive() ? '服务在预期时间内未监听端口' : '服务已退出，无法启动')
}
