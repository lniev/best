import { launch } from './services/runner'
import { AgentError } from '../agent/errors'

const TIMEOUT_MS = 30000
const CHECK_INTERVAL_MS = 250
const MAX_OUTPUT = 18000

export async function runPluginCommand(
  root: string,
  command: string,
  signal: AbortSignal,
  check: () => void,
): Promise<string> {
  signal.throwIfAborted()
  check()
  const run = launch(root, command, () => {})
  const combined = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
  const interrupted = Promise.withResolvers<never>()
  const onAbort = (): void => interrupted.reject(new AgentError('命令执行已取消或超时'))
  combined.addEventListener('abort', onAbort, { once: true })
  if (combined.aborted) onAbort()
  const timer = setInterval(() => {
    try {
      check()
    } catch {
      interrupted.reject(new AgentError('命令执行凭证已过期'))
    }
  }, CHECK_INTERVAL_MS)
  try {
    await Promise.race([run.ended, interrupted.promise])
    combined.throwIfAborted()
    check()
    const code = run.exitCode()
    const output = run.output()
    const tail = output.slice(-MAX_OUTPUT)
    return '退出码 ' + (code === undefined ? '未知' : String(code)) + '\n' + tail
  } finally {
    clearInterval(timer)
    combined.removeEventListener('abort', onAbort)
    // An interactive login shell can ignore SIGTERM and run the next command.
    // Only stop the isolated group created for this invocation.
    await run.stop(true)
  }
}
