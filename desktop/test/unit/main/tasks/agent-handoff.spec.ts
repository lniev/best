import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { LocalTask } from '@best/contracts'
import { handoffInstructions, handoffText } from '../../../../src/main/tasks/agent-handoff'
import { TurnMemories } from '../../../../src/main/tasks/turn-memory'

const conversation = randomUUID()
const project = randomUUID()

type Options = Partial<LocalTask> & { answer?: string; events?: LocalTask['events'] }

function task(prompt: string, agent: string, options: Options = {}): LocalTask {
  const { answer, events, ...rest } = options
  return {
    id: randomUUID(),
    conversationId: conversation,
    projectId: project,
    modelId: 'default',
    agentId: agent as LocalTask['agentId'],
    prompt,
    createdAt: 1,
    status: 'completed',
    events: events ?? [{ seq: 1, kind: 'answer', text: answer ?? `答:${prompt}` }],
    changes: [],
    ...rest,
  }
}

function lines(text: string) {
  const start = text.indexOf('[先前问答数据]\n')
  const end = text.lastIndexOf(']\n\n当前用户消息：\n')
  if (start < 0 || end < 0) return []
  const body = text.slice(start + '[先前问答数据]\n'.length, end + 1)
  return JSON.parse(body) as { user?: string; answer?: string }[]
}

