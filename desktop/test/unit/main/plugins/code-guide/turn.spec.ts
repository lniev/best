import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CodeGuide, CodeGuideInput, GuideOverview, LocalTask } from '@best/contracts'
import type { Project } from '../../../../../src/main/projects/access'
import { captureCodeGuide } from '../../../../../src/main/plugins/code-guide/capture'
import { createGuideTurn, guideInitialView, guideSummary, needsCodeGuide } from '../../../../../src/main/plugins/code-guide/turn'

vi.mock('../../../../../src/main/plugins/code-guide/capture', () => ({ captureCodeGuide: vi.fn() }))

const capture = vi.mocked(captureCodeGuide)
const project: Project = { root: '/tmp/project', name: 'project' }
const id = '11111111-1111-4111-8111-111111111111'

function task(status: LocalTask['status'] = 'running'): LocalTask {
  return {
    id,
    projectId: id,
    conversationId: id,
    agentId: 'acp',
    modelId: 'default',
    prompt: '/guide',
    createdAt: 1,
    status,
    events: [],
    changes: [],
  }
}

const input: CodeGuideInput = {
  title: '登录流程',
  steps: [
    {
      title: '校验',
      summary: '校验输入',
      files: [
        { path: 'src/login.ts', fromLine: 1, toLine: 2, notes: [{ line: 1, title: '入口', body: '说明' }] },
      ],
    },
  ],
}

const guide: CodeGuide = {
  id,
  title: '登录流程',
  steps: [
    {
      title: '校验',
      summary: '校验输入',
      files: [
        {
          path: 'src/login.ts',
          startLine: 1,
          code: 'const a = 1',
          before: { startLine: 1, code: 'const a = 0', source: 'git' },
          notes: [{ line: 1, title: '入口', body: '说明' }],
        },
      ],
    },
  ],
}

beforeEach(() => {
  capture.mockReset()
  capture.mockResolvedValue(guide)
})

