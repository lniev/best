import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import type { LocalTask } from '@best/contracts'
import { projectTaskMessages } from '../../../../../src/shared/task-parts'
import { imageResults, withImageReference } from '../../../../../src/renderer/src/agent/image-results'

function turn(events: LocalTask['events'], status: LocalTask['status'] = 'completed'): LocalTask {
  return {
    id: randomUUID(), projectId: randomUUID(), conversationId: randomUUID(), agentId: 'codex',
    status, modelId: 'default', prompt: '生成图片', createdAt: 1, changes: [], events,
  }
}

function render(task: LocalTask) {
  return imageResults(task, projectTaskMessages(task).slice(1))
}

it('puts generated results after text and visualizations without moving ordinary tool screenshots', () => {
  const id = randomUUID(), screenshot = randomUUID()
  const task = turn([
    { seq: 1, kind: 'progress', text: '查看图像', executionImageIds: [screenshot] },
    { seq: 2, kind: 'progress', text: '正在生成图片',
      activity: { id: 'g', action: 'image-generation', state: 'running', startedAt: 1000 } },
    { seq: 3, kind: 'progress', text: '已生成图片', executionImageIds: [id] },
    { seq: 4, kind: 'progress', text: '图片生成完成',
      activity: { id: 'g', action: 'image-generation', state: 'completed', finishedAt: 51896 } },
    { seq: 5, kind: 'answer', text: '正文\uE200visualize\uE202{"path":"demo.html"}\uE201说明' },
  ])
  task.changes = [{ id: randomUUID(), path: 'demo.html', diff: '', undone: false }]
  const [result] = render(task)
  expect(result.content.map(p => p.type)).toEqual(['image', 'markdown', 'visualization', 'markdown'])
  expect(result.content[0]).toMatchObject({ artifactId: screenshot, generated: false })
  expect(result.generation).toMatchObject({ ids: [id], startedAt: 1000, finishedAt: 51896, status: 'completed' })
  expect(result.files.map(f => f.type)).toEqual(['file_changes'])
})

it('keeps independent generations on opposite sides of a steer and retains partial results on cancellation', () => {
  const a = randomUUID(), b = randomUUID()
  const task = turn([
    { seq: 1, kind: 'progress', text: '已生成图片', executionImageIds: [a] },
    { seq: 2, kind: 'steer', text: '再生成四张' },
    { seq: 3, kind: 'progress', text: '正在生成图片',
      activity: { id: 'g', action: 'image-generation', state: 'running', imageCount: 4 } },
    { seq: 4, kind: 'progress', text: '已生成图片', executionImageIds: [b] },
  ], 'running')
  const [first, user, second] = render(task)
  expect(first.generation?.ids).toEqual([a])
  expect(user.generation).toBeUndefined()
  expect(second.generation).toMatchObject({ ids: [b], expected: 4, status: 'running' })
  task.status = 'cancelled'
  expect(render(task)[2].generation).toMatchObject({ ids: [b], status: 'cancelled' })
})

it('adds references to the draft only once within existing attachment limits', () => {
  const data = 'data:image/png;base64,' + 'YQ=='
  const draft = withImageReference([], data)
  expect(draft[0]).toMatchObject({ kind: 'image', data, name: '生成图片-1.png' })
  expect(withImageReference(draft, data)).toBe(draft)
  expect(() => withImageReference([], 'file:///private.png')).toThrow('格式')
  expect(() => withImageReference([], 'data:image/jpeg;base64,' + 'a'.repeat(5600000))).toThrow('4 MiB')
  expect(() => withImageReference(Array(10).fill({ kind: 'file', path: 'a' }), data)).toThrow('10')
})
