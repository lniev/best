import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as settled } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { localCommandSchema, localSnapshotSchema } from '@best/contracts'
import type { HostTurn } from '../../../../src/main/agent/registry'
import { openPersistence } from '../../../../src/main/storage/persistence'
import { AgentManager } from '../../../../src/main/tasks/manager'
import { localToolsAvailable } from '../../../../src/main/projects/access'

const local = it.runIf(typeof process.getuid === 'function')
const temporary: string[] = []
const managers: AgentManager[] = []
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.stop()
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const profile = mkdtempSync(join(realpathSync(tmpdir()), 'best-restart-'))
  temporary.push(profile)
  const root = join(profile, 'work')
  mkdirSync(root)
  mkdirSync(join(root, '.git'))
  const run = vi.fn(async (turn: HostTurn) => {
    turn.bind('saved-thread')
    turn.emit('answer', 'verified')
  })
  const confirm = vi.fn(async () => true)
  const choose = vi.fn(async () => root as string | undefined)
  function open(executable = '/fixture/codex', fingerprint?: string) {
    const store = openPersistence(profile, 'https://api.example.test', 22)
    const manager = new AgentManager({
      userId: 22,
      valid: () => true,
      notify() {},
      confirm,
      choose,
      persistence: { store, state: store.load() },
      engines: [
        {
          info: {
            id: 'codex',
            name: 'Codex',
            available: true,
            resume: true,
            models: [
              { id: 'default', name: 'Default' },
              { id: 'alternate', name: 'Alternate' },
            ],
          },
          executable,
          fingerprint,
          run,
        },
      ],
    })
    managers.push(manager)
    const send = manager.request.bind(manager)
    const snapshot = async () => {
      await settled()
      return localSnapshotSchema.parse(await send({ op: 'snapshot' }))
    }
    return {
      send,
      visualization: manager.visualization.bind(manager),
      taskImages: manager.taskImages.bind(manager),
      snapshot,
      saveLayout: manager.saveLayout.bind(manager),
      close: () => manager.stop(),
    }
  }
  return { open, root, profile, run, choose, confirm }
}

it.runIf(localToolsAvailable)('freezes each HTML version, restores it without reopening files and enforces grant checks', async () => {
  const { open, root, run, profile } = fixture()
  const first = open()
  const projectId = (await first.send({ op: 'pick' })).projects[0].id
  const start = {
    op: 'start', projectId, agentId: 'codex', modelId: 'default', taskId: randomUUID(), prompt: '第一版',
  } as const
  const path = join(root, 'mock.html')
  run.mockImplementation(async turn => {
    turn.bind('saved-thread')
    writeFileSync(path, '<h1>' + turn.task.prompt + '</h1>')
    turn.emit('answer', '\uE200visualize\uE202{"path":"mock.html"}\uE201')
  })
  await first.send(start)
  const snapshot = await first.snapshot()
  const conversationId = snapshot.activeConversationId!
  const secondTask = { ...start, taskId: randomUUID(), conversationId, prompt: '第二版' }
  await first.send(secondTask)
  const final = await first.snapshot()
  expect(final.tasks.map(t => t.partsVersion)).toEqual([1, 1])
  expect(JSON.stringify(final)).not.toContain('<h1>')
  expect(JSON.stringify(final)).not.toContain('turnMemories')
  expect(await first.visualization(start.taskId, 0)).toBe('<h1>第一版</h1>')
  await first.close()
  rmSync(path)
  const store = openPersistence(profile, 'https://api.example.test', 22)
  try {
    const state = store.load()
    expect(state.turnMemories?.map(item => item.goal)).toEqual(['第一版', '第二版'])
    expect(state.tasks[0].partMessages).toEqual(final.tasks[0].partMessages)
  } finally {
    store.close()
  }
  const recovered = open()
  expect(await recovered.visualization(start.taskId, 0)).toBe('<h1>第一版</h1>')
  expect(await recovered.visualization(secondTask.taskId, 0)).toBe('<h1>第二版</h1>')
  await recovered.send({ op: 'revoke', projectId })
  await expect(recovered.visualization(start.taskId, 0)).rejects.toThrow()
  expect(run).toHaveBeenCalledTimes(2)
})

