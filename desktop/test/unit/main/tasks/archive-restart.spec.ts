import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as settled } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { localSnapshotSchema } from '@best/contracts'
import type { HostTurn } from '../../../../src/main/agent/registry'
import { openPersistence } from '../../../../src/main/storage/persistence'
import { AgentManager } from '../../../../src/main/tasks/manager'

const local = it.runIf(typeof process.getuid === 'function')
const temporary: string[] = []
const managers: AgentManager[] = []
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.stop()
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const profile = mkdtempSync(join(realpathSync(tmpdir()), 'best-archive-'))
  temporary.push(profile)
  const root = join(profile, 'work')
  mkdirSync(root)
  mkdirSync(join(root, '.git'))
  const run = vi.fn(async (turn: HostTurn) => {
    turn.bind('saved-thread')
    turn.emit('answer', 'verified')
  })
  const confirm = vi.fn(async () => true)
  const otherRoot = join(profile, 'other')
  mkdirSync(otherRoot)
  mkdirSync(join(otherRoot, '.git'))
  let picks = 0
  const choose = vi.fn(async () => (picks++ === 0 ? root : otherRoot) as string | undefined)
  function open() {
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
            models: [{ id: 'default', name: 'Default' }],
          },
          executable: '/fixture/codex',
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
    return { send, snapshot, close: () => manager.stop() }
  }
  return { open, root, otherRoot, profile, run, choose, confirm }
}

async function waitCompleted(
  api: { snapshot: () => Promise<ReturnType<typeof localSnapshotSchema.parse>> },
  taskId: string,
) {
  for (let i = 0; i < 30; i += 1) {
    const snapshot = await api.snapshot()
    if (snapshot.tasks.find((t) => t.id === taskId)?.status === 'completed') return snapshot
    await settled()
  }
  return api.snapshot()
}

async function withRootAndBranch() {
  const f = fixture()
  const one = f.open()
  const projectId = (await one.send({ op: 'pick' })).projects[0].id
  const rootTaskId = randomUUID()
  await one.send({
    op: 'start',
    projectId,
    agentId: 'codex',
    modelId: 'default',
    taskId: rootTaskId,
    prompt: '父目标',
  })
  await waitCompleted(one, rootTaskId)
  const root = (await one.snapshot()).tasks[0]
  const branchId = randomUUID()
  await one.send({
    op: 'forkConversation',
    id: branchId,
    projectId,
    kind: 'branch',
    throughTaskId: root.id,
    parentConversationId: root.conversationId,
    agentId: 'codex',
  })
  return { ...f, one, projectId, rootTaskId, rootConversationId: root.conversationId, branchId }
}

local('归档父会话后重启仅返回归档元数据，恢复后父分支均可继续', async () => {
  const { one, open, projectId, rootConversationId, rootTaskId, branchId, run } = await withRootAndBranch()
  await one.send({ op: 'archiveConversation', conversationId: rootConversationId })
  await one.close()

  const two = open()
  const archived = await two.snapshot()
  expect(archived.archivedConversations).toHaveLength(1)
  expect(archived.archivedConversations?.[0]).toMatchObject({
    conversationId: rootConversationId,
    projectId,
    count: 2,
  })
  expect(archived.tasks).toEqual([])
  expect(archived.branches ?? []).toEqual([])
  expect(archived.activeConversationId).toBeUndefined()
  await expect(two.send({ op: 'select', projectId, conversationId: rootConversationId })).rejects.toThrow()
  await expect(two.send({ op: 'select', projectId, conversationId: branchId })).rejects.toThrow()
  await expect(
    two.send({
      op: 'start',
      projectId,
      agentId: 'codex',
      modelId: 'default',
      taskId: randomUUID(),
      prompt: '继续父会话',
      conversationId: rootConversationId,
    }),
  ).rejects.toThrow()
  await expect(
    two.send({
      op: 'start',
      projectId,
      agentId: 'codex',
      modelId: 'default',
      taskId: randomUUID(),
      prompt: '继续分支',
      conversationId: branchId,
    }),
  ).rejects.toThrow()
  expect(run).toHaveBeenCalledTimes(1)

  await two.send({ op: 'restoreConversation', conversationId: rootConversationId })
  const restored = await two.snapshot()
  expect(restored.archivedConversations ?? []).toEqual([])
  expect(restored.tasks.map((t) => t.id)).toEqual([rootTaskId])
  expect(restored.branches?.map((b) => b.id)).toEqual([branchId])
  await two.send({ op: 'select', projectId, conversationId: rootConversationId })
  await two.send({ op: 'select', projectId, conversationId: branchId })
  const followRoot = randomUUID()
  await two.send({
    op: 'start',
    projectId,
    agentId: 'codex',
    modelId: 'default',
    taskId: followRoot,
    prompt: '继续父会话',
    conversationId: rootConversationId,
  })
  expect((await waitCompleted(two, followRoot)).tasks.find((t) => t.id === followRoot)?.status).toBe(
    'completed',
  )
  const followBranch = randomUUID()
  await two.send({
    op: 'start',
    projectId,
    agentId: 'codex',
    modelId: 'default',
    taskId: followBranch,
    prompt: '继续分支',
    conversationId: branchId,
  })
  expect((await waitCompleted(two, followBranch)).tasks.find((t) => t.id === followBranch)?.status).toBe(
    'completed',
  )

  await two.send({ op: 'archiveConversation', conversationId: branchId })
  const branchArchived = await two.snapshot()
  expect(branchArchived.archivedConversations).toHaveLength(1)
  expect(branchArchived.archivedConversations?.[0]).toMatchObject({ conversationId: branchId, count: 1 })
  expect(branchArchived.branches?.map((b) => b.id) ?? []).not.toContain(branchId)
  expect(branchArchived.tasks.some((t) => t.conversationId === branchId)).toBe(false)
  await two.send({ op: 'restoreConversation', conversationId: branchId })
  const branchRestored = await two.snapshot()
  expect(branchRestored.archivedConversations ?? []).toEqual([])
  expect(branchRestored.branches?.map((b) => b.id) ?? []).toContain(branchId)
  expect(branchRestored.tasks.filter((t) => t.conversationId === branchId).map((t) => t.id)).toEqual([
    followBranch,
  ])
})

