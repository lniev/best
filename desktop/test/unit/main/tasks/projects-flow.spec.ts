import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { localCommandSchema, localSnapshotSchema, type LocalCommand } from '@best/contracts'
import { afterEach, expect, it, vi } from 'vitest'
import type { HostTurn } from '../../../../src/main/agent/registry'
import { localToolsAvailable } from '../../../../src/main/projects/access'
import { openWorkspaceHistory } from '../../../../src/main/storage/device-projects'
import { AgentManager } from '../../../../src/main/tasks/manager'

// Exercise the real manager and encrypted stores without opening an MCP port.
vi.mock('../../../../src/main/plugins/agent-tools', () => ({
  startPluginToolsMcp: async () => ({ mcp: { name: 'test', parentContext: true }, dispose() {} }),
}))
vi.mock('electron', () => ({
  nativeImage: {
    createFromBuffer: (bytes: Buffer) => ({
      isEmpty: () => false,
      getSize: () => ({ width: 1, height: 1 }),
      resize: () => ({ toPNG: () => bytes, toDataURL: () => 'data:image/png;base64,' + bytes.toString('base64') }),
    }),
  },
}))

const local = it.runIf(typeof process.getuid === 'function')
const temporary: string[] = []
const managers: AgentManager[] = []
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.stop()
  vi.unstubAllEnvs()
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'everon-projects-flow-'))
  temporary.push(root)
  for (const name of ['TMPDIR', 'TMP', 'TEMP', 'HOME', 'USERPROFILE']) vi.stubEnv(name, root)
  const profile = join(root, 'profile')
  const origin = join(root, 'origin')
  const destination = join(root, 'destination')
  for (const dir of [profile, origin, destination]) mkdirSync(dir, { mode: 0o700 })
  const run = vi.fn(async (turn: HostTurn) => {
    turn.bind(turn.nativeId ?? 'thread-' + turn.task.id)
    turn.emit('answer', '答复-' + turn.task.prompt)
  })
  function open(userId = 1) {
    const store = openWorkspaceHistory(profile, 'https://api.example.test', userId, join(root, '.everon'))
    const choose = vi.fn(async (previous?: string) => previous)
    const manager = new AgentManager({
      userId, valid: () => true, notify() {}, choose, confirm: async () => true,
      persistence: { store, state: store.load() },
      engines: [{
        info: {
          id: 'codex', name: 'Codex', available: true, resume: true,
          models: [{ id: 'default', name: 'Default' }],
        },
        executable: '/fixture/codex', run,
      }],
    })
    managers.push(manager)
    const send = async (command: LocalCommand) =>
      localSnapshotSchema.parse(await manager.request(localCommandSchema.parse(command)))
    const snapshot = () => send({ op: 'snapshot' })
    const pick = async (path: string) => {
      choose.mockResolvedValueOnce(path)
      return (await send({ op: 'pick' })).activeProjectId!
    }
    const ask = async (projectId: string, prompt: string, conversationId?: string, fullAccess = false) => {
      const taskId = randomUUID()
      await send({
        op: 'start', agentId: 'codex', taskId, projectId, conversationId, modelId: 'default', prompt,
        skipAutoSkills: true, ...(fullAccess && { permission: 'full-access' as const }),
      })
      return vi.waitFor(async () => {
        const task = (await snapshot()).tasks.find(item => item.id === taskId)
        expect(task?.status).toBe('completed')
        return task!
      }, { interval: 10, timeout: 2000 })
    }
    const move = (conversationId: string, projectId: string | null) =>
      send({ op: 'moveConversation', conversationId, projectId })
    return { manager, send, snapshot, pick, ask, move, close: () => manager.stop() }
  }
  return { root, origin, destination, open, run }
}

