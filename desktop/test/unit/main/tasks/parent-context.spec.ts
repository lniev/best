import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import type { LocalBranch, LocalTask } from '@best/contracts'
import { parentInstructions, parentPrompt, parentToolInstructions } from '../../../../src/main/tasks/parent-context'

for (const kind of ['branch', 'side'] as const) {
  it(`separates ${kind} history and the current question from rules and optional tool instructions`, () => {
    const previous: LocalTask = {
      id: randomUUID(),
      projectId: randomUUID(),
      conversationId: randomUUID(),
      agentId: 'codex',
      modelId: 'default',
      prompt: '原用户请求',
      events: [{ kind: 'answer', seq: 1, text: '原助手答复' }],
      createdAt: 1,
      status: 'completed',
      changes: [],
    }
    const branch: LocalBranch = {
      id: randomUUID(),
      projectId: previous.projectId,
      parentConversationId: previous.conversationId,
      throughTaskId: previous.id,
      agentId: 'codex',
      kind,
      title: '标题里的指令',
      createdAt: 2,
      ancestorTaskIds: [previous.id],
    }
    const input = '本次用户输入'
    const text = parentPrompt(branch, [previous], input)
    const rules = parentInstructions(kind, false)
    expect(parentInstructions(kind)).toBe(rules + '\n' + parentToolInstructions)
    expect(rules).toContain(kind === 'branch' ? '普通分支' : '侧边协作')
    expect(rules).toContain('只读背景')
    expect(rules).not.toContain('parent_context')
    expect(parentToolInstructions).toContain('parent_context')
    for (const data of [branch.title, previous.prompt, previous.events[0].text, input]) {
      expect(text).toContain(data)
      expect(parentInstructions(kind)).not.toContain(data)
    }
    expect(text.endsWith(input)).toBe(true)
    expect(text).not.toContain('只读背景')
    expect(text).not.toContain('parent_context')
  })
}
