import { randomBytes, randomUUID } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  CodeGuide,
  CodeGuideInput,
  GuideDecisions,
  GuideOverview,
  GuideTopic,
  LocalTask,
} from '@best/contracts'
import type { Project } from '../../../../../src/main/projects/access'
import { captureCodeGuide } from '../../../../../src/main/plugins/code-guide/capture'
import { createGuideTurn } from '../../../../../src/main/plugins/code-guide/turn'

vi.mock('../../../../../src/main/plugins/code-guide/capture', () => ({ captureCodeGuide: vi.fn() }))
vi.mock(import('../../../../../src/main/plugins/code-guide/embedding'), async (importOriginal) => ({
  ...(await importOriginal()),
  embedTexts: async (texts: readonly string[]) =>
    texts.map((text) => {
      if (text.includes('输入') && text.includes('当前说明')) return new Float32Array([0.6, 0.8, 0, 0])
      if (text.includes('输入')) return new Float32Array([1, 0, 0, 0])
      if (text.includes('当前说明')) return new Float32Array([0, 0, 0.6, 0.8])
      return new Float32Array([0, 0, 1, 0])
    }),
}))

const capture = vi.mocked(captureCodeGuide)
const project: Project = { root: '/tmp/project', name: 'project' }
const id = '11111111-1111-4111-8111-111111111111'
const guideId = '22222222-2222-4222-8222-222222222222'
const names = ['校验输入', '建立会话'] as const
const reviewedNames = ['验证输入', '创建会话'] as const
type Relation = GuideDecisions['decisions'][number]['relation']

function row(): LocalTask {
  return {
    id,
    projectId: id,
    conversationId: id,
    agentId: 'acp',
    modelId: 'default',
    prompt: '/guide',
    createdAt: 1,
    status: 'running',
    guide: true,
    events: [],
    changes: [],
  }
}

const input: CodeGuideInput = {
  title: '登录流程',
  steps: reviewedNames.map((title, index) => ({
    title,
    summary: '说明' + title,
    files: [
      {
        path: index === 0 ? 'src/login.ts' : 'src/session.ts',
        fromLine: 1,
        toLine: 2,
        notes: [{ line: 1, title: '入口', body: '说明' }],
      },
    ],
  })),
}

function captureGuide(data: CodeGuideInput): CodeGuide {
  return {
    id: data.title === input.title ? guideId : randomUUID(),
    title: data.title,
    steps: data.steps.map((step) => ({
      title: step.title,
      summary: step.summary,
      files: step.files.map((file) => ({
        path: file.path,
        startLine: file.fromLine,
        code: 'const a = 1',
        notes: file.notes,
      })),
      definition: { description: '当前说明', learningGoal: '当前学习目标', category: '工程' },
    })),
  }
}

function topic(name: string, step: number): GuideTopic {
  return {
    projectId: id,
    conversationId: id,
    taskId: id,
    guideId,
    step,
    concept: name,
    title: 'PRIVATE_TITLE',
    status: 'new',
    reps: 0,
    occurrences: 1,
    path: 'PRIVATE_PATH',
    line: 1,
    automatic: false,
    updatedAt: 1,
    conceptId: randomBytes(32).toString('hex'),
    definition: {
      description: '概念描述',
      learningGoal: '识别原理',
      category: 'PRIVATE_CATEGORY',
      aliases: ['PRIVATE_ALIAS'],
    },
    sources: [
      {
        projectId: id,
        taskId: id,
        conversationId: id,
        guideId,
        step,
        name: 'PRIVATE_SOURCE',
        title: 'PRIVATE_SOURCE_TITLE',
        path: 'PRIVATE_SOURCE_PATH',
        line: 1,
      },
    ],
  }
}

function overview(): GuideOverview {
  return {
    settings: { auto: 'off', depth: 'standard' },
    topics: names.map((name, step) => topic(name, step)),
    total: 2,
    due: 0,
  }
}

function setup(view: GuideOverview = overview(), projectNames: string[] = []) {
  const row0 = row()
  const controller = new AbortController()
  const turn = createGuideTurn(
    row0,
    project,
    () => [row0],
    controller.signal,
    () => {},
    view,
    new Map(),
    () => ({ overview: view, projectNames }),
  )
  return { row0, turn, controller, view }
}

function decisions(tokens: readonly string[], relation: Relation): GuideDecisions {
  return { decisions: tokens.map((token) => ({ token, relation })) }
}

beforeEach(() => {
  capture.mockReset()
  capture.mockImplementation(async (data) => captureGuide(data))
})

