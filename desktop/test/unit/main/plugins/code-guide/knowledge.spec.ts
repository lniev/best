import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { codeGuideSchema, guideOverviewSchema } from '@best/contracts'
import type { CodeGuide, GuideGrade, GuideLearningRequest, LocalTask } from '@best/contracts'
import {
  conceptKey,
  defaultGuideSettings,
  isMastered,
  knowledgeOverview,
  rateKnowledge,
} from '../../../../../src/main/plugins/code-guide/knowledge'
import { loadMastery, masteryKey, type Mastery } from '../../../../../src/main/plugins/code-guide/mastery'

const now = 1_900_000_000_000
const later = now + 86_400_000
const privateCode = Array(12).fill('PRIVATE_CODE').join('\n')

type StepInput = {
  title?: string
  concept?: string
  path?: string
  startLine?: number
  line?: number
  file?: number
  note?: number
}

function guide(steps: StepInput[], extra: Partial<CodeGuide> = {}): CodeGuide {
  return {
    id: randomUUID(),
    title: '导读',
    automatic: false,
    steps: steps.map((step) => ({
      title: step.title ?? '步骤标题',
      summary: '步骤说明',
      files: [
        {
          path: step.path ?? 'src/secret.ts',
          startLine: step.startLine ?? 10,
          code: privateCode,
          notes: [
            { line: step.line ?? 12, title: '笔记标题', body: 'PRIVATE_BODY_ONLY_TITLE' },
            { line: (step.line ?? 12) + 5, title: '其它笔记', body: '其它内容' },
          ],
        },
      ],
      ...(step.concept !== undefined && {
        lesson: {
          concept: step.concept,
          explanation: 'PRIVATE_EXPLANATION',
          predict: 'PRIVATE_PREDICT',
          answer: 'PRIVATE_ANSWER',
          challenge: 'PRIVATE_CHALLENGE',
          solution: 'PRIVATE_SOLUTION',
          file: step.file ?? 1,
          note: step.note ?? 1,
        },
      }),
    })),
    ...(extra.progress && { progress: extra.progress }),
    ...(extra.reviews && { reviews: extra.reviews }),
  }
}

function task(input: Partial<LocalTask> & { codeGuides?: CodeGuide[] } = {}): LocalTask {
  const { codeGuides, ...rest } = input
  return {
    ...rest,
    id: rest.id ?? randomUUID(),
    projectId: rest.projectId ?? randomUUID(),
    conversationId: rest.conversationId ?? randomUUID(),
    agentId: 'codex',
    modelId: 'default',
    createdAt: rest.createdAt ?? now,
    events: [],
    changes: [],
    status: rest.status ?? 'completed',
    prompt: 'PRIVATE',
    codeGuides: codeGuides ?? [],
  }
}

function request(
  target: LocalTask,
  grade: GuideGrade,
  expectedReview = 0,
): Extract<GuideLearningRequest, { op: 'rate' }> {
  return {
    op: 'rate',
    projectId: target.projectId,
    conversationId: target.conversationId,
    taskId: target.id,
    guideId: target.codeGuides![0].id,
    step: 0,
    grade,
    expectedReview,
  }
}

