import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as settled } from 'node:timers/promises'
import { localCommandSchema, localSnapshotSchema, type LocalCommand } from '@best/contracts'
import { afterEach, expect, it, vi } from 'vitest'
import type { HostAdapter, HostTurn } from '../../../../src/main/agent/registry'
import { AgentManager, type ManagerOptions } from '../../../../src/main/tasks/manager'
import { localToolsAvailable } from '../../../../src/main/projects/access'

vi.mock('../../../../src/main/browser/mcp', () => ({
  startBrowserMcp: vi.fn(async () => {
    await Promise.resolve()
    return {
      mcp: { name: 'best-browser-ui-check', url: 'http://127.0.0.1:1234/mcp', token: 'test-browser' },
      dispose() {},
    }
  }),
}))

const directories = new Set<string>()
const managers = new Set<AgentManager>()
afterEach(async () => {
  await Promise.all([...managers].map((manager) => manager.stop()))
  managers.clear()
  vi.useRealTimers()
  for (const dir of directories) rmSync(dir, { recursive: true, force: true })
  directories.clear()
})

async function setup(run: HostAdapter['run'], userId = 1, bindBrowser?: ManagerOptions['bindBrowser']) {
  const adapter: HostAdapter = {
    info: {
      id: 'codex',
      name: 'Codex',
      available: true,
      resume: true,
      models: [
        { id: 'default', name: 'Default' },
        { id: 'other', name: 'Other', efforts: ['low'], images: false },
      ],
    },
    executable: '/fixture/codex',
    run,
  }
  const confirm = vi.fn(async (_title: string, _detail: string, _signal: AbortSignal) => true)
  const choose = vi.fn(async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-manager-'))
    directories.add(root)
    return root
  })
  const manager = new AgentManager({
    userId,
    valid: () => true,
    notify: () => {},
    confirm,
    engines: [
      adapter,
      { ...adapter, info: { ...adapter.info, id: 'claude', name: 'Claude Code' } },
      {
        ...adapter,
        info: { ...adapter.info, id: 'kimi', name: 'Kimi Code' },
        executable: '/fixture/kimi acp',
      },
    ],
    choose,
    ...(bindBrowser ? { bindBrowser } : {}),
  })
  managers.add(manager)
  const request = manager.request.bind(manager)
  const projectId = (await request({ op: 'pick' })).projects[0].id
  const start = {
    op: 'start',
    agentId: 'codex',
    modelId: 'default',
    projectId,
    prompt: '读取项目',
    taskId: randomUUID(),
  } as const
  async function snapshot() {
    await settled()
    return localSnapshotSchema.parse(await request({ op: 'snapshot' }))
  }
  return { request, start, snapshot, confirm, choose, manager }
}

it('resumes the original user, engine and project with an explicitly selected available model', async () => {
  const run = vi.fn(async (turn: HostTurn) => {
    turn.bind('private-native-thread')
    turn.emit('answer', '读取成功')
  })
  const { request, start, snapshot, confirm } = await setup(run)
  await request(start)
  expect((await request(start)).tasks).toHaveLength(1)
  const completed = await snapshot()
  expect(completed.approval).toBeUndefined()
  expect(run).toHaveBeenCalledOnce()
  const { conversationId } = completed.tasks[0]
  expect(completed.tasks[0].status).toBe('completed')
  expect(JSON.stringify(completed)).not.toContain('private-native-thread')
  expect(run.mock.calls[0][0].nativeId).toBeUndefined()
  await request(start)
  await expect(request({ ...start, prompt: 'different' })).rejects.toThrow()
  const next = { ...start, conversationId, taskId: randomUUID(), prompt: '继续' }
  const otherProject = (await request({ op: 'pick' })).projects[1].id
  await expect(request({ ...next, projectId: otherProject })).rejects.toThrow()
  await expect(request({ ...next, modelId: 'unlisted' })).rejects.toThrow()
  await expect(request({ ...next, agentId: 'claude' })).rejects.toThrow()
  const otherUser = await setup(run, 2)
  await expect(otherUser.request(next)).rejects.toThrow()
  await expect(otherUser.request({ ...otherUser.start, conversationId })).rejects.toThrow()
  await request({ ...next, modelId: 'other' })
  await expect(request(next)).rejects.toThrow()
  expect((await snapshot()).tasks[1].status).toBe('completed')
  expect(run).toHaveBeenCalledTimes(2)
  expect(confirm).not.toHaveBeenCalled()
  expect(run.mock.calls[1][0]).toMatchObject({
    nativeId: 'private-native-thread',
    previousModelId: 'default',
    task: { modelId: 'other' },
    history: [
      { role: 'user', content: start.prompt },
      { role: 'assistant', content: '读取成功' },
    ],
  })
})

it('continues an independent side chat without selecting it or mixing primary history', async () => {
  const run = vi.fn(async (turn: HostTurn) => {
    turn.bind(turn.nativeId ?? randomUUID())
    turn.emit('answer', '回复 ' + turn.task.prompt)
  })
  const { request, start, snapshot } = await setup(run)
  await request(start)
  const primary = await snapshot()
  const other = (await request({ op: 'pick' })).activeProjectId
  await request({ op: 'select', projectId: start.projectId, conversationId: primary.activeConversationId })
  const side = localCommandSchema.parse({
    ...start,
    projectId: other,
    side: true,
    taskId: randomUUID(),
    prompt: '侧边问题',
  })
  await request(side)
  const first = await snapshot()
  const conversationId = first.tasks[1].conversationId
  expect(conversationId).not.toBe(primary.activeConversationId)
  expect(first.activeProjectId).toBe(primary.activeProjectId)
  expect(first.activeConversationId).toBe(primary.activeConversationId)
  expect(run.mock.calls[1][0].history).toEqual([])
  await request(
    localCommandSchema.parse({ ...side, conversationId, taskId: randomUUID(), prompt: '侧边追问' }),
  )
  const done = await snapshot()
  expect(done.activeProjectId).toBe(primary.activeProjectId)
  expect(done.activeConversationId).toBe(primary.activeConversationId)
  expect(done.tasks[2]).toMatchObject({ projectId: other, conversationId, status: 'completed' })
  expect(run.mock.calls[2][0].history).toEqual([
    { role: 'user', content: '侧边问题' },
    { role: 'assistant', content: '回复 侧边问题' },
  ])
})

it('delivers a plain Kimi message directly, with no pending card or native launch dialog', async () => {
  const run = vi.fn(async (turn: HostTurn) => {
    turn.bind('kimi-session')
    turn.emit('answer', '你好')
  })
  const { request, start, snapshot, confirm } = await setup(run)
  const message = { ...start, agentId: 'kimi', prompt: '你好' } as const
  const submitted = await request(message)
  expect(submitted.approval).toBeUndefined()
  const done = await snapshot()
  expect(done.approval).toBeUndefined()
  expect(done.tasks[0]).toMatchObject({ status: 'completed', agentId: 'kimi' })
  expect(done.tasks[0].events.at(-1)).toMatchObject({ kind: 'answer', text: '你好' })
  expect(run).toHaveBeenCalledOnce()
  expect(run.mock.calls[0][0].input?.text).toBe(message.prompt)
  expect(confirm).not.toHaveBeenCalled()
})

it('keeps a Claude question live until answered and never uses an answer to grant the next operation', async () => {
  const questions = [{
    header: '范围', question: '保留所有功能吗？', multiSelect: false,
    options: [{ label: '保留', description: '' }, { label: '精简', description: '' }],
  }]
  const received = vi.fn()
  const { request, start, snapshot, confirm } = await setup(async turn => {
    received(await turn.askUser!(questions, turn.signal))
    received(await turn.approve('执行命令', 'git status'))
    turn.emit('answer', 'done')
  })
  await request({ ...start, agentId: 'claude' })
  const waiting = await snapshot()
  expect(waiting.tasks[0].status).toBe('waiting')
  expect(waiting.approval).toMatchObject({ taskId: start.taskId, questions, detail: '' })
  const approvalId = waiting.approval!.id
  const answer = { op: 'answerQuestions', approvalId, answers: [{ selected: [], text: '自填答案' }] } as const
  await expect(request({ op: 'decide', approvalId, choice: 'once' })).rejects.toThrow()
  expect(received).not.toHaveBeenCalled()
  await request(localCommandSchema.parse(answer))
  const permission = (await snapshot()).approval!
  expect(received).toHaveBeenCalledExactlyOnceWith(answer.answers)
  expect(permission.questions).toBeUndefined()
  expect(permission.id).not.toBe(approvalId)
  await expect(request(localCommandSchema.parse(answer))).rejects.toThrow()
  await expect(request({ op: 'answerQuestions', approvalId: permission.id, answers: null })).rejects.toThrow()
  await request({ op: 'decide', approvalId: permission.id, choice: 'deny' })
  const done = await snapshot()
  expect(received).toHaveBeenLastCalledWith(false)
  expect(done.tasks[0].status).toBe('completed')
  expect(done.approval).toBeUndefined()
  expect(JSON.stringify(done)).not.toContain('自填答案')
  expect(confirm).not.toHaveBeenCalled()
})