describe('needsCodeGuide', () => {
  it('triggers on /guide and explicit Chinese requests', () => {
    expect(needsCodeGuide('/guide')).toBe(true)
    expect(needsCodeGuide('/guide 登录流程')).toBe(true)
    expect(needsCodeGuide('生成代码导读')).toBe(true)
    expect(needsCodeGuide('生成一份独立的代码导读')).toBe(true)
    expect(needsCodeGuide('请帮我做代码走读')).toBe(true)
    expect(needsCodeGuide('代码导读：登录')).toBe(true)
    expect(needsCodeGuide('我想看下登录功能是怎么实现的')).toBe(true)
    expect(needsCodeGuide('我想看下订单金额计算功能是怎么实现的？请生成代码导读，标题用“金额计算”。按调用入口、金额换算分成两个步骤，第一步同时包含 src/checkout.ts 和 src/pricing.ts，第二步包含 src/pricing.ts，批注说明为什么换算为分。只读这两个文件，不要修改或写文件，不用其他工具。')).toBe(true)
    expect(needsCodeGuide('请再生成一份独立的代码导读，标题用“数量校验”，只讲 src/pricing.ts 中处理负数的代码，沿用原来的文件，不修改它。')).toBe(true)
  })

  it('ignores ordinary coding, refusals and quoted guide text', () => {
    expect(needsCodeGuide('帮我实现一个登录功能')).toBe(false)
    expect(needsCodeGuide('修改 src/app.ts 的类型')).toBe(false)
    expect(needsCodeGuide('不要生成代码导读')).toBe(false)
    expect(needsCodeGuide('请勿做代码走读')).toBe(false)
    expect(needsCodeGuide('> /guide')).toBe(false)
    expect(needsCodeGuide('```\n生成代码导读\n```')).toBe(false)
    expect(needsCodeGuide('“生成代码导读”')).toBe(false)
    expect(needsCodeGuide('/guide.md')).toBe(false)
    expect(needsCodeGuide('/guides')).toBe(false)
  })

  it('does not steal development tasks', () => {
    expect(needsCodeGuide('帮我看下登录功能是怎么实现的，然后帮我修改登录功能')).toBe(false)
    expect(needsCodeGuide('看下登录是怎么实现的，然后修复这个 bug')).toBe(false)
    expect(needsCodeGuide('我想看下登录功能是怎么实现的，并修复其中的问题')).toBe(false)
    expect(needsCodeGuide('代码导读：登录，另外修复登录问题')).toBe(false)
    expect(needsCodeGuide('生成代码导读插件')).toBe(false)
    expect(needsCodeGuide('请帮我实现一个插件')).toBe(false)
    expect(needsCodeGuide('开发一个代码导读功能')).toBe(false)
    expect(needsCodeGuide('修改 src/login.ts 的登录逻辑')).toBe(false)
    expect(needsCodeGuide('帮我修复登录功能')).toBe(false)
  })

  it('recognizes architecture requests', () => {
    expect(needsCodeGuide('/guide 架构：登录模块的调用')).toBe(true)
    expect(needsCodeGuide('/guide 架构:登录 怎么实现的')).toBe(true)
    expect(needsCodeGuide('/guide 草稿\n\n架构：登录怎么实现的')).toBe(true)
    expect(needsCodeGuide('/guide 请分析XX架构')).toBe(true)
    expect(needsCodeGuide('/guide XXX调用链路')).toBe(true)
    expect(needsCodeGuide('draft line\n架构：请分析订单流程')).toBe(true)
    expect(needsCodeGuide('帮我分析一下 Best 的 Agent 架构')).toBe(true)
    expect(needsCodeGuide('我想了解登录模块的调用链路')).toBe(true)
    expect(needsCodeGuide('帮我梳理项目架构')).toBe(true)
    expect(needsCodeGuide('请生成一份架构导读')).toBe(true)
    expect(needsCodeGuide('架构导读：登录')).toBe(true)
    expect(needsCodeGuide('生成架构导读插件')).toBe(false)
    expect(needsCodeGuide('生成架构导读，实现插件功能')).toBe(false)
  })

  it('does not treat ordinary development or quoted architecture text as architecture guides', () => {
    expect(needsCodeGuide('实现架构导读')).toBe(false)
    expect(needsCodeGuide('先看下架构然后修复登录')).toBe(false)
    expect(needsCodeGuide('先看架构然后修复登录')).toBe(false)
    expect(needsCodeGuide('不要分析架构')).toBe(false)
    expect(needsCodeGuide('不要分析架构，帮我重构登录')).toBe(false)
    expect(needsCodeGuide('“帮我分析一下 Best 的 Agent 架构”')).toBe(false)
    expect(needsCodeGuide('> 架构：登录')).toBe(false)
    expect(needsCodeGuide('```\n架构：登录\n```')).toBe(false)
    expect(needsCodeGuide('帮我分析架构并修改项目')).toBe(false)
  })

  it('allows read-only wording in natural Chinese architecture requests', () => {
    expect(needsCodeGuide('帮我分析一下购物车的结算架构，只读，不修改文件')).toBe(true)
    expect(needsCodeGuide('请帮我分析一下结算架构，不需要修改文件')).toBe(true)
    expect(needsCodeGuide('帮我梳理一下调用链路，不用修改，不要改动代码，不做任何修改，请勿修改')).toBe(true)
    expect(needsCodeGuide('帮我分析一下购物车的结算架构，不修改文件，然后修复问题')).toBe(false)
    expect(needsCodeGuide('帮我分析一下购物车的结算架构，不修改文件，并修改结算逻辑')).toBe(false)
  })

  it('ignores mere mentions, general principles and diff questions', () => {
    expect(needsCodeGuide('代码导读是什么')).toBe(false)
    expect(needsCodeGuide('解释一下登录的原理')).toBe(false)
    expect(needsCodeGuide('这个功能是怎么实现的')).toBe(false)
    expect(needsCodeGuide('我想了解源码讲解的原理')).toBe(false)
    expect(needsCodeGuide('代码解读是什么原理')).toBe(false)
    expect(needsCodeGuide('改了哪些文件')).toBe(false)
    expect(needsCodeGuide('这次修改了哪些代码文件')).toBe(false)
    expect(needsCodeGuide('哪些文件被修改了')).toBe(false)
    expect(needsCodeGuide('把订单的数据流改成异步')).toBe(false)
    expect(needsCodeGuide('订单的时序图在哪个文件')).toBe(false)
  })

  it('recognizes explicit reading verbs for natural view requests', () => {
    expect(needsCodeGuide('画出订单的ER图')).toBe(true)
    expect(needsCodeGuide('帮我分析本次架构变化')).toBe(true)
    expect(needsCodeGuide('帮我分析订单的数据流')).toBe(true)
    expect(needsCodeGuide('请生成一份架构导读')).toBe(true)
    expect(needsCodeGuide('讲一下订单的数据库关系')).toBe(true)
    expect(needsCodeGuide('帮我分析订单的时序图')).toBe(true)
    expect(needsCodeGuide('我想学登录代码')).toBe(true)
    expect(needsCodeGuide('带我学订单代码')).toBe(true)
    expect(needsCodeGuide('普通的知识点')).toBe(false)
  })
})

