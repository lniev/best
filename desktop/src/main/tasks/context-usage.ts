import { AUTO_COMPACT_PERCENT, localAgentUsageSchema, type LocalAgentUsage, type LocalTask } from '@best/contracts'

function atLimit(usage?: LocalAgentUsage) {
  if (usage?.estimated || usage?.used === undefined || !usage.window) return undefined
  // Round only for display. 89.99% must not trigger a maintenance turn.
  return usage.used / usage.window >= AUTO_COMPACT_PERCENT / 100
}

function compacted(task: LocalTask) {
  return task.compact || task.events.some((event) => event.kind === 'compact')
}

export function needsCompaction(task: LocalTask, history: Iterable<LocalTask>) {
  if (task.status !== 'completed' || !atLimit(task.usage) || compacted(task)) return false
  // A successful, failed or cancelled attempt disarms this thread until a
  // fresh reading falls below the threshold. History also covers restarts.
  for (const prior of Array.from(history).reverse()) {
    if (prior === task || prior.conversationId !== task.conversationId || prior.agentId !== task.agentId)
      continue
    if (prior.status === 'completed' && atLimit(prior.usage) === false) return true
    if (compacted(prior)) return false
  }
  return true
}

export function invalidateWindow(task: LocalTask) {
  const usage = task.usage
  if (!usage) return
  if (usage.total === undefined) {
    delete task.usage
    return
  }
  delete usage.window
  delete usage.used
  delete usage.estimated
  delete usage.tokensPerSecond
}

/** Merge independent window and consumption reports only within this turn. */
export function updateUsage(task: LocalTask, value: LocalAgentUsage) {
  const incoming = localAgentUsageSchema.safeParse(value).data
  if (!incoming) return
  const old = task.usage
  if (old && incoming.total === undefined) {
    task.usage = { ...old, used: incoming.used, window: incoming.window, estimated: incoming.estimated }
  } else {
    if (old?.window && incoming.used === undefined && incoming.window === undefined) {
      incoming.used = old.used
      incoming.window = old.window
      incoming.estimated = old.estimated
    }
    task.usage = incoming
  }
  return task.usage
}

// Codex reports a running thread total. A missing readout on the immediately
// preceding dispatch makes a per-turn delta ambiguous; never skip over it.
export function outputBaseline(task: LocalTask, rows: LocalTask[], nativeId?: string) {
  if (task.agentId !== 'codex' || task.compact) return
  if (!nativeId) return 0
  const previous = rows.findLast(
    (row) => row !== task && row.events.some((e) => e.activity?.action === 'dispatch'),
  )
  if (previous?.status === 'completed' && !compacted(previous) && previous.usage?.scope !== 'turn')
    return previous.usage?.output
}

export function recordOutputRate(task: LocalTask, baseline: number | undefined, elapsedMs: number) {
  const usage = task.usage
  if (baseline === undefined || usage?.output === undefined || usage.scope === 'turn') return
  const output = usage.output - baseline
  // Include model startup and tool waits in the turn average, never queue time.
  if (output > 0 && elapsedMs >= 1 && !compacted(task))
    usage.tokensPerSecond = (output * 1000) / elapsedMs
  else delete usage.tokensPerSecond
}
