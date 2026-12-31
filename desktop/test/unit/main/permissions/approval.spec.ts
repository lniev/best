import type { LocalQuestion, LocalTask } from '@best/contracts'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApprovalQueue } from '../../../../src/main/permissions/approval'
import { ExecutionDeadline } from '../../../../src/main/permissions/execution-deadline'

function task(id: string): LocalTask {
  return {
    id, projectId: 'p', conversationId: id, agentId: 'kimi', modelId: 'default',
    createdAt: 1, prompt: '检查', status: 'running', events: [], changes: [],
  }
}

const prompt = { source: 'Kimi', title: '执行命令', detail: '命令' }
const questions: LocalQuestion[] = [
  {
    header: '功能范围', question: '要保留现有功能吗？', multiSelect: false,
    options: [
      { label: '全部保留 (Recommended)', description: '保留筛选和搜索' },
      { label: '精简', description: '只保留列表' },
    ],
  },
  {
    header: '顶部操作', question: '要保留哪些操作？', multiSelect: true,
    options: [{ label: '切换项目', description: '选择项目' }, { label: '刷新', description: '刷新文件' }],
  },
]
const waitMs = 5 * 60_000

beforeEach(() => vi.useFakeTimers({ toFake: ['performance', 'Date', 'setTimeout', 'clearTimeout'] }))
afterEach(() => vi.useRealTimers())

it('keeps questions separate from grants and waits for the whole task queue before resuming', async () => {
  const a = task('a')
  const waiting = vi.fn(), failed = vi.fn()
  const queue = new ApprovalQueue(() => {}, { waiting, failed })
  const signal = new AbortController().signal
  let granted = false
  const approve = () => queue.ask(a, { ...prompt, persist: '始终允许' }, signal, () => granted, () => (granted = true))
  const first = approve()
  const answers = queue.askQuestions(a, questions, 'Claude Code', signal)
  const last = approve()
  const permissionId = queue.view!.id
  expect(() => queue.answerQuestions(permissionId, null)).toThrow()
  vi.advanceTimersByTime(waitMs - 1)
  queue.decide(permissionId, 'project')
  const id = queue.view!.id
  expect(queue.view).toEqual({
    id, taskId: a.id, title: '请回答问题', detail: '', source: 'Claude Code',
    questions, expiresAt: Date.now() + waitMs,
  })
  expect(() => queue.answerQuestions(permissionId, null)).toThrow('已失效')
  for (const choice of ['deny', 'once', 'session', 'project'] as const)
    expect(() => queue.decide(id, choice)).toThrow('回答')
  vi.advanceTimersByTime(waitMs - 1)
  expect(a.status).toBe('waiting')
  const reply = [{ selected: [0] }, { selected: [1, 0], text: '补充操作' }]
  queue.answerQuestions(id, reply)
  expect(await Promise.all([first, answers, last])).toEqual([true, reply, true])
  expect(() => queue.answerQuestions(id, reply)).toThrow('已失效')
  expect(waiting.mock.calls).toEqual([[a, true], [a, false]])
  expect(failed).not.toHaveBeenCalled()
  expect(a.status).toBe('running')
  expect(queue.view).toBeUndefined()
  expect(vi.getTimerCount()).toBe(0)
})

it('validates answer count, choice indexes, single/multiple selection and custom text against the live questions', async () => {
  const a = task('a')
  const queue = new ApprovalQueue(() => {})
  const signal = new AbortController().signal
  expect(() => queue.askQuestions(a, [], 'Claude', signal)).toThrow('问题格式无效')
  expect(a.status).toBe('running')
  const pending = queue.askQuestions(a, questions, 'Claude', signal)
  const id = queue.view!.id
  const one = { selected: [0] }
  for (const invalid of [
    [], [one], [one, one, one],
    [{ selected: [] }, one], [one, { selected: [], text: ' ' }],
    [{ selected: [0, 1] }, one], [{ selected: [1], text: '重复回答' }, one],
    [one, { selected: [1, 1] }], [one, { selected: [-1] }], [one, { selected: [0.5] }],
    [one, { selected: [2] }], [one, { selected: [], text: 'a'.repeat(2001) }],
  ]) {
    expect(() => queue.answerQuestions(id, invalid)).toThrow()
    expect(queue.view?.id).toBe(id)
  }
  queue.answerQuestions(id, [{ selected: [], text: '   另一个方案   ' }, one])
  expect(await pending).toEqual([{ selected: [], text: '另一个方案' }, one])
  expect(a.events).toEqual([])
})

