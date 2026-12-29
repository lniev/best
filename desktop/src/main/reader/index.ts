import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import type { Execution } from '@best/workspace/plugin-tasks'
import { Lines, Transcript, type Boundary, type Reply } from './protocol'
import { deferred, write } from './transport'

export type { Evidence, Span } from './protocol'
export type Reason = 'cancel' | 'revoke' | 'disable' | 'uninstall' | 'logout' | 'quit' | 'idle' | 'timeout' | 'fault'
export type Stop = { state: 'closed' } | { state: 'blocked' }
export type ReaderFinish = Reply | { state: 'interrupted'; cleanup: Stop }
export type ReaderLimits = Readonly<{
  readyMs: number
  idleMs: number
  runMs: number
  stopMs: number
  inputBytes: number
  outputBytes: number
  diagnosticBytes: number
  spans: number
}>
export type ReaderInstance = Readonly<{
  child: ChildProcessWithoutNullStreams
  version: string
  limits: ReaderLimits
  signal: AbortSignal
  current(): boolean
  cleanup(): Promise<Stop>
}>
export type ReaderRun = Pick<Execution, 'signal' | 'checkpoint'> & {
  pair: readonly [Uint8Array, Uint8Array]
  isBoundary: Boundary
}
export type ReaderSession = {
  ready: Promise<boolean>
  run(input: ReaderRun): Promise<ReaderFinish>
  stop(reason: Reason): Promise<Stop>
  closed: Promise<Stop>
}
export type ReaderSlot = {
  available(): boolean
  adopt(instance: ReaderInstance): ReaderSession | undefined
}

const taken = new WeakSet<ChildProcessWithoutNullStreams>()
const closed: Stop = Object.freeze({ state: 'closed' })
const blocked: Stop = Object.freeze({ state: 'blocked' })
const token = () => randomBytes(16).toString('hex')

function positive(n: number) {
  return Number.isSafeInteger(n) && n > 0
}

// One long-lived slot per execution fence. Only a verified launcher may
// transfer a fresh child. A refused transfer leaves ownership with the caller.
export function createReaderSlot(): ReaderSlot {
  let free = true
  return {
    available: () => free,
    adopt(instance) {
      const { child } = instance
      if (!free || taken.has(child) || !child.pid || child.exitCode !== null || child.signalCode !== null) return
      free = false
      taken.add(child)
      return supervise(instance, () => {
        free = true
      })
    },
  }
}