describe('createGuideTurn review and confirm', () => {
  it('publishes a minimal idempotent review without private fields', async () => {
    const { turn } = setup()
    const first = await turn.publish(input)
    const second = await turn.publish(input)
    expect(first.review!.map((item) => item.step)).toEqual([1, 2])
    expect(first.review!.map((item) => item.candidate)).toEqual(
      names.map((name) => ({
        name,
        description: '概念描述',
        learningGoal: '识别原理',
      })),
    )
    expect(first.review!.map((item) => item.token).every((token) => /^[0-9a-f]{32}$/.test(token))).toBe(true)
    const text = JSON.stringify(first.review)
    for (const leaked of ['PRIVATE_', 'conceptId', 'score', 'status', 'sources', 'src/', 'match', 'new']) {
      expect(text).not.toContain(leaked)
    }
    for (const item of first.review!) {
      expect(Object.keys(item).sort()).toEqual(['candidate', 'step', 'token'])
    }
    expect(second).toEqual(first)
    expect(capture).toHaveBeenCalledTimes(1)
  })

  it('confirms a reversed complete set once and persists each step', async () => {
    const { turn, row0, view } = setup()
    const tokens = (await turn.publish(input)).review!.map((item) => item.token)
    const request = decisions([tokens[1], tokens[0]], 'same')
    expect(turn.confirm(request)).toEqual({ id: guideId, title: '登录流程', steps: 2 })
    expect(() => turn.confirm(request)).toThrow()
    expect(await turn.publish(input)).toEqual({ id: guideId, title: '登录流程', steps: 2 })
    turn.finish()
    const steps = row0.codeGuides![0].steps
    expect(steps.map((step) => step.match)).toEqual(['agent', 'agent'])
    expect(steps.map((step) => step.conceptId)).toEqual(view.topics.map((entry) => entry.conceptId))
  })

  it('reviews a complete reversed mixed decision and links related only', async () => {
    const { turn, row0, view } = setup()
    const tokens = (await turn.publish(input)).review!.map((item) => item.token)
    const request: GuideDecisions = {
      decisions: [
        { token: tokens[1], relation: 'related' },
        { token: tokens[0], relation: 'different' },
      ],
    }
    expect(turn.confirm(request)).toEqual({ id: guideId, title: '登录流程', steps: 2 })
    turn.finish()
    const [s0, s1] = row0.codeGuides![0].steps
    const oldIds = view.topics.map((entry) => entry.conceptId)
    expect(s0.separateFrom).toEqual([view.topics[0].conceptId])
    expect(s0.separateFrom).not.toContain(view.topics[1].conceptId)
    expect(s1.definition?.related).toContain(names[1])
    expect(s1.separateFrom).toBeUndefined()
    expect(s0.conceptId).not.toBe(oldIds[0])
    expect(s1.conceptId).not.toBe(oldIds[1])
  })

  it('rejects missing, forged, duplicate or extra fields then accepts the original', async () => {
    const { turn } = setup()
    const [t0, t1] = (await turn.publish(input)).review!.map((item) => item.token)
    const valid = decisions([t0, t1], 'same')
    const bad: unknown[] = [
      decisions([t0], 'same'),
      decisions([randomBytes(16).toString('hex'), t1], 'same'),
      decisions([t0, t0], 'same'),
      {
        decisions: [
          { token: t0, relation: 'same', extra: 1 },
          { token: t1, relation: 'same' },
        ],
      },
      { decisions: valid.decisions, extra: true },
      {
        decisions: [
          { token: t0, relation: 'bad' },
          { token: t1, relation: 'same' },
        ],
      },
    ]
    for (const request of bad) expect(() => turn.confirm(request as GuideDecisions)).toThrow()
    expect(turn.confirm(valid)).toMatchObject({ id: guideId, steps: 2 })
  })

  it('rejects tokens mixed across turns and drafts', async () => {
    const first = setup()
    const second = setup()
    const draft = { ...input, title: '另一份草稿' }
    const a = (await first.turn.publish(input)).review!.map((item) => item.token)
    const b = (await second.turn.publish(input)).review!.map((item) => item.token)
    const c = (await second.turn.publish(draft)).review!.map((item) => item.token)
    expect(() => first.turn.confirm(decisions([a[0], b[1]], 'same'))).toThrow()
    expect(() => second.turn.confirm(decisions([a[0], b[1]], 'same'))).toThrow()
    expect(() => second.turn.confirm(decisions([b[0], c[1]], 'same'))).toThrow()
    expect(first.turn.confirm(decisions(a, 'same'))).toMatchObject({ steps: 2 })
    expect(second.turn.confirm(decisions(b, 'same'))).toMatchObject({ steps: 2 })
    expect(second.turn.confirm(decisions(c, 'same'))).toMatchObject({ steps: 2 })
    second.turn.finish()
    expect(second.row0.codeGuides?.map((g) => g.title)).toEqual([input.title, draft.title])
  })

  it('reviews cross-project and mixed sources and confirms both as same', async () => {
    const view = overview()
    const foreign = randomUUID()
    view.topics[0].sources![0].projectId = foreign
    view.topics[1].sources!.push({ ...view.topics[1].sources![0], projectId: foreign })
    const { turn, row0 } = setup(view)
    const reviewed = await turn.publish(input)
    expect(reviewed.review!.map((item) => item.step)).toEqual([1, 2])
    expect(reviewed.review!.map((item) => item.candidate)).toEqual(
      names.map((name) => ({
        name,
        description: '概念描述',
        learningGoal: '识别原理',
      })),
    )
    expect(JSON.stringify(reviewed.review)).not.toContain(foreign)
    const tokens = reviewed.review!.map((item) => item.token)
    expect(turn.confirm(decisions(tokens, 'same'))).toEqual({
      id: guideId,
      title: '登录流程',
      steps: 2,
    })
    turn.finish()
    const [s0, s1] = row0.codeGuides![0].steps
    expect([s0.match, s1.match]).toEqual(['agent', 'agent'])
    expect([s0.conceptId, s1.conceptId]).toEqual(view.topics.map((entry) => entry.conceptId))
  })

  it('generalizes project names in published review cards and keeps only review fields', async () => {
    const view = overview()
    view.topics[0].concept = 'Atlas 项目的校验输入'
    view.topics[0].sources![0].name = 'Atlas 项目的校验输入'
    view.topics[0].definition!.aliases = ['Atlas 项目的别名']
    view.topics[1].sources!.push({ ...view.topics[1].sources![0], projectId: randomUUID() })
    const { turn } = setup(view, ['Atlas'])
    const reviewed = await turn.publish(input)
    expect(reviewed.review!.map((item) => item.step)).toEqual([1, 2])
    expect(reviewed.review!.map((item) => item.candidate)).toEqual([
      { name: '校验输入', description: '概念描述', learningGoal: '识别原理' },
      { name: '建立会话', description: '概念描述', learningGoal: '识别原理' },
    ])
    expect(reviewed.review!.map((item) => Object.keys(item.candidate).sort())).toEqual([
      ['description', 'learningGoal', 'name'],
      ['description', 'learningGoal', 'name'],
    ])
    expect(JSON.stringify(reviewed.review)).not.toContain('Atlas')
    const tokens = reviewed.review!.map((item) => item.token)
    expect(turn.confirm(decisions(tokens, 'same'))).toEqual({
      id: guideId,
      title: '登录流程',
      steps: 2,
    })
  })

  it('invalidates old tokens after a source is revoked or changes before confirm or repeat publish', async () => {
    const revokedView = overview()
    const revoked = setup(revokedView)
    const revokedTokens = (await revoked.turn.publish(input)).review!.map((item) => item.token)
    revokedView.topics = revokedView.topics.slice(1)
    revokedView.total = revokedView.topics.length
    expect(() => revoked.turn.confirm(decisions(revokedTokens, 'same'))).toThrow()
    revoked.turn.finish()
    expect(revoked.row0.codeGuides![0].steps.map((step) => step.match)).toEqual(['new', 'new'])

    const changedView = overview()
    const changed = setup(changedView)
    const changedTokens = (await changed.turn.publish(input)).review!.map((item) => item.token)
    changedView.topics[0].sources = [{ ...changedView.topics[0].sources![0], projectId: randomUUID() }]
    expect(() => changed.turn.confirm(decisions(changedTokens, 'same'))).toThrow()
    await expect(changed.turn.publish(input)).rejects.toThrow()
    changed.turn.finish()
    expect(changed.row0.codeGuides![0].steps.map((step) => step.match)).toEqual(['new', 'new'])
  })

  it('finishes without review keeping new IDs and rejects stale confirm', async () => {
    const { turn, row0, view } = setup()
    const tokens = (await turn.publish(input)).review!.map((item) => item.token)
    const oldIds = view.topics.map((entry) => entry.conceptId)
    turn.finish()
    expect(row0.codeGuides).toHaveLength(1)
    const steps = row0.codeGuides![0].steps
    expect(steps).toHaveLength(2)
    expect(steps.every((step) => step.match === 'new')).toBe(true)
    expect(steps.every((step) => step.conceptId !== undefined && !oldIds.includes(step.conceptId))).toBe(true)
    expect(() => turn.confirm(decisions(tokens, 'same'))).toThrow()
  })

  it('rejects confirm after the signal aborts', async () => {
    const { turn, controller } = setup()
    const tokens = (await turn.publish(input)).review!.map((item) => item.token)
    controller.abort()
    expect(() => turn.confirm(decisions(tokens, 'same'))).toThrow()
  })
})
