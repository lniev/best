import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { LocalTask } from '@best/contracts'
import { branchHistory, makeBranch, validateBranches } from '../../../../src/main/tasks/conversation-branches'
import { parentQuery } from '../../../../src/main/tasks/parent-context'
import { TurnMemories } from '../../../../src/main/tasks/turn-memory'

const PROJECT = 'proj-1'
const ANSI = 'NOLEAK'

function task(conversationId: string, prompt: string, answer: string): LocalTask {
  return {
    id: randomUUID(),
    projectId: PROJECT,
    agentId: 'codex',
    conversationId,
    createdAt: 1,
    modelId: 'default',
    prompt,
    events: [
      { seq: 1, kind: 'output', text: ANSI },
      { seq: 2, kind: 'answer', text: answer },
    ],
    changes: [],
    status: 'completed',
  }
}

function forkCommand(parentConversationId: string, throughTaskId: string, kind: 'side' | 'branch') {
  return {
    op: 'forkConversation' as const,
    id: randomUUID(),
    parentConversationId,
    projectId: PROJECT,
    agentId: 'codex' as const,
    kind,
    throughTaskId,
  }
}

describe('conversation branches', () => {
  it('branches from image-only replies and restricts memory and readback to the selected parent cutoff', () => {
    const a = task('root', '绘制按钮', '生成中')
    a.events.push(
      { seq: 3, kind: 'steer', text: '保留图标' },
      { seq: 4, kind: 'answer', text: '已完成' },
    )
    const picture = task('root', '再做一个', '')
    picture.events = [{ seq: 1, kind: 'progress', text: '已生成图片', executionImageIds: [randomUUID()] }]
    const later = task('root', '未来问题', '未来答复')
    const rows = [a, picture, later]
    const side = makeBranch([a, picture], [], forkCommand('root', picture.id, 'side'))
    const history = branchHistory(rows, [side], side.id)
    expect(history).toEqual([a, picture])
    const memories = new TurnMemories()
    for (const item of rows) memories.record(item)
    const summary = parentQuery(side, history, rows, { op: 'summary' }, memories)
    expect(summary).toContain('保留图标')
    expect(summary).not.toContain('未来')
    expect(summary).not.toContain(ANSI)
    const read = JSON.parse(parentQuery(side, history, rows, { op: 'read' }, memories))
    expect(read.text).toContain('答：生成中\n补充：保留图标\n答：已完成')
    expect(read.text).not.toContain('未来')
  })

  it('creates branch/side/grandchild and rejects forged cutoffs', () => {
    const a1 = task('root', 'p1', 'a1')
    const a2 = task('root', 'p2', 'a2')
    const rootTasks = [a1, a2]

    const branch = makeBranch(rootTasks, [], forkCommand('root', a1.id, 'branch'))
    expect(branchHistory(rootTasks, [branch], branch.id)).toEqual([a1])

    const side = makeBranch(rootTasks, [branch], forkCommand('root', a2.id, 'side'))
    expect(branchHistory(rootTasks, [branch, side], side.id)).toEqual([a1, a2])

    const s1 = task(side.id, 's', 's1')
    const sideTasks = [...rootTasks, s1]
    expect(branchHistory(sideTasks, [branch, side], side.id)).toEqual([a1, a2])

    const grandchild = makeBranch(sideTasks, [branch, side], forkCommand(side.id, s1.id, 'branch'))
    expect(branchHistory(sideTasks, [branch, side, grandchild], grandchild.id)).toEqual([a1, a2, s1])

    const a3 = task('root', 'p3', 'a3')
    const rootUpdated = [...sideTasks, a3]
    const syncedSide = { ...side, throughTaskId: a3.id }
    expect(branchHistory(rootUpdated, [branch, syncedSide, grandchild], grandchild.id)).toEqual([a1, a2, s1])

    expect(() =>
      makeBranch(rootUpdated, [branch, syncedSide, grandchild], {
        ...forkCommand('root', a2.id, 'branch'),
        projectId: 'other',
      }),
    ).toThrow()
    expect(() =>
      makeBranch(rootUpdated, [branch, syncedSide, grandchild], forkCommand('side', a3.id, 'branch')),
    ).toThrow()
    expect(() =>
      makeBranch(rootUpdated, [branch, syncedSide, grandchild], forkCommand('root', randomUUID(), 'branch')),
    ).toThrow()

    const loop = { ...grandchild, parentConversationId: grandchild.id, throughTaskId: s1.id }
    expect(() => validateBranches([...rootUpdated], [branch, syncedSide, loop])).toThrow()
  })

  it('paginates read, search and status via parentQuery', () => {
    const longAnswer = '🔥'.repeat(4000) + 'KEYWORD' + '文字'.repeat(3000)
    const a1 = task('root', 'question KEYWORD?', longAnswer)
    const a2 = task('root', 'p2', 'a2')
    const rootTasks = [a1, a2]

    const side = makeBranch(rootTasks, [], forkCommand('root', a2.id, 'side'))
    let offset: number | undefined = 0
    let text = ''
    while (offset !== undefined) {
      const raw = parentQuery(side, [a1, a2], rootTasks, { op: 'read', offset })
      const parsed = JSON.parse(raw) as { op: 'read'; text: string; nextOffset?: number }
      text += parsed.text
      offset = parsed.nextOffset
    }
    expect(text).toContain('question KEYWORD?')
    expect(text).toContain(longAnswer.slice(-20))
    expect(text).not.toContain(ANSI)

    const searched = JSON.parse(parentQuery(side, [a1, a2], rootTasks, { op: 'search', query: 'KEYWORD' })) as {
      hits: unknown[]
    }
    expect(searched.hits.length).toBeGreaterThan(0)

    const a3 = task('root', 'p3', 'a3')
    const status = JSON.parse(parentQuery(side, [a1, a2], [...rootTasks, a3], { op: 'status' })) as {
      hasNewAnswer: boolean
    }
    expect(status.hasNewAnswer).toBe(true)
  })
})
