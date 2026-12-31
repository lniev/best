import type { AgentActivity, AgentEventKind } from '@best/agent-core'
import type { LiveOutputRate, LocalTask } from '@best/contracts'

// ACP text chunks aren't tokens. Use Kimi Code's character-class weights
// without rounding individual chunks or retaining the underlying text.
export function estimateUnits(text: string) {
  let units = 0
  for (const char of text) {
    const cp = char.codePointAt(0)!
    if (cp <= 127) units += /[a-zA-Z \n\t]/.test(char) ? 35 : 83
    else if (cp >= 0x3400 && cp <= 0x9fff || cp >= 0x3040 && cp <= 0x30ff ||
      cp >= 0xac00 && cp <= 0xd7af) units += 105
    else if (cp >= 0x3000 && cp <= 0x303f || cp >= 0xff00 && cp <= 0xffef) units += 270
    else units += 100
  }
  return units / 100
}

const sampleMs = 250
// Kimi may coalesce several seconds of output into one delivery. Keep a
// window long enough for two bursts, but break immediately at tool boundaries.
const idleMs = 6000
type Sample = { at: number; units: number }

// One clock per live turn. Only consecutive model chunks contribute time:
// no launch, first-token latency, tool execution or pending decision.
export class OutputSpeed {
  private readonly tools = new Set<string>()
  private waiting = false
  private timer?: NodeJS.Timeout
  private samples: Sample[] = []
  private last?: number
  private units = 0
  private duration = 0
  private pausedAt?: number
  private pausedMs = 0
  private disposed = false
  current: LiveOutputRate = { phase: 'waiting' }

  constructor(private readonly publish: (sample: LiveOutputRate) => void) {}

  private show(next: LiveOutputRate) {
    if (this.disposed || (next.phase !== 'generating' && next.phase === this.current.phase)) return
    this.current = next
    this.publish(next)
  }

  boundary() {
    clearTimeout(this.timer)
    this.timer = undefined
    this.samples = []
    this.last = undefined
    // Overlapping approvals and parallel calls form one continuous pause.
    if (this.waiting || this.tools.size) this.pausedAt ??= performance.now()
    else if (this.pausedAt !== undefined) {
      this.pausedMs += performance.now() - this.pausedAt
      this.pausedAt = undefined
    }
    this.show({ phase: this.waiting ? 'approval' : this.tools.size ? 'tool' : 'waiting' })
  }

  // Providers with session counters but no step timings can only supply
  // a request average, net of the intervals in which no model is running.
  requestMs(since: number) {
    return Math.max(0, (this.pausedAt ?? performance.now()) - since - this.pausedMs)
  }

  approval(open: boolean) {
    this.waiting = open
    this.boundary()
  }

  event(kind: AgentEventKind, text: string, activity?: AgentActivity) {
    if (kind === 'answer' || kind === 'summary') {
      this.sample(estimateUnits(text))
      return
    }
    if (!activity || activity.action === 'summary' || activity.action === 'dispatch') return
    if (activity.action === 'background' || activity.action === 'model-wait') {
      this.boundary()
      return
    }
    if (activity.state === 'running' || activity.state === 'pending') {
      if (this.tools.has(activity.id)) return
      this.tools.add(activity.id)
    } else if (!this.tools.delete(activity.id) && this.last === undefined) return
    this.boundary()
  }

  sample(units: number) {
    if (this.disposed || this.waiting || this.tools.size || !(units > 0) || !Number.isFinite(units)) return
    const now = performance.now()
    if (this.timer) this.timer.refresh()
    else {
      this.timer = setTimeout(() => this.boundary(), idleMs)
      this.timer.unref()
    }
    const gap = this.last === undefined ? Infinity : now - this.last
    this.last = now
    if (gap >= idleMs) {
      this.samples = [{ at: now, units: this.units }]
      this.show({ phase: 'sampling' })
      return
    }
    this.duration += gap
    this.units += units
    if (now - this.samples.at(-1)!.at < sampleMs) return
    // Bound memory and IPC independently of the model's chunk frequency.
    while (this.samples.length > 1 && now - this.samples[0].at > idleMs) this.samples.shift()
    const base = this.samples[0]
    this.samples.push({ at: now, units: this.units })
    this.show({ phase: 'generating', tokensPerSecond: (this.units - base.units) * 1000 / (now - base.at) })
  }

  finish(task: LocalTask) {
    this.dispose()
    const usage = task.usage
    if (usage?.total === undefined || usage.tokensPerSecond !== undefined || this.duration < sampleMs ||
      task.compact || task.events.some(event => event.kind === 'compact')) return
    usage.tokensPerSecond = this.units * 1000 / this.duration
    usage.speedSource = 'stream'
  }

  dispose() {
    this.disposed = true
    this.current = { phase: 'waiting' }
    clearTimeout(this.timer)
    this.tools.clear()
    this.samples = []
  }
}
