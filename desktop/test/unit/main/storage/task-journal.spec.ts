import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import type { LocalTask } from '@best/contracts'
import type { HostAdapter } from '../../../../src/main/agent/registry'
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

const adapter = (id: 'codex' | 'kimi') =>
  ({ info: { id, available: true, resume: true }, executable: '/bin/' + id }) as unknown as HostAdapter

it('moves a whole tree in place, preserving messages and memory while retiring directory-bound state', () => {
  const journal = new TaskJournal()
  const root = task()
  const from = root.projectId
  const to = randomUUID()
  const otherAgent: LocalTask = { ...task(), projectId: from, conversationId: root.conversationId, agentId: 'kimi' }
  const child = { ...task(), projectId: from }
  const sibling = { ...task(), projectId: from }
  const moved = [root, otherAgent, child]
  for (const row of [...moved, sibling]) {
    journal.insert(row)
    journal.append(row, 'progress', '已派发')
    journal.append(row, 'answer', '采用本机方案。')
    journal.append(row, 'progress', '已生成图片', undefined, [randomUUID()])
    row.status = 'completed'
    journal.record(row, 'index.ts', 'public patch', {
      parent: 'old directory', path: 'index.ts', before: null,
      after: { text: 'after', version: 'old version', mode: 0o600 },
    })
    journal.memories.record(row)
    journal.bind(row.conversationId, row.id, adapter(row.agentId === 'kimi' ? 'kimi' : 'codex'))
    journal.bindCodexTurn(row, randomUUID(), 'old rollout')
  }
  const before = structuredClone(journal.persisted())
  const ids = new Set([root.conversationId, child.conversationId, randomUUID()])
  journal.relocate(ids, from, to)
  const saved = journal.persisted()
  expect(saved.tasks).toEqual(before.tasks.map(row =>
    row.id === sibling.id ? row : { ...row, projectId: to, relocated: true }))
  expect(saved.turnMemories).toEqual(before.turnMemories?.map(memory =>
    memory.taskId === sibling.id ? memory : { ...memory, projectId: to }))
  expect(saved.handles).toEqual(before.handles.filter(handle => handle.conversationId === sibling.conversationId))
  for (const row of moved) {
    expect(journal.tasks.get(row.id)).toBe(row)
    expect(journal.handle(row.conversationId, row.agentId)).toBeUndefined()
    expect(row.changes[0].canUndo).toBe(false)
    expect(journal.afterVersion(row.changes[0])).toBeUndefined()
    expect(() => journal.take(row, row.changes[0].id)).toThrow()
    expect(() => journal.record(row, 'index.ts', null)).toThrow()
  }
  expect(journal.take(sibling).revisions).toHaveLength(1)
  expect(() => journal.bind(root.conversationId, 'late-old-id', adapter('codex'))).toThrow()

  const restored = new TaskJournal({
    ...saved, projects: [], device: { deviceId: randomUUID(), deviceSecret: '0'.repeat(64) },
  })
  const old = restored.tasks.get(root.id)!
  expect(restored.resumeIssue(old, adapter('codex'))).toBeUndefined()
  expect(restored.memories.summarize([old])?.goal).toBe(root.prompt)
  const next = { ...task(), conversationId: root.conversationId, projectId: to }
  restored.insert(next)
  expect(restored.previous(next.conversationId)).toEqual([])
  expect(restored.previousModel(next)).toBeUndefined()
  expect(restored.previousOptions(next)).toBeUndefined()
  restored.bind(next.conversationId, 'new native id', adapter('codex'))
  restored.bindCodexTurn(old, randomUUID(), 'stale path')
  expect(restored.codexHandle(next.conversationId)?.rolloutPath).toBeUndefined()
  const turnId = randomUUID()
  restored.bindCodexTurn(next, turnId, 'new rollout')
  expect(restored.codexHandle(next.conversationId)).toMatchObject({
    nativeId: 'new native id', rolloutPath: 'new rollout', codexTurns: { [next.id]: turnId },
  })
  restored.append(next, 'progress', '已派发')
  restored.append(next, 'answer', '新回答')
  next.status = 'completed'
  const further = { ...task(), projectId: to, conversationId: next.conversationId }
  expect(restored.previousOptions(further)).toBe(next)
  expect(restored.previousModel(further)).toBe(next.modelId)
  expect(restored.previous(next.conversationId).map(m => m.content)).toEqual([next.prompt, '新回答'])
  restored.relocate(ids, to, from)
  expect(restored.handle(next.conversationId, 'codex')).toBeUndefined()
  expect(next).toMatchObject({ projectId: from, relocated: true })
  expect(restored.previous(next.conversationId)).toEqual([])
})

it('rejects a busy, mismatched or retired branch before moving any task or dropping a handle', () => {
  const journal = new TaskJournal()
  const root = task()
  root.status = 'completed'
  const from = root.projectId
  const child = { ...task(), projectId: from }
  journal.insert(root)
  journal.insert(child)
  journal.bind(root.conversationId, 'original native id', adapter('codex'))
  const ids = new Set([root.conversationId, child.conversationId])
  const move = () => journal.relocate(ids, from, randomUUID())
  for (const status of ['queued', 'scheduled', 'running', 'waiting'] as const) {
    child.status = status
    expect(move).toThrow()
  }
  child.status = 'completed'
  child.projectId = randomUUID()
  expect(move).toThrow()
  child.projectId = from
  child.agentId = 'best-local'
  expect(move).toThrow()
  expect(root.projectId).toEqual(from)
  expect(root.relocated).toBeUndefined()
  expect(journal.handle(root.conversationId)).toBe('original native id')
})

