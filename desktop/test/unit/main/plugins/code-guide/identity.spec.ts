import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { guideOverviewSchema } from '@best/contracts'
import type { CodeGuide, GuideLearningRequest, LocalTask } from '@best/contracts'
import type { StoredKnowledge } from '../../../../../src/main/storage/persistence'
import { editConcepts } from '../../../../../src/main/plugins/code-guide/identity'
import {
  defaultGuideSettings,
  isMastered,
  knowledgeOverview,
  rateKnowledge,
} from '../../../../../src/main/plugins/code-guide/knowledge'
import {
  loadMastery,
  masteryKey,
  savedMastery,
  stepConceptId,
  type Mastery,
} from '../../../../../src/main/plugins/code-guide/mastery'

const now = 1_900_000_000_000
const idA = 'a'.repeat(64)
const idB = 'b'.repeat(64)
const PRIVATE = 'PRIVATE_SECRET_CODE_ANSWER'

type StepInput = Partial<CodeGuide['steps'][number]> & {
  concept?: string
  path?: string
  title?: string
}

function conceptStep(input: StepInput): CodeGuide['steps'][number] {
  const { concept, path, title, ...rest } = input
  return {
    title: title ?? '步骤',
    summary: '说明',
    files: [
      {
        path: path ?? 'src/x.ts',
        startLine: 10,
        code: PRIVATE,
        notes: [{ line: 10, title: '笔记', body: PRIVATE }],
      },
    ],
    ...(concept !== undefined && {
      lesson: {
        concept,
        explanation: PRIVATE,
        predict: PRIVATE,
        answer: PRIVATE,
        challenge: PRIVATE,
        solution: PRIVATE,
        file: 1,
        note: 1,
      },
    }),
    ...rest,
  }
}

function guideOf(steps: StepInput[], extra: Partial<CodeGuide> = {}): CodeGuide {
  return {
    id: randomUUID(),
    title: '导读',
    automatic: false,
    steps: steps.map(conceptStep),
    ...(extra.progress && { progress: extra.progress }),
    ...(extra.reviews && { reviews: extra.reviews }),
  }
}

function taskOf(projectId: string, codeGuides: CodeGuide[], createdAt = now): LocalTask {
  return {
    id: randomUUID(),
    projectId,
    conversationId: randomUUID(),
    agentId: 'codex',
    modelId: 'default',
    createdAt,
    events: [],
    changes: [],
    status: 'completed',
    prompt: PRIVATE,
    codeGuides,
  }
}

function rate(
  tasks: LocalTask[],
  target: LocalTask,
  step: number,
  grade: 'again' | 'hard' | 'good' | 'easy',
  at: number,
  memory?: Mastery,
): number {
  const guide = target.codeGuides![0]
  const key = stepConceptId(guide.steps[step])
  const saved: StoredKnowledge[] = savedMastery(memory ?? new Map())
  const expectedReview = loadMastery(tasks, saved).get(key)?.review?.last_review ?? 0
  rateKnowledge(
    tasks,
    {
      op: 'rate',
      projectId: target.projectId,
      conversationId: target.conversationId,
      taskId: target.id,
      guideId: guide.id,
      step,
      grade,
      expectedReview,
    },
    at,
    memory,
  )
  return target.codeGuides![0].reviews?.find((item) => item.step === step)?.last_review ?? 0
}

function mergeReq(projectId: string, from: string, into: string, fromCount: number, intoCount: number) {
  return { op: 'merge' as const, projectId, from, into, fromCount, intoCount }
}

function splitReq(
  projectId: string,
  source: LocalTask,
  step: number,
  overrides: Partial<Extract<GuideLearningRequest, { op: 'split' }>> = {},
): Extract<GuideLearningRequest, { op: 'split' }> {
  const guide = source.codeGuides![0]
  return {
    op: 'split',
    projectId,
    conceptId: stepConceptId(guide.steps[step]),
    taskId: source.id,
    guideId: guide.id,
    conversationId: source.conversationId,
    step,
    name: '新名',
    count: 2,
    ...overrides,
  }
}

