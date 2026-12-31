import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as settled } from 'node:timers/promises'
import { localSnapshotSchema, type LocalAgentInfo } from '@best/contracts'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentSignInRequired } from '../../../../src/main/agent/errors'
import type { HostAdapter, HostTurn } from '../../../../src/main/agent/registry'
import { openPersistence } from '../../../../src/main/storage/persistence'
import type { RefreshEngines } from '../../../../src/main/tasks/agent-settings'
import { AgentManager } from '../../../../src/main/tasks/manager'
import { refreshingLabels } from '../../../../src/renderer/src/agent/model-labels'
import { resolveSelection } from '../../../../src/renderer/src/agent/selection'

const local = it.runIf(typeof process.getuid === 'function')
const profiles: string[] = []
const managers: AgentManager[] = []
const quarterHour = 15 * 60_000

function modelClock() {
  // Leave setImmediate real so snapshot() can drain the deferred startup.
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
}

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.stop()
  for (const root of profiles.splice(0)) rmSync(root, { recursive: true, force: true })
  vi.useRealTimers()
})

function fixture() {
  const profile = mkdtempSync(join(realpathSync(tmpdir()), 'best-preferences-'))
  profiles.push(profile)
  const root = join(profile, 'project')
  mkdirSync(root)
  const run = vi.fn(async (turn: HostTurn) => {
    turn.bind('native-id')
    turn.emit('answer', 'answer')
  })
  const probe = vi.fn(async () => ({ login: 'signed-in' as const, checkedAt: 123, version: '1.2.3' }))
  const confirm = vi.fn(async () => true)
  const choose = vi.fn(async () => root)
  const chooseProgram = vi.fn(async (): Promise<string | undefined> => '/custom/codex')
  const models = vi.fn(async (_cwd: string) => [
    { id: 'first', name: 'First' },
    { id: 'second', name: 'Second' },
  ])
  const binary = { version: '1' }
  const inputs = { codex: 'a'.repeat(64), claude: 'b'.repeat(64), kimi: 'c'.repeat(64) }
  const extra: HostAdapter[] = []
  function addPreset(id: 'kimi' | 'claude') {
    const list = vi.fn(async (): Promise<LocalAgentInfo['models']> => [{ id: id + '-model', name: id }])
    extra.push({
      info: {
        id,
        name: id,
        available: true,
        resume: true,
        autoListModels: true,
        models: [{ id: 'default', name: 'Default' }],
      },
      executable: '/system/' + id,
      fingerprint: '1',
      modelInputStamp: () => inputs[id],
      models: list,
      run,
    })
    return list
  }
  const refreshEngines: RefreshEngines = (paths) => [
    {
      info: {
        id: 'codex',
        name: 'Codex',
        available: paths.codex !== '/missing',
        resume: true,
        customPath: !!paths.codex,
        autoListModels: !paths.codex,
        pathLabel: 'codex',
        models: [{ id: 'default', name: 'Default' }],
      },
      probe,
      run,
      models,
      executable: paths.codex ?? '/system/codex',
      fingerprint: binary.version,
      modelInputStamp: () => inputs.codex,
    },
    { info: { id: 'acp', name: 'ACP', available: true, resume: true, models: [{ id: 'default', name: 'Default' }] }, run },
    ...extra,
  ]
  function open(userId = 1) {
    const store = openPersistence(profile, 'https://api.example.test', userId)
    const state = store.load()
    const manager = new AgentManager({
      userId,
      valid: () => true,
      notify() {},
      chooseProgram,
      confirm,
      refreshEngines,
      engines: refreshEngines(state.agentPreferences?.paths ?? {}),
      persistence: { store, state },
      choose,
    })
    managers.push(manager)
    const send = manager.request.bind(manager)
    const snapshot = async () => {
      await settled()
      return localSnapshotSchema.parse(await send({ op: 'snapshot' }))
    }
    const ready = () =>
      vi.waitFor(async () => {
        const current = await snapshot()
        expect(current.agents[0].modelsLoaded).toBe(true)
        return current
      })
    return { manager, send, snapshot, ready, store, close: () => manager.stop() }
  }
  return {
    open,
    profile,
    choose,
    chooseProgram,
    confirm,
    models,
    probe,
    run,
    binary,
    inputs,
    addPreset,
    extra,
  }
}

const agentId = 'codex'
const setPath = { op: 'agentPath', agentId, reset: false } as const
const start = { op: 'start', agentId, modelId: 'default', prompt: 'test' } as const