describe('createGuideTurn', () => {
  it('captures once for concurrent duplicate input and writes task only on finish', async () => {
    const row = task()
    const turn = createGuideTurn(row, project, () => [row], new AbortController().signal, () => {})

    const first = turn.publish(input)
    const second = turn.publish(input)
    expect(capture).toHaveBeenCalledTimes(1)
    expect(row.codeGuides).toBeUndefined()

    const [one, two] = await Promise.all([first, second])
    expect(one).toEqual(two)
    expect(capture).toHaveBeenCalledTimes(1)
    expect(row.codeGuides).toBeUndefined()

    turn.finish()
    expect(row.codeGuides).toEqual([guide])
    expect(row.status).toBe('running')
    expect(() => turn.finish()).toThrow()
    await expect(turn.publish({ ...input, title: '另一份' })).rejects.toThrow('已结束')
  })

  it('does not mount when the task is stale or the signal is aborted', async () => {
    const stale = task()
    const staleTurn = createGuideTurn(stale, project, () => [], new AbortController().signal, () => {})
    await expect(staleTurn.publish(input)).rejects.toThrow('已变化')

    const controller = new AbortController()
    const abortedRow = task()
    const aborted = createGuideTurn(abortedRow, project, () => [abortedRow], controller.signal, () => {})
    controller.abort()
    await expect(aborted.publish(input)).rejects.toThrow()
    expect(abortedRow.codeGuides).toBeUndefined()
    expect(capture).not.toHaveBeenCalled()

    // 生成期间任务已结束：结果不得挂载到任务上
    let release: (value: CodeGuide) => void = () => {}
    capture.mockImplementationOnce(
      () => new Promise<CodeGuide>(resolve => { release = resolve }),
    )
    const finishedRow = task()
    const turn = createGuideTurn(finishedRow, project, () => [finishedRow], new AbortController().signal, () => {})
    const pending = turn.publish(input)
    finishedRow.status = 'completed'
    release(guide)
    await expect(pending).rejects.toThrow('已结束')
    expect(finishedRow.codeGuides).toBeUndefined()
  })

  it('finishes quietly when an implicit question produces no guide', () => {
    const row = { ...task(), prompt: '我想看下登录功能是怎么实现的' }
    const turn = createGuideTurn(row, project, () => [row], new AbortController().signal, () => {})
    expect(() => turn.finish()).not.toThrow()
    expect(row.codeGuides).toBeUndefined()
    expect(row.status).toBe('running')
  })

  it('requires architecture for explicit architecture requests', async () => {
    const row = { ...task(), prompt: '帮我梳理项目架构' }
    const turn = createGuideTurn(row, project, () => [row], new AbortController().signal, () => {})
    await expect(turn.publish(input)).rejects.toThrow('architecture')

    const architectureInput: CodeGuideInput = {
      ...input,
      steps: [
        { title: '入口', summary: '接收请求', files: [{ path: 'src/login.ts', fromLine: 1, toLine: 2, notes: [{ line: 1, title: '入口', body: '说明' }] }] },
        { title: '校验', summary: '校验输入', files: [{ path: 'src/login.ts', fromLine: 3, toLine: 4, notes: [{ line: 3, title: '校验', body: '说明' }] }] },
      ],
      architecture: {
        summary: '登录模块职责',
        edges: [{ from: 1, to: 2, label: '调用校验', file: 1, note: 1, symbol: 'validate' }],
        flows: [{ title: '登录', steps: [1, 2] }],
      },
    }
    const arch = architectureInput.architecture!
    capture.mockResolvedValueOnce({
      ...guide,
      steps: [
        ...guide.steps,
        {
          title: '校验',
          summary: '校验输入',
          files: [{ path: 'src/login.ts', startLine: 3, code: 'const b = 2', notes: [{ line: 3, title: '校验', body: '说明' }] }],
        },
      ],
      architecture: { ...arch, edges: arch.edges.map(edge => ({ ...edge, verified: false })) },
    })
    await expect(turn.publish(architectureInput)).resolves.toMatchObject({ steps: 2 })
    expect(turn.instruction('srv')).toContain('architecture')
    expect(turn.instruction('srv')).toContain('verified')

    for (const prompt of ['/guide 请分析XX架构', '/guide 草稿\n\n架构：登录怎么实现的']) {
      const slashRow = { ...task(), prompt }
      const slashTurn = createGuideTurn(slashRow, project, () => [slashRow], new AbortController().signal, () => {})
      await expect(slashTurn.publish(input)).rejects.toThrow('architecture')
    }
  })

  it('includes a plain-language note example and lesson contract', () => {
    const row = task()
    const turn = createGuideTurn(row, project, () => [row], new AbortController().signal, () => {})
    const text = turn.instruction('srv')
    expect(text).toContain('不得照抄无关主题')
    expect(text).toContain('日常后果')
    expect(text).toContain('可选 detail')
    expect(text).toContain('lesson')
    expect(text).toContain('带我学')
    expect(text).toContain('initialView')
    expect(text).toContain('按钮只能减少当前页面的重复点击，重试时服务端仍需检查订单有没有处理过')
    expect(text).not.toContain('禁用按钮保证不重复提交')
  })

  it('detects initial view from explicit and natural requests', () => {
    expect(guideInitialView('/guide 带我学：登录')).toBe('learn')
    expect(guideInitialView('/guide 带我学：架构数据流')).toBe('learn')
    expect(guideInitialView('/guide 知识点：xx')).toBe('learn')
    expect(guideInitialView('我想学登录代码')).toBe('learn')
    expect(guideInitialView('带我学订单代码')).toBe('learn')
    expect(guideInitialView('/guide 时序图：下单')).toBe('sequence')
    expect(guideInitialView('/guide 数据流图：下单')).toBe('data')
    expect(guideInitialView('/guide ER图：用户')).toBe('er')
    expect(guideInitialView('/guide 数据库关系图：用户')).toBe('er')
    expect(guideInitialView('/guide 依赖分析：web')).toBe('dependencies')
    expect(guideInitialView('/guide 架构对比：v1 v2')).toBe('changes')
    expect(guideInitialView('/guide 架构变更：v2')).toBe('changes')
    // 斜杠后旧草稿取最后一个模式名前缀
    expect(guideInitialView('/guide 草稿\n时序图：下单')).toBe('sequence')
    expect(guideInitialView('/guide 架构：登录\n带你学\n时序图：下单')).toBe('sequence')
    expect(guideInitialView('/guide 架构对比：v1 v2')).toBe('changes')
    // 自然中文明确讲解指令
    expect(guideInitialView('帮我分析订单的时序图')).toBe('sequence')
    expect(guideInitialView('帮我分析订单的数据流')).toBe('data')
    expect(guideInitialView('帮我分析模块的依赖关系')).toBe('dependencies')
    expect(guideInitialView('帮我分析本次架构变化')).toBe('changes')
    expect(guideInitialView('画出订单的ER图')).toBe('er')
    // 顺带提数据流不改变 /guide 架构默认页
    expect(guideInitialView('/guide 架构：订单数据流')).toBeUndefined()
    // 不触发
    expect(guideInitialView('帮我开发订单功能')).toBeUndefined()
    expect(guideInitialView('修改订单的时序图实现')).toBeUndefined()
    expect(guideInitialView('不要生成时序图')).toBeUndefined()
    expect(guideInitialView('怎么实现架构导读')).toBeUndefined()
    expect(guideInitialView('> 帮我分析订单时序图')).toBeUndefined()
    expect(guideInitialView('今天聊聊数据流')).toBeUndefined()
    // 旧默认无 initialView
    expect(guideInitialView('/guide 登录流程')).toBeUndefined()
  })

  it('forces architecture for sequence/data flow and rejects missing lesson for learn', async () => {
    for (const prompt of ['/guide 时序图：下单', '帮我分析订单的数据流']) {
      const row = { ...task(), prompt }
      const turn = createGuideTurn(row, project, () => [row], new AbortController().signal, () => {})
      await expect(turn.publish(input)).rejects.toThrow('architecture')
    }
    // 数据流要求至少一条边带 data，缺失时给出可纠正错误
    const dataRow = { ...task(), prompt: '/guide 数据流图：下单' }
    const dataTurn = createGuideTurn(dataRow, project, () => [dataRow], new AbortController().signal, () => {})
    const archInput: CodeGuideInput = {
      ...input,
      steps: [
        { title: '入口', summary: '接收请求', files: [{ path: 'src/login.ts', fromLine: 1, toLine: 2, notes: [{ line: 1, title: '入口', body: '说明' }] }] },
        { title: '校验', summary: '校验输入', files: [{ path: 'src/login.ts', fromLine: 3, toLine: 4, notes: [{ line: 3, title: '校验', body: '说明' }] }] },
      ],
      architecture: {
        summary: '登录模块职责',
        edges: [{ from: 1, to: 2, label: '调用校验', file: 1, note: 1 }],
        flows: [{ title: '登录', steps: [1, 2] }],
      },
    }
    await expect(dataTurn.publish(archInput)).rejects.toThrow('data')
    const withData: CodeGuideInput = {
      ...archInput,
      architecture: {
        ...archInput.architecture!,
        edges: [{ from: 1, to: 2, label: '调用校验', file: 1, note: 1, data: '订单金额与用户信息' }],
      },
    }
    capture.mockResolvedValueOnce({ ...guide, steps: [guide.steps[0], guide.steps[0]], architecture: { ...withData.architecture!, edges: withData.architecture!.edges.map(edge => ({ ...edge, verified: false })) } })
    await expect(dataTurn.publish(withData)).resolves.toMatchObject({ steps: 2 })
    const learnRow = { ...task(), prompt: '/guide 带我学：登录' }
    const learnTurn = createGuideTurn(learnRow, project, () => [learnRow], new AbortController().signal, () => {})
    await expect(learnTurn.publish(input)).rejects.toThrow('lesson')
    expect(learnTurn.instruction('srv')).toContain('工具提交成功后在聊天只回复「练习已放在右侧，先试着预测结果。」')
    // 只有 view 为 learn 时才强制 lesson；其他引导里的“带我学”字样不强制
    const otherRow = { ...task(), prompt: '/guide 代码讲解：带我学这个函数' }
    const otherTurn = createGuideTurn(otherRow, project, () => [otherRow], new AbortController().signal, () => {})
    expect(guideInitialView(otherRow.prompt)).toBeUndefined()
    await expect(otherTurn.publish(input)).resolves.toMatchObject({ steps: 1 })
    const contrastRow = { ...task(), prompt: '/guide 架构对比：xxx' }
    const contrastTurn = createGuideTurn(contrastRow, project, () => [contrastRow], new AbortController().signal, () => {})
    expect(guideInitialView(contrastRow.prompt)).toBe('changes')
    await expect(contrastTurn.publish(input)).resolves.toMatchObject({ steps: 1 })
  })

  it('attaches host-computed initialView after capture and keeps old default', async () => {
    const row = { ...task(), prompt: '/guide ER图：用户' }
    const turn = createGuideTurn(row, project, () => [row], new AbortController().signal, () => {})
    await turn.publish(input)
    turn.finish()
    expect(row.codeGuides?.[0]?.initialView).toBe('er')

    const oldRow = task()
    const oldTurn = createGuideTurn(oldRow, project, () => [oldRow], new AbortController().signal, () => {})
    await oldTurn.publish(input)
    oldTurn.finish()
    expect(oldRow.codeGuides?.[0]?.initialView).toBeUndefined()
  })

  it('rewrites leading /guide into a natural-language prompt and separates the tool instruction', () => {
    const cases: [string, string][] = [
      ['/guide 架构：登录模块的调用', '架构：登录模块的调用'],
      ['  /GUIDE\n登录流程', '登录流程'],
      ['/guide', ''],
    ]
    for (const [prompt, rest] of cases) {
      const row = { ...task(), prompt }
      const turn = createGuideTurn(row, project, () => [row], new AbortController().signal, () => {})
      const sent = turn.prompt(prompt)
      expect(sent.startsWith('/')).toBe(false)
      expect(sent).toBe('请为下列内容生成导读。\n' + rest)
      expect(sent).not.toContain('mcp__srv__code_guide')
      expect(turn.instruction('srv')).toContain('mcp__srv__code_guide')
      expect(turn.instruction('srv')).toContain('顶层 summary')
      expect(row.prompt).toBe(prompt)
    }
    const normal = '架构：登录模块的调用'
    const row = { ...task(), prompt: normal }
    const turn = createGuideTurn(row, project, () => [row], new AbortController().signal, () => {})
    expect(turn.prompt(normal)).toBe(normal)
    expect(row.prompt).toBe(normal)
  })

  it('does not rewrite non-leading or incomplete /guide text', () => {
    for (const prompt of ['看下 /guide 架构', '/guides 架构', '/guide.md', '/guideX', '请/guide 架构']) {
      const row = { ...task(), prompt }
      const turn = createGuideTurn(row, project, () => [row], new AbortController().signal, () => {})
      expect(turn.prompt(prompt)).toBe(prompt)
    }
  })

  it('still fails an explicit request without a guide', () => {
    for (const prompt of ['/guide', '生成代码导读', '代码导读：登录']) {
      const row = { ...task(), prompt }
      const turn = createGuideTurn(row, project, () => [row], new AbortController().signal, () => {})
      expect(() => turn.finish()).toThrow('未生成代码导读')
    }
  })

  it('uses task project knowledge and same-name paths only for the guide instruction', () => {
    const otherId = '22222222-2222-4222-8222-222222222222'
    const row = { ...task(), prompt: '/guide src/price.ts' }
    const overviewFixture: GuideOverview = {
      settings: { auto: 'new', depth: 'adaptive' },
      topics: [
        {
          projectId: otherId,
          conversationId: id,
          taskId: id,
          guideId: id,
          step: 0,
          concept: '缓存失效',
          title: 'PRIVATE_OTHER_TITLE',
          status: 'known',
          reps: 1,
          occurrences: 1,
          path: 'src/price.ts',
          line: 12,
          automatic: false,
          updatedAt: 1,
        },
      ],
      total: 1,
      due: 0,
    }
    const turn = createGuideTurn(row, project, () => [row], new AbortController().signal, () => {}, overviewFixture)
    const text = turn.instruction('guide')
    expect(text).toContain('生活场景')
    for (const leaked of ['聚焦机制', 'PRIVATE_OTHER_TITLE', '缓存失效', otherId]) {
      expect(text).not.toContain(leaked)
    }

    const ownOverview: GuideOverview = {
      ...overviewFixture,
      topics: [
        {
          ...overviewFixture.topics[0],
          projectId: row.projectId,
          title: 'PRIVATE_CURRENT_TITLE',
        },
      ],
      total: 1,
    }
    const ownTurn = createGuideTurn(row, project, () => [row], new AbortController().signal, () => {}, ownOverview)
    expect(ownTurn.instruction('guide')).toContain('聚焦机制')
    expect(ownTurn.instruction('guide')).not.toContain('PRIVATE_CURRENT_TITLE')
  })
})

describe('guideSummary', () => {
  it('keeps only id, title, steps and file count', () => {
    const summary = guideSummary({ ...guide, summary: '仅在导读里显示的说明' })
    expect(summary).toEqual({ id, title: '登录流程', steps: 1, files: 1 })
    expect(Object.keys(summary).sort()).toEqual(['files', 'id', 'steps', 'title'])
    expect(JSON.stringify(summary)).not.toContain('说明')
    expect(JSON.stringify(summary)).not.toContain('const a')
    expect(JSON.stringify(summary)).not.toContain('git')
  })
})
