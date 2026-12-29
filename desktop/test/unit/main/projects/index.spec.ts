import { execFileSync } from 'node:child_process'
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import {
  access, executeTool, localToolsAvailable, openProject, type Change, type ToolContext,
} from '../../../../src/main/projects'

const local = it.runIf(localToolsAvailable)
const cleanups = new Set<string>()
afterEach(() => {
  for (const root of cleanups) rmSync(root, { recursive: true, force: true })
  cleanups.clear()
})

async function setup() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-project-'))
  cleanups.add(root)
  const dir = join(root, 'meeting notes')
  mkdirSync(dir)
  const project = await openProject(dir)
  const approve = vi.fn<ToolContext['approve']>(async () => true)
  const controller = new AbortController()
  const changes: Change[] = []
  const context: ToolContext = {
    approve, signal: controller.signal, output: vi.fn(), changed: change => changes.push(change),
  }
  return {
    root, dir, project, changes, controller, context, approve,
    read: (path: string) => executeTool(project, { kind: 'read', path }, context),
    write: (path: string, content: string) => executeTool(project, { kind: 'write', path, content }, context),
    search: (query: string) => executeTool(project, { kind: 'search', query }, context),
  }
}

it('binds the selected directory by identity for all engines', async () => {
  const { dir, project } = await setup()
  expect(project.name).toBe('meeting notes')
  expect(() => access({ ...project })).toThrow()
  const grant = access(project)
  renameSync(dir, dir + '-original')
  mkdirSync(dir)
  expect(() => grant.current()).toThrow('重新选择')
  expect(() => access(project)).toThrow('重新选择')
})

local('finds literal paths and contents, refusing traversal, symlinks, hard links and secrets', async () => {
  const { dir, root, read, write, search } = await setup()
  mkdirSync(join(dir, 'topic'))
  writeFileSync(join(dir, 'topic/a.md'), '一\n待办\n')
  writeFileSync(join(dir, '.env'), '敏感信息')
  writeFileSync(join(dir, 'key.pem'), '敏感信息')
  writeFileSync(join(dir, 'large'), 'a'.repeat(32769))
  writeFileSync(join(dir, 'binary'), Buffer.from([0x00]))
  writeFileSync(join(root, 'secret'), '敏感信息')
  symlinkSync(root, join(dir, 'outside'))
  symlinkSync(join(root, 'secret'), join(dir, 'linked'))
  linkSync(join(root, 'secret'), join(dir, 'hard'))
  expect(await search('待办')).toBe('topic/a.md:2')
  expect(await search('*.md')).toBe('没有匹配的文件')
  expect(await search('')).not.toMatch(/outside|\.env|pem|linked/)
  expect(await read('topic/a.md')).toBe('一\n待办\n')
  for (const path of ['linked', 'hard', 'outside/secret', '../secret', '/etc/passwd', '.env', 'key.pem', 'large', 'binary']) {
    await expect(read(path)).rejects.toThrow()
    await expect(write(path, 'changed')).rejects.toThrow()
  }
  expect(readFileSync(join(root, 'secret'), 'utf8')).toBe('敏感信息')
})

local('creates a report only after preview and requests approval again before undo', async () => {
  const { dir, context, approve, changes, write } = await setup()
  const path = '周报.md'
  approve.mockResolvedValueOnce(false)
  await expect(write(path, '拒绝')).rejects.toThrow('未批准')
  expect(existsSync(join(dir, path))).toBe(false)
  await write(path, '本周完成两项任务')
  expect(approve.mock.calls[1][1]).toContain('+本周完成两项任务')
  expect(readFileSync(join(dir, path), 'utf8')).toBe('本周完成两项任务')
  approve.mockResolvedValueOnce(false)
  await expect(changes[0].undo(context)).rejects.toThrow('未批准')
  expect(existsSync(join(dir, path))).toBe(true)
  await changes[0].undo(context)
  expect(existsSync(join(dir, path))).toBe(false)
  await expect(changes[0].undo(context)).rejects.toThrow()
})

local('requires a read at the approved revision, detects conflicts before write and undo', async () => {
  const { dir, project, context, read, approve, changes, write } = await setup()
  const file = join(dir, 'a.ts')
  writeFileSync(file, 'user v1')
  await expect(write('a.ts', 'change')).rejects.toThrow('先读取')
  await read('a.ts')
  const edit = { kind: 'write', path: 'a.ts', content: 'change' } as const
  await expect(executeTool(await openProject(dir), edit, context)).rejects.toThrow('先读取')
  await expect(executeTool(project, edit, { ...context })).rejects.toThrow('先读取')
  writeFileSync(file, 'user v2')
  await expect(write('a.ts', 'change')).rejects.toThrow('更改')
  await read('a.ts')
  approve.mockImplementationOnce(async () => {
    writeFileSync(file, 'user v3')
    return true
  })
  await expect(write('a.ts', 'change')).rejects.toThrow('更改')
  expect(readFileSync(file, 'utf8')).toBe('user v3')
  await read('a.ts')
  await write('a.ts', 'change')
  expect(changes[0].diff).toContain('-user v3')
  writeFileSync(file, 'user v4')
  await expect(changes[0].undo(context)).rejects.toThrow('更改')
  expect(readFileSync(file, 'utf8')).toBe('user v4')
})

local('refuses a parent directory replaced with a link during approval', async () => {
  const { root, dir, approve, write } = await setup()
  mkdirSync(join(dir, 'notes'))
  approve.mockImplementationOnce(async () => {
    renameSync(join(dir, 'notes'), join(dir, 'old'))
    symlinkSync(root, join(dir, 'notes'))
    return true
  })
  await expect(write('notes/block.md', 'change')).rejects.toThrow()
  expect(existsSync(join(root, 'block.md'))).toBe(false)
})

local('recognizes staged and unstaged content and leaves the index intact when reverting', async () => {
  const { root, dir, context, approve, read, changes, write } = await setup()
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
  })
  git('init', '--quiet')
  const file = join(dir, 'a.txt')
  writeFileSync(file, 'staged')
  git('add', 'a.txt')
  writeFileSync(file, 'unstaged')
  const index = readFileSync(join(dir, '.git/index'))
  await read('a.txt')
  await write('a.txt', 'agent')
  expect(approve.mock.calls[0][1]).toContain('Git 已暂存、未暂存')
  await changes[0].undo(context)
  expect(readFileSync(file, 'utf8')).toBe('unstaged')
  expect(readFileSync(join(dir, '.git/index'))).toEqual(index)
  writeFileSync(join(dir, 'b.txt'), 'untracked')
  await read('b.txt')
  await write('b.txt', 'another')
  expect(approve.mock.calls.at(-1)?.[1]).toContain('Git 未跟踪')
})