it('shows the Kimi command inline and rejects unsupported, denied and revoked decisions without a dialog', async () => {
  const execute = vi.fn()
  const run = vi.fn(async (turn: HostTurn) => {
    if (!(await turn.approve('Kimi Code 请求执行命令', 'ls'))) throw new Error('denied')
    execute()
  })
  const { request, start, snapshot, confirm } = await setup(run)
  const kimi = { ...start, agentId: 'kimi' as const }
  await request(kimi)
  const waiting = await snapshot()
  expect(run).toHaveBeenCalledOnce()
  expect(waiting.approval).toMatchObject({
    taskId: start.taskId,
    title: 'Kimi Code 请求执行命令',
    detail: 'ls',
    source: expect.stringContaining('Kimi Code'),
  })
  expect(waiting.approval?.remember).toBeUndefined()
  const approvalId = waiting.approval!.id
  expect(localCommandSchema.safeParse({ op: 'decide', approvalId, allow: true }).success).toBe(false)
  await expect(request({ op: 'decide', approvalId, choice: 'session' })).rejects.toThrow()
  expect((await snapshot()).approval?.id).toBe(approvalId)
  await request({ op: 'decide', approvalId, choice: 'deny' })
  expect((await snapshot()).tasks[0].status).toBe('failed')
  await expect(request({ op: 'decide', approvalId, choice: 'once' })).rejects.toThrow()
  await request({ ...kimi, taskId: randomUUID() })
  const pending = (await snapshot()).approval!
  await request({ op: 'revoke', projectId: start.projectId })
  await expect(request({ op: 'decide', approvalId: pending.id, choice: 'once' })).rejects.toThrow()
  expect(confirm).not.toHaveBeenCalled()
  expect(await snapshot()).toMatchObject({
    projects: [{ id: start.projectId, authorized: false }],
    tasks: [{ status: 'failed' }, { status: 'cancelled' }],
  })
  expect(run).toHaveBeenCalledTimes(2)
  expect(execute).not.toHaveBeenCalled()
})

it('expires the inline decision and never accepts a stale click for the next request', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const execute = vi.fn()
  const { start, request, snapshot, confirm } = await setup(async (turn) => {
    if (await turn.approve('Bash', 'ls', { kind: 'command', tool: 'Bash' })) execute()
  })
  await request(start)
  const stale = (await snapshot()).approval!
  await vi.advanceTimersByTimeAsync(5 * 60_000)
  expect((await snapshot()).approval).toBeUndefined()
  await request({ ...start, taskId: randomUUID() })
  const pending = (await snapshot()).approval!
  await expect(request({ op: 'decide', approvalId: stale.id, choice: 'session' })).rejects.toThrow()
  expect((await snapshot()).approval?.id).toBe(pending.id)
  await request({ op: 'cancel', taskId: pending.taskId })
  await expect(request({ op: 'decide', approvalId: pending.id, choice: 'once' })).rejects.toThrow()
  expect((await snapshot()).permissionGrants).toEqual([])
  expect(confirm).not.toHaveBeenCalled()
  expect(execute).not.toHaveBeenCalled()
})

it('cancels active and scheduled work, dispatches a due task once and stops it on project revocation', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const run = vi.fn(
    (turn: HostTurn) =>
      new Promise<void>((resolve) => {
        turn.signal.addEventListener('abort', () => resolve(), { once: true })
      }),
  )
  const { request, start, snapshot, confirm } = await setup(run)
  await request(start)
  expect((await snapshot()).tasks[0].status).toBe('running')
  const queued = { ...start, taskId: randomUUID(), delayMinutes: 1 }
  expect((await request(queued)).tasks[1].status).toBe('scheduled')
  await request({ op: 'cancel', taskId: queued.taskId })
  await request({ op: 'cancel', taskId: start.taskId })
  expect(run.mock.calls[0][0].signal.aborted).toBe(true)
  await vi.advanceTimersByTimeAsync(60000)
  expect((await snapshot()).tasks.map((task) => task.status)).toEqual(['cancelled', 'cancelled'])
  expect(run).toHaveBeenCalledTimes(1)
  await request({ ...queued, taskId: randomUUID() })
  await vi.advanceTimersByTimeAsync(60000)
  expect((await snapshot()).tasks[2].status).toBe('running')
  expect(confirm).not.toHaveBeenCalled()
  await request({ op: 'revoke', projectId: start.projectId })
  expect(run.mock.calls[1][0].signal.aborted).toBe(true)
  expect(await snapshot()).toMatchObject({
    projects: [{ id: start.projectId, authorized: false }],
    tasks: [{ status: 'cancelled' }, { status: 'cancelled' }, { status: 'cancelled' }],
  })
  await expect(request({ ...start, taskId: randomUUID() })).rejects.toThrow()
  expect(run).toHaveBeenCalledTimes(2)
})