local('moves an archived subtree with its root, starts fresh on explicit send and resumes only the new native thread', async () => {
  const { open, origin, destination, run } = fixture()
  const first = open()
  const source = await first.pick(origin)
  const target = await first.pick(destination)
  const parent = await first.ask(source, '原始问题')
  const conversationId = parent.conversationId
  const branch = randomUUID()
  await first.send({
    op: 'forkConversation', kind: 'branch', id: branch, projectId: source,
    parentConversationId: conversationId, throughTaskId: parent.id, agentId: 'codex',
  })
  const child = await first.ask(source, '分支问题', branch)
  const side = randomUUID()
  await first.send({
    op: 'forkConversation', kind: 'side', id: side, projectId: source,
    parentConversationId: branch, throughTaskId: child.id, agentId: 'codex',
  })
  await expect(first.move(branch, target)).rejects.toThrow()
  await first.send({ op: 'archiveConversation', conversationId: branch })
  await first.send({ op: 'select', projectId: source, conversationId })
  const moved = await first.move(conversationId, target)
  expect(moved).toMatchObject({ activeConversationId: conversationId, activeProjectId: target })
  expect(moved.tasks).toEqual([{ ...parent, projectId: target, relocated: true }])
  expect(moved.archivedConversations).toMatchObject([{ projectId: target, conversationId: branch, count: 2 }])
  await first.close()

  const restored = open()
  const snapshot = await restored.send({ op: 'restoreConversation', conversationId: branch })
  expect(snapshot.tasks).toEqual([parent, child].map(task => ({ ...task, projectId: target, relocated: true })))
  expect(snapshot.branches).toMatchObject([
    { id: branch, projectId: target, throughTaskId: parent.id },
    { id: side, projectId: target, throughTaskId: child.id, ancestorTaskIds: [parent.id] },
  ])
  expect(run).toHaveBeenCalledTimes(2)
  await expect(restored.ask(source, '旧目录', conversationId)).rejects.toThrow()
  const next = await restored.ask(target, '继续主线', conversationId)
  const main = run.mock.calls[2][0]
  expect(main.root).toBe(destination)
  expect(main.nativeId).toBeUndefined()
  expect(main.previousModelId).toBeUndefined()
  expect(main.history).toEqual([])
  expect(main.input?.text).toContain('答复-原始问题')
  expect(main.input?.text).not.toContain('答复-分支问题')
  expect(main.instructions).not.toContain('答复-原始问题')
  await restored.ask(target, '继续分支', branch)
  const fork = run.mock.calls[3][0]
  expect(fork.root).toBe(destination)
  expect(fork.nativeId).toBeUndefined()
  expect(fork.input?.text).toContain('答复-分支问题')
  expect(fork.input?.text).not.toContain('继续主线')
  await restored.close()
  const later = open()
  await later.ask(target, '下一轮', conversationId)
  expect(run).toHaveBeenCalledTimes(5)
  expect(run.mock.calls[4][0].nativeId).toBe('thread-' + next.id)
  expect(run.mock.calls[4][0].input?.text).not.toContain('答复-原始问题')
})

local('shares device history across accounts but requires the receiving account to authorize the target', async () => {
  const { open, origin, destination, run } = fixture()
  const first = open(1)
  const source = await first.pick(origin)
  const target = await first.pick(destination)
  const original = await first.ask(source, '第一轮')
  await first.close()
  const other = open(2)
  const snapshot = await other.snapshot()
  expect(snapshot.projects.every(project => !project.authorized)).toBe(true)
  expect(snapshot.tasks[0].id).toBe(original.id)
  await expect(other.move(original.conversationId, target)).rejects.toThrow()
  expect((await other.snapshot()).tasks[0]).toEqual(original)
  await other.send({ op: 'grant', projectId: target })
  const moved = await other.move(original.conversationId, target)
  expect(moved.projects.find(project => project.id === source)?.authorized).toBe(false)
  expect(run).toHaveBeenCalledOnce()
  const next = await other.ask(target, '重新开始', original.conversationId)
  const resumed = run.mock.calls[1][0]
  expect(resumed.root).toBe(destination)
  expect(resumed.nativeId).toBeUndefined()
  expect(resumed.input?.text).toContain('答复-第一轮')
  await other.close()
  const again = open(1)
  const saved = await again.snapshot()
  expect(saved.tasks.map(t => t.id)).toEqual([original.id, next.id])
  expect(saved.tasks.every(t => t.projectId === target)).toBe(true)
  expect(run).toHaveBeenCalledTimes(2)
})