local('persists the automatic compaction switch per account only for supported agents', async () => {
  const { open, addPreset } = fixture()
  addPreset('kimi')
  const first = open()
  const [codex, acp, kimi] = (await first.snapshot()).agents
  expect(codex.autoCompact).toBe(true)
  expect(acp.autoCompact).toBeUndefined()
  expect(kimi.autoCompact).toBe(true)
  const toggle = { op: 'setAutoCompact', agentId, enabled: false } as const
  await expect(first.send({ ...toggle, agentId: 'acp' })).rejects.toThrow('不支持')
  expect((await first.send(toggle)).agents[0].autoCompact).toBe(false)
  expect((await first.snapshot()).agents[2].autoCompact).toBe(true)
  await first.send({ ...toggle, agentId: 'kimi' })
  await first.close()
  const reopened = open()
  expect((await reopened.snapshot()).agents[0].autoCompact).toBe(false)
  expect((await open(2).snapshot()).agents.map(a => a.autoCompact)).toEqual([true, undefined, true])
  expect((await reopened.send({ ...toggle, enabled: true })).agents[0].autoCompact).toBe(true)
  expect((await reopened.snapshot()).agents[2].autoCompact).toBe(false)
})

local('does not expose manual or automatic Kimi maintenance without native resume support', async () => {
  const { open, addPreset, extra } = fixture()
  addPreset('kimi')
  extra[0].info.resume = false
  const one = open()
  expect((await one.snapshot()).agents[2].autoCompact).toBeUndefined()
  await expect(one.send({ op: 'setAutoCompact', agentId: 'kimi', enabled: true })).rejects.toThrow('不支持')
})

local('persists the Kimi post-compaction reading and resumes the same conversation without replay', async () => {
  const { open, addPreset, run } = fixture()
  addPreset('kimi')
  run.mockImplementation(async turn => {
    turn.bind('kimi-real-handle-fixture')
    if (!turn.task.compact) {
      turn.emit('answer', '答复')
      turn.usage?.({ input: 820, output: 90, total: 910, scope: 'session', used: 910, window: 1000 })
      return
    }
    turn.emit('compact', '正在压缩上下文', { id: 'k', action: 'compact', state: 'running' })
    turn.usage?.({ input: 16, output: 4, total: 20, scope: 'session', used: 20, window: 1000 })
    turn.emit('compact', '上下文已压缩 · 910 → 955 Token', { id: 'k', action: 'compact', state: 'completed' })
    turn.usage?.({ input: 860, output: 95, total: 955, scope: 'session', used: 955, window: 1000 })
  })
  const one = open()
  const projectId = (await one.send({ op: 'pick' })).projects[0].id
  const input = { ...start, agentId: 'kimi' as const, projectId, taskId: randomUUID() }
  const { activeConversationId: conversationId } = await one.send(input)
  expect((await one.snapshot()).tasks.map(t => t.status)).toEqual(['completed', 'completed'])
  await one.close()
  const two = open()
  const after = await two.snapshot()
  expect(after.tasks[1]).toMatchObject({
    compact: true, conversationId, agentId: 'kimi', status: 'completed',
    usage: { input: 860, output: 95, total: 955, scope: 'session', used: 955, window: 1000 },
  })
  expect(after.tasks[1].usage?.tokensPerSecond).toBeUndefined()
  expect(after.tasks[1].events.at(-1)?.text).toContain('910 → 955')
  expect(run).toHaveBeenCalledTimes(2)
  await two.send({ ...input, conversationId, taskId: randomUUID() })
  const latest = (await two.snapshot()).tasks.at(-1)
  expect(latest?.status).toBe('completed')
  expect(latest?.usage?.tokensPerSecond).toBeUndefined()
  expect(run).toHaveBeenCalledTimes(3)
  expect(run.mock.calls[2][0].nativeId).toBe('kimi-real-handle-fixture')
})

local(
  'restores per-user settings and project grants without persisting probes or custom program catalogs',
  async () => {
    const { open, probe, confirm, models } = fixture()
    const one = open()
    const { send } = one
    await one.ready()
    models.mockClear()
    await send(setPath)
    await send({ op: 'rescan' })
    expect(probe).not.toHaveBeenCalled()
    confirm.mockResolvedValueOnce(false)
    await send({ op: 'probe', agentId })
    expect(probe).not.toHaveBeenCalled()
    const checked = await send({ op: 'probe', agentId })
    expect(checked.agents[0]).toMatchObject({ login: 'signed-in', version: '1.2.3', canListModels: true })
    const projectId = (await send({ op: 'pick' })).projects[0].id
    await send({ op: 'models', projectId, agentId })
    expect(models).toHaveBeenCalledOnce()
    await send({ op: 'defaultAgent', agentId })
    await expect(send({ op: 'defaultModel', agentId, modelId: 'nonexistent' })).rejects.toThrow()
    await send({ op: 'defaultModel', agentId, modelId: 'second' })
    await expect(send({ op: 'defaultModel', agentId: 'best-local', modelId: 'invalid' })).rejects.toThrow()
    await expect(send({ op: 'agentEnabled', agentId: 'best-local', enabled: false })).rejects.toThrow('已下线')
    await send({ op: 'agentEnabled', agentId: 'acp', enabled: false })
    await one.close()
    const two = open()
    const snapshot = await two.snapshot()
    expect(snapshot.defaultAgentId).toBe('codex')
    expect(snapshot.agents[0]).toMatchObject({ customPath: true, defaultModelId: 'second' })
    expect(snapshot.agents[0].models.map((m) => m.id)).toEqual(['default', 'second'])
    expect(snapshot.agents[0].checkedAt).toBeUndefined()
    expect(snapshot.agents[1]).toMatchObject({ enabled: false, available: false })
    expect(snapshot.projects[0].authorized).toBe(true)
    expect(JSON.stringify(snapshot)).not.toContain('/custom/codex')
    expect(models).toHaveBeenCalledOnce()
    const other = await open(2).ready()
    expect(other.defaultAgentId).toBe('cloud')
    expect(other.agents[0]).toMatchObject({ customPath: false, defaultModelId: 'default' })
    expect(other.agents[1].enabled).toBe(true)
    expect(other.projects).toEqual([])
    models.mockResolvedValueOnce([{ id: 'first', name: 'First' }])
    expect((await two.send({ op: 'models', agentId, projectId })).agents[0].defaultModelId).toBe('default')
  },
)

