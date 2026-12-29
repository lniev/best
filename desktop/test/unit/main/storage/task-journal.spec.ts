import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import type { LocalTask } from '@best/contracts'
import { TaskJournal } from '../../../../src/main/storage/task-journal'

function task(): LocalTask {
  return {
    id: randomUUID(),
    conversationId: randomUUID(),
    projectId: randomUUID(),
    modelId: 'default',
    agentId: 'codex',
    prompt: '工作',
    createdAt: 1,
    status: 'running',
    events: [],
    changes: [],
  }
}

it('bounds subagent metadata and keeps the answer tail as a new event', () => {
  const journal = new TaskJournal()
  const row = task()
  expect(journal.append(row, 'answer', '开场')).toMatchObject({ from: 0, event: { text: '开场' } })

  for (let i = 0; i < 40; i++) {
    const change = journal.append(row, 'progress', '子智能体', {
      id: `t${i}`,
      action: 'tool',
      state: 'completed',
      subagent: { key: `tool-${i}`, result: 'x'.repeat(6000), name: `n${i}` },
    })
    expect(change).toBeDefined()
    if (!change || !('event' in change)) throw new Error('expected event change')
    expect(change).toMatchObject({ from: 0, event: { kind: 'progress' } })
  }

  const subagents = row.events.flatMap(e => (e.activity?.subagent ? [e.activity.subagent] : []))
  expect(row.events.filter(e => e.kind === 'progress')).toHaveLength(40)
  expect(new Set(subagents.map(s => s.key)).size).toBe(40)
  expect(subagents[0]).toMatchObject({ key: 'tool-0', name: 'n0' })
  expect(subagents[0].result).toHaveLength(6000)
  const tail = subagents.slice(-5)
  expect(tail.every(s => s.result === undefined && s.name === undefined && s.key.startsWith('tool-'))).toBe(true)
  const results = subagents.reduce((n, s) => n + (s.result?.length ?? 0), 0)
  expect(results).toBeLessThanOrEqual(96 * 1024)

  const closing = journal.append(row, 'answer', '收尾')
  expect(closing).toMatchObject({ from: 0, event: { kind: 'answer', text: '收尾' } })
  expect(row.events.filter(e => e.kind === 'answer').map(e => e.text).join('')).toBe('开场收尾')
})
