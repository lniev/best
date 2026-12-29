import { setTimeout as delay } from 'node:timers/promises'
import type { SessionUpdate } from '@agentclientprotocol/sdk'
import type { AgentTurn } from '@best/agent-core'
import type { LocalAgentUsage } from '@best/contracts'
import { AgentError, ensure } from '../errors'
import { contextWindow, tokenCount } from './usage'

// Kimi 2.11 returns the built-in commands as local plain-text chunks. Only
// parse /usage while our own read is outstanding. Never parse an answer or
// load the provider's private transcript to obtain billing counters.
export function kimiUsage(text: string): LocalAgentUsage | undefined {
  const [context, session, ...rest] = text.trim().split(/\r?\n/)
  if (rest.length || !session) return
  const window = /^Context: (\d+) \/ (\d+) tokens(?: \(\d+%\))?$/.exec(context)
  const reading = window ? contextWindow(Number(window[1]), Number(window[2])) : undefined
  const totals = /^Session total: (\d+) input, (\d+) output$/.exec(session)
  if (!totals) return reading
  const input = Number(totals[1])
  const output = Number(totals[2])
  const total = tokenCount(input + output)
  if (total === undefined) return reading
  return { ...reading, input, output, total, scope: 'session' }
}

type Command = 'compact' | 'usage'
type Prompt = (command: Command, signal: AbortSignal) => Promise<void>
type Outcome = { state: 'completed' | 'cancelled' | 'failed'; detail?: string }

function report(text: string): Outcome | undefined {
  if (/^(?:\/compact failed:|Compaction failed:|Unknown ACP command: \/compact\b)/.test(text))
    return { state: 'failed' }
  if (text === 'Compaction cancelled.') return { state: 'cancelled' }
  const match = /^Compaction completed\.\r?\n- Messages compacted: \d+(?:,\d{3})*\r?\n- Tokens before: (\d+(?:,\d{3})*)\r?\n- Tokens after: (\d+(?:,\d{3})*)$/.exec(text)
  if (!match) return
  const [before, after] = match.slice(1).map(value => tokenCount(Number(value.replaceAll(',', ''))))
  if (before === undefined || after === undefined) return
  return { state: 'completed', detail: [before, after].map(n => n.toLocaleString('en-US')).join(' → ') + ' Token' }
}

async function waitFor<T>(result: Promise<T>, signal: AbortSignal, ms: number) {
  const timer = new AbortController()
  try {
    return await Promise.race([result, delay(ms, undefined, {
      signal: AbortSignal.any([signal, timer.signal]),
    })])
  } finally {
    timer.abort()
  }
}

// Adapted from Orca 1.4.214 acp-compact-dispatch.ts, acp-compaction-turn.ts
// and acp-context-usage.ts (MIT, desktop/third-party/orca-LICENSE.txt).
// Best owns one connection per turn. Keep it open beyond end_turn for
// command completion and late usage, without admitting new tools or output.
export class KimiContext {
  private session?: string
  private readonly commands = new Map<string, Set<string>>()
  private readonly available = Promise.withResolvers<void>()
  private readonly windowRead = Promise.withResolvers<void>()
  private readonly completion = Promise.withResolvers<Outcome>()
  private stage: 'load' | 'answer' | 'compact' | 'usage' | 'drain' = 'load'
  private response = ''
  private auto?: string
  private autoCount = 0
  private nativeId?: string

  constructor(
    private readonly turn: AgentTurn,
    private readonly signal: AbortSignal,
    private readonly emit: (id: string, status: string, detail?: string) => void,
  ) {}

  ready(sessionId: string) {
    this.session = sessionId
    if (this.commands.has(sessionId)) this.available.resolve()
    if (!this.turn.task.compact) this.stage = 'answer'
  }