local(
  'leaves settings unchanged on picker cancellation, declined paths, write failure or stale confirmation',
  async () => {
    const { open, chooseProgram, confirm, probe } = fixture()
    const { send, store, snapshot, close } = open()
    chooseProgram.mockResolvedValueOnce(undefined)
    expect((await send(setPath)).agents[0].customPath).toBe(false)
    chooseProgram.mockResolvedValueOnce('/missing')
    await expect(send(setPath)).rejects.toThrow()
    vi.spyOn(store, 'save').mockImplementationOnce(() => {
      throw new Error('disk')
    })
    await expect(send(setPath)).rejects.toThrow()
    expect((await snapshot()).agents[0].customPath).toBe(false)
    await send(setPath)
    expect((await send({ ...setPath, reset: true })).agents[0].customPath).toBe(false)
    const gate = Promise.withResolvers<boolean>()
    confirm.mockReturnValueOnce(gate.promise)
    const pending = send({ op: 'probe', agentId })
    await expect(send(setPath)).rejects.toThrow('等待')
    await close()
    gate.resolve(true)
    await expect(pending).rejects.toThrow()
    expect(probe).not.toHaveBeenCalled()
  },
)

local(
  'prevents dispatch after disabling or replacing a program and keeps bound history separate',
  async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { open, run, binary } = fixture()
    const { send, snapshot } = open()
    const projectId = (await send({ op: 'pick' })).projects[0].id
    await send({ op: 'defaultAgent', agentId })
    const input = { ...start, projectId, taskId: randomUUID() }
    const running = send(input)
    await expect(send(setPath)).rejects.toThrow('等待')
    await running
    const task = (await snapshot()).tasks[0]
    const scheduled = { ...input, conversationId: task.conversationId, taskId: randomUUID(), delayMinutes: 1 }
    await send(scheduled)
    const disabled = await send({ op: 'agentEnabled', agentId, enabled: false })
    expect(disabled.defaultAgentId).toBe('cloud')
    expect(disabled.tasks[1].status).toBe('interrupted')
    expect(disabled.agents[0]).toMatchObject({ enabled: false, available: false, pathLabel: 'codex' })
    await expect(send({ ...input, taskId: randomUUID() })).rejects.toThrow('停用')
    await send({ op: 'agentEnabled', agentId, enabled: true })
    await send({ ...scheduled, taskId: randomUUID() })
    expect((await send({ op: 'rescan' })).tasks[2].status).toBe('scheduled')
    binary.version = '2'
    const refreshed = await send({ op: 'rescan' })
    expect(refreshed.tasks[2].status).toBe('interrupted')
    expect(refreshed.tasks[0]).toMatchObject({ ...task, resumeIssue: expect.stringContaining('程序') })
    await expect(send({ ...scheduled, taskId: randomUUID() })).rejects.toThrow('程序')
    await vi.advanceTimersByTimeAsync(61000)
    expect(run).toHaveBeenCalledOnce()
  },
)

local('loads a preset model list without prompting and still prompts for a custom program', async () => {
  const { open, confirm, models } = fixture()
  const { send, ready } = open()
  expect((await ready()).projects).toEqual([])
  const { id: projectId } = (await send({ op: 'pick' })).projects[0]
  const command = { op: 'models', projectId, agentId } as const
  expect(models).toHaveBeenCalledOnce()
  const listed = await send(command)
  expect(listed.agents[0].models.map((item) => item.id)).toEqual(['default', 'first', 'second'])
  expect(confirm).not.toHaveBeenCalled()
  expect(models).toHaveBeenCalledTimes(2)
  await send(setPath)
  confirm.mockResolvedValueOnce(false)
  await send(command)
  expect(confirm).toHaveBeenCalledOnce()
  expect(models).toHaveBeenCalledTimes(2)
  await send(command)
  expect(models).toHaveBeenCalledTimes(3)
  await send({ op: 'revoke', projectId })
  await expect(send(command)).rejects.toThrow('授权')
  expect(models).toHaveBeenCalledTimes(3)
})