it.runIf(localToolsAvailable)('reads a legacy path under its current project grant without re-running or rewriting old tasks', async () => {
  const { open, root, run, profile } = fixture()
  const first = open()
  const projectId = (await first.send({ op: 'pick' })).projects[0].id
  await first.close()
  const taskId = randomUUID()
  const prior = openPersistence(profile, 'https://api.example.test', 22)
  try {
    const state = prior.load()
    state.tasks.push({
      id: taskId, projectId, conversationId: randomUUID(), agentId: 'codex', modelId: 'default',
      prompt: '旧版', createdAt: 1, status: 'completed', changes: [],
      events: [{ seq: 1, kind: 'answer', text: '\uE200visualize\uE202{"path":"legacy.html"}\uE201' }],
    })
    prior.save(state)
  } finally {
    prior.close()
  }
  writeFileSync(join(root, 'legacy.html'), '<strong>legacy</strong>')
  const second = open()
  const task = (await second.snapshot()).tasks[0]
  expect(task.partMessages?.[1].parts[0]).toMatchObject({ type: 'visualization', index: 0 })
  expect(await second.visualization(taskId, 0)).toBe('<strong>legacy</strong>')
  await second.close()
  expect(run).not.toHaveBeenCalled()
  const check = openPersistence(profile, 'https://api.example.test', 22)
  try {
    expect(check.load().tasks[0].partsVersion).toBeUndefined()
  } finally {
    check.close()
  }
})

local('restores a native conversation only after the same directory and adapter are verified', async () => {
  const { open, root, run, choose, confirm } = fixture()
  const one = open()
  const projectId = (await one.send({ op: 'pick' })).projects[0].id
  await one.send({ op: 'favorite', projectId, favorite: true })
  await one.send({ op: 'rename', projectId, alias: 'Work' })
  const start = {
    op: 'start',
    projectId,
    agentId: 'codex',
    modelId: 'default',
    taskId: randomUUID(),
    prompt: 'first',
  } as const
  await one.send(start)
  const conversationId = (await one.snapshot()).activeConversationId!
  await one.close()
  const follow = { ...start, conversationId, taskId: randomUUID(), prompt: 'second', modelId: 'alternate' }
  const changed = open('/other/codex')
  const prior = await changed.snapshot()
  expect(prior).toMatchObject({
    activeConversationId: conversationId,
    activeProjectId: projectId,
    projects: [{ kind: 'worktree', favorite: true, alias: 'Work', authorized: true }],
    tasks: [{ status: 'completed', resumeIssue: expect.stringContaining('程序') }],
  })
  expect(JSON.stringify(prior)).not.toContain('saved-thread')
  expect(JSON.stringify(prior)).not.toContain(root)
  expect(JSON.stringify(prior)).not.toContain('rememberAccess')
  await expect(changed.send(follow)).rejects.toThrow('程序')
  await changed.close()
  const two = open()
  await two.send(follow)
  expect(choose).toHaveBeenCalledOnce()
  expect((await two.snapshot()).tasks[1].status).toBe('completed')
  expect(confirm).not.toHaveBeenCalled()
  expect(run).toHaveBeenCalledTimes(2)
  expect(run.mock.calls[1][0].nativeId).toBe('saved-thread')
  await two.close()
  renameSync(root, root + '-moved')
  mkdirSync(root)
  mkdirSync(join(root, '.git'))
  const three = open()
  expect((await three.snapshot()).projects[0].authorized).toBe(false)
  await expect(three.send({ ...follow, taskId: randomUUID() })).rejects.toThrow('授权')
  expect((await three.snapshot()).tasks.map((task) => [task.conversationId, task.modelId])).toEqual([
    [conversationId, 'default'],
    [conversationId, 'alternate'],
  ])
  await expect(three.send({ op: 'grant', projectId })).rejects.toThrow('不匹配')
  const remove = { op: 'removeConversation', conversationId } as const
  confirm.mockResolvedValueOnce(false)
  expect((await three.send(remove)).tasks).toHaveLength(2)
  expect((await three.send(remove)).tasks).toHaveLength(0)
  await three.send({ op: 'remove', projectId })
  await three.close()
  expect(await open().snapshot()).toMatchObject({ tasks: [], projects: [] })
})

