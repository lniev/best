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
import { afterEach, expect, it, vi } from 'vitest'
import { changeBranch } from '../../../../src/main/git/branches'
import { recycleWorktree } from '../../../../src/main/git/recycle'
import { localToolsAvailable, openProject } from '../../../../src/main/projects/access'
import { ProjectCatalog } from '../../../../src/main/projects/catalog'
import { AgentManager } from '../../../../src/main/tasks/manager'
import { openPersistence } from '../../../../src/main/storage/persistence'

const executable = [
  '/Library/Developer/CommandLineTools/usr/bin/git',
  '/Applications/Xcode.app/Contents/Developer/usr/bin/git',
].find(existsSync)
const local = it.runIf(localToolsAvailable && !!executable)
const temporary: string[] = []
afterEach(() => {
  for (const item of temporary.splice(0)) rmSync(item, { recursive: true, force: true })
})
function fixture() {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'best-git-recycle-'))
  temporary.push(home)
  const root = join(home, 'main project')
  mkdirSync(root)
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(executable!, args, {
      cwd,
      encoding: 'utf8',
      env: {
        HOME: home,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'Test',
        GIT_COMMITTER_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      },
    }).trim()
  git(root, 'init', '-q', '-b', 'main')
  writeFileSync(join(root, 'file.txt'), 'base\n')
  writeFileSync(join(root, '.gitignore'), 'ignored.txt\n')
  git(root, 'add', 'file.txt', '.gitignore')
  git(root, 'update-ref', 'HEAD', git(root, 'commit-tree', git(root, 'write-tree'), '-m', 'base'))
  return { root, git, home }
}

async function checkout() {
  const { root, git } = fixture()
  const catalog = new ProjectCatalog()
  const source = await catalog.authorize(root, () => {})
  const parent = catalog.project(source)
  const signal = new AbortController().signal
  const peer = (await changeBranch(
    parent,
    { op: 'createWorktree', projectId: source, branch: 'feature/save' },
    signal,
    async () => true,
  ))!
  const id = await catalog.authorizeWorktree(peer, parent, () => {})
  const target = catalog.project(id)
  const confirm = vi.fn(async (_title: string, _detail: string, _signal: AbortSignal) => true)
  const remove = () => recycleWorktree(target, 2, signal, confirm, () => catalog.project(id))
  return { root, git, parent, signal, peer, confirm, remove }
}

local('recycles only a registered linked checkout and keeps its branch and commits', async () => {
  const { root, git, parent, signal, peer, confirm, remove } = await checkout()
  await expect(recycleWorktree(parent, 0, signal, confirm, () => {})).rejects.toThrow('独立工作树')
  await expect(recycleWorktree(await openProject(peer), 0, signal, confirm, () => {})).rejects.toThrow(
    '独立工作树',
  )
  expect(confirm).not.toHaveBeenCalled()
  writeFileSync(join(peer, 'file.txt'), 'committed\n')
  git(peer, 'add', 'file.txt')
  const hash = git(peer, 'commit-tree', git(peer, 'write-tree'), '-p', 'HEAD', '-m', 'retained')
  git(peer, 'update-ref', 'HEAD', hash)
  await expect(remove()).resolves.toBe('feature/save')
  expect(confirm).toHaveBeenCalledTimes(1)
  expect(confirm.mock.calls[0][1]).toContain(hash)
  expect(existsSync(peer)).toBe(false)
  expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain(peer)
  expect(git(root, 'rev-parse', 'feature/save')).toBe(hash)
  expect(readFileSync(join(root, 'file.txt'), 'utf8')).toBe('base\n')
})