local('shares the account catalog across projects and restart without sharing file permissions', async () => {
  const { open, profile, choose, models, binary } = fixture()
  const one = open()
  const initial = (await one.ready()).agents[0].models
  expect(initial.map((item) => item.id)).toEqual(['default', 'first', 'second'])
  const a = (await one.send({ op: 'pick' })).projects[0].id
  const refresh = { op: 'models', agentId, projectId: a } as const
  const automatic = { ...refresh, automatic: true } as const
  await one.send(automatic)
  const other = join(profile, 'other')
  mkdirSync(other)
  choose.mockResolvedValueOnce(other)
  const picked = await one.send({ op: 'pick' })
  const b = picked.activeProjectId!
  expect(b).not.toBe(a)
  expect(picked.agents[0].models).toEqual(initial)
  const listed = await one.send({ ...automatic, projectId: b })
  expect(listed.agents[0].models).toEqual(initial)
  const selected = await one.send({ op: 'select', projectId: a })
  expect(selected.agents[0].models).toEqual(initial)
  await expect(one.send({ ...start, projectId: a, modelId: 'other', taskId: randomUUID() })).rejects.toThrow(
    '模型不可用',
  )
  await one.send(automatic)
  expect(models).toHaveBeenCalledOnce()
  await one.close()

  const two = open()
  const restored = await two.snapshot()
  expect(restored.agents[0].modelsLoaded).toBe(true)
  expect(restored.agents[0].models).toEqual(initial)
  await two.send(automatic)
  expect(models).toHaveBeenCalledOnce()
  models.mockResolvedValueOnce([{ id: 'new', name: 'New' }])
  const fresh = await two.send(refresh)
  expect(models).toHaveBeenCalledTimes(2)
  expect(fresh.agents[0].models.map((item) => item.id)).toEqual(['default', 'new'])
  const revoked = await two.send({ op: 'revoke', projectId: a })
  expect(revoked.agents[0].models).toEqual(fresh.agents[0].models)
  await expect(two.send(refresh)).rejects.toThrow('授权')
  await expect(two.send({ ...start, projectId: a, modelId: 'new', taskId: randomUUID() })).rejects.toThrow(
    '授权',
  )
  const switched = await two.send({ op: 'select', projectId: b })
  expect(switched.agents[0].models).toEqual(fresh.agents[0].models)
  expect(models).toHaveBeenCalledTimes(2)
  const replacement = Promise.withResolvers<Awaited<ReturnType<typeof models>>>()
  models.mockReturnValueOnce(replacement.promise)
  binary.version = '2'
  const changed = await two.send({ op: 'rescan' })
  expect(changed.agents[0].modelsLoaded).not.toBe(true)
  expect(changed.agents[0].models.map((item) => item.id)).toEqual(['default'])
  replacement.resolve([{ id: 'replacement', name: 'Replacement' }])
  const updated = await two.send({ ...automatic, projectId: b })
  expect(updated.agents[0].models.map((item) => item.id)).toEqual(['default', 'replacement'])
})

local(
  'keeps the cached list usable during a stale refresh and retries immediately on manual refresh',
  async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const { open, models, run } = fixture()
    const { send, snapshot, ready } = open()
    const projectId = (await send({ op: 'pick', agentId })).projects[0].id
    const initial = (await ready()).agents[0]
    expect(initial.models.map((row) => row.id)).toEqual(['default', 'first', 'second'])
    expect(models).toHaveBeenCalledOnce()
    const probe = Promise.withResolvers<Awaited<ReturnType<typeof models>>>()
    models.mockReturnValueOnce(probe.promise)
    await vi.advanceTimersByTimeAsync(initial.modelRefreshAfter! - Date.now() + 1)
    await vi.waitFor(() => expect(models).toHaveBeenCalledTimes(2))
    expect((await snapshot()).agents[0].models).toEqual(initial.models)
    await send({ ...start, projectId, modelId: 'first', taskId: randomUUID() })
    probe.reject(new Error('offline'))
    expect((await snapshot()).agents[0].models).toEqual(initial.models)
    expect(run).toHaveBeenCalledOnce()
    await send({ op: 'models', projectId, agentId, automatic: true })
    expect(models).toHaveBeenCalledTimes(2)
    models.mockResolvedValueOnce([{ id: 'updated', name: 'Updated' }])
    const refreshed = await send({ op: 'models', projectId, agentId })
    expect(refreshed.agents[0].models.map((row) => row.id)).toEqual(['default', 'updated'])
    expect(models).toHaveBeenCalledTimes(3)
  },
)