local(
  'remembers legacy picks but preserves explicit revocation through cancellation and restarts',
  async () => {
    const { open, choose, profile } = fixture()
    const first = open()
    const projectId = (await first.send({ op: 'pick' })).projects[0].id
    await first.close()
    const store = openPersistence(profile, 'https://api.example.test', 22)
    try {
      const state = store.load()
      delete state.projects[0].rememberAccess
      store.save(state)
    } finally {
      store.close()
    }

    const upgraded = open()
    expect((await upgraded.snapshot()).projects[0].authorized).toBe(true)
    await upgraded.send({ op: 'grant', projectId })
    expect(choose).toHaveBeenCalledOnce()
    await upgraded.send({ op: 'revoke', projectId })
    await upgraded.close()
    const revoked = open()
    expect((await revoked.snapshot()).projects[0].authorized).toBe(false)
    choose.mockResolvedValueOnce(undefined)
    expect((await revoked.send({ op: 'grant', projectId })).projects[0].authorized).toBe(false)
    await revoked.close()

    const again = open()
    expect((await again.snapshot()).projects[0].authorized).toBe(false)
    await again.send({ op: 'grant', projectId })
    await again.close()
    expect((await open().snapshot()).projects[0].authorized).toBe(true)
    expect(choose).toHaveBeenCalledTimes(3)
  },
)

local('rejects a symlink replacement without blocking a second remembered folder', async () => {
  const { open, choose, root, profile } = fixture()
  const folder = join(profile, 'folder')
  mkdirSync(folder)
  const first = open()
  await first.send({ op: 'pick' })
  choose.mockResolvedValueOnce(folder)
  await first.send({ op: 'pick' })
  await first.close()
  renameSync(root, root + '-moved')
  symlinkSync(root + '-moved', root, 'dir')
  const next = open()
  expect((await next.snapshot()).projects.map((p) => p.authorized)).toEqual([false, true])
  expect(choose).toHaveBeenCalledTimes(2)
})

local('restores review references and directory access and clears both when removing a project', async () => {
  const { open } = fixture()
  const one = open()
  const projectId = (await one.send({ op: 'pick' })).projects[0].id
  const layout = {
    side: 'changes' as const,
    width: 378,
    height: 230,
    tabs: [{ kind: 'preview' as const, projectId, target: { kind: 'file' as const, path: 'src/main.ts' } }],
  }
  one.saveLayout(layout)
  await one.close()
  const two = open()
  expect(await two.snapshot()).toMatchObject({ layout, projects: [{ authorized: true }] })
  await two.send({ op: 'remove', projectId })
  two.saveLayout(layout)
  await two.close()
  expect((await open().snapshot()).layout?.tabs).toEqual([])
})

local('persists cloud grouping per account without granting access and drops stale project links', async () => {
  const { open, profile, run } = fixture()
  const first = open()
  const projectId = (await first.send({ op: 'pick' })).projects[0].id
  const conversationId = randomUUID()
  const layout = {
    side: 'hidden' as const,
    width: 378,
    height: 230,
    tabs: [],
    cloudProjects: { [conversationId]: projectId, [randomUUID()]: randomUUID() },
  }
  first.saveLayout(layout)
  await first.send({ op: 'revoke', projectId })
  await first.close()

  const other = openPersistence(profile, 'https://api.example.test', 23)
  try {
    expect(other.load().layout?.cloudProjects).toBeUndefined()
  } finally {
    other.close()
  }
  const saved = openPersistence(profile, 'https://api.example.test', 22)
  try {
    const state = saved.load()
    expect(state.layout?.cloudProjects).toEqual({ [conversationId]: projectId })
    // A stale layout on disk must also be checked when restoring the account.
    saved.save({ ...state, layout })
  } finally {
    saved.close()
  }
  const second = open()
  const restored = await second.snapshot()
  expect(restored.layout?.cloudProjects).toEqual({ [conversationId]: projectId })
  expect(restored.projects[0].authorized).toBe(false)
  expect(restored.tasks).toEqual([])
  expect((await second.send({ op: 'remove', projectId })).layout?.cloudProjects).toEqual({})
  second.saveLayout(layout)
  await second.close()
  expect((await open().snapshot()).layout?.cloudProjects).toEqual({})
  expect(run).not.toHaveBeenCalled()
})

