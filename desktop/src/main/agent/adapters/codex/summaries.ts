import type { AgentActivity, AgentTurn } from '@best/agent-core'

type Part = { startedAt: number; finishedAt?: number; stream?: AgentActivity }
type Reasoning = { startedAt?: number; current?: number; parts: Map<number, Part> }

function epoch(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000
    ? value
    : undefined
}

// Codex can interleave multiple reasoning items. Only the provider's public
// summary segments enter this tracker. Native identifiers stay in this turn.
export function codexSummaries(turn: AgentTurn) {
  const items = new Map<string, Reasoning>()
  let next = 0
  const localId = () => 'cs' + ++next

  function start(itemId: string, time?: unknown) {
    if (!items.has(itemId))
      items.set(itemId, { startedAt: epoch(time) ?? Date.now(), parts: new Map() })
  }

  function close(part: Part, time: number) {
    part.finishedAt = Math.max(part.startedAt, time)
    if (part.stream)
      turn.emit('progress', '思考完成', { ...part.stream, state: 'completed', finishedAt: part.finishedAt })
  }

  function update(itemId: string, index: unknown, text?: string) {
    const item = items.get(itemId)
    const key = index ?? item?.current ?? 0
    if (typeof key !== 'number' || !Number.isSafeInteger(key) || key < 0) return
    if (item?.current !== undefined && key < item.current) return
    const entry: Reasoning = item ?? { parts: new Map() }
    if (!item) items.set(itemId, entry)
    let part = entry.parts.get(key)
    if (!part) {
      const now = Date.now()
      if (entry.current !== undefined) close(entry.parts.get(entry.current)!, now)
      part = { startedAt: key === 0 ? entry.startedAt ?? now : now }
      entry.parts.set(key, part)
      entry.current = key
    }
    // summaryPartAdded is only a boundary until public text actually arrives.
    if (!text) return
    part.stream ??= { id: localId(), action: 'summary', state: 'running', startedAt: part.startedAt }
    turn.emit('summary', text, part.stream)
  }

  function complete(itemId: string, summary: unknown, startTime?: unknown, endTime?: unknown) {
    const item = items.get(itemId)
    items.delete(itemId)
    const end = epoch(endTime) ?? Date.now()
    if (item?.current !== undefined) close(item.parts.get(item.current)!, end)
    // An unindexed final string may repeat the entire stream. An array can
    // backfill missed segments, so preserve its indexes even across empty rows.
    if (!Array.isArray(summary) && item && [...item.parts.values()].some(part => part.stream)) return
    const lines = Array.isArray(summary) ? summary : [summary]
    for (const [index, text] of lines.entries()) {
      const part = item?.parts.get(index)
      if (part?.stream || typeof text !== 'string' || !text.trim()) continue
      const startedAt = part?.startedAt ?? (lines.length === 1 ? epoch(startTime) ?? item?.startedAt : undefined)
      const finishedAt = part?.finishedAt ?? end
      turn.emit('summary', text, {
        id: localId(), action: 'summary', state: 'completed',
        ...(startedAt !== undefined && startedAt <= finishedAt && { startedAt, finishedAt }),
      })
    }
  }

  return { start, update, complete }
}
