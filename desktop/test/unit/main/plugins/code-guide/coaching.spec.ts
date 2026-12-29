import { describe, expect, it, vi } from 'vitest'
import type { GuideOverview, GuideTopic } from '@best/contracts'
import * as knowledge from '../../../../../src/main/plugins/code-guide/knowledge'
import { masteryKey } from '../../../../../src/main/plugins/code-guide/mastery'
import {
  developerHint,
  mayRequestGuide,
  teachingHint,
} from '../../../../../src/main/plugins/code-guide/coaching'

const id = '11111111-1111-4111-8111-111111111111'
const otherId = '22222222-2222-4222-8222-222222222222'

function topic(overrides: Partial<GuideTopic> = {}): GuideTopic {
  const base: GuideTopic = {
    projectId: id,
    conversationId: id,
    taskId: id,
    guideId: id,
    step: 0,
    concept: '缓存失效',
    title: '缓存失效',
    status: 'new',
    reps: 0,
    occurrences: 1,
    path: 'src/price.ts',
    line: 12,
    automatic: false,
    updatedAt: 1,
  }
  return { ...base, ...overrides }
}

function overview(settings: Partial<GuideOverview['settings']> = {}, topics: GuideTopic[] = []): GuideOverview {
  return {
    settings: { auto: 'new', depth: 'adaptive', ...settings },
    topics,
    total: topics.length,
    due: topics.filter((item) => item.status === 'review').length,
  }
}

describe('mayRequestGuide', () => {
  it('accepts explicit development actions', () => {
    expect(mayRequestGuide('给 src/price.ts 新增一个导出函数')).toBe(true)
    expect(mayRequestGuide('修改订单金额计算功能')).toBe(true)
    expect(mayRequestGuide('修复登录页面的校验逻辑')).toBe(true)
    expect(mayRequestGuide('重构 src/checkout.ts 的折扣计算逻辑')).toBe(true)
    expect(mayRequestGuide('add a helper function to src/a.ts')).toBe(true)
    expect(mayRequestGuide('implement a validation feature in src/user.ts')).toBe(true)
    expect(mayRequestGuide('优化订单接口的返回逻辑')).toBe(true)
    expect(mayRequestGuide('开发一个导出功能')).toBe(true)
  })

  it('rejects refusals, questions, reverse explanations and tool-only requests', () => {
    expect(mayRequestGuide('给 src/price.ts 新增导出函数，不要改代码')).toBe(false)
    expect(mayRequestGuide('只讲解登录功能的实现，别动手')).toBe(false)
    expect(mayRequestGuide('我想听你讲一下这段代码，怎么实现的？')).toBe(false)
    expect(mayRequestGuide('帮我反向讲解这个函数')).toBe(false)
    expect(mayRequestGuide('/guide 帮我实现登录功能')).toBe(false)
    expect(mayRequestGuide('```\n修改 src/price.ts 的导出函数\n```')).toBe(false)
    expect(mayRequestGuide('> add a function to src/a.ts')).toBe(false)
    expect(mayRequestGuide('打开浏览器，点击登录按钮')).toBe(false)
    expect(mayRequestGuide('帮我联网搜索一下价格')).toBe(false)
    expect(mayRequestGuide('帮我翻译一下这段说明')).toBe(false)
    expect(mayRequestGuide('优化一下这个页面的体验')).toBe(false)
    expect(mayRequestGuide('')).toBe(false)
  })
})