local('never replays a waiting approval or a scheduled task on reopening', async () => {
  const { open, run, confirm } = fixture()
  const execute = vi.fn()
  run.mockImplementationOnce(async (turn) => {
    if (await turn.approve('执行命令', 'private-command-details')) execute()
  })
  const one = open()
  const projectId = (await one.send({ op: 'pick' })).projects[0].id
  const start = {
    op: 'start',
    projectId,
    agentId: 'codex',
    modelId: 'default',
    taskId: randomUUID(),
    prompt: 'waiting',
  } as const
  await one.send(start)
  const { approval } = await one.snapshot()
  expect(approval).toMatchObject({ title: '执行命令', detail: 'private-command-details' })
  await one.send({ ...start, taskId: randomUUID(), delayMinutes: 1 })
  await one.close()
  const two = open()
  const snapshot = await two.snapshot()
  expect(snapshot.tasks.map((t) => t.status)).toEqual(['interrupted', 'interrupted'])
  expect(snapshot.approval).toBeUndefined()
  expect(JSON.stringify(snapshot)).not.toContain('private-command-details')
  await expect(two.send({ op: 'decide', approvalId: approval!.id, choice: 'once' })).rejects.toThrow()
  expect(localCommandSchema.safeParse({ op: 'decide', approvalId: approval!.id, allow: true }).success).toBe(
    false,
  )
  expect(confirm).not.toHaveBeenCalled()
  expect(run).toHaveBeenCalledOnce()
  expect(execute).not.toHaveBeenCalled()
})

local('restores the history of a full-access turn but not its live authorization', async () => {
  const { open, run, confirm } = fixture()
  run.mockImplementation(async (turn) => {
    turn.bind('saved-thread')
    const allowed = await turn.approve('执行命令', 'pwd', { kind: 'command', tool: 'Bash' })
    turn.emit('answer', allowed ? 'approved' : 'denied')
  })
  const one = open()
  const projectId = (await one.send({ op: 'pick' })).projects[0].id
  const start = {
    op: 'start',
    projectId,
    agentId: 'codex',
    modelId: 'default',
    taskId: randomUUID(),
    prompt: 'first',
  } as const
  await one.send({ ...start, permission: 'full-access' })
  const first = await one.snapshot()
  expect(first.permissionGrants?.[0].fullAccess).toBe(true)
  expect(first.tasks[0].events.at(-1)?.text).toBe('approved')
  await one.close()

  const two = open()
  const prior = await two.snapshot()
  expect(prior.permissionGrants).toEqual([])
  expect(prior.tasks[0].permission).toBe('full-access')
  await two.send({ ...start, conversationId: prior.tasks[0].conversationId, taskId: randomUUID() })
  const next = await two.snapshot()
  expect(next.tasks[1].permission).toBe('workspace-write')
  expect(next.approval?.title).toBe('执行命令')
  await two.send({ op: 'decide', approvalId: next.approval!.id, choice: 'deny' })
  expect((await two.snapshot()).tasks[1].events.at(-1)?.text).toBe('denied')
  expect(confirm).not.toHaveBeenCalled()
})