local('refuses dirty, hidden, locked and changed checkouts before removal', async () => {
  const { root, peer, confirm, remove, git } = await checkout()
  const tracked = join(peer, 'file.txt')
  git(peer, 'update-index', '--skip-worktree', 'file.txt')
  writeFileSync(tracked, 'invisible edit')
  await expect(remove()).rejects.toThrow('索引')
  git(peer, 'update-index', '--no-skip-worktree', 'file.txt')
  await expect(remove()).rejects.toThrow('未提交')
  writeFileSync(tracked, 'base\n')
  git(root, 'worktree', 'lock', peer)
  await expect(remove()).rejects.toThrow('锁定')
  git(root, 'worktree', 'unlock', peer)
  const marker = join(git(peer, 'rev-parse', '--absolute-git-dir'), 'MERGE_HEAD')
  writeFileSync(marker, git(root, 'rev-parse', 'main') + '\n')
  await expect(remove()).rejects.toThrow('操作尚未结束')
  rmSync(marker)
  expect(confirm).not.toHaveBeenCalled()
  confirm.mockResolvedValueOnce(false)
  await expect(remove()).rejects.toThrow('取消')
  confirm.mockImplementationOnce(async () => {
    git(peer, 'switch', '-q', '-c', 'another')
    return true
  })
  await expect(remove()).rejects.toThrow('分支或提交')
  confirm.mockImplementationOnce(async () => {
    writeFileSync(join(peer, 'ignored.txt'), 'do not delete')
    return true
  })
  await expect(remove()).rejects.toThrow('忽略')
  expect(readFileSync(join(peer, 'ignored.txt'), 'utf8')).toBe('do not delete')
  expect(git(root, 'worktree', 'list', '--porcelain')).toContain(peer)
})

local(
  'serializes Git across checkouts and retires the project, tabs and history only after success',
  async () => {
    const { root, home, git } = fixture()
    const confirm = vi.fn(async (_title: string, _detail: string, _signal: AbortSignal) => true)
    const choose = vi.fn(async () => root)
    const open = () => openPersistence(home, 'https://test.example', 8)
    const store = open()
    const manager = new AgentManager({
      userId: 8,
      valid: () => true,
      notify() {},
      choose,
      confirm,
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
          run: async () => {},
        },
      ],
    })
    let main: string
    try {
      main = (await manager.request({ op: 'pick' })).projects[0].id
      const linked = await manager.changeBranch({ op: 'createWorktree', projectId: main, branch: 'review' })
      const projectId = linked.activeProjectId!
      const peer = join(home, linked.projects.find((p) => p.id === projectId)!.name)
      const remove = () => manager.git({ op: 'recycle', projectId })
      const child = join(peer, 'subproject')
      mkdirSync(child)
      choose.mockResolvedValueOnce(child)
      const nested = await manager.request({ op: 'pick' })
      await expect(remove()).rejects.toThrow('嵌套')
      await manager.request({ op: 'remove', projectId: nested.activeProjectId! })
      rmSync(child, { recursive: true })
      const taskId = randomUUID()
      const scheduled = await manager.request({
        op: 'start',
        projectId,
        agentId: 'codex',
        modelId: 'default',
        prompt: 'test',
        delayMinutes: 5,
        taskId,
      })
      await expect(remove()).rejects.toThrow('预约')
      await manager.request({ op: 'cancel', taskId })
      const { terminalId } = await manager.terminal({ op: 'start', projectId, cols: 80, rows: 24 })
      await expect(remove()).rejects.toThrow('终端')
      await manager.terminal({ op: 'stop', projectId, terminalId })
      manager.saveLayout({
        width: 320,
        height: 240,
        side: 'files',
        tabs: [
          { kind: 'local', conversationId: scheduled.tasks[0].conversationId },
          { kind: 'preview', projectId, target: { kind: 'file', path: 'file.txt' } },
          { kind: 'preview', projectId: main, target: { kind: 'file', path: 'file.txt' } },
        ],
      })
      let denied = ''
      confirm.mockImplementationOnce(async () => {
        try {
          await manager.changeBranch({ op: 'createBranch', projectId: main, branch: 'late' })
        } catch (error) {
          denied = (error as Error).message
        }
        return false
      })
      await expect(remove()).rejects.toThrow('取消')
      expect(denied).toContain('其他 Git 操作')
      expect((await manager.request({ op: 'snapshot' })).tasks).toHaveLength(1)
      expect(existsSync(peer)).toBe(true)
      const result = await remove()
      expect(result.snapshot.projects.map((p) => p.id)).toEqual([main])
      expect(result.snapshot.activeProjectId).toBe(main)
      expect(result.snapshot.tasks).toEqual([])
      expect(result.snapshot.layout?.tabs).toEqual([
        { kind: 'preview', projectId: main, target: { kind: 'file', path: 'file.txt' } },
      ])
      expect(existsSync(peer)).toBe(false)
      expect(git(root, 'rev-parse', 'review')).toBe(git(root, 'rev-parse', 'main'))
      await expect(remove()).rejects.toThrow()
    } finally {
      await manager.stop()
    }
    const restored = open()
    try {
      expect(restored.load()).toMatchObject({
        projects: [{ id: main }],
        tasks: [],
        activeProjectId: main,
        handles: [],
      })
    } finally {
      restored.close()
    }
  },
)
