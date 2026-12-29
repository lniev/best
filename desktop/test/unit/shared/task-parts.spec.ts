import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { localTaskSchema, type LocalTask } from '@best/contracts'
import { hasTaskAnswer, projectTaskMessages, taskMessages } from '../../../src/shared/task-parts'

function turn(events: LocalTask['events']): LocalTask {
  return {
    id: randomUUID(), projectId: randomUUID(), conversationId: randomUUID(), agentId: 'codex',
    createdAt: 1, status: 'completed', prompt: '问题', modelId: 'default', events, changes: [],
  }
}

it('projects legacy events in order, splits user steers and preserves the first tool event identity', () => {
  const activity = { id: 'edit', action: 'edit', state: 'running' } as const
  const img = randomUUID()
  const task = turn([
    { seq: 1, kind: 'progress', text: '开始', activity: { id: 'dispatch', action: 'dispatch', state: 'completed' } },
    { seq: 2, kind: 'answer', text: '前\ue200visua' },
    { seq: 3, kind: 'answer', text: 'lize\ue202{"path":"/Users/hidden/design.html"}\ue201后' },
    { seq: 4, kind: 'file', text: '编辑组件', activity },
    { seq: 5, kind: 'steer', text: '另外支持暗色' },
    { seq: 6, kind: 'file', text: '完成', activity: { ...activity, state: 'completed' } },
    { seq: 7, kind: 'progress', text: '已生成图片', executionImageIds: [img] },
    { seq: 8, kind: 'answer', text: '说明' },
  ])
  const original = structuredClone(task)
  const messages = taskMessages(task)
  expect(task).toEqual(original)
  expect(messages.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
  expect(messages[1].parts).toMatchObject([
    { type: 'markdown', text: '前' }, { type: 'visualization', name: 'design.html', index: 0 },
    { type: 'markdown', text: '后' }, { type: 'tool', sourceSeq: 4, status: 'completed', toolCallId: 'edit' },
  ])
  expect(messages[2].parts).toMatchObject([{ type: 'markdown', text: '另外支持暗色', sourceSeq: 5 }])
  expect(messages[3].parts).toMatchObject([{ type: 'image', artifactId: img, generated: true }, { type: 'markdown' }])
  expect(JSON.stringify(messages)).not.toContain('/Users/')
  const restored = localTaskSchema.parse({ ...task, partMessages: messages, partsVersion: 1 })
  expect(taskMessages(restored)).toBe(restored.partMessages)
  expect(taskMessages(restored)).toEqual(projectTaskMessages(task))
})

it('bounds malformed previews and distinguishes generated images from inspected images', () => {
  const image = turn([{ seq: 1, kind: 'progress', text: '查看图像', executionImageIds: [randomUUID()] }])
  expect(hasTaskAnswer(image)).toBe(false)
  image.events[0].text = '已生成图片'
  expect(hasTaskAnswer(image)).toBe(true)
  const task = turn([{ seq: 1, kind: 'answer', text: '\ue200visualize\ue202{}\ue201'.repeat(1000) + '结尾' }])
  const result = projectTaskMessages(task)
  expect(result[1].parts.length).toBeLessThan(30)
  expect(result[1].parts.at(-1)).toMatchObject({ text: '结尾' })
})

it('settles unfinished tools and errors when an interrupted task is restored', () => {
  const task = turn([
    { seq: 1, kind: 'progress', text: '处理中', activity: { id: 't', action: 'tool', state: 'running' } },
    { seq: 2, kind: 'error', text: '已停止' },
  ])
  task.status = 'interrupted'
  expect(taskMessages(task)[1].parts).toMatchObject([
    { type: 'tool', status: 'interrupted' },
    { type: 'notice', text: '已停止', level: 'error' },
  ])
})