local(
  'restores public activity and attachment labels only, with no replayable steer or queued turn',
  async () => {
    const { open, run } = fixture()
    run.mockImplementationOnce(async (turn) => {
      turn.bind('saved-thread')
      turn.onSteer?.(async () => {})
      turn.emit('summary', '公开摘要')
      turn.emit('file', 'README.md')
      turn.usage?.({ input: 20, output: 2, total: 22 })
      await new Promise<void>((resolve) =>
        turn.signal.addEventListener('abort', () => resolve(), { once: true }),
      )
    })
    const one = open()
    const projectId = (await one.send({ op: 'pick' })).projects[0].id
    const start = {
      op: 'start' as const,
      projectId,
      agentId: 'codex' as const,
      modelId: 'default',
      taskId: randomUUID(),
      prompt: 'first',
      permission: 'read-only' as const,
      context: [{ kind: 'text' as const, name: 'context.md', text: 'raw attachment body' }],
    }
    const { activeConversationId: conversationId } = await one.send(start)
    expect((await one.snapshot()).tasks[0].steerable).toBe(true)
    await one.send({ ...start, conversationId, taskId: randomUUID(), queue: true, prompt: 'second' })
    await one.close()
    const two = open()
    const history = await two.snapshot()
    expect(history.tasks.map((t) => t.status)).toEqual(['interrupted', 'interrupted'])
    expect(history.tasks[0]).toMatchObject({
      prompt: 'first',
      permission: 'read-only',
      context: [{ kind: 'text', label: 'context.md' }],
      usage: { total: 22 },
    })
    expect(history.tasks[0].events.map((e) => e.kind)).toContain('summary')
    expect(JSON.stringify(history)).not.toContain('raw attachment body')
    expect(history.tasks[0].steerable).toBeUndefined()
    expect(history.projects[0].authorized).toBe(true)
    await expect(
      two.send({ op: 'steer', taskId: start.taskId, requestId: randomUUID(), prompt: 'late' }),
    ).rejects.toThrow()
    expect(run).toHaveBeenCalledTimes(1)
  },
)

it.runIf(localToolsAvailable)(
  'restores named image outputs after restart without reviving chat grants or retaining deleted files',
  async () => {
    const { open, root, run, confirm } = fixture()
    const output = join(root, '.temp', 'logo')
    mkdirSync(output, { recursive: true })
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>'
    writeFileSync(join(output, 'idata-icon.svg'), svg)
    run.mockImplementation(async (turn) => {
      turn.bind('saved-thread')
      await turn.approve('Bash', 'ls', { kind: 'command', tool: 'Bash', id: 'operation' })
      turn.emit('file', 'Writing .temp/logo/idata-icon.svg')
      turn.emit('answer', '已生成图标。')
    })
    const first = open()
    const projectId = (await first.send({ op: 'pick' })).projects[0].id
    const start = {
      op: 'start',
      agentId: 'codex',
      modelId: 'default',
      prompt: '生成 logo',
      taskId: randomUUID(),
      projectId,
    } as const
    await first.send(start)
    const grant = (await first.snapshot()).approval!
    expect(grant.remember).toContain('Bash')
    await first.send({ op: 'decide', approvalId: grant.id, choice: 'session' })
    const prior = await first.snapshot()
    expect(prior.permissionGrants).toHaveLength(1)
    expect(JSON.stringify(prior)).not.toContain(svg)
    await first.close()
    const second = open()
    const current = await second.snapshot()
    expect(current.permissionGrants).toEqual([])
    expect((await second.taskImages(start.taskId)).map((row) => row.path)).toEqual([
      '.temp/logo/idata-icon.svg',
    ])
    await second.send({ ...start, taskId: randomUUID(), conversationId: prior.tasks[0].conversationId })
    const follow = (await second.snapshot()).approval!
    expect(follow.title).toBe('Bash')
    expect(follow.id).not.toBe(grant.id)
    await expect(second.send({ op: 'decide', approvalId: grant.id, choice: 'session' })).rejects.toThrow()
    await second.send({ op: 'decide', approvalId: follow.id, choice: 'once' })
    await second.snapshot()
    expect(confirm).not.toHaveBeenCalled()
    renameSync(join(output, 'idata-icon.svg'), join(output, 'renamed.svg'))
    await expect(second.taskImages(start.taskId)).rejects.toThrow('原图已移动')
  },
)