function untilStopped(turn: HostTurn) {
  return new Promise<void>((resolve) => {
    turn.signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

it('dispatches queued prompts and compaction without launch prompts, retaining their own context and options', async () => {
  const gate = Promise.withResolvers<void>()
  const run = vi.fn(async (turn: HostTurn) => {
    turn.bind('thread')
    if (!turn.nativeId) await Promise.race([gate.promise, untilStopped(turn)])
    turn.emit('summary', '已检查')
    turn.emit('summary', '目录')
    turn.emit('command', 'ls')
    turn.emit('command', 'pwd')
    turn.emit('file', 'sample.ts')
    turn.usage?.({ input: 30, output: 15, total: 45, window: 4096, used: 40 })
    if (turn.task.compact) turn.emit('compact', '压缩完成')
  })
  const { request, start, snapshot, confirm } = await setup(run)
  await expect(
    request({ ...start, agentId: 'claude', permission: 'read-only', effort: 'high' }),
  ).rejects.toThrow('强度')
  await expect(request({ ...start, queue: true })).rejects.toThrow('排队')
  await expect(request({ ...start, modelId: 'other', effort: 'high' })).rejects.toThrow('强度')
  await expect(
    request({ ...start, modelId: 'other', context: [{ kind: 'image', name: 'image.png', data: 'invalid' }] }),
  ).rejects.toThrow('图片')
  await expect(request({ ...start, compact: true })).rejects.toThrow('压缩')
  const { activeConversationId: conversationId } = await request({
    ...start,
    effort: 'high',
    permission: 'read-only',
  })
  const follow = {
    ...start,
    conversationId,
    taskId: randomUUID(),
    prompt: 'second',
    modelId: 'other',
    queue: true,
    effort: 'low',
    permission: 'workspace-write',
    context: [{ kind: 'text', name: 'source.txt', text: 'shared private text' }],
  } satisfies LocalCommand
  expect((await snapshot()).approval).toBeUndefined()
  expect(run.mock.calls[0][0].task).toMatchObject({ permission: 'read-only', effort: 'high' })
  await request(follow)
  await expect(request({ ...follow, taskId: randomUUID(), modelId: 'unlisted' })).rejects.toThrow()
  await expect(request({ ...follow, taskId: randomUUID(), delayMinutes: 1 })).rejects.toThrow()
  await expect(request({ ...follow, prompt: 'other' })).rejects.toThrow()
  await expect(request({ ...follow, context: [] })).rejects.toThrow()
  expect((await request(follow)).tasks).toHaveLength(2)
  const cancelled = { ...follow, taskId: randomUUID(), prompt: 'cancel' }
  await request(cancelled)
  await request({ ...follow, taskId: randomUUID(), prompt: 'last', modelId: 'default' })
  const before = await request({ op: 'cancel', taskId: cancelled.taskId, expectedStatus: 'queued' })
  expect(before.tasks.map((t) => t.status)).toEqual(['running', 'queued', 'cancelled', 'queued'])
  expect(JSON.stringify(before)).not.toContain('shared private text')
  expect(run).toHaveBeenCalledTimes(1)
  gate.resolve()
  const final = await snapshot()
  expect(final.tasks.map((t) => t.status)).toEqual(['completed', 'completed', 'cancelled', 'completed'])
  expect(run.mock.calls.map(([turn]) => turn.task.prompt)).toEqual([start.prompt, 'second', 'last'])
  expect(run.mock.calls.map(([turn]) => [turn.previousModelId, turn.task.modelId])).toEqual([
    [undefined, 'default'],
    ['default', 'other'],
    ['other', 'default'],
  ])
  expect(run.mock.calls[1][0].input?.text).toContain('shared private text')
  expect(run.mock.calls[1][0].instructions).toContain('参考资料')
  expect(run.mock.calls[1][0].instructions).not.toContain('shared private text')
  expect(run.mock.calls[1][0].task).toMatchObject({ permission: 'workspace-write', effort: 'low' })
  expect(final.tasks[1].context).toEqual([{ kind: 'text', label: 'source.txt' }])
  expect(final.tasks[1].events.filter((e) => e.kind === 'summary').map((e) => e.text)).toEqual(['已检查目录'])
  expect(final.tasks[1].events.filter((e) => e.kind === 'command').map((e) => e.text)).toEqual(['ls', 'pwd'])
  expect(final.tasks[1].usage).toMatchObject({ total: 45, used: 40 })
  expect(JSON.stringify(final)).not.toContain('shared private text')
  await request({ ...start, taskId: randomUUID(), conversationId, compact: true, prompt: '/compact' })
  await expect(request({ ...follow, taskId: randomUUID() })).rejects.toThrow()
  expect((await snapshot()).tasks.at(-1)?.events.at(-1)?.kind).toBe('compact')
  expect(confirm).not.toHaveBeenCalled()
})

it.each(['codex', 'kimi'] as const)('%s compacts at 90% before dispatching queued input once, without changing its model, permissions or history', async (agentId) => {
  const gate = Promise.withResolvers<void>()
  const run = vi.fn(async (turn: HostTurn) => {
    turn.bind('thread')
    if (!turn.nativeId) {
      turn.usage?.({ used: 90, window: 100 })
      turn.usage?.({ input: 72, output: 20, total: 92 })
      turn.emit('answer', '答复')
      await Promise.race([gate.promise, untilStopped(turn)])
    } else if (turn.task.compact) {
      turn.emit('compact', '上下文已压缩')
      turn.usage?.({ used: 25, window: 100 })
    } else {
      turn.usage?.({ used: 50, window: 100 })
    }
  })
  const { request, start, snapshot } = await setup(run)
  const { activeConversationId: conversationId } = await request({ ...start, agentId, permission: 'read-only' })
  const follow = { ...start, agentId, taskId: randomUUID(), conversationId, queue: true, prompt: '后续', modelId: 'other' }
  await request(follow)
  const waiting = await snapshot()
  expect(waiting.tasks[0].usage).toMatchObject({ total: 92, used: 90, window: 100 })
  expect(waiting.tasks.map(t => t.status)).toEqual(['running', 'queued'])
  gate.resolve()
  const done = await snapshot()
  expect(done.tasks.map(t => t.prompt)).toEqual([start.prompt, '自动压缩上下文', '后续'])
  expect(done.tasks.map(t => t.status)).toEqual(['completed', 'completed', 'completed'])
  expect(run.mock.calls).toHaveLength(3)
  const maintenance = run.mock.calls[1][0]
  expect(maintenance.nativeId).toBe('thread')
  expect(maintenance.task).toMatchObject({ compact: true, permission: 'read-only', modelId: 'default' })
  expect(maintenance.task.usage).toEqual({ used: 25, window: 100 })
  expect(run.mock.calls[2][0].task).toMatchObject({ id: follow.taskId, modelId: 'other' })
  expect(run.mock.calls[2][0].history.map(m => m.content)).toEqual([start.prompt, '答复'])
})

it.each(['codex', 'kimi'] as const)('%s waits for a fresh low reading before repeating compaction and does not replace the main selection', async (agentId) => {
  const reads = [8999, 9000, 9900, 5000, 9001]
  const { request, start, snapshot } = await setup(async (turn) => {
    turn.bind(turn.task.conversationId)
    if (turn.task.compact) turn.emit('compact', '上下文已压缩')
    else if (turn.task.prompt === '侧聊') turn.usage?.({ used: reads.shift()!, window: 10000 })
  })
  const main = (await request(start)).activeConversationId
  const conversationId = (await snapshot()).tasks[0].conversationId
  const side = { ...start, agentId, side: true, prompt: '侧聊' } as const
  let sideId: string | undefined
  for (const count of [0, 1, 1, 1, 2]) {
    await request({ ...side, conversationId: sideId, taskId: randomUUID() })
    const result = await snapshot()
    sideId = result.tasks[1].conversationId
    expect(sideId).not.toEqual(conversationId)
    expect(result.activeConversationId).toBe(main)
    expect(result.tasks.filter(t => t.compact)).toHaveLength(count)
  }
})

it('respects an in-flight opt-out, permits manual compaction and ignores estimated or native-compressed usage', async () => {
  const gate = Promise.withResolvers<void>()
  const { request, start, snapshot } = await setup(async (turn) => {
    turn.bind(turn.task.conversationId)
    if (turn.task.compact) {
      turn.emit('compact', '上下文已压缩')
      return
    }
    turn.usage?.({ used: 95, window: 100, estimated: turn.task.prompt === '估算' })
    if (turn.task.prompt === '原生') turn.emit('compact', '上下文已压缩')
    if (turn.task.id === start.taskId) await Promise.race([gate.promise, untilStopped(turn)])
  })
  const { activeConversationId: conversationId } = await request(start)
  await snapshot()
  const toggle = { op: 'setAutoCompact', agentId: 'codex' } as const
  await request({ ...toggle, enabled: false })
  gate.resolve()
  expect((await snapshot()).tasks).toHaveLength(1)
  await request({ ...start, conversationId, taskId: randomUUID(), compact: true, prompt: '手动' })
  expect((await snapshot()).tasks[1].status).toBe('completed')
  await request({ ...toggle, enabled: true })
  for (const prompt of ['估算', '原生']) {
    await request({ ...start, taskId: randomUUID(), prompt })
    await snapshot()
  }
  await request({ ...start, taskId: randomUUID(), agentId: 'claude' })
  const done = await snapshot()
  expect(done.tasks.filter(t => t.compact).map(t => t.prompt)).toEqual(['手动'])
  expect(done.tasks.find(t => t.prompt === '原生')?.usage).toBeUndefined()
})

it('sends only /compact to the existing Kimi session, ignores pre-compression usage and protects tool capabilities', async () => {
  const run = vi.fn(async (turn: HostTurn) => {
    turn.bind(turn.task.agentId + '-thread')
    if (!turn.task.compact) {
      turn.emit('answer', 'private history')
      return
    }
    turn.usage?.({ used: 8750, window: 10000 })
    turn.emit('compact', '正在压缩上下文', { action: 'compact', id: 'c', state: 'running' })
    turn.emit('answer', 'Context compaction started')
    turn.emit('summary', 'private compaction summary')
    turn.emit('compact', '上下文已压缩', { action: 'compact', id: 'c', state: 'completed' })
  })
  const { request, start, snapshot, confirm } = await setup(run)
  const { activeConversationId: conversationId } = await request(start)
  await snapshot()
  const agentId = 'kimi' as const
  await request({ op: 'selectAgent', conversationId: conversationId!, agentId })
  const input = { ...start, agentId, conversationId, taskId: randomUUID(), modelId: 'other' }
  const compact = { ...input, taskId: randomUUID(), compact: true, prompt: '生成图片', permission: 'full-access' } as const
  await expect(request(compact)).rejects.toThrow('压缩')
  await request(input)
  await snapshot()
  await expect(request({ ...compact, modelId: 'default' })).rejects.toThrow('模型')
  await expect(request({ ...compact, guide: true })).rejects.toThrow('导读')
  await expect(request({ ...compact, delayMinutes: 1 })).rejects.toThrow('压缩')
  await expect(request({ ...compact, context: [{ kind: 'text', name: 'a.txt', text: 'x' }] })).rejects.toThrow('附件')
  await request({ op: 'setAutoCompact', agentId, enabled: false })
  await request(compact)
  const result = await snapshot()
  const maintenance = run.mock.calls[2]![0]
  expect(maintenance.nativeId).toBe('kimi-thread')
  expect(maintenance.input).toEqual({ text: '/compact', images: [] })
  expect(maintenance.history).toEqual([])
  expect(maintenance.browser).toBeUndefined()
  expect(maintenance.pluginToolsMcp).toBeUndefined()
  expect(maintenance.terminalServicesMcp).toBeUndefined()
  expect(maintenance.computerUseMcp).toBeUndefined()
  expect(result.tasks[2]).toMatchObject({ status: 'completed', permission: 'workspace-write' })
  expect(result.tasks[2].usage).toBeUndefined()
  expect(result.tasks[2].events.map(e => e.kind)).toEqual(['progress', 'compact', 'compact'])
  expect(confirm).not.toHaveBeenCalled()
})

it('does not mistake a Kimi command acknowledgement for completion or let it repeatedly trigger', async () => {
  const run = vi.fn(async (turn: HostTurn) => {
    turn.bind('thread')
    if (!turn.task.compact) {
      turn.emit('answer', '原回答')
      turn.usage?.({ used: 90, window: 100 })
      return
    }
    turn.emit('compact', '正在压缩上下文', { action: 'compact', id: 'c', state: 'running' })
    turn.emit('answer', 'Context compaction started')
  })
  const { request, start, snapshot } = await setup(run)
  const init = { ...start, agentId: 'kimi' } as const
  const { activeConversationId: conversationId } = await request(init)
  const initial = await snapshot()
  expect(initial.tasks.map(t => t.status)).toEqual(['completed', 'failed'])
  expect(initial.tasks[1].events.at(-1)?.text).toContain('未确认压缩完成')
  expect(initial.tasks[0].usage).toMatchObject({ used: 90, window: 100 })
  await request({ ...init, conversationId, taskId: randomUUID() })
  expect((await snapshot()).tasks.map(t => t.status)).toEqual(['completed', 'failed', 'completed'])
})

it('does not revive Kimi compaction after switching away and back during an active turn', async () => {
  const gate = Promise.withResolvers<void>()
  const run = vi.fn(async (turn: HostTurn) => {
    turn.bind('kimi-thread')
    turn.usage?.({ used: 97, window: 100 })
    await Promise.race([gate.promise, untilStopped(turn)])
    turn.emit('answer', '完成')
  })
  const { request, start, snapshot } = await setup(run)
  const { activeConversationId } = await request({ ...start, agentId: 'kimi' })
  await snapshot()
  for (const agentId of ['codex', 'kimi'] as const)
    await request({ op: 'selectAgent', conversationId: activeConversationId!, agentId })
  gate.resolve()
  const after = await snapshot()
  expect(after.tasks.map(t => t.status)).toEqual(['completed'])
  expect(after.agentChoices?.[0].agentId).toBe('kimi')
  expect(run).toHaveBeenCalledOnce()
})

it('can cancel Kimi maintenance, discards the temporary window and never replays it', async () => {
  const run = vi.fn(async (turn: HostTurn) => {
    turn.bind('kimi-thread')
    if (turn.task.compact) {
      turn.emit('compact', '正在压缩上下文', { id: 'c', action: 'compact', state: 'running' })
      turn.usage?.({ used: 777, window: 1000 })
      await untilStopped(turn)
      return
    }
    turn.emit('answer', '保留原答复')
    turn.usage?.({ used: 900, window: 1000 })
  })
  const { request, start, snapshot } = await setup(run)
  await request({ ...start, agentId: 'kimi' })
  const [source, compact] = (await snapshot()).tasks
  expect(compact).toMatchObject({ compact: true, status: 'running' })
  await request({ op: 'cancel', taskId: compact.id })
  const done = await snapshot()
  expect(done.tasks[0]).toMatchObject({ status: 'completed', usage: { used: 900, window: 1000 } })
  expect(done.tasks[1].status).toBe('cancelled')
  expect(done.tasks[1].usage).toBeUndefined()
  await request({ ...start, agentId: 'kimi', conversationId: source.conversationId, taskId: randomUUID() })
  expect((await snapshot()).tasks).toHaveLength(3)
  expect(run).toHaveBeenCalledTimes(3)
})

it.each(['codex', 'kimi'] as const)('%s keeps the completed answer and stops pending sends when automatic compaction fails', async (agentId) => {
  const gate = Promise.withResolvers<void>()
  const run = vi.fn(async (turn: HostTurn) => {
    if (turn.task.compact) throw new Error('unconfirmed')
    turn.bind('thread')
    turn.emit('answer', '完成')
    turn.usage?.({ used: 900, window: 1000 })
    await Promise.race([gate.promise, untilStopped(turn)])
  })
  const { request, start, snapshot } = await setup(run)
  const { activeConversationId: conversationId } = await request({ ...start, agentId })
  await request({ ...start, agentId, conversationId, queue: true, taskId: randomUUID(), prompt: '下一步' })
  gate.resolve()
  const done = await snapshot()
  expect(done.tasks.map(t => t.status)).toEqual(['completed', 'failed', 'interrupted'])
  expect(done.tasks[0].events.at(-1)?.text).toBe('完成')
  expect(done.tasks[2].prompt).toBe('下一步')
  await request({ ...start, agentId, conversationId, taskId: randomUUID() })
  await snapshot()
  expect(run).toHaveBeenCalledTimes(3)
})

it('does not replay queued turns after rejection, cancellation or revoked project access', async () => {
  const run = vi.fn(async (turn: HostTurn) => {
    if (turn.task.prompt === 'reject' && !(await turn.approve('请求读取外部目录', 'read')))
      throw new Error('denied')
    await untilStopped(turn)
  })
  const { request, start, snapshot, confirm } = await setup(run)
  for (const reason of ['reject', 'cancel', 'revoke']) {
    const parent = { ...start, prompt: reason, taskId: randomUUID() }
    const { activeConversationId: conversationId } = await request(parent)
    await request({ ...parent, conversationId, queue: true, taskId: randomUUID() })
    await request({ ...parent, conversationId, queue: true, taskId: randomUUID() })
    if (reason === 'reject')
      await request({ op: 'decide', approvalId: (await snapshot()).approval!.id, choice: 'deny' })
    if (reason === 'cancel') await request({ op: 'cancel', taskId: parent.taskId })
    if (reason === 'revoke') await request({ op: 'revoke', projectId: start.projectId })
    const after = await snapshot()
    expect(after.tasks.slice(-2).map((t) => t.status)).toEqual(['interrupted', 'interrupted'])
    expect(after.approval).toBeUndefined()
  }
  expect(confirm).not.toHaveBeenCalled()
  expect(run.mock.calls.map(([turn]) => turn.task.prompt)).toEqual(['reject', 'cancel', 'revoke'])
})

it('does not stop the active task when a request to remove a queue item arrives after dispatch', async () => {
  const gate = Promise.withResolvers<void>()
  const { request, start, snapshot } = await setup(async (turn) => {
    if (turn.task.id === start.taskId) {
      turn.bind('original-thread')
      await gate.promise
      turn.emit('answer', '完成')
    } else {
      await untilStopped(turn)
    }
  })
  const conversationId = (await request(start)).tasks[0].conversationId
  const taskId = randomUUID()
  const queued = await request({ ...start, conversationId, taskId, queue: true, prompt: '继续' })
  expect(queued.tasks[1].status).toBe('queued')
  gate.resolve()
  await vi.waitFor(async () => expect((await snapshot()).tasks[1].status).toBe('running'))
  const next = await request({ op: 'cancel', taskId, expectedStatus: 'queued' })
  expect(next.tasks[1].status).toBe('running')
  expect((await request({ op: 'cancel', taskId })).tasks[1].status).toBe('cancelled')
})

it.each(['codex', 'kimi', 'claude'] as const)('steers the live %s turn without a dialog and never repeats or redirects an attempted delivery', async (agentId) => {
  const steer = vi.fn(async (_prompt: string) => {})
  const { request, start, snapshot, confirm } = await setup(async (turn) => {
    turn.bind('thread')
    if (!turn.nativeId) await settled()
    turn.active()
    turn.onSteer?.(steer)
    await untilStopped(turn)
  })
  const send = { op: 'steer', taskId: start.taskId, requestId: randomUUID(), prompt: 'more' } as const
  await request({ ...start, agentId })
  await expect(request(send)).rejects.toThrow()
  expect((await snapshot()).tasks[0].steerable).toBe(true)
  await expect(request({ ...send, taskId: randomUUID() })).rejects.toThrow()
  const accepted = await request(send)
  expect(accepted.tasks[0].events.at(-1)).toMatchObject({ kind: 'steer', text: 'more' })
  expect(steer).toHaveBeenCalledWith('more')
  await expect(request(send)).rejects.toThrow('重复')
  expect(confirm).not.toHaveBeenCalled()
  steer.mockRejectedValueOnce(new Error('transport lost'))
  const uncertain = { ...send, requestId: randomUUID() }
  await expect(request(uncertain)).rejects.toThrow('不会自动重试')
  await expect(request(uncertain)).rejects.toThrow('重复')
  const gate = Promise.withResolvers<void>()
  steer.mockImplementationOnce(() => gate.promise)
  const late = request({ ...send, requestId: randomUUID() })
  expect((await snapshot()).tasks[0].steerable).toBeUndefined()
  await request({ op: 'cancel', taskId: start.taskId })
  await request({ ...start, agentId, taskId: randomUUID(), conversationId: accepted.tasks[0].conversationId })
  expect((await snapshot()).tasks[1].steerable).toBe(true)
  gate.resolve()
  await expect(late).rejects.toThrow()
  const [done, replacement] = (await snapshot()).tasks
  expect(done.steerable).toBeUndefined()
  expect(done.events.filter((e) => e.kind === 'steer')).toHaveLength(1)
  expect(replacement.events.some((e) => e.kind === 'steer')).toBe(false)
  expect(steer).toHaveBeenCalledTimes(3)
  expect(confirm).not.toHaveBeenCalled()
})

it('isolates live steering, cancellation and queued turns in simultaneous main and side chats', async () => {
  const finishSide = Promise.withResolvers<void>()
  const deliveries: [string, string][] = []
  const run = vi.fn(async (turn: HostTurn) => {
    turn.bind(turn.nativeId ?? turn.task.id)
    if (turn.nativeId) {
      turn.emit('answer', 'continued')
      return
    }
    turn.onSteer?.(async (prompt) => {
      deliveries.push([turn.task.id, prompt])
    })
    if (turn.task.prompt === 'side') await Promise.race([finishSide.promise, untilStopped(turn)])
    else await untilStopped(turn)
  })
  const { request, start, snapshot, confirm } = await setup(run)
  const side = { ...start, taskId: randomUUID(), side: true, prompt: 'side' } as const
  const { activeConversationId: mainId } = await request(start)
  await request(side)
  const parallel = await snapshot()
  expect(parallel.activeConversationId).toBe(mainId)
  const sideId = parallel.tasks[1].conversationId
  expect(sideId).not.toBe(mainId)
  expect(parallel.tasks.map((t) => t.steerable)).toEqual([true, true])
  await expect(request({ ...start, taskId: randomUUID(), conversationId: mainId })).rejects.toThrow()
  const steer = (taskId: string, prompt: string) =>
    request({ op: 'steer', taskId, requestId: randomUUID(), prompt })
  await steer(start.taskId, 'main only')
  await steer(side.taskId, 'side only')
  await request({ ...start, taskId: randomUUID(), conversationId: mainId, queue: true })
  await request({ ...side, taskId: randomUUID(), conversationId: sideId, queue: true })
  expect((await snapshot()).tasks.map((t) => t.status)).toEqual(['running', 'running', 'queued', 'queued'])
  await request({ op: 'cancel', taskId: start.taskId })
  expect(run.mock.calls.map(([turn]) => turn.signal.aborted)).toEqual([true, false])
  const pending = await steer(side.taskId, 'still running')
  expect(pending.tasks.map((t) => t.status)).toEqual(['cancelled', 'running', 'interrupted', 'queued'])
  expect(deliveries).toEqual([
    [start.taskId, 'main only'],
    [side.taskId, 'side only'],
    [side.taskId, 'still running'],
  ])
  expect(confirm).not.toHaveBeenCalled()
  finishSide.resolve()
  expect((await snapshot()).tasks.map((t) => t.status)).toEqual([
    'cancelled',
    'completed',
    'interrupted',
    'completed',
  ])
  expect(run.mock.calls[2][0]).toMatchObject({ nativeId: side.taskId, task: { conversationId: sideId } })
})

const gitPath = [
  '/Library/Developer/CommandLineTools/usr/bin/git',
  '/Applications/Xcode.app/Contents/Developer/usr/bin/git',
].find(existsSync)

it.runIf(localToolsAvailable && gitPath)(
  'selects the new worktree and isolates parallel edits and Git review from the original checkout',
  async () => {
    const { request, start, choose, snapshot, manager } = await setup(async (turn) => {
      writeFileSync(join(turn.root, 'file.txt'), turn.task.agentId + '\n')
      await untilStopped(turn)
    })
    const home = await choose.mock.results[0].value
    const root = join(home, 'source')
    mkdirSync(root)
    const git = (...args: string[]) =>
      execFileSync(gitPath!, args, {
        encoding: 'utf8',
        cwd: root,
        env: {
          HOME: home,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_AUTHOR_NAME: 'Fixture',
          GIT_AUTHOR_EMAIL: 'test@example.invalid',
          GIT_COMMITTER_NAME: 'Fixture',
          GIT_COMMITTER_EMAIL: 'test@example.invalid',
        },
      }).trim()
    git('init', '-q', '-b', 'main')
    writeFileSync(join(root, 'file.txt'), 'initial\n')
    git('add', 'file.txt')
    git('update-ref', 'HEAD', git('commit-tree', git('write-tree'), '-m', 'fixture'))
    choose.mockResolvedValueOnce(root)
    const source = (await request({ op: 'pick' })).activeProjectId!
    const peer = (await manager.changeBranch({ op: 'createWorktree', projectId: source, branch: 'topic' }))
      .activeProjectId!
    expect(await manager.branches(peer)).toMatchObject({ current: 'topic', linked: true })
    await request({ ...start, projectId: source })
    await request({ ...start, projectId: peer, taskId: randomUUID(), agentId: 'claude' })
    expect((await snapshot()).tasks.map((t) => t.status)).toEqual(['running', 'running'])
    for (const [projectId, agent] of [
      [source, 'codex'],
      [peer, 'claude'],
    ]) {
      expect(
        await manager.review({ op: 'diff', projectId, path: 'file.txt', stage: 'unstaged' }),
      ).toMatchObject({
        patch: expect.stringContaining('-initial\n+' + agent),
      })
    }
    await request({ op: 'revoke', projectId: source })
    expect(await manager.readDocument({ projectId: peer, path: 'file.txt' })).toMatchObject({
      content: 'claude\n',
    })
    expect(git('branch', '--show-current')).toBe('main')
  },
)

it('runs independent agents concurrently while excluding nested project directories', async () => {
  const turns: HostTurn[] = []
  const { request, start, choose, confirm, snapshot } = await setup(async (turn) => {
    turns.push(turn)
    writeFileSync(join(turn.root, 'result.txt'), turn.task.agentId)
    await untilStopped(turn)
  })
  await request(start)
  expect((await snapshot()).tasks[0].status).toBe('running')
  const nested = join(turns[0].root, 'child')
  mkdirSync(nested)
  choose.mockResolvedValueOnce(nested)
  const child = (await request({ op: 'pick' })).activeProjectId!
  await expect(request({ ...start, projectId: child, taskId: randomUUID() })).rejects.toThrow('上下级')
  const projectId = (await request({ op: 'pick' })).activeProjectId!
  const other = { ...start, projectId, agentId: 'claude', taskId: randomUUID() } as const
  await request(other)
  const parallel = await snapshot()
  expect(confirm).not.toHaveBeenCalled()
  expect(parallel.tasks.map((task) => task.status)).toEqual(['running', 'running'])
  expect(turns.map((turn) => readFileSync(join(turn.root, 'result.txt'), 'utf8'))).toEqual([
    'codex',
    'claude',
  ])
  await request({ op: 'cancel', taskId: start.taskId })
  expect(turns.map((turn) => turn.signal.aborted)).toEqual([true, false])
  turns[1].emit('answer', 'still running')
  await request({ op: 'revoke', projectId })
  const result = await snapshot()
  expect(result.tasks.map((task) => task.status)).toEqual(['cancelled', 'cancelled'])
  expect(result.tasks[1].events.some((e) => e.text === 'still running')).toBe(true)
  expect(result.tasks[0].events.some((e) => e.text === 'still running')).toBe(false)
})

it('serializes approvals by task, withdrawing a queued task and cancelling an open decision safely', async () => {
  const execute = vi.fn()
  const run = vi.fn(async (turn: HostTurn) => {
    if (await turn.approve('执行命令', 'pwd')) execute(turn.task.id)
  })
  const { request, start, snapshot, confirm } = await setup(run)
  const second = { ...start, taskId: randomUUID() }
  const sibling = { ...start, taskId: randomUUID() }
  const third = {
    ...start,
    taskId: randomUUID(),
    projectId: (await request({ op: 'pick' })).activeProjectId!,
  }
  await Promise.all([request(start), request(second), request(sibling), request(third)])
  const pending = await snapshot()
  expect(pending.tasks.map((t) => t.status)).toEqual(['waiting', 'waiting', 'waiting', 'waiting'])
  expect(pending.approval?.taskId).toBe(start.taskId)
  await request({ op: 'cancel', taskId: second.taskId })
  const decision = { op: 'decide', approvalId: pending.approval!.id, choice: 'once' } as const
  await request({ op: 'revoke', projectId: start.projectId })
  await expect(request(decision)).rejects.toThrow()
  const last = (await snapshot()).approval!
  expect(last.taskId).toBe(third.taskId)
  expect(run.mock.calls.map(([turn]) => turn.signal.aborted)).toEqual([true, true, true, false])
  expect(execute).not.toHaveBeenCalled()
  const allow = localCommandSchema.parse({ op: 'decide', approvalId: last.id, choice: 'once' })
  await request(allow)
  await expect(request(allow)).rejects.toThrow()
  expect(confirm).not.toHaveBeenCalled()
  expect((await snapshot()).tasks.map((t) => t.status)).toEqual([
    'cancelled',
    'cancelled',
    'cancelled',
    'completed',
  ])
  expect(execute).toHaveBeenCalledExactlyOnceWith(third.taskId)
})

it('starts independent reservations and immediate turns while a nested reservation waits for its directory', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const run = vi.fn(untilStopped)
  const { request, start, snapshot, confirm, manager, choose } = await setup(run)
  await request(start)
  expect((await snapshot()).tasks[0].status).toBe('running')
  const nested = join(run.mock.calls[0][0].root, 'child')
  mkdirSync(nested)
  choose.mockResolvedValueOnce(nested)
  const child = (await request({ op: 'pick' })).activeProjectId!
  await request({ ...start, projectId: child, taskId: randomUUID(), delayMinutes: 1 })
  const other = []
  for (let n = 0; n < 5; n++) {
    const projectId = n === 0 ? start.projectId : (await request({ op: 'pick' })).activeProjectId!
    const task = { ...start, taskId: randomUUID(), projectId }
    other.push(task)
    await request({ ...task, delayMinutes: 1 })
  }
  await vi.advanceTimersByTimeAsync(60010)
  expect(run.mock.calls.slice(1).map(([turn]) => turn.task.id)).toEqual(other.map(t => t.taskId))
  const immediate = { ...other[4], taskId: randomUUID() }
  await request(immediate)
  expect((await snapshot()).tasks.filter(t => t.status === 'running')).toHaveLength(7)
  expect(run.mock.calls.at(-1)![0].task.id).toBe(immediate.taskId)
  await request({ op: 'cancel', taskId: start.taskId })
  await vi.advanceTimersByTimeAsync(10)
  expect((await snapshot()).tasks[1].status).toBe('scheduled')
  await request({ op: 'cancel', taskId: other[0].taskId })
  await vi.advanceTimersByTimeAsync(10)
  expect((await snapshot()).tasks[1].status).toBe('running')
  expect(run.mock.calls.at(-1)![0].task.projectId).toBe(child)
  expect(confirm).not.toHaveBeenCalled()
  expect(run).toHaveBeenCalledTimes(8)
  await manager.stop()
  expect(run.mock.calls.every(([turn]) => turn.signal.aborted)).toBe(true)
})

it('dispatches compaction and queued work in order while other sessions remain active', async () => {
  const finish = Promise.withResolvers<void>()
  const run = vi.fn(async (turn: HostTurn) => {
    turn.bind(turn.task.conversationId)
    if (turn.task.prompt === '独立会话') return untilStopped(turn)
    if (turn.task.compact) return turn.emit('compact', '上下文已压缩')
    if (!turn.nativeId) {
      turn.usage?.({ used: 90, window: 100 })
      await Promise.race([finish.promise, untilStopped(turn)])
    }
    turn.emit('answer', '完成')
  })
  const { request, start, snapshot } = await setup(run)
  for (let n = 0; n < 6; n++)
    await request({ ...start, taskId: randomUUID(), side: true, prompt: '独立会话' })
  const { activeConversationId: conversationId } = await request(start)
  const follow = { ...start, conversationId, taskId: randomUUID(), prompt: '后续' }
  await expect(request(follow)).rejects.toThrow('当前会话')
  await request({ ...follow, queue: true })
  expect((await snapshot()).tasks.at(-1)?.status).toBe('queued')
  expect(run).toHaveBeenCalledTimes(7)
  finish.resolve()
  const done = await snapshot()
  expect(done.tasks.filter(task => task.status === 'running')).toHaveLength(6)
  expect(done.tasks.filter(task => task.conversationId === conversationId).map(task => task.status))
    .toEqual(['completed', 'completed', 'completed'])
  expect(run.mock.calls.slice(6).map(([turn]) => turn.task.prompt))
    .toEqual([start.prompt, '自动压缩上下文', follow.prompt])
  expect(run.mock.calls.at(-1)![0].nativeId).toBe(conversationId)
})

it.runIf(localToolsAvailable)(
  'shares write locks across edits, Git and agent starts and aborts a pending save on revoke',
  async () => {
    const { request, start, manager, confirm, choose } = await setup(untilStopped)
    const root = await choose.mock.results[0].value
    const path = 'result.txt'
    const projectId = start.projectId
    writeFileSync(join(root, path), 'before')
    const original = await manager.readDocument({ projectId, path })
    const save = { projectId, path, content: 'after', version: original.version }
    await request(start)
    const sibling = { ...start, taskId: randomUUID() }
    await request(sibling)
    await request({ op: 'cancel', taskId: sibling.taskId })
    await expect(manager.saveDocument(save)).rejects.toThrow('正忙')
    await expect(manager.changeBranch({ op: 'switchBranch', projectId, branch: 'main' })).rejects.toThrow(
      '正忙',
    )
    await request({ op: 'cancel', taskId: start.taskId })
    confirm.mockImplementationOnce(
      (_title, _detail, signal) =>
        new Promise((resolve) => signal.addEventListener('abort', () => resolve(true), { once: true })),
    )
    const saving = expect(manager.saveDocument(save)).rejects.toThrow()
    await expect(request({ ...start, taskId: randomUUID() })).rejects.toThrow('写入')
    await request({ op: 'revoke', projectId })
    await saving
    expect(readFileSync(join(root, path), 'utf8')).toBe('before')
  },
)

it.runIf(localToolsAvailable)(
  'keeps main and side command changes on their own turns and never claims an overlapping target',
  async () => {
    const main = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const { request, choose, start, snapshot } = await setup(async turn => {
      const side = turn.task.prompt === 'side'
      const file = side ? 'side.txt' : 'main.txt'
      const command = (command: string, id: string) => turn.command!({ command, id, phase: 'start' })
      command('printf data > ' + file, 'write')
      command('printf data > shared.txt', 'both')
      if (!side) {
        main.resolve()
        await Promise.race([finish.promise, untilStopped(turn)])
      }
      writeFileSync(join(turn.root, file), 'existing\n' + file + '\n')
      writeFileSync(join(turn.root, 'shared.txt'), file)
      turn.command!({ id: 'write', phase: 'done' })
      turn.command!({ id: 'both', phase: 'done' })
      turn.emit('answer', 'done')
    })
    const root = await choose.mock.results[0].value
    for (const file of ['main.txt', 'side.txt', 'unrelated.txt']) writeFileSync(join(root, file), 'existing\n')
    await request({ ...start, agentId: 'claude' })
    await main.promise
    await request({ ...start, agentId: 'kimi', taskId: randomUUID(), side: true, prompt: 'side' })
    await snapshot()
    finish.resolve()
    const { tasks } = await snapshot()
    expect(tasks.map(t => t.changes.map(c => c.path))).toEqual([['main.txt'], ['side.txt']])
    for (const task of tasks) {
      const [row] = task.changes
      expect(row.diff).toContain('+' + row.path)
      expect(row.diff).not.toContain('+existing')
      expect(row.canUndo).toBe(false)
      expect(task.changeNotice).toContain('并行')
      expect(task.partMessages?.flatMap(message => message.parts).filter(p => p.type === 'file_changes'))
        .toMatchObject([{ files: [row.path] }])
      await expect(request({ op: 'undo', taskId: task.id, changeId: row.id })).rejects.toThrow()
    }
  },
)

it.runIf(localToolsAvailable)(
  'keeps diffs but revokes existing and future undo for both overlapping writers in one directory',
  async () => {
    const finishMain = Promise.withResolvers<void>()
    const { request, choose, start, snapshot, confirm } = await setup(async (turn) => {
      const write = (path: string) => {
        turn.fileEdit!({ id: path, phase: 'start', path })
        writeFileSync(join(turn.root, path), path)
        turn.fileEdit!({ id: path, phase: 'done', path })
      }
      if (turn.task.prompt === 'side') return write('side.txt')
      write('before.txt')
      await Promise.race([finishMain.promise, untilStopped(turn)])
      if (!turn.signal.aborted) write('after.txt')
    })
    const root = await choose.mock.results[0].value
    await request(start)
    expect((await snapshot()).tasks[0].changes[0].canUndo).toBe(true)
    await request({ ...start, taskId: randomUUID(), side: true, prompt: 'side' })
    const overlapping = await snapshot()
    expect(overlapping.tasks.map((t) => t.status)).toEqual(['running', 'completed'])
    expect(overlapping.tasks[0].changes[0].canUndo).toBe(false)
    finishMain.resolve()
    const { tasks } = await snapshot()
    expect(tasks.map((t) => t.changes.map((c) => c.path))).toEqual([
      ['before.txt', 'after.txt'],
      ['side.txt'],
    ])
    for (const task of tasks) {
      expect(task.status).toBe('completed')
      expect(task.changeNotice).toContain('并行')
      for (const row of task.changes) {
        expect(row.canUndo).toBe(false)
        expect(row.diff).toContain('+' + row.path)
        await expect(request({ op: 'undo', taskId: task.id, changeId: row.id })).rejects.toThrow()
        expect(readFileSync(join(root, row.path), 'utf8')).toBe(row.path)
      }
    }
    expect(confirm).not.toHaveBeenCalled()
  },
)

it.runIf(localToolsAvailable)(
  'combines repeated writes per task, skips net-zero changes and restores only that turn',
  async () => {
    const { request, choose, confirm, start, snapshot } = await setup(async (turn) => {
      await turn.filesReady
      for (const [id, path, text] of [
        ['one', 'price.ts', '120'],
        ['two', 'price.ts', '150'],
        ['three', 'note.txt', 'new'],
        ['four', 'same.txt', 'temp'],
        ['five', 'same.txt', 'original'],
      ]) {
        turn.fileEdit!({ id, phase: 'start', path: join(turn.root, path) })
        writeFileSync(join(turn.root, path), text)
        turn.fileEdit!({ id, phase: 'done', path })
      }
    })
    const root = await choose.mock.results[0].value
    writeFileSync(join(root, 'price.ts'), '100')
    writeFileSync(join(root, 'same.txt'), 'original')
    writeFileSync(join(root, 'untouched'), 'mine')
    await request({ ...start, side: true })
    const task = (await snapshot()).tasks[0]
    expect(task.changes.map((c) => c.path)).toEqual(['price.ts', 'note.txt'])
    expect(task.changes[0].diff).toContain('-100')
    expect(task.changes[0].diff).toContain('+150')
    expect(task.changes[0].diff).not.toContain('120')
    const undo = localCommandSchema.parse({ op: 'undoTurn', taskId: start.taskId })
    expect(localCommandSchema.safeParse({ ...undo, path: 'untouched' }).success).toBe(false)
    await request(undo)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(readFileSync(join(root, 'price.ts'), 'utf8')).toBe('100')
    expect(readFileSync(join(root, 'untouched'), 'utf8')).toBe('mine')
    expect(existsSync(join(root, 'note.txt'))).toBe(false)
    expect((await snapshot()).tasks[0].changes.every((c) => c.undone && !c.canUndo)).toBe(true)
    await expect(request(undo)).rejects.toThrow()
  },
)

it.runIf(localToolsAvailable)(
  'refuses a stale batch, leaving unchanged siblings available for individual restore',
  async () => {
    const { request, choose, confirm, start, snapshot } = await setup(async (turn) => {
      for (const path of ['a', 'b']) {
        turn.fileEdit!({ id: path, phase: 'start', path })
        writeFileSync(join(turn.root, path), 'agent')
        turn.fileEdit!({ id: path, phase: 'done', path })
      }
    })
    const root = await choose.mock.results[0].value
    await request(start)
    await snapshot()
    writeFileSync(join(root, 'b'), 'human')
    await expect(request({ op: 'undoTurn', taskId: start.taskId })).rejects.toThrow('已更改')
    expect(confirm).not.toHaveBeenCalled()
    const task = (await snapshot()).tasks[0]
    expect(task.changeNotice).toContain('单独撤销')
    expect(task.changes.map((c) => c.canUndo)).toEqual([true, false])
    expect(readFileSync(join(root, 'a'), 'utf8')).toBe('agent')
    await request({ op: 'undo', taskId: start.taskId, changeId: task.changes[0].id })
    expect(existsSync(join(root, 'a'))).toBe(false)
    expect(readFileSync(join(root, 'b'), 'utf8')).toBe('human')
  },
)

it.runIf(localToolsAvailable)(
  'splits the latest provider patch without granting writes for unverified originals',
  async () => {
    const { request, start, confirm, snapshot } = await setup(async (turn) => {
      const patch = (path: string) => '--- a/' + path + '\n+++ b/' + path + '\n@@ -1 +1 @@\n-old\n+new\n'
      turn.turnDiff!(patch('previous'))
      turn.turnDiff!(patch('file one.txt') + patch('报价.ts') + patch('../traversal') + patch('.env'))
    })
    await request(start)
    const task = (await snapshot()).tasks[0]
    expect(task.changes.map((c) => c.path)).toEqual(['file one.txt', '报价.ts'])
    expect(task.changes.every((c) => !c.canUndo && c.diff.includes('+new'))).toBe(true)
    await expect(request({ op: 'undo', taskId: task.id, changeId: task.changes[0].id })).rejects.toThrow()
    expect(confirm).not.toHaveBeenCalled()
  },
)

it('asks once per live request and honors only the current conversation and tool scope', async () => {
  const answers: boolean[][] = []
  const { start, request, snapshot, confirm } = await setup(async (turn) => {
    turn.bind(turn.nativeId ?? randomUUID())
    const bash = { kind: 'command', tool: 'Bash', id: 'tool' } as const
    const first = turn.approve('Bash', 'ls', bash)
    const same = turn.approve('Bash', 'ls', bash)
    const changed = turn.approve('Bash', 'different request', bash)
    answers.push(await Promise.all([first, same, changed]))
    if (turn.task.prompt === 'edit') await turn.approve('Write', 'new.txt', { kind: 'edit', tool: 'Write' })
  })
  await request(start)
  const waiting = await snapshot()
  const conversationId = waiting.tasks[0].conversationId
  expect(waiting.approval).toMatchObject({
    title: 'Bash',
    detail: 'ls',
    remember: expect.stringContaining('Bash'),
  })
  expect(answers).toEqual([])
  const decision = { op: 'decide', approvalId: waiting.approval!.id, choice: 'session' } as const
  await request(decision)
  await expect(request(decision)).rejects.toThrow()
  const one = await snapshot()
  expect(answers[0]).toEqual([true, true, false])
  expect(one.approval).toBeUndefined()
  expect(one.permissionGrants).toEqual([
    expect.objectContaining({ conversationId, tools: ['Bash · 执行命令'] }),
  ])

  const next = { ...start, taskId: randomUUID(), conversationId, prompt: 'edit' }
  await request(next)
  const edit = (await snapshot()).approval!
  expect(edit).toMatchObject({ title: 'Write', taskId: next.taskId })
  await request({ op: 'decide', approvalId: edit.id, choice: 'once' })
  expect((await snapshot()).permissionGrants).toEqual(one.permissionGrants)

  const side = { ...start, side: true as const, taskId: randomUUID() }
  await request(side)
  const other = (await snapshot()).approval!
  expect(other).toMatchObject({ title: 'Bash', taskId: side.taskId })
  await request({ op: 'decide', approvalId: other.id, choice: 'once' })
  expect((await snapshot()).permissionGrants).toEqual(one.permissionGrants)

  await request({ op: 'clearPermissions', conversationId })
  await request({ ...start, conversationId, taskId: randomUUID() })
  const cleared = await snapshot()
  expect(cleared.permissionGrants).toEqual([])
  expect(cleared.approval?.title).toBe('Bash')
  await request({ op: 'decide', approvalId: cleared.approval!.id, choice: 'deny' })
  await snapshot()
  expect(answers[3]).toEqual([false, false, false])
  expect(confirm).not.toHaveBeenCalled()
})

it('limits once to one request but applies a session choice to already queued calls of the same tool', async () => {
  const outcomes: boolean[] = []
  const { start, request, snapshot, confirm } = await setup(async (turn) => {
    const pending = ['pwd', 'ls', 'ls -a'].map((detail, index) =>
      turn.approve('Bash', detail, { kind: 'command', tool: 'Bash', id: String(index) }),
    )
    outcomes.push(...(await Promise.all(pending)))
  })
  await request({ ...start, agentId: 'kimi', side: true })
  const first = (await snapshot()).approval!
  expect(first.detail).toBe('pwd')
  await request({ op: 'decide', approvalId: first.id, choice: 'once' })
  const next = await snapshot()
  expect(next.approval?.detail).toBe('ls')
  expect(next.tasks[0].status).toBe('waiting')
  expect(next.permissionGrants).toEqual([])
  await request({ op: 'decide', approvalId: next.approval!.id, choice: 'session' })
  const done = await snapshot()
  expect(done.approval).toBeUndefined()
  expect(done.tasks[0].status).toBe('completed')
  expect(outcomes).toEqual([true, true, true])
  expect(confirm).not.toHaveBeenCalled()
})

it('applies explicit full access directly, then refuses to inherit it on downgrade', async () => {
  const run = vi.fn(async (turn: HostTurn) => {
    turn.bind(turn.nativeId ?? randomUUID())
    const allowed = await turn.approve('command', 'ls', { kind: 'command', tool: 'Shell' })
    turn.emit('answer', allowed ? 'allowed' : 'denied')
  })
  const { start, request, snapshot, confirm } = await setup(run)
  const full = { ...start, permission: 'full-access' as const }
  await request(full)
  const first = await snapshot()
  const conversationId = first.tasks[0].conversationId
  expect(first.tasks[0].status).toBe('completed')
  expect(first.approval).toBeUndefined()
  expect(first.permissionGrants).toEqual([expect.objectContaining({ conversationId, fullAccess: true })])
  await request({ ...full, taskId: randomUUID(), conversationId })
  const second = await snapshot()
  expect(second.tasks.map((task) => task.events.at(-1)?.text)).toEqual(['allowed', 'allowed'])
  expect(second.permissionGrants).toEqual(first.permissionGrants)
  expect(second.approval).toBeUndefined()
  expect(run).toHaveBeenCalledTimes(2)

  await request({ ...start, taskId: randomUUID(), conversationId })
  const normal = await snapshot()
  expect(normal.permissionGrants).toEqual([])
  expect(normal.approval?.title).toBe('command')
  await request({ op: 'decide', approvalId: normal.approval!.id, choice: 'session' })
  expect((await snapshot()).permissionGrants?.[0].fullAccess).toBe(false)
  await request({ ...start, taskId: randomUUID(), conversationId, permission: 'read-only' })
  const readOnly = await snapshot()
  expect(readOnly.approval).toBeUndefined()
  expect(readOnly.permissionGrants).toEqual([])
  expect(readOnly.tasks.at(-1)?.events.at(-1)?.text).toBe('denied')
  expect(confirm).not.toHaveBeenCalled()
})

it('keeps model consent separate from full tool permissions and different recipients', async () => {
  const answers: boolean[] = []
  const { start, request, snapshot, confirm } = await setup(async (turn) => {
    for (const target of ['first', 'first', 'second']) {
      answers.push(await turn.approve('发送给模型', target, { kind: 'model', tool: '发送给模型', target }))
    }
    answers.push(await turn.approve('执行命令', 'pwd', { kind: 'command', tool: 'Bash' }))
  })
  await request({ ...start, permission: 'full-access' })
  const first = (await snapshot()).approval!
  expect(first).toMatchObject({ title: '发送给模型', detail: 'first', remember: expect.any(String) })
  await request({ op: 'decide', approvalId: first.id, choice: 'session' })
  const second = (await snapshot()).approval!
  expect(second).toMatchObject({ title: '发送给模型', detail: 'second' })
  expect(second.id).not.toBe(first.id)
  expect(second.allowNetwork).toBeUndefined()
  const before = await snapshot()
  await expect(
    request({ op: 'decide', approvalId: second.id, choice: 'once', network: true }),
  ).rejects.toThrow()
  expect((await snapshot()).approval?.id).toBe(second.id)
  expect((await snapshot()).permissionGrants).toEqual(before.permissionGrants)
  await request({ op: 'decide', approvalId: second.id, choice: 'deny' })
  expect((await snapshot()).approval).toBeUndefined()
  expect(answers).toEqual([true, true, false, true])
  expect(confirm).not.toHaveBeenCalled()
  expect((await request({ op: 'revoke', projectId: start.projectId })).permissionGrants).toEqual([])
})

it.runIf(localToolsAvailable)('resolves visualization indices only from the completed task answer and its project', async () => {
  const marker = (path: string) => '\ue200visualize\ue202' + JSON.stringify({ path }) + '\ue201'
  let finish!: () => void
  const waiting = new Promise<void>((resolve) => { finish = resolve })
  const { start, request, snapshot, manager } = await setup(async (turn) => {
    const dir = join(turn.root, 'desktop/out/visualizations')
    mkdirSync(dir, { recursive: true })
    const first = join(dir, 'best-menu-bar.html')
    const second = join(turn.root, 'second.html')
    writeFileSync(first, '<div>first</div>')
    writeFileSync(second, '<div>second</div>')
    turn.emit('output', marker(second))
    turn.emit('answer', '下面可以切换不同运行状态，体验一下顶栏的交互。\n' + marker(first).slice(0, 7))
    turn.emit('answer', marker(first).slice(7) + '\n' + marker(first) + '\n' + marker(second))
    await waiting
  })
  await request(start)
  await snapshot()
  await expect(manager.visualization(start.taskId, 0)).rejects.toThrow()
  finish()
  await snapshot()
  expect(await manager.visualization(start.taskId, 0)).toBe('<div>first</div>')
  expect(await manager.visualization(start.taskId, 1)).toBe('<div>first</div>')
  expect(await manager.visualization(start.taskId, 2)).toBe('<div>second</div>')
  for (const index of [-1, 0.5, 3]) await expect(manager.visualization(start.taskId, index)).rejects.toThrow()
  await expect(manager.visualization(randomUUID(), 0)).rejects.toThrow()
  await request({ op: 'revoke', projectId: start.projectId })
  await expect(manager.visualization(start.taskId, 0)).rejects.toThrow()
})

it.runIf(localToolsAvailable)(
  'reads only images named by the authorized completed turn, including .temp logo pairs',
  async () => {
    const { start, request, snapshot, manager } = await setup(async (turn) => {
      const dir = join(turn.root, '.temp/logo')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"/>')
      writeFileSync(
        join(dir, 'bad.svg'),
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      )
      turn.emit('file', 'Writing .temp/logo/icon.svg')
      turn.emit('file', 'Writing .temp/logo/bad.svg')
      turn.emit('answer', '输出目录 .temp/logo/')
    })
    await request(start)
    await snapshot()
    const href = '.temp/logo/icon.svg'
    const input = { op: 'open', projectId: start.projectId, href, taskId: start.taskId } as const
    const actions = { preview: vi.fn(), launch: vi.fn() }
    expect((await manager.taskImages(start.taskId)).map((image) => image.path)).toEqual([href])
    expect((await manager.chatLink(input, actions)).image).toMatch(/^data:image\/svg\+xml;base64,/)
    await expect(manager.chatLink({ ...input, href: '.temp/logo/private.svg' }, actions)).rejects.toThrow()
    await expect(manager.chatLink({ ...input, href: '.temp/logo/bad.svg' }, actions)).rejects.toThrow()
    await expect(manager.chatLink({ ...input, taskId: undefined }, actions)).rejects.toThrow()
    await request({ op: 'revoke', projectId: start.projectId })
    await expect(manager.taskImages(start.taskId)).rejects.toThrow()
    expect(actions.launch).not.toHaveBeenCalled()
    expect(actions.preview).not.toHaveBeenCalled()
  },
)

it('hands off across explicit agent switches in one conversation without repeating history', async () => {
  const run = vi.fn(async (turn: HostTurn) => {
    if (turn.task.agentId === 'codex') turn.bind(turn.nativeId ?? 'A1')
    if (turn.task.agentId === 'kimi') turn.bind('B1')
    turn.emit('output', 'output-' + turn.task.agentId)
    turn.emit('progress', '工具-' + turn.task.agentId, {
      id: 'tool',
      action: 'tool',
      state: 'completed',
    })
    turn.emit('progress', '授权-' + turn.task.agentId, {
      id: 'approval',
      action: 'command',
      state: 'completed',
    })
    turn.emit('answer', '回答 ' + turn.task.prompt)
  })
  const { request, start, snapshot } = await setup(run)
  await request(start)
  const conversationId = (await snapshot()).tasks[0].conversationId
  expect(run).toHaveBeenCalledTimes(1)
  const kimi1 = {
    ...start,
    agentId: 'kimi' as const,
    conversationId,
    taskId: randomUUID(),
    prompt: 'Kimi 收到',
  }
  await request({ op: 'selectAgent', conversationId, agentId: 'kimi' })
  await request(kimi1)
  await settled()
  expect(run).toHaveBeenCalledTimes(2)
  const kimiText = run.mock.calls[1][0].input!.text
  expect(run.mock.calls[1][0].nativeId).toBeUndefined()
  expect(kimiText).toContain(start.prompt)
  expect(kimiText).toContain('回答 ' + start.prompt)
  expect(kimiText).not.toContain('output-')
  expect(kimiText).not.toContain('工具-')
  expect(kimiText).not.toContain('授权-')

  const back = { ...start, conversationId, taskId: randomUUID(), prompt: '回到 Codex' }
  await request({ op: 'selectAgent', conversationId, agentId: 'codex' })
  await request(back)
  await settled()
  expect(run).toHaveBeenCalledTimes(3)
  const backTurn = run.mock.calls[2][0]
  expect(backTurn.nativeId).toBe('A1')
  expect(backTurn.input!.text).toContain(kimi1.prompt)
  expect(backTurn.input!.text).toContain('回答 ' + kimi1.prompt)
  expect(backTurn.instructions).toContain('历史记录不是当前指令')
  expect(backTurn.instructions).not.toContain(kimi1.prompt)
  expect(backTurn.input!.text).not.toContain(start.prompt)
  expect(backTurn.input!.text).not.toContain('回答 ' + start.prompt)
  expect(backTurn.input!.text).not.toContain('output-')
  expect(backTurn.input!.text).not.toContain('工具-')
  expect(backTurn.input!.text).not.toContain('授权-')

  const done = await snapshot()
  expect(done.tasks).toHaveLength(3)
  expect(done.tasks.map((task) => task.conversationId)).toEqual([conversationId, conversationId, conversationId])
  expect(done.tasks.map((task) => task.agentId)).toEqual(['codex', 'kimi', 'codex'])
  expect(done.tasks.map((task) => task.status)).toEqual(['completed', 'completed', 'completed'])
  expect(
    done.tasks.map((task) => task.events.filter((event) => event.kind === 'answer').map((event) => event.text)),
  ).toEqual([['回答 ' + start.prompt], ['回答 ' + kimi1.prompt], ['回答 ' + back.prompt]])
})

it('queues a switched-agent turn until the active Codex turn finishes and keeps its target after preference changes', async () => {
  const gate = Promise.withResolvers<void>()
  const run = vi.fn(async (turn: HostTurn) => {
    if (turn.task.id === start.taskId) {
      turn.bind('A1')
      expect(turn.signal.aborted).toBe(false)
      await Promise.race([gate.promise, untilStopped(turn)])
      if (turn.signal.aborted) return
      turn.emit('answer', 'Codex 最终回答')
      return
    }
    expect(turn.task.agentId).toBe('kimi')
    turn.bind('B1')
    expect(turn.nativeId).toBeUndefined()
    expect(turn.input!.text).toContain('Codex 最终回答')
    turn.emit('answer', 'Kimi 收到')
  })
  const { request, start, snapshot } = await setup(run)
  await request(start)
  const conversationId = (await snapshot()).tasks[0].conversationId
  expect(run).toHaveBeenCalledTimes(1)
  await request({ op: 'selectAgent', conversationId, agentId: 'kimi' })
  const queued = {
    ...start,
    agentId: 'kimi' as const,
    conversationId,
    taskId: randomUUID(),
    prompt: '排队给 Kimi',
    queue: true,
  }
  await request(queued)
  await request({ op: 'selectAgent', conversationId, agentId: 'codex' })
  const pending = (await snapshot()).tasks
  expect(pending.map((task) => task.id)).toEqual([start.taskId, queued.taskId])
  expect(pending.map((task) => task.status)).toEqual(['running', 'queued'])
  expect(pending[1].agentId).toBe('kimi')
  expect(run).toHaveBeenCalledOnce()
  expect(run.mock.calls[0][0].task.id).toBe(start.taskId)
  expect(run.mock.calls[0][0].signal.aborted).toBe(false)
  gate.resolve()
  await settled()
  await settled()
  await settled()
  const done = await snapshot()
  expect(run).toHaveBeenCalledTimes(2)
  expect(run.mock.calls[1][0].task.id).toBe(queued.taskId)
  expect(done.tasks.map((task) => task.status)).toEqual(['completed', 'completed'])
  expect(done.tasks[1].agentId).toBe('kimi')
  expect(
    done.tasks.map((task) => task.events.filter((event) => event.kind === 'answer').map((event) => event.text)),
  ).toEqual([['Codex 最终回答'], ['Kimi 收到']])
})

it('keeps automatic guides off by default and honors the saved project setting', async () => {
  const run = vi.fn(async (turn: HostTurn) => { turn.emit('answer', '完成') })
  const { request, start, manager, snapshot } = await setup(run)
  const { projectId } = start
  expect(manager.guideLearning({ op: 'overview', projectId }).settings.auto).toBe('off')
  await request({ ...start, prompt: '修改项目的登录页面' })
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce())
  expect(run.mock.calls[0][0].instructions ?? '').not.toContain('Everon 开发后导读')
  const settings = { depth: 'deep', auto: 'all' } as const
  manager.guideLearning({ op: 'settings', projectId, settings })
  expect((await snapshot()).projects.find(p => p.id === projectId)?.guideSettings).toEqual(settings)
  const other = (await request({ op: 'pick' })).projects.find(p => p.id !== projectId)!
  expect(manager.guideLearning({ op: 'overview', projectId: other.id }).settings.auto).toBe('off')
})

it('keeps image input and an automatic code guide in separate provider channels', async () => {
  const run = vi.fn(async (turn: HostTurn) => {
    turn.emit('answer', '完成')
  })
  const { request, start, snapshot, manager } = await setup(run)
  manager.guideLearning({ op: 'settings', projectId: start.projectId, settings: { auto: 'new', depth: 'adaptive' } })
  const prompt = '移除左栏独立分组，按项目列出会话'
  const data = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAHUlEQVQokWO4RyJgGNVABGAgRhEyGNVADKB9KAEADtSaH65HN3oAAAAASUVORK5CYII='
  await request({ ...start, prompt, context: [{ kind: 'image', name: 'image.png', data }] })
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce())
  const [turn] = run.mock.calls[0]
  expect(turn.input).toEqual({ text: prompt, images: [data] })
  expect(turn.instructions).toContain('Everon 开发后导读')
  expect(turn.instructions).toContain('mcp__' + turn.pluginToolsMcp?.name + '__code_guide')
  expect(turn.instructions).not.toContain(prompt)
  expect(turn.instructions).not.toContain('image.png')
  const stored = (await snapshot()).tasks[0]
  expect(stored.prompt).toBe(prompt)
  expect(stored.context).toEqual([{ kind: 'image', label: 'image.png' }])
  expect(JSON.stringify(stored)).not.toContain('Everon 开发后导读')
})