local('joins concurrent automatic reads with the in-flight app startup request', async () => {
  const { open, models, choose, profile } = fixture()
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof models>>>()
  models.mockReturnValueOnce(pending.promise)
  const { send } = open()
  await vi.waitFor(() => expect(models).toHaveBeenCalledOnce())
  const projectId = (await send({ op: 'pick' })).projects[0].id
  const other = join(profile, 'other')
  mkdirSync(other)
  choose.mockResolvedValueOnce(other)
  const otherId = (await send({ op: 'pick' })).activeProjectId!
  const command = { op: 'models', agentId, projectId, automatic: true } as const
  await send({ op: 'rescan' })
  const reads = Promise.all([send(command), send({ ...command, projectId: otherId })])
  pending.resolve([{ id: 'shared', name: 'Shared' }])
  const [first, second] = await reads
  expect(models).toHaveBeenCalledOnce()
  expect(first.agents[0].models.map((item) => item.id)).toEqual(['default', 'shared'])
  expect(second.agents[0].models).toEqual(first.agents[0].models)
})

local('preloads enabled presets without a project, with at most two readers and no agent turn', async () => {
  const { open, models, extra, run, confirm, choose } = fixture()
  const held = Promise.withResolvers<Awaited<ReturnType<typeof models>>>()
  const calls: string[] = []
  models.mockReturnValueOnce(held.promise)
  for (const id of ['kimi', 'claude', 'gemini', 'qwen', 'dsh', 'acp'] as const) {
    extra.push({
      info: {
        id,
        name: id,
        available: id !== 'gemini',
        resume: true,
        autoListModels: true,
        customPath: id === 'qwen',
        models: [{ id: 'default', name: 'Default' }],
      },
      requireModelConfirmation: id === 'dsh',
      executable: '/system/' + id,
      fingerprint: '1',
      run,
      models: () => {
        calls.push(id)
        return held.promise
      },
    })
  }
  const one = open()
  const initial = await one.snapshot()
  expect(initial.projects).toEqual([])
  await vi.waitFor(() => expect(calls.length + models.mock.calls.length).toBe(2))
  await settled()
  expect(calls.length + models.mock.calls.length).toBe(2)
  held.resolve([{ id: 'loaded', name: 'Loaded' }])
  await vi.waitFor(async () => {
    const ready = await one.snapshot()
    expect(
      ready.agents
        .filter((item) => item.modelsLoaded)
        .map((item) => item.id)
        .sort(),
    ).toEqual(['claude', 'codex', 'kimi'])
  })
  expect(models).toHaveBeenCalledOnce()
  expect(calls.sort()).toEqual(['claude', 'kimi'])
  expect(choose).not.toHaveBeenCalled()
  expect(confirm).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
  await one.send({ op: 'agentEnabled', agentId: 'kimi', enabled: false })
  await one.close()
  calls.length = 0
  const restored = await open().snapshot()
  expect(restored.agents.find((item) => item.id === 'kimi')?.enabled).toBe(false)
  expect(
    restored.agents
      .filter((item) => item.modelsLoaded)
      .map((item) => item.id)
      .sort(),
  ).toEqual(['claude', 'codex'])
  expect(calls).toEqual([])
  expect(models).toHaveBeenCalledOnce()
})

local('keeps a failed first read retryable by hand and isolates accounts without any project', async () => {
  const { open, models } = fixture()
  models.mockRejectedValueOnce(new Error('offline'))
  const one = open()
  await vi.waitFor(() => expect(models).toHaveBeenCalledOnce())
  expect((await one.snapshot()).agents[0].modelsLoaded).not.toBe(true)
  const projectId = (await one.send({ op: 'pick' })).projects[0].id
  const command = { op: 'models', agentId, projectId } as const
  await one.send({ ...command, automatic: true })
  expect(models).toHaveBeenCalledOnce()
  models.mockResolvedValueOnce([{ id: 'private', name: 'Private' }])
  const retried = await one.send(command)
  expect(retried.agents[0].models.map((item) => item.id)).toEqual(['default', 'private'])
  expect(models).toHaveBeenCalledTimes(2)
  await one.close()

  const other = await open(2).ready()
  expect(other.projects).toEqual([])
  expect(other.agents[0].models.map((item) => item.id)).toEqual(['default', 'first', 'second'])
  expect(models).toHaveBeenCalledTimes(3)
})

