import {
  AUTO_COMPACT_PERCENT,
  localAgentUsageSchema,
  type LocalAgentInfo,
  type LocalAgentUsage,
  type LocalTask,
} from '@best/contracts'

// Orca's kimi-acp-launch-spec.ts opts Kimi in explicitly. Other ACP peers may
// report a native compaction without supporting a client-initiated command.
export function supportsCompaction(agent: Pick<LocalAgentInfo, 'id' | 'resume'>) {
  return agent.resume && (agent.id === 'codex' || agent.id === 'kimi')
}

export function completedCompaction(text: string, activity?: LocalTask['events'][number]['activity']) {
  return activity
    ? activity.action === 'compact' && activity.state === 'completed'
    : text === '上下文已压缩' || text === '压缩完成'
}

function atLimit(usage?: LocalAgentUsage) {
  if (usage?.estimated || usage?.used === undefined || !usage.window) return undefined
  // Round only for display. 89.99% must not trigger a maintenance turn.
  return usage.used / usage.window >= AUTO_COMPACT_PERCENT / 100
}

function compacted(task: LocalTask) {
  return task.compact || task.events.some((event) => event.kind === 'compact')
}

export function needsCompaction(task: LocalTask, history: Iterable<LocalTask>) {
  if (task.relocated || task.status !== 'completed' || !atLimit(task.usage) || compacted(task)) return false
  // A successful, failed or cancelled attempt disarms this thread until a
  // fresh reading falls below the threshold. History also covers restarts.
  for (const prior of Array.from(history).reverse()) {
    if (prior === task || prior.relocated || prior.projectId !== task.projectId ||
      prior.conversationId !== task.conversationId || prior.agentId !== task.agentId)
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
  delete usage.speedSource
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

// Only diff continuous, session-scoped counters. Kimi can also send plain
// window readings and per-turn counts; neither is a running output total.
export function outputBaseline(task: LocalTask, rows: LocalTask[], nativeId?: string) {
  if (task.compact || (task.agentId !== 'codex' && task.agentId !== 'kimi')) return
  if (!nativeId) return 0
  const current = rows.indexOf(task)
  const kimi = task.agentId === 'kimi'
  const previous = rows.findLast((row, i) =>
    (current === -1 || i < current) && row.id !== task.id &&
    row.projectId === task.projectId && row.conversationId === task.conversationId &&
    (kimi || (row.agentId === task.agentId && row.events.some(e => e.activity?.action === 'dispatch'))),
  )
  if (previous?.status !== 'completed' || compacted(previous) || previous.usage?.scope === 'turn') return
  if (kimi && (previous.agentId !== task.agentId || previous.modelId !== task.modelId ||
    previous.usage?.scope !== 'session' || previous.usage.estimated)) return
  return previous.usage?.output
}

export function recordOutputRate(task: LocalTask, baseline: number | undefined, elapsedMs: number) {
  const usage = task.usage
  if (baseline === undefined || usage?.output === undefined || usage.scope === 'turn') return
  // The adapter can measure this exact prompt on either side of session/resume.
  // Prefer that to a delta against an older, potentially discontinuous snapshot.
  if (task.agentId === 'kimi' && (usage.scope !== 'session' || usage.estimated ||
    usage.tokensPerSecond !== undefined)) return
  const output = usage.output - baseline
  // elapsedMs is the active request time, excluding tools and approvals.
  if (output > 0 && elapsedMs >= 1 && !compacted(task)) {
    usage.tokensPerSecond = (output * 1000) / elapsedMs
    usage.speedSource = 'api'
  } else {
    delete usage.tokensPerSecond
    delete usage.speedSource
  }
}
