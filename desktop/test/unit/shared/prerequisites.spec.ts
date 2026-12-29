import { describe, expect, it } from 'vitest'
import type { GuideOverview, GuideTopic } from '@best/contracts'
import { prerequisitePlan, type PrerequisitePlan } from '../../../src/shared/prerequisites'

const P1 = '00000000-0000-4000-8000-000000000031'
const def = (patch: Partial<NonNullable<GuideTopic['definition']>> = {}) => ({
  description: '描述',
  learningGoal: '目标',
  category: '类目',
  ...patch,
})
const make = (step: number, patch: Partial<GuideTopic> = {}): GuideTopic => ({
  projectId: P1,
  conversationId: '00000000-0000-4000-8000-000000000002',
  taskId: '00000000-0000-4000-8000-000000000003',
  guideId: '00000000-0000-4000-8000-000000000004',
  step,
  concept: '概念',
  title: '标题',
  status: 'new',
  reps: 0,
  occurrences: 1,
  path: 'src/a.ts',
  line: 1,
  automatic: false,
  updatedAt: 1,
  ...patch,
})
const overviewOf = (topics: GuideTopic[]): GuideOverview => ({
  settings: { auto: 'new', depth: 'adaptive' },
  topics,
  total: topics.length,
  due: topics.filter((t) => t.status === 'review').length,
})
const future = Date.now() + 86_400_000
const past = Date.now() - 86_400_000
const names = (plan: PrerequisitePlan) => [...plan.known, ...plan.gaps]