local('migrates retired best-local tasks across restart', async () => {
  const { open, profile, run } = fixture()
  const old = open()
  const projectId = (await old.send({ op: 'pick' })).projects[0].id
  await old.close()

  const storage = openPersistence(profile, 'https://api.example.test', 22)
  const original = storage.load()
  const modelId = randomUUID()
  const conversationId = randomUUID()
  const ids = [randomUUID(), randomUUID()]
  storage.save({
    ...original,
    agentPreferences: {
      defaultAgentId: 'best-local',
      models: { 'best-local': modelId },
      paths: {},
      disabled: [],
    },
    tasks: [
      {
        id: ids[0],
        projectId,
        conversationId,
        modelId,
        agentId: 'best-local',
        status: 'completed',
        prompt: 'old',
        createdAt: 1,
        events: [{ seq: 1, kind: 'answer', text: 'archived answer' }],
        changes: [],
      },
      {
        id: ids[1],
        projectId,
        conversationId,
        modelId,
        agentId: 'best-local',
        status: 'queued',
        prompt: 'follow-up',
        createdAt: 2,
        events: [],
        changes: [],
      },
    ],
  })
  storage.close()

  const next = open()
  try {
    await next.send({ op: 'select', projectId, conversationId })
    const snapshot = await next.snapshot()
    expect(snapshot.activeConversationId).toBe(conversationId)
    expect(snapshot.defaultAgentId).toBe('codex')
    expect(snapshot.agents.map((agent) => agent.id)).not.toContain('best-local')
    expect(snapshot.tasks.find((task) => task.id === ids[0])).toMatchObject({
      status: 'completed',
      events: [expect.objectContaining({ text: 'archived answer' })],
      resumeIssue: expect.stringContaining('已下线'),
    })
    expect(snapshot.tasks.find((task) => task.id === ids[1])?.status).toBe('interrupted')

    const taskId = randomUUID()
    const blocked = {
      op: 'start' as const,
      agentId: 'best-local' as const,
      projectId,
      taskId,
      modelId,
      prompt: 'blocked',
    }
    await expect(next.send(blocked)).rejects.toThrow('已下线')
    await expect(next.send({ ...blocked, conversationId })).rejects.toThrow('已下线')
    await expect(next.send({ ...blocked, agentId: 'codex', conversationId })).rejects.toThrow()
  } finally {
    await next.close()
  }

  const reopened = open()
  try {
    const snapshot = await reopened.snapshot()
    expect(snapshot.tasks.map((task) => task.id).sort()).toEqual([...ids].sort())
    expect(snapshot.tasks.find((task) => task.id === ids[0])?.events).toEqual([
      expect.objectContaining({ text: 'archived answer' }),
    ])
    expect(snapshot.tasks.find((task) => task.id === ids[1])?.status).toBe('interrupted')
    expect(run).not.toHaveBeenCalled()
  } finally {
    await reopened.close()
  }
})

local('restores codex as default when it is re-enabled', async () => {
  const { open, profile, run } = fixture()
  const storage = openPersistence(profile, 'https://api.example.test', 22)
  const original = storage.load()
  storage.save({
    ...original,
    agentPreferences: { defaultAgentId: 'best-local', disabled: ['codex'], paths: {}, models: {} },
    tasks: [],
  })
  storage.close()

  const first = open()
  try {
    expect((await first.snapshot()).defaultAgentId).toBeUndefined()
    expect((await first.send({ op: 'agentEnabled', agentId: 'codex', enabled: true })).defaultAgentId).toBe(
      'codex',
    )
  } finally {
    await first.close()
  }

  const second = open()
  try {
    expect((await second.snapshot()).defaultAgentId).toBe('codex')
    expect(run).not.toHaveBeenCalled()
  } finally {
    await second.close()
  }
})

