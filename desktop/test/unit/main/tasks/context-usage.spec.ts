import { randomUUID } from 'node:crypto'
import type { LocalTask } from '@best/contracts'
import { expect, it } from 'vitest'
import { TaskJournal } from '../../../../src/main/storage/task-journal'
import {
  invalidateWindow,
  needsCompaction,
  outputBaseline,
  recordOutputRate,
  updateUsage,
} from '../../../../src/main/tasks/context-usage'

function task(): LocalTask {
  return {
    id: randomUUID(),
    conversationId: 'conv',
    projectId: 'project',
    agentId: 'codex',
    modelId: 'default',
    prompt: '问题',
    createdAt: 0,
    status: 'completed',
    changes: [],
    events: [{ seq: 1, kind: 'progress', text: '已发送', activity: { id: 't', action: 'dispatch', state: 'completed' } }],
  }
}

it('computes Codex per-turn rates from continuous output counters, including the first turn', () => {
  const first = task()
  updateUsage(first, { input: 90, output: 40, total: 130 })
  recordOutputRate(first, outputBaseline(first, [first]), 2000)
  expect(first.usage?.tokensPerSecond).toBe(20)
  const second = task()
  const baseline = outputBaseline(second, [first, second], 'thread')
  updateUsage(second, { input: 100, output: 65, total: 165 })
  recordOutputRate(second, baseline, 500)
  expect(second.usage?.tokensPerSecond).toBe(50)
  updateUsage(second, { used: 50, window: 120 })
  recordOutputRate(second, baseline, 1000)
  expect(second.usage).toMatchObject({ tokensPerSecond: 25, used: 50, total: 165 })
  expect(outputBaseline(second, [first, task(), second], 'thread')).toBeUndefined()
  expect(outputBaseline(second, [{ ...first, compact: true }, second], 'thread')).toBeUndefined()
  expect(outputBaseline(second, [{ ...first, status: 'failed' }, second], 'thread')).toBeUndefined()
  recordOutputRate(second, 70, 1000)
  expect(second.usage?.tokensPerSecond).toBeUndefined()
})

it('keeps the previous valid reading on malformed telemetry and never derives a speed from a window', () => {
  const row = task()
  updateUsage(row, { used: 96, window: 100 })
  expect(updateUsage(row, { input: 100 })).toBeUndefined()
  expect(updateUsage(row, { used: 94, window: 0 })).toBeUndefined()
  recordOutputRate(row, 0, 1100)
  expect(row.usage).toEqual({ used: 96, window: 100 })
  invalidateWindow(row)
  expect(row.usage).toBeUndefined()
  updateUsage(row, { input: 10, output: 5, total: 15, used: 15, window: 100, tokensPerSecond: 2 })
  invalidateWindow(row)
  expect(row.usage).toEqual({ input: 10, output: 5, total: 15 })
})

it('diffs Kimi session counters only across adjacent confirmed turns on the same model and native thread', () => {
  const first = { ...task(), agentId: 'kimi' as const }
  const second = { ...task(), agentId: 'kimi' as const }
  updateUsage(first, { input: 90, output: 10, total: 100, scope: 'session' })
  recordOutputRate(first, outputBaseline(first, [first]), 500)
  expect(first.usage?.tokensPerSecond).toBe(20)
  const baseline = outputBaseline(second, [first, second], 'kimi-thread')
  expect(baseline).toBe(10)
  updateUsage(second, { input: 130, output: 25, total: 155, scope: 'session' })
  updateUsage(second, { used: 90, window: 100 })
  recordOutputRate(second, baseline, 1500)
  expect(second.usage).toMatchObject({ tokensPerSecond: 10, scope: 'session', used: 90 })
  for (const gap of [
    task(), { ...first, status: 'failed' as const }, { ...first, compact: true }, { ...first, modelId: 'other' },
    { ...first, usage: { used: 2, window: 100 } },
    { ...first, usage: { input: 99, output: 12, total: 111 } },
    { ...first, usage: { input: 99, output: 12, total: 111, scope: 'turn' as const } },
  ]) expect(outputBaseline(second, [first, gap, second], 'kimi-thread')).toBeUndefined()
  expect(outputBaseline(second, [second], 'kimi-thread')).toBeUndefined()
  updateUsage(second, { input: 3, output: 1, total: 4, scope: 'session' })
  recordOutputRate(second, baseline, 500)
  expect(second.usage?.tokensPerSecond).toBeUndefined()
})

it('starts a fresh compaction cycle after a conversation moves to another directory', () => {
  const old = { ...task(), relocated: true as const, usage: { used: 95, window: 100 } }
  expect(needsCompaction(old, [old])).toBe(false)
  const previous = { ...old, id: randomUUID(), compact: true }
  const next = { ...task(), usage: { used: 90, window: 100 } }
  expect(needsCompaction(next, [old, previous, next])).toBe(true)
  const current = { ...task(), compact: true }
  expect(needsCompaction(next, [old, previous, current, next])).toBe(false)
})

it('retains a Kimi completion carrying token counts after the event budget fills', () => {
  const row = { ...task(), agentId: 'kimi' as const }
  const journal = new TaskJournal()
  for (let i = 0; i < 3; i++) journal.append(row, 'output', 'z'.repeat(65536))
  const activity = { id: 'ac1', state: 'completed', action: 'compact' } as const
  expect(journal.append(row, 'compact', '上下文已压缩 · 13,868 → 25,641 Token', activity)).toBeDefined()
  expect(journal.append(row, 'compact', '上下文已压缩', activity)).toBeUndefined()
  const next = { ...task(), agentId: 'kimi' as const, usage: { used: 91, window: 100 } }
  expect(needsCompaction(next, [row, next])).toBe(false)
  expect(needsCompaction(next, [{ ...row, agentId: 'codex' }, next])).toBe(true)
})

it('retains a compaction boundary after the log fills and ignores another high reading on that turn', () => {
  const row = task()
  const journal = new TaskJournal()
  for (let n = 0; n < 3; n++) journal.append(row, 'output', 'x'.repeat(65536))
  expect(journal.append(row, 'answer', 'after output')).toMatchObject({ event: { text: 'after output' } })
  journal.append(row, 'answer', 'x'.repeat(65536))
  expect(journal.append(row, 'answer', 'truncated')).toBeUndefined()
  expect(journal.append(row, 'compact', '上下文已压缩')).toBeDefined()
  expect(journal.append(row, 'compact', '上下文已压缩')).toBeUndefined()
  updateUsage(row, { used: 91, window: 100 })
  expect(needsCompaction(row, [row])).toBe(false)
  const next = { ...task(), usage: { used: 95, window: 100 } }
  expect(needsCompaction(next, [row, next])).toBe(false)
  expect(needsCompaction(next, [{ ...row, conversationId: 'other' }, next])).toBe(true)
})
