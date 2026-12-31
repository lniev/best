import type { SessionUpdate, ToolCallUpdate } from '@agentclientprotocol/sdk'
import { readRecord } from './codex/orca/item-fields'

type State = 'waiting' | 'active'
type Outcome = 'none' | 'complete' | 'timeout' | 'no-answer'
type Call = 'TaskStop' | 'Bash' | 'other'

// Kimi emits the tool name on a pending frame, the actual arguments after
// approval, and often only the ID/status on completion. Never retain arguments.
function tool(call: ToolCallUpdate, previous?: Call): Call {
  const name = call.name ?? call.title
  if (name === 'TaskStop' || name === 'Bash') return name
  if (previous && previous !== 'other') return previous
  if (!call.name && call.kind === 'execute' && call.title?.startsWith('Starting background: ')) return 'Bash'
  return 'other'
}

// Like Orca's kimi-dialect.ts and acp-kept-background-work.ts, keep background
// ownership separate from the prompt. Kimi Code 2.11 can end session/prompt
// then start an internal notify turn on the very same ACP connection.
export class KimiWakeup {
  private readonly calls = new Map<string, Call>()
  private readonly running = new Set<string>()
  private candidate = false
  private initialUsage = false
  private text = false
  private answerSinceTool = false
  private approvals = 0
  private active = false
  private result?: Outcome
  private timer?: NodeJS.Timeout
  private pending?: PromiseWithResolvers<Outcome>

  constructor(
    private readonly signal: AbortSignal,
    private readonly onState?: (state: State) => void,
    readonly background = new Set<string>(),
  ) {}

  // On an idle, retained connection an actual notification may arrive
  // without a new prompt. Its first usage_update belongs to that notification.
  resume() {
    this.candidate = true
    this.initialUsage = true
  }

  private observe(call: ToolCallUpdate) {
    const id = call.toolCallId
    const kind = tool(call, this.calls.get(id))
    const detached = kind === 'Bash' && readRecord(call.rawInput).run_in_background === true
    const terminal = call.status === 'completed' || call.status === 'failed'
    const endedDetached = terminal && this.background.delete(id)
    if (terminal) {
      this.calls.delete(id)
      this.running.delete(id)
      if (endedDetached || ((kind === 'TaskStop' || detached) && call.status === 'completed')) {
        this.candidate = true
      }
    } else {
      this.calls.set(id, kind)
      if (detached && call.status === 'in_progress') {
        this.background.add(id)
        this.running.delete(id)
      } else if (!this.background.has(id) && (call.status || call.title)) {
        this.running.add(id)
      }
    }
    // Wait for an answer to the last tool, not a preceding progress message.
    this.answerSinceTool = false
    return endedDetached
  }

  update(frame: SessionUpdate) {
    if (this.result || this.signal.aborted) return
    switch (frame.sessionUpdate) {
      case 'tool_call':
      case 'tool_call_update':
        if (this.observe(frame)) {
          // The detached command's terminal frame precedes the actual notify
          // turn. Stay in "waiting" until the agent itself starts to respond.
          this.arm()
          return
        }
        break
      case 'agent_message_chunk':
      case 'agent_thought_chunk':
        if (frame.content.type !== 'text' || !frame.content.text) return
        if ((!this.pending && !this.initialUsage) || !this.candidate) return
        if (frame.sessionUpdate === 'agent_message_chunk' && frame.content.text.trim()) {
          this.text = true
          this.answerSinceTool = true
        }
        break
      case 'usage_update':
        // The prompt's counter can race its end_turn in either direction.
        // A thought, an approval or a partial tool result is not a reply.
        if (!this.candidate) return
        if (!this.initialUsage) this.initialUsage = true
        else if (this.answerSinceTool && !this.running.size && !this.approvals) this.finish('complete')
        return
      default:
        return
    }
    if (this.pending || this.initialUsage) {
      if (!this.active) {
        this.active = true
        if (this.pending) this.onState?.('active')
      }
      this.arm()
    }
  }

  // Each concurrent permission owns a separate, idempotent release.
  approval(call: ToolCallUpdate) {
    if (this.result || this.signal.aborted) return () => {}
    this.calls.set(call.toolCallId, tool(call, this.calls.get(call.toolCallId)))
    this.answerSinceTool = false
    this.approvals++
    clearTimeout(this.timer)
    let released = false
    return () => {
      if (released) return
      released = true
      this.approvals--
      this.arm()
    }
  }

  private arm() {
    if (!this.pending || this.result || this.approvals) return
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.finish(this.text ? 'timeout' : 'no-answer'), this.running.size ? 120_000 : 20_000)
  }

  drain(): Promise<Outcome> {
    if (this.pending) return this.pending.promise
    if (this.signal.aborted) return Promise.reject(this.signal.reason)
    // A still-running detached command may live for hours. It alone cannot
    // hold the composer open. The shared background IDs survive this object.
    if (this.result || !this.candidate) return Promise.resolve(this.result ?? 'none')
    this.pending = Promise.withResolvers<Outcome>()
    this.signal.addEventListener('abort', this.abort, { once: true })
    this.onState?.(this.active ? 'active' : 'waiting')
    this.arm()
    return this.pending.promise
  }

  private abort = () => {
    this.pending?.reject(this.signal.reason)
    this.dispose()
  }

  private finish(outcome: Outcome) {
    if (this.result) return
    this.result = outcome
    this.signal.removeEventListener('abort', this.abort)
    clearTimeout(this.timer)
    this.pending?.resolve(outcome)
    this.calls.clear()
    this.running.clear()
  }

  dispose() {
    this.finish('none')
  }
}