local('does not report a running Kimi model as removed while rechecking the catalog', async () => {
  const { open, inputs, addPreset, run } = fixture()
  const kimi = addPreset('kimi')
  const model = { id: 'kimi-k3.2-flash', name: 'K3.2 Flash' }
  kimi.mockResolvedValue([model])
  const task = Promise.withResolvers<void>()
  const refresh = Promise.withResolvers<typeof model[]>()
  run.mockImplementation(async turn => {
    turn.bind('kimi-handle')
    await task.promise
  })
  const one = open()
  await one.ready()
  const projectId = (await one.send({ op: 'pick' })).projects[0].id
  const command = { ...start, agentId: 'kimi', modelId: model.id, projectId, taskId: randomUUID() } as const
  const { activeConversationId: conversationId } = await one.send(command)
  const selection = { projectId, conversationId }
  try {
    const initial = await one.snapshot()
    const before = resolveSelection(initial, selection)
    expect(before.running?.modelId).toBe(model.id)
    expect(before.model?.name).toBe(model.name)
    kimi.mockReturnValueOnce(refresh.promise)
    inputs.kimi = 'f'.repeat(64)
    one.manager.checkModelInputs()
    const pending = await one.snapshot()
    const labels = refreshingLabels(initial, pending)
    const checking = resolveSelection(pending, selection, labels)
    expect(checking.running?.modelId).toBe(model.id)
    expect(checking.agent?.modelsRefreshing).toBe(true)
    expect(checking.models.map(item => item.id)).toEqual(['default'])
    expect(checking.model).toBeUndefined()
    expect(checking.displayName).toBe(model.name)
    expect(checking.unavailable).toBeUndefined()
    await expect(one.send({ ...command, taskId: randomUUID(), conversationId, queue: true }))
      .rejects.toThrow('模型不可用')
    refresh.resolve([model])
    const updated = await one.snapshot()
    expect(refreshingLabels(pending, updated, labels)).toBeUndefined()
    const restored = resolveSelection(updated, selection)
    expect(restored.agent?.modelsRefreshing).toBeUndefined()
    expect(restored.model?.name).toBe(model.name)
    expect(restored.unavailable).toBeUndefined()
    expect(run).toHaveBeenCalledOnce()
  } finally {
    refresh.resolve([model])
    task.resolve()
  }
})

local('rechecks a changed Kimi catalog even when the change was noticed by an effort probe', async () => {
  modelClock()
  const { open, inputs, addPreset } = fixture()
  const kimi = addPreset('kimi')
  const one = open()
  const before = await one.snapshot()
  expect(before.agents[2].modelsLoaded).toBe(true)
  inputs.kimi = 'e'.repeat(64)
  kimi.mockResolvedValueOnce([{ id: 'different', name: 'Other' }])
  await expect(one.send({ op: 'models', agentId: 'kimi', forModel: 'kimi-model', automatic: true }))
    .rejects.toThrow('模型目录已变化')
  await vi.advanceTimersByTimeAsync(1)
  const current = (await one.snapshot()).agents[2]
  expect(kimi).toHaveBeenCalledTimes(2)
  expect(current.modelsRefreshing).toBeUndefined()
  expect(current.models.map(model => model.id)).toEqual(['default', 'different'])
})

local('ends Kimi verification on a failed reload and reports removal only after a valid listing', async () => {
  const { open, inputs, addPreset } = fixture()
  const kimi = addPreset('kimi')
  const one = open()
  await one.ready()
  const projectId = (await one.send({ op: 'pick' })).projects[0].id
  const { activeConversationId: conversationId } = await one.send({
    ...start, agentId: 'kimi', modelId: 'kimi-model', projectId, taskId: randomUUID(),
  })
  const selection = { projectId, conversationId }
  const refresh = Promise.withResolvers<Awaited<ReturnType<typeof kimi>>>()
  kimi.mockReturnValueOnce(refresh.promise)
  inputs.kimi = 'e'.repeat(64)
  one.manager.checkModelInputs()
  const checking = await one.snapshot()
  expect(resolveSelection(checking, selection).unavailable).toBeUndefined()
  refresh.reject(new Error('offline'))
  const failed = await one.snapshot()
  expect(failed.revision).toBeGreaterThan(checking.revision)
  expect(resolveSelection(failed, selection)).toMatchObject({
    model: undefined, unavailable: '暂时无法核验模型，请刷新模型列表。',
  })
  kimi.mockResolvedValueOnce([{ id: 'different', name: 'Other' }])
  const verified = await one.send({ op: 'models', agentId: 'kimi' })
  expect(resolveSelection(verified, selection)).toMatchObject({
    model: undefined, unavailable: '原模型不可用，请选择其他可用模型。',
  })
})

