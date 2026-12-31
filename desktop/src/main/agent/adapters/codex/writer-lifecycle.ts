import { resolve } from 'node:path'
import { ensure } from '../../errors'

type Refusal = 'busy' | 'closing'
const writers = new Map<string, CodexWriter>()
const refusals = new Map<string, { state: Refusal; expiresAt: number }>()
const refusalLifetime = 3_000

function key(home: string, threadId: string) {
  return JSON.stringify([resolve(home), threadId])
}

export function isCodexWriterOwned(home: string, threadId: string): boolean {
  return writers.has(key(home, threadId))
}

// Only Codex can report an external writer. The hint is short-lived and
// never prevents a later explicit resume from checking with Codex again.
export function codexWriterState(home: string, threadId: string): 'owned' | 'closing' | 'busy' | undefined {
  const id = key(home, threadId)
  const denial = refusals.get(id)
  if (denial && denial.expiresAt > Date.now()) return denial.state
  return writers.get(id)?.state
}

async function waitForExit(closed: Promise<void>, signal: AbortSignal) {
  signal.throwIfAborted()
  const cancelled = Promise.withResolvers<never>()
  const abort = () => cancelled.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    await Promise.race([closed, cancelled.promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

// One app-server per turn. Finishing a prediction and releasing the native
// thread writer are separate events: ownership ends only after process exit.
export class CodexWriter {
  private id?: string
  private closing?: Promise<void>
  private retained = false
  private closeProcess?: () => Promise<void>
  private exited?: Promise<void>
  private lifetime?: Promise<void>
  private readonly prediction = new AbortController()

  constructor(private readonly home: string) {}

  get state(): 'owned' | 'closing' {
    return this.closing ? 'closing' : 'owned'
  }

  get predictionSignal() {
    return this.prediction.signal
  }

  private releaseIfIdle() {
    // Never interrupt or enqueue a second prompt behind an active turn.
    const closed = this.closing ?? (this.retained ? this.close() : undefined)
    ensure(closed, '原 Codex 会话正在执行任务，请等待本轮结束')
    return closed
  }

  async reserve(threadId: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const previous = writers.get(key(this.home, threadId))
    if (previous) {
      await waitForExit(previous.releaseIfIdle(), signal)
      signal.throwIfAborted()
    }
    this.bind(threadId)
  }

  bind(threadId: string) {
    const id = key(this.home, threadId)
    // Recheck after awaiting close. Only one concurrent waiter may proceed.
    ensure(!this.closing && !this.id && !writers.has(id), '原 Codex 会话正在执行任务，请等待本轮结束')
    this.id = id
    refusals.delete(id)
    writers.set(id, this)
  }

  refused(state: Refusal) {
    const id = this.id
    if (!id || writers.get(id) !== this) return
    const hint = { state, expiresAt: Date.now() + refusalLifetime }
    refusals.set(id, hint)
    setTimeout(() => {
      if (refusals.get(id) === hint) refusals.delete(id)
    }, refusalLifetime).unref()
  }

  attach(exited: Promise<void>, close: () => Promise<void>) {
    this.exited = exited
    this.closeProcess = close
  }

  retain(lifetime: Promise<void>) {
    this.lifetime = lifetime
  }

  finish() {
    if (!this.lifetime || !this.exited) return this.close()
    this.retained = true
    const release = () => this.releaseIfIdle()
    void Promise.race([this.lifetime, this.exited]).then(release, release).catch(() => {})
  }

  private close() {
    return this.closing ??= Promise.resolve().then(async () => {
      this.prediction.abort()
      await this.closeProcess?.()
    }).finally(() => {
      if (this.id && writers.get(this.id) === this) writers.delete(this.id)
    })
  }
}
