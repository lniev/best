import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as settled } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { automationBridgeRequestSchema, type AutomationLease } from '@best/contracts'
import { AgentManager } from '../../../../src/main/tasks/manager'
import { automationPrompt, readReport } from '../../../../src/main/automation/report'
import { openPersistence } from '../../../../src/main/storage/persistence'
import type { HostTurn } from '../../../../src/main/agent/registry'

const local = it.runIf(typeof process.getuid === 'function')
it('keeps only the final report when Codex introduces its work before reading the project', () => {
  const output = { title: '巡检完成', summary: '通过', body: '7 项通过，示例 {"a":1}', alert: false }
  const task = {
    status: 'completed',
    events: [
      { kind: 'answer', text: '我会检查状态。' },
      { kind: 'output', text: '私有工具输出' },
      { kind: 'answer', text: JSON.stringify(output) },
    ],
  } as Parameters<typeof readReport>[0]
  const spec = { action: 'alert' } as Parameters<typeof readReport>[1]
  expect(readReport(task, spec)).toEqual(output)
  task.events.pop()
  expect(() => readReport(task, spec)).toThrow()
})
const fixtures: string[] = []
const managers: AgentManager[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const manager of managers.splice(0)) await manager.stop()
  for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true })
})

async function setup() {
  const profile = mkdtempSync(join(realpathSync(tmpdir()), 'best-subscription-'))
  fixtures.push(profile)
  const api = 'https://api.example.test'
  const root = join(profile, 'project')
  mkdirSync(root)
  const run = vi.fn(async (turn: HostTurn) => {
    turn.bind('isolated-' + randomUUID())
    turn.emit('output', 'private tool data')
    turn.emit(
      'answer',
      JSON.stringify({
        title: '服务检查',
        summary: '无异常',
        body: '检查完成',
        alert: false,
        fileId: randomUUID(),
        localPath: '/tmp/private.md',
      }),
    )
  })
  function open(executable = '/fixture/codex') {
    const store = openPersistence(profile, api, 13)
    const manager = new AgentManager({
      userId: 13,
      valid: () => true,
      notify() {},
      confirm: async () => false,
      choose: async () => root,
      persistence: { store, state: store.load() },
      cloud: { api, token: () => 'session-token' },
      engines: [
        {
          info: {
            id: 'codex',
            name: 'Codex',
            available: true,
            resume: true,
            models: [{ id: 'default', name: '默认' }],
          },
          executable,
          run,
        },
      ],
    })
    managers.push(manager)
    return manager
  }
  const manager = open()
  const { projects } = await manager.request({ op: 'pick' })
  const { id: projectId } = projects[0]
  const list = await manager.automation({ op: 'list' })
  if (list.op !== 'list') throw new Error()
  const lease: AutomationLease = {
    id: randomUUID(),
    token: randomUUID(),
    subscriptionId: randomUUID(),
    spec: {
      name: '巡检',
      kind: 'service',
      prompt: '检查服务',
      sources: '本地项目',
      executor: 'desktop',
      agentId: 'codex',
      projectId,
      deviceId: list.desktop.deviceId,
      cycle: 'daily',
      weekday: 1,
      time: '08:30',
      timezone: 'Asia/Shanghai',
      action: 'alert',
      storage: 'project',
      catchUp: false,
    },
  }
  const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(url).toBe(api + '/api/agent/automations/device')
    expect(JSON.parse(String(init?.body))).toEqual({
      op: 'heartbeat',
      token: lease.token,
      id: lease.id,
      deviceId: list.desktop.deviceId,
    })
    return Response.json({ code: 0, message: 'ok', requestId: 'lease', data: { lease } })
  })
  const execute = (instance = manager) => instance.automation({ op: 'execute', token: lease.token, id: lease.id })
  const allow = async () => {
    const prepared = await manager.automation({ op: 'prepare', spec: lease.spec })
    if (prepared.op !== 'prepare') throw new Error()
    const command = { op: 'commit', ticket: prepared.ticket, subscriptionId: lease.subscriptionId } as const
    await manager.automation(command)
    return command
  }
  return { profile, root, open, manager, allow, execute, lease, run, network, projectId }
}