it('expires only the active question, including a delayed answer, without leaking the question or answer', async () => {
  const a = task('a')
  const failed = vi.fn()
  const queue = new ApprovalQueue(() => {}, { waiting: vi.fn(), failed })
  const signal = new AbortController().signal
  const first = queue.askQuestions(a, questions, 'Claude', signal)
  const second = queue.askQuestions(a, questions, 'Claude', signal)
  const id = queue.view!.id
  vi.advanceTimersByTime(waitMs)
  expect(await first).toBeNull()
  expect(queue.view?.id).not.toBe(id)
  expect(queue.view?.expiresAt).toBe(Date.now() + waitMs)
  vi.setSystemTime(Date.now() + waitMs)
  queue.answerQuestions(queue.view!.id, [{ selected: [], text: 'private' }, { selected: [1] }])
  expect(await second).toBeNull()
  expect(failed).toHaveBeenCalledTimes(2)
  for (const [, message] of failed.mock.calls) {
    expect(message).toContain('超时')
    expect(message).not.toMatch(/授权|审批|private|现有功能/)
  }
  expect(queue.view).toBeUndefined()
  expect(a.status).toBe('running')
  expect(vi.getTimerCount()).toBe(0)
})

it('cancels questions by user, signal or task without granting permissions or disturbing another task', async () => {
  const a = task('a'), b = task('b')
  const waiting = vi.fn(), failed = vi.fn(), accept = vi.fn(() => true)
  const queue = new ApprovalQueue(() => {}, { waiting, failed })
  const ctl = new AbortController(), other = new AbortController()
  const first = queue.askQuestions(a, questions, 'Claude', ctl.signal)
  const cancelled = queue.askQuestions(b, questions, 'Claude', other.signal)
  const second = queue.askQuestions(a, questions, 'Claude', ctl.signal)
  const permission = queue.ask(a, prompt, ctl.signal, () => true, accept)
  const id = queue.view!.id
  other.abort()
  expect(queue.view?.id).toBe(id)
  queue.answerQuestions(id, null)
  expect(queue.view?.questions).toEqual(questions)
  queue.clear(a)
  expect(await Promise.all([first, cancelled, second, permission])).toEqual([null, null, null, false])
  expect(waiting.mock.calls).toEqual([[a, true], [b, true], [b, false], [a, false]])
  expect(accept).not.toHaveBeenCalled()
  expect(failed).not.toHaveBeenCalled()
  expect(queue.view).toBeUndefined()
  expect(vi.getTimerCount()).toBe(0)
})

it('withdraws the live question immediately when the tool cancels and ignores its late reply', async () => {
  const a = task('a')
  const controller = new AbortController()
  const queue = new ApprovalQueue(() => {})
  const pending = queue.askQuestions(a, questions, 'Claude', controller.signal)
  const id = queue.view!.id
  const next = queue.askQuestions(a, questions, 'Claude', new AbortController().signal)
  controller.abort()
  expect(await pending).toBeNull()
  expect(a.status).toBe('waiting')
  expect(() => queue.answerQuestions(id, [{ selected: [0] }, { selected: [1] }])).toThrow('已失效')
  queue.answerQuestions(queue.view!.id, null)
  expect(await next).toBeNull()
  expect(a.status).toBe('running')
  expect(vi.getTimerCount()).toBe(0)
})

