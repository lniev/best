import { expect, it } from 'vitest'
import type { GuideTopic } from '@best/contracts'
import { learningPlan } from '../../../../src/main/automation/learning-plan'

const today = '2026-12-29'
function topic(concept: string, status: GuideTopic['status'] = 'new'): GuideTopic {
  return {
    projectId: 'private-project',
    conversationId: 'private-conversation',
    taskId: 'private-task',
    guideId: 'private-guide',
    title: '原始问题及答案',
    path: 'src/private.ts',
    step: 0,
    line: 8,
    updatedAt: 12345,
    automatic: false,
    occurrences: 87,
    reps: 63,
    status,
    concept,
    definition: { description: '具体案例的描述', learningGoal: '解释原理', category: '内部分类' },
  }
}

it('adjusts the lesson using review state, never reading frequency, and keeps personal context local', () => {
  const card = topic('Atlas 项目的并发请求去重')
  const plan = (status: GuideTopic['status']) => learningPlan([{ ...card, status }], ['Atlas'], today)
  expect(plan('new')).toContain('入门')
  expect(plan('learning')).toContain('巩固')
  expect(plan('known')).toContain('适用边界')
  const review = learningPlan([topic('缓存', 'known'), { ...card, status: 'review' }], ['Atlas'], today)!
  expect(review).toContain('复习')
  expect(review.indexOf('并发请求去重')).toBeGreaterThan(0)
  expect(review.indexOf('并发请求去重')).toBeLessThan(review.indexOf('缓存'))
  expect(review).not.toMatch(/Atlas|src|private|\d|原始问题|内部分类|具体案例|review|reps|known/)
})

it('rotates up to three distinct subjects by calendar date, independent of source order', () => {
  const topics = ['计数', '抽样', '基准率', '方差', '方差'].map((name) => topic(name))
  const first = learningPlan(topics, [], today)!
  expect(first).toBe(learningPlan(topics.toReversed(), [], today))
  expect(first).not.toBe(learningPlan(topics, [], '2026-12-30'))
  expect(new Set(first.match(/「[^」]+」/g)).size).toBe(3)
  expect(first.length).toBeLessThanOrEqual(550)
})

it('allows only predefined generic labels for legacy rows and does not disclose unsafe subjects', () => {
  const legacy = (name: string) => ({ ...topic(name), definition: undefined })
  const old = legacy('源码取证：交易中心 src/private.ts 只读快照、行号校验与版本一致性')
  const plan = learningPlan([old, legacy('人员分组'), topic('src/contracts.ts')], [], today)
  expect(plan).toContain('只读快照与版本一致性')
  expect(plan).not.toMatch(/取证|交易中心|private|分组|contracts/)
  const fallback = learningPlan([legacy('未知业务内容')], [], today)
  expect(fallback).toContain('入门')
  expect(fallback).not.toMatch(/未知业务|「/)
  expect(learningPlan([], [], today)).toBeNull()
})
