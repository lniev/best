import type { AgentTurn } from '@best/agent-core'
import { readPromptSuggestionText, type LocalTask } from '@best/contracts'

type Sample = Parameters<NonNullable<AgentTurn['prediction']>['offer']>[0]
type Offer = {
  task: LocalTask
  start(): Promise<string | null>
  close(): void
}

// The native provider hands over only a one-shot sampler after its result.
// Never keep the task lock, MCP servers, tool listener or a persisted draft.
export class PromptPredictions {
  private readonly requested = new WeakSet<LocalTask>()
  private readonly offers = new Map<string, Offer>()

  prepare(task: LocalTask, enabled: boolean) {
    this.cancelWhere((t) => t.conversationId === task.conversationId)
    if (
      enabled &&
      !task.compact &&
      !task.guide &&
      !task.scheduledAt &&
      (task.agentId === 'codex' || task.agentId === 'claude')
    )
      this.requested.add(task)
  }

  forTurn(task: LocalTask): AgentTurn['prediction'] {
    if (!this.requested.delete(task)) return
    return { offer: (sample) => this.offer(task, sample) }
  }

  private offer(task: LocalTask, sample: Sample): Promise<void> {
    const done = Promise.withResolvers<void>()
    const controller = new AbortController()
    let pending: Promise<string | null> | undefined
    const close = () => {
      if (controller.signal.aborted) return
      clearTimeout(timer)
      controller.abort()
      this.offers.delete(task.id)
      done.resolve()
    }
    // An inactive tab, nonempty draft or lost reader never starts a Codex sample.
    let timer = setTimeout(close, 12_000)
    const start = () => {
      if (pending) return pending
      clearTimeout(timer)
      timer = setTimeout(close, 32_000)
      pending = Promise.race([
        Promise.resolve().then(() => sample(controller.signal)),
        done.promise.then(() => null),
      ])
        .then(readPromptSuggestionText, () => null)
        .finally(close)
      return pending
    }
    this.offers.get(task.id)?.close()
    this.offers.set(task.id, { task, start, close })
    return done.promise
  }

  read(task: LocalTask) {
    const offer = this.offers.get(task.id)
    return offer?.task === task && task.status === 'completed' ? offer.start() : null
  }

  cancelWhere(test: (task: LocalTask) => boolean) {
    for (const entry of this.offers.values()) if (test(entry.task)) entry.close()
  }
}