describe('teachingHint', () => {
  it('uses depth when no related topic', () => {
    expect(teachingHint(overview({ depth: 'intro' }), '解释缓存')).toContain('基础')
    expect(teachingHint(overview({ depth: 'standard' }), '解释缓存')).toContain('标准')
    expect(teachingHint(overview(), '解释缓存')).toContain('标准')
    expect(teachingHint(overview({ depth: 'deep' }), '解释缓存')).toContain('机制、边界条件和取舍')
  })

  it('uses concept and path matches to choose a strategy without copying either into system instructions', () => {
    const cached = teachingHint(
      overview({}, [topic({ concept: '缓存失效', status: 'new' })]),
      '请问 src/price.ts 里缓存失效怎么处理',
    )
    expect(cached).not.toContain('缓存失效')
    expect(cached).not.toContain('src/price.ts')
    expect(cached).toContain('生活场景')
    expect(cached).toContain('口述预测')
    expect(cached).toContain('不要求手写代码')
  })

  it('treats new or review as basics, known as advanced, and cares for weak on conflict', () => {
    const review = teachingHint(
      overview({}, [topic({ concept: '缓存失效', status: 'review' })]),
      '解释缓存失效',
    )
    expect(review).toContain('生活场景')

    const known = teachingHint(
      overview({}, [topic({ concept: '缓存失效', status: 'known' })]),
      '解释缓存失效',
    )
    expect(known).toContain('聚焦机制、边界条件和取舍')

    const conflict = teachingHint(
      overview({}, [
        topic({ concept: '缓存失效', status: 'known', path: 'src/price.ts' }),
        topic({ concept: '缓存失效', status: 'new', path: 'src/price.ts' }),
      ]),
      '解释缓存失效',
    )
    expect(conflict).toContain('生活场景')
    expect(conflict).not.toContain('聚焦机制')
  })

  it('does not leak unrelated history, identifiers or lesson answers', () => {
    const overviewWithPrivate = overview({}, [
      topic({ concept: '缓存失效', status: 'new', path: 'src/price.ts' }),
      topic({
        concept: '隐私技能',
        status: 'new',
        path: 'src/secret.ts',
        title: 'PRIVATE_TITLE',
      }),
    ])
    const hint = teachingHint(overviewWithPrivate, '修改 src/price.ts 的缓存失效逻辑')
    expect(hint).not.toContain('缓存失效')
    expect(hint).not.toContain('隐私技能')
    expect(hint).not.toContain('src/secret.ts')
    expect(hint).not.toContain('PRIVATE_TITLE')
    expect(hint).not.toContain(id)
    expect(hint).not.toContain('answer')
  })

  it('is concise enough for an instruction suffix', () => {
    const hint = teachingHint(
      overview({}, [topic({ concept: '缓存失效', status: 'learning' })]),
      '解释缓存失效',
    )
    expect(hint.length).toBeLessThan(400)
    expect(hint).toContain('标准')
    expect(hint).toContain('basics')
    expect(hint).toContain('advanced')
  })

  it('does not leak a concept only matched by path and absent from the prompt', () => {
    const hint = teachingHint(
      overview({}, [topic({ concept: '隐私技能', status: 'new', path: 'src/price.ts' })]),
      '修改 src/price.ts 的逻辑',
    )
    expect(hint).not.toContain('src/price.ts')
    expect(hint).not.toContain('隐私技能')
  })

  it('lets an explicit manual depth override any automatic level', () => {
    const intro = teachingHint(
      overview({ depth: 'intro' }, [topic({ concept: '缓存失效', status: 'known' })]),
      '解释缓存失效',
    )
    expect(intro).toContain('生活场景')
    expect(intro).not.toContain('聚焦机制')

    const deep = teachingHint(
      overview({ depth: 'deep' }, [topic({ concept: '缓存失效', status: 'new' })]),
      '解释缓存失效',
    )
    expect(deep).toContain('聚焦机制、边界条件和取舍')

    const adaptive = teachingHint(overview(), '解释不相关的主题')
    expect(adaptive).toContain('先从基础讲，再补标准步骤')
  })

  it('uses mastery from other projects only for an explicit exact concept, without revealing its source', () => {
    const mixed = overview({}, [
      topic({ projectId: otherId, concept: '缓存失效', status: 'known', path: 'src/price.ts', title: 'OLD_TITLE' }),
    ])
    const hint = teachingHint(mixed, '/guide 带我学：缓存失效', id)
    expect(hint).toContain('聚焦机制、边界条件和取舍')
    for (const leaked of ['缓存失效', 'src/price.ts', 'OLD_TITLE', id, otherId]) {
      expect(hint).not.toContain(leaked)
    }
  })

  it('ignores similar words, quoted lines, code blocks and manual intro or review level', () => {
    const mixed = overview({}, [
      topic({ projectId: otherId, concept: '缓存失效', status: 'known', path: 'src/price.ts' }),
    ])
    for (const prompt of [
      '/guide 带我学：缓存策略',
      '/guide 带我学：失效',
      '/guide 带我学：src/price.ts',
      '/guide 带我学：src/price.ts\n> 缓存失效',
      '/guide 带我学：src/price.ts\n```\n缓存失效\n```',
    ]) {
      const hint = teachingHint(mixed, prompt, id)
      expect(hint).not.toContain('聚焦机制')
    }
    const intro = teachingHint(
      overview({ depth: 'intro' }, [topic({ projectId: otherId, concept: '缓存失效', status: 'known', path: 'src/price.ts' })]),
      '/guide 带我学：缓存失效',
      id,
    )
    expect(intro).toContain('生活场景')
    expect(intro).not.toContain('聚焦机制')
    const review = teachingHint(
      overview({}, [
        topic({ projectId: otherId, concept: '缓存失效', status: 'known', path: 'src/price.ts' }),
        topic({ projectId: id, concept: '缓存失效', status: 'review', path: 'src/other.ts' }),
      ]),
      '/guide 带我学：缓存失效',
      id,
    )
    expect(review).toContain('生活场景')
    expect(review).not.toContain('聚焦机制')
  })

  it('extracts the short topic before sentence punctuation for explicit teaching prompts without leaking other projects', () => {
    const mixed = overview({}, [
      topic({ projectId: otherId, concept: '数值取整', status: 'known', path: 'src/hours.ts', title: 'OLD_TITLE' }),
    ])
    const first = teachingHint(mixed, '/guide 带我学：数值取整。结合工时换算举个例子', id)
    expect(first).toContain('聚焦机制、边界条件和取舍')
    const second = teachingHint(mixed, '/guide 带我学：数值取整，结合 src/hours.ts 解释', id)
    expect(second).toContain('聚焦机制、边界条件和取舍')
    for (const leaked of ['数值取整', 'src/hours.ts', 'OLD_TITLE', id, otherId]) {
      expect(first).not.toContain(leaked)
      expect(second).not.toContain(leaked)
    }
    const english = teachingHint(mixed, '/guide 带我学：数值取整? 怎么讲', id)
    expect(english).toContain('聚焦机制、边界条件和取舍')
    for (const prompt of [
      '/guide 带我学：数值取整方式。结合工时换算举个例子',
      '/guide 带我学：数值取整策略，结合 src/hours.ts 解释',
      '/guide 带我学：src/hours.ts。解释',
      '/guide 带我学：数值取整 第12行，解释',
      '/guide 带我学：https://example.com/数值取整',
    ]) {
      expect(teachingHint(mixed, prompt, id)).not.toContain('聚焦机制')
    }
  })

  it('queries hidden mastery only for the single explicit concept and never in manual mode', () => {
    const key = masteryKey('缓存失效')
    const visible = knowledge.knowledgeOverview(
      [],
      id,
      overview().settings,
      Date.now(),
      new Map([[key, { key, known: true, updatedAt: 1 }]]),
    )
    const spy = vi.spyOn(knowledge, 'isMastered')
    try {
      const hint = teachingHint(visible, '/guide 带我学：缓存失效', id)
      expect(hint).toContain('聚焦机制、边界条件和取舍')
      expect(spy).toHaveBeenCalledTimes(1)
      const concept = spy.mock.calls[0]?.[1]
      expect(String(concept).trim()).toBe('缓存失效')
      const calls = spy.mock.calls.length
      expect(teachingHint(overview({ depth: 'intro' }), '/guide 带我学：缓存失效', id)).toContain('生活场景')
      expect(teachingHint(overview({ depth: 'standard' }), '/guide 带我学：缓存失效', id)).toContain('标准')
      expect(teachingHint(overview({ depth: 'deep' }), '/guide 带我学：缓存失效', id)).toContain('聚焦机制')
      expect(spy.mock.calls.length).toBe(calls)
      expect(teachingHint(visible, '/guide src/cache.ts', id)).not.toContain('聚焦机制')
      expect(teachingHint(visible, '修改缓存失效的实现', id)).not.toContain('聚焦机制')
      expect(teachingHint(visible, '/guide 带我学：src/price.ts\n```\n缓存失效\n```', id)).not.toContain('聚焦机制')
      expect(teachingHint(visible, '/guide 11111111-1111-4111-8111-111111111111', id)).not.toContain('聚焦机制')
      expect(teachingHint(visible, '/guide 第12行', id)).not.toContain('聚焦机制')
      expect(spy.mock.calls.length).toBe(calls)
      for (const leaked of ['缓存失效', 'src/old.ts', 'OLD_TITLE', id, otherId]) {
        expect(hint).not.toContain(leaked)
      }
    } finally {
      spy.mockRestore()
    }
  })
})