describe('code-guide knowledge', () => {
  it('merges concepts across sessions, prefers lesson.concept, and hides private content', () => {
    const projectId = randomUUID()
    const firstGuide = guide([{ title: 'C++ 指针', concept: 'C++  指针' }, { title: 'C#  属性' }])
    const secondGuide = guide([
      { title: '指针', concept: 'c++ 指针', path: 'src/target.ts', startLine: 30, line: 31, note: 2 },
      { title: 'C# 属性' },
    ])
    secondGuide.automatic = true
    const sessions = [
      task({ projectId, createdAt: now + 5000, codeGuides: [secondGuide] }),
      task({ projectId: randomUUID(), createdAt: now + 9000, codeGuides: [guide([{ concept: 'C++ 指针' }])] }),
      task({ projectId, createdAt: now - 5000, codeGuides: [firstGuide] }),
      task({
        projectId,
        status: 'running',
        createdAt: now + 2000,
        codeGuides: [guide([{ concept: 'C++ 指针' }])],
      }),
    ]

    const overview = knowledgeOverview(sessions, projectId, defaultGuideSettings, now)
    expect(JSON.stringify(guideOverviewSchema.parse(overview))).toContain('c++ 指针')
    expect(overview.settings).toEqual(defaultGuideSettings)
    expect(defaultGuideSettings).toEqual({ auto: 'new', depth: 'adaptive' })
    expect(overview.total).toBe(2)
    expect(overview.due).toBe(0)

    const cpp = overview.topics.find((topic) => topic.concept === 'c++ 指针')
    expect(cpp).toMatchObject({
      projectId,
      guideId: secondGuide.id,
      status: 'new',
      occurrences: 3,
      line: 36,
      path: 'src/target.ts',
      automatic: true,
      reps: 0,
      title: '导读',
    })
    expect(cpp?.taskId).toBe(sessions[0].id)
    expect(cpp?.conversationId).toBe(sessions[0].conversationId)
    expect(overview.topics.find((topic) => topic.concept === 'C# 属性')?.occurrences).toBe(2)
    expect(overview.topics.map((topic) => topic.concept).sort()).toEqual(['C# 属性', 'c++ 指针'])
    expect(conceptKey('C++ 指针')).not.toBe(conceptKey('C# 属性'))
    expect(conceptKey('Ｃ＋＋　指针')).toBe('c++ 指针')
    const serialized = JSON.stringify(overview)
    expect(serialized).not.toContain('PRIVATE')
    expect(serialized).not.toContain('top-secret')
  })

  it('supports legacy progress without reviews', () => {
    const projectId = randomUUID()
    const legacy = guide([{ title: '已知概念' }, { title: '待复习概念' }, { title: '未触达概念' }], {
      progress: { known: [0], revisit: [1] },
    })
    const saved = task({ projectId, codeGuides: [legacy] })
    const overview = knowledgeOverview([saved], projectId, defaultGuideSettings, now)
    expect(guideOverviewSchema.parse(overview).total).toBe(3)
    expect(overview.due).toBe(1)
    expect(overview.topics.find((topic) => topic.concept === '已知概念')?.status).toBe('known')
    expect(overview.topics.find((topic) => topic.concept === '待复习概念')?.status).toBe('review')
    expect(overview.topics.find((topic) => topic.concept === '待复习概念')?.due).toBeUndefined()
    expect(overview.topics.find((topic) => topic.concept === '未触达概念')?.status).toBe('new')
    rateKnowledge([saved], { ...request(saved, 'easy', 0), step: 1 }, now)
    expect(knowledgeOverview([saved], projectId, defaultGuideSettings, now).due).toBe(0)
    expect(saved.codeGuides![0].reviews?.find((item) => item.step === 1)?.reps).toBe(1)
    expect(saved.codeGuides![0].progress?.known).toEqual([0, 1])
    expect(() => rateKnowledge([saved], { ...request(saved, 'easy', 0), step: 1 }, now)).toThrow()
  })

  it('schedules reviews with real FSRS and updates overview status over time', () => {
    const projectId = randomUUID()
    const base = task({ projectId, codeGuides: [guide([{ concept: '指针' }])] })
    rateKnowledge([base], request(base, 'hard'), now)
    const review = base.codeGuides?.[0]?.reviews?.[0]
    expect(review?.due).toBeGreaterThan(now)
    expect(review?.reps).toBe(1)
    expect(review?.last_review).toBe(now)
    expect(base.codeGuides?.[0]?.progress).toEqual({ revisit: [0] })

    const early = knowledgeOverview([base], projectId, defaultGuideSettings, now + 1)
    expect(early.topics[0].status).toBe('learning')
    const dueAt = knowledgeOverview([base], projectId, defaultGuideSettings, review!.due)
    expect(dueAt.topics[0].status).toBe('review')
    expect(dueAt.due).toBe(1)
    expect(dueAt.topics[0].path).toBe('src/secret.ts')

    const good = task({ projectId, createdAt: now, codeGuides: [guide([{ concept: '数组' }])] })
    rateKnowledge([good], request(good, 'good'), now)
    expect(good.codeGuides?.[0]?.progress).toEqual({ known: [0] })
    expect(knowledgeOverview([good], projectId, defaultGuideSettings, now + 1).topics[0].status).toBe('known')

    const easy = task({ projectId, createdAt: now, codeGuides: [guide([{ concept: '队列' }])] })
    rateKnowledge([easy], request(easy, 'easy'), now)
    expect(easy.codeGuides?.[0]?.progress).toEqual({ known: [0] })
  })

  it('restores real serialized reviews and keeps per-step progress distinct across steps', () => {
    const projectId = randomUUID()
    const base = task({
      projectId,
      codeGuides: [guide([{ concept: '缓存' }, { concept: '另一个知识点' }])],
    })
    rateKnowledge([base], request(base, 'hard', 0), now)
    rateKnowledge([base], { ...request(base, 'easy', 0), step: 1 }, now + 2)
    const saved = base
    const restored = codeGuideSchema.parse(JSON.parse(JSON.stringify(saved.codeGuides![0])))
    expect(restored.reviews).toHaveLength(2)
    expect(restored.reviews?.[0]).toMatchObject({ step: 0, grade: 'hard', reps: 1, last_review: now })
    expect(restored.reviews?.[1]).toMatchObject({ step: 1, grade: 'easy', reps: 1, last_review: now + 2 })

    const reopened = task({ ...saved, codeGuides: [restored] })
    rateKnowledge([reopened], request(reopened, 'good', now), later)
    const parsed = codeGuideSchema.parse(JSON.parse(JSON.stringify(reopened.codeGuides![0])))
    expect(parsed.reviews).toHaveLength(2)
    expect(parsed.reviews?.find((item) => item.step === 0)?.reps).toBe(2)
    expect(parsed.reviews?.find((item) => item.step === 1)?.reps).toBe(1)
    expect(parsed.progress?.known).toEqual([0, 1])
    expect(parsed.progress?.revisit ?? []).not.toContain(0)

    const overview = guideOverviewSchema.parse(
      knowledgeOverview([reopened], projectId, defaultGuideSettings, later),
    )
    expect(overview.topics.map((topic) => [topic.concept, topic.status])).toEqual([
      ['缓存', 'known'],
      ['另一个知识点', 'known'],
    ])
    expect(overview.topics.map((topic) => [topic.concept, topic.reps])).toEqual([
      ['缓存', 2],
      ['另一个知识点', 1],
    ])

    const result = JSON.stringify(overview)
    expect(result).not.toContain('PRIVATE')
    expect(result).not.toContain('PRIVATE_CODE')
    expect(result).not.toContain('PRIVATE_ANSWER')
    expect(result).not.toContain('PRIVATE_EXPLANATION')
    for (const key of ['stability', 'difficulty', 'elapsed_days', 'scheduled_days', 'learning_steps', 'lapses']) {
      expect(Object.keys(overview.topics[0] ?? {})).not.toContain(key)
    }
  })

  it('carries reviews across sessions, rejects stale submits, and shares mastery across projects', () => {
    const projectA = randomUUID()
    const projectB = randomUUID()
    const first = task({ projectId: projectA, createdAt: now, codeGuides: [guide([{ concept: '指针', path: 'src/a.ts' }])] })
    rateKnowledge([first], request(first, 'again', 0), now)
    const second = task({ projectId: projectA, createdAt: now + 10, codeGuides: [guide([{ concept: '指针', path: 'src/a2.ts' }])] })

    const beforeRate = knowledgeOverview([first, second], projectA, defaultGuideSettings, now)
    expect(beforeRate.topics[0]).toMatchObject({ taskId: second.id, reviewedAt: now, reps: 1 })

    rateKnowledge([first, second], request(second, 'hard', now), later)
    const carried = second.codeGuides?.[0]?.reviews?.[0]
    expect(carried?.reps).toBe(2)
    expect(carried?.due).toBeGreaterThan(later)

    expect(() => rateKnowledge([first, second], request(second, 'hard', now), later)).toThrow()
    expect(() => rateKnowledge([first, second], request(first, 'again', now), now + 5)).toThrow()
    expect(second.codeGuides?.[0]?.reviews?.[0]?.reps).toBe(2)

    rateKnowledge([first, second], request(second, 'good', later), later)
    expect(second.codeGuides?.[0]?.reviews?.[0]?.last_review).toBe(later + 1)
    expect(second.codeGuides?.[0]?.reviews?.[0]?.reps).toBe(3)

    // 同账号跨项目：B 项目同概念沿用 A 的复习进度，展示当前项目来源与路径。
    const third = task({ projectId: projectB, createdAt: now, codeGuides: [guide([{ concept: '指针', path: 'src/b.ts' }])] })
    const shared = [first, second, third]
    const reviewA = second.codeGuides?.[0]?.reviews?.[0]?.last_review as number
    const overviewB = knowledgeOverview(shared, projectB, defaultGuideSettings, now + 2)
    expect(overviewB.topics).toHaveLength(1)
    expect(overviewB.topics[0]).toMatchObject({
      projectId: projectB,
      taskId: third.id,
      path: 'src/b.ts',
      status: 'known',
      occurrences: 3,
      reps: 3,
      reviewedAt: reviewA,
    })
    const overviewA = knowledgeOverview(shared, projectA, defaultGuideSettings, now + 2)
    expect(overviewA.topics[0]).toMatchObject({ projectId: projectA, taskId: second.id, path: 'src/a2.ts' })

    // B 复习基于 A 的最后时间；陈旧 expectedReview 与重复评分都不叠加。
    const bNow = reviewA + 1000
    expect(() => rateKnowledge(shared, request(third, 'easy', reviewA - 1), bNow)).toThrow()
    rateKnowledge(shared, request(third, 'easy', reviewA), bNow)
    expect(third.codeGuides?.[0]?.reviews?.[0]?.reps).toBe(4)
    expect(third.codeGuides?.[0]?.reviews?.[0]?.last_review).toBe(bNow)
    expect(() => rateKnowledge(shared, request(third, 'easy', reviewA), bNow + 1)).toThrow()
    expect(third.codeGuides?.[0]?.reviews?.[0]?.reps).toBe(4)
    // 更新后 A 的旧评分被拒，A 的新评分基于 B 的最后一次。
    expect(() => rateKnowledge(shared, request(second, 'good', reviewA), bNow + 2)).toThrow()
    expect(second.codeGuides?.[0]?.reviews?.[0]?.reps).toBe(3)
    rateKnowledge(shared, request(second, 'good', bNow), bNow + 2)
    expect(second.codeGuides?.[0]?.reviews?.[0]).toMatchObject({ reps: 5, last_review: bNow + 2 })

    // 其它项目独有概念保留真实 projectId 与路径；概念不相同不能合并。
    const other = task({ projectId: projectB, createdAt: now, codeGuides: [guide([{ concept: '数组', path: 'src/arr.ts' }])] })
    const distinct = task({ projectId: projectA, createdAt: now, codeGuides: [guide([{ concept: '双指针', path: 'src/p.ts' }])] })
    const all = [...shared, other, distinct]
    const bTopics = knowledgeOverview(all, projectB, defaultGuideSettings, bNow + 2)
    expect(bTopics.topics.find((topic) => topic.concept === '数组')).toMatchObject({
      projectId: projectB,
      path: 'src/arr.ts',
      occurrences: 1,
      status: 'new',
    })
    expect(bTopics.topics.find((topic) => topic.concept === '双指针')).toMatchObject({
      projectId: projectA,
      path: 'src/p.ts',
      occurrences: 1,
      status: 'new',
    })
    expect(bTopics.topics.find((topic) => topic.concept === '指针')?.occurrences).toBe(3)
  })

  it('merges legacy isolated reviews from both projects into the latest record', () => {
    const projectA = randomUUID()
    const projectB = randomUUID()
    const a = task({ projectId: projectA, createdAt: now, codeGuides: [guide([{ concept: '指针', path: 'src/a.ts' }])] })
    const b = task({ projectId: projectB, createdAt: now, codeGuides: [guide([{ concept: '指针', path: 'src/b.ts' }])] })
    rateKnowledge([a], request(a, 'again', 0), now)
    rateKnowledge([b], request(b, 'again', 0), now + 1000)
    expect(a.codeGuides![0].reviews?.[0]?.last_review).toBe(now)
    expect(b.codeGuides![0].reviews?.[0]?.last_review).toBe(now + 1000)
    const memory = loadMastery([a, b])
    expect(memory.get(masteryKey('指针'))?.review?.last_review).toBe(now + 1000)
    expect(knowledgeOverview([a, b], projectA, defaultGuideSettings, now + 1000, memory).topics[0]).toMatchObject({
      reps: 1,
      reviewedAt: now + 1000,
      occurrences: 2,
      projectId: projectA,
      path: 'src/a.ts',
    })
  })

  it('isolates another account memory and keeps project paths separate', () => {
    const projectA = randomUUID()
    const projectB = randomUUID()
    const a = task({ projectId: projectA, createdAt: now, codeGuides: [guide([{ concept: '指针', path: 'src/a.ts' }])] })
    const b = task({ projectId: projectB, createdAt: now, codeGuides: [guide([{ concept: '指针', path: 'src/b.ts' }])] })
    const memory: Mastery = new Map()
    rateKnowledge([a], request(a, 'good', 0), now, memory)
    const otherAccount: Mastery = new Map()
    const seen = knowledgeOverview([b], projectB, defaultGuideSettings, now + 1, otherAccount)
    expect(seen.topics[0]).toMatchObject({ status: 'new', reps: 0, projectId: projectB, path: 'src/b.ts' })
    expect(isMastered(seen, '指针')).toBe(false)
    expect(() => rateKnowledge([b], request(b, 'good', 0), now + 2, otherAccount)).not.toThrow()
    const sharedB = knowledgeOverview([a, b], projectB, defaultGuideSettings, now + 1, memory)
    expect(isMastered(sharedB, '指针')).toBe(true)
    expect(sharedB.topics[0]).toMatchObject({ projectId: projectB, path: 'src/b.ts', taskId: b.id })
  })

  it('carries mastery summaries to a new project after the source is archived or revoked', () => {
    const projectA = randomUUID()
    const projectB = randomUUID()
    const source = task({
      projectId: projectA,
      createdAt: now,
      codeGuides: [guide([{ title: 'SECRET_SOURCE_TITLE', concept: '指针', path: 'src/secret.ts' }], { title: 'SECRET_GUIDE_TITLE' })],
    })
    rateKnowledge([source], request(source, 'good', 0), now)
    const memory = loadMastery([source])
    const summary = JSON.stringify([...memory.values()])
    expect(summary).not.toContain('secret')
    expect(summary).not.toContain('SECRET')
    expect(summary).not.toContain('PRIVATE')
    expect(summary).not.toContain('src/')

    // 原来源已归档/撤权，当前仅可见新项目任务，进度仍由概念摘要带入。
    const fresh = task({ projectId: projectB, createdAt: later, codeGuides: [guide([{ concept: '指针', path: 'src/new.ts' }])] })
    const overview = knowledgeOverview([fresh], projectB, defaultGuideSettings, now + 1000, memory)
    expect(overview.topics[0]).toMatchObject({
      projectId: projectB,
      status: 'known',
      reps: 1,
      path: 'src/new.ts',
      taskId: fresh.id,
    })
    const serialized = JSON.stringify(overview)
    expect(serialized).not.toContain('src/secret.ts')
    expect(serialized).not.toContain('PRIVATE')
    expect(serialized).not.toContain('SECRET')
    expect(overview.topics[0]?.title).toBe('导读')
    expect(isMastered(overview, '指针')).toBe(true)
    // 无可见来源时也能凭摘要判定已掌握。
    const empty = knowledgeOverview([], projectB, defaultGuideSettings, now + 1000, memory)
    expect(empty.topics).toHaveLength(0)
    expect(isMastered(empty, '指针')).toBe(true)
  })

  it('merges the personal library idempotently and rolls back failed memory updates', () => {
    const projectId = randomUUID()
    const base = task({ projectId, createdAt: now, codeGuides: [guide([{ concept: '指针' }])] })
    const memory = loadMastery([base])
    const snapshot = [...memory.entries()]
    const rollback = rateKnowledge([base], request(base, 'good', 0), now, memory)
    const once = [...memory.entries()]
    const overviewOnce = knowledgeOverview([base], projectId, defaultGuideSettings, now + 1, memory)
    expect(memory.size).toBe(1)
    rollback()
    expect([...memory.entries()]).toEqual(snapshot)
    expect(knowledgeOverview([base], projectId, defaultGuideSettings, now + 1, memory).topics[0]?.status).toBe('new')
    // 重试后与成功状态一致。
    rateKnowledge([base], request(base, 'good', 0), now, memory)
    expect([...memory.entries()]).toEqual(once)
    expect(knowledgeOverview([base], projectId, defaultGuideSettings, now + 1, memory).topics[0]).toEqual(
      overviewOnce.topics[0],
    )
    // 个人库合并幂等：重复合并同一份摘要不改变结果，旧摘要不会覆盖更新的记录。
    const library = loadMastery([], [...memory.values()])
    const again = loadMastery([], [...library.values(), ...library.values()])
    expect(again).toEqual(library)
    const stale = { key: masteryKey('指针'), updatedAt: now - 1, known: false }
    expect(loadMastery([], [stale, ...library.values()])).toEqual(library)
  })

  it('falls back to startLine for invalid note lines', () => {
    const projectId = randomUUID()
    const base = task({ projectId, codeGuides: [guide([{ concept: '指针', startLine: 30, line: 99 }])] })
    expect(knowledgeOverview([base], projectId, defaultGuideSettings, now).topics[0].line).toBe(30)
  })

  it('validates targets, rolls back on save failure, and preserves unrelated progress', () => {
    const projectId = randomUUID()
    const first = guide([{ concept: '第一' }, { concept: '第二' }], {
      progress: { study: 1, phase: 'predict', practiceDone: true, known: [1] },
    })
    const other = guide([{ concept: '其它' }])
    const base = task({ projectId, createdAt: now, codeGuides: [first, other] })
    for (const patch of [
      { projectId: randomUUID() },
      { conversationId: randomUUID() },
      { taskId: randomUUID() },
      { guideId: randomUUID() },
      { step: 2 },
    ]) {
      expect(() => rateKnowledge([base], { ...request(base, 'good'), ...patch }, now)).toThrow()
    }
    const unfinished = task({
      projectId,
      status: 'running',
      createdAt: now,
      codeGuides: [guide([{ concept: '第一' }])],
    })
    expect(() => rateKnowledge([unfinished], request(unfinished, 'good'), now)).toThrow()
    expect(base.codeGuides?.map((item) => item.id)).toEqual([first.id, other.id])

    const rollback = rateKnowledge([base], request(base, 'good'), now)
    expect(base.codeGuides?.[0]?.progress).toMatchObject({
      known: [0, 1],
      study: 1,
      phase: 'predict',
      practiceDone: true,
    })
    expect(base.codeGuides?.[0]?.reviews?.length).toBe(1)
    rollback()
    expect(base.codeGuides).toEqual([first, other])

    rateKnowledge([base], request(base, 'good'), now)
    expect(base.codeGuides?.[0]?.reviews?.length).toBe(1)
    expect(base.codeGuides?.[1]?.id).toBe(other.id)
  })
})
