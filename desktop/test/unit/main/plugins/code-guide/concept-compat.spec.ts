import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { codeGuideSchema } from '@best/contracts'
import type { CodeGuide, GuideConceptDefinition, GuideTopic, LocalTask } from '@best/contracts'
import { defaultGuideSettings, knowledgeOverview, rateKnowledge } from '../../../../../src/main/plugins/code-guide/knowledge'
import { masteryKey } from '../../../../../src/main/plugins/code-guide/mastery'
import { resolveConcepts } from '../../../../../src/main/plugins/code-guide/semantic'

const now = 1_900_000_000_000
const TIMEOUT_MS = 20_000
const DEF: GuideConceptDefinition = {
  description: '同一个请求还未结束时，让后续相同调用共用一次请求的 Promise',
  learningGoal: '避免同时发起重复请求',
  category: '异步请求',
}

function guideOf(concepts: string[], definitions: (GuideConceptDefinition | undefined)[] = []): CodeGuide {
  return codeGuideSchema.parse({
    id: randomUUID(),
    title: '导读',
    steps: concepts.map((concept, i) => ({
      title: concept,
      summary: '说明',
      files: [{ path: 'src/x.ts', startLine: 1, code: 'code', notes: [{ line: 1, title: '笔记', body: '笔记说明' }] }],
      lesson: { concept, explanation: '解释', predict: '预测', answer: '答案', challenge: '挑战', solution: '方案', file: 1, note: 1 },
      ...(definitions[i] && { definition: definitions[i] }),
    })),
  })
}

function taskOf(projectId: string, guide: CodeGuide, createdAt = now): LocalTask {
  return {
    id: randomUUID(), projectId, conversationId: randomUUID(), agentId: 'codex', modelId: 'default',
    createdAt, events: [], changes: [], status: 'completed', prompt: '私有', codeGuides: [guide],
  }
}

const resolve = (guide: CodeGuide, overview: ReturnType<typeof knowledgeOverview>, projectId: string) =>
  resolveConcepts(guide, overview, { projectId, signal: new AbortController().signal, review: false })

describe('code-guide concept compatibility', () => {
  it(
    'reuses the legacy scored concept id in another project without losing review progress',
    async () => {
      const projectA = randomUUID()
      const projectB = randomUUID()
      const legacy = taskOf(projectA, guideOf(['并发请求去重']), now - 1000)
      rateKnowledge(
        [legacy],
        { op: 'rate', projectId: projectA, conversationId: legacy.conversationId, taskId: legacy.id, guideId: legacy.codeGuides![0].id, step: 0, grade: 'good', expectedReview: 0 },
        now,
      )
      const old = knowledgeOverview([legacy], projectA, defaultGuideSettings, now + 1).topics[0]
      expect(old.conceptId).toBe(masteryKey('并发请求去重'))
      expect(old.reps).toBeGreaterThan(0)

      const shared = knowledgeOverview([legacy], projectB, defaultGuideSettings, now + 1)
      const fresh = guideOf(['并发请求去重', '并发请求去重'], [DEF])
      await resolve(fresh, shared, projectB)
      expect(fresh.steps[0].conceptId).toBe(old.conceptId)
      const all = [legacy, taskOf(projectB, fresh, now + 2)]
      for (const projectId of [projectA, projectB]) {
        const reused = knowledgeOverview(all, projectId, defaultGuideSettings, now + 3).topics.find(
          (topic) => topic.conceptId === old.conceptId,
        )
        expect(reused).toMatchObject({ reps: old.reps, due: old.due, status: old.status })
      }
    },
    TIMEOUT_MS,
  )

  it(
    'reuses across projects with an explicit alias and identical definition, without agent candidates',
    async () => {
      const current = randomUUID()
      const other = randomUUID()
      const otherTask = taskOf(other, guideOf(['并发请求去重', '并发请求去重'], [DEF]), now - 100)
      const overview = knowledgeOverview([otherTask], current, defaultGuideSettings, now)
      const foreign = overview.topics.find((topic: GuideTopic) => topic.definition)
      expect(foreign?.projectId).toBe(other)
      const guide = guideOf(['请求合并'], [{ ...DEF, aliases: ['并发请求去重'] }])
      const checks = await resolve(guide, overview, current)
      expect(guide.steps[0].conceptId).toBe(foreign!.conceptId)
      expect(checks.filter((item) => item.candidate.conceptId === foreign!.conceptId)).toEqual([])
    },
    TIMEOUT_MS,
  )

  it(
    'keeps same-named steps with different definitions apart inside one guide',
    async () => {
      const projectId = randomUUID()
      const other: GuideConceptDefinition = {
        description: '数据库 B 树索引用于加速查询，按列值定位数据行',
        learningGoal: '解释数据库索引如何加速查询',
        category: '数据库',
      }
      const guide = guideOf(['索引', '索引'], [DEF, other])
      const checks = await resolve(guide, knowledgeOverview([], projectId, defaultGuideSettings, now), projectId)
      expect(guide.steps[0].conceptId).toBeTruthy()
      expect(guide.steps[1].conceptId).toBeTruthy()
      expect(guide.steps[0].conceptId).not.toBe(guide.steps[1].conceptId)
      expect(checks.filter((item) => item.step === 0)).toEqual([])
    },
    TIMEOUT_MS,
  )
})