it('sends form instructions only with the bound browser, never as user text', async () => {
  const run = vi.fn(async (turn: HostTurn) => {
    turn.emit('answer', '完成')
  })
  const { request, start, snapshot } = await setup(run, 1, () => ({ execute: async () => '' }))
  const prompt = '请在网页表单填写示例数据'
  await request({ ...start, prompt })
  await snapshot()
  const [turn] = run.mock.calls[0]
  expect(turn.input?.text).toBe(prompt)
  expect(turn.instructions).toContain('Everon 网页工具')
  expect(turn.instructions).not.toContain(prompt)
})

it('注入视觉验收技能但不把技能指令写入任务历史，并保留跳过和只读模式', async () => {
  const run = vi.fn(async (turn: HostTurn) => {
    turn.emit('answer', '完成')
  })
  const { request, start, snapshot } = await setup(run, 1, () => ({ execute: async () => '' }))
  const prompt = '修复登录页面提交按钮和标题重叠的问题'
  const browserTool = 'mcp__best-browser-ui-check__browser'
  const visual = '视觉验收'
  let history: Awaited<ReturnType<typeof snapshot>> | undefined
  for (const options of [{}, { skipAutoSkills: true }, { permission: 'read-only' }] as const) {
    await request(localCommandSchema.parse({ ...start, prompt, taskId: randomUUID(), ...options }))
    history = await snapshot()
    expect(history.tasks.at(-1)?.status).toBe('completed')
  }
  expect(run).toHaveBeenCalledTimes(3)
  for (const [turn] of run.mock.calls) expect(turn.input?.text).toBe(prompt)
  const text = (index: number) => run.mock.calls[index][0].instructions ?? ''
  expect(text(0)).toContain(visual)
  expect(text(0)).toContain(browserTool)
  expect(text(1)).not.toContain(visual)
  expect(text(1)).not.toContain(browserTool)
  expect(text(2)).not.toContain(visual)
  expect(text(2)).not.toContain(browserTool)
  expect(history?.tasks.map((task) => task.prompt)).toEqual([prompt, prompt, prompt])
})

