import { randomBytes, randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { codeGuideSchema, guideOverviewSchema } from '@best/contracts'
import type { CodeGuide, GuideConceptDefinition, GuideOverview, GuideTopic } from '@best/contracts'
import {
  decideConcept,
  resolveConcepts,
} from '../../../../../src/main/plugins/code-guide/semantic'

type Step = CodeGuide['steps'][number]

const TIMEOUT_MS = 20_000
const DEDUPE: GuideConceptDefinition = {
  description: '同一个请求还未结束时，让后续相同调用共用一次请求的 Promise',
  learningGoal: '避免同时发起重复请求',
  category: '异步请求',
}
const MERGE: GuideConceptDefinition = {
  description: '同一个请求还在执行时，后续相同调用复用同一个 Promise',
  learningGoal: '解释如何让并发的相同请求只执行一次',
  category: '异步请求',
}

function step(concept: string, definition: GuideConceptDefinition, extra: Partial<Step> = {}): Step {
  return {
    title: concept,
    summary: '说明',
    files: [{ path: 'src/x.ts', startLine: 1, code: 'code', notes: [{ line: 1, title: '笔记', body: '笔记说明' }] }],
    lesson: {
      concept,
      explanation: '解释',
      predict: '预测',
      answer: '答案',
      challenge: '挑战',
      solution: '方案',
      file: 1,
      note: 1,
    },
    definition,
    ...extra,
  }
}

function guideOf(steps: Step[]): CodeGuide {
  return codeGuideSchema.parse({ id: randomUUID(), title: '导读', steps })
}

function topicOf(projectId: string, concept: string, definition: GuideConceptDefinition, extra: Partial<GuideTopic> = {}): GuideTopic {
  const conversationId = randomUUID()
  const taskId = randomUUID()
  return {
    projectId,
    conversationId,
    taskId,
    guideId: randomUUID(),
    step: 0,
    concept,
    title: '私有标题',
    status: 'new',
    reps: 0,
    occurrences: 1,
    path: 'private/secret.ts',
    line: 1,
    automatic: false,
    updatedAt: 1_900_000_000_000,
    conceptId: randomBytes(32).toString('hex'),
    definition,
    sources: [
      {
        projectId,
        taskId,
        conversationId,
        guideId: randomUUID(),
        step: 0,
        name: concept,
        title: '私有标题',
        path: 'private/secret.ts',
        line: 1,
      },
    ],
    ...extra,
  }
}

function overviewOf(topics: GuideTopic[]): GuideOverview {
  return guideOverviewSchema.parse({
    settings: { auto: 'new', depth: 'standard' },
    topics,
    total: topics.length,
    due: 0,
  })
}

function run(guide: CodeGuide, overview: GuideOverview | undefined, projectId: string, review: boolean, cache?: Map<string, Float32Array>) {
  return resolveConcepts(guide, overview, { projectId, signal: new AbortController().signal, review, ...(cache && { cache }) })
}

describe('code-guide semantic concepts (real model)', () => {
  it(
    'recalls the equivalent topic with and without cache, and decision reuses its id in place',
    async () => {
      const projectId = randomUUID()
      const existing = topicOf(projectId, '并发请求去重', DEDUPE)
      const overview = overviewOf([existing])
      const cache = new Map<string, Float32Array>()
      const guide = guideOf([step('合并进行中的重复请求', MERGE)])
      const checks = await run(guide, overview, projectId, true, cache)
      expect([...cache.values()].some((vector) => vector.length === 512)).toBe(true)
      expect(guide.steps[0].conceptId).toMatch(/^[0-9a-f]{64}$/)
      const check = checks.find((item) => item.step === 0 && item.candidate.conceptId === existing.conceptId)
      if (guide.steps[0].conceptId !== existing.conceptId) {
        expect(check).toBeDefined()
        decideConcept(guide, check!, 'same')
      } else if (check) {
        decideConcept(guide, check, 'same')
      }
      expect(guide.steps[0].conceptId).toBe(existing.conceptId)

      const uncached = guideOf([step('合并进行中的重复请求', MERGE)])
      const second = await run(uncached, overview, projectId, true)
      expect(uncached.steps[0].conceptId).toMatch(/^[0-9a-f]{64}$/)
      const check2 = second.find((item) => item.step === 0 && item.candidate.conceptId === existing.conceptId)
      if (uncached.steps[0].conceptId !== existing.conceptId) {
        expect(check2).toBeDefined()
        decideConcept(uncached, check2!, 'same')
      } else if (check2) {
        decideConcept(uncached, check2, 'same')
      }
      expect(uncached.steps[0].conceptId).toBe(existing.conceptId)
    },
    TIMEOUT_MS,
  )

  it(
    'does not reuse a merely similar concept id after deciding related or different',
    async () => {
      const projectId = randomUUID()
      const existing = topicOf(projectId, '并发请求去重', DEDUPE)
      const overview = overviewOf([existing])
      const retry: GuideConceptDefinition = {
        description: '并发请求失败后自动重新发送请求，而不是复用尚未完成的请求',
        learningGoal: '说明失败重发与请求去重的区别',
        category: '异步请求',
      }
      for (const relation of ['related', 'different'] as const) {
        const guide = guideOf([step('并发请求重试', retry)])
        const checks = await run(guide, overview, projectId, true)
        expect(guide.steps[0].conceptId).toBeTruthy()
        expect(guide.steps[0].conceptId).not.toBe(existing.conceptId)
        const check = checks.find((item) => item.step === 0 && item.candidate.conceptId === existing.conceptId)
        if (check) {
          expect(check.candidate.projectId).toBe(projectId)
          decideConcept(guide, check, relation)
        }
        expect(guide.steps[0].conceptId).not.toBe(existing.conceptId)
        expect(guide.steps[0].conceptId).toBeTruthy()
        if (relation === 'related') {
          expect(guide.steps[0].definition?.related ?? []).toContain(existing.concept)
          codeGuideSchema.parse(guide)
        } else if (check) {
          expect(guide.steps[0].separateFrom ?? []).toContain(existing.conceptId)
          codeGuideSchema.parse(guide)
        }
      }
    },
    TIMEOUT_MS,
  )

  it(
    'keeps declared related concepts apart even with an identical definition',
    async () => {
      const projectId = randomUUID()
      const existing = topicOf(projectId, '并发请求去重', DEDUPE)
      const guide = guideOf([step('并发请求重试', { ...DEDUPE, related: ['并发请求去重'] })])
      const checks = await run(guide, overviewOf([existing]), projectId, false)
      expect(guide.steps[0].conceptId).not.toBe(existing.conceptId)
      expect(checks).toEqual([])
    },
    TIMEOUT_MS,
  )

  it(
    'returns no automatic merge for the same name with a different meaning',
    async () => {
      const projectId = randomUUID()
      const dbIndex: GuideConceptDefinition = {
        description: '数据库 B 树索引用于加速查询，按列值定位数据行',
        learningGoal: '解释数据库索引如何加速查询',
        category: '数据库',
      }
      const arrayIndex: GuideConceptDefinition = {
        description: '数组下标用于按位置快速定位和读取元素',
        learningGoal: '理解通过下标定位数组元素',
        category: '基础',
      }
      const existing = topicOf(projectId, '索引', dbIndex)
      const guide = guideOf([step('索引', arrayIndex)])
      const checks = await run(guide, overviewOf([existing]), projectId, false)
      expect(guide.steps[0].conceptId).not.toBe(existing.conceptId)
      expect(checks.every((item) => item.candidate.projectId === projectId)).toBe(true)
    },
    TIMEOUT_MS,
  )

  it(
    'never merges declared related/parents/prerequisites, even in one direction',
    async () => {
      const projectId = randomUUID()
      const base = { ...DEDUPE, aliases: ['请求合并'] }
      const relations = ['related', 'parents', 'prerequisites'] as const
      for (const key of relations) {
        // 正向声明：已有概念声明关系，新概念未声明。
        const forward = topicOf(projectId, '并发请求去重', { ...base, [key]: ['合并进行中的重复请求'] })
        const guide = guideOf([step('合并进行中的重复请求', MERGE)])
        await run(guide, overviewOf([forward]), projectId, true, new Map<string, Float32Array>())
        expect(guide.steps[0].conceptId).toBeTruthy()
        expect(guide.steps[0].conceptId).not.toBe(forward.conceptId)

        // 反向声明：已有概念未声明，仅新概念声明关系。
        const plain = topicOf(projectId, '并发请求去重', base)
        const g = guideOf([step('合并进行中的重复请求', { ...MERGE, [key]: ['并发请求去重'] })])
        await run(g, overviewOf([plain]), projectId, true, new Map<string, Float32Array>())
        expect(g.steps[0].conceptId).toBeTruthy()
        expect(g.steps[0].conceptId).not.toBe(plain.conceptId)
      }
    },
    TIMEOUT_MS,
  )

  it(
    'keeps manually separated concepts apart even when aliases overlap',
    async () => {
      const projectId = randomUUID()
      const existing = topicOf(projectId, '并发请求去重', { ...DEDUPE, aliases: ['合并进行中的重复请求'] })
      const guide = guideOf([
        step('合并进行中的重复请求', { ...MERGE, aliases: ['并发请求去重'] }, { separateFrom: [existing.conceptId!] }),
      ])
      const checks = await run(guide, overviewOf([existing]), projectId, true, new Map<string, Float32Array>())
      expect(guide.steps[0].conceptId).toBeTruthy()
      expect(guide.steps[0].conceptId).not.toBe(existing.conceptId)
      expect(guide.steps[0].separateFrom).toContain(existing.conceptId)
      expect(checks.some((item) => item.candidate.conceptId === existing.conceptId)).toBe(false)
    },
    TIMEOUT_MS,
  )

  it(
    'produces checks for cross-project, mixed-source, and current-project candidates in review mode and inherits the id on same',
    async () => {
      const current = randomUUID()
      const other = randomUUID()
      const makeGuide = () => guideOf([step('合并进行中的重复请求', MERGE)])

      // 来自另一个项目的候选。
      const foreign = topicOf(other, '并发请求去重', DEDUPE)
      const plain = makeGuide()
      const foreignChecks = await run(plain, overviewOf([foreign]), current, true)
      expect(foreignChecks.some((item) => item.candidate.projectId === other && item.candidate.conceptId === foreign.conceptId)).toBe(true)
      expect(foreignChecks.some((item) => item.candidate.projectId === current)).toBe(false)

      // 同时包含另一项目与本项目来源的混合候选。
      const ownSourceTopic = topicOf(current, '并发请求去重', DEDUPE)
      const mixedTopic = topicOf(current, '并发请求去重', DEDUPE, {
        sources: [...foreign.sources!, ...ownSourceTopic.sources!],
      })
      const mixedGuide = makeGuide()
      const mixedChecks = await run(mixedGuide, overviewOf([mixedTopic]), current, true, new Map<string, Float32Array>())
      expect(mixedTopic.sources?.some((s) => s.projectId === other)).toBe(true)
      expect(mixedTopic.sources?.some((s) => s.projectId === current)).toBe(true)
      expect(mixedChecks.some((item) => item.candidate.conceptId === mixedTopic.conceptId)).toBe(true)

      // 本项目的候选。
      const own = topicOf(current, '并发请求去重', DEDUPE)
      const guide = makeGuide()
      const checks = await run(guide, overviewOf([own]), current, true)
      expect(checks.some((item) => item.candidate.projectId === current && item.candidate.conceptId === own.conceptId)).toBe(true)

      for (const [g, list, target] of [
        [plain, foreignChecks, foreign.conceptId!],
        [mixedGuide, mixedChecks, mixedTopic.conceptId!],
        [guide, checks, own.conceptId!],
      ] as const) {
        const check = list.find((item) => item.step === 0 && item.candidate.conceptId === target)
        expect(check).toBeDefined()
        if (g.steps[0].conceptId !== target) {
          decideConcept(g, check!, 'same')
        } else if (check) {
          decideConcept(g, check, 'same')
        }
        expect(g.steps[0].conceptId).toBe(target)
      }
    },
    TIMEOUT_MS,
  )

  it('rejects on an already-aborted signal without touching the guide', async () => {
    const projectId = randomUUID()
    const guide = guideOf([step('合并进行中的重复请求', MERGE)])
    const before = JSON.stringify(guide)
    const controller = new AbortController()
    controller.abort()
    await expect(
      resolveConcepts(guide, overviewOf([topicOf(projectId, '并发请求去重', DEDUPE)]), {
        projectId,
        signal: controller.signal,
        review: true,
      }),
    ).rejects.toThrow()
    expect(JSON.stringify(guide)).toBe(before)
  })

  it('rejects on an actively aborted signal without touching the guide', async () => {
    const projectId = randomUUID()
    const guide = guideOf([step('合并进行中的重复请求', MERGE)])
    const before = JSON.stringify(guide)
    const controller = new AbortController()
    const pending = resolveConcepts(guide, overviewOf([topicOf(projectId, '并发请求去重', DEDUPE)]), {
      projectId,
      signal: controller.signal,
      review: true,
    })
    controller.abort()
    await expect(pending).rejects.toThrow()
    expect(JSON.stringify(guide)).toBe(before)
  })
})