it.runIf(localToolsAvailable)('keeps frozen previews and images but never rebinds old paths or undo to destination files', async () => {
  const { open, origin, destination, run } = fixture()
  const current = open()
  const source = await current.pick(origin)
  const target = await current.pick(destination)
  const href = '.temp/logo/icon.svg'
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
  for (const root of [origin, destination]) {
    mkdirSync(join(root, '.temp/logo'), { recursive: true })
    writeFileSync(join(root, href), '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"/>')
    writeFileSync(join(root, 'index.ts'), root === origin ? 'before' : 'destination')
    writeFileSync(join(root, 'chart.html'), root === origin ? '<h1>frozen</h1>' : '<h1>wrong</h1>')
  }
  run.mockImplementationOnce(async turn => {
    turn.bind('old-thread')
    await turn.filesReady
    turn.fileEdit!({ id: 'edit', phase: 'start', path: 'index.ts' })
    writeFileSync(join(turn.root, 'index.ts'), 'after')
    turn.fileEdit!({ id: 'edit', phase: 'done', path: 'index.ts' })
    turn.recordImages?.([{ mimeType: 'image/png', data: png }], 'generated')
    turn.emit('file', 'Writing ' + href)
    turn.emit('answer', '输出目录 .temp/logo/\n\uE200visualize\uE202{"path":"chart.html"}\uE201')
  })
  const original = await current.ask(source, '任务')
  expect(original.changes[0]?.canUndo).toBe(true)
  expect((await current.manager.taskImages(original.id)).map(image => image.path)).toEqual([href])
  const imageId = original.events.flatMap(event => event.executionImageIds ?? [])[0]
  expect(imageId).toBeDefined()
  const moved = await current.move(original.conversationId, target)
  expect(moved.tasks[0].changes[0]).toEqual({ ...original.changes[0], canUndo: false })
  await expect(current.send({ op: 'undoTurn', taskId: original.id })).rejects.toThrow()
  expect(readFileSync(join(destination, 'index.ts'), 'utf8')).toBe('destination')
  expect(readFileSync(join(origin, 'index.ts'), 'utf8')).toBe('after')
  await current.close()
  const { manager } = open()
  expect(await manager.visualization(original.id, 0)).toBe('<h1>frozen</h1>')
  expect((await manager.executionImage(original.id, imageId, 'original')).dataUrl).toContain(png)
  expect(await manager.taskImages(original.id)).toEqual([])
  await expect(manager.chatLink(
    { op: 'open', projectId: target, taskId: original.id, href },
    { preview: vi.fn(), launch: vi.fn() },
  )).rejects.toThrow()
  expect(run).toHaveBeenCalledOnce()
})

local('keeps projectless turns in a private read-only cwd and never upgrades old grants on a move', async () => {
  const { open, root, origin, run } = fixture()
  const first = open()
  const source = await first.pick(origin)
  const privateFile = join(origin, 'private.txt')
  writeFileSync(privateFile, 'private content')
  const original = await first.ask(source, '项目问题', undefined, true)
  const projectless = await first.send({ op: 'newProjectless' })
  const id = projectless.activeProjectId!
  expect(projectless.activeConversationId).toBeUndefined()
  expect(projectless.permissionGrants).toMatchObject([{ conversationId: original.conversationId, fullAccess: true }])
  expect(projectless.projects.find(p => p.id === id)).toMatchObject({ projectless: true, authorized: true })
  await expect(first.send({ op: 'setProjectFullAccess', agentId: 'codex', projectId: id, enabled: true })).rejects.toThrow()
  const moved = await first.move(original.conversationId, null)
  expect(moved.tasks[0]).toMatchObject({ id: original.id, projectId: id, relocated: true })
  expect(moved.permissionGrants).toEqual([])
  expect(run).toHaveBeenCalledOnce()
  const decisions: boolean[] = []
  run.mockImplementationOnce(async turn => {
    turn.bind('isolated')
    if (turn.task.permission === 'read-only') {
      decisions.push(await turn.approve('读取项目文件', '', { kind: 'read', tool: 'read', target: privateFile }))
      decisions.push(await turn.approve('更改文件', '', { kind: 'edit', tool: 'edit', target: 'new.txt' }))
    }
    turn.emit('answer', '纯对话结果')
  })
  const next = await first.ask(id, '闲聊', original.conversationId, true)
  const turn = run.mock.calls[1][0]
  expect(turn.nativeId).toBeUndefined()
  expect(turn.input?.text).toContain('答复-项目问题')
  expect(next.permission).toBe('read-only')
  expect(decisions).toEqual([false, false])
  expect(turn.root).not.toBe(origin)
  expect(dirname(turn.root)).toBe(root)
  expect(lstatSync(turn.root).mode & 0o777).toBe(0o700)
  expect(readdirSync(turn.root)).toEqual([])
  await first.close()
  const restored = open()
  const fresh = await restored.ask(id, '新会话')
  expect(fresh.conversationId).not.toBe(original.conversationId)
  expect(fresh.permission).toBe('read-only')
  expect(run.mock.calls[2][0].nativeId).toBeUndefined()
  await restored.move(original.conversationId, source)
  await restored.ask(source, '回到项目', original.conversationId)
  const back = run.mock.calls[3][0]
  expect(back.root).toBe(origin)
  expect(back.nativeId).toBeUndefined()
  expect(back.input?.text).toContain('纯对话结果')
  expect(readFileSync(privateFile, 'utf8')).toBe('private content')
})

