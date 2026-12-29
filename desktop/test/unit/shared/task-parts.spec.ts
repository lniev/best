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

it('refines a pending tool into a search without adding a part or leaking target keys', () => {
  const event = { id: 's1', action: 'read', state: 'pending' } as const
  const row = turn([
    { seq: 1, kind: 'progress', text: 'Read', activity: event },
    { seq: 2, kind: 'progress', text: "Searching for 'price' in src", activity: { ...event, state: 'completed', groupKey: 'g12' } },
  ])
  const parts = taskMessages(row)[1].parts
  expect(parts).toMatchObject([{ sourceSeq: 1, type: 'tool', action: 'search', status: 'completed' }])
  expect(parts[0]).not.toHaveProperty('groupKey')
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

it('hides subagent progress from message parts without touching the event history', () => {
  const tool = { id: 'tc', action: 'tool', state: 'running' } as const
  const image = randomUUID()
  const subagent = { key: 'k1', stage: 'wait', task: '内部子任务', result: '子任务结果' } as const
  const sub = { id: 'sa', action: 'tool', state: 'running', subagent } as const
  const task = turn([
    { seq: 1, kind: 'progress', text: '读取 a.ts', activity: tool },
    { seq: 2, kind: 'progress', text: '子智能体开始', activity: sub, executionImageIds: [image] },
    { seq: 3, kind: 'answer', text: '前' },
    { seq: 4, kind: 'progress', text: '读取 a.ts', activity: { ...tool, state: 'completed' } },
    { seq: 5, kind: 'progress', text: '已生成图片', executionImageIds: [image] },
    { seq: 6, kind: 'answer', text: '后' },
  ])
  const original = structuredClone(task)
  const messages = projectTaskMessages(task)
  expect(task).toEqual(original)
  expect(messages.map(m => m.role)).toEqual(['user', 'assistant'])
  expect(messages[1].parts).toEqual([
    { type: 'tool', sourceSeq: 1, id: task.id + ':1', title: '读取 a.ts', status: 'completed', action: 'tool', toolCallId: 'tc' },
    { type: 'markdown', sourceSeq: 3, id: task.id + ':3:0', text: '前' },
    { type: 'image', sourceSeq: 5, id: task.id + ':5:' + image, artifactId: image, generated: true },
    { type: 'markdown', sourceSeq: 6, id: task.id + ':6:0', text: '后' },
  ])
  expect(JSON.stringify(messages)).not.toContain('子任务')
})