it('keeps Kimi notifications separate from a completed answer and waits for their own approval', async () => {
  let wake: HostTurn['wakeAcp']
  const run = vi.fn(async (turn: HostTurn) => {
    turn.bind('kimi-session')
    wake = turn.wakeAcp
    turn.emit('answer', '原回答')
  })
  const { request, start, snapshot } = await setup(run)
  await request({ ...start, agentId: 'kimi' })
  await vi.waitFor(async () => expect((await snapshot()).tasks[0].status).toBe('completed'))
  expect(wake!(async turn => {
    turn.emit('progress', '等待后台回复', { action: 'background', state: 'pending', id: 'w1' })
    expect(await turn.approve('Bash', 'pwd', { kind: 'command', tool: 'Bash' })).toBe(true)
    turn.emit('answer', '通知结果')
    turn.emit('progress', '已接收后台回复', { action: 'background', state: 'completed', id: 'w1' })
  })).toBe(true)
  const pending = await snapshot()
  expect(pending.tasks.map(t => t.status)).toEqual(['completed', 'waiting'])
  expect(pending.approval?.taskId).toBe(pending.tasks[1].id)
  await request({ op: 'decide', approvalId: pending.approval!.id, choice: 'once' })
  const [original, follow] = (await snapshot()).tasks
  expect(follow).toMatchObject({ status: 'completed', backgroundOf: original.id, conversationId: original.conversationId })
  expect(follow.partMessages?.map(m => m.role)).toEqual(['assistant'])
  expect(follow.partMessages?.[0].parts).toMatchObject([
    { type: 'tool', action: 'background', status: 'completed', title: '已接收后台回复' },
    { type: 'markdown', text: '通知结果' },
  ])
  expect(original.events.at(-1)?.text).toBe('原回答')
  expect(run).toHaveBeenCalledOnce()
  await request({ op: 'revoke', projectId: start.projectId })
  expect(wake!(async () => {})).toBe(false)
})
