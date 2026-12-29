import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { LocalAgentUsage } from '@best/contracts'
import { tokenCount } from './usage'

// Kimi Code 2.11's ACP /usage merges cache reads, writes and new input.
// Only the main agent's usage.record has the breakdown. As in Orca's
// session-scanner-kimi-parser (MIT), never add a session rollup to step counts.
const prefix = Buffer.from('{"type":"usage.record","agentId":"main",')
const ending = Buffer.from('{"type":"turn.ended","agentId":"main",')
const stepEnd = Buffer.from('{"type":"context.append_loop_event","agentId":"main","event":{"type":"step.end",')
const maxLine = 8192
const maxRead = 32 * 1024 * 1024
const maxTurns = 256
const minDecodeMs = 50
type Counts = { input: number; output: number; cached?: number }
type Timing = { output: number; decodeMs?: number }
type End = Timing & { at: number; completed: boolean }
type Cursor = {
  file: string; device: number; inode: number; offset: number; totals: Counts
  previousOutput: number
  steps?: Timing & { turn?: number; step?: number }
  ends: End[]
  discardedAt?: number
}

function meterPath(home: string, root: string, session: string) {
  if (!/^session_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(session)) return
  // Kimi's workdir slug is relative to the exact cwd sent in session/new.
  // Do not enumerate sessions or consult a path supplied by the model.
  const cwd = root.replaceAll('\\', '/').replace(/\/+$/, '')
  const leaf = (cwd.split('/').pop() ?? '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '')
  const slug = !leaf || leaf === '.' || leaf === '..' ? 'workspace' : leaf
  const digest = createHash('sha256').update(cwd).digest('hex').slice(0, 12)
  return join(home, 'sessions', 'wd_' + slug + '_' + digest, session, 'agents', 'main', 'wire.jsonl')
}

function add(totals: Counts, line: Buffer) {
  const row = JSON.parse(line.toString('utf8'))
  if (row.type !== 'usage.record' || row.agentId !== 'main' || row.usageScope === 'session') return
  const value = row.usage
  const fresh = tokenCount(value?.inputOther)
  const created = tokenCount(value?.inputCacheCreation)
  const cached = tokenCount(value?.inputCacheRead)
  const output = tokenCount(value?.output)
  if (row.usageScope !== 'turn' || fresh === undefined || created === undefined ||
      output === undefined || cached === undefined || value.cacheReported === false ||
      (value.source !== undefined && value.source !== 'remote')) throw new Error('Incomplete usage')
  totals.input += fresh + created + cached
  totals.output += output
  totals.cached = (totals.cached ?? 0) + cached
  if (!Number.isSafeInteger(totals.input + totals.output)) throw new Error('Invalid usage')
}

function milliseconds(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER
    ? value : undefined
}

function turnNumber(value: unknown) {
  // Kimi uses a decimal string on step.end and a number on turn.ended.
  return tokenCount(typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value)
}

// These counters verify coverage only. usage.record remains the single source
// of billed tokens; a step with no output contributes no generation time.
function recordStep(next: Cursor, line: Buffer | undefined) {
  const steps: NonNullable<Cursor['steps']> = next.steps ??= { output: 0, decodeMs: 0 }
  if (steps.decodeMs === undefined) return
  try {
    const event = line && JSON.parse(line.toString('utf8')).event
    const output = tokenCount(event?.usage?.output)
    if (output === 0) return
    const duration = milliseconds(event?.llmServerDecodeMs) ?? milliseconds(event?.llmStreamDurationMs)
    const turn = turnNumber(event?.turnId)
    const step = tokenCount(event?.step)
    if (!duration || output === undefined || (event.turnId !== undefined && turn === undefined) ||
      (steps.turn !== undefined && turn !== steps.turn) ||
      (steps.step !== undefined && step !== undefined && step <= steps.step)) {
      steps.decodeMs = undefined
      return
    }
    steps.turn = turn
    steps.step = step
    steps.output += output
    steps.decodeMs += duration
  } catch {
    steps.decodeMs = undefined
  }
}

function recordEnd(next: Cursor, line: Buffer | undefined) {
  const steps = next.steps
  const output = next.totals.output - next.previousOutput
  next.previousOutput = next.totals.output
  next.steps = undefined
  let row
  try {
    row = line && JSON.parse(line.toString('utf8'))
  } catch {
    // A malformed end is a boundary, but cannot attest to a completed turn.
  }
  const decodeMs = steps && steps.output === output &&
    (steps.turn === undefined || steps.turn === turnNumber(row?.turnId))
    ? milliseconds(steps.decodeMs) : undefined
  next.ends.push({ output, decodeMs, at: tokenCount(row?.time) ?? 0, completed: row?.reason === 'completed' })
  if (next.ends.length > maxTurns) next.discardedAt = next.ends.shift()!.at
}

// TaskStop and its later notify turn can be separate native turns. Walk only
// complete boundaries back to the exact prompt baseline or task start time.
function measured(cursor: Cursor, since: number, startOutput?: number): Timing | undefined {
  if (cursor.steps || cursor.previousOutput !== cursor.totals.output || !Number.isFinite(since)) return
  if (startOutput === undefined && cursor.discardedAt !== undefined &&
    (!cursor.discardedAt || cursor.discardedAt >= since)) return
  const now = Date.now()
  let output = 0
  let decodeMs: number | undefined = 0
  for (let i = cursor.ends.length - 1; i >= 0; i--) {
    const end = cursor.ends[i]
    if (startOutput !== undefined && cursor.totals.output - output === startOutput) break
    if (!end.at || end.at > now) return
    if (end.at < since) break
    if (!end.completed) return
    output += end.output
    if (end.output) decodeMs = decodeMs !== undefined && end.decodeMs ? decodeMs + end.decodeMs : undefined
  }
  if (!output || (startOutput !== undefined && cursor.totals.output - output !== startOutput)) return
  // Apply Kimi's minimum interval once to the sum, not to individual deltas.
  return { output, decodeMs: decodeMs !== undefined && decodeMs >= minDecodeMs ? milliseconds(decodeMs) : undefined }
}

// Skip all other lines as bytes (including prompts and tool output). No
// transcript text, paths from the file or provider IDs enter the UI or IPC.
async function accumulate(fd: FileHandle, next: Cursor, end: number, signal: AbortSignal) {
  const bytes = Buffer.allocUnsafe(64 * 1024)
  const head = Buffer.allocUnsafe(maxLine)
  let length = 0
  let offset = next.offset
  const deadline = performance.now() + 400
  while (offset < end) {
    if (signal.aborted || performance.now() > deadline) return false
    const { bytesRead } = await fd.read(bytes, 0, Math.min(bytes.length, end - offset), offset)
    if (!bytesRead) return false
    const block = bytes.subarray(0, bytesRead)
    for (let i = 0; i < bytesRead;) {
      const newline = block.indexOf(10, i)
      const stop = newline < 0 ? bytesRead : newline
      const copy = Math.min(stop - i, Math.max(0, head.length - length))
      if (copy) block.copy(head, length, i, i + copy)
      length += stop - i
      if (newline < 0) break
      if (length >= prefix.length && head.subarray(0, prefix.length).equals(prefix)) {
        if (length > maxLine) return false
        add(next.totals, head.subarray(0, length))
      } else if (length >= stepEnd.length && head.subarray(0, stepEnd.length).equals(stepEnd)) {
        recordStep(next, length <= maxLine ? head.subarray(0, length) : undefined)
      } else if (length >= ending.length && head.subarray(0, ending.length).equals(ending)) {
        recordEnd(next, length <= maxLine ? head.subarray(0, length) : undefined)
      }
      length = 0
      i = stop + 1
      next.offset = offset + i
    }
    offset += bytesRead
  }
  return !signal.aborted
}

// One numeric cursor per active ACP transport. A restart, rotation or
// truncation cannot reuse another file's counters. Collection is optional.
export class KimiMeter {
  private cursor?: Cursor

  constructor(private readonly home = join(homedir(), '.kimi-code')) {}

  // A detached or agent-initiated reply cannot safely issue /usage. Only
  // report completed native turns that ended after this task started.
  async background(root: string, session: string, signal: AbortSignal, since: number): Promise<LocalAgentUsage | undefined> {
    const cursor = await this.finalReading(root, session, signal, undefined, since)
    if (!cursor) return
    const timing = measured(cursor, since)
    if (!timing) return
    const counts = cursor.totals
    return {
      ...counts, total: counts.input + counts.output, scope: 'session',
      ...(timing.decodeMs && { tokensPerSecond: timing.output * 1000 / timing.decodeMs, speedSource: 'decode' }),
    }
  }

  async restore(
    root: string, session: string, signal: AbortSignal, usage: LocalAgentUsage, since: number, startOutput?: number,
  ): Promise<LocalAgentUsage | undefined> {
    const cursor = await this.scan(root, session, signal)
    if (!cursor) return
    const counts = cursor.totals
    if (counts.input !== usage.input || counts.output !== usage.output || usage.scope !== 'session') return
    // A queued message can be created before its predecessor finishes.
    // Use the previous confirmed counter as a second boundary when available.
    const timing = measured(cursor, since, startOutput)
    const next = { ...usage }
    if (next.cached === undefined && counts.cached !== undefined) next.cached = counts.cached
    if (timing?.decodeMs) {
      next.tokensPerSecond = timing.output * 1000 / timing.decodeMs
      next.speedSource = 'decode'
    } else if (!next.speedSource) {
      // Older releases divided by wall time and included approvals/tool waits.
      delete next.tokensPerSecond
    }
    return next
  }

  async read(root: string, session: string, signal: AbortSignal, startOutput?: number, expectedOutput?: number): Promise<(Counts & { decodeMs?: number }) | undefined> {
    const previous = this.cursor
    const cursor = expectedOutput === undefined
      ? await this.scan(root, session, signal)
      : await this.finalReading(root, session, signal, expectedOutput)
    if (!cursor) return
    const continuous = !previous || (cursor.file === previous.file && cursor.inode === previous.inode &&
      cursor.device === previous.device && cursor.offset >= previous.offset)
    const decodeMs = continuous && startOutput !== undefined ? measured(cursor, 0, startOutput)?.decodeMs : undefined
    return { ...cursor.totals, ...(decodeMs && { decodeMs }) }
  }

  // The ACP response can arrive before step.end / turn.ended are flushed.
  // Read the tail only, never resend /usage or the prompt.
  private async finalReading(root: string, session: string, signal: AbortSignal, output?: number, since?: number) {
    let cursor = await this.scan(root, session, signal)
    for (const ms of [30, 70, 130]) {
      if (!cursor || signal.aborted) return
      if (!cursor.steps && cursor.previousOutput === cursor.totals.output &&
        (output === undefined || cursor.totals.output >= output) &&
        (since === undefined || (cursor.ends.at(-1)?.at ?? 0) >= since)) break
      await delay(ms, undefined, { signal }).catch(() => {})
      if (signal.aborted) return
      cursor = await this.scan(root, session, signal)
    }
    return cursor
  }

  private async scan(root: string, session: string, signal: AbortSignal): Promise<Cursor | undefined> {
    const file = meterPath(this.home, root, session)
    if (!file || signal.aborted) return
    let fd: FileHandle | undefined
    try {
      if (await realpath(file) !== file) return
      fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const stat = await fd.stat()
      if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) return
      const prev = this.cursor
      const same = prev && prev.file === file && prev.device === stat.dev &&
        prev.inode === stat.ino && prev.offset <= stat.size
      const next: Cursor = {
        file, device: stat.dev, inode: stat.ino,
        offset: same ? prev.offset : 0,
        totals: same ? { ...prev.totals } : { input: 0, output: 0 },
        previousOutput: same ? prev.previousOutput : 0,
        ends: same ? [...prev.ends] : [],
        steps: same && prev.steps ? { ...prev.steps } : undefined,
        discardedAt: same ? prev.discardedAt : undefined,
      }
      if (stat.size - next.offset > maxRead || !await accumulate(fd, next, stat.size, signal)) return
      this.cursor = next
      return next
    } catch {
      return
    } finally {
      await fd?.close().catch(() => {})
    }
  }
}
