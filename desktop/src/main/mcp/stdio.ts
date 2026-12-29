import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { McpClientError, type StdioTransport } from '@best/mcp-client'
import { fail } from './policy'

// No launch or process selection capability. Only the private Main launcher
// creates this adapter for the exact previously approved child.
export function createStdioTransport(
  child: ChildProcessWithoutNullStreams, cleanup: () => Promise<void>, disconnected: () => void,
): StdioTransport {
  let closing: Promise<void> | undefined
  let writing = false
  const exited = new Promise<void>(resolve => child.once('close', () => resolve()))
  const stopped = new AbortController()
  const lost = () => {
    if (closing) return
    void close().catch(() => {})
    disconnected()
  }

  child.on('error', lost)
  child.once('exit', lost)
  child.stdin.on('error', lost)
  child.stdout.on('error', lost)
  child.stderr.on('error', lost)
  let diagnostics = 0
  child.stderr.on('data', (bytes: Buffer) => {
    diagnostics += bytes.length
    if (diagnostics > 64 * 1024) lost()
  })

  async function* stdout() {
    let received = 0
    try {
      for await (const bytes of child.stdout) {
        received += bytes.length
        if (closing || received > 8 * 1024 * 1024) fail('unavailable')
        yield bytes as Uint8Array
      }
    } catch {
      fail('unavailable')
    } finally {
      lost()
    }
  }

  async function write(bytes: Uint8Array, signal: AbortSignal) {
    if (signal.aborted) fail('cancelled')
    if (closing || writing || bytes.length > 16 * 1024 || !child.stdin.writable) fail('unavailable')
    writing = true
    const interrupted = AbortSignal.any([signal, stopped.signal])
    try {
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: Error | null) => {
          interrupted.removeEventListener('abort', cancel)
          child.stdin.removeListener('drain', drained)
          if (error) reject(new McpClientError(signal.aborted ? 'cancelled' : 'unavailable'))
          else resolve()
        }
        const cancel = () => {
          finish(new Error())
          lost()
        }
        let flushed = false
        let ready = false
        const drained = () => {
          ready = true
          if (flushed) finish()
        }
        interrupted.addEventListener('abort', cancel, { once: true })
        ready = child.stdin.write(bytes, error => {
          flushed = true
          if (error || ready) finish(error)
        })
        if (!ready) child.stdin.once('drain', drained)
        else if (flushed) finish()
      })
    } catch {
      lost()
      fail(signal.aborted ? 'cancelled' : 'unavailable')
    } finally {
      writing = false
    }
  }

  function close() {
    if (!closing) {
      closing = Promise.resolve().then(async () => {
        stopped.abort()
        child.stdin.destroy()
        child.stdout.destroy()
        child.stderr.destroy()
        // The kernel profile forbids descendants, so only our own handle
        // may be signalled. Never issue a kill against a reused numeric PID.
        const alive = () => child.pid && child.exitCode === null && child.signalCode === null
        const force = setTimeout(() => {
          if (alive()) child.kill('SIGKILL')
        }, 200)
        try {
          if (alive()) child.kill('SIGTERM')
          await exited
        } finally {
          clearTimeout(force)
          await cleanup()
        }
      }).catch(() => fail('unavailable'))
    }
    return closing
  }

  return { kind: 'stdio', stdout: stdout(), write, close }
}