it('records the same local subagent timestamp for streaming and replay, without trusting the provider clock', () => {
  const journal = new TaskJournal()
  const row = task()
  journal.tasks.set(row.id, row)
  const input = { key: 'child', recordedAt: 42 }
  const before = Date.now()
  const change = journal.append(row, 'progress', '启动子智能体', {
    id: 's1', action: 'tool', state: 'running', subagent: input,
  })
  const recordedAt = row.events[0].activity?.subagent?.recordedAt
  expect(recordedAt).toBeGreaterThanOrEqual(before)
  expect(recordedAt).toBeLessThanOrEqual(Date.now())
  expect(input.recordedAt).toBe(42)
  expect(change).toMatchObject({ event: { activity: { subagent: { recordedAt } } } })
  expect(journal.persisted().tasks[0].events[0].activity?.subagent?.recordedAt).toBe(recordedAt)
})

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

it('preserves tool completion, notices and streamed answers when a command floods the journal', () => {
  const journal = new TaskJournal()
  const row = task()
  journal.insert(row)
  const command = { id: 'c1', action: 'command', state: 'running' } as const
  journal.append(row, 'answer', '开场')
  journal.append(row, 'command', '检查', command)
  for (let i = 0; i < 17; i++) journal.append(row, 'output', 'x'.repeat(16384), command)
  const before = structuredClone(row.events)
  expect(journal.append(row, 'output', 'more', command)).toBeUndefined()
  expect(journal.append(row, 'progress', '退出码 0', { ...command, state: 'completed' })).toMatchObject({
    from: 0, event: { kind: 'progress', text: '退出码 0' },
  })
  journal.appendNotice(row, '审批已超时')
  expect(journal.append(row, 'answer', '这次')).toMatchObject({ from: 0, event: { text: '这次' } })
  expect(journal.append(row, 'answer', '完成')).toMatchObject({ from: 2, event: { text: '完成' } })
  expect(row.events.slice(0, before.length)).toEqual(before)
  expect(journal.persisted().tasks[0].partMessages?.at(-1)?.parts.slice(-3)).toMatchObject([
    { type: 'tool', status: 'completed' },
    { type: 'notice', text: '审批已超时' },
    { type: 'markdown', text: '这次完成' },
  ])
})

it.each(['rows', 'chars'] as const)('bounds total %s while keeping room for a terminal error and compaction', (limit) => {
  const journal = new TaskJournal()
  const row = task()
  const text = limit === 'rows' ? 'x' : 'a'.repeat(65536)
  const total = () => row.events.reduce((n, e) => n + e.text.length, 0)
  const loops = limit === 'rows' ? 2060 : 12
  for (let i = 0; i < loops; i++) journal.append(row, 'command', text)
  for (let i = 0; i < loops; i++) journal.append(row, 'progress', text, { id: 'end', action: 'command', state: 'completed' })
  for (let i = 0; i < loops; i++) journal.append(row, 'steer', text)
  for (let i = 0; i < 64; i++) journal.append(row, 'answer', text, { id: 'a' + i, action: 'tool', state: 'completed' })
  for (let i = 0; i < loops; i++) journal.appendNotice(row, text)
  expect(journal.append(row, 'compact', text, { id: 'compact', action: 'compact', state: 'completed' })).toBeDefined()
  expect(journal.append(row, 'error', text)).toBeDefined()
  expect(journal.append(row, 'error', 'extra')).toBeUndefined()
  expect(row.events.length).toBeLessThanOrEqual(2050)
  expect(total()).toBeLessThanOrEqual(196608)
  expect(limit === 'rows' ? row.events.length : total()).toBe(limit === 'rows' ? 2050 : 196608)
  expect(row.events.every((e, i) => e.seq === i + 1 && e.text.length <= 65536)).toBe(true)
})

it('keeps space for a full user steer even after very long replies and tools', () => {
  const journal = new TaskJournal()
  const row = task()
  journal.insert(row)
  for (let i = 0; i < 5; i++) journal.append(row, 'output', 'x'.repeat(65536))
  for (let i = 0; i < 5; i++) journal.append(row, 'answer', 'a'.repeat(65536))
  const prompt = '追加'.repeat(4000)
  expect(journal.append(row, 'steer', prompt)).toMatchObject({ event: { text: prompt } })
  expect(journal.persisted().tasks[0].partMessages?.at(-1)).toMatchObject({
    role: 'user', parts: [{ type: 'markdown', text: prompt }],
  })
})

it('honors legacy usage without overwriting earlier output or exceeding the last few characters', () => {
  const row = task()
  row.events = [65536, 65536, 65533].map((length, i) => ({ seq: i + 1, kind: 'output', text: 'x'.repeat(length) }))
  const journal = new TaskJournal()
  expect(journal.append(row, 'error', 'x🙂超长错误')).toMatchObject({ from: 0, event: { seq: 4, text: 'x……' } })
  expect(journal.append(row, 'error', 'extra')).toBeUndefined()
  expect(row.events.reduce((n, e) => n + e.text.length, 0)).toBe(196608)
})