function supervise(instance: ReaderInstance, release: () => void): ReaderSession {
  const { child, signal, version } = instance
  const limits = { ...instance.limits }
  const { stdin, stdout, stderr } = child
  const id = token()
  const task = token()
  let hello: Promise<void>
  const ready = deferred<boolean>()
  const done = deferred<Stop>()
  const result = deferred<ReaderFinish>()
  const writes = new AbortController()
  const stopped = new AbortController()
  const stopMs = positive(limits.stopMs) && limits.stopMs <= 2147483647 ? limits.stopMs : 1
  let deadline = 0
  let timer: NodeJS.Timeout
  let phase: 'hello' | 'idle' | 'sending' | 'running' | 'terminal' = 'hello'
  let run: ReaderRun | undefined
  let pair: [Buffer, Buffer] | undefined
  let transcript: Transcript | undefined
  let reply: Reply | undefined
  let reason: Reason | undefined
  let invalid = false
  let retired = false
  let settled = false
  let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined
  const sent = new Set<NodeJS.Signals>()

  function authorized() {
    try {
      return instance.current() === true && !signal.aborted
    } catch {
      return false
    }
  }

  function live() {
    return authorized() && !run?.signal.aborted && performance.now() < deadline
  }

  function arm(ms: number, next: () => void = () => stop('timeout')) {
    clearTimeout(timer)
    deadline = performance.now() + ms
    timer = setTimeout(next, ms)
  }

  function settle(cleanup: Stop) {
    if (settled) return
    settled = true
    clearTimeout(timer)
    signal.removeEventListener('abort', revoke)
    run?.signal.removeEventListener('abort', abort)
    writes.abort()
    stopped.abort()
    const current = authorized()
    const runAborted = run?.signal.aborted
    pair?.forEach((bytes) => bytes.fill(0))
    pair = undefined
    transcript = undefined
    run = undefined
    ready.resolve(false)
    const clean =
      exit?.code === 0 && exit.signal === null && stdout.readableEnded && stderr.readableEnded && stdin.writableFinished
    const forced = exit?.signal && sent.has(exit.signal)
    let outcome: ReaderFinish = { state: 'interrupted', cleanup }
    if (cleanup === closed) {
      if (!invalid && current && !runAborted && !reason && clean && reply) outcome = reply
      if (!invalid && current && reason === 'cancel' && (forced || (clean && reply?.state === 'stopped'))) {
        outcome = { state: 'stopped' }
      }
      release()
    }
    result.resolve(outcome)
    done.resolve(cleanup)
  }

  function terminate(force = false) {
    if (retired || settled) return
    writes.abort()
    stdin.destroy()
    stdout.destroy()
    stderr.destroy()
    const name = force ? 'SIGKILL' : 'SIGTERM'
    if (!exit && child.exitCode === null && child.signalCode === null) {
      try {
        if (child.kill(name)) sent.add(name)
      } catch {
        // Only the observed exit can prove termination.
      }
    }
    arm(stopMs, force ? () => settle(blocked) : () => terminate(true))
  }

  function stop(why: Reason) {
    if (settled) return done.promise
    if (reason) {
      if (why !== 'cancel' && why !== 'idle') invalid = true
      return done.promise
    }
    reason = why
    ready.resolve(false)
    stopped.abort()
    if (!retired) {
      if (why === 'cancel' && phase === 'running' && !exit) {
        arm(stopMs, terminate)
        void write(stdin, Buffer.from('CANCEL ' + id + ' ' + task + '\n'), writes.signal).catch(() => {
          if (!writes.signal.aborted) terminate()
        })
      } else terminate()
    }
    return done.promise
  }

  function fault() {
    invalid = true
    void stop('fault')
  }

  function revoke() {
    void stop('revoke')
  }
  function abort() {
    if (!reason) void stop('fault')
  }

  async function checkpoint(completed: number, total: number) {
    if (reason || !run) return
    if (!live()) return revoke()
    // A pending storage callback must not prevent reading STOPPED or reaping.
    const interrupted = deferred<void>()
    const resume = () => interrupted.resolve()
    stopped.signal.addEventListener('abort', resume, { once: true })
    try {
      await Promise.race([run.checkpoint(completed, total), interrupted.promise])
    } finally {
      stopped.signal.removeEventListener('abort', resume)
    }
    if (!reason && !live()) revoke()
  }

  async function read() {
    const lines = new Lines(limits.outputBytes)
    for await (const chunk of stdout) {
      if (phase === 'idle' || phase === 'sending' || phase === 'terminal') return fault()
      if (!reason && !live()) return revoke()
      let announced = false
      for (const line of lines.push(chunk)) {
        if (phase === 'hello') {
          if (announced || line !== 'READY 1 ' + id + ' reader.compare ' + version) return fault()
          announced = true
        } else {
          if (!transcript || phase !== 'running') return fault()
          const step = transcript.receive(line, reason === 'cancel')
          if (!step) continue
          if (step.state === 'progress') await checkpoint(step.completed, step.total)
          else {
            phase = 'terminal'
            reply = step
            stdin.end()
          }
        }
      }
      if (announced) {
        lines.boundary()
        await hello
        guard()
        phase = 'idle'
        arm(limits.idleMs)
        ready.resolve(true)
      } else if (phase === 'terminal') lines.boundary()
    }
    lines.boundary()
    if (!reply && !reason) fault()
  }

  function guard() {
    if (!live() || reason || exit) throw new Error('Reader unavailable')
  }

  async function send(input: ReaderRun) {
    guard()
    const [a, b] = input.pair
    if (
      input.pair.length !== 2 ||
      !(a instanceof Uint8Array) ||
      !(b instanceof Uint8Array) ||
      a.length + b.length > limits.inputBytes
    )
      return fault()
    pair = [Buffer.from(a), Buffer.from(b)]
    transcript = new Transcript(id, task, pair, (side, offset) => input.isBoundary(side, offset), limits.spans)
    const header = ['RUN', id, task, a.length, b.length].join(' ') + '\n'
    guard()
    await write(stdin, Buffer.from(header), writes.signal)
    for (const bytes of pair) {
      for (let offset = 0; offset < bytes.length; offset += 16384) {
        guard()
        await write(stdin, bytes.subarray(offset, offset + 16384), writes.signal)
      }
    }
    if (!reason) phase = 'running'
  }

  // A close notification alone (including spawn failure) is not an exit.
  // Record all five observations before releasing any launcher-owned resource.
  const proof = Promise.all([
    new Promise<void>((resolve) =>
      child.once('exit', (code, signal) => {
        exit = { code, signal }
        resolve()
      }),
    ),
    new Promise<boolean>((resolve) =>
      child.once('close', (code, signal) => {
        resolve(
          !!exit &&
            code === exit.code &&
            signal === exit.signal &&
            ((code !== null && signal === null) || (code === null && signal !== null)),
        )
      }),
    ),
    ...[stdin, stdout, stderr].map((stream) => new Promise<void>((resolve) => stream.once('close', resolve))),
  ])
  const error = () => {
    if (!writes.signal.aborted) fault()
  }
  for (const channel of [child, stdin, stdout, stderr]) channel.on('error', error)
  signal.addEventListener('abort', revoke, { once: true })
  let diagnostics = 0
  stderr.on('data', (chunk: Buffer) => {
    diagnostics += chunk.length
    if (!Buffer.isBuffer(chunk) || diagnostics > limits.diagnosticBytes) fault()
  })
  const reading = read().catch(error)
  void Promise.all([proof, reading]).then(async ([[, confirmed]]) => {
    retired = true
    if (!confirmed) return settle(blocked)
    if (!reason && !live()) invalid = true
    if (!settled) arm(stopMs, () => settle(blocked))
    try {
      const cleanup = await instance.cleanup()
      settle(cleanup.state === 'closed' && performance.now() < deadline ? closed : blocked)
    } catch {
      settle(blocked)
    }
  })

  if (
    ![limits.readyMs, limits.idleMs, limits.runMs, limits.stopMs].every((n) => positive(n) && n <= 2147483647) ||
    ![limits.inputBytes, limits.outputBytes, limits.diagnosticBytes, limits.spans].every(positive) ||
    typeof version !== 'string' ||
    !/^[a-zA-Z0-9._-]{1,64}$/.test(version) ||
    !authorized()
  )
    fault()
  else {
    arm(limits.readyMs)
    hello = write(stdin, Buffer.from('HELLO 1 ' + id + '\n'), writes.signal).catch(error)
  }

  return {
    ready: ready.promise,
    closed: done.promise,
    stop,
    run(input) {
      if (phase !== 'idle' || reason || settled || exit) {
        if (phase === 'hello') fault()
        return done.promise.then((cleanup) => ({ state: 'interrupted', cleanup }))
      }
      phase = 'sending'
      if (!live() || reason) {
        if (!reason) revoke()
        return result.promise
      }
      run = input
      input.signal.addEventListener('abort', abort, { once: true })
      arm(limits.runMs)
      void send(input).catch(error)
      return result.promise
    },
  }
}