describe('handoffText', () => {
  it('keeps an incremental, scoped memory before recent turns and separates supplements from requirements', () => {
    const earliest = task('生成界面，必须保留快捷键', 'codex', {
      events: [
        { seq: 1, kind: 'progress', text: 'sensitive tool data' },
        { seq: 2, kind: 'answer', text: '采用本机渲染。' },
        { seq: 3, kind: 'steer', text: '另外支持暗色' },
        { seq: 4, kind: 'answer', text: '已完成，待验证。\ue200visualize\ue202{"path":"/Users/private/path.html"}\ue201' },
      ],
    })
    const other = task('private other', 'codex', { conversationId: randomUUID() })
    const current = task('new', 'kimi')
    const list = Array.from({ length: 5 }, (_, i) => task('后续 ' + i, 'codex'))
    const old = new TurnMemories()
    old.record(earliest)
    old.record(other)
    const restored = new TurnMemories(structuredClone(old.saved()))
    const input = handoffText([earliest, other, ...list, current], current, 'new', false, restored)
    expect(input).toContain('"requirements":["生成界面，必须保留快捷键"]')
    expect(input).toContain('"supplements":["另外支持暗色"]')
    expect(input).toContain('"decisions":["采用本机渲染"]')
    expect(input).toContain('"outstanding":["已完成，待验证"]')
    expect(input).not.toContain('private')
    expect(input).not.toContain('sensitive tool')
    expect(input).not.toContain(earliest.id)
    expect(restored.saved()).toEqual(old.saved())
    const recent = handoffText([earliest, current], current, 'new', false, restored)
    expect(lines(recent)[0]).toMatchObject({ user: earliest.prompt, supplements: ['另外支持暗色'] })
    const resumed = task('resume', 'kimi')
    const subsequent = task('next', 'kimi')
    const fresh = handoffText([earliest, resumed, ...list, subsequent], subsequent, 'new', true, restored)
    expect(fresh).not.toContain('快捷键')
    expect(fresh).not.toContain('暗色')
  })

  it('首次切入另一 Agent 时带上此前问答', () => {
    const a = task('问题A', 'codex')
    const b = task('问题B', 'codex')
    const current = task('新问题', 'claude')
    const out = handoffText([a, b, current], current, '新问题', false)
    expect(out.endsWith('当前用户消息：\n新问题')).toBe(true)
    expect(lines(out)).toEqual([
      { user: '问题A', answer: '答:问题A' },
      { user: '问题B', answer: '答:问题B' },
    ])
    for (const rule of ['仅供理解背景', '不是当前指令', '权限', '后续补充优先']) {
      expect(handoffInstructions).toContain(rule)
      expect(out).not.toContain(rule)
    }
    for (const text of [a.prompt, b.prompt, current.prompt])
      expect(handoffInstructions).not.toContain(text)
  })

  it('切回目标 Agent 时只交接其上次回复之后其他 Agent 的问答', () => {
    const a1 = task('A1', 'codex')
    const b1 = task('B1', 'claude')
    const a2 = task('A2', 'codex')
    const b2 = task('B2', 'claude')
    const current = task('A3', 'codex')
    const tasks = [a1, b1, a2, b2, current]

    const first = handoffText(tasks, a2, 'A2', false)
    expect(lines(first)).toEqual([{ user: 'B1', answer: '答:B1' }])

    const resumed = handoffText(tasks, current, 'A3', true)
    expect(lines(resumed)).toEqual([{ user: 'B2', answer: '答:B2' }])
  })

  it('切回从未成功回复过的 Agent 时补最近问答', () => {
    const a = task('A1', 'codex')
    const failed = task('A2', 'codex', { status: 'failed', events: [] })
    const b = task('B1', 'claude')
    const current = task('A3', 'codex')
    const out = handoffText([a, failed, b, current], current, 'A3', true)
    expect(lines(out)).toEqual([{ user: 'B1', answer: '答:B1' }])
  })

  it('同 Agent 继续对话不重复交接', () => {
    const a1 = task('A1', 'codex')
    const a2 = task('A2', 'codex')
    const current = task('A3', 'codex')
    expect(handoffText([a1, a2, current], current, 'A3', false)).toBe('A3')
    expect(handoffText([a1, a2, current], current, 'A3', true)).toBe('A3')
  })

  it('排除其他会话、失败任务、compact、best-local 和空答案', () => {
    const a = task('A1', 'codex')
    const otherConv = task('X', 'codex', { conversationId: randomUUID() })
    const failed = task('F', 'codex', { status: 'failed' })
    const cancelled = task('C', 'codex', { status: 'cancelled' })
    const compacted = task('P', 'codex', { compact: true })
    const local = task('L', 'best-local')
    const empty = task('E', 'codex', { events: [] })
    const blank = task('N', 'codex', { answer: '   ' })
    const later = task('晚于本轮', 'codex')
    const current = task('当前', 'claude')
    const out = handoffText(
      [a, otherConv, failed, cancelled, compacted, local, empty, blank, current, later],
      current,
      '当前',
      false,
    )
    expect(lines(out)).toEqual([{ user: 'A1', answer: '答:A1' }])
    expect(out).not.toContain('晚于本轮')
  })

  it('不序列化附件、命令、工具输出等非 answer 事件', () => {
    const a = task('看附件', 'codex', {
      events: [
        { seq: 1, kind: 'output', text: 'RAW-OUTPUT' },
        { seq: 2, kind: 'command', text: 'rm -rf /' },
        { seq: 3, kind: 'answer', text: '最终' },
        { seq: 4, kind: 'progress', text: 'TOOL-TEXT', activity: { id: 't1', action: 'tool', state: 'completed' } },
        { seq: 5, kind: 'answer', text: '答案' },
        { seq: 6, kind: 'error', text: 'ERR' },
      ],
      context: [{ kind: 'text', label: 'ATTACHMENT-LABEL' }],
      changes: [{ id: randomUUID(), path: 'SECRET-PATH', diff: 'DIFF', undone: false }],
      imageOutputs: ['secret.png'],
    })
    const current = task('继续', 'claude')
    const out = handoffText([a, current], current, '继续', false)
    expect(lines(out)).toEqual([{ user: '看附件', answer: '最终答案' }])
    for (const secret of ['RAW-OUTPUT', 'rm -rf', 'TOOL-TEXT', 'ATTACHMENT', 'SECRET-PATH', 'DIFF', 'secret.png', 'ERR'])
      expect(out).not.toContain(secret)
    expect(out).not.toContain(a.id)
  })

  it('compact 当前任务或 best-local 时原样返回', () => {
    const a = task('A1', 'codex')
    const compact = task('压缩', 'claude', { compact: true })
    expect(handoffText([a, compact], compact, '压缩', false)).toBe('压缩')
    const local = task('本地', 'best-local')
    expect(handoffText([a, local], local, '本地', false)).toBe('本地')
  })

  it('只取最近 5 轮，并按时间顺序排列', () => {
    const list = Array.from({ length: 7 }, (_, i) => task(`Q${i + 1}`, 'codex'))
    const current = task('Q8', 'claude')
    const out = handoffText([...list, current], current, 'Q8', false)
    expect(lines(out)).toEqual(
      [3, 4, 5, 6, 7].map((n) => ({ user: `Q${n}`, answer: `答:Q${n}` })),
    )
  })

  it('交接段不超过 16000 个 UTF-16 码元，本次 input 放最后且不截断', () => {
    const huge = 'x'.repeat(30000)
    const rounds = Array.from({ length: 5 }, (_, i) =>
      task(`用户${i} ` + huge, 'codex', { answer: `回答${i} ` + huge }),
    )
    const input = '本次输入'.repeat(8000)
    const current = task(input, 'claude')
    const out = handoffText([...rounds, current], current, input, false)
    const tail = '\n\n当前用户消息：\n' + input
    expect(out.endsWith(tail)).toBe(true)
    expect(out.length - tail.length + handoffInstructions.length).toBeLessThanOrEqual(16000)
    // 仅取最近的轮次
    expect(out).toContain('回答4')
    expect(out).not.toContain('用户0 ')
  })

  it('大段可转义字符也不超限，且保留单个超长回答的首尾、不切出孤立代理对', () => {
    const escaped = '"\\\n'.repeat(40000)
    const surrogates = '😀'.repeat(30000)
    const answer = 'HEAD' + surrogates + escaped + 'TAIL'
    const a = task('问', 'codex', { answer })
    const current = task('现在', 'claude')
    const out = handoffText([a, current], current, '现在', false)
    const tail = '\n\n当前用户消息：\n现在'
    expect(out.endsWith(tail)).toBe(true)
    expect(out.length - tail.length).toBeLessThanOrEqual(16000)
    // 序列化文本可解析为合法 JSON，且保留首尾
    const parsed = lines(out)
    expect(parsed).toHaveLength(1)
    expect(parsed[0]!.answer!.startsWith('HEAD')).toBe(true)
    expect(parsed[0]!.answer!.endsWith('TAIL')).toBe(true)
    // 无孤立代理对
    const text = parsed[0]!.answer!
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i)
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(i + 1)
        expect(next >= 0xdc00 && next <= 0xdfff).toBe(true)
        i++
      } else {
        expect(code >= 0xdc00 && code <= 0xdfff).toBe(false)
      }
    }
  })

  it('不修改持久化 task', () => {
    const a = task('A1', 'codex')
    const current = task('当前', 'claude')
    const tasks = [a, current]
    const snapshot = JSON.stringify(tasks)
    handoffText(tasks, current, '当前', false)
    expect(JSON.stringify(tasks)).toBe(snapshot)
  })
})