local('invalidates only changed inputs and rejects late listings and mismatched disk records', async () => {
  modelClock()
  const { open, inputs, models, addPreset } = fixture()
  const kimi = addPreset('kimi')
  const one = open()
  const initial = await one.snapshot()
  expect(initial.agents[0].modelsLoaded).toBe(true)
  await one.send({ op: 'defaultModel', agentId, modelId: 'second' })
  const stale = Promise.withResolvers<Awaited<ReturnType<typeof models>>>()
  models.mockReturnValueOnce(stale.promise)
  try {
    inputs.codex = 'd'.repeat(64)
    one.manager.checkModelInputs()
    const hidden = await one.snapshot()
    expect(hidden.agents[0].models.map((m) => m.id)).toEqual(['default'])
    expect(hidden.agents[0]).toMatchObject({ modelsLoaded: false, defaultModelId: 'default' })
    expect(models).toHaveBeenCalledTimes(2)
    expect(hidden.agents.find((a) => a.id === 'kimi')?.models).toEqual(
      initial.agents.find((a) => a.id === 'kimi')?.models,
    )

    // Another login lands without a focus change while the first probe is still pending.
    inputs.codex = 'e'.repeat(64)
    models.mockResolvedValueOnce([{ id: 'current', name: 'Current' }])
    await vi.advanceTimersByTimeAsync(5000)
    expect(models).toHaveBeenCalledTimes(3)
  } finally {
    stale.resolve([{ id: 'stale', name: 'Stale' }])
  }
  expect((await one.snapshot()).agents[0].models.map((m) => m.id)).toEqual(['default', 'current'])
  expect(kimi).toHaveBeenCalledOnce()
  await one.close()

  inputs.codex = 'f'.repeat(64)
  const replacement = Promise.withResolvers<Awaited<ReturnType<typeof models>>>()
  models.mockReturnValueOnce(replacement.promise)
  const two = open()
  try {
    const restored = await two.snapshot()
    expect(restored.agents[0].models.map((m) => m.id)).toEqual(['default'])
    expect(models).toHaveBeenCalledTimes(4)
    expect(kimi).toHaveBeenCalledOnce()
  } finally {
    replacement.resolve([{ id: 'replacement', name: 'Replacement' }])
  }
  expect((await two.snapshot()).agents[0].models.map((m) => m.id)).toEqual(['default', 'replacement'])
})

local('does not loop when a CLI changes its own credentials while listing models', async () => {
  modelClock()
  const { open, models, inputs } = fixture()
  const change = async () => {
    inputs.codex = (inputs.codex.startsWith('a') ? 'b' : 'c').repeat(64)
    return [{ id: 'superseded', name: 'Superseded' }]
  }
  models.mockImplementationOnce(change).mockImplementationOnce(change)
  const one = open()
  await one.snapshot()
  await vi.advanceTimersByTimeAsync(29_999)
  expect(models).toHaveBeenCalledTimes(2)
  expect((await one.snapshot()).agents[0].models.map((item) => item.id)).toEqual(['default'])
  await vi.advanceTimersByTimeAsync(1)
  expect(models).toHaveBeenCalledTimes(3)
  expect((await one.snapshot()).agents[0].modelsLoaded).toBe(true)
})

local('retains known choices on an incomplete result, but retires them on a confirmed sign-out', async () => {
  const { open, models } = fixture()
  const one = open()
  const initial = (await one.ready()).agents[0]
  const manual = { op: 'models', agentId } as const
  models.mockResolvedValueOnce([])
  await expect(one.send(manual)).rejects.toThrow('不完整')
  expect((await one.snapshot()).agents[0].models).toEqual(initial.models)
  models.mockRejectedValueOnce(new AgentSignInRequired('需要登录'))
  await expect(one.send(manual)).rejects.toThrow('需要登录')
  expect((await one.snapshot()).agents[0].models.map((m) => m.id)).toEqual(['default'])
  expect((await one.send(manual)).agents[0].models).toEqual(initial.models)
})

local('backs off failed listings up to 15 minutes and resets after a manual retry succeeds', async () => {
  modelClock()
  const { open, models } = fixture()
  models.mockRejectedValue(new Error('offline'))
  const one = open()
  await one.snapshot()
  expect(models).toHaveBeenCalledOnce()
  let calls = 1
  async function nextRead(seconds: number) {
    await vi.advanceTimersByTimeAsync(seconds * 1000 - 1)
    expect(models).toHaveBeenCalledTimes(calls)
    await vi.advanceTimersByTimeAsync(1)
    expect(models).toHaveBeenCalledTimes(++calls)
  }
  for (const delay of [30, 60, 120, 240, 480, 900, 900]) await nextRead(delay)
  await vi.advanceTimersByTimeAsync(1000)
  models.mockResolvedValueOnce([{ id: 'recovered', name: 'Recovered' }])
  const manual = await one.send({ op: 'models', agentId })
  expect(models).toHaveBeenCalledTimes(++calls)
  expect(manual.agents[0].models.map((m) => m.id)).toEqual(['default', 'recovered'])
  await nextRead(quarterHour / 1000)
  await nextRead(30)
  expect((await one.snapshot()).agents[0].models).toEqual(manual.agents[0].models)
})