describe('developerHint', () => {
  it('returns empty when auto is off', () => {
    expect(developerHint(overview({ auto: 'off' }), 'code-guide')).toBe('')
  })

  it('mentions tool, lesson, verification, line constraints and failure behavior', () => {
    const hint = developerHint(overview({ auto: 'new' }), 'code-guide')
    expect(hint).toContain('mcp__code-guide__code_guide')
    expect(hint).toContain('顶层 summary')
    expect(hint).toContain('最多 3 个文件')
    expect(hint).toContain('lesson')
    expect(hint).toContain('绝对行号')
    expect(hint).toContain('不得重试')
    expect(hint).toContain('不得打断或改变开发结果')
    expect(hint).toContain('不得为此额外修改文件')
    expect(hint).toContain('口述预测')
    expect(hint).toContain('不要追加无关个人信息')
    expect(hint).toContain('优先讲新概念')
  })

  it('omits new-concept priority when auto is all', () => {
    const hint = developerHint(overview({ auto: 'all' }), 'code-guide')
    expect(hint).not.toContain('优先讲新概念')
    expect(hint).toContain('mcp__code-guide__code_guide')
  })

  it('does not leak topic details', () => {
    const hint = developerHint(overview({ auto: 'new' }, [topic({ concept: '缓存失效' })]), 'code-guide')
    expect(hint).not.toContain('缓存失效')
    expect(hint).not.toContain('src/price.ts')
    expect(hint).not.toContain(id)
  })
})