describe('code-guide concept identity', () => {
  it('keeps same-named concepts with different ids apart and treats ambiguous mastery as false', () => {
    const projectId = randomUUID()
    const memory = loadMastery([])
    const a = taskOf(projectId, [guideOf([{ concept: '指针', conceptId: idA }])])
    const b = taskOf(projectId, [guideOf([{ concept: '指针', conceptId: idB }])])
    const tasks = [a, b]
    rate(tasks, a, 0, 'good', now, memory)
    expect(a.codeGuides![0].reviews?.[0]?.step).toBe(0)
    expect(b.codeGuides![0].reviews).toBeUndefined()
    expect(memory.has(idA)).toBe(true)
    expect(memory.has(idB)).toBe(false)
    const overview = guideOverviewSchema.parse(
      knowledgeOverview(tasks, projectId, defaultGuideSettings, now + 1, memory),
    )
    expect(overview.topics).toHaveLength(2)
    const byId = (id: string) => overview.topics.find((topic) => topic.conceptId === id)
    expect(byId(idA)).toMatchObject({ status: 'known', reps: 1 })
    expect(byId(idB)).toMatchObject({ status: 'new', reps: 0 })
    expect(isMastered(overview, '指针')).toBe(false)
    expect(overview.topics.filter((topic) => topic.concept === '指针')).toHaveLength(2)
    // 给另一个 ID 正常评分不会串入 A 的记录。
    rate(tasks, b, 0, 'good', now + 2, memory)
    expect(a.codeGuides![0].reviews?.[0]?.reps).toBe(1)
    expect(b.codeGuides![0].reviews?.[0]?.reps).toBe(1)
  })

  it('keeps legacy name-hash progress and merges cross-project ids with safe definitions', () => {
    const projectA = randomUUID()
    const projectB = randomUUID()
    const memory: Mastery = loadMastery([])
    const legacy = taskOf(projectA, [guideOf([{ concept: '旧指针' }])], now - 100)
    expect(stepConceptId(legacy.codeGuides![0].steps[0])).toBe(masteryKey('旧指针'))
    rate([legacy], legacy, 0, 'good', now, memory)
    expect(memory.get(masteryKey('旧指针'))?.known).toBe(true)

    const first = taskOf(
      projectA,
      [
        guideOf([
          {
            concept: '指针甲',
            conceptId: idA,
            definition: {
              description: '说明甲',
              learningGoal: '目标甲',
              category: '基础',
              aliases: ['旧称甲'],
              parents: ['父甲'],
              related: ['相关甲'],
            },
          },
        ]),
      ],
      now + 10,
    )
    const second = taskOf(
      projectA,
      [
        guideOf([
          {
            concept: '指针乙',
            conceptId: idA,
            definition: {
              description: '说明乙',
              learningGoal: '目标乙',
              category: '基础',
              prerequisites: ['前置乙'],
            },
          },
          { concept: '无定义旧版', title: '无定义旧版' },
        ]),
      ],
      now + 20,
    )
    const current = taskOf(
      projectB,
      [
        guideOf([
          {
            concept: '当前指针',
            conceptId: idA,
            path: 'src/current.ts',
            definition: {
              description: '当前说明',
              learningGoal: '当前目标',
              category: '当前',
              parents: ['当前父'],
              related: ['当前相关'],
            },
          },
          { title: '旧版无定义步骤', concept: '无定义旧概念' },
        ]),
      ],
      now + 30,
    )
    const tasks = [first, second, current]
    const overview = guideOverviewSchema.parse(
      knowledgeOverview(tasks, projectB, defaultGuideSettings, now + 40, memory),
    )
    const topic = overview.topics.find((item) => item.conceptId === idA)
    expect(topic).toMatchObject({
      projectId: projectB,
      concept: '当前指针',
      path: 'src/current.ts',
      occurrences: 3,
      definition: {
        description: '当前说明',
        learningGoal: '当前目标',
        category: '当前',
        parents: ['当前父', '父甲'],
        related: ['当前相关', '相关甲'],
        prerequisites: ['前置乙'],
      },
    })
    expect(topic?.definition?.aliases).toEqual(expect.arrayContaining(['指针甲', '指针乙', '旧称甲']))
    expect(topic?.definition?.aliases).not.toContain('当前指针')
    expect(topic?.sources?.map((item) => item.name).sort()).toEqual(['指针乙', '当前指针', '指针甲'].sort())
    expect(topic?.sources?.every((item) => !item.path.includes('secret'))).toBe(true)
    const legacyTopic = overview.topics.find((item) => item.conceptId === masteryKey('无定义旧概念'))
    expect(legacyTopic?.definition).toBeUndefined()
    expect(JSON.stringify(overview)).not.toContain('PRIVATE')
    expect(JSON.stringify(overview)).not.toContain('PRIVATE_SECRET_CODE_ANSWER')
  })

  it('merges manually with the latest review only, survives restore, and splits back without alias leaks', () => {
    const projectId = randomUUID()
    const memory: Mastery = loadMastery([])
    const a = taskOf(
      projectId,
      [
        guideOf([
          {
            concept: '甲概念',
            conceptId: idA,
            definition: {
              description: '甲说明',
              learningGoal: '甲目标',
              category: '基础',
              aliases: ['乙概念'],
            },
          },
        ]),
      ],
      now,
    )
    const b = taskOf(
      projectId,
      [
        guideOf([
          {
            concept: '乙概念',
            conceptId: idB,
            definition: {
              description: '乙说明',
              learningGoal: '乙目标',
              category: '基础',
              aliases: ['甲概念'],
            },
          },
        ]),
      ],
      now + 1,
    )
    const tasks = [a, b]
    const atA = rate(tasks, a, 0, 'good', now + 10, memory)
    const atB = rate(tasks, b, 0, 'hard', now + 20, memory)
    expect(atA).not.toBe(atB)
    const before = knowledgeOverview(tasks, projectId, defaultGuideSettings, now + 30, memory)
    expect(before.topics.find((t) => t.conceptId === idA)).toMatchObject({ reps: 1, status: 'known' })
    expect(before.topics.find((t) => t.conceptId === idB)).toMatchObject({ reps: 1, status: 'learning' })

    editConcepts(tasks, mergeReq(projectId, idA, idB, 1, 1), memory)
    expect(stepConceptId(a.codeGuides![0].steps[0])).toBe(idB)
    expect(stepConceptId(b.codeGuides![0].steps[0])).toBe(idB)
    expect(a.codeGuides![0].steps[0].lesson?.concept).toBe('甲概念')
    expect(b.codeGuides![0].steps[0].canonical).toBe('乙概念')
    expect(a.codeGuides![0].reviews?.[0]?.last_review).toBe(atA)
    expect(b.codeGuides![0].reviews?.[0]?.last_review).toBe(atB)

    const mergedOverview = guideOverviewSchema.parse(
      knowledgeOverview(tasks, projectId, defaultGuideSettings, now + 40, memory),
    )
    const merged = mergedOverview.topics.find((t) => t.conceptId === idB)
    expect(merged).toMatchObject({
      concept: '乙概念',
      occurrences: 2,
      reps: 1,
      reviewedAt: atB,
      sources: expect.arrayContaining([
        expect.objectContaining({ name: '甲概念' }),
        expect.objectContaining({ name: '乙概念' }),
      ]),
    })
    expect(mergedOverview.topics.map((t) => t.conceptId)).toEqual([idB])
    expect(memory.get(idB)?.review?.last_review).toBe(atB)
    expect(memory.get(idB)?.review?.reps).toBe(1)
    expect(memory.has(idA)).toBe(false)

    // 合并后继续正常评分：沿用最新 FSRS 记录，不叠加成 2。
    const advancedAt = rate(tasks, a, 0, 'good', now + 45, memory)
    expect(advancedAt).toBeGreaterThan(atB)
    expect(memory.get(idB)?.review?.last_review).toBe(advancedAt)
    expect(memory.get(idB)?.review?.reps).toBe(2)
    expect(a.codeGuides![0].reviews?.find((item) => item.step === 0)?.reps).toBe(2)
    expect(b.codeGuides![0].reviews?.[0]?.last_review).toBe(atB)

    const restored = loadMastery(tasks, JSON.parse(JSON.stringify(savedMastery(memory))))
    const restoredOverview = guideOverviewSchema.parse(
      knowledgeOverview(tasks, projectId, defaultGuideSettings, now + 41, restored),
    )
    expect(restoredOverview.topics.find((t) => t.conceptId === idB)?.reviewedAt).toBe(advancedAt)
    expect(restoredOverview.topics.find((t) => t.conceptId === idB)?.reps).toBe(2)

    editConcepts(tasks, splitReq(projectId, a, 0, { name: '甲概念', conceptId: idB, count: 2 }), memory)
    const aId = stepConceptId(a.codeGuides![0].steps[0])
    const bId = stepConceptId(b.codeGuides![0].steps[0])
    expect(aId).not.toBe(bId)
    expect(a.codeGuides![0].steps[0].lesson?.concept).toBe('甲概念')
    expect(b.codeGuides![0].steps[0].lesson?.concept).toBe('乙概念')
    expect(a.codeGuides![0].steps[0].separateFrom).toContain(bId)
    expect(b.codeGuides![0].steps[0].separateFrom).toContain(aId)
    expect(stepConceptId(a.codeGuides![0].steps[0])).toBe(aId)
    expect(stepConceptId(b.codeGuides![0].steps[0])).toBe(bId)
    const splitOverview = guideOverviewSchema.parse(
      knowledgeOverview(tasks, projectId, defaultGuideSettings, now + 50, memory),
    )
    expect(splitOverview.topics).toHaveLength(2)
    const aTopic = splitOverview.topics.find((t) => t.conceptId === aId)
    const bTopic = splitOverview.topics.find((t) => t.conceptId === bId)
    expect(aTopic).toMatchObject({ concept: '甲概念', reps: 2, grade: 'good', reviewedAt: advancedAt })
    expect(bTopic).toMatchObject({ concept: '乙概念', reps: 1, grade: 'hard', reviewedAt: atB })
    expect(aTopic?.definition?.aliases ?? []).not.toContain('乙概念')
    expect(bTopic?.definition?.aliases ?? []).not.toContain('甲概念')
    const json = JSON.stringify(splitOverview)
    expect(json).not.toContain('PRIVATE')
  })

  it('does not invent mastery when merging a rated concept with an unrated one and splitting back out', () => {
    const projectId = randomUUID()
    const memory: Mastery = loadMastery([])
    const rated = taskOf(projectId, [guideOf([{ concept: '已评', conceptId: idA }])], now)
    const fresh = taskOf(projectId, [guideOf([{ concept: '未评', conceptId: idB }])], now + 1)
    const tasks = [rated, fresh]
    rate(tasks, rated, 0, 'good', now + 10, memory)
    expect(
      knowledgeOverview(tasks, projectId, defaultGuideSettings, now + 20, memory).topics.map((t) => t.reps),
    ).toEqual([1, 0])

    editConcepts(tasks, mergeReq(projectId, idB, idA, 1, 1), memory)
    const merged = knowledgeOverview(tasks, projectId, defaultGuideSettings, now + 30, memory)
    expect(merged.topics).toHaveLength(1)
    expect(merged.topics[0]).toMatchObject({ conceptId: idA, reps: 1 })
    expect(fresh.codeGuides![0].reviews).toBeUndefined()

    editConcepts(tasks, splitReq(projectId, fresh, 0, { name: '未评', conceptId: idA, count: 2 }), memory)
    const restarted = knowledgeOverview(tasks, projectId, defaultGuideSettings, now + 40, memory)
    expect(restarted.topics).toHaveLength(2)
    const freshId = stepConceptId(fresh.codeGuides![0].steps[0])
    expect(freshId).not.toBe(idA)
    expect(restarted.topics.find((t) => t.conceptId === freshId)).toMatchObject({
      concept: '未评',
      status: 'new',
      reps: 0,
    })
    expect(restarted.topics.find((t) => t.conceptId === idA)).toMatchObject({ status: 'known', reps: 1 })
    expect(fresh.codeGuides![0].steps[0].separateFrom).toContain(idA)
    expect(rated.codeGuides![0].steps[0].separateFrom).toContain(freshId)
  })

  it('rejects stale counts, self merge, forged project, wrong targets and blank names without mutation', () => {
    const projectA = randomUUID()
    const projectB = randomUUID()
    const memory: Mastery = loadMastery([])
    const a = taskOf(projectA, [guideOf([{ concept: '甲', conceptId: idA }])], now)
    const b = taskOf(projectA, [guideOf([{ concept: '乙', conceptId: idB }])], now + 1)
    const outside = taskOf(projectB, [guideOf([{ concept: '丙', conceptId: idB }])], now + 2)
    const tasks = [a, b, outside]
    const snapshot = JSON.stringify(tasks)
    const memoryBefore = JSON.stringify([...memory.entries()])

    for (const bad of [
      mergeReq(projectA, idA, idB, 2, 1),
      mergeReq(projectA, idA, idB, 1, 99),
      mergeReq(projectA, idA, idA, 1, 1),
      mergeReq(randomUUID(), idA, idB, 1, 2),
    ]) {
      expect(() => editConcepts(tasks, bad, memory)).toThrow()
    }
    for (const overrides of [
      { count: 3 },
      { count: 4 },
      { conversationId: randomUUID() },
      { guideId: randomUUID() },
      { taskId: randomUUID() },
      { step: 5 },
      { projectId: randomUUID() },
      { name: '   ' },
      { name: '' },
      { name: 'a\u0007b' },
    ]) {
      expect(() =>
        editConcepts(tasks, splitReq(projectA, b, 0, { conceptId: idB, count: 2, ...overrides }), memory),
      ).toThrow()
    }
    // 项目内没有可拆来源、conceptId 与步骤不符。
    expect(() => editConcepts(tasks, splitReq(projectA, b, 0, { conceptId: idB, count: 3 }), memory)).toThrow()
    expect(() =>
      editConcepts(tasks, splitReq(projectB, outside, 0, { conceptId: idB, count: 3 }), memory),
    ).toThrow()
    expect(JSON.stringify(tasks)).toBe(snapshot)
    expect(JSON.stringify([...memory.entries()])).toBe(memoryBefore)
  })

  it('rolls back including memory and supports multiple steps in the same task and guide', () => {
    const projectId = randomUUID()
    const memory: Mastery = loadMastery([])
    const a = taskOf(
      projectId,
      [
        guideOf([
          { concept: '共享甲', conceptId: idA },
          { concept: '共享乙', conceptId: idA },
        ]),
      ],
      now,
    )
    const b = taskOf(projectId, [guideOf([{ concept: '共享丙', conceptId: idB }])], now + 1)
    const tasks = [a, b]
    rate(tasks, a, 0, 'good', now + 5, memory)
    rate(tasks, a, 1, 'hard', now + 6, memory)
    rate(tasks, b, 0, 'good', now + 7, memory)
    const guidesBefore = JSON.stringify(tasks.map((t) => t.codeGuides))
    const memoryBefore = JSON.stringify([...memory.entries()])

    const rollback = editConcepts(tasks, mergeReq(projectId, idB, idA, 1, 2), memory)
    expect(stepConceptId(a.codeGuides![0].steps[0])).toBe(idA)
    expect(stepConceptId(a.codeGuides![0].steps[1])).toBe(idA)
    expect(stepConceptId(b.codeGuides![0].steps[0])).toBe(idA)
    expect(knowledgeOverview(tasks, projectId, defaultGuideSettings, now + 10, memory).topics).toHaveLength(1)
    rollback()
    expect(JSON.stringify(tasks.map((t) => t.codeGuides))).toBe(guidesBefore)
    expect(JSON.stringify([...memory.entries()])).toBe(memoryBefore)

    // 同一任务同一导读多 step 拆出：只拆指定 step，其它 step 保持 idA。
    const rollbackSplit = editConcepts(
      tasks,
      splitReq(projectId, a, 1, { name: '乙', conceptId: idA, count: 2 }),
      memory,
    )
    const splitId = stepConceptId(a.codeGuides![0].steps[1])
    expect(splitId).not.toBe(idA)
    expect(stepConceptId(a.codeGuides![0].steps[0])).toBe(idA)
    expect(a.codeGuides![0].steps[0].separateFrom).toContain(splitId)
    expect(a.codeGuides![0].steps[1].separateFrom).toContain(idA)
    expect(stepConceptId(b.codeGuides![0].steps[0])).toBe(idB)
    rollbackSplit()
    expect(JSON.stringify(tasks.map((t) => t.codeGuides))).toBe(guidesBefore)
    expect(JSON.stringify([...memory.entries()])).toBe(memoryBefore)
  })

  it('reuses legacy good mastery after restart when a new guide explicitly points to the old name id', () => {
    const projectId = randomUUID()
    const key = masteryKey('哈希映射')
    const legacy = taskOf(projectId, [guideOf([{ concept: '哈希映射' }])], now - 100)
    const legacyMemory: Mastery = loadMastery([])
    rate([legacy], legacy, 0, 'good', now - 50, legacyMemory)
    const memory = loadMastery([legacy], savedMastery(loadMastery([legacy])))
    expect(memory.get(key)?.review?.grade).toBe('good')
    const current = taskOf(projectId, [guideOf([{ concept: '散列表', conceptId: key, match: 'semantic' }])], now)
    const tasks = [current]
    const overview = guideOverviewSchema.parse(
      knowledgeOverview(tasks, projectId, defaultGuideSettings, now + 1, memory),
    )
    const topic = overview.topics.find((t) => t.conceptId === key)
    expect(topic).toMatchObject({
      concept: '散列表',
      status: 'known',
      reps: 1,
      title: '导读',
      path: 'src/x.ts',
    })
    expect(JSON.stringify(overview)).not.toContain('哈希映射')
    expect(topic?.title).not.toContain('哈希映射')
    expect(topic?.path).toBe('src/x.ts')
    rate(tasks, current, 0, 'hard', now + 2, memory)
    expect(memory.get(key)?.review?.reps).toBe(2)
  })

  it('splits only the rated source out of a shared explicit id and restores memory for the new id alone', () => {
    const projectA = randomUUID()
    const projectB = randomUUID()
    const memory: Mastery = loadMastery([])
    const a = taskOf(projectA, [guideOf([{ concept: '共享概念', conceptId: idA }])], now)
    const b = taskOf(projectB, [guideOf([{ concept: '共享概念', conceptId: idA }])], now + 1)
    const tasks = [a, b]
    rate(tasks, b, 0, 'easy', now + 5, memory)
    editConcepts(tasks, splitReq(projectB, b, 0, { name: '共享概念', count: 2 }), memory)
    const newId = stepConceptId(b.codeGuides![0].steps[0])
    expect(newId).not.toBe(idA)
    expect(a.codeGuides![0].steps[0].separateFrom).toContain(newId)
    expect(b.codeGuides![0].steps[0].separateFrom).toContain(idA)
    const restored = loadMastery(tasks, JSON.parse(JSON.stringify(savedMastery(memory))))
    const overview = guideOverviewSchema.parse(
      knowledgeOverview(tasks, projectA, defaultGuideSettings, now + 10, restored),
    )
    expect(overview.topics.find((t) => t.conceptId === idA)).not.toMatchObject({ status: 'known' })
    expect(overview.topics.find((t) => t.conceptId === idA)).toMatchObject({ status: 'new' })
    expect(overview.topics.find((t) => t.conceptId === newId)).toMatchObject({ status: 'known', grade: 'easy' })
    expect(overview.topics.find((t) => t.conceptId === newId)?.sources?.length).toBe(1)
    expect(overview.topics.find((t) => t.conceptId === idA)?.separateFrom).toContain(newId)
    expect(overview.topics.find((t) => t.conceptId === newId)?.separateFrom).toContain(idA)
    expect(restored.has(idA)).toBe(false)
    expect(restored.get(newId)?.review).toMatchObject({ grade: 'easy', reps: 1 })
    expect(overview.topics.map((t) => t.conceptId).sort()).toEqual([idA, newId].sort())
  })
})