local(
  'refreshes live Codex and Claude every 15 minutes and rechecks a six-hour Kimi cache on restart',
  async () => {
    modelClock()
    const { open, models, addPreset } = fixture()
    const claude = addPreset('claude')
    const kimi = addPreset('kimi')
    const started = Date.now()
    const one = open()
    await one.snapshot()
    for (const count of [1, 2]) {
      await vi.advanceTimersByTimeAsync(quarterHour - 1)
      for (const list of [models, claude]) expect(list).toHaveBeenCalledTimes(count)
      await vi.advanceTimersByTimeAsync(1)
      for (const list of [models, claude]) expect(list).toHaveBeenCalledTimes(count + 1)
      expect(kimi).toHaveBeenCalledOnce()
    }
    await one.close()
    vi.setSystemTime(started + 6 * 60 * 60_000 - 1)
    const two = open()
    expect((await two.snapshot()).agents.find((a) => a.id === 'kimi')?.modelsLoaded).toBe(true)
    expect(kimi).toHaveBeenCalledOnce()
    await two.close()
    vi.setSystemTime(Date.now() + 1)
    await open().snapshot()
    expect(kimi).toHaveBeenCalledTimes(2)
  },
)

local(
  'shares one on-demand Kimi effort probe per model without replacing the default or another choice',
  async () => {
    const f = fixture()
    f.addPreset('kimi')
    const kimi = f.extra.find((e) => e.info.id === 'kimi')!
    const hold = Promise.withResolvers<void>()
    const listing = vi.fn<NonNullable<HostAdapter['models']>>(async (_root, _signal, model) => {
      if (model === 'small') await hold.promise
      return [
        {
          id: 'first',
          name: 'First',
          isDefault: true,
          efforts: ['low', 'high', 'max'],
          defaultEffort: 'high',
        },
        { id: 'small', name: 'Small', ...(model === 'small' && { efforts: ['on', 'high'] }) },
        { id: 'large', name: 'Large', ...(model === 'large' && { efforts: ['low', 'high', 'max'] }) },
      ]
    })
    kimi.models = listing
    const host = f.open()
    const rows = async () => (await host.snapshot()).agents.find((e) => e.id === 'kimi')!.models
    await vi.waitFor(async () => expect((await rows()).length).toBe(4))
    expect((await rows())[0]).toMatchObject({ id: 'default', name: '默认', efforts: ['low', 'high', 'max'] })
    const probe = (forModel: string) =>
      host.send({ op: 'models', agentId: 'kimi', automatic: true, forModel })
    const pending = [probe('small'), probe('small')]
    await probe('large')
    expect((await rows())[3].efforts).toEqual(['low', 'high', 'max'])
    hold.resolve()
    await Promise.all(pending)
    await probe('small')
    expect(listing.mock.calls.map((c) => c[2])).toEqual([undefined, 'small', 'large'])
    expect((await rows()).map((row) => row.efforts)).toEqual([
      ['low', 'high', 'max'],
      ['low', 'high', 'max'],
      ['on', 'high'],
      ['low', 'high', 'max'],
    ])
    await expect(probe('not-listed')).rejects.toThrow()
    expect(f.confirm).not.toHaveBeenCalled()
    await host.close()
    const reopened = f.open()
    expect((await reopened.snapshot()).agents.find((e) => e.id === 'kimi')!.models[2].efforts).toEqual([
      'on',
      'high',
    ])
    expect(listing).toHaveBeenCalledTimes(3)
  },
)

local('discards an old effort probe if the catalog has been manually refreshed', async () => {
  const f = fixture()
  f.addPreset('kimi')
  const old = Promise.withResolvers<void>()
  f.extra[0].models = async (_root, _signal, forModel) => {
    if (forModel) await old.promise
    return [{ id: 'k', name: 'K', ...(forModel && { efforts: ['high'] }) }]
  }
  const { send, snapshot } = f.open()
  const row = async () => (await snapshot()).agents.find((e) => e.id === 'kimi')!.models[1]
  await vi.waitFor(async () => expect((await row())?.id).toBe('k'))
  const result = send({ op: 'models', agentId: 'kimi', automatic: true, forModel: 'k' })
  await settled()
  await send({ op: 'models', agentId: 'kimi' })
  old.resolve()
  await result
  expect((await row()).efforts).toBeUndefined()
})

local('default agent skips unavailable and disabled entries and persists explicit choice', async () => {
  const app = fixture()
  app.addPreset('kimi')
  app.addPreset('claude')
  const store = openPersistence(app.profile, 'https://api.example.test', 1)
  store.save({
    ...store.load(),
    agentPreferences: {
      defaultAgentId: 'best-local',
      paths: { codex: '/missing' },
      models: {},
      disabled: ['acp'],
    },
  })
  store.close()

  const one = app.open()
  const first = await one.snapshot()
  expect(first.defaultAgentId).toBe('kimi')

  await one.send({ op: 'defaultAgent', agentId: 'claude' })
  await one.close()

  const two = app.open()
  const second = await two.snapshot()
  expect(second.defaultAgentId).toBe('claude')

  expect(app.run).not.toHaveBeenCalled()
})