  update(sessionId: string, update: SessionUpdate): boolean {
    if (this.signal.aborted || (this.session && this.session !== sessionId)) return true
    if (update.sessionUpdate === 'available_commands_update') {
      // The announcement can precede session/new or session/load's response.
      if (this.turn.nativeId && this.turn.nativeId !== sessionId) return true
      if (this.session || this.commands.size < 4 || this.commands.has(sessionId)) {
        this.commands.set(sessionId, new Set(update.availableCommands.map(item => item.name)
          .filter(name => name === 'usage' || name === 'compact')))
        if (this.session === sessionId) this.available.resolve()
      }
      return true
    }
    if (this.stage === 'load') return true
    if (update.sessionUpdate === 'usage_update') {
      // A read during compaction still describes the old window.
      if (this.stage !== 'compact') {
        const usage = contextWindow(update.used, update.size)
        if (usage) {
          this.turn.usage?.(usage)
          this.windowRead.resolve()
        }
      }
      return true
    }
    if (this.stage === 'drain') return true
    const text = update.sessionUpdate === 'agent_message_chunk' &&
      !update.messageId && update.content.type === 'text' ? update.content.text : undefined
    if (this.stage === 'usage') {
      if (text && this.response.length <= 1024) this.response += text.slice(0, 1025)
      return true
    }
    if (this.stage === 'compact') {
      if (update.sessionUpdate === 'compaction_update') {
        this.nativeId ??= update.compactionId
        if (update.compactionId && update.compactionId === this.nativeId &&
            (update.status === 'completed' || update.status === 'cancelled' || update.status === 'failed'))
          this.completion.resolve({ state: update.status })
      } else if (text) {
        const outcome = report(text.trim())
        if (outcome) this.completion.resolve(outcome)
      }
      return true
    }
    // Kimi's own mid-turn compaction is announced in two local chunks.
    // A model response quoting the completion text alone is still an answer.
    if (text === 'Compacting conversation context…' || text?.startsWith('Compacting conversation context with instruction: ')) {
      this.auto ??= 'kimi-auto-' + ++this.autoCount
      this.emit(this.auto, 'in_progress')
      return true
    }
    if (this.auto && text) {
      const outcome = report(text.trim())
      if (outcome) {
        this.emit(this.auto, outcome.state, outcome.detail)
        this.auto = undefined
        return true
      }
    }
    return false
  }

  async compact(prompt: Prompt) {
    const id = 'kimi-compact'
    const key = this.session
    this.emit(id, 'in_progress')
    let outcome: Outcome | undefined
    try {
      await waitFor(this.available.promise, this.signal, 3000)
      ensure(key && this.commands.get(key)?.has('compact'), '当前 Kimi 未提供压缩命令，请检查 Kimi Code 版本')
      this.turn.active()
      this.stage = 'compact'
      const deadline = AbortSignal.any([this.signal, AbortSignal.timeout(120_000)])
      await prompt('compact', deadline)
      // Both a command failure and a background start return end_turn.
      outcome = await waitFor(this.completion.promise, deadline, 120_000)
      this.turn.active()
      ensure(outcome?.state === 'completed', outcome?.state === 'cancelled'
        ? 'Kimi 已取消上下文压缩' : 'Kimi 未能完成上下文压缩')
      this.emit(id, outcome.state, outcome.detail)
    } catch (error) {
      this.emit(id, this.turn.signal.aborted || outcome?.state === 'cancelled' ? 'cancelled' : 'failed')
      this.turn.signal.throwIfAborted()
      if (error instanceof AgentError) throw error
      throw new AgentError('未收到 Kimi 的压缩完成通知，请检查上下文用量')
    } finally {
      this.stage = 'drain'
    }
  }

  async finish(prompt: Prompt) {
    this.stage = 'drain'
    const session = this.session
    if (!session || !this.turn.usage || this.signal.aborted) return
    try {
      if (!this.commands.has(session))
        await waitFor(this.available.promise, this.signal, 150)
      if (this.commands.get(session)?.has('usage')) {
        this.turn.active()
        this.stage = 'usage'
        await prompt('usage', AbortSignal.any([this.signal, AbortSignal.timeout(1500)]))
        const usage = this.response.length <= 1024 && kimiUsage(this.response)
        if (usage && !this.signal.aborted) {
          this.turn.usage(usage)
          if (usage.window) return
        }
      }
      // Older Kimi builds send only an asynchronous ACP window notification.
      await waitFor(this.windowRead.promise, this.signal, 350)
    } catch {
      // An optional counter read cannot turn a delivered answer into a failure.
      this.turn.signal.throwIfAborted()
    } finally {
      this.stage = 'drain'
    }
  }
}