local('分支空记录跨重启并与父会话隔离', async () => {
  const { open, run } = fixture();
  const one = open();
  const projectId = (await one.send({ op: 'pick' })).projects[0].id;
  await one.send({ op: 'start', projectId, agentId: 'codex', modelId: 'default', taskId: randomUUID(), prompt: '父目标' });
  const root = (await one.snapshot()).tasks[0];
  const cmd = {
    op: 'forkConversation',
    id: randomUUID(),
    projectId,
    kind: 'branch',
    throughTaskId: root.id,
    parentConversationId: root.conversationId,
    agentId: 'codex',
  } as const;
  await one.send(cmd);
  await one.close();
  const two = open();
  const snap = await two.snapshot();
  expect(snap.activeConversationId).toBe(cmd.id);
  expect(snap.branches?.[0].throughTaskId).toBe(root.id);
  expect(snap.tasks.length).toBe(1);
  await two.send({ op: 'start', projectId, agentId: 'codex', modelId: 'default', taskId: randomUUID(), prompt: '子目标', conversationId: cmd.id });
  let settledSnap = await two.snapshot();
  for (let i = 0; i < 30; i += 1) {
    await settled();
    settledSnap = await two.snapshot();
    if (settledSnap.tasks.some((t) => t.conversationId === cmd.id)) {
      const last = settledSnap.tasks[settledSnap.tasks.length - 1];
      if (last.status === 'completed') {
        break;
      }
    }
  }
  const call = run.mock.calls[1][0];
  expect(call.nativeId).toBeUndefined();
  expect(call.input?.text).toContain('父目标');
  expect(settledSnap.tasks.at(-1)?.status).toBe('completed');
  expect(call.pluginToolsMcp?.parentContext).toBe(true);
  const parentBefore = settledSnap.tasks.find((t) => t.id === root.id);
  expect(parentBefore?.prompt).toBe('父目标');
  expect(run.mock.calls[0][0].pluginToolsMcp?.parentContext).toBeUndefined();
  await expect(two.send({ op: 'removeConversation', conversationId: root.conversationId })).rejects.toThrow();
  await two.send({ op: 'removeConversation', conversationId: cmd.id });
  const afterRemove = await two.snapshot();
  expect(afterRemove.tasks.some((t) => t.id === root.id)).toBe(true);
  await two.send({op: 'revoke', projectId});
  await expect(two.send({ ...cmd, id: randomUUID() })).rejects.toThrow();
});

local('persists project full access across restart and clears it when disabled', async () => {
  const { open, run } = fixture()
  const fingerprint = 'fixture-codex-identity'
  const one = open('/fixture/codex', fingerprint)
  const projectId = (await one.send({ op: 'pick' })).projects[0].id
  await one.send({ op: 'setProjectFullAccess', projectId, agentId: 'codex', enabled: true })
  expect((await one.snapshot()).projectFullAccess).toEqual([{ projectId, agentId: 'codex' }])
  await one.close()

  const two = open('/fixture/codex', fingerprint)
  try {
    expect((await two.snapshot()).projectFullAccess).toEqual([{ projectId, agentId: 'codex' }])
    run.mockImplementation(async (turn) => {
      turn.bind('native-' + turn.task.id)
      turn.emit('answer', 'ok')
    })
    const base = { op: 'start', projectId, agentId: 'codex', modelId: 'default', prompt: 'new' } as const
    const firstId = randomUUID()
    const secondId = randomUUID()
    await two.send({ ...base, taskId: firstId })
    await two.snapshot()
    await two.send({ ...base, taskId: secondId })
    const started = await two.snapshot()
    const first = started.tasks.find((task) => task.id === firstId)!
    const second = started.tasks.find((task) => task.id === secondId)!
    expect(first.conversationId).not.toBe(second.conversationId)
    expect(first.permission).toBe('full-access')
    expect(second.permission).toBe('full-access')
    expect(run).toHaveBeenCalledTimes(2)
    const calls = run.mock.calls.length

    await two.send({ op: 'setProjectFullAccess', projectId, agentId: 'codex', enabled: false })
    expect((await two.snapshot()).projectFullAccess).toEqual([])

    await two.send({ ...base, taskId: firstId, prompt: 'new' })
    const duplicate = await two.snapshot()
    expect(duplicate.tasks.find((task) => task.id === firstId)).toEqual(first)
    expect(run).toHaveBeenCalledTimes(calls)
    await two.send({ ...base, taskId: randomUUID() })
    const afterClear = await two.snapshot()
    expect(afterClear.tasks.at(-1)?.permission).toBe('workspace-write')
  } finally {
    await two.close()
  }

  const three = open('/fixture/codex', fingerprint)
  try {
    const restarted = await three.snapshot()
    expect(restarted.projectFullAccess).toEqual([])
    expect(restarted.tasks.at(-1)?.permission).toBe('workspace-write')
  } finally {
    await three.close()
  }
})