local('父会话删除受子分支限制，显式级联需二次确认且仅删除该子树', async () => {
  const { one, open, projectId, rootConversationId, branchId, confirm, run } = await withRootAndBranch()
  await one.send({ op: 'archiveConversation', conversationId: rootConversationId })
  // 另一个会话/目录作为对照
  const picked = await one.send({ op: 'pick' })
  const otherProjectId = (picked.projects.find((p) => p.id !== projectId) ?? picked.projects[1]).id
  const otherTaskId = randomUUID()
  await one.send({
    op: 'start',
    projectId: otherProjectId,
    agentId: 'codex',
    modelId: 'default',
    taskId: otherTaskId,
    prompt: '其他会话',
  })
  const otherConversationId = (await waitCompleted(one, otherTaskId)).tasks.find(
    (t) => t.id === otherTaskId,
  )!.conversationId
  const archived = await one.snapshot()
  expect(archived.archivedConversations?.[0]).toMatchObject({
    conversationId: rootConversationId,
    count: 2,
  })
  await one.close()

  const two = open()
  await expect(two.send({ op: 'removeConversation', conversationId: rootConversationId })).rejects.toThrow()
  expect(confirm).not.toHaveBeenCalled()

  confirm.mockResolvedValueOnce(false)
  await two.send({ op: 'removeConversation', conversationId: rootConversationId, includeDescendants: true })
  expect(confirm).toHaveBeenCalledTimes(1)
  // 确认回调第二次询问是否继续
  confirm.mockResolvedValueOnce(false)
  await two.send({ op: 'removeConversation', conversationId: rootConversationId, includeDescendants: true })
  expect(confirm).toHaveBeenCalledTimes(2)
  const cancelled = await two.snapshot()
  expect(cancelled.archivedConversations?.[0]).toMatchObject({ conversationId: rootConversationId, count: 2 })
  await two.close()

  const three = open()
  expect((await three.snapshot()).archivedConversations?.[0]).toMatchObject({
    conversationId: rootConversationId,
    count: 2,
  })
  confirm.mockClear()
  confirm.mockResolvedValue(true)
  await three.send({ op: 'removeConversation', conversationId: rootConversationId, includeDescendants: true })
  expect(confirm).toHaveBeenCalledTimes(1)
  const removed = await three.snapshot()
  expect(removed.archivedConversations ?? []).toEqual([])
  expect(removed.tasks.some((t) => t.conversationId === rootConversationId)).toBe(false)
  expect(removed.branches?.some((b) => b.id === branchId) ?? false).toBe(false)
  expect(removed.projects.map((p) => p.id)).toContain(otherProjectId)
  expect(removed.tasks.some((t) => t.conversationId === otherConversationId)).toBe(true)
  await three.send({ op: 'select', projectId: otherProjectId, conversationId: otherConversationId })
  expect((await three.snapshot()).activeConversationId).toBe(otherConversationId)
  await three.close()

  const four = open()
  const afterRestart = await four.snapshot()
  expect(afterRestart.archivedConversations ?? []).toEqual([])
  expect(
    afterRestart.tasks.some((t) => t.conversationId === rootConversationId || t.conversationId === branchId),
  ).toBe(false)
  expect(afterRestart.tasks.map((t) => t.conversationId)).toContain(otherConversationId)
  expect(afterRestart.projects.map((p) => p.id)).toContain(otherProjectId)
  expect(run).toHaveBeenCalledTimes(2)
})

local('先归档独立子会话再归档父会话，父会话恢复后子会话仍保持归档并可单独恢复', async () => {
  const { one, projectId, rootConversationId, rootTaskId, branchId } = await withRootAndBranch()
  await one.send({ op: 'archiveConversation', conversationId: branchId })
  await one.send({ op: 'archiveConversation', conversationId: rootConversationId })
  expect((await one.snapshot()).tasks).toEqual([])

  await one.send({ op: 'restoreConversation', conversationId: rootConversationId })
  const restored = await one.snapshot()
  expect(restored.archivedConversations?.map((e) => e.conversationId)).toEqual([branchId])
  expect(restored.tasks.map((t) => t.id)).toEqual([rootTaskId])
  expect(restored.branches?.map((b) => b.id) ?? []).not.toContain(branchId)
  await expect(one.send({ op: 'select', projectId, conversationId: branchId })).rejects.toThrow()

  await one.send({ op: 'restoreConversation', conversationId: branchId })
  const branchRestored = await one.snapshot()
  expect(branchRestored.archivedConversations ?? []).toEqual([])
  expect(branchRestored.branches?.map((b) => b.id) ?? []).toContain(branchId)
  await one.send({ op: 'select', projectId, conversationId: branchId })
})