it.runIf(localToolsAvailable)('reads explicit sibling file references without changing cwd or persisting file bodies', async () => {
  const { open, origin, destination, run } = fixture()
  const current = open()
  const projectId = await current.pick(origin)
  const folderId = await current.pick(destination)
  const path = 'entry.ts'
  writeFileSync(join(origin, path), 'primary content')
  writeFileSync(join(destination, path), 'linked content')
  const command = {
    op: 'start' as const, projectId, agentId: 'codex' as const, modelId: 'default', taskId: randomUUID(),
    prompt: '对比文件', skipAutoSkills: true as const,
    context: [{ kind: 'file' as const, path }, { kind: 'file' as const, path, folderId }],
  }
  await expect(current.send(command)).rejects.toThrow()
  expect(run).not.toHaveBeenCalled()
  await current.send({ op: 'addProjectFolder', projectId, folderId })
  await current.send(command)
  await vi.waitFor(async () => expect((await current.snapshot()).tasks[0].status).toBe('completed'))
  expect(run).toHaveBeenCalledOnce()
  const turn = run.mock.calls[0][0]
  expect(turn.root).toBe(origin)
  expect(turn.input?.text).toContain('primary content')
  expect(turn.input?.text).toContain('destination: entry.ts\nlinked content')
  expect(turn.input?.text).not.toContain(destination)
  await current.close()
  const saved = await open().snapshot()
  expect(saved.tasks[0].context?.map(item => item.label)).toEqual(['entry.ts', 'destination: entry.ts'])
  expect(JSON.stringify(saved.tasks)).not.toContain('linked content')
})

it.runIf(localToolsAvailable).each(['detach', 'revoke'])(
  'discards queued sibling snapshots after a %s even if the folder is added back',
  async action => {
    const { open, origin, destination, run } = fixture()
    const current = open()
    const projectId = await current.pick(origin)
    const folderId = await current.pick(destination)
    writeFileSync(join(destination, 'entry.ts'), 'private sibling bytes')
    await current.send({ op: 'addProjectFolder', projectId, folderId })
    const gate = Promise.withResolvers<void>()
    run.mockImplementationOnce(async turn => {
      turn.bind('active')
      await gate.promise
      turn.emit('answer', '已完成')
    })
    const command = {
      op: 'start' as const, projectId, agentId: 'codex' as const, modelId: 'default',
      prompt: '主线', skipAutoSkills: true as const,
    }
    try {
      const running = await current.send({ ...command, taskId: randomUUID() })
      const pending = await current.send({
        ...command, taskId: randomUUID(), conversationId: running.tasks[0].conversationId, queue: true,
        context: [{ kind: 'file', path: 'entry.ts', folderId }],
      })
      expect(pending.tasks[1].status).toBe('queued')
      if (action === 'detach') {
        await current.send({ op: 'detachProjectFolder', projectId: folderId })
        await current.send({ op: 'addProjectFolder', projectId, folderId })
      } else {
        await current.send({ op: 'revoke', projectId: folderId })
        await current.send({ op: 'grant', projectId: folderId })
      }
    } finally {
      gate.resolve()
    }
    await vi.waitFor(async () => {
      const { tasks } = await current.snapshot()
      expect(tasks[0].status).toBe('completed')
      expect(['failed', 'interrupted']).toContain(tasks[1].status)
      expect(JSON.stringify(tasks)).not.toContain('private sibling bytes')
    })
    expect(run).toHaveBeenCalledOnce()
  },
)

local('refuses to move a running branch or use a revoked target without partially moving the tree', async () => {
  const { open, origin, destination, run } = fixture()
  const current = open()
  const source = await current.pick(origin)
  const target = await current.pick(destination)
  const parent = await current.ask(source, '主线')
  const id = randomUUID()
  await current.send({
    op: 'forkConversation', kind: 'side', id, projectId: source, agentId: 'codex',
    parentConversationId: parent.conversationId, throughTaskId: parent.id,
  })
  const gate = Promise.withResolvers<void>()
  run.mockImplementationOnce(async turn => {
    turn.bind('branch')
    await gate.promise
    turn.emit('answer', '完成')
  })
  try {
    await current.send({
      op: 'start', projectId: source, conversationId: id, prompt: '后台', taskId: randomUUID(),
      agentId: 'codex', modelId: 'default', side: true, skipAutoSkills: true,
    })
    await expect(current.move(parent.conversationId, target)).rejects.toThrow()
    expect((await current.snapshot()).tasks.every(row => row.projectId === source && !row.relocated)).toBe(true)
  } finally {
    gate.resolve()
  }
  await vi.waitFor(async () => {
    expect((await current.snapshot()).tasks.find(t => t.conversationId === id)?.status).toBe('completed')
  })
  await current.send({ op: 'revoke', projectId: target })
  await expect(current.move(parent.conversationId, target)).rejects.toThrow()
  expect((await current.snapshot()).branches?.[0].projectId).toBe(source)
  await current.ask(source, '仍可继续', parent.conversationId)
  expect(run.mock.calls.at(-1)?.[0].nativeId).toBe('thread-' + parent.id)
})
