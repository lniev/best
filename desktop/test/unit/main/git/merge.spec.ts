import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { abortMerge, mergeBranch, mergeState, resolveFile } from '../../../../src/main/git/merge'
import { commitStaged } from '../../../../src/main/git/staging'
import { localToolsAvailable, openProject } from '../../../../src/main/projects/access'

const gitPath = [
  '/Library/Developer/CommandLineTools/usr/bin/git',
  '/Applications/Xcode.app/Contents/Developer/usr/bin/git',
].find(existsSync)
const local = it.runIf(localToolsAvailable && !!gitPath)
const temporary: string[] = []
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

async function fixture(conflict: boolean) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-merge-'))
  temporary.push(root)
  const git = (...args: string[]) =>
    execFileSync(gitPath!, args, {
      cwd: root,
      encoding: 'utf8',
      env: {
        HOME: root,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
      },
    }).trim()
  const write = (path: string, value: string) => writeFileSync(join(root, path), value + '\n')
  const read = (path: string) => readFileSync(join(root, path), 'utf8').trim()
  const commit = () => {
    git('add', '-A')
    git('commit', '-qm', 'fixture')
  }
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'test@example.invalid')
  write('.git/info/attributes', 'manual.txt conflict-marker-size=5')
  const paths = ['manual.txt', 'our copy.txt', 'other.txt', 'deleted.txt']
  for (const path of paths) write(path, 'base')
  commit()
  git('switch', '-q', '-c', 'topic')
  if (conflict) {
    for (const path of paths) write(path, 'topic')
    rmSync(join(root, 'deleted.txt'))
  }
  write('new.txt', 'incoming')
  commit()
  git('switch', '-q', 'main')
  if (conflict) for (const path of paths) write(path, 'local')
  write('local.txt', 'local')
  commit()
  const signal = new AbortController().signal
  const projectId = randomUUID()
  const project = await openProject(root)
  const yes = async () => true
  const merge = (confirm = yes) =>
    mergeBranch(project, { op: 'merge', branch: 'topic', projectId }, signal, confirm)
  const resolve = (path: string, choice: 'ours' | 'theirs' | 'manual', confirm = yes) =>
    resolveFile(project, { op: 'resolve', projectId, path, choice }, signal, confirm)
  const state = () => mergeState(project, signal)
  const abort = (confirm = yes) => abortMerge(project, signal, confirm)
  const finish = () => commitStaged(project, { op: 'commit', projectId, message: 'merge topic' }, signal, yes)
  return { root, git, write, read, merge, resolve, state, abort, finish }
}

local(
  'reviews local commits, refuses a dirty or changed target, and aborts a clean pending merge',
  async () => {
    const { root, git, merge, state, write, read, abort } = await fixture(false)
    const original = git('rev-parse', 'HEAD')
    await expect(merge(async () => false)).rejects.toThrow('取消')
    await expect(
      merge(async () => {
        write('untracked', 'mine')
        return true
      }),
    ).rejects.toThrow('未提交')
    rmSync(join(root, 'untracked'))
    write('.git/info/exclude', 'new.txt')
    write('new.txt', 'mine')
    await expect(merge()).rejects.toThrow('忽略')
    expect(read('new.txt')).toBe('mine')
    rmSync(join(root, 'new.txt'))
    expect(await merge()).toBe('pending')
    expect(read('new.txt')).toBe('incoming')
    expect(git('rev-parse', 'HEAD')).toBe(original)
    expect(await state()).toEqual({ merging: true, conflicts: 0 })
    await abort()
    expect(await state()).toEqual({ merging: false, conflicts: 0 })
    expect(existsSync(join(root, 'new.txt'))).toBe(false)
    expect(git('status', '--porcelain')).toBe('')
  },
)

local(
  'resolves real conflicts by stage or reviewed disk contents, including deletion',
  async () => {
    const { git, merge, resolve, read, write, state, finish } = await fixture(true)
    const parents = [git('rev-parse', 'main'), git('rev-parse', 'topic')]
    expect(await merge()).toBe('conflict')
    expect(await state()).toEqual({ merging: true, conflicts: 4 })
    await expect(finish()).rejects.toThrow('冲突')
    await expect(resolve('manual.txt', 'manual')).rejects.toThrow('冲突标记')
    await expect(
      resolve('manual.txt', 'ours', async () => {
        write('manual.txt', 'preserve')
        return true
      }),
    ).rejects.toThrow('发生变化')
    expect(read('manual.txt')).toBe('preserve')
    await resolve('manual.txt', 'manual')
    await resolve('our copy.txt', 'ours')
    await resolve('other.txt', 'theirs')
    await resolve('deleted.txt', 'theirs')
    expect(git('show', ':manual.txt')).toBe('preserve')
    expect(git('show', ':our copy.txt')).toBe('local')
    expect(git('show', ':other.txt')).toBe('topic')
    expect(git('ls-files', 'deleted.txt')).toBe('')
    expect(await state()).toEqual({ merging: true, conflicts: 0 })
    expect(await finish()).toBe(git('rev-parse', 'HEAD'))
    expect(git('show', '--no-patch', '--format=%P', 'HEAD')).toBe(parents.join(' '))
    expect(await state()).toEqual({ merging: false, conflicts: 0 })
    expect(await merge()).toBe('unchanged')
  },
  15000,
)

local('rejects an abort when the same conflict changes during confirmation', async () => {
  const { merge, read, write, abort, state } = await fixture(true)
  expect(await merge()).toBe('conflict')
  await expect(
    abort(async () => {
      write('manual.txt', 'in progress')
      return true
    }),
  ).rejects.toThrow('发生变化')
  expect(read('manual.txt')).toBe('in progress')
  await abort()
  expect(read('manual.txt')).toBe('local')
  expect(await state()).toEqual({ merging: false, conflicts: 0 })
})
