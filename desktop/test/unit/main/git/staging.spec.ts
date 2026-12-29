import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { commitStaged, stageFile } from '../../../../src/main/git/staging'
import { localToolsAvailable, openProject } from '../../../../src/main/projects/access'
import type { Confirm } from '../../../../src/main/permissions/approval'
import { changeBranch } from '../../../../src/main/git/branches'
import { ProjectCatalog } from '../../../../src/main/projects/catalog'

const executable = [
  '/Library/Developer/CommandLineTools/usr/bin/git',
  '/Applications/Xcode.app/Contents/Developer/usr/bin/git',
].find(existsSync)
const local = it.runIf(localToolsAvailable && executable)
const dirs: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

local(
  'reads missing author fields from a dedicated home without enabling includes, aliases or hooks',
  async () => {
    const { git, write, stage, commit } = await setup()
    const home = mkdtempSync(join(realpathSync(tmpdir()), 'best-user-'))
    dirs.push(home)
    vi.stubEnv('HOME', home)
    git('config', '--unset', 'user.name')
    git('config', '--unset', 'user.email')
    write('author.txt', 'verified')
    await stage('author.txt')
    await expect(commit('unconfigured')).rejects.toThrow('user.name')
    writeFileSync(
      join(home, '.gitconfig'),
      '[user]\nname = Local Fixture\nemail = local@example.invalid\n[include]\npath = ignored\n',
    )
    writeFileSync(join(home, 'ignored'), '[user]\nname = Untrusted\n')
    await commit('local')
    expect(git('log', '-1', '--format=%an <%ae>')).toBe('Local Fixture <local@example.invalid>')
  },
)

async function setup() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-stage-'))
  dirs.push(root)
  const git = (...args: string[]) =>
    execFileSync(executable!, args, {
      cwd: root,
      encoding: 'utf8',
      env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: root },
    }).trim()
  const write = (name: string, text: string) => writeFileSync(join(root, name), text + '\n')
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Best Fixture')
  git('config', 'user.email', 'example@fixture.invalid')
  const project = await openProject(root)
  const projectId = randomUUID()
  const signal = new AbortController().signal
  const yes = async () => true
  const commit = (message: string, confirm: Confirm = yes) =>
    commitStaged(project, { op: 'commit', projectId, message }, signal, confirm)
  const stage = (path: string, confirm: Confirm = yes) =>
    stageFile(project, { op: 'stage', projectId, path }, signal, confirm)
  const unstage = (path: string, confirm: Confirm = yes) =>
    stageFile(project, { op: 'unstage', projectId, path }, signal, confirm)
  return { root, git, project, projectId, write, commit, stage, unstage, signal, yes }
}

local('stages only literal paths and commits the reviewed index while preserving later edits', async () => {
  const { root, git, write, commit, stage, unstage } = await setup()
  const name = 'item [id].txt'
  write(name, 'first')
  write('item i.txt', 'never staged')
  writeFileSync(join(root, '.git/hooks/pre-commit'), '#!/bin/sh\n: > executed\n', { mode: 0o755 })
  await stage(name)
  expect(git('diff', '--cached', '--name-only')).toBe(name)
  await unstage(name)
  expect(git('ls-files')).toBe('')
  await stage(name)
  write(name, 'second')
  const sha = await commit('initial', async (title, detail) => {
    expect(title).toContain('提交')
    expect(detail).toContain('Best Fixture <example@fixture.invalid>')
    expect(detail).toContain('+first')
    expect(detail).not.toContain('second')
    return true
  })
  expect(sha).toBe(git('rev-parse', 'HEAD'))
  expect(git('show', 'HEAD:' + name)).toBe('first')
  expect(git('diff', '--name-only')).toBe(name)
  expect(existsSync(join(root, 'executed'))).toBe(false)
  await stage(name)
  await unstage(name)
  expect(readFileSync(join(root, name), 'utf8')).toBe('second\n')
  rmSync(join(root, name))
  await stage(name)
  expect(git('diff', '--cached', '--name-status')).toContain('D\t' + name)
  await unstage(name)
  expect(git('diff', '--cached', '--name-only')).toBe('')
})

local(
  'does not stage stale content, silently include hidden changes, or commit a modified index',
  async () => {
    const { root, git, write, stage, commit, unstage } = await setup()
    write('a.txt', 'initial')
    await expect(stage('a.txt', async () => false)).rejects.toThrow('取消')
    await expect(
      stage('a.txt', async () => {
        write('a.txt', 'replacement')
        return true
      }),
    ).rejects.toThrow('变化')
    await expect(stage('.', async () => true)).rejects.toThrow()
    expect(git('ls-files')).toBe('')
    await stage('a.txt')
    await expect(commit('denied', async () => false)).rejects.toThrow('取消')
    expect(existsSync(join(root, '.git/refs/heads/main'))).toBe(false)
    await expect(
      commit('stale', async () => {
        write('a.txt', 'later')
        git('add', 'a.txt')
        return true
      }),
    ).rejects.toThrow('变化')
    write('.env', 'private')
    git('add', '.env')
    await expect(commit('hidden')).rejects.toThrow('完整审阅')
    git('reset', '--quiet', '--', '.env')
    await commit('base')
    renameSync(join(root, 'a.txt'), join(root, 'b.txt'))
    git('add', '-A', '--', 'a.txt', 'b.txt')
    await unstage('b.txt')
    expect(git('diff', '--cached', '--name-only')).toBe('')
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('later\n')
  },
)

local('commits in a linked checkout and finishes a merge whose content matches HEAD', async () => {
  const { root, git, write, stage, commit, signal, yes } = await setup()
  write('file', 'original')
  await stage('file')
  const before = await commit('base')
  const catalog = new ProjectCatalog()
  const id = await catalog.authorize(root, () => {})
  const source = catalog.project(id)
  const path = (await changeBranch(
    source,
    { op: 'createWorktree', projectId: id, branch: 'peer' },
    signal,
    yes,
  ))!
  dirs.push(path)
  const projectId = await catalog.authorizeWorktree(path, source, () => {})
  const checkout = catalog.project(projectId)
  writeFileSync(join(path, 'file'), 'other\n')
  await stageFile(checkout, { op: 'stage', projectId, path: 'file' }, signal, yes)
  const other = await commitStaged(checkout, { op: 'commit', projectId, message: 'other' }, signal, yes)
  expect(git('rev-parse', 'HEAD')).toBe(before)
  git('merge', '--no-ff', '--no-commit', '--strategy=ours', 'peer')
  expect(git('diff', '--cached', '--name-only')).toBe('')
  await commit('finish merge')
  expect(git('show', '-s', '--format=%P')).toBe(before + ' ' + other)
  expect(existsSync(join(root, '.git/MERGE_HEAD'))).toBe(false)
})