local(
  'runs a saved desktop subscription in a separate read-only turn after restart and archives only the output',
  async () => {
    const { manager, run, execute, allow, root, open, projectId, lease } = await setup()
    await manager.request({
      op: 'start',
      agentId: 'codex',
      prompt: '正在讨论',
      taskId: randomUUID(),
      projectId,
      modelId: 'default',
    })
    await settled()
    const selected = (await manager.request({ op: 'snapshot' })).activeConversationId
    expect(selected).toBeTruthy()
    await allow()
    await manager.stop()
    const restored = open()
    const answer = await execute(restored)
    const fileName = 'Everon-' + lease.id + '.md'
    expect(answer).toEqual({
      op: 'execute',
      output: {
        title: '服务检查',
        summary: '无异常',
        body: '检查完成',
        alert: false,
        fileName,
        localPath: 'docs/' + fileName,
      },
    })
    expect(readFileSync(join(root, 'docs', fileName), 'utf8')).toContain('检查完成')
    const snapshot = await restored.request({ op: 'snapshot' })
    expect(snapshot.activeConversationId).toBe(selected)
    const task = snapshot.tasks.find((t) => t.id === lease.id)
    expect(task?.conversationId).not.toBe(selected)
    expect(task?.permission).toBe('read-only')
    expect(snapshot.projects[0]).not.toHaveProperty('automationGrants')
    await expect(execute(restored)).rejects.toThrow('不会重复执行')
    expect(run).toHaveBeenCalledTimes(2)
  },
)

local(
  'rejects a missing, replayed or mismatched desktop approval, revoked projects and unverified leases',
  async () => {
    const { manager, run, execute, allow, lease, network, projectId } = await setup()
    expect(automationBridgeRequestSchema.safeParse({ op: 'execute', ...lease }).success).toBe(false)
    await expect(execute()).rejects.toThrow('重新保存')
    const commit = await allow()
    await expect(manager.automation(commit)).rejects.toThrow('授权已过期')
    network.mockResolvedValueOnce(new Response(null, { status: 403 }))
    await expect(execute()).rejects.toThrow('任务已过期')
    lease.spec.prompt += ' 改动过'
    await expect(execute()).rejects.toThrow('重新保存')
    await manager.request({ op: 'revoke', projectId })
    await expect(execute()).rejects.toThrow()
    expect(run).not.toHaveBeenCalled()
  },
)

local('a symlinked project docs directory cannot redirect an archive outside the project', async () => {
  const { profile, root, execute, allow, lease } = await setup()
  await allow()
  symlinkSync(profile, join(root, 'docs'))
  await expect(execute()).rejects.toThrow('写入项目')
  expect(existsSync(join(profile, 'Everon-' + lease.id + '.md'))).toBe(false)
})

it('only attaches generic knowledge cards on explicit opt-in and gives due concepts precedence', () => {
  const spec = {
    name: '复习',
    kind: 'review',
    prompt: '请出题',
    executor: 'desktop',
    cycle: 'daily',
    weekday: 1,
    time: '08:00',
    timezone: 'Asia/Shanghai',
    storage: 'none',
    action: 'always',
    catchUp: false,
  } as const
  const source = vi.fn(() => ({
    names: ['Atlas'],
    topics: ['队列', '依赖', '检索', '聚合'].map((name, step) => ({
      projectId: randomUUID(),
      taskId: randomUUID(),
      conversationId: randomUUID(),
      guideId: randomUUID(),
      path: 'src/private.ts',
      title: '本机历史',
      line: 1,
      step,
      reps: 50,
      occurrences: 4,
      automatic: false,
      status: step === 3 ? ('review' as const) : ('known' as const),
      updatedAt: 20 - step,
      concept: 'Atlas 项目的' + name,
      definition: { description: '用于控制异步任务', learningGoal: '掌握如何使用', category: '内部分类' },
    })),
  }))
  automationPrompt(spec, source)
  expect(source).not.toHaveBeenCalled()
  const body = automationPrompt({ ...spec, sources: '@知识地图' }, source)
  expect(body.indexOf('聚合')).toBeGreaterThan(0)
  expect(body.indexOf('聚合')).toBeLessThan(body.indexOf('队列'))
  expect(body).not.toMatch(/检索|Atlas|src\/private|本机历史|内部分类|known|review|reps|projectId/)
})
