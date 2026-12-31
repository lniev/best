import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as settle } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import type { HostTurn } from '../../../../src/main/agent/registry'
import type { StoredState } from '../../../../src/main/storage/persistence'
import { TemporaryHistory } from '../../../../src/main/storage/temporary-history'
import { AgentManager } from '../../../../src/main/tasks/manager'
import { LOCAL_PROFILE_ID } from '../../../../src/shared/local-profile'

it('keeps native threads in one host without retaining directory access even for the same account', async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-temp-history-'))
  const temporaryHistory = new TemporaryHistory()
  const nativeId = randomUUID()
  const run = vi.fn(async (turn: HostTurn) => {
    turn.bind(nativeId)
    turn.emit('answer', '答复')
  })
  const open = (userId: number) => new AgentManager({
    userId, temporaryHistory, valid: () => true, notify: () => {},
    choose: async () => root, confirm: async () => true,
    engines: [{
      info: { id: 'codex', name: 'Codex', available: true, resume: true, models: [{ id: 'default', name: 'test' }] },
      executable: '/fixture/codex', run,
    }],
  })
  let manager = open(7)
  try {
    const projectId = (await manager.request({ op: 'pick' })).projects[0].id
    const start = { op: 'start', projectId, agentId: 'codex', modelId: 'default', permission: 'read-only' } as const
    const first = { ...start, taskId: randomUUID(), prompt: '开始' }
    const conversationId = (await manager.request(first)).activeConversationId!
    await settle()
    await manager.stop()
    manager = open(7)
    expect(await manager.request({ op: 'snapshot' })).toMatchObject({
      activeProjectId: projectId, activeConversationId: conversationId,
      projects: [{ id: projectId, authorized: false }],
      tasks: [{ id: first.taskId, status: 'completed' }],
    })
    const next = { ...start, conversationId, taskId: randomUUID(), prompt: '继续' }
    await expect(manager.request(next)).rejects.toThrow('重新授权')
    await manager.request({ op: 'grant', projectId })
    await manager.request(next)
    await settle()
    await manager.stop()
    manager = open(LOCAL_PROFILE_ID)
    expect(await manager.request({ op: 'snapshot' })).toMatchObject({
      projects: [{ id: projectId, authorized: false }],
      tasks: [{ id: first.taskId }, { id: next.taskId, status: 'completed' }],
    })
    expect(run.mock.calls.map(([turn]) => turn.nativeId)).toEqual([undefined, nativeId])
    expect(new TemporaryHistory().load()).toBeUndefined()
  } finally {
    await manager.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

it('omits credentials, capabilities, cloud layout and retired platform threads', () => {
  const history = new TemporaryHistory()
  const projectId = randomUUID()
  const conversationId = randomUUID()
  const hash = 'a'.repeat(64)
  const state: StoredState = {
    device: { deviceId: randomUUID(), deviceSecret: hash },
    projects: [{
      id: projectId, name: 'example', root: '/example', identity: '1:2:3', kind: 'folder', favorite: false,
      lastOpenedAt: 1, rememberAccess: true, automationGrants: [{ subscriptionId: randomUUID(), digest: hash }],
    }],
    fullAccessPermissions: [{ projectId, agentId: 'codex', program: hash, directory: hash }],
    computerUseEnabled: true,
    layout: { tabs: [{ kind: 'cloud', conversationId }], side: 'info', width: 360, height: 240 },
    tasks: [{
      projectId, conversationId, id: randomUUID(), agentId: 'best-local', modelId: randomUUID(),
      prompt: '私有会话', createdAt: 1, status: 'completed', changes: [], events: [],
    }],
    handles: [{ conversationId, agentId: 'best-local', nativeId: randomUUID(), program: hash }],
    activeConversationId: conversationId,
  }
  history.save(state)
  const shared = history.load()!
  expect(shared).toMatchObject({ projects: [{ id: projectId, rememberAccess: false }], tasks: [], handles: [] })
  expect(shared.device.deviceId).not.toBe(state.device.deviceId)
  expect(shared.device.deviceSecret).not.toBe(state.device.deviceSecret)
  expect(shared.projects[0].automationGrants).toBeUndefined()
  expect(shared.fullAccessPermissions).toBeUndefined()
  expect(shared.computerUseEnabled).toBeUndefined()
  expect(shared.layout).toBeUndefined()
  expect(shared.activeConversationId).toBeUndefined()
  shared.projects[0].rememberAccess = true
  expect(history.load()!.projects[0].rememberAccess).toBe(false)
})
