import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import type { LocalStreamChange, LocalTask } from '@best/contracts'
import { StreamUpdates } from '../../../../src/main/tasks/stream-updates'
import { TaskJournal } from '../../../../src/main/storage/task-journal'

const ids = {
  task: randomUUID(),
  project: randomUUID(),
  conversation: randomUUID(),
}

function task(): LocalTask {
  return {
    id: ids.task,
    conversationId: ids.conversation,
    projectId: ids.project,
    modelId: 'default',
    agentId: 'codex',
    prompt: '工作',
    createdAt: 1,
    status: 'running',
    events: [],
    changes: [],
  }
}

function frame(taskId: string, seq: number, text: string, from = 0): LocalStreamChange {
  return { taskId, from, event: { seq, kind: 'output', text } }
}

it('serves any suffix of contiguous revisions and drops cached frames for gaps', () => {
  const updates = new StreamUpdates()
  const frames = [frame(ids.task, 1, 'a'), frame(ids.task, 1, 'b', 1), frame(ids.task, 1, 'c', 2)]
  frames.forEach((change, i) => updates.record(i + 1, change))

  expect(updates.read(1, 0, 3)?.changes).toEqual(frames)
  expect(updates.read(1, 1, 3)?.changes).toEqual(frames.slice(1))
  expect(updates.read(1, 2, 3)?.changes).toEqual(frames.slice(2))
  expect(updates.read(1, 3, 3)?.changes).toEqual([])

  // Revisions that are not the newest, or a base before the retained window, are refused.
  expect(updates.read(1, 0, 2)).toBeUndefined()
  expect(updates.read(1, 4, 4)).toBeUndefined()
  expect(updates.read(1, -1, 3)).toBeUndefined()
  expect(updates.read(1, 1.5, 3)).toBeUndefined()

  // A contiguous run continues to serve any suffix from its base.
  updates.record(4, frames[0])
  updates.record(5, frames[1])
  updates.record(6, frames[2])
  expect(updates.read(1, 3, 6)?.changes).toEqual(frames)
  expect(updates.read(1, 5, 6)?.changes).toEqual([frames[2]])

  // A gap empties the cache; the first frame after it is served from the gap's
  // base, while a base before the gap must fall back to a snapshot.
  updates.record(8, frames[0])
  expect(updates.read(1, 7, 8)?.changes).toEqual([frames[0]])
  expect(updates.read(1, 6, 8)).toBeUndefined()

  // A non-incremental change (undefined) invalidates the cache at its revision.
  updates.record(9, undefined)
  expect(updates.read(1, 0, 9)).toBeUndefined()
  expect(updates.read(1, 8, 9)).toBeUndefined()
  expect(updates.read(1, 9, 9)?.changes).toEqual([])

  // Contiguous changes recorded after the invalidation are served from the new base.
  updates.record(10, frames[0])
  updates.record(11, frames[1])
  expect(updates.read(1, 9, 11)?.changes).toEqual([frames[0], frames[1]])
  expect(updates.read(1, 10, 11)?.changes).toEqual([frames[1]])
})

it('falls back to a snapshot when the retained window is exceeded', () => {
  const updates = new StreamUpdates()
  for (let i = 1; i <= 300; i++) updates.record(i, frame(ids.task, 1, 'x'))
  expect(updates.read(1, 0, 300)).toBeUndefined()
  expect(updates.read(1, 43, 300)).toBeUndefined()
  expect(updates.read(1, 44, 300)?.changes).toHaveLength(256)

  const big = new StreamUpdates()
  const chunk = 'y'.repeat(65536)
  const bigFrames = Array.from({ length: 5 }, (_, i) =>
    frame(ids.task, 1, chunk, i * chunk.length),
  )
  bigFrames.forEach((change, i) => big.record(i + 1, change))
  // 5 * 65536 exceeds 256Ki, so the oldest frame is evicted; 4 frames remain.
  expect(big.read(1, 0, 5)).toBeUndefined()
  expect(big.read(1, 1, 5)?.changes).toEqual(bigFrames.slice(1))
  expect(big.read(1, 2, 5)?.changes).toEqual(bigFrames.slice(2))
})

it('detaches buffered frames from later task mutations', () => {
  const journal = new TaskJournal()
  const row = task()
  const activity = { id: 'a', action: 'tool' as const, state: 'running' as const }
  journal.append(row, 'output', 'hello', activity)
  const updates = new StreamUpdates()
  const change = journal.append(row, 'output', ' world', activity)
  updates.record(1, change)
  const batch = updates.read(1, 0, 1)!
  const buffered = batch.changes[0]!
  expect(change).toMatchObject({ from: 5 })
  expect('event' in buffered && buffered.event.text).toBe(' world')
  if (!('event' in buffered) || !buffered.event.activity) {
    throw new Error('expected event frame with activity')
  }
  const bufferedActivity = buffered.event.activity

  // Later appends mutate the live task row and its activity in place; the
  // buffered frame must keep the values it captured.
  row.events[0]!.activity!.state = 'completed'
  journal.append(row, 'output', '!', activity)
  expect(row.events[0]!.text).toBe('hello world!')
  expect(row.events[0]!.activity?.state).toBe('completed')
  expect('event' in buffered && buffered.event.text).toBe(' world')
  expect(bufferedActivity.state).toBe('running')
})

it('journals a new row for a new event and appended slices for continuations', () => {
  const journal = new TaskJournal()
  const row = task()
  const activity = { id: 'a', action: 'tool' as const, state: 'running' as const }

  const first = journal.append(row, 'answer', 'abc', activity)
  expect(first).toMatchObject({ taskId: ids.task, from: 0 })
  expect('event' in first! && first.event.text).toBe('abc')
  expect(row.events).toHaveLength(1)

  const second = journal.append(row, 'answer', 'def', activity)
  expect(second).toMatchObject({ taskId: ids.task, from: 3 })
  if (!('event' in second!)) throw new Error('expected event frame')
  expect(second.event.seq).toBe(1)
  expect(second.event.text).toBe('def')
  expect(second.event.activity).toEqual(activity)
  expect(second.event.activity).not.toBe(row.events[0]!.activity)
  expect(row.events).toHaveLength(1)
  expect(row.events[0]!.text).toBe('abcdef')

  // A different activity or kind starts a new journal row.
  const next = journal.append(row, 'answer', 'ghi', { ...activity, id: 'b' })
  expect(next).toMatchObject({ taskId: ids.task, from: 0 })
  if (!('event' in next!)) throw new Error('expected event frame')
  expect(next.event.seq).toBe(2)
  expect(row.events).toHaveLength(2)
})