it('charges only execution time and resumes after the last request even when decisions are interleaved', async () => {
  const a = task('a'), b = task('b')
  const deadline = new ExecutionDeadline(30 * 60_000)
  const waiting = vi.fn((task: LocalTask, value: boolean) => {
    if (task === a) deadline.setWaiting(value)
  })
  const failed = vi.fn()
  const queue = new ApprovalQueue(() => {}, { waiting, failed })
  vi.advanceTimersByTime(30 * 60_000 - 25)
  const first = queue.ask(a, prompt, deadline.signal, () => false, () => true)
  const other = queue.ask(b, prompt, new AbortController().signal, () => false, () => true)
  const last = queue.ask(a, prompt, deadline.signal, () => false, () => true)
  expect(queue.view?.expiresAt).toBe(Date.now() + waitMs)
  vi.advanceTimersByTime(waitMs - 1)
  queue.decide(queue.view!.id, 'once')
  expect(a.status).toBe('waiting')
  expect(queue.view).toMatchObject({ taskId: 'b', expiresAt: Date.now() + waitMs })
  vi.advanceTimersByTime(waitMs - 1)
  queue.decide(queue.view!.id, 'deny')
  expect(b.status).toBe('running')
  vi.advanceTimersByTime(waitMs - 1)
  expect(deadline.signal.aborted).toBe(false)
  queue.decide(queue.view!.id, 'once')
  expect(await Promise.all([first, other, last])).toEqual([true, false, true])
  expect(failed).not.toHaveBeenCalled()
  expect(waiting.mock.calls).toEqual([[a, true], [b, true], [b, false], [a, false]])
  expect(a.status).toBe('running')
  vi.advanceTimersByTime(24)
  expect(deadline.signal.aborted).toBe(false)
  vi.advanceTimersByTime(1)
  expect(deadline.signal.reason?.name).toBe('TimeoutError')
})

it('reports expiration once and rejects an expired click even when the event loop has delayed the timer', async () => {
  const a = task('a')
  const failed = vi.fn(), accept = vi.fn(() => true)
  const queue = new ApprovalQueue(() => {}, { waiting: vi.fn(), failed })
  for (const delayed of [false, true]) {
    const response = queue.ask(a, prompt, new AbortController().signal, () => false, accept)
    const id = queue.view!.id
    if (delayed) {
      vi.setSystemTime(Date.now() + waitMs)
      queue.decide(id, 'once')
    } else vi.advanceTimersByTime(waitMs)
    expect(await response).toBe(false)
    expect(a.status).toBe('running')
    expect(() => queue.decide(id, 'once')).toThrow('已失效')
  }
  expect(failed).toHaveBeenCalledTimes(2)
  expect(failed).toHaveBeenCalledWith(a, expect.stringContaining('超时'))
  expect(accept).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('reports rejected or invalidated approvals without exposing details or treating cancellation as failure', async () => {
  const a = task('a')
  const failed = vi.fn(), waiting = vi.fn()
  const queue = new ApprovalQueue(() => {}, { waiting, failed })
  const ctl = new AbortController()
  for (const accept of [() => false, () => { throw new Error('private') }]) {
    const response = queue.ask(a, prompt, ctl.signal, () => false, accept)
    queue.decide(queue.view!.id, 'once')
    expect(await response).toBe(false)
  }
  const pending = [1, 2].map(() => queue.ask(a, prompt, ctl.signal, () => false, () => true))
  ctl.abort()
  expect(await Promise.all(pending)).toEqual([false, false])
  expect(failed).toHaveBeenCalledTimes(2)
  expect(failed).toHaveBeenCalledWith(a, expect.stringContaining('授权未生效'))
  expect(JSON.stringify(failed.mock.calls)).not.toContain('private')
  expect(waiting).toHaveBeenCalledTimes(6)
  expect(queue.view).toBeUndefined()
  expect(vi.getTimerCount()).toBe(0)
})

it('does not revive execution after disposal and keeps an independent abort signal live while paused', () => {
  const deadline = new ExecutionDeadline(10)
  const cancelled = new AbortController()
  const signal = AbortSignal.any([cancelled.signal, deadline.signal])
  deadline.setWaiting(true)
  vi.advanceTimersByTime(waitMs)
  expect(signal.aborted).toBe(false)
  cancelled.abort()
  expect(signal.aborted).toBe(true)
  deadline.dispose()
  deadline.setWaiting(false)
  vi.advanceTimersByTime(waitMs)
  expect(deadline.signal.aborted).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
})