describe('prerequisitePlan', () => {
  it('没有目标声明前置时不展开，父类和相关概念不作为前置', () => {
    const target = make(0, {
      concept: '事务',
      definition: def({ parents: ['并发'], related: ['锁'] }),
    })
    const wide = make(1, { concept: '并发' })
    const lock = make(2, { concept: '锁' })
    const overview = overviewOf([target, wide, lock])
    expect(prerequisitePlan(overview, [target])).toStrictEqual({ known: [], gaps: [] })
    // 只有父类/相关声明时同样不产生前置
    const onlyParent = make(3, {
      concept: '根',
      definition: def({ parents: ['锁'], related: ['事务'] }),
    })
    expect(prerequisitePlan(overviewOf([onlyParent, wide, lock]), [onlyParent])).toStrictEqual({
      known: [],
      gaps: [],
    })
  })

  it('按别名匹配本地概念，新增更基础的前置排在最前并落入正确的 known/gaps', () => {
    const target = make(0, { concept: '事务', definition: def({ prerequisites: [' LOCK '] }) })
    const lock = make(1, {
      concept: '锁',
      status: 'known',
      due: future,
      definition: def({ aliases: ['Lock', '  lock  '], prerequisites: ['Atomic 操作'] }),
    })
    const atom = make(2, { concept: 'Atomic 操作', status: 'known', due: future })
    const plan = prerequisitePlan(overviewOf([target, lock, atom]), [target])
    // 深度 2 的原子操作最前，深度 1 的锁其次；别名命中锁的正式名，输出概念原名
    expect(plan).toStrictEqual({ known: ['Atomic 操作', '锁'], gaps: [] })
  })

  it('已掌握但到期复习的前置归入 gaps；未掌握、待复习也归入 gaps', () => {
    const target = make(0, { concept: '事务', definition: def({ prerequisites: ['锁', '内存'] }) })
    const lock = make(1, { concept: '锁', status: 'known', due: past })
    const memory = make(2, { concept: '内存', status: 'known' })
    const plan = prerequisitePlan(overviewOf([target, lock, memory]), [target])
    expect(plan).toStrictEqual({ known: ['内存'], gaps: ['锁'] })
  })

  it('同名多义不推断：同名前的概念不进入结果，也不回溯其前置', () => {
    const target = make(0, { concept: '事务', definition: def({ prerequisites: ['锁'] }) })
    const lockA = make(1, { concept: '锁', conceptId: 'a'.repeat(64), status: 'known', due: future })
    const lockB = make(2, { concept: '锁', conceptId: 'b'.repeat(64), status: 'known', due: future })
    const aliasA = make(3, {
      concept: '互斥锁',
      status: 'known',
      due: future,
      definition: def({ aliases: ['锁'], prerequisites: ['原子操作'] }),
    })
    // 名“锁”同时指向 lockA、lockB、aliasA（3 个 owner）→ 多义，不推断
    const atom = make(4, { concept: '原子操作', status: 'known', due: future })
    const plan = prerequisitePlan(overviewOf([target, lockA, lockB, aliasA, atom]), [target])
    expect(plan).toStrictEqual({ known: [], gaps: ['锁'] })
  })

  it('别名与另一概念原名冲突时视为同名多义，不推断', () => {
    const target = make(0, { concept: '事务', definition: def({ prerequisites: ['锁'] }) })
    const aliasPre = make(1, { concept: '互斥锁', definition: def({ aliases: ['锁'] }) })
    const plainLock = make(2, { concept: '锁', status: 'known', due: future })
    const plan = prerequisitePlan(overviewOf([target, aliasPre, plainLock]), [target])
    expect(plan).toStrictEqual({ known: [], gaps: ['锁'] })
  })

  it('有声明但本地未收录的前置只进入 gaps 并保留声明名；不回溯未知', () => {
    const target = make(0, { concept: '事务', definition: def({ prerequisites: ['缺失概念'] }) })
    const plan = prerequisitePlan(overviewOf([target]), [target])
    expect(plan).toStrictEqual({ known: [], gaps: ['缺失概念'] })
    expect(names(plan)).toStrictEqual(['缺失概念'])
  })

  it('防环：双向环与自环都不重复、不无限递归', () => {
    const a = make(0, { concept: 'A', definition: def({ prerequisites: ['B', 'A'] }) })
    const b = make(1, { concept: 'B', definition: def({ prerequisites: ['A'] }) })
    const plan = prerequisitePlan(overviewOf([a, b]), [a])
    expect(plan).toStrictEqual({ known: [], gaps: ['B'] })
    // 自环目标
    const self = make(2, { concept: '自', definition: def({ prerequisites: ['自'] }) })
    expect(prerequisitePlan(overviewOf([self]), [self])).toStrictEqual({ known: [], gaps: [] })
  })

  it('多目标合并时去重、不吃重，且总量不超过 4', () => {
    const target = make(0, {
      concept: '目标',
      definition: def({ prerequisites: ['甲', '乙', '丙', '丁', '戊'] }),
    })
    const other = make(1, { concept: '另一目标', definition: def({ prerequisites: ['甲', '己'] }) })
    const plan = prerequisitePlan(
      overviewOf([
        target,
        other,
        make(2, { concept: '甲' }),
        make(3, { concept: '乙' }),
        make(4, { concept: '丙' }),
        make(5, { concept: '丁' }),
        make(6, { concept: '戊' }),
        make(7, { concept: '己' }),
      ]),
      [target, other],
    )
    expect(names(plan)).toHaveLength(4)
    expect(new Set(names(plan)).size).toBe(4)
  })

  it('深度上限为 2：更基础的前置被截断', () => {
    const target = make(0, { concept: 'T', definition: def({ prerequisites: ['B'] }) })
    const b = make(1, { concept: 'B', definition: def({ prerequisites: ['A'] }) })
    const a = make(2, { concept: 'A', definition: def({ prerequisites: ['Z'] }) })
    const z = make(3, { concept: 'Z' })
    const plan = prerequisitePlan(overviewOf([target, b, a, z]), [target])
    expect(plan).toStrictEqual({ known: [], gaps: ['A', 'B'] })
    expect(names(plan)).not.toContain('Z')
  })

  it('输出仅概念名：未收录前置按声明名 trim 后输出', () => {
    const target = make(0, { concept: '事务', definition: def({ prerequisites: [' 缺失概念 '] }) })
    const plan = prerequisitePlan(overviewOf([target]), [target])
    expect(names(plan)).toStrictEqual(['缺失概念'])
  })
})
